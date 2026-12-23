use std::collections::HashSet;

use navidog_core::{
    ConfigStore, ConnectionConfig, Dialect, McpConnectionAccess, McpDatabaseAccess,
    McpPermissionLevel, McpPolicy,
};
use navidog_sql::{SqlRiskLevel, TokenKind, classify_sql_risk, split_statements, tokenize};
use serde::{Deserialize, Serialize};

use crate::error::{AppResult, McpAppError};

/// Default stateful session idle TTL (30 minutes).
pub const DEFAULT_SESSION_IDLE_TTL_SECS: u64 = 1800;

/// Narrowing runtime overrides read from process environment variables.
///
/// These overrides can ONLY narrow central policy (`mcp.json`); they never expand it.
#[derive(Debug, Clone, Default)]
pub struct RuntimeEnvOverrides {
    /// When true (`NAVIDOG_MCP_ALLOW_WRITES=0|false`), forces read-only for all connections.
    pub force_read_only: bool,
    /// Optional explicit set of allowed connection IDs.
    pub scope_connection_ids: Option<HashSet<String>>,
    /// Optional single connection name scope.
    pub scope_connection_name: Option<String>,
    /// Optional single database name scope.
    pub scope_database: Option<String>,
    /// Stateful session idle TTL in seconds.
    pub session_idle_ttl_secs: u64,
    /// Debug flag to log executed SQL to stderr.
    pub debug_sql: bool,
}

impl RuntimeEnvOverrides {
    pub fn from_env() -> Self {
        let force_read_only = std::env::var("NAVIDOG_MCP_ALLOW_WRITES")
            .ok()
            .map(|v| {
                let lower = v.trim().to_ascii_lowercase();
                lower == "0" || lower == "false"
            })
            .unwrap_or(false);

        let mut scope_ids = HashSet::new();
        if let Ok(single) = std::env::var("NAVIDOG_MCP_SCOPE_CONNECTION_ID") {
            let trimmed = single.trim();
            if !trimmed.is_empty() {
                scope_ids.insert(trimmed.to_owned());
            }
        }
        if let Ok(multi) = std::env::var("NAVIDOG_MCP_SCOPE_CONNECTION_IDS") {
            for part in multi.split(',') {
                let trimmed = part.trim();
                if !trimmed.is_empty() {
                    scope_ids.insert(trimmed.to_owned());
                }
            }
        }
        let scope_connection_ids = if scope_ids.is_empty() {
            None
        } else {
            Some(scope_ids)
        };

        let scope_connection_name = std::env::var("NAVIDOG_MCP_SCOPE_CONNECTION_NAME")
            .ok()
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty());

        let scope_database = std::env::var("NAVIDOG_MCP_SCOPE_DATABASE")
            .ok()
            .map(|v| v.trim().to_owned())
            .filter(|v| !v.is_empty());

        let session_idle_ttl_secs = std::env::var("NAVIDOG_SESSION_IDLE_TTL_SECS")
            .ok()
            .and_then(|v| v.trim().parse::<u64>().ok())
            .filter(|&secs| secs > 0)
            .unwrap_or(DEFAULT_SESSION_IDLE_TTL_SECS);

        let debug_sql = std::env::var("NAVIDOG_MCP_DEBUG_SQL")
            .ok()
            .map(|v| {
                let lower = v.trim().to_ascii_lowercase();
                lower == "1" || lower == "true"
            })
            .unwrap_or(false);

        Self {
            force_read_only,
            scope_connection_ids,
            scope_connection_name,
            scope_database,
            session_idle_ttl_secs,
            debug_sql,
        }
    }

    pub fn has_connection_scope(&self) -> bool {
        self.scope_connection_ids.is_some() || self.scope_connection_name.is_some()
    }
}

/// Risk level annotation for catalog display in Desktop Settings -> MCP.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::PropEnum))]
#[serde(rename_all = "kebab-case")]
pub enum McpToolRisk {
    #[cfg_attr(feature = "nsh", prop(rename = "read-only"))]
    ReadOnly,
    Write,
    Full,
    Dynamic,
}

/// Authoritative descriptor of a built-in MCP tool exposed to Settings UI and documentation.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct McpToolDescriptor {
    pub name: String,
    pub group: String,
    pub title: String,
    pub description: String,
    pub risk: McpToolRisk,
}

