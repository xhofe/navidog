use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use navidog_core::{
    ConfigStore, ConnectionConfig, CredentialKind, CredentialStore, Dialect, McpPermissionLevel,
    SecretVault, parse_connection_uri,
};
use navidog_db::{CellValue, ObjectKind, QueryResultSet, Session, TableMetadata};
use navidog_sql::{contains_ddl_statement, split_statements};
use rmcp::schemars::{self, JsonSchema};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::error::{AppResult, McpAppError};
use crate::policy::{
    CliWriteFlags, EffectivePermission, PolicySnapshot, RuntimeEnvOverrides,
    contains_explain_analyze, contains_explicit_tx_control,
};
use crate::session::{
    SessionManager, TransactionState, open_driver_session, open_redis_session,
    try_unlock_vault_from_env,
};

pub const DEFAULT_MAX_ROWS: usize = 100;
pub const MAX_ALLOWED_ROWS: usize = 1000;

/// Shared execution runtime used by stdio MCP, Streamable HTTP MCP, and `navidog` CLI.
#[derive(Clone)]
pub struct McpRuntime {
    data_root: PathBuf,
    vault: Arc<SecretVault>,
    sessions: Arc<SessionManager>,
    env: RuntimeEnvOverrides,
}

impl McpRuntime {
    pub fn new(data_root: impl Into<PathBuf>) -> Self {
        let root = data_root.into();
        let env = RuntimeEnvOverrides::from_env();
        let sessions = Arc::new(SessionManager::new(env.session_idle_ttl_secs));
        let vault = Arc::new(SecretVault::new(&root));
        Self {
            data_root: root,
            vault,
            sessions,
            env,
        }
    }

    pub fn with_vault(
        data_root: impl Into<PathBuf>,
        vault: Arc<SecretVault>,
        env: RuntimeEnvOverrides,
    ) -> Self {
        let root = data_root.into();
        let sessions = Arc::new(SessionManager::new(env.session_idle_ttl_secs));
        Self {
            data_root: root,
            vault,
            sessions,
            env,
        }
    }

    pub fn data_root(&self) -> &Path {
        &self.data_root
    }

    pub fn config_store(&self) -> ConfigStore {
        ConfigStore::new(&self.data_root)
    }

    pub fn vault(&self) -> &Arc<SecretVault> {
        &self.vault
    }

    pub fn sessions(&self) -> &Arc<SessionManager> {
        &self.sessions
    }

    pub fn env(&self) -> &RuntimeEnvOverrides {
        &self.env
    }

    pub fn load_policy_snapshot(&self) -> AppResult<PolicySnapshot> {
        PolicySnapshot::load(&self.config_store(), self.env.clone())
    }

    /// Dispatches any built-in `navidog_*` MCP tool call with fresh policy evaluation.
    pub async fn call_tool(&self, name: &str, raw_args: Value) -> AppResult<Value> {
        let snap = self.load_policy_snapshot()?;
        snap.ensure_tool_enabled(name)?;

        match name {
            "navidog_list_connections" => self.tool_list_connections(&snap),
            "navidog_add_connection" => self.tool_add_connection(&snap, parse_args(raw_args)?),
            "navidog_update_connection" => self.tool_update_connection(&snap, parse_args(raw_args)?),
            "navidog_duplicate_connection" => {
                self.tool_duplicate_connection(&snap, parse_args(raw_args)?)
            }
            "navidog_remove_connection" => {
                self.tool_remove_connection(&snap, parse_args(raw_args)?)
            }
            "navidog_list_databases" => {
                self.tool_list_databases(&snap, parse_args(raw_args)?).await
            }
            "navidog_list_schemas" => self.tool_list_schemas(&snap, parse_args(raw_args)?).await,
            "navidog_list_tables" => self.tool_list_tables(&snap, parse_args(raw_args)?).await,
            "navidog_describe_table" => {
                self.tool_describe_table(&snap, parse_args(raw_args)?).await
            }
            "navidog_get_table_ddl" => self.tool_get_table_ddl(&snap, parse_args(raw_args)?).await,
            "navidog_list_routines" => self.tool_list_routines(&snap, parse_args(raw_args)?).await,
            "navidog_get_routine_source" => {
                self.tool_get_routine_source(&snap, parse_args(raw_args)?).await
            }
            "navidog_redis_scan_keys" => {
                self.tool_redis_scan_keys(&snap, parse_args(raw_args)?).await
            }
            "navidog_redis_get_key" => {
                self.tool_redis_get_key(&snap, parse_args(raw_args)?).await
            }
            "navidog_get_schema_context" => {
                self.tool_get_schema_context(&snap, parse_args(raw_args)?).await
            }
            "navidog_query" => self.tool_query(&snap, parse_args(raw_args)?).await,
            "navidog_execute_query" => self.tool_execute_query(&snap, parse_args(raw_args)?).await,
            "navidog_explain_query" => self.tool_explain_query(&snap, parse_args(raw_args)?).await,
            "navidog_execute_batch" => self.tool_execute_batch(&snap, parse_args(raw_args)?).await,
            "navidog_open_session" => self.tool_open_session(&snap, parse_args(raw_args)?).await,
            "navidog_begin_transaction" => {
                self.tool_begin_transaction(&snap, parse_args(raw_args)?).await
            }
            "navidog_commit_transaction" => {
                self.tool_commit_transaction(&snap, parse_args(raw_args)?).await
            }
            "navidog_rollback_transaction" => {
                self.tool_rollback_transaction(&snap, parse_args(raw_args)?).await
            }
            "navidog_close_session" => self.tool_close_session(parse_args(raw_args)?).await,
            other => Err(McpAppError::invalid_argument(format!(
                "unknown tool '{other}'"
            ))),
        }
    }

    // -------------------------------------------------------------------------
    // Public CLI helpers (reusing the exact same policy and DB execution logic)
    // -------------------------------------------------------------------------

    pub fn cli_list_connections(&self) -> AppResult<Vec<ConnectionSummary>> {
        let snap = self.load_policy_snapshot()?;
        Ok(snap
            .visible_connections()
            .into_iter()
            .map(|c| summarize_connection(&snap, c))
            .collect())
    }

    pub async fn cli_test_connection(&self, target: &str) -> AppResult<Value> {
        let snap = self.load_policy_snapshot()?;
        let conn = snap.resolve_connection(None, Some(target))?;
        let session = open_driver_session(conn, &self.vault).await?;
        let version = session.server_version().await.unwrap_or_default();
        session.ping().await.map_err(|e| {
            McpAppError::runtime(format!("connection '{}' ping failed: {e}", conn.name))
        })?;
        Ok(json!({
            "connectionId": conn.id,
            "connectionName": conn.name,
            "dialect": conn.dialect,
            "ok": true,
            "serverVersion": version,
        }))
    }

    pub fn cli_inspect_policy(
        &self,
        connection: Option<&str>,
        database: Option<&str>,
    ) -> AppResult<Value> {
        let snap = self.load_policy_snapshot()?;
        if let Some(target) = connection {
            let conn = snap.resolve_connection(None, Some(target))?;
            let eff = snap.effective_permission(conn, database);
            let db_allowed = snap.is_database_allowed(conn, database);
            Ok(json!({
                "globalPermission": snap.policy.global_permission,
                "connection": summarize_connection(&snap, conn),
                "database": database.or(conn.database.as_deref()),
                "databaseAllowed": db_allowed,
                "effectivePermission": eff,
            }))
        } else {
            Ok(json!({
                "globalPermission": snap.policy.global_permission,
                "connectionAccess": snap.policy.connection_access,
                "defaultTimeoutSecs": snap.policy.effective_timeout_secs(),
                "visibleConnections": snap.visible_connections().len(),
                "forceReadOnlyEnv": snap.env.force_read_only,
            }))
        }
    }

    pub async fn cli_list_tables(
        &self,
        target: &str,
        database: Option<&str>,
        schema: Option<&str>,
    ) -> AppResult<Value> {
        let snap = self.load_policy_snapshot()?;
        self.tool_list_tables(
            &snap,
            ListTablesArgs {
                connection_id: None,
                connection_name: Some(target.to_owned()),
                database: database.map(str::to_owned),
                schema: schema.map(str::to_owned),
            },
        )
        .await
    }

    pub async fn cli_describe_table(
        &self,
        target: &str,
        table: &str,
        database: Option<&str>,
        schema: Option<&str>,
    ) -> AppResult<TableMetadata> {
        let snap = self.load_policy_snapshot()?;
        let conn = snap.resolve_connection(None, Some(target))?;
        let (db, eff_schema) = resolve_target_scope(conn, database, schema, &snap)?;
        snap.ensure_database_allowed(conn, db.as_deref())?;
        let session = open_driver_session(conn, &self.vault).await?;
        session
            .describe_table(db.as_deref(), eff_schema.as_deref(), table)
            .await
            .map_err(|e| McpAppError::runtime(format!("describe_table failed: {e}")))
    }

