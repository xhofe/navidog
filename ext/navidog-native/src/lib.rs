//! Native Rust bridge (`navidog-native`) exposing connection config/keyring,
//! async multi-dialect database sessions, SQL tooling, and schema diffing to TSX.

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock};

use navidog_ai::{
    AiStreamEvent, AiTestResult, AiTurnContext, AiTurnRequest, fetch_models, run_ai_turn,
    test_profile,
};
use navidog_core::{
    AiConversation, AiConversationSummary, AiProfile, AiSettingsConfig, AiStore, ConfigStore,
    ConnectionConfig, ConnectionGroup, CredentialKind, CredentialStore, CryptoError, Dialect,
    KeyringStore, McpPolicy, QueryStore, SavedQueryFile, SqlHistoryEntry, SqlSnippet, VaultStatus,
    ai_profile_secret_slot, parse_connection_uri,
};
use navidog_mcp::{
    HttpServerManager, McpHttpStatus, McpRuntime, McpToolDescriptor, builtin_tool_catalog,
    ensure_http_token, peek_http_token, rotate_http_token,
};
use navidog_db::{
    CellValue, ConnectSecrets, DatabaseInfo, DatasetCellDetail, DatasetRowSnapshot, DatasetStats,
    Driver, GridDataset, MaintenanceAction, MaintenanceOutput, ObjectKind, ObjectSummary,
    ResultColumn, RowChange, SchemaInfo, Session, TableMetadata, TableReadRequest,
    build_row_change_sql, get_dataset, insert_dataset, quote_table, remove_dataset,
};
use navidog_mysql::MySqlDriver;
use navidog_postgres::PostgresDriver;
use navidog_redis::RedisSession;
use navidog_schema::{SchemaDiffPlan, TableDraft, diff_table_draft};
use navidog_sql::{
    CompletionCatalog, CompletionItem, SqlRiskClassification, SqlStatement, classify_sql_risk,
    complete_sql, format_sql, split_statements, statement_at_offset,
};
use navidog_sqlite::SqliteDriver;
mod cli_installer;
mod command_log;
mod logging;
mod redis_bridge;
use cli_installer::{CliInstallResult, CliStatus};
use command_log::{CommandLogEntry, record_command_log};
use nsh_core::prelude::*;
use std::time::Instant;
use tokio::sync::{mpsc, oneshot};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

#[native_module("navidog-native")]
fn native(registry: &mut Registry) {
    logging::init_default();
    registry
        .module::<NavidogConfig>()
        .module::<NavidogDb>()
        .module::<NavidogDataset>()
        .module::<NavidogSql>()
        .module::<NavidogSchema>()
        .module::<NavidogAi>()
        .module::<NavidogMcp>()
        .module::<redis_bridge::NavidogRedis>();
}

static NEXT_SESSION_ID: AtomicU64 = AtomicU64::new(1);

struct ActiveSession {
    id: u64,
    name: String,
    dialect: Dialect,
    session: Arc<dyn Session>,
    redis: Option<Arc<RedisSession>>,
}

fn session_registry() -> &'static RwLock<HashMap<String, ActiveSession>> {
    static REGISTRY: OnceLock<RwLock<HashMap<String, ActiveSession>>> = OnceLock::new();
    REGISTRY.get_or_init(|| RwLock::new(HashMap::new()))
}

const MAX_TABLE_META_CACHE: usize = 128;

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct TableMetaKey {
    connection_id: String,
    session_id: u64,
    database: String,
    schema: String,
    table: String,
}

impl TableMetaKey {
    fn new(
        connection_id: &str,
        session_id: u64,
        database: Option<&str>,
        schema: Option<&str>,
        table: &str,
    ) -> Self {
        Self {
            connection_id: connection_id.to_owned(),
            session_id,
            database: database.unwrap_or("").to_owned(),
            schema: schema.unwrap_or("").to_owned(),
            table: table.to_owned(),
        }
    }
}

struct TableMetaCache {
    entries: HashMap<TableMetaKey, TableMetadata>,
    lru: VecDeque<TableMetaKey>,
    generations: HashMap<String, u64>,
    active_sessions: HashMap<String, u64>,
}

impl TableMetaCache {
    fn new() -> Self {
        Self {
            entries: HashMap::new(),
            lru: VecDeque::new(),
            generations: HashMap::new(),
            active_sessions: HashMap::new(),
        }
    }

    fn generation(&self, connection_id: &str) -> u64 {
        self.generations.get(connection_id).copied().unwrap_or(0)
    }

    fn register_session(&mut self, connection_id: &str, session_id: u64) {
        self.invalidate_connection(connection_id);
        self.active_sessions
            .insert(connection_id.to_owned(), session_id);
    }

    fn clear_session(&mut self, connection_id: &str) {
        self.active_sessions.remove(connection_id);
        self.invalidate_connection(connection_id);
    }

    fn get(&mut self, key: &TableMetaKey) -> Option<TableMetadata> {
        if self.active_sessions.get(&key.connection_id) != Some(&key.session_id) {
            return None;
        }
        let val = self.entries.get(key)?.clone();
        if let Some(pos) = self.lru.iter().position(|k| k == key) {
            self.lru.remove(pos);
        }
        self.lru.push_back(key.clone());
        Some(val)
    }

    fn put(&mut self, key: TableMetaKey, meta: TableMetadata, expected_gen: u64) {
        if self.active_sessions.get(&key.connection_id) != Some(&key.session_id)
            || self.generation(&key.connection_id) != expected_gen
        {
            return;
        }
        if let Some(pos) = self.lru.iter().position(|k| k == &key) {
            self.lru.remove(pos);
        }
        self.entries.insert(key.clone(), meta);
        self.lru.push_back(key);
        while self.entries.len() > MAX_TABLE_META_CACHE {
            if let Some(oldest) = self.lru.pop_front() {
                self.entries.remove(&oldest);
            } else {
                break;
            }
        }
    }

    fn invalidate_connection(&mut self, connection_id: &str) {
        let entry = self
            .generations
            .entry(connection_id.to_owned())
            .or_insert(0);
        *entry = entry.wrapping_add(1);
        self.entries.retain(|k, _| k.connection_id != connection_id);
        self.lru.retain(|k| k.connection_id != connection_id);
    }
}

fn table_meta_cache() -> &'static Mutex<TableMetaCache> {
    static CACHE: OnceLock<Mutex<TableMetaCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(TableMetaCache::new()))
}

fn meta_cache_generation(connection_id: &str) -> u64 {
    table_meta_cache()
        .lock()
        .map(|c| c.generation(connection_id))
        .unwrap_or(0)
}

fn get_cached_table_meta(
    connection_id: &str,
    session_id: u64,
    database: Option<&str>,
    schema: Option<&str>,
    table: &str,
) -> Option<TableMetadata> {
    let key = TableMetaKey::new(connection_id, session_id, database, schema, table);
    table_meta_cache().lock().ok()?.get(&key)
}

fn put_cached_table_meta(
    connection_id: &str,
    session_id: u64,
    database: Option<&str>,
    schema: Option<&str>,
    table: &str,
    meta: TableMetadata,
    expected_gen: u64,
) {
    let key = TableMetaKey::new(connection_id, session_id, database, schema, table);
    if let Ok(mut cache) = table_meta_cache().lock() {
        cache.put(key, meta, expected_gen);
    }
}

fn register_session_meta_cache(connection_id: &str, session_id: u64) {
    if let Ok(mut cache) = table_meta_cache().lock() {
        cache.register_session(connection_id, session_id);
    }
}

fn clear_session_meta_cache(connection_id: &str) {
    if let Ok(mut cache) = table_meta_cache().lock() {
        cache.clear_session(connection_id);
    }
}

fn invalidate_connection_meta_cache(connection_id: &str) {
    if let Ok(mut cache) = table_meta_cache().lock() {
        cache.invalidate_connection(connection_id);
    }
}

const MAX_HISTORY_ENTRIES: usize = 500;

struct HistoryState {
    loaded: bool,
    entries: Vec<SqlHistoryEntry>,
}

struct ReloadSnapshot {
    token: String,
    payload: String,
}

fn reload_snapshot_store() -> &'static Mutex<Option<ReloadSnapshot>> {
    static SNAPSHOT: OnceLock<Mutex<Option<ReloadSnapshot>>> = OnceLock::new();
    SNAPSHOT.get_or_init(|| Mutex::new(None))
}

fn save_reload_snapshot_inner(token: String, payload: String) {
    if token.is_empty() {
        return;
    }
    if let Ok(mut guard) = reload_snapshot_store().lock() {
        *guard = Some(ReloadSnapshot { token, payload });
    }
}

fn take_reload_snapshot_inner(token: &str) -> Option<String> {
    if token.is_empty() {
        return None;
    }
    let mut guard = reload_snapshot_store().lock().ok()?;
    let matches = guard
        .as_ref()
        .is_some_and(|snapshot| snapshot.token == token);
    if matches {
        guard.take().map(|snapshot| snapshot.payload)
    } else {
        None
    }
}

fn history_state() -> &'static Mutex<HistoryState> {
    static STATE: OnceLock<Mutex<HistoryState>> = OnceLock::new();
    STATE.get_or_init(|| {
        Mutex::new(HistoryState {
            loaded: false,
            entries: Vec::new(),
        })
    })
}

fn history_write_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

fn ensure_history_loaded(state: &mut HistoryState, root: &std::path::Path) -> Result<(), String> {
    if !state.loaded {
        let store = ConfigStore::new(root);
        state.entries = store.load_history().map_err(|e| e.to_string())?;
        state.loaded = true;
    }
    Ok(())
}

/// Records an entry in memory immediately (so `list_history` sees it right away)
/// and flushes compact JSON to disk on a blocking worker without delaying query responses.
fn record_history_async(root: PathBuf, entry: SqlHistoryEntry) {
    {
        let Ok(mut state) = history_state().lock() else {
            return;
        };
        if !state.loaded {
            let store = ConfigStore::new(&root);
            match store.load_history() {
                Ok(entries) => {
                    state.entries = entries;
                    state.loaded = true;
                }
                // Preserve an unreadable/corrupt history file on disk rather than overwriting it.
                Err(_) => return,
            }
        }
        state.entries.insert(0, entry);
        if state.entries.len() > MAX_HISTORY_ENTRIES {
            state.entries.truncate(MAX_HISTORY_ENTRIES);
        }
    }

    tokio::task::spawn_blocking(move || {
        // Acquire write lock before state lock so disk persistence always serializes
        // the latest in-memory history snapshot (never overwriting newer writes or clears).
        let _write_guard = history_write_lock().lock();
        let snapshot = {
            let Ok(state) = history_state().lock() else {
                return;
            };
            if !state.loaded {
                return;
            }
            state.entries.clone()
        };
        let store = ConfigStore::new(&root);
        let _ = store.save_history(&snapshot);
    });
}

fn app_data_root() -> PathBuf {
    static ROOT: OnceLock<PathBuf> = OnceLock::new();
    ROOT.get_or_init(navidog_core::app_data_root).clone()
}

fn credential_vault() -> &'static KeyringStore {
    static VAULT: OnceLock<KeyringStore> = OnceLock::new();
    VAULT.get_or_init(|| KeyringStore::new(app_data_root()))
}

fn open_credential_store(_root: &std::path::Path) -> &'static KeyringStore {
    credential_vault()
}

fn get_active(connection_id: &str) -> Result<(u64, String, Dialect, Arc<dyn Session>), String> {
    let map = session_registry()
        .read()
        .map_err(|_| "session registry lock poisoned".to_owned())?;
    map.get(connection_id)
        .map(|s| (s.id, s.name.clone(), s.dialect, Arc::clone(&s.session)))
        .ok_or_else(|| format!("connection '{connection_id}' is not connected"))
}

fn get_session_with_id(connection_id: &str) -> Result<(u64, Arc<dyn Session>), String> {
    get_active(connection_id).map(|(id, _, _, s)| (id, s))
}

fn get_session(connection_id: &str) -> Result<Arc<dyn Session>, String> {
    get_active(connection_id).map(|(_, _, _, s)| s)
}

pub(crate) fn get_redis_session(connection_id: &str) -> Result<Arc<RedisSession>, String> {
    let reg = session_registry()
        .read()
        .map_err(|_| "session registry lock poisoned".to_owned())?;
    let active = reg
        .get(connection_id)
        .ok_or_else(|| format!("connection '{connection_id}' is not connected"))?;
    active
        .redis
        .as_ref()
        .map(Arc::clone)
        .ok_or_else(|| format!("connection '{connection_id}' is not a Redis connection"))
}

async fn open_driver_session(
    config: &ConnectionConfig,
    secrets: &ConnectSecrets,
) -> anyhow::Result<(Arc<dyn Session>, Option<Arc<RedisSession>>)> {
    if config.dialect == Dialect::Redis {
        let redis_sess = Arc::new(RedisSession::connect(config, secrets).await?);
        let dyn_sess: Arc<dyn Session> = redis_sess.clone();
        return Ok((dyn_sess, Some(redis_sess)));
    }
    let boxed: Box<dyn Session> = match config.dialect {
        Dialect::Sqlite => SqliteDriver.connect(config, secrets).await?,
        Dialect::MySql | Dialect::MariaDb => MySqlDriver.connect(config, secrets).await?,
        Dialect::Postgres => PostgresDriver.connect(config, secrets).await?,
        Dialect::Redis => unreachable!(),
    };
    Ok((Arc::from(boxed), None))
}