/// Returns the complete catalog of built-in `navidog_*` MCP tools.
pub fn builtin_tool_catalog() -> Vec<McpToolDescriptor> {
    vec![
        // Connections group
        tool_desc(
            "navidog_list_connections",
            "connections",
            "List Connections",
            "List saved database connections visible under current MCP policy (including notes, never passwords).",
            McpToolRisk::ReadOnly,
        ),
        tool_desc(
            "navidog_add_connection",
            "connections",
            "Add Connection",
            "Create and persist a new database connection (requires Write permission).",
            McpToolRisk::Write,
        ),
        tool_desc(
            "navidog_update_connection",
            "connections",
            "Update Connection",
            "Update credentials or metadata of an existing connection (requires Write permission).",
            McpToolRisk::Write,
        ),
        tool_desc(
            "navidog_duplicate_connection",
            "connections",
            "Duplicate Connection",
            "Duplicate an existing connection and its saved credentials (requires Write permission).",
            McpToolRisk::Write,
        ),
        tool_desc(
            "navidog_remove_connection",
            "connections",
            "Remove Connection",
            "Delete a saved connection and its stored credentials (requires Full permission).",
            McpToolRisk::Full,
        ),
        // Schema & metadata group
        tool_desc(
            "navidog_list_databases",
            "schema",
            "List Databases",
            "List databases accessible on a connection within its database scope.",
            McpToolRisk::ReadOnly,
        ),
        tool_desc(
            "navidog_list_schemas",
            "schema",
            "List Schemas",
            "List schemas in a database (PostgreSQL and dialect equivalents).",
            McpToolRisk::ReadOnly,
        ),
        tool_desc(
            "navidog_list_tables",
            "schema",
            "List Tables",
            "List tables and views in a database or schema.",
            McpToolRisk::ReadOnly,
        ),
        tool_desc(
            "navidog_describe_table",
            "schema",
            "Describe Table",
            "Return column definitions, primary keys, indexes, foreign keys, and constraints.",
            McpToolRisk::ReadOnly,
        ),
        tool_desc(
            "navidog_get_table_ddl",
            "schema",
            "Get Table DDL",
            "Return the CREATE TABLE or CREATE VIEW DDL statement.",
            McpToolRisk::ReadOnly,
        ),
        tool_desc(
            "navidog_list_routines",
            "schema",
            "List Routines",
            "List stored procedures and functions, optionally filtered by type.",
            McpToolRisk::ReadOnly,
        ),
        tool_desc(
            "navidog_get_routine_source",
            "schema",
            "Get Routine Source",
            "Return the DDL/source code of a stored procedure or function.",
            McpToolRisk::ReadOnly,
        ),
        tool_desc(
            "navidog_redis_scan_keys",
            "schema",
            "Redis Scan Keys",
            "Scan Redis keys non-blockingly using SCAN with optional pattern and type filter.",
            McpToolRisk::ReadOnly,
        ),
        tool_desc(
            "navidog_redis_get_key",
            "query",
            "Redis Get Key",
            "Inspect a Redis key's type, TTL, metadata, and bounded value/collection preview.",
            McpToolRisk::ReadOnly,
        ),
        tool_desc(
            "navidog_get_schema_context",
            "schema",
            "Get Schema Context",
            "Build a compact AI-friendly schema summary for selected or all tables.",
            McpToolRisk::ReadOnly,
        ),
        // Query execution group
        tool_desc(
            "navidog_query",
            "query",
            "Read-Only Query",
            "Execute a single strict read-only SQL statement (SELECT/SHOW/DESC/EXPLAIN/WITH; blocks writes, DDL, locking reads, and EXPLAIN ANALYZE).",
            McpToolRisk::ReadOnly,
        ),
        tool_desc(
            "navidog_execute_query",
            "query",
            "Execute Query",
            "Execute SQL within connection/database permissions (supports max_rows 1..=1000, timeout_secs 1..=3600, and optional session_id).",
            McpToolRisk::Dynamic,
        ),
        tool_desc(
            "navidog_explain_query",
            "query",
            "Explain Query",
            "Return the estimated query execution plan without executing the statement (blocks EXPLAIN ANALYZE).",
            McpToolRisk::ReadOnly,
        ),
        tool_desc(
            "navidog_execute_batch",
            "query",
            "Execute Batch",
            "Execute a multi-statement SQL script with optional continue_on_error or atomic use_transaction.",
            McpToolRisk::Dynamic,
        ),
        // Stateful sessions group
        tool_desc(
            "navidog_open_session",
            "sessions",
            "Open Stateful Session",
            "Open a pinned stateful SQL session (preserves USE, temporary tables, session variables, and explicit transactions).",
            McpToolRisk::ReadOnly,
        ),
        tool_desc(
            "navidog_begin_transaction",
            "sessions",
            "Begin Transaction",
            "Start an explicit transaction on an open stateful session (requires Write permission).",
            McpToolRisk::Write,
        ),
        tool_desc(
            "navidog_commit_transaction",
            "sessions",
            "Commit Transaction",
            "Commit the active transaction on a stateful session (requires Write permission).",
            McpToolRisk::Write,
        ),
        tool_desc(
            "navidog_rollback_transaction",
            "sessions",
            "Rollback Transaction",
            "Roll back the active transaction on a stateful session.",
            McpToolRisk::ReadOnly,
        ),
        tool_desc(
            "navidog_close_session",
            "sessions",
            "Close Stateful Session",
            "Close a stateful session (rolling back any active transaction) and release resources.",
            McpToolRisk::ReadOnly,
        ),
    ]
}