    pub async fn cli_get_table_ddl(
        &self,
        target: &str,
        table: &str,
        database: Option<&str>,
        schema: Option<&str>,
    ) -> AppResult<String> {
        let snap = self.load_policy_snapshot()?;
        let conn = snap.resolve_connection(None, Some(target))?;
        let (db, eff_schema) = resolve_target_scope(conn, database, schema, &snap)?;
        snap.ensure_database_allowed(conn, db.as_deref())?;
        let session = open_driver_session(conn, &self.vault).await?;
        session
            .object_ddl(db.as_deref(), eff_schema.as_deref(), ObjectKind::Table, table)
            .await
            .map_err(|e| McpAppError::runtime(format!("object_ddl failed: {e}")))
    }

    pub async fn cli_build_context(
        &self,
        target: &str,
        database: Option<&str>,
        schema: Option<&str>,
        tables: Option<Vec<String>>,
    ) -> AppResult<Value> {
        let snap = self.load_policy_snapshot()?;
        self.tool_get_schema_context(
            &snap,
            GetSchemaContextArgs {
                connection_id: None,
                connection_name: Some(target.to_owned()),
                database: database.map(str::to_owned),
                schema: schema.map(str::to_owned),
                tables,
            },
        )
        .await
    }

    pub async fn cli_query(
        &self,
        target: &str,
        sql: &str,
        database: Option<&str>,
        limit: Option<usize>,
        timeout: Option<Duration>,
        flags: CliWriteFlags,
        single_statement_only: bool,
    ) -> AppResult<Value> {
        let snap = self.load_policy_snapshot()?;
        let conn = snap.resolve_connection(None, Some(target))?;
        let db = resolve_database(conn, database, &snap)?;
        if single_statement_only && split_statements(conn.dialect, sql).len() > 1 {
            return Err(McpAppError::invalid_argument(
                "CSV output only supports a single SQL statement; use --json or --format table for multi-statement scripts",
            ));
        }
        let risk = snap.check_sql_execution(conn, db.as_deref(), sql, Some(flags))?;
        let timeout_dur =
            timeout.unwrap_or_else(|| Duration::from_secs(snap.policy.effective_timeout_secs()));

        if snap.env.debug_sql {
            eprintln!("[navidog:sql] [{}] {sql}", conn.name);
        }

        let session = open_driver_session(conn, &self.vault).await?;
        let exec = tokio::time::timeout(timeout_dur, session.execute_sql(db.as_deref(), sql))
            .await
            .map_err(|_| {
                McpAppError::timeout(format!("query timed out after {}ms", timeout_dur.as_millis()))
            })?
            .map_err(|e| McpAppError::runtime(format!("query execution failed: {e}")))?;

        let max_rows = limit.unwrap_or(usize::MAX);
        let results: Vec<Value> = exec
            .results
            .iter()
            .map(|rs| result_set_to_json(rs, max_rows))
            .collect();

        Ok(json!({
            "connectionName": conn.name,
            "dialect": conn.dialect,
            "database": db,
            "riskLevel": risk.as_str(),
            "totalElapsedMs": exec.total_elapsed_ms,
            "results": results,
        }))
    }

    // -------------------------------------------------------------------------
    // Individual MCP Tool Implementations
    // -------------------------------------------------------------------------

    fn tool_list_connections(&self, snap: &PolicySnapshot) -> AppResult<Value> {
        let items: Vec<ConnectionSummary> = snap
            .visible_connections()
            .into_iter()
            .map(|c| summarize_connection(snap, c))
            .collect();
        Ok(json!({
            "connections": items,
            "count": items.len(),
        }))
    }