pub(crate) async fn run_bg<T, F>(fut: F) -> Result<T, String>
where
    T: Send + 'static,
    F: std::future::Future<Output = Result<T, String>> + Send + 'static,
{
    background(fut)
        .await
        .map_err(|e| format!("background task failed: {e}"))?
}

#[derive(nsh_core::prelude::JsObject)]
#[cfg_attr(test, derive(serde::Serialize), serde(rename_all = "camelCase"))]
#[prop(rename = "AppDataStore")]
pub struct StoreSnapshot {
    groups: Vec<ConnectionGroup>,
    connections: Vec<ConnectionConfig>,
    snippets: Vec<SqlSnippet>,
}

#[derive(nsh_core::prelude::JsObject)]
#[cfg_attr(test, derive(serde::Serialize), serde(rename_all = "camelCase"))]
pub struct ConnectionStatusResult {
    ok: bool,
    version: String,
    latency_ms: u64,
    dialect: Dialect,
}

#[derive(nsh_core::prelude::JsObject)]
#[cfg_attr(test, derive(serde::Serialize), serde(rename_all = "camelCase"))]
pub struct ParsedUriResult {
    config: ConnectionConfig,
    password: Option<String>,
}

#[derive(nsh_core::prelude::JsObject)]
#[cfg_attr(test, derive(serde::Serialize), serde(rename_all = "camelCase"))]
#[prop(rename = "PageResult")]
pub struct PageDatasetMeta {
    dataset_id: u64,
    columns: Vec<ResultColumn>,
    row_count: usize,
    total_rows: Option<u64>,
    elapsed_ms: u64,
    executed_sql: String,
}

#[derive(nsh_core::prelude::JsObject)]
#[cfg_attr(test, derive(serde::Serialize), serde(rename_all = "camelCase"))]
#[prop(rename = "QueryResultSet")]
pub struct QueryResultDatasetMeta {
    dataset_id: Option<u64>,
    statement: String,
    columns: Vec<ResultColumn>,
    row_count: usize,
    affected_rows: u64,
    elapsed_ms: u64,
    message: String,
    editable_table: Option<String>,
    editable_schema: Option<String>,
}

#[derive(nsh_core::prelude::JsObject)]
#[cfg_attr(test, derive(serde::Serialize), serde(rename_all = "camelCase"))]
#[prop(rename = "QueryExecution")]
pub struct QueryExecutionMeta {
    results: Vec<QueryResultDatasetMeta>,
    total_elapsed_ms: u64,
}

/// Persistent connection configs, groups, OS keyring secrets, snippets, and SQL history.
#[module]
pub struct NavidogConfig;

#[module]
impl NavidogConfig {
    /// Loads saved connections, groups, and snippets.
    pub fn load_store() -> Result<StoreSnapshot, String> {
        let store = ConfigStore::new(app_data_root());
        Ok(StoreSnapshot {
            groups: store.load_groups().map_err(|e| e.to_string())?,
            connections: store.load_connections().map_err(|e| e.to_string())?,
            snippets: store.load_snippets().map_err(|e| e.to_string())?,
        })
    }

    /// Creates or updates a connection and optionally saves its secrets in OS keyring.
    pub fn save_connection(
        config: ConnectionConfig,
        db_password: Option<String>,
        ssh_secret: Option<String>,
    ) -> Result<ConnectionConfig, String> {
        let root = app_data_root();
        let store = ConfigStore::new(&root);
        let mut cfg = config;
        if cfg.id.trim().is_empty() {
            cfg.id = Uuid::new_v4().to_string();
        }

        let creds = open_credential_store(&root);
        if cfg.save_password {
            if let Some(pwd) = db_password.filter(|s| !s.is_empty()) {
                creds
                    .set_secret(&cfg.id, CredentialKind::DbPassword, &pwd)
                    .map_err(|e| e.to_string())?;
            }
        } else {
            let _ = creds.delete_secret(&cfg.id, CredentialKind::DbPassword);
        }

        if cfg.ssh.enabled && cfg.ssh.save_secret {
            if let Some(sec) = ssh_secret.filter(|s| !s.is_empty()) {
                creds
                    .set_secret(&cfg.id, CredentialKind::SshPassword, &sec)
                    .map_err(|e| e.to_string())?;
            }
        } else if !cfg.ssh.save_secret {
            let _ = creds.delete_secret(&cfg.id, CredentialKind::SshPassword);
        }

        let saved = cfg.clone();
        store.upsert_connection(cfg).map_err(|e| e.to_string())?;
        Ok(saved)
    }

    /// Removes a connection and clears its stored credentials.
    pub fn delete_connection(id: String) -> Result<bool, String> {
        let root = app_data_root();
        let store = ConfigStore::new(&root);
        let before = store.load_connections().map_err(|e| e.to_string())?.len();
        let after = store.delete_connection(&id).map_err(|e| e.to_string())?.len();
        let creds = open_credential_store(&root);
        let _ = creds.delete_all_for_connection(&id);
        if let Ok(mut reg) = session_registry().write() {
            reg.remove(&id);
        }
        Ok(after < before)
    }

    /// Creates or updates a connection group (rejecting cyclic `parent_id` chains).
    pub fn save_group(group: ConnectionGroup) -> Result<ConnectionGroup, String> {
        let store = ConfigStore::new(app_data_root());
        let mut group = group;
        if group.id.trim().is_empty() {
            group.id = Uuid::new_v4().to_string();
        }
        let mut groups = store.load_groups().map_err(|e| e.to_string())?;
        // Guard against self-parenting or cycles when nesting groups.
        if let Some(ref pid) = group.parent_id {
            if pid == &group.id {
                return Err("a group cannot be moved into itself".to_owned());
            }
            let mut cursor = Some(pid.as_str());
            let mut steps = 0usize;
            while let Some(cur) = cursor {
                if cur == group.id {
                    return Err("cannot create a cyclic group hierarchy".to_owned());
                }
                if steps > groups.len() {
                    break;
                }
                steps += 1;
                cursor = groups
                    .iter()
                    .find(|g| g.id == cur)
                    .and_then(|g| g.parent_id.as_deref());
            }
        }
        let saved = group.clone();
        if let Some(slot) = groups.iter_mut().find(|g| g.id == group.id) {
            *slot = group;
        } else {
            groups.push(group);
        }
        store.save_groups(&groups).map_err(|e| e.to_string())?;
        Ok(saved)
    }

    /// Deletes a connection group and promotes its child groups & connections to its parent.
    pub fn delete_group(id: String) -> Result<bool, String> {
        let store = ConfigStore::new(app_data_root());
        let mut groups = store.load_groups().map_err(|e| e.to_string())?;
        let deleted_parent = groups
            .iter()
            .find(|g| g.id == id)
            .and_then(|g| g.parent_id.clone());
        let before = groups.len();
        groups.retain(|g| g.id != id);
        for g in &mut groups {
            if g.parent_id.as_deref() == Some(id.as_str()) {
                g.parent_id = deleted_parent.clone();
            }
        }
        store.save_groups(&groups).map_err(|e| e.to_string())?;
        let mut conns = store.load_connections().map_err(|e| e.to_string())?;
        for c in &mut conns {
            if c.group_id.as_deref() == Some(id.as_str()) {
                c.group_id = deleted_parent.clone();
            }
        }
        store.save_connections(&conns).map_err(|e| e.to_string())?;
        Ok(groups.len() < before)
    }

    /// Parses a MySQL, PostgreSQL, or SQLite URI into a draft connection config.
    pub fn parse_uri(uri: String) -> Result<ParsedUriResult, String> {
        let parsed = parse_connection_uri(&uri).map_err(|e| e.to_string())?;
        Ok(ParsedUriResult {
            config: parsed.config,
            password: parsed.password,
        })
    }

    /// Checks whether a connection has a saved password in the encrypted vault without prompting.
    pub fn has_saved_password(connection_id: String) -> Result<bool, String> {
        credential_vault()
            .has_secret(&connection_id, CredentialKind::DbPassword)
            .map_err(|e| e.to_string())
    }

    /// Returns the secret vault's encryption mode (`"machine"` or `"master"`) and lock status.
    pub fn vault_status() -> Result<VaultStatus, String> {
        let status = credential_vault().status().map_err(|e| e.to_string())?;
        Ok(status)
    }

    /// Unlocks a master-password-protected vault once for the current session.
    pub fn unlock_vault(password: String) -> Result<VaultStatus, String> {
        let status = credential_vault()
            .unlock_master(&password)
            .map_err(|e| e.to_string())?;
        Ok(status)
    }

    /// Locks the vault in memory (clears cached key).
    pub fn lock_vault() -> Result<VaultStatus, String> {
        let status = credential_vault().lock().map_err(|e| e.to_string())?;
        Ok(status)
    }

    /// Sets or changes the single Master Password, re-encrypting all stored secrets atomically.
    pub fn set_master_password(
        new_password: String,
        current_password: Option<String>,
    ) -> Result<VaultStatus, String> {
        let status = credential_vault()
            .set_master_password(&new_password, current_password.as_deref())
            .map_err(|e| e.to_string())?;
        Ok(status)
    }

    /// Removes the Master Password and switches back to the single per-machine keychain key.
    pub fn clear_master_password(
        current_password: Option<String>,
    ) -> Result<VaultStatus, String> {
        let status = credential_vault()
            .clear_master_password(current_password.as_deref())
            .map_err(|e| e.to_string())?;
        Ok(status)
    }

    /// Lists recent SQL execution history entries.
    pub fn list_history(limit: u32) -> Result<Vec<SqlHistoryEntry>, String> {
        let root = app_data_root();
        let mut state = history_state()
            .lock()
            .map_err(|_| "history lock poisoned".to_owned())?;
        ensure_history_loaded(&mut state, &root)?;
        let take = (limit as usize).min(state.entries.len());
        Ok(state.entries[..take].to_vec())
    }

    /// Clears all SQL execution history.
    pub fn clear_history() -> Result<(), String> {
        let root = app_data_root();
        let _write_guard = history_write_lock().lock();
        if let Ok(mut state) = history_state().lock() {
            state.entries.clear();
            state.loaded = true;
        }
        let store = ConfigStore::new(root);
        store.clear_history().map_err(|e| e.to_string())
    }

    /// Lists recent in-memory SQL command logs across all database operations.
    pub fn list_command_logs(
        limit: u32,
        connection_id: Option<String>,
    ) -> Result<Vec<CommandLogEntry>, String> {
        Ok(command_log::list_command_logs(
            limit,
            connection_id.as_deref(),
        ))
    }

    /// Clears the in-memory SQL command log buffer.
    pub fn clear_command_logs() -> Result<(), String> {
        command_log::clear_command_logs();
        Ok(())
    }

    /// Saves or updates a reusable SQL snippet.
    pub fn save_snippet(snippet: SqlSnippet) -> Result<SqlSnippet, String> {
        let store = ConfigStore::new(app_data_root());
        let mut snippet = snippet;
        if snippet.id.trim().is_empty() {
            snippet.id = Uuid::new_v4().to_string();
        }
        let saved = snippet.clone();
        let mut snippets = store.load_snippets().map_err(|e| e.to_string())?;
        if let Some(slot) = snippets.iter_mut().find(|s| s.id == snippet.id) {
            *slot = snippet;
        } else {
            snippets.push(snippet);
        }
        store.save_snippets(&snippets).map_err(|e| e.to_string())?;
        Ok(saved)
    }

    /// Removes a saved SQL snippet.
    pub fn delete_snippet(id: String) -> Result<bool, String> {
        let store = ConfigStore::new(app_data_root());
        let mut snippets = store.load_snippets().map_err(|e| e.to_string())?;
        let before = snippets.len();
        snippets.retain(|s| s.id != id);
        store.save_snippets(&snippets).map_err(|e| e.to_string())?;
        Ok(snippets.len() < before)
    }

    /// Lists saved `.sql` query files under `profiles/<connection>/<database>[/<schema>]/`.
    pub fn list_saved_queries(
        connection_id: String,
        database: String,
        schema: Option<String>,
    ) -> Result<Vec<SavedQueryFile>, String> {
        let store = QueryStore::new(app_data_root());
        Ok(store
            .list(&connection_id, &database, schema.as_deref())
            .into_iter()
            
            .collect())
    }

    /// Reads the SQL contents of a saved `.sql` query file.
    pub fn read_saved_query(
        connection_id: String,
        database: String,
        schema: Option<String>,
        name: String,
    ) -> Result<String, String> {
        let store = QueryStore::new(app_data_root());
        store
            .read(&connection_id, &database, schema.as_deref(), &name)
            .map_err(|e| e.to_string())
    }

    /// Writes a `.sql` query file atomically under the connection's profile folder.
    pub fn save_saved_query(
        connection_id: String,
        database: String,
        schema: Option<String>,
        name: String,
        sql: String,
    ) -> Result<SavedQueryFile, String> {
        let store = QueryStore::new(app_data_root());
        let saved = store
            .write(&connection_id, &database, schema.as_deref(), &name, &sql)
            .map_err(|e| e.to_string())?;
        Ok(saved)
    }

