use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use navidog_core::{ConnectionConfig, Dialect};
use navidog_db::{CellValue, QueryResultSet};
use rmcp::schemars::{self, JsonSchema};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{DEFAULT_MAX_ROWS, MAX_ALLOWED_ROWS};
use crate::error::{AppResult, McpAppError};
use crate::policy::{EffectivePermission, PolicySnapshot};

pub(crate) fn resolve_database(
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
pub(crate) fn resolve_target_scope(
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

pub(crate) fn resolve_timeout(snap: &PolicySnapshot, override_secs: Option<u64>) -> Duration {
    let secs = override_secs
        .unwrap_or_else(|| snap.policy.effective_timeout_secs())
        .clamp(1, 3600);
    Duration::from_secs(secs)
}

pub(crate) fn clamp_max_rows(requested: Option<usize>) -> usize {
    requested
        .unwrap_or(DEFAULT_MAX_ROWS)
        .clamp(1, MAX_ALLOWED_ROWS)
}

pub(crate) fn parse_args<T: for<'de> Deserialize<'de>>(value: Value) -> AppResult<T> {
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
                let val = row.get(idx).map(cell_value_to_json).unwrap_or(Value::Null);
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

pub(crate) fn parse_redis_db_index_arg(raw: &str) -> AppResult<u32> {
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
pub(crate) fn bound_redis_key_detail_for_mcp(detail: &mut navidog_redis::RedisKeyDetail) -> bool {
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