    fn tool_add_connection(
        &self,
        snap: &PolicySnapshot,
        args: AddConnectionArgs,
    ) -> AppResult<Value> {
        snap.check_global_connection_mutation(McpPermissionLevel::Write)?;
        let (mut cfg, uri_password) = if let Some(ref uri) = args.uri {
            let mut parsed = parse_connection_uri(uri)
                .map_err(|e| McpAppError::invalid_argument(format!("invalid connection URI: {e}")))?;
            if let Some(name) = args.name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                parsed.config.name = name.to_owned();
            }
            (parsed.config, parsed.password)
        } else {
            let dialect_str = args.dialect.as_deref().ok_or_else(|| {
                McpAppError::invalid_argument("either 'uri' or 'dialect' must be provided")
            })?;
            let dialect = match dialect_str.trim().to_ascii_lowercase().as_str() {
                "mysql" => Dialect::MySql,
                "mariadb" => Dialect::MariaDb,
                "postgres" | "postgresql" | "pg" => Dialect::Postgres,
                "sqlite" | "sqlite3" => Dialect::Sqlite,
                "redis" | "valkey" => Dialect::Redis,
                other => {
                    return Err(McpAppError::invalid_argument(format!(
                        "unsupported dialect '{other}'; expected mysql, mariadb, postgres, sqlite, or redis"
                    )));
                }
            };
            let name = args
                .name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| McpAppError::invalid_argument("'name' is required"))?;
            (ConnectionConfig::new(name, dialect), None)
        };

        if let Some(host) = args.host {
            cfg.host = host;
        }
        if let Some(port) = args.port {
            cfg.port = port;
        }
        if let Some(username) = args.username {
            cfg.username = username;
        }
        if let Some(database) = args.database {
            if cfg.dialect == Dialect::Redis && !database.is_empty() {
                let idx = parse_redis_db_index_arg(&database)?;
                cfg.redis.db = idx;
                cfg.database = Some(idx.to_string());
            } else {
                cfg.database = if database.is_empty() {
                    None
                } else {
                    Some(database)
                };
            }
        }
        if let Some(sqlite_path) = args.sqlite_path {
            cfg.sqlite_path = Some(sqlite_path);
        }
        if let Some(notes) = args.notes {
            cfg.notes = Some(notes);
        }
        if let Some(ro) = args.read_only {
            cfg.read_only = ro;
        }
        if let Some(prod) = args.is_production {
            cfg.is_production = prod;
        }

        let password = args.password.or(uri_password);
        if let Some(ref pw) = password {
            if !pw.is_empty() {
                try_unlock_vault_from_env(&self.vault)?;
                self.vault
                    .set_secret(&cfg.id, CredentialKind::DbPassword, pw)
                    .map_err(|e| McpAppError::connection_store(format!("failed to save secret: {e}")))?;
                cfg.save_password = true;
            }
        }

        self.config_store()
            .upsert_connection(cfg.clone())
            .map_err(|e| McpAppError::connection_store(format!("failed to save connection: {e}")))?;

        let updated_snap = self.load_policy_snapshot()?;
        Ok(json!({
            "connection": summarize_connection(&updated_snap, &cfg),
            "created": true,
        }))
    }

    fn tool_update_connection(
        &self,
        snap: &PolicySnapshot,
        args: UpdateConnectionArgs,
    ) -> AppResult<Value> {
        let existing = snap
            .resolve_connection(args.connection_id.as_deref(), args.connection_name.as_deref())?
            .clone();
        snap.require_permission(
            &existing,
            None,
            McpPermissionLevel::Write,
            "updating connection",
        )?;

        let mut updated = existing.clone();
        if let Some(name) = args.name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            updated.name = name.to_owned();
        }
        if let Some(host) = args.host.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            updated.host = host.to_owned();
        }
        if let Some(port) = args.port {
            updated.port = port;
        }
        if let Some(username) = args.username {
            updated.username = username;
        }
        if let Some(database) = args.database {
            if updated.dialect == Dialect::Redis && !database.is_empty() {
                let idx = parse_redis_db_index_arg(&database)?;
                updated.redis.db = idx;
                updated.database = Some(idx.to_string());
            } else {
                updated.database = if database.is_empty() {
                    None
                } else {
                    Some(database)
                };
            }
        }
        if let Some(notes) = args.notes {
            updated.notes = if notes.is_empty() { None } else { Some(notes) };
        }
        if let Some(ref pw) = args.password {
            if !pw.is_empty() {
                try_unlock_vault_from_env(&self.vault)?;
                self.vault
                    .set_secret(&updated.id, CredentialKind::DbPassword, pw)
                    .map_err(|e| {
                        McpAppError::connection_store(format!("failed to update secret: {e}"))
                    })?;
                updated.save_password = true;
            }
        }

        self.config_store()
            .upsert_connection(updated.clone())
            .map_err(|e| McpAppError::connection_store(format!("failed to update connection: {e}")))?;

        let updated_snap = self.load_policy_snapshot()?;
        Ok(json!({
            "connection": summarize_connection(&updated_snap, &updated),
            "updated": true,
        }))
    }

    fn tool_duplicate_connection(
        &self,
        snap: &PolicySnapshot,
        args: DuplicateConnectionArgs,
    ) -> AppResult<Value> {
        let source = snap
            .resolve_connection(args.connection_id.as_deref(), args.connection_name.as_deref())?
            .clone();
        snap.require_permission(
            &source,
            None,
            McpPermissionLevel::Write,
            "duplicating connection",
        )?;

        let mut dup = source.clone();
        dup.id = Uuid::new_v4().to_string();
        dup.name = args
            .new_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("{} (Copy)", source.name));

        // Copy stored credentials if present, rolling back partial copies on error.
        let mut copied_slots: Vec<CredentialKind> = Vec::new();
        for kind in [
            CredentialKind::DbPassword,
            CredentialKind::SshPassword,
            CredentialKind::SshPassphrase,
        ] {
            let has = self.vault.has_secret(&source.id, kind).map_err(|e| {
                McpAppError::connection_store(format!("failed to inspect source credential: {e}"))
            })?;
            if has {
                if let Err(err) = (|| -> AppResult<()> {
                    try_unlock_vault_from_env(&self.vault)?;
                    if let Some(secret) = self.vault.get_secret(&source.id, kind).map_err(|e| {
                        McpAppError::connection_store(format!("failed to read source credential: {e}"))
                    })? {
                        self.vault.set_secret(&dup.id, kind, &secret).map_err(|e| {
                            McpAppError::connection_store(format!(
                                "failed to copy credential to duplicated connection: {e}"
                            ))
                        })?;
                        copied_slots.push(kind);
                    }
                    Ok(())
                })() {
                    for slot in copied_slots {
                        let _ = self.vault.delete_secret(&dup.id, slot);
                    }
                    return Err(err);
                }
            }
        }

        if let Err(e) = self.config_store().upsert_connection(dup.clone()) {
            for slot in copied_slots {
                let _ = self.vault.delete_secret(&dup.id, slot);
            }
            return Err(McpAppError::connection_store(format!(
                "failed to duplicate connection: {e}"
            )));
        }

        let updated_snap = self.load_policy_snapshot()?;
        Ok(json!({
            "connection": summarize_connection(&updated_snap, &dup),
            "duplicatedFrom": source.id,
        }))
    }

    fn tool_remove_connection(
        &self,
        snap: &PolicySnapshot,
        args: ConnectionRefArgs,
    ) -> AppResult<Value> {
        let target = snap
            .resolve_connection(args.connection_id.as_deref(), args.connection_name.as_deref())?
            .clone();
        snap.require_permission(
            &target,
            None,
            McpPermissionLevel::Full,
            "removing connection",
        )?;

        // Delete encrypted credentials first so a vault failure leaves the connection profile
        // intact and retryable instead of stranding orphaned secrets.
        for kind in [
            CredentialKind::DbPassword,
            CredentialKind::SshPassword,
            CredentialKind::SshPassphrase,
        ] {
            self.vault.delete_secret(&target.id, kind).map_err(|e| {
                McpAppError::connection_store(format!(
                    "failed to delete stored credentials for '{}': {e}",
                    target.name
                ))
            })?;
        }

        self.config_store()
            .delete_connection(&target.id)
            .map_err(|e| McpAppError::connection_store(format!("failed to delete connection: {e}")))?;

        Ok(json!({
            "connectionId": target.id,
            "connectionName": target.name,
            "removed": true,
        }))
    }

    async fn tool_list_databases(
        &self,
        snap: &PolicySnapshot,
        args: ConnectionRefArgs,
    ) -> AppResult<Value> {
        let conn = snap.resolve_connection(args.connection_id.as_deref(), args.connection_name.as_deref())?;
        let session = open_driver_session(conn, &self.vault).await?;
        let dbs = session
            .list_databases()
            .await
            .map_err(|e| McpAppError::runtime(format!("list_databases failed: {e}")))?;
        let filtered: Vec<_> = dbs
            .into_iter()
            .filter(|db| snap.is_database_allowed(conn, Some(&db.name)))
            .collect();
        Ok(json!({
            "connectionId": conn.id,
            "connectionName": conn.name,
            "databases": filtered,
        }))
    }

    async fn tool_redis_scan_keys(
        &self,
        snap: &PolicySnapshot,
        args: RedisScanKeysArgs,
    ) -> AppResult<Value> {
        let conn = snap.resolve_connection(
            args.connection_id.as_deref(),
            args.connection_name.as_deref(),
        )?;
        let db = args.db.unwrap_or(conn.redis.db);
        if conn.redis.mode == navidog_core::RedisConnectionMode::Cluster && db != 0 {
            return Err(McpAppError::invalid_argument(format!(
                "Redis Cluster only supports logical database db0 (requested db{db})"
            )));
        }
        let db_name = format!("db{db}");
        snap.ensure_database_allowed(conn, Some(&db_name))?;
        let session = open_redis_session(conn, &self.vault).await?;
        let cursor = args.cursor.as_deref().unwrap_or("0");
        let pattern = args.pattern.as_deref().unwrap_or("*");
        let count = args.count.unwrap_or(100).clamp(10, 500);
        let page = session
            .scan_keys(db, cursor, pattern, args.key_type.as_deref(), count)
            .await
            .map_err(|e| McpAppError::runtime(format!("redis scan failed: {e}")))?;
        Ok(json!({
            "connectionId": conn.id,
            "connectionName": conn.name,
            "db": db,
            "page": page,
        }))
    }

    async fn tool_redis_get_key(
        &self,
        snap: &PolicySnapshot,
        args: RedisGetKeyArgs,
    ) -> AppResult<Value> {
        let conn = snap.resolve_connection(
            args.connection_id.as_deref(),
            args.connection_name.as_deref(),
        )?;
        let db = args.db.unwrap_or(conn.redis.db);
        if conn.redis.mode == navidog_core::RedisConnectionMode::Cluster && db != 0 {
            return Err(McpAppError::invalid_argument(format!(
                "Redis Cluster only supports logical database db0 (requested db{db})"
            )));
        }
        let db_name = format!("db{db}");
        snap.ensure_database_allowed(conn, Some(&db_name))?;
        let session = open_redis_session(conn, &self.vault).await?;
        let mut detail = session
            .get_key_detail(db, &args.key)
            .await
            .map_err(|e| McpAppError::runtime(format!("redis get_key failed: {e}")))?;
        let preview_truncated = bound_redis_key_detail_for_mcp(&mut detail);
        Ok(json!({
            "connectionId": conn.id,
            "connectionName": conn.name,
            "db": db,
            "previewTruncated": preview_truncated,
            "detail": detail,
        }))
    }

    async fn tool_list_schemas(
        &self,
        snap: &PolicySnapshot,
        args: DatabaseScopeArgs,
    ) -> AppResult<Value> {
        let conn = snap.resolve_connection(args.connection_id.as_deref(), args.connection_name.as_deref())?;
        let db = resolve_database(conn, args.database.as_deref(), snap)?;
        snap.ensure_database_allowed(conn, db.as_deref())?;
        let session = open_driver_session(conn, &self.vault).await?;
        let schemas = session
            .list_schemas(db.as_deref())
            .await
            .map_err(|e| McpAppError::runtime(format!("list_schemas failed: {e}")))?;
        Ok(json!({
            "connectionId": conn.id,
            "database": db,
            "schemas": schemas,
        }))
    }

    async fn tool_list_tables(
        &self,
        snap: &PolicySnapshot,
        args: ListTablesArgs,
    ) -> AppResult<Value> {
        let conn = snap.resolve_connection(args.connection_id.as_deref(), args.connection_name.as_deref())?;
        let (db, eff_schema) =
            resolve_target_scope(conn, args.database.as_deref(), args.schema.as_deref(), snap)?;
        snap.ensure_database_allowed(conn, db.as_deref())?;
        let session = open_driver_session(conn, &self.vault).await?;
        let tables = session
            .list_objects(db.as_deref(), eff_schema.as_deref(), ObjectKind::Table)
            .await
            .map_err(|e| McpAppError::runtime(format!("list tables failed: {e}")))?;
        let views = session
            .list_objects(db.as_deref(), eff_schema.as_deref(), ObjectKind::View)
            .await
            .unwrap_or_default();
        Ok(json!({
            "connectionId": conn.id,
            "connectionName": conn.name,
            "database": db,
            "schema": eff_schema,
            "tables": tables,
            "views": views,
        }))
    }

    async fn tool_describe_table(
        &self,
        snap: &PolicySnapshot,
        args: TableTargetArgs,
    ) -> AppResult<Value> {
        let conn = snap.resolve_connection(args.connection_id.as_deref(), args.connection_name.as_deref())?;
        let (db, eff_schema) =
            resolve_target_scope(conn, args.database.as_deref(), args.schema.as_deref(), snap)?;
        snap.ensure_database_allowed(conn, db.as_deref())?;
        let session = open_driver_session(conn, &self.vault).await?;
        let meta = session
            .describe_table(db.as_deref(), eff_schema.as_deref(), &args.table)
            .await
            .map_err(|e| McpAppError::runtime(format!("describe_table failed: {e}")))?;
        Ok(json!({
            "connectionId": conn.id,
            "database": db,
            "schema": eff_schema,
            "metadata": meta,
        }))
    }

    async fn tool_get_table_ddl(
        &self,
        snap: &PolicySnapshot,
        args: TableTargetArgs,
    ) -> AppResult<Value> {
        let conn = snap.resolve_connection(args.connection_id.as_deref(), args.connection_name.as_deref())?;
        let (db, eff_schema) =
            resolve_target_scope(conn, args.database.as_deref(), args.schema.as_deref(), snap)?;
        snap.ensure_database_allowed(conn, db.as_deref())?;
        let session = open_driver_session(conn, &self.vault).await?;
        let ddl = match session
            .object_ddl(
                db.as_deref(),
                eff_schema.as_deref(),
                ObjectKind::Table,
                &args.table,
            )
            .await
        {
            Ok(ddl) => ddl,
            Err(_) => session
                .object_ddl(
                    db.as_deref(),
                    eff_schema.as_deref(),
                    ObjectKind::View,
                    &args.table,
                )
                .await
                .map_err(|e| McpAppError::runtime(format!("get_table_ddl failed: {e}")))?,
        };
        Ok(json!({
            "connectionId": conn.id,
            "database": db,
            "schema": eff_schema,
            "table": args.table,
            "ddl": ddl,
        }))
    }

    async fn tool_list_routines(
        &self,
        snap: &PolicySnapshot,
        args: ListRoutinesArgs,
    ) -> AppResult<Value> {
        let conn = snap.resolve_connection(args.connection_id.as_deref(), args.connection_name.as_deref())?;
        let (db, eff_schema) =
            resolve_target_scope(conn, args.database.as_deref(), args.schema.as_deref(), snap)?;
        snap.ensure_database_allowed(conn, db.as_deref())?;
        let session = open_driver_session(conn, &self.vault).await?;

        let filter = args
            .routine_type
            .as_deref()
            .map(|s| s.trim().to_ascii_uppercase());
        let mut routines = Vec::new();

        if filter.is_none() || filter.as_deref() == Some("FUNCTION") {
            let funcs = session
                .list_objects(db.as_deref(), eff_schema.as_deref(), ObjectKind::Function)
                .await
                .unwrap_or_default();
            routines.extend(funcs);
        }
        if filter.is_none() || filter.as_deref() == Some("PROCEDURE") {
            let procs = session
                .list_objects(db.as_deref(), eff_schema.as_deref(), ObjectKind::Procedure)
                .await
                .unwrap_or_default();
            routines.extend(procs);
        }

        Ok(json!({
            "connectionId": conn.id,
            "database": db,
            "schema": eff_schema,
            "routines": routines,
        }))
    }

    async fn tool_get_routine_source(
        &self,
        snap: &PolicySnapshot,
        args: GetRoutineSourceArgs,
    ) -> AppResult<Value> {
        let conn = snap.resolve_connection(args.connection_id.as_deref(), args.connection_name.as_deref())?;
        let (db, eff_schema) =
            resolve_target_scope(conn, args.database.as_deref(), args.schema.as_deref(), snap)?;
        snap.ensure_database_allowed(conn, db.as_deref())?;
        let session = open_driver_session(conn, &self.vault).await?;

        let kinds = match args
            .routine_type
            .as_deref()
            .map(|s| s.trim().to_ascii_uppercase())
            .as_deref()
        {
            Some("PROCEDURE") => vec![ObjectKind::Procedure],
            Some("FUNCTION") => vec![ObjectKind::Function],
            _ => vec![ObjectKind::Function, ObjectKind::Procedure],
        };

        let mut last_err = None;
        for kind in kinds {
            match session
                .object_ddl(db.as_deref(), eff_schema.as_deref(), kind, &args.name)
                .await
            {
                Ok(source) => {
                    return Ok(json!({
                        "connectionId": conn.id,
                        "database": db,
                        "schema": eff_schema,
                        "name": args.name,
                        "routineType": kind,
                        "source": source,
                    }));
                }
                Err(err) => last_err = Some(err),
            }
        }
        Err(McpAppError::runtime(format!(
            "routine '{}' not found: {}",
            args.name,
            last_err
                .map(|e| e.to_string())
                .unwrap_or_else(|| "no source available".to_owned())
        )))
    }

    async fn tool_get_schema_context(
        &self,
        snap: &PolicySnapshot,
        args: GetSchemaContextArgs,
    ) -> AppResult<Value> {
        let conn = snap.resolve_connection(args.connection_id.as_deref(), args.connection_name.as_deref())?;
        let (db, eff_schema) =
            resolve_target_scope(conn, args.database.as_deref(), args.schema.as_deref(), snap)?;
        snap.ensure_database_allowed(conn, db.as_deref())?;
        let session = open_driver_session(conn, &self.vault).await?;

        let target_tables: Vec<String> = if let Some(explicit) = args.tables {
            explicit
                .into_iter()
                .map(|t| t.trim().to_owned())
                .filter(|t| !t.is_empty())
                .collect()
        } else {
            session
                .list_objects(db.as_deref(), eff_schema.as_deref(), ObjectKind::Table)
                .await
                .map_err(|e| McpAppError::runtime(format!("list tables failed: {e}")))?
                .into_iter()
                .take(40)
                .map(|o| o.name)
                .collect()
        };

        let mut lines = Vec::new();
        lines.push(format!(
            "-- Connection: {} ({})",
            conn.name,
            conn.dialect.display_name()
        ));
        if let Some(ref d) = db {
            lines.push(format!("-- Database: {d}"));
        }
        if let Some(ref s) = eff_schema {
            lines.push(format!("-- Schema: {s}"));
        }

        let mut table_summaries = Vec::new();
        for tbl in &target_tables {
            if let Ok(meta) = session
                .describe_table(db.as_deref(), eff_schema.as_deref(), tbl)
                .await
            {
                let cols: Vec<String> = meta
                    .columns
                    .iter()
                    .map(|c| {
                        let mut parts = vec![format!("{} {}", c.name, c.data_type)];
                        if c.primary_key {
                            parts.push("PK".to_owned());
                        }
                        if !c.nullable {
                            parts.push("NOT NULL".to_owned());
                        }
                        parts.join(" ")
                    })
                    .collect();
                lines.push(format!("TABLE {tbl} ({})", cols.join(", ")));
                for fk in &meta.foreign_keys {
                    lines.push(format!(
                        "  FK ({}) -> {}({})",
                        fk.columns.join(", "),
                        fk.ref_table,
                        fk.ref_columns.join(", ")
                    ));
                }
                table_summaries.push(json!({
                    "table": tbl,
                    "columnCount": meta.columns.len(),
                    "primaryKey": meta.columns.iter().filter(|c| c.primary_key).map(|c| &c.name).collect::<Vec<_>>(),
                    "foreignKeyCount": meta.foreign_keys.len(),
                }));
            }
        }

        Ok(json!({
            "connectionName": conn.name,
            "dialect": conn.dialect,
            "database": db,
            "schema": args.schema,
            "tableCount": table_summaries.len(),
            "tables": table_summaries,
            "context": lines.join("\n"),
        }))
    }

    async fn tool_query(&self, snap: &PolicySnapshot, args: ReadOnlyQueryArgs) -> AppResult<Value> {
        let conn = snap.resolve_connection(args.connection_id.as_deref(), args.connection_name.as_deref())?;
        let db = resolve_database(conn, args.database.as_deref(), snap)?;
        snap.check_strict_read_only_sql(conn, db.as_deref(), &args.sql)?;

        let timeout = resolve_timeout(snap, args.timeout_secs);
        let max_rows = clamp_max_rows(args.max_rows);
        if snap.env.debug_sql {
            eprintln!("[navidog:mcp:query] [{}] {}", conn.name, args.sql);
        }

        let session = open_driver_session(conn, &self.vault).await?;
        let exec = tokio::time::timeout(timeout, session.execute_sql(db.as_deref(), &args.sql))
            .await
            .map_err(|_| McpAppError::timeout(format!("query timed out after {}s", timeout.as_secs())))?
            .map_err(|e| McpAppError::runtime(format!("query failed: {e}")))?;

        let result = exec
            .results
            .first()
            .map(|rs| result_set_to_json(rs, max_rows))
            .unwrap_or_else(|| json!({ "columns": [], "rows": [], "rowCount": 0 }));

        Ok(json!({
            "connectionName": conn.name,
            "database": db,
            "totalElapsedMs": exec.total_elapsed_ms,
            "result": result,
        }))
    }

    async fn tool_execute_query(
        &self,
        snap: &PolicySnapshot,
        args: ExecuteQueryArgs,
    ) -> AppResult<Value> {
        let timeout = resolve_timeout(snap, args.timeout_secs);
        let max_rows = clamp_max_rows(args.max_rows);

        if let Some(ref sid) = args.session_id {
            let stateful = self.sessions.get(sid).await?;
            let conn = snap.resolve_connection(Some(&stateful.connection_id), None)?;
            if contains_explicit_tx_control(conn.dialect, &args.sql) {
                return Err(McpAppError::sql_blocked(
                    "raw transaction statements (BEGIN/COMMIT/ROLLBACK/SAVEPOINT) are blocked on stateful sessions; use navidog_begin_transaction, navidog_commit_transaction, and navidog_rollback_transaction instead",
                ));
            }
            let db = args
                .database
                .as_deref()
                .map(str::to_owned)
                .or_else(|| stateful.database.clone());
            let risk = snap.check_sql_execution(conn, db.as_deref(), &args.sql, None)?;
            if snap.env.debug_sql {
                eprintln!("[navidog:mcp:session:{sid}] {}", args.sql);
            }
            let sql = args.sql.clone();
            let db_clone = db.clone();
            let exec = stateful
                .run_serialized(|session, tx_state| async move {
                    let fut = tokio::time::timeout(
                        timeout,
                        session.execute_sql(db_clone.as_deref(), &sql),
                    )
                    .await;
                    match fut {
                        Err(_) => {
                            let next = if tx_state == TransactionState::Active {
                                Some(TransactionState::Unknown)
                            } else {
                                None
                            };
                            (
                                Err(McpAppError::timeout(format!(
                                    "query timed out after {}s",
                                    timeout.as_secs()
                                ))),
                                next,
                            )
                        }
                        Ok(Err(e)) => (Err(McpAppError::runtime(format!("query failed: {e}"))), None),
                        Ok(Ok(exec)) => (Ok(exec), None),
                    }
                })
                .await?;
            let tx_state = stateful.tx_state().await;
            let results: Vec<Value> = exec
                .results
                .iter()
                .map(|rs| result_set_to_json(rs, max_rows))
                .collect();
            return Ok(json!({
                "sessionId": sid,
                "transactionState": tx_state,
                "connectionName": conn.name,
                "database": db,
                "riskLevel": risk.as_str(),
                "totalElapsedMs": exec.total_elapsed_ms,
                "results": results,
            }));
        }

        let conn = snap.resolve_connection(args.connection_id.as_deref(), args.connection_name.as_deref())?;
        let db = resolve_database(conn, args.database.as_deref(), snap)?;
        let risk = snap.check_sql_execution(conn, db.as_deref(), &args.sql, None)?;
        if snap.env.debug_sql {
            eprintln!("[navidog:mcp:exec] [{}] {}", conn.name, args.sql);
        }

        let session = open_driver_session(conn, &self.vault).await?;
        let exec = tokio::time::timeout(timeout, session.execute_sql(db.as_deref(), &args.sql))
            .await
            .map_err(|_| McpAppError::timeout(format!("query timed out after {}s", timeout.as_secs())))?
            .map_err(|e| McpAppError::runtime(format!("query failed: {e}")))?;

        let results: Vec<Value> = exec
            .results
            .iter()
            .map(|rs| result_set_to_json(rs, max_rows))
            .collect();
        Ok(json!({
            "connectionName": conn.name,
            "database": db,
            "riskLevel": risk.as_str(),
            "totalElapsedMs": exec.total_elapsed_ms,
            "results": results,
        }))
    }

    async fn tool_explain_query(
        &self,
        snap: &PolicySnapshot,
        args: ExplainQueryArgs,
    ) -> AppResult<Value> {
        let conn = snap.resolve_connection(args.connection_id.as_deref(), args.connection_name.as_deref())?;
        let db = resolve_database(conn, args.database.as_deref(), snap)?;
        if contains_explain_analyze(conn.dialect, &args.sql) {
            return Err(McpAppError::sql_blocked(
                "EXPLAIN ANALYZE is forbidden because it executes the underlying query",
            ));
        }
        snap.check_strict_read_only_sql(conn, db.as_deref(), &args.sql)?;

        let secs = args.timeout_secs.unwrap_or(30).clamp(1, 60);
        let timeout = Duration::from_secs(secs);

        let session = open_driver_session(conn, &self.vault).await?;
        let plan = tokio::time::timeout(timeout, session.explain_sql(db.as_deref(), &args.sql))
            .await
            .map_err(|_| McpAppError::timeout(format!("explain timed out after {secs}s")))?
            .map_err(|e| McpAppError::runtime(format!("explain_query failed: {e}")))?;

        Ok(json!({
            "connectionName": conn.name,
            "dialect": conn.dialect,
            "database": db,
            "plan": result_set_to_json(&plan, MAX_ALLOWED_ROWS),
        }))
    }

    async fn tool_execute_batch(
        &self,
        snap: &PolicySnapshot,
        args: ExecuteBatchArgs,
    ) -> AppResult<Value> {
        let use_tx = args.use_transaction.unwrap_or(false);
        let continue_on_error = args.continue_on_error.unwrap_or(false);
        if use_tx && args.session_id.is_some() {
            return Err(McpAppError::invalid_argument(
                "use_transaction cannot be combined with session_id; use navidog_begin_transaction on the session instead",
            ));
        }
        if use_tx && continue_on_error {
            return Err(McpAppError::invalid_argument(
                "use_transaction cannot be combined with continue_on_error",
            ));
        }

        let timeout = resolve_timeout(snap, args.timeout_secs);
        let max_rows = DEFAULT_MAX_ROWS;

        let (conn, db, maybe_stateful) = if let Some(ref sid) = args.session_id {
            let stateful = self.sessions.get(sid).await?;
            let conn = snap.resolve_connection(Some(&stateful.connection_id), None)?;
            let db = args
                .database
                .as_deref()
                .map(str::to_owned)
                .or_else(|| stateful.database.clone());
            (conn, db, Some(stateful))
        } else {
            let conn = snap.resolve_connection(args.connection_id.as_deref(), args.connection_name.as_deref())?;
            let db = resolve_database(conn, args.database.as_deref(), snap)?;
            (conn, db, None)
        };

        // Validate entire script against policy before executing any statement.
        let risk = snap.check_sql_execution(conn, db.as_deref(), &args.sql, None)?;
        let stmts = split_statements(conn.dialect, &args.sql);
        if stmts.is_empty() {
            return Err(McpAppError::invalid_argument("batch script contains no SQL statements"));
        }

        if use_tx && contains_explicit_tx_control(conn.dialect, &args.sql) {
            return Err(McpAppError::sql_blocked(
                "raw transaction statements (BEGIN/COMMIT/ROLLBACK/SAVEPOINT) cannot be used inside use_transaction batches because the batch already manages the transaction boundary",
            ));
        }

        if use_tx
            && stmts.len() > 1
            && matches!(conn.dialect, Dialect::MySql | Dialect::MariaDb)
            && contains_ddl_statement(conn.dialect, &args.sql)
        {
            return Err(McpAppError::transaction_unsupported(
                "MySQL/MariaDB DDL statements trigger implicit commits and cannot be executed atomically with use_transaction",
            ));
        }

        let stmt_count = stmts.len();

        if let Some(stateful) = maybe_stateful {
            if contains_explicit_tx_control(conn.dialect, &args.sql) {
                return Err(McpAppError::sql_blocked(
                    "raw transaction statements (BEGIN/COMMIT/ROLLBACK/SAVEPOINT) are blocked on stateful sessions; use navidog_begin_transaction, navidog_commit_transaction, and navidog_rollback_transaction instead",
                ));
            }
            let db_clone = db.clone();
            let stmt_texts: Vec<String> = stmts.into_iter().map(|s| s.text).collect();
            let (outcomes, timed_out) = stateful
                .run_serialized(|session, tx_state| async move {
                    let (outcomes, timed_out) = run_batch_statements(
                        session,
                        db_clone.as_deref(),
                        &stmt_texts,
                        continue_on_error,
                        max_rows,
                        timeout,
                    )
                    .await;
                    let next = if timed_out && tx_state == TransactionState::Active {
                        Some(TransactionState::Unknown)
                    } else {
                        None
                    };
                    (Ok((outcomes, timed_out)), next)
                })
                .await?;
            let tx_state = stateful.tx_state().await;
            let completed = !timed_out && outcomes.len() == stmt_count;
            return Ok(json!({
                "sessionId": stateful.session_id,
                "transactionState": tx_state,
                "connectionName": conn.name,
                "database": db,
                "riskLevel": risk.as_str(),
                "timedOut": timed_out,
                "completed": completed,
                "statementResults": outcomes,
            }));
        }

        // Open driver session targeted at the resolved batch database so PostgreSQL `begin_tx()`
        // starts and commits/rolls back on the exact database selected for the batch.
        let mut batch_conn = conn.clone();
        if db.is_some() {
            batch_conn.database = db.clone();
        }
        let session = open_driver_session(&batch_conn, &self.vault).await?;
        let stmt_texts: Vec<String> = stmts.into_iter().map(|s| s.text).collect();

        if use_tx && stmt_texts.len() > 1 {
            session.begin_tx().await.map_err(|e| {
                McpAppError::transaction_unsupported(format!("failed to begin batch transaction: {e}"))
            })?;
            let mut total_affected = 0u64;
            let mut total_elapsed_ms = 0u64;
            for (idx, stmt) in stmt_texts.iter().enumerate() {
                match tokio::time::timeout(timeout, session.execute_sql(db.as_deref(), stmt)).await
                {
                    Ok(Ok(exec)) => {
                        total_elapsed_ms += exec.total_elapsed_ms;
                        for r in &exec.results {
                            total_affected += r.affected_rows;
                        }
                    }
                    Ok(Err(e)) => {
                        return match session.rollback_tx().await {
                            Ok(()) => Err(McpAppError::runtime(format!(
                                "batch rolled back at statement #{}: {e}",
                                idx + 1
                            ))),
                            Err(rb_err) => Err(McpAppError::transaction_state_unknown(format!(
                                "batch failed at statement #{}: {e}; rollback also failed: {rb_err}",
                                idx + 1
                            ))),
                        };
                    }
                    Err(_) => {
                        return match session.rollback_tx().await {
                            Ok(()) => Err(McpAppError::timeout(format!(
                                "batch rolled back after timeout at statement #{}",
                                idx + 1
                            ))),
                            Err(rb_err) => Err(McpAppError::transaction_state_unknown(format!(
                                "batch timed out at statement #{}; rollback also failed: {rb_err}",
                                idx + 1
                            ))),
                        };
                    }
                }
            }
            session.commit_tx().await.map_err(|e| {
                McpAppError::runtime(format!("failed to commit batch transaction: {e}"))
            })?;
            return Ok(json!({
                "connectionName": conn.name,
                "database": db,
                "riskLevel": risk.as_str(),
                "useTransaction": true,
                "committed": true,
                "statementCount": stmt_texts.len(),
                "totalAffectedRows": total_affected,
                "totalElapsedMs": total_elapsed_ms,
            }));
        }

        let (outcomes, timed_out) = run_batch_statements(
            session,
            db.as_deref(),
            &stmt_texts,
            continue_on_error,
            max_rows,
            timeout,
        )
        .await;
        let completed = !timed_out && outcomes.len() == stmt_count;

        Ok(json!({
            "connectionName": conn.name,
            "database": db,
            "riskLevel": risk.as_str(),
            "useTransaction": false,
            "timedOut": timed_out,
            "completed": completed,
            "statementResults": outcomes,
        }))
    }

    async fn tool_open_session(
        &self,
        snap: &PolicySnapshot,
        args: OpenSessionArgs,
    ) -> AppResult<Value> {
        let conn = snap.resolve_connection(args.connection_id.as_deref(), args.connection_name.as_deref())?;
        let db = resolve_database(conn, args.database.as_deref(), snap)?;
        snap.ensure_database_allowed(conn, db.as_deref())?;
        let enable_tx = args.enable_transactions.unwrap_or(true);

        let handle = self
            .sessions
            .open(conn, db.clone(), enable_tx, &self.vault)
            .await?;

        Ok(json!({
            "sessionId": handle.session_id,
            "connectionId": conn.id,
            "connectionName": conn.name,
            "dialect": conn.dialect,
            "database": db,
            "enableTransactions": enable_tx,
            "transactionState": TransactionState::Idle,
            "idleTtlSecs": self.sessions.idle_ttl_secs(),
        }))
    }

    async fn tool_begin_transaction(
        &self,
        snap: &PolicySnapshot,
        args: SessionIdArgs,
    ) -> AppResult<Value> {
        let stateful = self.sessions.get(&args.session_id).await?;
        if !stateful.enable_transactions {
            return Err(McpAppError::transaction_unsupported(
                "transactions were disabled when this session was opened",
            ));
        }
        let conn = snap.resolve_connection(Some(&stateful.connection_id), None)?;
        snap.require_permission(
            conn,
            stateful.database.as_deref(),
            McpPermissionLevel::Write,
            "beginning a transaction",
        )?;

        stateful
            .run_serialized(|session, tx_state| async move {
                if tx_state == TransactionState::Active {
                    return (
                        Err(McpAppError::invalid_argument(
                            "a transaction is already active on this session",
                        )),
                        None,
                    );
                }
                match session.begin_tx().await {
                    Ok(()) => (Ok(()), Some(TransactionState::Active)),
                    Err(e) => (
                        Err(McpAppError::runtime(format!("begin_transaction failed: {e}"))),
                        None,
                    ),
                }
            })
            .await?;

        Ok(json!({
            "sessionId": stateful.session_id,
            "transactionState": TransactionState::Active,
        }))
    }

    async fn tool_commit_transaction(
        &self,
        snap: &PolicySnapshot,
        args: SessionIdArgs,
    ) -> AppResult<Value> {
        let stateful = self.sessions.get(&args.session_id).await?;
        let conn = snap.resolve_connection(Some(&stateful.connection_id), None)?;
        snap.require_permission(
            conn,
            stateful.database.as_deref(),
            McpPermissionLevel::Write,
            "committing a transaction",
        )?;

        stateful
            .run_serialized(|session, tx_state| async move {
                if tx_state != TransactionState::Active {
                    return (
                        Err(McpAppError::invalid_argument(
                            "no active transaction to commit on this session",
                        )),
                        None,
                    );
                }
                match session.commit_tx().await {
                    Ok(()) => (Ok(()), Some(TransactionState::Idle)),
                    Err(e) => (
                        Err(McpAppError::transaction_state_unknown(format!(
                            "commit_transaction failed: {e}"
                        ))),
                        Some(TransactionState::Unknown),
                    ),
                }
            })
            .await?;

        Ok(json!({
            "sessionId": stateful.session_id,
            "transactionState": TransactionState::Idle,
            "transactionOutcome": "committed",
        }))
    }

    async fn tool_rollback_transaction(
        &self,
        _snap: &PolicySnapshot,
        args: SessionIdArgs,
    ) -> AppResult<Value> {
        // Always allow rollback for cleanup even if write permission was revoked mid-session.
        let stateful = self.sessions.get(&args.session_id).await?;
        stateful
            .run_serialized(|session, tx_state| async move {
                if tx_state != TransactionState::Active {
                    return (
                        Err(McpAppError::invalid_argument(
                            "no active transaction to roll back on this session",
                        )),
                        None,
                    );
                }
                match session.rollback_tx().await {
                    Ok(()) => (Ok(()), Some(TransactionState::Idle)),
                    Err(e) => (
                        Err(McpAppError::transaction_state_unknown(format!(
                            "rollback_transaction failed: {e}"
                        ))),
                        Some(TransactionState::Unknown),
                    ),
                }
            })
            .await?;

        Ok(json!({
            "sessionId": stateful.session_id,
            "transactionState": TransactionState::Idle,
            "transactionOutcome": "rolled_back",
        }))
    }

    async fn tool_close_session(&self, args: SessionIdArgs) -> AppResult<Value> {
        let rolled_back = self.sessions.close(&args.session_id).await?;
        Ok(json!({
            "sessionId": args.session_id,
            "closed": true,
            "rolledBackActiveTransaction": rolled_back,
        }))
    }
}