    /// Deletes a saved `.sql` query file.
    pub fn delete_saved_query(
        connection_id: String,
        database: String,
        schema: Option<String>,
        name: String,
    ) -> Result<(), String> {
        let store = QueryStore::new(app_data_root());
        store
            .delete(&connection_id, &database, schema.as_deref(), &name)
            .map_err(|e| e.to_string())
    }

    /// Renames a saved `.sql` query file in place.
    pub fn rename_saved_query(
        connection_id: String,
        database: String,
        schema: Option<String>,
        old_name: String,
        new_name: String,
    ) -> Result<SavedQueryFile, String> {
        let store = QueryStore::new(app_data_root());
        let renamed = store
            .rename(
                &connection_id,
                &database,
                schema.as_deref(),
                &old_name,
                &new_name,
            )
            .map_err(|e| e.to_string())?;
        Ok(renamed)
    }

    /// Duplicates a saved `.sql` query file to `<name>_copyN.sql`.
    pub fn duplicate_saved_query(
        connection_id: String,
        database: String,
        schema: Option<String>,
        name: String,
    ) -> Result<SavedQueryFile, String> {
        let store = QueryStore::new(app_data_root());
        let copy = store
            .duplicate(&connection_id, &database, schema.as_deref(), &name)
            .map_err(|e| e.to_string())?;
        Ok(copy)
    }

    /// Toggles verbose DEBUG file logging at runtime without restarting the app.
    pub fn set_debug_logging(enabled: bool) -> Result<bool, String> {
        logging::set_debug_logging(enabled)
    }

    /// Returns whether verbose DEBUG file logging is currently enabled.
    pub fn is_debug_logging() -> bool {
        logging::is_debug_logging()
    }

    /// Returns the filesystem path where Navidog writes rolling log files.
    pub fn get_log_dir() -> String {
        logging::log_dir().to_string_lossy().into_owned()
    }

    /// Creates the log directory if needed and opens it in the OS file manager.
    pub fn open_log_dir() -> Result<String, String> {
        logging::open_log_dir()
    }

    /// Stores an in-process JSON workspace snapshot keyed by a per-storage token so
    /// full JS reloads (such as `Cmd+R` in the dev host) restore the live workspace
    /// instead of dropping back into the cold-startup Connection Manager.
    pub fn save_reload_snapshot(token: String, payload: String) {
        save_reload_snapshot_inner(token, payload);
    }

    /// Consumes and returns the stored in-process reload snapshot only when `token`
    /// matches, keeping isolated test runs and cold launches unaffected.
    pub fn take_reload_snapshot(token: String) -> Option<String> {
        take_reload_snapshot_inner(&token)
    }

    /// Returns true when an in-process reload snapshot is waiting to be restored,
    /// allowing the main window to stay open on frame 0 without a close/reopen flash.
    pub fn has_reload_snapshot() -> bool {
        reload_snapshot_store()
            .lock()
            .ok()
            .is_some_and(|guard| guard.is_some())
    }
}

/// Async multi-dialect database session, metadata, query, mutation, and maintenance API.
#[module]
pub struct NavidogDb;

#[module]
impl NavidogDb {
    /// Tests a connection config without persisting it to the active pool.
    pub async fn test_connection(
        config: ConnectionConfig,
        db_password: Option<String>,
        ssh_secret: Option<String>,
    ) -> Result<ConnectionStatusResult, String> {
        let root = app_data_root();
        let cfg = config;
        run_bg(async move {
            let creds = open_credential_store(&root);
            let resolved_pwd = match db_password.filter(|s| !s.is_empty()) {
                Some(p) => Some(p),
                None if cfg.save_password && !cfg.id.is_empty() => creds
                    .get_secret(&cfg.id, CredentialKind::DbPassword)
                    .ok()
                    .flatten(),
                None => None,
            };
            let resolved_ssh = match ssh_secret.filter(|s| !s.is_empty()) {
                Some(s) => Some(s),
                None if cfg.ssh.save_secret && !cfg.id.is_empty() => creds
                    .get_secret(&cfg.id, CredentialKind::SshPassword)
                    .ok()
                    .flatten(),
                None => None,
            };
            let (session, _) = open_driver_session(
                &cfg,
                &ConnectSecrets {
                    db_password: resolved_pwd,
                    ssh_secret: resolved_ssh,
                },
            )
            .await
            .map_err(|e| format!("{e:#}"))?;
            let latency_ms = session.ping().await.map_err(|e| format!("{e:#}"))?;
            let version = session
                .server_version()
                .await
                .unwrap_or_else(|_| cfg.dialect.display_name().to_owned());
            Ok(ConnectionStatusResult {
                ok: true,
                version,
                latency_ms,
                dialect: cfg.dialect,
            })
        })
        .await
    }

    /// Opens and registers an active session for a saved connection ID.
    pub async fn connect(
        connection_id: String,
        db_password: Option<String>,
        ssh_secret: Option<String>,
    ) -> Result<ConnectionStatusResult, String> {
        let root = app_data_root();
        run_bg(async move {
            let total_start = Instant::now();
            let store = ConfigStore::new(&root);
            let cfg = store
                .load_connections()
                .map_err(|e| e.to_string())?
                .into_iter()
                .find(|c| c.id == connection_id)
                .ok_or_else(|| format!("connection '{connection_id}' not found"))?;
            let creds_start = Instant::now();
            let creds = open_credential_store(&root);
            let resolved_pwd = match db_password.filter(|s| !s.is_empty()) {
                Some(p) => Some(p),
                None if cfg.save_password => creds
                    .get_secret(&cfg.id, CredentialKind::DbPassword)
                    .ok()
                    .flatten(),
                None => None,
            };
            let resolved_ssh = match ssh_secret.filter(|s| !s.is_empty()) {
                Some(s) => Some(s),
                None if cfg.ssh.save_secret => creds
                    .get_secret(&cfg.id, CredentialKind::SshPassword)
                    .ok()
                    .flatten(),
                None => None,
            };
            let creds_ms = creds_start.elapsed().as_millis() as u64;

            let driver_start = Instant::now();
            let (session, redis) = open_driver_session(
                &cfg,
                &ConnectSecrets {
                    db_password: resolved_pwd,
                    ssh_secret: resolved_ssh,
                },
            )
            .await
            .map_err(|e| {
                tracing::error!(
                    connection_id = %cfg.id,
                    connection_name = %cfg.name,
                    dialect = ?cfg.dialect,
                    elapsed_ms = total_start.elapsed().as_millis() as u64,
                    error = %format!("{e:#}"),
                    "database connection failed"
                );
                format!("{e:#}")
            })?;
            let driver_ms = driver_start.elapsed().as_millis() as u64;

            let ping_start = Instant::now();
            let latency_ms = session.ping().await.map_err(|e| {
                tracing::error!(
                    connection_id = %cfg.id,
                    connection_name = %cfg.name,
                    dialect = ?cfg.dialect,
                    error = %format!("{e:#}"),
                    "database ping failed after connect"
                );
                format!("{e:#}")
            })?;
            let ping_ms = ping_start.elapsed().as_millis() as u64;

            let version_start = Instant::now();
            let version = session
                .server_version()
                .await
                .unwrap_or_else(|_| cfg.dialect.display_name().to_owned());
            let version_ms = version_start.elapsed().as_millis() as u64;

            let session_id = NEXT_SESSION_ID.fetch_add(1, Ordering::Relaxed);
            let replaced_existing = {
                let mut reg = session_registry()
                    .write()
                    .map_err(|_| "session registry lock poisoned".to_owned())?;
                register_session_meta_cache(&connection_id, session_id);
                reg.insert(
                    connection_id.clone(),
                    ActiveSession {
                        id: session_id,
                        name: cfg.name.clone(),
                        dialect: cfg.dialect,
                        session,
                        redis,
                    },
                )
                .is_some()
            };
            if replaced_existing {
                redis_bridge::cancel_streams_for_connection(&connection_id);
            }

            let total_ms = total_start.elapsed().as_millis() as u64;
            tracing::info!(
                connection_id = %cfg.id,
                connection_name = %cfg.name,
                dialect = ?cfg.dialect,
                server_version = %version,
                latency_ms,
                total_ms,
                "connected to database"
            );
            tracing::debug!(
                connection_id = %cfg.id,
                host = %cfg.host,
                port = cfg.port,
                ssh_enabled = cfg.ssh.enabled,
                creds_ms,
                driver_ms,
                ping_ms,
                version_ms,
                total_ms,
                replaced_existing,
                "connect phase breakdown"
            );

            Ok(ConnectionStatusResult {
                ok: true,
                version,
                latency_ms,
                dialect: cfg.dialect,
            })
        })
        .await
    }

    /// Closes an active session.
    pub fn disconnect(connection_id: String) -> Result<bool, String> {
        redis_bridge::cancel_streams_for_connection(&connection_id);
        let mut reg = session_registry()
            .write()
            .map_err(|_| "session registry lock poisoned".to_owned())?;
        clear_session_meta_cache(&connection_id);
        let removed = reg.remove(&connection_id).is_some();
        if removed {
            tracing::info!(connection_id = %connection_id, "disconnected database session");
        }
        Ok(removed)
    }

    /// Returns whether a connection currently has an active session.
    pub fn is_connected(connection_id: String) -> bool {
        session_registry()
            .read()
            .map(|r| r.contains_key(&connection_id))
            .unwrap_or(false)
    }

    /// Lists databases available on the connected server.
    pub async fn list_databases(
        connection_id: String,
    ) -> Result<Vec<DatabaseInfo>, String> {
        let session = get_session(&connection_id)?;
        run_bg(async move {
            let start = Instant::now();
            let dbs = session.list_databases().await.map_err(|e| format!("{e:#}"))?;
            tracing::debug!(
                connection_id = %connection_id,
                count = dbs.len(),
                elapsed_ms = start.elapsed().as_millis() as u64,
                "list_databases completed"
            );
            Ok(dbs.into_iter().collect())
        })
        .await
    }

    /// Lists schemas inside a database (PostgreSQL / SQLite).
    pub async fn list_schemas(
        connection_id: String,
        database: Option<String>,
    ) -> Result<Vec<SchemaInfo>, String> {
        let session = get_session(&connection_id)?;
        run_bg(async move {
            let start = Instant::now();
            let schemas = session
                .list_schemas(database.as_deref())
                .await
                .map_err(|e| format!("{e:#}"))?;
            tracing::debug!(
                connection_id = %connection_id,
                database = ?database,
                count = schemas.len(),
                elapsed_ms = start.elapsed().as_millis() as u64,
                "list_schemas completed"
            );
            Ok(schemas.into_iter().collect())
        })
        .await
    }

    /// Lists objects (tables, views, functions, procedures, triggers, events).
    pub async fn list_objects(
        connection_id: String,
        database: Option<String>,
        schema: Option<String>,
        kind: ObjectKind,
    ) -> Result<Vec<ObjectSummary>, String> {
        let session = get_session(&connection_id)?;
        let obj_kind = kind;
        run_bg(async move {
            let start = Instant::now();
            let items = session
                .list_objects(database.as_deref(), schema.as_deref(), obj_kind)
                .await
                .map_err(|e| format!("{e:#}"))?;
            tracing::debug!(
                connection_id = %connection_id,
                database = ?database,
                schema = ?schema,
                kind = ?obj_kind,
                count = items.len(),
                elapsed_ms = start.elapsed().as_millis() as u64,
                "list_objects completed"
            );
            Ok(items.into_iter().collect())
        })
        .await
    }

    /// Returns complete metadata (columns, indexes, FKs, checks, triggers) for a table.
    pub async fn describe_table(
        connection_id: String,
        database: Option<String>,
        schema: Option<String>,
        table: String,
    ) -> Result<TableMetadata, String> {
        let (session_id, session) = get_session_with_id(&connection_id)?;
        run_bg(async move {
            let start = Instant::now();
            let meta_gen = meta_cache_generation(&connection_id);
            let meta = session
                .describe_table(database.as_deref(), schema.as_deref(), &table)
                .await
                .map_err(|e| format!("{e:#}"))?;
            tracing::debug!(
                connection_id = %connection_id,
                database = ?database,
                schema = ?schema,
                table = %table,
                columns = meta.columns.len(),
                indexes = meta.indexes.len(),
                elapsed_ms = start.elapsed().as_millis() as u64,
                "describe_table completed"
            );
            put_cached_table_meta(
                &connection_id,
                session_id,
                database.as_deref(),
                schema.as_deref(),
                &table,
                meta.clone(),
                meta_gen,
            );
            Ok(meta)
        })
        .await
    }

    /// Fetches the formatted DDL statement for an object.
    pub async fn object_ddl(
        connection_id: String,
        database: Option<String>,
        schema: Option<String>,
        kind: ObjectKind,
        name: String,
    ) -> Result<String, String> {
        let session = get_session(&connection_id)?;
        let obj_kind = kind;
        run_bg(async move {
            session
                .object_ddl(database.as_deref(), schema.as_deref(), obj_kind, &name)
                .await
                .map_err(|e| format!("{e:#}"))
        })
        .await
    }

