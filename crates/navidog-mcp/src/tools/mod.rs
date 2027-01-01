mod args;
mod connections;
mod query;
mod schema;

pub use args::{
    AddConnectionArgs, ConnectionRefArgs, ConnectionSummary, DatabaseScopeArgs,
    DuplicateConnectionArgs, EmptyArgs, ExecuteBatchArgs, ExecuteQueryArgs, ExplainQueryArgs,
    GetRoutineSourceArgs, GetSchemaContextArgs, ListRoutinesArgs, ListTablesArgs, OpenSessionArgs,
    ReadOnlyQueryArgs, RedisGetKeyArgs, RedisScanKeysArgs, SessionIdArgs, TableTargetArgs,
    UpdateConnectionArgs, cell_value_to_json, result_set_to_json, summarize_connection,
    tool_catalog_map, tool_input_schema,
};
pub(crate) use args::{
    bound_redis_key_detail_for_mcp, clamp_max_rows, parse_args, parse_redis_db_index_arg,
    resolve_database, resolve_target_scope, resolve_timeout,
};

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use navidog_core::{ConfigStore, SecretVault};
use navidog_db::{ObjectKind, TableMetadata};
use navidog_sql::split_statements;
use serde_json::{Value, json};

use crate::error::{AppResult, McpAppError};
use crate::policy::{CliWriteFlags, PolicySnapshot, RuntimeEnvOverrides};
use crate::session::{SessionManager, open_driver_session};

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
            "navidog_update_connection" => {
                self.tool_update_connection(&snap, parse_args(raw_args)?)
            }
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
                self.tool_get_routine_source(&snap, parse_args(raw_args)?)
                    .await
            }
            "navidog_redis_scan_keys" => {
                self.tool_redis_scan_keys(&snap, parse_args(raw_args)?)
                    .await
            }
            "navidog_redis_get_key" => self.tool_redis_get_key(&snap, parse_args(raw_args)?).await,
            "navidog_get_schema_context" => {
                self.tool_get_schema_context(&snap, parse_args(raw_args)?)
                    .await
            }
            "navidog_query" => self.tool_query(&snap, parse_args(raw_args)?).await,
            "navidog_execute_query" => self.tool_execute_query(&snap, parse_args(raw_args)?).await,
            "navidog_explain_query" => self.tool_explain_query(&snap, parse_args(raw_args)?).await,
            "navidog_execute_batch" => self.tool_execute_batch(&snap, parse_args(raw_args)?).await,
            "navidog_open_session" => self.tool_open_session(&snap, parse_args(raw_args)?).await,
            "navidog_begin_transaction" => {
                self.tool_begin_transaction(&snap, parse_args(raw_args)?)
                    .await
            }
            "navidog_commit_transaction" => {
                self.tool_commit_transaction(&snap, parse_args(raw_args)?)
                    .await
            }
            "navidog_rollback_transaction" => {
                self.tool_rollback_transaction(&snap, parse_args(raw_args)?)
                    .await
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
            .object_ddl(
                db.as_deref(),
                eff_schema.as_deref(),
                ObjectKind::Table,
                table,
            )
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
                McpAppError::timeout(format!(
                    "query timed out after {}ms",
                    timeout_dur.as_millis()
                ))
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
}