async fn run_batch_statements(
    session: Arc<dyn Session>,
    database: Option<&str>,
    statements: &[String],
    continue_on_error: bool,
    max_rows: usize,
    timeout: Duration,
) -> (Vec<Value>, bool) {
    let mut outcomes = Vec::with_capacity(statements.len());
    let mut timed_out = false;
    for (idx, stmt) in statements.iter().enumerate() {
        let res = tokio::time::timeout(timeout, session.execute_sql(database, stmt)).await;
        match res {
            Ok(Ok(exec)) => {
                let first = exec
                    .results
                    .first()
                    .map(|rs| result_set_to_json(rs, max_rows));
                outcomes.push(json!({
                    "index": idx + 1,
                    "statement": stmt,
                    "ok": true,
                    "elapsedMs": exec.total_elapsed_ms,
                    "result": first,
                }));
            }
            Ok(Err(e)) => {
                outcomes.push(json!({
                    "index": idx + 1,
                    "statement": stmt,
                    "ok": false,
                    "error": e.to_string(),
                }));
                if !continue_on_error {
                    break;
                }
            }
            Err(_) => {
                outcomes.push(json!({
                    "index": idx + 1,
                    "statement": stmt,
                    "ok": false,
                    "timedOut": true,
                    "error": format!("statement timed out after {}s", timeout.as_secs()),
                }));
                timed_out = true;
                break;
            }
        }
    }
    (outcomes, timed_out)
}