    /// Reads a paginated, filtered, multi-sorted page into the in-process Rust dataset store
    /// and returns lightweight metadata (no row payload crosses JS).
    pub async fn read_page(
        connection_id: String,
        request: TableReadRequest,
    ) -> Result<PageDatasetMeta, String> {
        let (session_id, conn_name, dialect, session) = get_active(&connection_id)?;
        let req = request;
        run_bg(async move {
            let total_start = Instant::now();
            let meta_start = Instant::now();
            let mut meta_cache_hit = false;
            let cached_meta = match get_cached_table_meta(
                &connection_id,
                session_id,
                req.database.as_deref(),
                req.schema.as_deref(),
                &req.table,
            ) {
                Some(meta) => {
                    meta_cache_hit = true;
                    Some(meta)
                }
                None => {
                    let meta_gen = meta_cache_generation(&connection_id);
                    let fetched = session
                        .describe_table(req.database.as_deref(), req.schema.as_deref(), &req.table)
                        .await
                        .ok();
                    if let Some(ref meta) = fetched {
                        put_cached_table_meta(
                            &connection_id,
                            session_id,
                            req.database.as_deref(),
                            req.schema.as_deref(),
                            &req.table,
                            meta.clone(),
                            meta_gen,
                        );
                    }
                    fetched
                }
            };
            let meta_ms = meta_start.elapsed().as_millis() as u64;

            let query_start = Instant::now();
            let page = session
                .read_page_with_meta(&req, cached_meta.as_ref())
                .await
                .map_err(|e| {
                    let err_msg = format!("{e:#}");
                    record_command_log(
                        &connection_id,
                        &conn_name,
                        req.database.clone(),
                        dialect,
                        "table",
                        format!("SELECT * FROM {}", req.table),
                        total_start.elapsed().as_millis() as u64,
                        None,
                        Some(err_msg.clone()),
                    );
                    tracing::error!(
                        connection_id = %connection_id,
                        database = ?req.database,
                        schema = ?req.schema,
                        table = %req.table,
                        elapsed_ms = total_start.elapsed().as_millis() as u64,
                        error = %format!("{e:#}"),
                        "read_page failed"
                    );
                    err_msg
                })?;
            let query_ms = query_start.elapsed().as_millis() as u64;

            let ds_start = Instant::now();
            let row_count = page.rows.len();
            let columns = page.columns.clone();
            let dataset_id = insert_dataset(GridDataset::new(page.columns, page.rows));
            let dataset_insert_ms = ds_start.elapsed().as_millis() as u64;
            let total_ms = total_start.elapsed().as_millis() as u64;
            record_command_log(
                &connection_id,
                &conn_name,
                req.database.clone(),
                dialect,
                "table",
                &page.executed_sql,
                page.elapsed_ms,
                Some(row_count as u64),
                None,
            );

            tracing::info!(
                connection_id = %connection_id,
                table = %req.table,
                rows = row_count,
                page = req.page,
                page_size = req.page_size,
                elapsed_ms = total_ms,
                "read table page"
            );
            tracing::debug!(
                connection_id = %connection_id,
                database = ?req.database,
                schema = ?req.schema,
                table = %req.table,
                filters = req.filters.len(),
                has_raw_where = req.raw_where.as_deref().is_some_and(|s| !s.trim().is_empty()),
                sorts = req.sorts.len(),
                meta_cache_hit,
                meta_ms,
                driver_ms = query_ms,
                driver_reported_ms = page.elapsed_ms,
                dataset_insert_ms,
                total_ms,
                total_rows = ?page.total_rows,
                executed_sql = %logging::sql_preview(&page.executed_sql),
                "read_page phase breakdown"
            );

            Ok(PageDatasetMeta {
                dataset_id,
                columns,
                row_count,
                total_rows: page.total_rows,
                elapsed_ms: page.elapsed_ms,
                executed_sql: page.executed_sql,
            })
        })
        .await
    }

    /// Previews dialect-accurate SQL statements for staged Table Viewer edits without executing.
    pub fn preview_changes(
        dialect: Dialect,
        schema: Option<String>,
        table: String,
        changes: Vec<RowChange>,
    ) -> Result<Vec<String>, String> {
        build_row_change_sql(dialect, schema.as_deref(), &table, &changes)
            .map_err(|e| format!("{e:#}"))
    }

    /// Previews dialect-accurate SQL statements directly from a Rust `GridDataset`.
    pub fn preview_dataset_changes(
        dataset_id: u64,
        dialect: Dialect,
        schema: Option<String>,
        table: String,
    ) -> Result<Vec<String>, String> {
        let ds = get_dataset(dataset_id)
            .ok_or_else(|| format!("dataset {dataset_id} not found"))?;
        let changes = ds
            .read()
            .map_err(|_| "dataset lock poisoned".to_owned())?
            .build_row_changes();
        build_row_change_sql(dialect, schema.as_deref(), &table, &changes)
            .map_err(|e| format!("{e:#}"))
    }

    /// Applies staged Table Viewer edits inside a single database transaction.
    pub async fn apply_changes(
        connection_id: String,
        database: Option<String>,
        schema: Option<String>,
        table: String,
        changes: Vec<RowChange>,
    ) -> Result<Vec<String>, String> {
        let (_, conn_name, dialect, session) = get_active(&connection_id)?;
        run_bg(async move {
            let start = Instant::now();
            let res = session
                .apply_changes(database.as_deref(), schema.as_deref(), &table, &changes)
                .await
                .map_err(|e| format!("{e:#}"));
            let elapsed_ms = start.elapsed().as_millis() as u64;
            match &res {
                Ok(stmts) => record_command_log(
                    &connection_id,
                    &conn_name,
                    database,
                    dialect,
                    "table-edit",
                    stmts.join(";\n"),
                    elapsed_ms,
                    None,
                    None,
                ),
                Err(err) => record_command_log(
                    &connection_id,
                    &conn_name,
                    database,
                    dialect,
                    "table-edit",
                    format!("-- apply_changes on {table} ({} changes)", changes.len()),
                    elapsed_ms,
                    None,
                    Some(err.clone()),
                ),
            }
            res
        })
        .await
    }

    /// Applies staged edits directly from a Rust `GridDataset` inside a single transaction.
    pub async fn apply_dataset_changes(
        connection_id: String,
        dataset_id: u64,
        database: Option<String>,
        schema: Option<String>,
        table: String,
    ) -> Result<Vec<String>, String> {
        let (_, conn_name, dialect, session) = get_active(&connection_id)?;
        let ds = get_dataset(dataset_id)
            .ok_or_else(|| format!("dataset {dataset_id} not found"))?;
        let changes = ds
            .read()
            .map_err(|_| "dataset lock poisoned".to_owned())?
            .build_row_changes();
        run_bg(async move {
            let start = Instant::now();
            let res = session
                .apply_changes(database.as_deref(), schema.as_deref(), &table, &changes)
                .await
                .map_err(|e| format!("{e:#}"));
            let elapsed_ms = start.elapsed().as_millis() as u64;
            match res {
                Ok(executed) => {
                    record_command_log(
                        &connection_id,
                        &conn_name,
                        database,
                        dialect,
                        "table-edit",
                        executed.join(";\n"),
                        elapsed_ms,
                        None,
                        None,
                    );
                    // Fold committed changes into base_rows immediately so a subsequent refresh
                    // failure can never replay already-committed inserts/updates/deletes.
                    if let Ok(mut guard) = ds.write() {
                        guard.mark_changes_applied();
                    }
                    Ok(executed)
                }
                Err(err) => {
                    record_command_log(
                        &connection_id,
                        &conn_name,
                        database,
                        dialect,
                        "table-edit",
                        format!("-- apply_dataset_changes on {table} ({} changes)", changes.len()),
                        elapsed_ms,
                        None,
                        Some(err.clone()),
                    );
                    Err(err)
                }
            }
        })
        .await
    }

    /// Executes one or more SQL statements, stores result sets in the Rust dataset store,
    /// and logs the run in SQL history.
    pub async fn execute_sql(
        connection_id: String,
        database: Option<String>,
        sql: String,
    ) -> Result<QueryExecutionMeta, String> {
        let (session_id, conn_name, dialect, session) = get_active(&connection_id)?;
        let root = app_data_root();
        let conn_id_for_log = connection_id.clone();
        let db_for_log = database.clone();
        let sql_for_log = sql.clone();
        run_bg(async move {
            let total_start = Instant::now();
            let driver_start = Instant::now();
            let res = session.execute_sql(database.as_deref(), &sql).await;
            let driver_ms = driver_start.elapsed().as_millis() as u64;
            let had_ddl = navidog_sql::contains_ddl_statement(dialect, &sql_for_log);
            if had_ddl {
                invalidate_connection_meta_cache(&conn_id_for_log);
            }
            match res {
                Ok(mut exec) => {
                    let enrich_start = Instant::now();
                    let mut meta_hits = 0usize;
                    let mut meta_misses = 0usize;
                    // Enrich single-table SELECT results with target table + primary key info for inline editing.
                    for r in &mut exec.results {
                        if r.columns.is_empty() {
                            continue;
                        }
                        if let Some((schema, table)) =
                            navidog_sql::editable_source_table(dialect, &r.statement)
                        {
                            r.editable_table = Some(table.clone());
                            r.editable_schema = schema.clone();
                            let meta = match get_cached_table_meta(
                                &conn_id_for_log,
                                session_id,
                                db_for_log.as_deref(),
                                schema.as_deref(),
                                &table,
                            ) {
                                Some(m) => {
                                    meta_hits += 1;
                                    Some(m)
                                }
                                None => {
                                    meta_misses += 1;
                                    let meta_gen = meta_cache_generation(&conn_id_for_log);
                                    let fetched = session
                                        .describe_table(
                                            db_for_log.as_deref(),
                                            schema.as_deref(),
                                            &table,
                                        )
                                        .await
                                        .ok();
                                    if let Some(ref m) = fetched {
                                        put_cached_table_meta(
                                            &conn_id_for_log,
                                            session_id,
                                            db_for_log.as_deref(),
                                            schema.as_deref(),
                                            &table,
                                            m.clone(),
                                            meta_gen,
                                        );
                                    }
                                    fetched
                                }
                            };
                            if let Some(meta) = meta {
                                for col in &mut r.columns {
                                    if let Some(cm) = meta
                                        .columns
                                        .iter()
                                        .find(|c| c.name.eq_ignore_ascii_case(&col.name))
                                    {
                                        if cm.primary_key {
                                            col.primary_key = true;
                                        }
                                        if col.data_type.is_empty() {
                                            col.data_type = cm.data_type.clone();
                                        }
                                        if col.comment.is_none() {
                                            col.comment = cm.comment.clone();
                                        }
                                    }
                                }
                            }
                        }
                    }
                    let enrich_ms = enrich_start.elapsed().as_millis() as u64;
                    let stmt_count = exec.results.len();
                    let total_rows: u64 = exec.results.iter().map(|r| r.affected_rows).sum();
                    let sql_preview = logging::sql_preview(&sql_for_log);
                    record_history_async(
                        root,
                        SqlHistoryEntry::success(
                            conn_id_for_log.clone(),
                            conn_name.clone(),
                            db_for_log.clone(),
                            dialect,
                            sql_for_log.clone(),
                            exec.total_elapsed_ms,
                            Some(total_rows),
                        ),
                    );
                    let ds_start = Instant::now();
                    let meta_results: Vec<QueryResultDatasetMeta> = exec
                        .results
                        .into_iter()
                        .map(|r| {
                            let row_count = r.rows.len();
                            let columns = r.columns.clone();
                            let dataset_id = if !r.columns.is_empty() {
                                Some(insert_dataset(GridDataset::new(r.columns, r.rows)))
                            } else {
                                None
                            };
                            QueryResultDatasetMeta {
                                dataset_id,
                                statement: r.statement,
                                columns,
                                row_count,
                                affected_rows: r.affected_rows,
                                elapsed_ms: r.elapsed_ms,
                                message: r.message,
                                editable_table: r.editable_table,
                                editable_schema: r.editable_schema,
                            }
                        })
                        .collect();
                    let dataset_insert_ms = ds_start.elapsed().as_millis() as u64;
                    let total_ms = total_start.elapsed().as_millis() as u64;

                    record_command_log(
                        &conn_id_for_log,
                        &conn_name,
                        db_for_log.clone(),
                        dialect,
                        "query",
                        &sql_for_log,
                        exec.total_elapsed_ms,
                        Some(total_rows as u64),
                        None,
                    );

                    tracing::info!(
                        connection_id = %conn_id_for_log,
                        connection_name = %conn_name,
                        dialect = ?dialect,
                        statements = stmt_count,
                        total_rows,
                        elapsed_ms = total_ms,
                        "executed sql"
                    );
                    tracing::debug!(
                        connection_id = %conn_id_for_log,
                        database = ?db_for_log,
                        dialect = ?dialect,
                        driver_ms,
                        driver_reported_ms = exec.total_elapsed_ms,
                        enrich_ms,
                        meta_hits,
                        meta_misses,
                        had_ddl,
                        dataset_insert_ms,
                        total_ms,
                        sql = %sql_preview,
                        "execute_sql phase breakdown"
                    );
                    Ok(QueryExecutionMeta {
                        results: meta_results,
                        total_elapsed_ms: exec.total_elapsed_ms,
                    })
                }
                Err(err) => {
                    let msg = format!("{err:#}");
                    record_command_log(
                        &conn_id_for_log,
                        &conn_name,
                        db_for_log.clone(),
                        dialect,
                        "query",
                        &sql_for_log,
                        driver_ms,
                        None,
                        Some(msg.clone()),
                    );
                    let sanitized_err = logging::sanitize_error(&err);
                    let sql_preview = logging::sql_preview(&sql_for_log);
                    tracing::error!(
                        connection_id = %conn_id_for_log,
                        connection_name = %conn_name,
                        dialect = ?dialect,
                        elapsed_ms = total_start.elapsed().as_millis() as u64,
                        error = %sanitized_err,
                        "sql execution failed"
                    );
                    tracing::debug!(
                        connection_id = %conn_id_for_log,
                        database = ?db_for_log,
                        driver_ms,
                        sql = %sql_preview,
                        "failed sql preview"
                    );
                    record_history_async(
                        root,
                        SqlHistoryEntry::failure(
                            conn_id_for_log,
                            conn_name,
                            db_for_log,
                            dialect,
                            sql_for_log,
                            0,
                            msg.clone(),
                        ),
                    );
                    Err(msg)
                }
            }
        })
        .await
    }