fn tool_desc(
    name: &str,
    group: &str,
    title: &str,
    description: &str,
    risk: McpToolRisk,
) -> McpToolDescriptor {
    McpToolDescriptor {
        name: name.to_owned(),
        group: group.to_owned(),
        title: title.to_owned(),
        description: description.to_owned(),
        risk,
    }
}

/// Optional CLI opt-in flags evaluated underneath (never above) the central policy ceiling.
#[derive(Debug, Clone, Copy, Default)]
pub struct CliWriteFlags {
    pub allow_writes: bool,
    pub allow_dangerous_sql: bool,
}

/// Resolved permission ceiling plus human-readable provenance.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectivePermission {
    pub level: McpPermissionLevel,
    pub source: String,
    pub capped_by: Vec<String>,
}

/// Snapshot of `connections.json`, `mcp.json`, and narrowing runtime env vars loaded fresh per request.
#[derive(Debug, Clone)]
pub struct PolicySnapshot {
    pub policy: McpPolicy,
    pub connections: Vec<ConnectionConfig>,
    pub env: RuntimeEnvOverrides,
}

impl PolicySnapshot {
    pub fn load(store: &ConfigStore, env: RuntimeEnvOverrides) -> AppResult<Self> {
        let policy = store
            .load_mcp_policy()
            .map_err(|e| McpAppError::connection_store(format!("failed to load mcp.json: {e}")))?;
        let connections = store.load_connections().map_err(|e| {
            McpAppError::connection_store(format!("failed to load connections.json: {e}"))
        })?;
        Ok(Self {
            policy,
            connections,
            env,
        })
    }

    pub fn is_tool_enabled(&self, tool_name: &str) -> bool {
        if self.env.has_connection_scope() && is_connection_mutation_tool(tool_name) {
            return false;
        }
        if self.policy.disabled_tools.iter().any(|t| t == tool_name) {
            return false;
        }
        if let Some(ref allowlist) = self.policy.tool_allowlist {
            return allowlist.iter().any(|t| t == tool_name);
        }
        true
    }

    pub fn ensure_tool_enabled(&self, tool_name: &str) -> AppResult<()> {
        if self.is_tool_enabled(tool_name) {
            Ok(())
        } else {
            Err(McpAppError::tool_disabled(tool_name))
        }
    }

    pub fn is_connection_visible(&self, conn: &ConnectionConfig) -> bool {
        let allowed_by_policy = match self.policy.connection_access {
            McpConnectionAccess::All => true,
            McpConnectionAccess::Selected => self
                .policy
                .selected_connection_ids
                .iter()
                .any(|id| id == &conn.id),
        };
        if !allowed_by_policy {
            return false;
        }
        if let Some(ref ids) = self.env.scope_connection_ids {
            if !ids.contains(&conn.id) {
                return false;
            }
        }
        if let Some(ref name) = self.env.scope_connection_name {
            if !conn.name.eq_ignore_ascii_case(name) {
                return false;
            }
        }
        true
    }