fn resolve_database(
    conn: &ConnectionConfig,
    requested: Option<&str>,
    snap: &PolicySnapshot,
) -> AppResult<Option<String>> {
    let explicit = requested.map(str::trim).filter(|s| !s.is_empty());
    if let Some(db) = explicit {
        return Ok(Some(db.to_owned()));
    }
    if let Some(ref scoped) = snap.env.scope_database {
        return Ok(Some(scoped.clone()));
    }
    Ok(PolicySnapshot::effective_target_database_owned(conn, None))
}

/// Resolves canonical `(database, schema)` passed to drivers so MySQL/MariaDB cannot bypass
/// database allowlists by passing a different database name in `schema`, while preserving exact
/// quoted PostgreSQL schema identifiers.
fn resolve_target_scope(
    conn: &ConnectionConfig,
    requested_db: Option<&str>,
    requested_schema: Option<&str>,
    snap: &PolicySnapshot,
) -> AppResult<(Option<String>, Option<String>)> {
    let raw_nonblank_schema = requested_schema
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned);
    if matches!(conn.dialect, Dialect::MySql | Dialect::MariaDb) {
        let effective_db = raw_nonblank_schema
            .as_deref()
            .map(str::trim)
            .or(requested_db);
        let db = resolve_database(conn, effective_db, snap)?;
        return Ok((db, None));
    }
    let db = resolve_database(conn, requested_db, snap)?;
    Ok((db, raw_nonblank_schema))
}