    /// Runs `EXPLAIN` / `EXPLAIN QUERY PLAN` for a SQL statement and stores the plan in the dataset store.
    pub async fn explain_sql(
        connection_id: String,
        database: Option<String>,
        sql: String,
    ) -> Result<QueryResultDatasetMeta, String> {
        let (_, conn_name, dialect, session) = get_active(&connection_id)?;
        run_bg(async move {
            let start = Instant::now();
            let plan = session
                .explain_sql(database.as_deref(), &sql)
                .await
                .map_err(|e| {
                    let err = format!("{e:#}");
                    record_command_log(
                        &connection_id,
                        &conn_name,
                        database.clone(),
                        dialect,
                        "explain",
                        format!("EXPLAIN {sql}"),
                        start.elapsed().as_millis() as u64,
                        None,
                        Some(err.clone()),
                    );
                    err
                })?;
            record_command_log(
                &connection_id,
                &conn_name,
                database,
                dialect,
                "explain",
                &plan.statement,
                plan.elapsed_ms,
                Some(plan.rows.len() as u64),
                None,
            );
            let row_count = plan.rows.len();
            let columns = plan.columns.clone();
            let dataset_id = if !plan.columns.is_empty() {
                Some(insert_dataset(GridDataset::new(plan.columns, plan.rows)))
            } else {
                None
            };
            Ok(QueryResultDatasetMeta {
                dataset_id,
                statement: plan.statement,
                columns,
                row_count,
                affected_rows: plan.affected_rows,
                elapsed_ms: plan.elapsed_ms,
                message: plan.message,
                editable_table: plan.editable_table,
                editable_schema: plan.editable_schema,
            })
        })
        .await
    }

    /// Begins an explicit transaction on the connection session.
    pub async fn begin_tx(connection_id: String) -> Result<(), String> {
        let (_, conn_name, dialect, session) = get_active(&connection_id)?;
        run_bg(async move {
            let start = Instant::now();
            let res = session.begin_tx().await.map_err(|e| format!("{e:#}"));
            record_command_log(
                &connection_id,
                &conn_name,
                None,
                dialect,
                "tx",
                "BEGIN",
                start.elapsed().as_millis() as u64,
                None,
                res.as_ref().err().cloned(),
            );
            res
        })
        .await
    }

    /// Commits the active explicit transaction.
    pub async fn commit_tx(connection_id: String) -> Result<(), String> {
        let (_, conn_name, dialect, session) = get_active(&connection_id)?;
        run_bg(async move {
            let start = Instant::now();
            let res = session.commit_tx().await.map_err(|e| format!("{e:#}"));
            record_command_log(
                &connection_id,
                &conn_name,
                None,
                dialect,
                "tx",
                "COMMIT",
                start.elapsed().as_millis() as u64,
                None,
                res.as_ref().err().cloned(),
            );
            res
        })
        .await
    }

    /// Rolls back the active explicit transaction.
    pub async fn rollback_tx(connection_id: String) -> Result<(), String> {
        let (_, conn_name, dialect, session) = get_active(&connection_id)?;
        run_bg(async move {
            let start = Instant::now();
            let res = session.rollback_tx().await.map_err(|e| format!("{e:#}"));
            record_command_log(
                &connection_id,
                &conn_name,
                None,
                dialect,
                "tx",
                "ROLLBACK",
                start.elapsed().as_millis() as u64,
                None,
                res.as_ref().err().cloned(),
            );
            // Rolling back a transaction may revert DDL whose schema was cached mid-transaction.
            invalidate_connection_meta_cache(&connection_id);
            res
        })
        .await
    }

    /// Runs a dialect-specific table maintenance action.
    pub async fn maintain_table(
        connection_id: String,
        database: Option<String>,
        schema: Option<String>,
        table: String,
        action: MaintenanceAction,
    ) -> Result<MaintenanceOutput, String> {
        let (_, conn_name, dialect, session) = get_active(&connection_id)?;
        let act = action;
        run_bg(async move {
            let start = Instant::now();
            let out = session
                .maintain_table(database.as_deref(), schema.as_deref(), &table, act)
                .await
                .map_err(|e| {
                    let err = format!("{e:#}");
                    record_command_log(
                        &connection_id,
                        &conn_name,
                        database.clone(),
                        dialect,
                        "maintenance",
                        format!("{act:?} {table}"),
                        start.elapsed().as_millis() as u64,
                        None,
                        Some(err.clone()),
                    );
                    err
                })?;
            record_command_log(
                &connection_id,
                &conn_name,
                database,
                dialect,
                "maintenance",
                &out.sql,
                out.elapsed_ms,
                None,
                None,
            );
            Ok(out)
        })
        .await
    }

    /// Creates a new database on the connected server.
    pub async fn create_database(
        connection_id: String,
        name: String,
        charset: Option<String>,
        collation: Option<String>,
    ) -> Result<(), String> {
        let session = get_session(&connection_id)?;
        run_bg(async move {
            session
                .create_database(&name, charset.as_deref(), collation.as_deref())
                .await
                .map_err(|e| format!("{e:#}"))
        })
        .await
    }

    /// Creates a new schema inside a database.
    pub async fn create_schema(
        connection_id: String,
        database: Option<String>,
        name: String,
        owner: Option<String>,
    ) -> Result<(), String> {
        let session = get_session(&connection_id)?;
        run_bg(async move {
            session
                .create_schema(database.as_deref(), &name, owner.as_deref())
                .await
                .map_err(|e| format!("{e:#}"))
        })
        .await
    }

    /// Drops an object (table, view, function, procedure, trigger, event).
    pub async fn drop_object(
        connection_id: String,
        database: Option<String>,
        schema: Option<String>,
        kind: ObjectKind,
        name: String,
    ) -> Result<(), String> {
        let (_, conn_name, dialect, session) = get_active(&connection_id)?;
        let obj_kind = kind;
        run_bg(async move {
            let start = Instant::now();
            let logged_sql = format_drop_object_sql(
                dialect,
                database.as_deref(),
                schema.as_deref(),
                obj_kind,
                &name,
            );
            let res = session
                .drop_object(database.as_deref(), schema.as_deref(), obj_kind, &name)
                .await
                .map_err(|e| format!("{e:#}"));
            record_command_log(
                &connection_id,
                &conn_name,
                database,
                dialect,
                "ddl",
                logged_sql,
                start.elapsed().as_millis() as u64,
                None,
                res.as_ref().err().cloned(),
            );
            res?;
            invalidate_connection_meta_cache(&connection_id);
            Ok(())
        })
        .await
    }

    /// Renames a table or view.
    pub async fn rename_object(
        connection_id: String,
        database: Option<String>,
        schema: Option<String>,
        kind: ObjectKind,
        old_name: String,
        new_name: String,
    ) -> Result<(), String> {
        let session = get_session(&connection_id)?;
        let obj_kind = kind;
        run_bg(async move {
            session
                .rename_object(
                    database.as_deref(),
                    schema.as_deref(),
                    obj_kind,
                    &old_name,
                    &new_name,
                )
                .await
                .map_err(|e| format!("{e:#}"))?;
            invalidate_connection_meta_cache(&connection_id);
            Ok(())
        })
        .await
    }

    /// Duplicates a table's structure (and optionally copies all rows).
    pub async fn duplicate_table(
        connection_id: String,
        database: Option<String>,
        schema: Option<String>,
        source: String,
        target: String,
        with_data: bool,
    ) -> Result<(), String> {
        let session = get_session(&connection_id)?;
        run_bg(async move {
            session
                .duplicate_table(
                    database.as_deref(),
                    schema.as_deref(),
                    &source,
                    &target,
                    with_data,
                )
                .await
                .map_err(|e| format!("{e:#}"))
        })
        .await
    }

    /// Truncates a table.
    pub async fn truncate_table(
        connection_id: String,
        database: Option<String>,
        schema: Option<String>,
        table: String,
    ) -> Result<(), String> {
        let (_, conn_name, dialect, session) = get_active(&connection_id)?;
        run_bg(async move {
            let start = Instant::now();
            let logged_sql = format_truncate_table_sql(
                dialect,
                database.as_deref(),
                schema.as_deref(),
                &table,
            );
            let res = session
                .truncate_table(database.as_deref(), schema.as_deref(), &table)
                .await
                .map_err(|e| format!("{e:#}"));
            record_command_log(
                &connection_id,
                &conn_name,
                database,
                dialect,
                "ddl",
                logged_sql,
                start.elapsed().as_millis() as u64,
                None,
                res.as_ref().err().cloned(),
            );
            res
        })
        .await
    }

    /// Empties a table via `DELETE FROM`.
    pub async fn empty_table(
        connection_id: String,
        database: Option<String>,
        schema: Option<String>,
        table: String,
    ) -> Result<(), String> {
        let (_, conn_name, dialect, session) = get_active(&connection_id)?;
        run_bg(async move {
            let start = Instant::now();
            let logged_sql = format_empty_table_sql(
                dialect,
                database.as_deref(),
                schema.as_deref(),
                &table,
            );
            let res = session
                .empty_table(database.as_deref(), schema.as_deref(), &table)
                .await
                .map_err(|e| format!("{e:#}"));
            record_command_log(
                &connection_id,
                &conn_name,
                database,
                dialect,
                "ddl",
                logged_sql,
                start.elapsed().as_millis() as u64,
                None,
                res.as_ref().err().cloned(),
            );
            res
        })
        .await
    }
}

fn qualify_ddl_target(
    dialect: Dialect,
    database: Option<&str>,
    schema: Option<&str>,
    name: &str,
) -> String {
    let scope = match dialect {
        Dialect::Postgres => Some(schema.filter(|s| !s.is_empty()).unwrap_or("public")),
        Dialect::MySql | Dialect::MariaDb | Dialect::Sqlite | Dialect::Redis => {
            schema.or(database).filter(|s| !s.is_empty())
        }
    };
    quote_table(dialect, scope, name)
}

fn format_drop_object_sql(
    dialect: Dialect,
    database: Option<&str>,
    schema: Option<&str>,
    kind: ObjectKind,
    name: &str,
) -> String {
    let target = qualify_ddl_target(dialect, database, schema, name);
    let kw = match kind {
        ObjectKind::Table => "TABLE",
        ObjectKind::View => "VIEW",
        ObjectKind::Function => "FUNCTION",
        ObjectKind::Procedure => "PROCEDURE",
        ObjectKind::Trigger => "TRIGGER",
        ObjectKind::Event => "EVENT",
    };
    format!("DROP {kw} IF EXISTS {target};")
}

fn format_truncate_table_sql(
    dialect: Dialect,
    database: Option<&str>,
    schema: Option<&str>,
    table: &str,
) -> String {
    let target = qualify_ddl_target(dialect, database, schema, table);
    if dialect == Dialect::Sqlite {
        format!("DELETE FROM {target};")
    } else {
        format!("TRUNCATE TABLE {target};")
    }
}

fn format_empty_table_sql(
    dialect: Dialect,
    database: Option<&str>,
    schema: Option<&str>,
    table: &str,
) -> String {
    let target = qualify_ddl_target(dialect, database, schema, table);
    format!("DELETE FROM {target};")
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, JsObject)]
#[serde(rename_all = "camelCase")]
pub struct DatasetCellInput {
    pub row: u32,
    pub col: u32,
    pub text: String,
}

/// In-process tabular dataset operations (on-demand cell/row inspection, staged mutations,
/// clipboard matrix copy/paste, and explicit disposal) without shipping full row arrays to JS.
#[module]
pub struct NavidogDataset;

#[module]
impl NavidogDataset {
    /// Frees a dataset handle and its backing rows from Rust memory.
    pub fn dispose(dataset_id: u64) -> bool {
        remove_dataset(dataset_id)
    }