    pub fn visible_connections(&self) -> Vec<&ConnectionConfig> {
        self.connections
            .iter()
            .filter(|c| self.is_connection_visible(c))
            .collect()
    }

    /// Resolves a connection by exact ID or case-insensitive name within the visible scope.
    pub fn resolve_connection(
        &self,
        connection_id: Option<&str>,
        connection_name: Option<&str>,
    ) -> AppResult<&ConnectionConfig> {
        let id = connection_id.map(str::trim).filter(|s| !s.is_empty());
        let name = connection_name.map(str::trim).filter(|s| !s.is_empty());
        match (id, name) {
            (Some(cid), _) => self
                .connections
                .iter()
                .find(|c| c.id == cid && self.is_connection_visible(c))
                .ok_or_else(|| McpAppError::connection_not_found(cid)),
            (None, Some(cname)) => {
                // Match exact name first, then case-insensitive name, then ID fallback for CLI ergonomics.
                self.connections
                    .iter()
                    .find(|c| c.name == cname && self.is_connection_visible(c))
                    .or_else(|| {
                        self.connections.iter().find(|c| {
                            c.name.eq_ignore_ascii_case(cname) && self.is_connection_visible(c)
                        })
                    })
                    .or_else(|| {
                        self.connections
                            .iter()
                            .find(|c| c.id == cname && self.is_connection_visible(c))
                    })
                    .ok_or_else(|| McpAppError::connection_not_found(cname))
            }
            (None, None) => Err(McpAppError::invalid_argument(
                "either connection_id or connection_name is required",
            )),
        }
    }

    /// Resolves the actual database a dialect driver will connect to when an explicit database
    /// Resolves the effective target database name for policy checks when an explicit `database`
    /// parameter is omitted (e.g. PostgreSQL defaults to `"postgres"`, Redis defaults to `db<N>`).
    pub fn effective_target_database_owned(
        conn: &ConnectionConfig,
        database: Option<&str>,
    ) -> Option<String> {
        let explicit = database
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .or_else(|| {
                conn.database
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
            });
        match (conn.dialect, explicit) {
            (Dialect::Redis, Some(raw)) => Some(canonical_db_key(Dialect::Redis, raw)),
            (Dialect::Redis, None) => Some(format!("db{}", conn.redis.db)),
            (_, Some(raw)) => Some(raw.to_owned()),
            (Dialect::Postgres, None) => Some("postgres".to_owned()),
            (_, None) => None,
        }
    }

    pub fn is_database_allowed(&self, conn: &ConnectionConfig, database: Option<&str>) -> bool {
        let target_db = Self::effective_target_database_owned(conn, database);

        if let Some(ref scoped_db) = self.env.scope_database {
            let scoped_canon = canonical_db_key(conn.dialect, scoped_db);
            match target_db.as_deref() {
                Some(db) if db.eq_ignore_ascii_case(&scoped_canon) => {}
                _ => return false,
            }
        }

        let Some(rule) = self.policy.connection_rules.get(&conn.id) else {
            return true;
        };
        match rule.database_access {
            McpDatabaseAccess::All => true,
            McpDatabaseAccess::None => false,
            McpDatabaseAccess::Selected => match target_db.as_deref() {
                Some(db) => rule.selected_databases.iter().any(|d| {
                    if conn.dialect == Dialect::Redis {
                        canonical_db_key(Dialect::Redis, d) == db
                    } else {
                        d == db
                    }
                }),
                None => false,
            },
        }
    }

    pub fn ensure_database_allowed(
        &self,
        conn: &ConnectionConfig,
        database: Option<&str>,
    ) -> AppResult<()> {
        if self.is_database_allowed(conn, database) {
            Ok(())
        } else {
            let label = Self::effective_target_database_owned(conn, database)
                .unwrap_or_else(|| "<default>".to_owned());
            Err(McpAppError::database_out_of_scope(&label))
        }
    }