fn resolve_timeout(snap: &PolicySnapshot, override_secs: Option<u64>) -> Duration {
    let secs = override_secs
        .unwrap_or_else(|| snap.policy.effective_timeout_secs())
        .clamp(1, 3600);
    Duration::from_secs(secs)
}

fn clamp_max_rows(requested: Option<usize>) -> usize {
    requested
        .unwrap_or(DEFAULT_MAX_ROWS)
        .clamp(1, MAX_ALLOWED_ROWS)
}

fn parse_args<T: for<'de> Deserialize<'de>>(value: Value) -> AppResult<T> {
    let normalized = if value.is_null() {
        Value::Object(serde_json::Map::new())
    } else {
        value
    };
    serde_json::from_value(normalized)
        .map_err(|e| McpAppError::invalid_argument(format!("invalid tool arguments: {e}")))
}

/// Safe public summary of a connection (never includes passwords or secrets).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionSummary {
    pub id: String,
    pub name: String,
    pub dialect: Dialect,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub database: Option<String>,
    pub sqlite_path: Option<String>,
    pub notes: Option<String>,
    pub read_only: bool,
    pub is_production: bool,
    pub effective_permission: EffectivePermission,
}

pub fn summarize_connection(snap: &PolicySnapshot, conn: &ConnectionConfig) -> ConnectionSummary {
    ConnectionSummary {
        id: conn.id.clone(),
        name: conn.name.clone(),
        dialect: conn.dialect,
        host: conn.host.clone(),
        port: conn.port,
        username: conn.username.clone(),
        database: conn.database.clone(),
        sqlite_path: conn.sqlite_path.clone(),
        notes: conn.notes.clone(),
        read_only: conn.read_only,
        is_production: conn.is_production,
        effective_permission: snap.effective_permission(conn, conn.database.as_deref()),
    }
}