    /// Returns lightweight row count and pending staged-edit counts for a dataset.
    pub fn stats(dataset_id: u64) -> Result<DatasetStats, String> {
        let ds = get_dataset(dataset_id)
            .ok_or_else(|| format!("dataset {dataset_id} not found"))?;
        let guard = ds
            .read()
            .map_err(|_| "dataset lock poisoned".to_owned())?;
        Ok(guard.stats())
    }

    /// Reads one typed `CellValue` on demand.
    pub fn get_cell(
        dataset_id: u64,
        row: u32,
        col: u32,
    ) -> Result<Option<CellValue>, String> {
        let ds = get_dataset(dataset_id)
            .ok_or_else(|| format!("dataset {dataset_id} not found"))?;
        let guard = ds
            .read()
            .map_err(|_| "dataset lock poisoned".to_owned())?;
        Ok(guard.cell(row as usize, col as usize).cloned())
    }

    /// Reads lossless cell text, kind, and raw bytes (if binary) without JS numeric rounding.
    pub fn get_cell_detail(
        dataset_id: u64,
        row: u32,
        col: u32,
    ) -> Result<Option<DatasetCellDetail>, String> {
        let ds = get_dataset(dataset_id)
            .ok_or_else(|| format!("dataset {dataset_id} not found"))?;
        let guard = ds
            .read()
            .map_err(|_| "dataset lock poisoned".to_owned())?;
        Ok(guard.cell_detail(row as usize, col as usize))
    }

    /// Reads one row's values, original values, dirty columns, and delete status (Inspector Row Details).
    pub fn get_row_snapshot(
        dataset_id: u64,
        row: u32,
    ) -> Result<Option<DatasetRowSnapshot>, String> {
        let ds = get_dataset(dataset_id)
            .ok_or_else(|| format!("dataset {dataset_id} not found"))?;
        let guard = ds
            .read()
            .map_err(|_| "dataset lock poisoned".to_owned())?;
        Ok(guard.row_snapshot(row as usize))
    }

    /// Sets a single cell to a typed `CellValue` and returns updated `DatasetStats`.
    pub fn set_cell(
        dataset_id: u64,
        row: u32,
        col: u32,
        value: CellValue,
    ) -> Result<DatasetStats, String> {
        let ds = get_dataset(dataset_id)
            .ok_or_else(|| format!("dataset {dataset_id} not found"))?;
        let mut guard = ds
            .write()
            .map_err(|_| "dataset lock poisoned".to_owned())?;
        guard.set_cell_value(row as usize, col as usize, value);
        Ok(guard.stats())
    }

    /// Commits raw text input into a single cell (preserving SQL/existing type) and returns `DatasetStats`.
    pub fn set_cell_input(
        dataset_id: u64,
        row: u32,
        col: u32,
        text: String,
    ) -> Result<DatasetStats, String> {
        let ds = get_dataset(dataset_id)
            .ok_or_else(|| format!("dataset {dataset_id} not found"))?;
        let mut guard = ds
            .write()
            .map_err(|_| "dataset lock poisoned".to_owned())?;
        guard.set_cell_from_input(row as usize, col as usize, &text);
        Ok(guard.stats())
    }

    /// Commits a batch of raw text cell inputs as a single undo step and returns `DatasetStats`.
    pub fn set_cells_input(
        dataset_id: u64,
        edits: Vec<DatasetCellInput>,
    ) -> Result<DatasetStats, String> {
        let ds = get_dataset(dataset_id)
            .ok_or_else(|| format!("dataset {dataset_id} not found"))?;
        let batch: Vec<(usize, usize, String)> = edits
            .into_iter()
            .map(|e| (e.row as usize, e.col as usize, e.text))
            .collect();
        let mut guard = ds
            .write()
            .map_err(|_| "dataset lock poisoned".to_owned())?;
        guard.set_cells_from_input(&batch);
        Ok(guard.stats())
    }

    /// Appends a blank pending insert row and returns updated `DatasetStats`.
    pub fn add_row(dataset_id: u64) -> Result<DatasetStats, String> {
        let ds = get_dataset(dataset_id)
            .ok_or_else(|| format!("dataset {dataset_id} not found"))?;
        let mut guard = ds
            .write()
            .map_err(|_| "dataset lock poisoned".to_owned())?;
        guard.add_empty_row();
        Ok(guard.stats())
    }

    /// Duplicates an existing row into pending inserts and returns updated `DatasetStats`.
    pub fn duplicate_row(dataset_id: u64, row: u32) -> Result<DatasetStats, String> {
        let ds = get_dataset(dataset_id)
            .ok_or_else(|| format!("dataset {dataset_id} not found"))?;
        let mut guard = ds
            .write()
            .map_err(|_| "dataset lock poisoned".to_owned())?;
        guard.duplicate_row(row as usize);
        Ok(guard.stats())
    }

    /// Marks or toggles row deletion (and drops pending inserted rows), returning `DatasetStats`.
    pub fn delete_rows(
        dataset_id: u64,
        rows: Vec<u32>,
        toggle: bool,
    ) -> Result<DatasetStats, String> {
        let ds = get_dataset(dataset_id)
            .ok_or_else(|| format!("dataset {dataset_id} not found"))?;
        let indices: Vec<usize> = rows.into_iter().map(|r| r as usize).collect();
        let mut guard = ds
            .write()
            .map_err(|_| "dataset lock poisoned".to_owned())?;
        guard.delete_rows(&indices, toggle);
        Ok(guard.stats())
    }

    /// Discards all staged edits, pending inserts, and pending deletes, returning `DatasetStats`.
    pub fn discard_changes(dataset_id: u64) -> Result<DatasetStats, String> {
        let ds = get_dataset(dataset_id)
            .ok_or_else(|| format!("dataset {dataset_id} not found"))?;
        let mut guard = ds
            .write()
            .map_err(|_| "dataset lock poisoned".to_owned())?;
        guard.discard_changes();
        Ok(guard.stats())
    }

    /// Reverts the most recent staged mutation (edit, insert, delete, paste), returning `DatasetStats`.
    pub fn undo_change(dataset_id: u64) -> Result<DatasetStats, String> {
        let ds = get_dataset(dataset_id)
            .ok_or_else(|| format!("dataset {dataset_id} not found"))?;
        let mut guard = ds
            .write()
            .map_err(|_| "dataset lock poisoned".to_owned())?;
        guard.undo_change();
        Ok(guard.stats())
    }

    /// Applies a TSV clipboard matrix directly into the dataset in Rust and returns `DatasetStats`.
    pub fn paste_tsv(
        dataset_id: u64,
        text: String,
        anchor_row: u32,
        anchor_col: u32,
        display_to_orig: Vec<u32>,
        treat_null_literal: bool,
    ) -> Result<DatasetStats, String> {
        let ds = get_dataset(dataset_id)
            .ok_or_else(|| format!("dataset {dataset_id} not found"))?;
        let map: Vec<usize> = display_to_orig.into_iter().map(|c| c as usize).collect();
        let mut guard = ds
            .write()
            .map_err(|_| "dataset lock poisoned".to_owned())?;
        guard.apply_tsv_paste(
            &text,
            anchor_row as usize,
            anchor_col as usize,
            &map,
            treat_null_literal,
        );
        Ok(guard.stats())
    }

    /// Formats a rectangular selection (`tsv`, `csv`, `json`, `insert`) directly from Rust memory.
    pub fn format_selection(
        dataset_id: u64,
        format: String,
        rows: Vec<u32>,
        cols: Vec<u32>,
        dialect: Dialect,
        table: String,
    ) -> Result<String, String> {
        let ds = get_dataset(dataset_id)
            .ok_or_else(|| format!("dataset {dataset_id} not found"))?;
        let row_indices: Vec<usize> = rows.into_iter().map(|r| r as usize).collect();
        let col_indices: Vec<usize> = cols.into_iter().map(|c| c as usize).collect();
        let dialect_str = match dialect {
            Dialect::MySql => "mysql",
            Dialect::MariaDb => "mariadb",
            Dialect::Postgres => "postgres",
            Dialect::Sqlite => "sqlite",
            Dialect::Redis => "redis",
        };
        let guard = ds
            .read()
            .map_err(|_| "dataset lock poisoned".to_owned())?;
        Ok(guard.format_selection(&format, &row_indices, &col_indices, dialect_str, &table))
    }
}

/// Dialect-aware SQL statement splitting, formatting, and context-aware completion.
#[module]
pub struct NavidogSql;

#[module]
impl NavidogSql {
    /// Splits a SQL script into individual statements with byte offsets.
    pub fn split_statements(
        dialect: Dialect,
        sql: String,
    ) -> Result<Vec<SqlStatement>, String> {
        Ok(split_statements(dialect, &sql)
            .into_iter()
            
            .collect())
    }

    /// Returns the statement enclosing `offset`, or `null` if none.
    pub fn statement_at_offset(
        dialect: Dialect,
        sql: String,
        offset: u32,
    ) -> Result<Option<SqlStatement>, String> {
        Ok(statement_at_offset(dialect, &sql, offset as usize))
    }

    /// Formats a SQL script with normalized keyword casing and clause line breaks.
    pub fn format(dialect: Dialect, sql: String) -> Result<String, String> {
        Ok(format_sql(dialect, &sql))
    }

    /// Computes context-aware SQL completion candidates at `offset`.
    pub fn complete(
        dialect: Dialect,
        sql: String,
        offset: u32,
        catalog: CompletionCatalog,
    ) -> Result<Vec<CompletionItem>, String> {
        Ok(complete_sql(dialect, &sql, offset as usize, &catalog)
            .into_iter()
            
            .collect())
    }

    /// Classifies the execution risk level (`read-only`, `dml-write`, `ddl`, `destructive`) of SQL statements.
    pub fn classify_risk(
        dialect: Dialect,
        sql: String,
    ) -> Result<SqlRiskClassification, String> {
        Ok(classify_sql_risk(dialect, &sql))
    }
}

fn active_ai_runs() -> &'static Mutex<HashMap<String, CancellationToken>> {
    static RUNS: OnceLock<Mutex<HashMap<String, CancellationToken>>> = OnceLock::new();
    RUNS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn pending_ai_approvals() -> &'static Mutex<HashMap<String, oneshot::Sender<bool>>> {
    static APPROVALS: OnceLock<Mutex<HashMap<String, oneshot::Sender<bool>>>> = OnceLock::new();
    APPROVALS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn format_vault_err(err: anyhow::Error) -> String {
    if err.downcast_ref::<CryptoError>().is_some_and(|e| matches!(e, CryptoError::Locked))
        || err.to_string().to_ascii_lowercase().contains("locked")
    {
        format!("VAULT_LOCKED: {err}")
    } else {
        format!("{err:#}")
    }
}

fn enrich_ai_profiles(mut profiles: Vec<AiProfile>) -> Vec<AiProfile> {
    let vault = credential_vault();
    for p in &mut profiles {
        let slot = ai_profile_secret_slot(&p.id);
        p.has_api_key = vault.has_named_secret(&slot).unwrap_or(false);
    }
    profiles
}

fn resolve_profile_api_key(
    profile: &AiProfile,
    override_key: Option<String>,
) -> Result<Option<String>, String> {
    if let Some(k) = override_key.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty()) {
        return Ok(Some(k));
    }
    let slot = ai_profile_secret_slot(&profile.id);
    credential_vault()
        .get_named_secret(&slot)
        .map_err(format_vault_err)
}

/// AI assistant profiles, encrypted API key storage, conversation persistence, and streaming execution.
#[module]
pub struct NavidogAi;

#[module]
impl NavidogAi {
    /// Lists all configured AI provider profiles with `hasApiKey` populated from the vault.
    pub fn list_profiles() -> Result<Vec<AiProfile>, String> {
        let store = AiStore::new(app_data_root());
        let profiles = store.load_profiles().map_err(|e| format!("{e:#}"))?;
        Ok(enrich_ai_profiles(profiles)
            .into_iter()
            
            .collect())
    }