    /// Resolves effective permission: database override -> connection override -> global default,
    /// then applies hard ceilings (`read_only`, `is_production`, `NAVIDOG_MCP_ALLOW_WRITES=0`).
    pub fn effective_permission(
        &self,
        conn: &ConnectionConfig,
        database: Option<&str>,
    ) -> EffectivePermission {
        let target_db = Self::effective_target_database_owned(conn, database);

        let mut source = "global".to_owned();
        let mut level = self.policy.global_permission;

        if let Some(rule) = self.policy.connection_rules.get(&conn.id) {
            if let Some(conn_perm) = rule.permission {
                level = conn_perm;
                source = format!("connection:{}", conn.name);
            }
            if let Some(ref db) = target_db {
                let matched_perm = if conn.dialect == Dialect::Redis {
                    // Match `"6"`, `"db6"`, `"DB6"` equivalently; pick most restrictive if duplicates exist.
                    rule.database_permissions
                        .iter()
                        .filter(|(k, _)| canonical_db_key(Dialect::Redis, k) == *db)
                        .map(|(_, &perm)| perm)
                        .min()
                } else {
                    rule.database_permissions.get(db).copied()
                };
                if let Some(db_perm) = matched_perm {
                    level = db_perm;
                    source = format!("database:{db}");
                }
            }
        }

        let mut capped_by = Vec::new();
        if conn.read_only {
            level = McpPermissionLevel::ReadOnly;
            capped_by.push("connection.readOnly".to_owned());
        }
        if conn.is_production {
            level = McpPermissionLevel::ReadOnly;
            capped_by.push("connection.isProduction".to_owned());
        }
        if self.env.force_read_only {
            level = McpPermissionLevel::ReadOnly;
            capped_by.push("env.NAVIDOG_MCP_ALLOW_WRITES=0".to_owned());
        }

        EffectivePermission {
            level,
            source,
            capped_by,
        }
    }

    /// Checks whether a required permission level is permitted on the connection/database.
    pub fn require_permission(
        &self,
        conn: &ConnectionConfig,
        database: Option<&str>,
        required: McpPermissionLevel,
        action_desc: &str,
    ) -> AppResult<EffectivePermission> {
        self.ensure_database_allowed(conn, database)?;
        let eff = self.effective_permission(conn, database);
        if eff.level < required {
            let cap_note = if eff.capped_by.is_empty() {
                format!("effective policy is '{}' (from {})", eff.level.as_str(), eff.source)
            } else {
                format!(
                    "capped to '{}' by {}",
                    eff.level.as_str(),
                    eff.capped_by.join(", ")
                )
            };
            return Err(McpAppError::sql_blocked(format!(
                "{action_desc} requires '{}' permission, but {cap_note}",
                required.as_str()
            )));
        }
        Ok(eff)
    }

    /// Checks strict read-only single-statement query rules for `navidog_query`.
    pub fn check_strict_read_only_sql(
        &self,
        conn: &ConnectionConfig,
        database: Option<&str>,
        sql: &str,
    ) -> AppResult<()> {
        self.ensure_database_allowed(conn, database)?;
        let stmts = split_statements(conn.dialect, sql);
        if stmts.len() != 1 {
            return Err(McpAppError::sql_blocked(
                "navidog_query requires exactly one SQL statement",
            ));
        }
        let stmt = &stmts[0].text;
        let risk = classify_sql_risk(conn.dialect, stmt);
        if risk.level != SqlRiskLevel::ReadOnly {
            return Err(McpAppError::sql_blocked(format!(
                "navidog_query only allows read-only statements (detected {}: {})",
                risk.level.as_str(),
                risk.reason
            )));
        }
        if contains_explain_analyze(conn.dialect, stmt) {
            return Err(McpAppError::sql_blocked(
                "EXPLAIN ANALYZE is blocked in read-only query mode because it executes the statement",
            ));
        }
        if contains_locking_read(conn.dialect, stmt) {
            return Err(McpAppError::sql_blocked(
                "locking reads (FOR UPDATE / FOR SHARE / LOCK IN SHARE MODE) are blocked in strict read-only mode",
            ));
        }
        Ok(())
    }