pub fn cell_value_to_json(cell: &CellValue) -> Value {
    match cell {
        CellValue::Null => Value::Null,
        CellValue::Bool(b) => Value::Bool(*b),
        CellValue::Int(n) => json!(n),
        CellValue::Uint(n) => json!(n),
        CellValue::Float(f) => json!(f),
        CellValue::Text(s) => Value::String(s.clone()),
        CellValue::Json(s) => serde_json::from_str(s).unwrap_or_else(|_| Value::String(s.clone())),
        CellValue::Bytes(bytes) => Value::String(format!("0x{}", hex::encode(bytes))),
    }
}

pub fn result_set_to_json(rs: &QueryResultSet, max_rows: usize) -> Value {
    let total_rows = rs.rows.len();
    let truncated = total_rows > max_rows;

    // Pre-allocate collision-free JSON keys across all columns so duplicate aliases never
    // overwrite another column (including aliases like `x_3` followed by duplicate `x`).
    let mut reserved: std::collections::HashSet<String> =
        rs.columns.iter().map(|c| c.name.clone()).collect();
    let mut assigned = std::collections::HashSet::with_capacity(rs.columns.len());
    let mut col_keys = Vec::with_capacity(rs.columns.len());
    for (idx, col) in rs.columns.iter().enumerate() {
        let key = if assigned.insert(col.name.clone()) {
            col.name.clone()
        } else {
            let mut suffix = idx + 1;
            let mut candidate = format!("{}_{}", col.name, suffix);
            while reserved.contains(&candidate) || assigned.contains(&candidate) {
                suffix += 1;
                candidate = format!("{}_{}", col.name, suffix);
            }
            reserved.insert(candidate.clone());
            assigned.insert(candidate.clone());
            candidate
        };
        col_keys.push(key);
    }

    let columns: Vec<Value> = rs
        .columns
        .iter()
        .zip(col_keys.iter())
        .map(|(c, key)| {
            json!({
                "name": c.name,
                "key": key,
                "dataType": c.data_type,
                "nullable": c.nullable,
                "primaryKey": c.primary_key,
            })
        })
        .collect();

    let rows: Vec<Value> = rs
        .rows
        .iter()
        .take(max_rows)
        .map(|row| {
            let mut obj = serde_json::Map::with_capacity(rs.columns.len());
            for (idx, key) in col_keys.iter().enumerate() {
                let val = row
                    .get(idx)
                    .map(cell_value_to_json)
                    .unwrap_or(Value::Null);
                obj.insert(key.clone(), val);
            }
            Value::Object(obj)
        })
        .collect();

    json!({
        "statement": rs.statement,
        "columns": columns,
        "rows": rows,
        "rowCount": rows.len(),
        "totalRows": total_rows,
        "truncated": truncated,
        "affectedRows": rs.affected_rows,
        "elapsedMs": rs.elapsed_ms,
        "message": rs.message,
    })
}

// -----------------------------------------------------------------------------
// Typed MCP Tool Input Schemas (using rmcp::schemars::JsonSchema)
// -----------------------------------------------------------------------------

#[derive(Debug, Default, Deserialize, JsonSchema)]
pub struct EmptyArgs {}

#[derive(Debug, Deserialize, JsonSchema)]
pub struct ConnectionRefArgs {
    /// Connection ID returned by `navidog_list_connections`.
    pub connection_id: Option<String>,
    /// Connection display name (used when `connection_id` is omitted).
    pub connection_name: Option<String>,
}

#[derive(Debug, Deserialize, JsonSchema)]
pub struct DatabaseScopeArgs {
    pub connection_id: Option<String>,
    pub connection_name: Option<String>,
    /// Optional database name (defaults to connection default database).
    pub database: Option<String>,
}

#[derive(Debug, Deserialize, JsonSchema)]
pub struct ListTablesArgs {
    pub connection_id: Option<String>,
    pub connection_name: Option<String>,
    pub database: Option<String>,
    /// Optional schema name (e.g. `public` for PostgreSQL).
    pub schema: Option<String>,
}

#[derive(Debug, Deserialize, JsonSchema)]
pub struct TableTargetArgs {
    pub connection_id: Option<String>,
    pub connection_name: Option<String>,
    pub database: Option<String>,
    pub schema: Option<String>,
    /// Table or view name.
    pub table: String,
}

#[derive(Debug, Deserialize, JsonSchema)]
pub struct ListRoutinesArgs {
    pub connection_id: Option<String>,
    pub connection_name: Option<String>,
    pub database: Option<String>,
    pub schema: Option<String>,
    /// Optional filter: `PROCEDURE` or `FUNCTION`.
    pub routine_type: Option<String>,
}

#[derive(Debug, Deserialize, JsonSchema)]
pub struct GetRoutineSourceArgs {
    pub connection_id: Option<String>,
    pub connection_name: Option<String>,
    pub database: Option<String>,
    pub schema: Option<String>,
    /// Routine name.
    pub name: String,
    /// Optional routine type (`PROCEDURE` or `FUNCTION`).
    pub routine_type: Option<String>,
}

#[derive(Debug, Deserialize, JsonSchema)]
pub struct GetSchemaContextArgs {
    pub connection_id: Option<String>,
    pub connection_name: Option<String>,
    pub database: Option<String>,
    pub schema: Option<String>,
    /// Optional subset of table names to include (defaults to up to 40 tables).
    pub tables: Option<Vec<String>>,
}

#[derive(Debug, Deserialize, JsonSchema)]
pub struct ReadOnlyQueryArgs {
    pub connection_id: Option<String>,
    pub connection_name: Option<String>,
    pub database: Option<String>,
    /// Single read-only SQL statement (SELECT, SHOW, DESC, EXPLAIN, or WITH).
    pub sql: String,
    /// Maximum rows returned (1..=1000, default 100).
    pub max_rows: Option<usize>,
    /// Query timeout in seconds (1..=3600).
    pub timeout_secs: Option<u64>,
}

#[derive(Debug, Deserialize, JsonSchema)]
pub struct ExecuteQueryArgs {
    pub connection_id: Option<String>,
    pub connection_name: Option<String>,
    pub database: Option<String>,
    /// Optional stateful session ID returned by `navidog_open_session`.
    pub session_id: Option<String>,
    /// SQL query to execute within connection/database permissions.
    pub sql: String,
    /// Maximum rows returned (1..=1000, default 100).
    pub max_rows: Option<usize>,
    /// Query timeout in seconds (1..=3600).
    pub timeout_secs: Option<u64>,
}

#[derive(Debug, Deserialize, JsonSchema)]
pub struct ExplainQueryArgs {
    pub connection_id: Option<String>,
    pub connection_name: Option<String>,
    pub database: Option<String>,
    /// Single read-only SQL statement to explain without executing.
    pub sql: String,
    /// Timeout in seconds (1..=60, default 30).
    pub timeout_secs: Option<u64>,
}

#[derive(Debug, Deserialize, JsonSchema)]
pub struct ExecuteBatchArgs {
    pub connection_id: Option<String>,
    pub connection_name: Option<String>,
    pub database: Option<String>,
    /// Optional stateful session ID returned by `navidog_open_session`.
    pub session_id: Option<String>,
    /// Multi-statement SQL script.
    pub sql: String,
    /// Continue executing remaining statements after a statement error (cannot combine with `use_transaction`).
    pub continue_on_error: Option<bool>,
    /// Wrap multi-statement batch in an atomic transaction (cannot combine with `session_id` or `continue_on_error`).
    pub use_transaction: Option<bool>,
    /// Per-statement timeout in seconds (1..=3600).
    pub timeout_secs: Option<u64>,
}

#[derive(Debug, Deserialize, JsonSchema)]
pub struct OpenSessionArgs {
    pub connection_id: Option<String>,
    pub connection_name: Option<String>,
    pub database: Option<String>,
    /// Whether explicit transaction tools may be used on this session (default true).
    pub enable_transactions: Option<bool>,
}

#[derive(Debug, Deserialize, JsonSchema)]
pub struct SessionIdArgs {
    /// Stateful session ID returned by `navidog_open_session`.
    pub session_id: String,
}

#[derive(Debug, Deserialize, JsonSchema)]
pub struct AddConnectionArgs {
    /// Optional connection URI (`postgres://...`, `mysql://...`, `sqlite:///...`).
    pub uri: Option<String>,
    /// Display name for the saved connection.
    pub name: Option<String>,
    /// Database dialect (`"mysql"`, `"mariadb"`, `"postgres"`, or `"sqlite"`) when `uri` is omitted.
    pub dialect: Option<String>,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub username: Option<String>,
    pub password: Option<String>,
    pub database: Option<String>,
    pub sqlite_path: Option<String>,
    pub notes: Option<String>,
    pub read_only: Option<bool>,
    pub is_production: Option<bool>,
}

