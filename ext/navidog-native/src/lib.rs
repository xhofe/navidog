//! Native Rust bridge (`navidog-native`) exposing connection config/keyring,
//! async multi-dialect database sessions, SQL tooling, and schema diffing to TSX.

use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::sync::atomic::AtomicU64;
use std::sync::{Arc, Mutex, OnceLock, RwLock};

use navidog_core::{ConfigStore, ConnectionConfig, Dialect, KeyringStore, SqlHistoryEntry};
use navidog_db::{ConnectSecrets, Driver, Session, TableMetadata};
use navidog_mysql::MySqlDriver;
use navidog_postgres::PostgresDriver;
use navidog_redis::RedisSession;
use navidog_sqlite::SqliteDriver;
use nsh_core::prelude::*;

mod ai_bridge;
mod cli_installer;
mod command_log;
mod config_bridge;
mod dataset_bridge;
mod db_bridge;
mod logging;
mod mcp_bridge;
mod redis_bridge;
mod schema_bridge;
mod sql_bridge;

pub use ai_bridge::NavidogAi;
pub use config_bridge::{ConnectionStatusResult, NavidogConfig, ParsedUriResult, StoreSnapshot};
pub use dataset_bridge::{DatasetCellInput, NavidogDataset};
pub use db_bridge::{NavidogDb, PageDatasetMeta, QueryExecutionMeta, QueryResultDatasetMeta};
pub use mcp_bridge::NavidogMcp;
pub use schema_bridge::NavidogSchema;
pub use sql_bridge::NavidogSql;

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

pub(crate) static NEXT_SESSION_ID: AtomicU64 = AtomicU64::new(1);

pub(crate) struct ActiveSession {
    pub(crate) id: u64,
    pub(crate) name: String,
    pub(crate) dialect: Dialect,
    pub(crate) session: Arc<dyn Session>,
    pub(crate) redis: Option<Arc<RedisSession>>,
}

pub(crate) fn session_registry() -> &'static RwLock<HashMap<String, ActiveSession>> {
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

pub(crate) fn meta_cache_generation(connection_id: &str) -> u64 {
    table_meta_cache()
        .lock()
        .map(|c| c.generation(connection_id))
        .unwrap_or(0)
}

pub(crate) fn get_cached_table_meta(
    connection_id: &str,
    session_id: u64,
    database: Option<&str>,
    schema: Option<&str>,
    table: &str,
) -> Option<TableMetadata> {
    let key = TableMetaKey::new(connection_id, session_id, database, schema, table);
    table_meta_cache().lock().ok()?.get(&key)
}

pub(crate) fn put_cached_table_meta(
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

pub(crate) fn register_session_meta_cache(connection_id: &str, session_id: u64) {
    if let Ok(mut cache) = table_meta_cache().lock() {
        cache.register_session(connection_id, session_id);
    }
}

pub(crate) fn clear_session_meta_cache(connection_id: &str) {
    if let Ok(mut cache) = table_meta_cache().lock() {
        cache.clear_session(connection_id);
    }
}

pub(crate) fn invalidate_connection_meta_cache(connection_id: &str) {
    if let Ok(mut cache) = table_meta_cache().lock() {
        cache.invalidate_connection(connection_id);
    }
}

const MAX_HISTORY_ENTRIES: usize = 500;

pub(crate) struct HistoryState {
    loaded: bool,
    entries: Vec<SqlHistoryEntry>,
}

pub(crate) struct ReloadSnapshot {
    token: String,
    payload: String,
}

pub(crate) fn reload_snapshot_store() -> &'static Mutex<Option<ReloadSnapshot>> {
    static SNAPSHOT: OnceLock<Mutex<Option<ReloadSnapshot>>> = OnceLock::new();
    SNAPSHOT.get_or_init(|| Mutex::new(None))
}

pub(crate) fn save_reload_snapshot_inner(token: String, payload: String) {
    if token.is_empty() {
        return;
    }
    if let Ok(mut guard) = reload_snapshot_store().lock() {
        *guard = Some(ReloadSnapshot { token, payload });
    }
}

pub(crate) fn take_reload_snapshot_inner(token: &str) -> Option<String> {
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

pub(crate) fn history_state() -> &'static Mutex<HistoryState> {
    static STATE: OnceLock<Mutex<HistoryState>> = OnceLock::new();
    STATE.get_or_init(|| {
        Mutex::new(HistoryState {
            loaded: false,
            entries: Vec::new(),
        })
    })
}

pub(crate) fn history_write_lock() -> &'static Mutex<()> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| Mutex::new(()))
}

pub(crate) fn ensure_history_loaded(
    state: &mut HistoryState,
    root: &std::path::Path,
) -> Result<(), String> {
    if !state.loaded {
        let store = ConfigStore::new(root);
        state.entries = store.load_history().map_err(|e| e.to_string())?;
        state.loaded = true;
    }
    Ok(())
}

/// Records an entry in memory immediately (so `list_history` sees it right away)
/// and flushes compact JSON to disk on a blocking worker without delaying query responses.
pub(crate) fn record_history_async(root: PathBuf, entry: SqlHistoryEntry) {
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

pub(crate) fn app_data_root() -> PathBuf {
    static ROOT: OnceLock<PathBuf> = OnceLock::new();
    ROOT.get_or_init(navidog_core::app_data_root).clone()
}

pub(crate) fn credential_vault() -> &'static KeyringStore {
    static VAULT: OnceLock<KeyringStore> = OnceLock::new();
    VAULT.get_or_init(|| KeyringStore::new(app_data_root()))
}

pub(crate) fn open_credential_store(_root: &std::path::Path) -> &'static KeyringStore {
    credential_vault()
}

/// Formats vault errors with a stable `VAULT_LOCKED:` prefix whenever the master-password vault is locked.
pub(crate) fn format_vault_err(err: anyhow::Error) -> String {
    if err
        .downcast_ref::<navidog_core::CryptoError>()
        .is_some_and(|e| matches!(e, navidog_core::CryptoError::Locked))
        || err.to_string().to_ascii_lowercase().contains("locked")
    {
        format!("VAULT_LOCKED: {err}")
    } else {
        format!("{err:#}")
    }
}

pub(crate) fn get_active(
    connection_id: &str,
) -> Result<(u64, String, Dialect, Arc<dyn Session>), String> {
    let map = session_registry()
        .read()
        .map_err(|_| "session registry lock poisoned".to_owned())?;
    map.get(connection_id)
        .map(|s| (s.id, s.name.clone(), s.dialect, Arc::clone(&s.session)))
        .ok_or_else(|| format!("connection '{connection_id}' is not connected"))
}

pub(crate) fn get_session_with_id(connection_id: &str) -> Result<(u64, Arc<dyn Session>), String> {
    get_active(connection_id).map(|(id, _, _, s)| (id, s))
}

pub(crate) fn get_session(connection_id: &str) -> Result<Arc<dyn Session>, String> {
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

pub(crate) async fn open_driver_session(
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

#[cfg(test)]
mod ts_bindings;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db_bridge::{format_drop_object_sql, format_truncate_table_sql};
    use crate::mcp_bridge::first_cli_candidate;
    use navidog_db::ObjectKind;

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