    /// Saves or updates an AI provider profile and optionally stores or clears its API key in the secret vault.
    pub fn save_profile(
        profile: AiProfile,
        api_key: Option<String>,
        clear_api_key: bool,
    ) -> Result<Vec<AiProfile>, String> {
        let mut profile = profile;
        if profile.id.trim().is_empty() {
            profile.id = Uuid::new_v4().to_string();
        }
        profile.models = profile
            .models
            .into_iter()
            .map(|m| m.trim().to_owned())
            .filter(|m| !m.is_empty())
            .collect();
        if profile.models.is_empty() {
            return Err("At least one model must be configured for this provider.".into());
        }

        let slot = ai_profile_secret_slot(&profile.id);
        let vault = credential_vault();
        let store = AiStore::new(app_data_root());

        // Delete cleared key before updating endpoint settings (and restore on profile-write failure)
        // so a failed vault deletion can never leave an old API key attached to a newly saved base_url.
        if clear_api_key {
            let prev_key = vault.get_named_secret(&slot).map_err(format_vault_err)?;
            if prev_key.is_some() {
                vault.delete_named_secret(&slot).map_err(format_vault_err)?;
            }
            match store.upsert_profile(profile) {
                Ok(updated) => {
                    return Ok(enrich_ai_profiles(updated)
                        .into_iter()
                        
                        .collect());
                }
                Err(err) => {
                    if let Some(old) = prev_key {
                        if let Err(restore_err) = vault.set_named_secret(&slot, &old) {
                            return Err(format!(
                                "Failed to save AI profile ({err:#}), and failed to restore the cleared API key ({}). Please re-enter the API key.",
                                format_vault_err(restore_err)
                            ));
                        }
                    }
                    return Err(format!("{err:#}"));
                }
            }
        }

        let new_key = api_key.map(|s| s.trim().to_owned()).filter(|s| !s.is_empty());
        let prev_key = if new_key.is_some() {
            vault.get_named_secret(&slot).map_err(format_vault_err)?
        } else {
            None
        };
        if let Some(ref key) = new_key {
            vault
                .set_named_secret(&slot, key)
                .map_err(format_vault_err)?;
        }
        match store.upsert_profile(profile) {
            Ok(updated) => Ok(enrich_ai_profiles(updated)
                .into_iter()
                
                .collect()),
            Err(err) => {
                if new_key.is_some() {
                    if let Some(old) = prev_key {
                        let _ = vault.set_named_secret(&slot, &old);
                    } else {
                        let _ = vault.delete_named_secret(&slot);
                    }
                }
                Err(format!("{err:#}"))
            }
        }
    }

    /// Deletes an AI provider profile and its stored API key.
    pub fn delete_profile(id: String) -> Result<Vec<AiProfile>, String> {
        let store = AiStore::new(app_data_root());
        let slot = ai_profile_secret_slot(&id);
        // Fail before deleting the profile if the vault cannot remove the stored key (idempotent if absent).
        credential_vault()
            .delete_named_secret(&slot)
            .map_err(format_vault_err)?;
        let updated = store.delete_profile(&id).map_err(|e| format!("{e:#}"))?;
        if let Ok(mut settings) = store.load_settings()
            && settings.active_profile_id.as_deref() == Some(id.as_str())
        {
            settings.active_profile_id = updated.first().map(|p| p.id.clone());
            settings.active_model = updated.first().map(|p| p.primary_model().to_owned());
            let _ = store.save_settings(&settings);
        }
        Ok(enrich_ai_profiles(updated)
            .into_iter()
            
            .collect())
    }

    /// Loads global AI assistant settings.
    pub fn get_settings() -> Result<AiSettingsConfig, String> {
        let store = AiStore::new(app_data_root());
        let settings = store.load_settings().map_err(|e| format!("{e:#}"))?;
        Ok(settings)
    }

    /// Saves global AI assistant settings.
    pub fn save_settings(settings: AiSettingsConfig) -> Result<(), String> {
        let store = AiStore::new(app_data_root());
        store
            .save_settings(&settings)
            .map_err(|e| format!("{e:#}"))
    }

    /// Tests connectivity and credentials for an AI profile.
    pub async fn test_profile(
        profile: AiProfile,
        api_key_override: Option<String>,
    ) -> Result<AiTestResult, String> {
        let profile = profile;
        let api_key = resolve_profile_api_key(&profile, api_key_override)?;
        run_bg(async move {
            let res = test_profile(&profile, api_key).await;
            Ok(res)
        })
        .await
    }

    /// Dynamically fetches available model names for an AI profile, falling back to built-in presets.
    pub async fn fetch_models(
        profile: AiProfile,
        api_key_override: Option<String>,
    ) -> Result<Vec<String>, String> {
        let profile = profile;
        let api_key = resolve_profile_api_key(&profile, api_key_override)?;
        run_bg(async move {
            fetch_models(&profile, api_key)
                .await
                .map_err(|e| format!("{e:#}"))
        })
        .await
    }

    /// Lists persisted conversation headers scoped to a connection id (or `"__global__"`).
    pub fn list_conversations(
        connection_id: String,
    ) -> Result<Vec<AiConversationSummary>, String> {
        let store = AiStore::new(app_data_root());
        let list = store
            .list_conversations(&connection_id)
            .map_err(|e| format!("{e:#}"))?;
        Ok(list.into_iter().collect())
    }

    /// Loads a full persisted AI conversation by id.
    pub fn load_conversation(id: String) -> Result<Option<AiConversation>, String> {
        let store = AiStore::new(app_data_root());
        let conv = store.load_conversation(&id).map_err(|e| format!("{e:#}"))?;
        Ok(conv)
    }

    /// Deletes a single persisted AI conversation by id.
    pub fn delete_conversation(id: String) -> Result<(), String> {
        let store = AiStore::new(app_data_root());
        store.delete_conversation(&id).map_err(|e| format!("{e:#}"))
    }

    /// Clears all persisted AI conversations scoped to a connection id.
    pub fn clear_conversations(connection_id: String) -> Result<(), String> {
        let store = AiStore::new(app_data_root());
        store
            .clear_conversations(&connection_id)
            .map_err(|e| format!("{e:#}"))
    }

    /// Executes one streaming AI turn (and Agent tool loop when enabled), pushing typed events to `on_event`.
    pub async fn run_turn(
        run_id: String,
        request: AiTurnRequest,
        #[args(event)] on_event: Callback<AiStreamEvent>,
    ) -> Result<(), String> {
        let mut req = request;
        let root = app_data_root();
        let ai_store = AiStore::new(&root);
        let settings = ai_store.load_settings().map_err(|e| format!("{e:#}"))?;
        let profiles = ai_store.load_profiles().map_err(|e| format!("{e:#}"))?;

        let target_profile_id = req
            .profile_id
            .clone()
            .or_else(|| settings.active_profile_id.clone());
        let profile = target_profile_id
            .as_deref()
            .and_then(|pid| profiles.iter().find(|p| p.id == pid))
            .or_else(|| profiles.first())
            .cloned()
            .ok_or_else(|| "NO_AI_PROFILE: Configure an AI provider profile in Settings first.".to_owned())?;

        if req.model_override.as_deref().map(str::trim).filter(|s| !s.is_empty()).is_none() {
            req.model_override = settings
                .active_model
                .clone()
                .filter(|m| profile.models.iter().any(|pm| pm == m))
                .or_else(|| Some(profile.primary_model().to_owned()));
        }

        let api_key = resolve_profile_api_key(&profile, None)?;

        // Fail closed when a scoped turn cannot load its connection policy or the connection is missing.
        let connection = if let Some(ref cid) = req.connection_id
            && !cid.is_empty()
        {
            let all_conns = ConfigStore::new(&root)
                .load_connections()
                .map_err(|e| format!("Failed to load connection policy for `{cid}`: {e:#}"))?;
            let found = all_conns
                .into_iter()
                .find(|c| c.id == *cid)
                .ok_or_else(|| format!("Connection `{cid}` not found; cannot verify AI access policy."))?;
            Some(found)
        } else {
            None
        };

        let active_session = req
            .connection_id
            .as_deref()
            .filter(|s| !s.is_empty())
            .and_then(|cid| get_session(cid).ok());

        let cancel = CancellationToken::new();
        if let Ok(mut runs) = active_ai_runs().lock() {
            runs.insert(run_id.clone(), cancel.clone());
        }

        let (tx, mut rx) = mpsc::unbounded_channel::<AiStreamEvent>();
        let emit_tx = tx.clone();
        let emit: navidog_ai::EventSink = Arc::new(move |ev: AiStreamEvent| {
            let _ = emit_tx.send(ev);
        });

        let register_approval: navidog_ai::ApprovalRegistrar = Arc::new(|approval_id: String| {
            let (atx, arx) = oneshot::channel::<bool>();
            if let Ok(mut map) = pending_ai_approvals().lock() {
                map.insert(approval_id, atx);
            }
            arx
        });

        let bg_run_id = run_id.clone();
        let bg_cancel = cancel.clone();
        let bg_handle = background(async move {
            let server_version = match active_session.as_ref() {
                Some(s) => s.server_version().await.ok(),
                None => None,
            };
            let res = run_ai_turn(
                req,
                AiTurnContext {
                    store: &ai_store,
                    profile: &profile,
                    api_key,
                    connection: connection.as_ref(),
                    session: active_session.as_deref(),
                    server_version,
                    max_schema_tables: settings.max_schema_tables,
                    max_agent_steps: settings.max_agent_steps,
                    emit: emit.clone(),
                    register_approval,
                    cancel: bg_cancel,
                },
            )
            .await;
            if let Err(err) = res {
                (emit)(AiStreamEvent::Error {
                    code: "internal_error".into(),
                    message: format!("{err:#}"),
                });
            }
            if let Ok(mut runs) = active_ai_runs().lock() {
                runs.remove(&bg_run_id);
            }
            drop(tx);
            Ok::<(), String>(())
        });

        // Pump events onto the NSH engine thread in real time so UI receives streaming chunks.
        while let Some(ev) = rx.recv().await {
            on_event.post(ev);
        }

        let _ = bg_handle.await;
        if let Ok(mut runs) = active_ai_runs().lock() {
            runs.remove(&run_id);
        }
        Ok(())
    }

    /// Cancels an in-flight AI streaming turn immediately.
    pub fn cancel_turn(run_id: String) -> Result<(), String> {
        if let Ok(runs) = active_ai_runs().lock()
            && let Some(token) = runs.get(&run_id)
        {
            token.cancel();
        }
        Ok(())
    }

    /// Resolves a pending SQL approval card (`approved = true` executes the exact SQL once).
    pub fn resolve_approval(approval_id: String, approved: bool) -> Result<(), String> {
        if let Ok(mut map) = pending_ai_approvals().lock()
            && let Some(tx) = map.remove(&approval_id)
        {
            let _ = tx.send(approved);
        }
        Ok(())
    }
}

/// Table draft DDL diffing and transactional schema application.
#[module]
pub struct NavidogSchema;

#[module]
impl NavidogSchema {
    /// Diffs an optional existing `TableMetadata` against a `TableDraft` and returns a `SchemaDiffPlan`.
    pub fn diff_table(
        before: Option<TableMetadata>,
        after: TableDraft,
    ) -> Result<SchemaDiffPlan, String> {
        let plan = diff_table_draft(before.as_ref(), &after).map_err(|e| format!("{e:#}"))?;
        Ok(plan)
    }

    /// Applies a `TableDraft` diff plan to an active database connection.
    pub async fn apply_table_draft(
        connection_id: String,
        database: Option<String>,
        before: Option<TableMetadata>,
        after: TableDraft,
    ) -> Result<SchemaDiffPlan, String> {
        let (_, conn_name, dialect, session) = get_active(&connection_id)?;
        let plan = diff_table_draft(before.as_ref(), &after).map_err(|e| format!("{e:#}"))?;
        let wrap_pg_tx = after.dialect == Dialect::Postgres && plan.statements.len() > 1;
        // Multi-statement PostgreSQL plans execute atomically inside BEGIN/COMMIT.
        // Refuse if a user transaction is already open so our COMMIT cannot commit
        // their work prematurely; single-statement DDL is already atomic in PostgreSQL.
        if wrap_pg_tx && session.in_transaction(database.as_deref()).await {
            return Err(
                "Commit or roll back the current transaction before applying table designer changes."
                    .to_string(),
            );
        }
        run_bg(async move {
            if plan.statements.is_empty() {
                return Ok(plan);
            }
            let script = if wrap_pg_tx {
                format!("BEGIN;\n{}\nCOMMIT;", plan.statements.join("\n"))
            } else {
                plan.statements.join("\n")
            };
            let start = Instant::now();
            let res = session
                .execute_sql(database.as_deref(), &script)
                .await
                .map_err(|e| format!("{e:#}"));
            record_command_log(
                &connection_id,
                &conn_name,
                database,
                dialect,
                "schema",
                &script,
                start.elapsed().as_millis() as u64,
                None,
                res.as_ref().err().cloned(),
            );
            invalidate_connection_meta_cache(&connection_id);
            res?;
            Ok(plan)
        })
        .await
    }
}

fn mcp_http_manager() -> &'static Arc<HttpServerManager> {
    static MANAGER: OnceLock<Arc<HttpServerManager>> = OnceLock::new();
    MANAGER.get_or_init(|| Arc::new(HttpServerManager::new()))
}

fn mcp_runtime_for_desktop() -> McpRuntime {
    let root = app_data_root();
    let vault = Arc::new(credential_vault().clone());
    McpRuntime::with_vault(root, vault, navidog_mcp::RuntimeEnvOverrides::from_env())
}

fn paths_refer_to_same_file(left: &Path, right: &Path) -> bool {
    match (left.canonicalize(), right.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => left == right,
    }
}

fn is_macos_app_bundle_executable(path: &Path) -> bool {
    let mut saw_app = false;
    let mut saw_contents = false;
    for component in path.components() {
        let name = component.as_os_str().to_string_lossy();
        if name.ends_with(".app") {
            saw_app = true;
            saw_contents = false;
        } else if saw_app && name == "Contents" {
            saw_contents = true;
        } else if saw_contents && name == "MacOS" {
            return true;
        }
    }
    false
}