    /// Checks SQL execution against central policy, connection guards, and optional CLI flags.
    pub fn check_sql_execution(
        &self,
        conn: &ConnectionConfig,
        database: Option<&str>,
        sql: &str,
        cli_flags: Option<CliWriteFlags>,
    ) -> AppResult<SqlRiskLevel> {
        self.ensure_database_allowed(conn, database)?;
        let stmts = split_statements(conn.dialect, sql);
        if stmts.is_empty() {
            return Err(McpAppError::invalid_argument("SQL statement cannot be empty"));
        }

        // CLI refuses explicit transaction control statements (use MCP stateful sessions instead).
        if cli_flags.is_some()
            && conn.dialect != Dialect::Redis
            && contains_explicit_tx_control(conn.dialect, sql)
        {
            return Err(McpAppError::sql_blocked(
                "explicit transaction statements (BEGIN/COMMIT/ROLLBACK/SAVEPOINT) are blocked in CLI; use MCP stateful sessions or Navidog Desktop instead",
            ));
        }

        let risk = classify_sql_risk(conn.dialect, sql);
        let required = risk_to_permission(risk.level);

        // Enforce central policy ceiling + connection hard guards first.
        let eff = self.effective_permission(conn, database);
        if eff.level < required {
            let cap_note = if eff.capped_by.is_empty() {
                format!("central policy is '{}' (from {})", eff.level.as_str(), eff.source)
            } else {
                format!(
                    "protected as '{}' by {}",
                    eff.level.as_str(),
                    eff.capped_by.join(", ")
                )
            };
            return Err(McpAppError::sql_blocked(format!(
                "SQL classified as '{}' ({}) requires '{}' permission, but {cap_note}",
                risk.level.as_str(),
                risk.reason,
                required.as_str()
            )));
        }

        // Additionally require explicit CLI opt-in flags when invoked from CLI.
        if let Some(flags) = cli_flags {
            match risk.level {
                SqlRiskLevel::ReadOnly => {}
                SqlRiskLevel::DmlWrite => {
                    if !flags.allow_writes {
                        return Err(McpAppError::sql_blocked(format!(
                            "write SQL ({}) requires --allow-writes",
                            risk.reason
                        )));
                    }
                }
                SqlRiskLevel::Ddl | SqlRiskLevel::Destructive => {
                    if !(flags.allow_writes && flags.allow_dangerous_sql) {
                        return Err(McpAppError::sql_blocked(format!(
                            "dangerous/DDL SQL ({}) requires both --allow-writes and --allow-dangerous-sql",
                            risk.reason
                        )));
                    }
                }
            }
        }

        Ok(risk.level)
    }

    /// Checks whether global permission allows creating a brand new connection (no existing connection yet).
    pub fn check_global_connection_mutation(&self, required: McpPermissionLevel) -> AppResult<()> {
        if self.env.has_connection_scope() {
            return Err(McpAppError::tool_disabled("connection mutation"));
        }
        let level = if self.env.force_read_only {
            McpPermissionLevel::ReadOnly
        } else {
            self.policy.global_permission
        };
        if level < required {
            return Err(McpAppError::sql_blocked(format!(
                "connection mutation requires global '{}' permission, but effective global policy is '{}'",
                required.as_str(),
                level.as_str()
            )));
        }
        Ok(())
    }
}

pub fn risk_to_permission(level: SqlRiskLevel) -> McpPermissionLevel {
    match level {
        SqlRiskLevel::ReadOnly => McpPermissionLevel::ReadOnly,
        SqlRiskLevel::DmlWrite => McpPermissionLevel::Write,
        SqlRiskLevel::Ddl | SqlRiskLevel::Destructive => McpPermissionLevel::Full,
    }
}

pub fn is_connection_mutation_tool(name: &str) -> bool {
    matches!(
        name,
        "navidog_add_connection"
            | "navidog_update_connection"
            | "navidog_duplicate_connection"
            | "navidog_remove_connection"
    )
}

fn significant_words(dialect: Dialect, sql: &str) -> Vec<String> {
    tokenize(dialect, sql)
        .into_iter()
        .filter(|t| {
            !matches!(
                t.kind,
                TokenKind::Whitespace | TokenKind::Comment | TokenKind::String | TokenKind::Number
            )
        })
        .map(|t| t.text.to_ascii_uppercase())
        .collect()
}

pub fn contains_explain_analyze(dialect: Dialect, sql: &str) -> bool {
    let words = significant_words(dialect, sql);
    if words.first().map(String::as_str) != Some("EXPLAIN") {
        return false;
    }
    words.iter().skip(1).take(6).any(|w| w == "ANALYZE")
}