#[derive(Debug, Deserialize, JsonSchema)]
pub struct UpdateConnectionArgs {
    pub connection_id: Option<String>,
    pub connection_name: Option<String>,
    pub name: Option<String>,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub username: Option<String>,
    pub password: Option<String>,
    pub database: Option<String>,
    pub notes: Option<String>,
}

#[derive(Debug, Deserialize, JsonSchema)]
pub struct DuplicateConnectionArgs {
    pub connection_id: Option<String>,
    pub connection_name: Option<String>,
    /// Display name for the duplicated connection.
    pub new_name: Option<String>,
}

#[derive(Debug, Deserialize, JsonSchema)]
pub struct RedisScanKeysArgs {
    pub connection_id: Option<String>,
    pub connection_name: Option<String>,
    /// Logical Redis database index (default: connection's default DB).
    pub db: Option<u32>,
    /// SCAN cursor returned by the previous call (default: "0").
    pub cursor: Option<String>,
    /// Glob pattern passed to SCAN MATCH (default: "*").
    pub pattern: Option<String>,
    /// Optional Redis type filter (string, hash, list, set, zset, stream).
    pub key_type: Option<String>,
    /// Approximate keys per page (10..500, default 100).
    pub count: Option<usize>,
}

#[derive(Debug, Deserialize, JsonSchema)]
pub struct RedisGetKeyArgs {
    pub connection_id: Option<String>,
    pub connection_name: Option<String>,
    /// Logical Redis database index (default: connection's default DB).
    pub db: Option<u32>,
    /// Exact Redis key name to inspect.
    pub key: String,
}

/// Generates JSON schema objects for every built-in MCP tool via `rmcp::schemars`.
pub fn tool_input_schema(tool_name: &str) -> Arc<serde_json::Map<String, Value>> {
    fn schema_of<T: JsonSchema>() -> Arc<serde_json::Map<String, Value>> {
        let root = schemars::schema_for!(T);
        match serde_json::to_value(root) {
            Ok(Value::Object(map)) => Arc::new(map),
            _ => Arc::new(serde_json::Map::new()),
        }
    }

    match tool_name {
        "navidog_list_connections" => schema_of::<EmptyArgs>(),
        "navidog_add_connection" => schema_of::<AddConnectionArgs>(),
        "navidog_update_connection" => schema_of::<UpdateConnectionArgs>(),
        "navidog_duplicate_connection" => schema_of::<DuplicateConnectionArgs>(),
        "navidog_remove_connection" => schema_of::<ConnectionRefArgs>(),
        "navidog_list_databases" => schema_of::<ConnectionRefArgs>(),
        "navidog_list_schemas" => schema_of::<DatabaseScopeArgs>(),
        "navidog_list_tables" => schema_of::<ListTablesArgs>(),
        "navidog_describe_table" => schema_of::<TableTargetArgs>(),
        "navidog_get_table_ddl" => schema_of::<TableTargetArgs>(),
        "navidog_list_routines" => schema_of::<ListRoutinesArgs>(),
        "navidog_get_routine_source" => schema_of::<GetRoutineSourceArgs>(),
        "navidog_redis_scan_keys" => schema_of::<RedisScanKeysArgs>(),
        "navidog_redis_get_key" => schema_of::<RedisGetKeyArgs>(),
        "navidog_get_schema_context" => schema_of::<GetSchemaContextArgs>(),
        "navidog_query" => schema_of::<ReadOnlyQueryArgs>(),
        "navidog_execute_query" => schema_of::<ExecuteQueryArgs>(),
        "navidog_explain_query" => schema_of::<ExplainQueryArgs>(),
        "navidog_execute_batch" => schema_of::<ExecuteBatchArgs>(),
        "navidog_open_session" => schema_of::<OpenSessionArgs>(),
        "navidog_begin_transaction"
        | "navidog_commit_transaction"
        | "navidog_rollback_transaction"
        | "navidog_close_session" => schema_of::<SessionIdArgs>(),
        _ => Arc::new(serde_json::Map::new()),
    }
}

/// Helper to build a BTreeMap of tool names to descriptors for quick lookup.
pub fn tool_catalog_map() -> BTreeMap<String, crate::policy::McpToolDescriptor> {
    crate::policy::builtin_tool_catalog()
        .into_iter()
        .map(|d| (d.name.clone(), d))
        .collect()
}

fn parse_redis_db_index_arg(raw: &str) -> AppResult<u32> {
    let trimmed = raw.trim().trim_start_matches("db").trim_start_matches("DB");
    trimmed.parse::<u32>().map_err(|_| {
        McpAppError::invalid_argument(format!("invalid Redis database index: '{raw}'"))
    })
}

const MCP_REDIS_PREVIEW_MAX_BYTES: usize = 64 * 1024;
const MCP_REDIS_ITEM_MAX_BYTES: usize = 8 * 1024;

fn truncate_utf8_in_place(s: &mut String, max_bytes: usize) -> bool {
    if s.len() <= max_bytes {
        return false;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    s.truncate(end);
    s.push('…');
    true
}

fn take_bounded_str(s: &mut String, remaining: &mut usize, truncated: &mut bool) {
    let cap = (*remaining).min(MCP_REDIS_ITEM_MAX_BYTES);
    if cap == 0 {
        if !s.is_empty() {
            s.clear();
            *truncated = true;
        }
        return;
    }
    if truncate_utf8_in_place(s, cap) {
        *truncated = true;
    }
    *remaining = remaining.saturating_sub(s.len());
}

/// Bounds Redis key detail preview payloads to a fixed byte budget for MCP responses.
fn bound_redis_key_detail_for_mcp(detail: &mut navidog_redis::RedisKeyDetail) -> bool {
    let mut truncated = false;
    let mut remaining = MCP_REDIS_PREVIEW_MAX_BYTES;

    if let Some(ref mut sv) = detail.string_value {
        if truncate_utf8_in_place(&mut sv.text, MCP_REDIS_PREVIEW_MAX_BYTES) {
            sv.truncated = true;
            truncated = true;
        }
        if truncate_utf8_in_place(&mut sv.hex, MCP_REDIS_PREVIEW_MAX_BYTES) {
            sv.truncated = true;
            truncated = true;
        }
        if let Some(ref mut preview) = sv.decoded_preview
            && truncate_utf8_in_place(preview, MCP_REDIS_PREVIEW_MAX_BYTES)
        {
            sv.truncated = true;
            truncated = true;
        }
        // Omit oversized raw_base64 so MCP responses strictly stay within the 64 KiB budget.
        if sv.raw_base64.len() > MCP_REDIS_PREVIEW_MAX_BYTES {
            sv.raw_base64.clear();
            sv.truncated = true;
            truncated = true;
        }
        return truncated;
    }

    if let Some(ref mut hp) = detail.hash_page {
        let mut kept = Vec::with_capacity(hp.entries.len());
        for mut entry in std::mem::take(&mut hp.entries) {
            if remaining == 0 {
                truncated = true;
                hp.finished = false;
                break;
            }
            take_bounded_str(&mut entry.field, &mut remaining, &mut truncated);
            take_bounded_str(&mut entry.value, &mut remaining, &mut truncated);
            kept.push(entry);
        }
        hp.entries = kept;
    }
    if let Some(ref mut lp) = detail.list_page {
        let mut kept = Vec::with_capacity(lp.items.len());
        for mut item in std::mem::take(&mut lp.items) {
            if remaining == 0 {
                truncated = true;
                lp.has_more = true;
                break;
            }
            take_bounded_str(&mut item.value, &mut remaining, &mut truncated);
            kept.push(item);
        }
        lp.items = kept;
    }
    if let Some(ref mut sp) = detail.set_page {
        let mut kept = Vec::with_capacity(sp.members.len());
        for mut member in std::mem::take(&mut sp.members) {
            if remaining == 0 {
                truncated = true;
                sp.finished = false;
                break;
            }
            take_bounded_str(&mut member, &mut remaining, &mut truncated);
            kept.push(member);
        }
        sp.members = kept;
    }
    if let Some(ref mut zp) = detail.zset_page {
        let mut kept = Vec::with_capacity(zp.entries.len());
        for mut entry in std::mem::take(&mut zp.entries) {
            if remaining == 0 {
                truncated = true;
                zp.has_more = true;
                break;
            }
            take_bounded_str(&mut entry.member, &mut remaining, &mut truncated);
            kept.push(entry);
        }
        zp.entries = kept;
    }
    if let Some(ref mut stp) = detail.stream_page {
        let mut kept = Vec::with_capacity(stp.entries.len());
        for mut entry in std::mem::take(&mut stp.entries) {
            if remaining == 0 {
                truncated = true;
                stp.has_more = true;
                break;
            }
            for f in &mut entry.fields {
                take_bounded_str(&mut f.field, &mut remaining, &mut truncated);
                take_bounded_str(&mut f.value, &mut remaining, &mut truncated);
            }
            kept.push(entry);
        }
        stp.entries = kept;
    }

    truncated
}