fn is_cli_candidate(path: &Path, current_exe: Option<&Path>) -> bool {
    if !path.is_file() {
        return false;
    }
    if current_exe.is_some_and(|cur| paths_refer_to_same_file(path, cur)) {
        return false;
    }
    !is_macos_app_bundle_executable(path)
}

fn first_cli_candidate(
    candidates: impl IntoIterator<Item = PathBuf>,
    current_exe: Option<&Path>,
) -> Option<String> {
    candidates
        .into_iter()
        .find(|path| is_cli_candidate(path, current_exe))
        .map(|path| path.display().to_string())
}

fn detect_navidog_cli_binary() -> Option<String> {
    let exe_name = if cfg!(windows) { "navidog.exe" } else { "navidog" };
    let current_exe = std::env::current_exe().ok();
    let mut candidates: Vec<PathBuf> = Vec::new();

    if let Some(cur) = current_exe.as_ref() {
        if let Some(parent) = cur.parent() {
            candidates.push(parent.join(exe_name));
        }
    }
    // Check Navidog's managed install directory before general PATH entries so a newly
    // installed CLI is preferred over an older stale binary earlier on PATH.
    if let Ok(install_dir) = cli_installer::default_install_dir() {
        candidates.push(install_dir.join(exe_name));
    }
    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            candidates.push(dir.join(exe_name));
        }
    }
    if let Some(home) = std::env::var_os("HOME") {
        let home = PathBuf::from(home);
        candidates.push(home.join(".local").join("bin").join(exe_name));
        candidates.push(home.join(".cargo").join("bin").join(exe_name));
    }
    #[cfg(target_os = "macos")]
    {
        candidates.push(PathBuf::from("/opt/homebrew/bin").join(exe_name));
        candidates.push(PathBuf::from("/usr/local/bin").join(exe_name));
    }

    first_cli_candidate(candidates, current_exe.as_deref())
}

/// Central MCP policy persistence and Desktop-hosted Streamable HTTP MCP server control.
#[module]
pub struct NavidogMcp;

#[module]
impl NavidogMcp {
    /// Loads `<data_dir>/mcp.json` (returning safe defaults when absent).
    pub fn get_policy() -> Result<McpPolicy, String> {
        let store = ConfigStore::new(app_data_root());
        let policy = store.load_mcp_policy().map_err(|e| format!("{e:#}"))?;
        Ok(policy)
    }

    /// Saves `mcp.json` and reconciles the Desktop Streamable HTTP server state accordingly.
    pub async fn save_policy(
        policy: McpPolicy,
    ) -> Result<McpHttpStatus, String> {
        let policy = policy;
        if policy.http.enabled {
            navidog_mcp::validate_http_config(&policy.http).map_err(|e| e.to_string())?;
        }
        let store = ConfigStore::new(app_data_root());
        store
            .save_mcp_policy(&policy)
            .map_err(|e| format!("{e:#}"))?;
        let mgr = Arc::clone(mcp_http_manager());
        run_bg(async move {
            let vault = credential_vault();
            if policy.http.enabled {
                let token = ensure_http_token(vault).map_err(|e| e.to_string())?;
                // If bind fails after policy persistence, return the status carrying `lastError`
                // so the UI keeps `saved` in sync with disk instead of pretending nothing persisted.
                let status = match mgr
                    .start(mcp_runtime_for_desktop(), &policy.http, token.clone())
                    .await
                {
                    Ok(st) => st,
                    Err(_) => mgr.status(&policy.http, Some(token)).await,
                };
                Ok(status)
            } else {
                mgr.stop().await;
                let status = mgr
                    .status(&policy.http, peek_http_token(vault))
                    .await;
                Ok(status)
            }
        })
        .await
    }

    /// Returns the live status of the Desktop Streamable HTTP MCP server (auto-starting once if enabled).
    pub async fn http_status() -> Result<McpHttpStatus, String> {
        static AUTO_STARTED: std::sync::atomic::AtomicBool =
            std::sync::atomic::AtomicBool::new(false);
        let store = ConfigStore::new(app_data_root());
        let policy = store.load_mcp_policy().map_err(|e| format!("{e:#}"))?;
        let mgr = Arc::clone(mcp_http_manager());
        // Always consume the one-time auto-start gate on the first status call so a later
        // revisit to Settings never restarts an explicitly started listener and drops sessions.
        let first_check = !AUTO_STARTED.swap(true, Ordering::SeqCst);
        let should_autostart = first_check && policy.http.enabled;

        run_bg(async move {
            let vault = credential_vault();
            if should_autostart && !mgr.is_running().await {
                if let Ok(token) = ensure_http_token(vault) {
                    let _ = mgr
                        .start(mcp_runtime_for_desktop(), &policy.http, token)
                        .await;
                }
            }
            let status = mgr
                .status(&policy.http, peek_http_token(vault))
                .await;
            Ok(status)
        })
        .await
    }

    /// Explicitly starts (or restarts) the Desktop Streamable HTTP MCP server using saved `mcp.json`.
    pub async fn start_http() -> Result<McpHttpStatus, String> {
        let store = ConfigStore::new(app_data_root());
        let mut policy = store.load_mcp_policy().map_err(|e| format!("{e:#}"))?;
        policy.http.enabled = true;
        navidog_mcp::validate_http_config(&policy.http).map_err(|e| e.to_string())?;
        let mgr = Arc::clone(mcp_http_manager());
        let mgr_for_rollback = Arc::clone(&mgr);
        let status = run_bg(async move {
            let vault = credential_vault();
            let token = ensure_http_token(vault).map_err(|e| e.to_string())?;
            mgr.start(mcp_runtime_for_desktop(), &policy.http, token)
                .await
                .map_err(|e| e.to_string())
        })
        .await?;
        let persist_res: Result<(), String> = (|| {
            let mut persisted = store.load_mcp_policy().map_err(|e| format!("{e:#}"))?;
            persisted.http.enabled = true;
            store
                .save_mcp_policy(&persisted)
                .map_err(|e| format!("{e:#}"))
        })();
        if let Err(err) = persist_res {
            let _ = run_bg(async move {
                mgr_for_rollback.stop().await;
                Ok(())
            })
            .await;
            return Err(err);
        }
        Ok(status)
    }

    /// Stops the Desktop Streamable HTTP MCP server and marks `http.enabled = false`.
    pub async fn stop_http() -> Result<McpHttpStatus, String> {
        let store = ConfigStore::new(app_data_root());
        let mut policy = store.load_mcp_policy().map_err(|e| format!("{e:#}"))?;
        policy.http.enabled = false;
        store
            .save_mcp_policy(&policy)
            .map_err(|e| format!("{e:#}"))?;
        let mgr = Arc::clone(mcp_http_manager());
        run_bg(async move {
            mgr.stop().await;
            let status = mgr
                .status(&policy.http, peek_http_token(credential_vault()))
                .await;
            Ok(status)
        })
        .await
    }

    /// Rotates the encrypted Streamable HTTP Bearer Token and updates any running server immediately.
    pub async fn rotate_http_token() -> Result<McpHttpStatus, String> {
        let store = ConfigStore::new(app_data_root());
        let policy = store.load_mcp_policy().map_err(|e| format!("{e:#}"))?;
        let mgr = Arc::clone(mcp_http_manager());
        run_bg(async move {
            let vault = credential_vault();
            let token = rotate_http_token(vault).map_err(|e| e.to_string())?;
            mgr.update_live_token(&token).await;
            let status = mgr.status(&policy.http, Some(token)).await;
            Ok(status)
        })
        .await
    }

    /// Returns the complete catalog of built-in `navidog_*` MCP tools for Settings -> MCP UI.
    pub fn list_tool_catalog() -> Result<Vec<McpToolDescriptor>, String> {
        Ok(builtin_tool_catalog())
    }

    /// Detects the installed `navidog` CLI binary path if present on PATH or standard locations.
    pub fn detect_cli_path() -> Result<Option<String>, String> {
        Ok(detect_navidog_cli_binary())
    }

    /// Returns detected `navidog` CLI path, installed version, PATH membership, and default install directory.
    /// Runs off the engine thread because probing `--version` spawns a child process.
    pub async fn get_cli_status() -> Result<CliStatus, String> {
        run_bg(async move {
            tokio::task::spawn_blocking(|| cli_installer::build_cli_status(detect_navidog_cli_binary()))
                .await
                .map_err(|e| format!("CLI status probe failed: {e}"))
        })
        .await
    }

    /// Downloads and installs the `navidog` CLI binary matching `app_version` from GitHub Releases.
    pub async fn install_cli(app_version: String) -> Result<CliInstallResult, String> {
        run_bg(async move { cli_installer::install_cli_from_github(&app_version).await }).await
    }
}

#[cfg(test)]
mod ts_bindings;

#[cfg(test)]
mod tests {
    use super::*;

    fn dummy_meta(table: &str) -> TableMetadata {
        TableMetadata {
            dialect: Dialect::Sqlite,
            database: Some("db".into()),
            schema: None,
            name: table.into(),
            columns: vec![],
            indexes: vec![],
            foreign_keys: vec![],
            checks: vec![],
            triggers: vec![],
            engine: None,
            charset: None,
            collation: None,
            comment: None,
            owner: None,
            primary_key_name: None,
        }
    }


    #[test]
    fn table_meta_cache_rejects_stale_session_even_with_current_generation() {
        let mut cache = TableMetaCache::new();
        cache.register_session("c1", 1);
        cache.register_session("c1", 2);

        // Simulate Session 1 finishing after Session 2 registered and sampling Session 2's generation.
        let gen_after_reconnect = cache.generation("c1");
        let stale_key = TableMetaKey::new("c1", 1, Some("db"), None, "users");
        cache.put(stale_key.clone(), dummy_meta("users"), gen_after_reconnect);
        assert!(cache.get(&stale_key).is_none());

        let live_key = TableMetaKey::new("c1", 2, Some("db"), None, "users");
        assert!(cache.get(&live_key).is_none());
        cache.put(live_key.clone(), dummy_meta("users"), gen_after_reconnect);
        assert!(cache.get(&live_key).is_some());
    }

    #[test]
    fn detect_cli_skips_desktop_app_binary_and_case_variant() {
        let root = std::env::temp_dir().join(format!(
            "navidog-cli-detect-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let app_macos = root.join("Navidog.app").join("Contents").join("MacOS");
        let cli_dir = root.join("bin");
        std::fs::create_dir_all(&app_macos).unwrap();
        std::fs::create_dir_all(&cli_dir).unwrap();

        let app_exe = app_macos.join("Navidog");
        let cli_exe = cli_dir.join("navidog");
        std::fs::write(&app_exe, b"gui").unwrap();
        std::fs::write(&cli_exe, b"cli").unwrap();

        let found = first_cli_candidate(
            [app_macos.join("navidog"), cli_exe.clone()],
            Some(app_exe.as_path()),
        );
        assert_eq!(found.as_deref(), Some(cli_exe.to_str().unwrap()));

        let missing = first_cli_candidate([app_macos.join("navidog")], Some(app_exe.as_path()));
        assert_eq!(missing, None);

        // Bundle exclusion must hold even when current_exe is unrelated and the
        // bundled candidate is a distinct existing file.
        let host_exe = root.join("navidog-host");
        std::fs::write(&host_exe, b"host").unwrap();
        let bundled_cli = app_macos.join("navidog");
        if !bundled_cli.exists() {
            std::fs::write(&bundled_cli, b"bundled").unwrap();
        }
        let skipped_bundle = first_cli_candidate(
            [bundled_cli.clone(), cli_exe.clone()],
            Some(host_exe.as_path()),
        );
        assert_eq!(skipped_bundle.as_deref(), Some(cli_exe.to_str().unwrap()));
        let only_bundle = first_cli_candidate([bundled_cli], Some(host_exe.as_path()));
        assert_eq!(only_bundle, None);

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn reload_snapshot_matches_token_and_consumes_once() {
        save_reload_snapshot_inner("tok-a".to_string(), "{\"ok\":1}".to_string());
        assert_eq!(take_reload_snapshot_inner("tok-b"), None);
        assert_eq!(
            take_reload_snapshot_inner("tok-a").as_deref(),
            Some("{\"ok\":1}")
        );
        assert_eq!(take_reload_snapshot_inner("tok-a"), None);
    }

    #[test]
    fn formats_dialect_qualified_ddl_log_sql() {
        assert_eq!(
            format_drop_object_sql(
                Dialect::Postgres,
                Some("app"),
                Some("archive"),
                ObjectKind::Table,
                "orders"
            ),
            "DROP TABLE IF EXISTS \"archive\".\"orders\";"
        );
        assert_eq!(
            format_drop_object_sql(
                Dialect::Postgres,
                Some("app"),
                None,
                ObjectKind::View,
                "v_orders"
            ),
            "DROP VIEW IF EXISTS \"public\".\"v_orders\";"
        );
        assert_eq!(
            format_truncate_table_sql(Dialect::Sqlite, Some("main"), None, "events"),
            "DELETE FROM \"main\".\"events\";"
        );
        assert_eq!(
            format_truncate_table_sql(Dialect::MySql, Some("shop"), None, "orders"),
            "TRUNCATE TABLE `shop`.`orders`;"
        );
    }
}