pub fn contains_locking_read(dialect: Dialect, sql: &str) -> bool {
    let words = significant_words(dialect, sql);
    for pair in words.windows(2) {
        if pair[0] == "FOR" && matches!(pair[1].as_str(), "UPDATE" | "SHARE" | "NO" | "KEY") {
            return true;
        }
    }
    for quad in words.windows(4) {
        if quad[0] == "LOCK" && quad[1] == "IN" && quad[2] == "SHARE" && quad[3] == "MODE" {
            return true;
        }
    }
    false
}

pub fn contains_explicit_tx_control(dialect: Dialect, sql: &str) -> bool {
    for stmt in split_statements(dialect, sql) {
        let words = significant_words(dialect, &stmt.text);
        let first = words.first().map(String::as_str);
        let second = words.get(1).map(String::as_str);
        match (first, second) {
            (Some("BEGIN"), _)
            | (Some("COMMIT"), _)
            | (Some("ROLLBACK"), _)
            | (Some("SAVEPOINT"), _)
            | (Some("END"), Some("TRANSACTION"))
            | (Some("START"), Some("TRANSACTION"))
            | (Some("RELEASE"), Some("SAVEPOINT")) => return true,
            _ => {}
        }
    }
    false
}

/// Canonicalizes Redis logical DB identifiers (`"6"`, `"db6"`, `"DB6"` -> `"db6"`).
/// Non-Redis dialects keep their trimmed database names verbatim.
fn canonical_db_key(dialect: Dialect, name: &str) -> String {
    let trimmed = name.trim();
    if dialect == Dialect::Redis {
        let stripped = trimmed
            .strip_prefix("db")
            .or_else(|| trimmed.strip_prefix("DB"))
            .or_else(|| trimmed.strip_prefix("Db"))
            .or_else(|| trimmed.strip_prefix("dB"))
            .unwrap_or(trimmed);
        if let Ok(idx) = stripped.parse::<u32>() {
            return format!("db{idx}");
        }
    }
    trimmed.to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;
    use navidog_core::McpConnectionRule;
    use std::collections::BTreeMap;

    fn sample_conn(id: &str, name: &str, dialect: Dialect) -> ConnectionConfig {
        let mut c = ConnectionConfig::new(name, dialect);
        c.id = id.to_owned();
        c.database = Some("app".to_owned());
        c
    }

    #[test]
    fn permission_precedence_and_hard_ceilings() {
        let mut prod = sample_conn("c-prod", "Prod PG", Dialect::Postgres);
        prod.is_production = true;
        let mut ro = sample_conn("c-ro", "ReadOnly MySQL", Dialect::MySql);
        ro.read_only = true;
        let dev = sample_conn("c-dev", "Dev SQLite", Dialect::Sqlite);

        let mut policy = McpPolicy {
            global_permission: McpPermissionLevel::ReadOnly,
            ..McpPolicy::default()
        };
        policy.connection_rules.insert(
            "c-dev".into(),
            McpConnectionRule {
                permission: Some(McpPermissionLevel::Write),
                database_access: McpDatabaseAccess::Selected,
                selected_databases: vec!["app".into(), "scratch".into()],
                database_permissions: BTreeMap::from([
                    ("scratch".into(), McpPermissionLevel::Full),
                ]),
            },
        );
        policy.connection_rules.insert(
            "c-prod".into(),
            McpConnectionRule {
                permission: Some(McpPermissionLevel::Full),
                ..McpConnectionRule::default()
            },
        );

        let snap = PolicySnapshot {
            policy,
            connections: vec![prod.clone(), ro.clone(), dev.clone()],
            env: RuntimeEnvOverrides::default(),
        };

        // Dev connection inherits connection Write on 'app' and database Full on 'scratch'.
        assert_eq!(
            snap.effective_permission(&dev, Some("app")).level,
            McpPermissionLevel::Write
        );
        assert_eq!(
            snap.effective_permission(&dev, Some("scratch")).level,
            McpPermissionLevel::Full
        );
        assert!(!snap.is_database_allowed(&dev, Some("forbidden")));

        // Production and readOnly connections remain capped at ReadOnly even when rule says Full.
        assert_eq!(
            snap.effective_permission(&prod, Some("app")).level,
            McpPermissionLevel::ReadOnly
        );
        assert_eq!(
            snap.effective_permission(&ro, Some("app")).level,
            McpPermissionLevel::ReadOnly
        );

        // CLI --allow-writes + --allow-dangerous-sql cannot bypass production or central ceiling.
        let cli_all = Some(CliWriteFlags {
            allow_writes: true,
            allow_dangerous_sql: true,
        });
        assert!(
            snap.check_sql_execution(&prod, Some("app"), "DELETE FROM users WHERE id = 1", cli_all)
                .is_err()
        );
        assert!(
            snap.check_sql_execution(&dev, Some("app"), "DROP TABLE users", cli_all)
                .is_err()
        );
        assert!(
            snap.check_sql_execution(&dev, Some("scratch"), "DROP TABLE users", cli_all)
                .is_ok()
        );
        // Without --allow-writes, CLI blocks DML even when policy allows Write.
        assert!(
            snap.check_sql_execution(
                &dev,
                Some("app"),
                "INSERT INTO users(name) VALUES ('a')",
                Some(CliWriteFlags::default()),
            )
            .is_err()
        );
        // Explicit transaction control is blocked in CLI.
        assert!(
            snap.check_sql_execution(&dev, Some("scratch"), "BEGIN", cli_all)
                .is_err()
        );
    }

    #[test]
    fn strict_read_only_blocks_explain_analyze_and_locking_reads() {
        let dev = sample_conn("c-dev", "Dev PG", Dialect::Postgres);
        let snap = PolicySnapshot {
            policy: McpPolicy::default(),
            connections: vec![dev.clone()],
            env: RuntimeEnvOverrides::default(),
        };
        assert!(
            snap.check_strict_read_only_sql(&dev, Some("app"), "SELECT 1")
                .is_ok()
        );
        assert!(
            snap.check_strict_read_only_sql(&dev, Some("app"), "EXPLAIN ANALYZE SELECT 1")
                .is_err()
        );
        assert!(
            snap.check_strict_read_only_sql(&dev, Some("app"), "SELECT * FROM users FOR UPDATE")
                .is_err()
        );
        assert!(
            snap.check_strict_read_only_sql(&dev, Some("app"), "SELECT 1; SELECT 2")
                .is_err()
        );
    }

    #[test]
    fn redis_commands_follow_policy_risk_gates() {
        let mut policy = McpPolicy::default();
        policy.global_permission = McpPermissionLevel::ReadOnly;
        let redis_conn = sample_conn("c-redis", "Local Redis", Dialect::Redis);
        let snap = PolicySnapshot {
            policy,
            connections: vec![redis_conn.clone()],
            env: RuntimeEnvOverrides::default(),
        };
        assert_eq!(
            snap.check_sql_execution(&redis_conn, Some("db0"), "GET user:1", None)
                .unwrap(),
            SqlRiskLevel::ReadOnly
        );
        assert!(
            snap.check_sql_execution(&redis_conn, Some("db0"), "SET user:1 alice", None)
                .is_err()
        );
        assert!(
            snap.check_sql_execution(&redis_conn, Some("db0"), "FLUSHDB", None)
                .is_err()
        );

        // Canonical Redis DB matching: rule written for "db6" matches default "6" and vice versa.
        let mut canon_policy = McpPolicy::default();
        canon_policy.global_permission = McpPermissionLevel::Full;
        canon_policy.connection_rules.insert(
            "c-redis".into(),
            McpConnectionRule {
                permission: None,
                database_access: McpDatabaseAccess::Selected,
                selected_databases: vec!["db6".into()],
                database_permissions: BTreeMap::from([("db6".into(), McpPermissionLevel::ReadOnly)]),
            },
        );
        let mut redis6 = sample_conn("c-redis", "Local Redis", Dialect::Redis);
        redis6.database = Some("6".into());
        redis6.redis.db = 6;
        let canon_snap = PolicySnapshot {
            policy: canon_policy,
            connections: vec![redis6.clone()],
            env: RuntimeEnvOverrides::default(),
        };
        assert!(canon_snap.is_database_allowed(&redis6, None));
        assert!(canon_snap.is_database_allowed(&redis6, Some("6")));
        assert!(canon_snap.is_database_allowed(&redis6, Some("DB6")));
        assert!(!canon_snap.is_database_allowed(&redis6, Some("0")));
        assert_eq!(
            canon_snap.effective_permission(&redis6, None).level,
            McpPermissionLevel::ReadOnly
        );
        assert_eq!(
            canon_snap.effective_permission(&redis6, Some("6")).level,
            McpPermissionLevel::ReadOnly
        );
    }
}
