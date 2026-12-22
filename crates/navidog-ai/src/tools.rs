//! Agent database tools, 4-tier approval gate, and bounded result formatting.

use std::time::Duration;

use anyhow::{Result, anyhow};
use genai::chat::Tool;
use navidog_core::{AiApprovalMode, AiConnectionPolicy, Dialect};
use navidog_db::{ObjectKind, QueryResultSet, Session};
use navidog_sql::{SqlRiskClassification, SqlRiskLevel, classify_sql_risk};
use serde_json::{Value, json};

/// Hard caps on data returned by Agent tools to protect context windows and UI responsiveness.
pub const MAX_TOOL_ROWS: usize = 50;
pub const MAX_CELL_CHARS: usize = 200;
pub const MAX_TOOL_OUTPUT_BYTES: usize = 16 * 1024;
pub const TOOL_QUERY_TIMEOUT_SECS: u64 = 30;

/// Decision returned by the Rust safety gate before executing a tool call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GateDecision {
    AutoAllow,
    RequireApproval {
        sql: String,
        risk: SqlRiskClassification,
    },
    Block(String),
}

/// Evaluates connection privacy policy (highest ceiling) and the 4-tier `AiApprovalMode`.
pub fn evaluate_tool_gate(
    policy: AiConnectionPolicy,
    approval_mode: AiApprovalMode,
    dialect: Dialect,
    tool_name: &str,
    arguments: &Value,
) -> GateDecision {
    if policy == AiConnectionPolicy::Disabled {
        return GateDecision::Block(
            "AI assistant is disabled for this connection by its AI Access Policy.".to_owned(),
        );
    }

    match tool_name {
        "list_databases" | "list_tables" | "describe_table" | "get_table_ddl" => {
            // Pure catalog metadata tools always auto-allow when AI is not disabled.
            GateDecision::AutoAllow
        }
        "explain_query" => {
            let sql = arguments["sql"].as_str().unwrap_or("").trim();
            if sql.is_empty() {
                return GateDecision::Block("explain_query requires a non-empty `sql` string".into());
            }
            let risk = classify_sql_risk(dialect, sql);
            if risk.statement_count != 1 {
                return GateDecision::Block(
                    "explain_query only accepts a single SQL statement.".into(),
                );
            }
            if risk.level != SqlRiskLevel::ReadOnly {
                if policy == AiConnectionPolicy::MetadataOnly {
                    return GateDecision::Block(
                        "Connection is set to Metadata Only: non-read-only EXPLAIN is blocked."
                            .into(),
                    );
                }
                return gate_for_sql_risk(approval_mode, sql.to_owned(), risk);
            }
            GateDecision::AutoAllow
        }
        "execute_query" => {
            if policy == AiConnectionPolicy::MetadataOnly {
                return GateDecision::Block(
                    "Connection is set to Metadata Only: execute_query is blocked so row data is never sent to the AI."
                        .into(),
                );
            }
            let sql = arguments["sql"].as_str().unwrap_or("").trim();
            if sql.is_empty() {
                return GateDecision::Block("execute_query requires a non-empty `sql` string".into());
            }
            let risk = classify_sql_risk(dialect, sql);
            gate_for_sql_risk(approval_mode, sql.to_owned(), risk)
        }
        other => GateDecision::Block(format!("Unknown tool: {other}")),
    }
}

fn gate_for_sql_risk(
    approval_mode: AiApprovalMode,
    sql: String,
    risk: SqlRiskClassification,
) -> GateDecision {
    match approval_mode {
        AiApprovalMode::ApproveAll => GateDecision::RequireApproval { sql, risk },
        AiApprovalMode::ReadAuto => match risk.level {
            SqlRiskLevel::ReadOnly => GateDecision::AutoAllow,
            SqlRiskLevel::DmlWrite | SqlRiskLevel::Ddl | SqlRiskLevel::Destructive => {
                GateDecision::RequireApproval { sql, risk }
            }
        },
        AiApprovalMode::AutoApprove => match risk.level {
            SqlRiskLevel::ReadOnly | SqlRiskLevel::DmlWrite | SqlRiskLevel::Ddl => {
                GateDecision::AutoAllow
            }
            SqlRiskLevel::Destructive => GateDecision::RequireApproval { sql, risk },
        },
        AiApprovalMode::FullAccess => GateDecision::AutoAllow,
    }
}

/// Returns the tool definitions exposed to `genai` in Agent mode.
pub fn agent_tool_definitions(policy: AiConnectionPolicy) -> Vec<Tool> {
    agent_tool_definitions_for_dialect(policy, Dialect::Sqlite)
}

/// Returns dialect-appropriate tool definitions exposed to `genai` in Agent mode.
pub fn agent_tool_definitions_for_dialect(
    policy: AiConnectionPolicy,
    dialect: Dialect,
) -> Vec<Tool> {
    if policy == AiConnectionPolicy::Disabled {
        return Vec::new();
    }

    if dialect == Dialect::Redis {
        let mut tools = vec![
            Tool::new("list_databases")
                .with_description(
                    "List logical Redis databases (db0..dbN) and their key counts on the active connection.",
                )
                .with_schema(json!({
                    "type": "object",
                    "properties": {},
                    "required": []
                })),
        ];
        if policy == AiConnectionPolicy::Full {
            tools.push(
                Tool::new("execute_query")
                    .with_description(
                        "Execute a Redis CLI command (e.g. `SCAN 0 MATCH user:* COUNT 50`, `GET key`, `INFO memory`). Results are capped. Write/admin/destructive commands require user approval depending on approval mode.",
                    )
                    .with_schema(json!({
                        "type": "object",
                        "properties": {
                            "sql": { "type": "string", "description": "Redis CLI command to execute" },
                            "database": { "type": "string", "description": "Optional Redis DB name such as db0" }
                        },
                        "required": ["sql"]
                    })),
            );
        }
        return tools;
    }

    let mut tools = vec![
        Tool::new("list_databases")
            .with_description("List databases available on the active connection.")
            .with_schema(json!({
                "type": "object",
                "properties": {},
                "required": []
            })),
        Tool::new("list_tables")
            .with_description(
                "List tables and views in a database/schema. Omit database/schema to use the active scope.",
            )
            .with_schema(json!({
                "type": "object",
                "properties": {
                    "database": { "type": "string", "description": "Optional database name" },
                    "schema": { "type": "string", "description": "Optional schema name (PostgreSQL)" }
                },
                "required": []
            })),
        Tool::new("describe_table")
            .with_description(
                "Return columns, types, primary keys, indexes, and foreign keys for a table.",
            )
            .with_schema(json!({
                "type": "object",
                "properties": {
                    "table": { "type": "string", "description": "Table name" },
                    "database": { "type": "string", "description": "Optional database name" },
                    "schema": { "type": "string", "description": "Optional schema name" }
                },
                "required": ["table"]
            })),
        Tool::new("get_table_ddl")
            .with_description("Return the CREATE TABLE DDL statement for a table or view.")
            .with_schema(json!({
                "type": "object",
                "properties": {
                    "table": { "type": "string", "description": "Table or view name" },
                    "database": { "type": "string", "description": "Optional database name" },
                    "schema": { "type": "string", "description": "Optional schema name" }
                },
                "required": ["table"]
            })),
        Tool::new("explain_query")
            .with_description("Run EXPLAIN on a SQL query to inspect its execution plan without returning table rows.")
            .with_schema(json!({
                "type": "object",
                "properties": {
                    "sql": { "type": "string", "description": "SQL query to explain" },
                    "database": { "type": "string", "description": "Optional database name" }
                },
                "required": ["sql"]
            })),
    ];

    if policy == AiConnectionPolicy::Full {
        tools.push(
            Tool::new("execute_query")
                .with_description(
                    "Execute a SQL query against the active connection. Results are capped at 50 rows. Write/DDL/destructive statements require user approval depending on approval mode.",
                )
                .with_schema(json!({
                    "type": "object",
                    "properties": {
                        "sql": { "type": "string", "description": "SQL query to execute" },
                        "database": { "type": "string", "description": "Optional database name" }
                    },
                    "required": ["sql"]
                })),
        );
    }

    tools
}

/// Resolves the effective target database for a tool call (`arguments.database` override or conversation default).
pub fn resolve_tool_database<'a>(default_db: Option<&'a str>, arguments: &'a Value) -> Option<&'a str> {
    arguments["database"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(default_db)
}

/// Executes an already-authorized tool against the active `Session` and returns bounded text output.
pub async fn execute_tool(
    session: &dyn Session,
    dialect: Dialect,
    default_db: Option<&str>,
    default_schema: Option<&str>,
    tool_name: &str,
    arguments: &Value,
) -> Result<String> {
    let db = resolve_tool_database(default_db, arguments);
    let schema = arguments["schema"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or(default_schema);

    let raw_output = match tool_name {
        "list_databases" => {
            let dbs = session.list_databases().await?;
            let names: Vec<String> = dbs.into_iter().map(|d| d.name).collect();
            serde_json::to_string_pretty(&json!({ "databases": names }))?
        }
        "list_tables" => {
            let mut tables = session.list_objects(db, schema, ObjectKind::Table).await?;
            if let Ok(views) = session.list_objects(db, schema, ObjectKind::View).await {
                tables.extend(views);
            }
            let total = tables.len();
            let capped: Vec<Value> = tables
                .into_iter()
                .take(200)
                .map(|o| {
                    json!({
                        "name": o.name,
                        "kind": o.kind,
                        "schema": o.schema,
                        "rowCount": o.row_count,
                        "comment": o.comment
                    })
                })
                .collect();
            serde_json::to_string_pretty(&json!({
                "total": total,
                "truncated": total > 200,
                "objects": capped
            }))?
        }
        "describe_table" => {
            let table = arguments["table"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| anyhow!("missing required argument `table`"))?;
            let meta = session.describe_table(db, schema, table).await?;
            serde_json::to_string_pretty(&meta)?
        }
        "get_table_ddl" => {
            let table = arguments["table"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| anyhow!("missing required argument `table`"))?;
            match session.object_ddl(db, schema, ObjectKind::Table, table).await {
                Ok(ddl) => ddl,
                Err(_) => session.object_ddl(db, schema, ObjectKind::View, table).await?,
            }
        }
        "explain_query" => {
            let sql = arguments["sql"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| anyhow!("missing required argument `sql`"))?;
            let risk = classify_sql_risk(dialect, sql);
            if risk.statement_count != 1 {
                return Err(anyhow!("explain_query only accepts a single SQL statement"));
            }
            let rs = tokio::time::timeout(
                Duration::from_secs(TOOL_QUERY_TIMEOUT_SECS),
                session.explain_sql(db, sql),
            )
            .await
            .map_err(|_| anyhow!("EXPLAIN timed out after {TOOL_QUERY_TIMEOUT_SECS}s"))??;
            format_result_set_bounded(&rs)
        }
        "execute_query" => {
            let sql = arguments["sql"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| anyhow!("missing required argument `sql`"))?;
            let risk = classify_sql_risk(dialect, sql);
            let exec = tokio::time::timeout(
                Duration::from_secs(TOOL_QUERY_TIMEOUT_SECS),
                session.execute_sql(db, sql),
            )
            .await
            .map_err(|_| {
                if risk.level == SqlRiskLevel::ReadOnly {
                    anyhow!("Query timed out after {TOOL_QUERY_TIMEOUT_SECS}s")
                } else {
                    anyhow!(
                        "Write query timed out after {TOOL_QUERY_TIMEOUT_SECS}s with an UNKNOWN outcome: \
                         the statement may still have completed on the database server. \
                         Do NOT retry it before inspecting the current database state."
                    )
                }
            })??;
            let mut parts = Vec::new();
            for (i, rs) in exec.results.iter().enumerate() {
                if exec.results.len() > 1 {
                    parts.push(format!("--- Result Set {} ---", i + 1));
                }
                parts.push(format_result_set_bounded(rs));
            }
            if parts.is_empty() {
                format!("Query succeeded in {} ms.", exec.total_elapsed_ms)
            } else {
                parts.join("\n")
            }
        }
        other => return Err(anyhow!("Unknown tool: {other}")),
    };

    Ok(truncate_utf8_bytes(&raw_output, MAX_TOOL_OUTPUT_BYTES))
}

/// Formats a `QueryResultSet` with strict row & cell truncation limits.
pub fn format_result_set_bounded(rs: &QueryResultSet) -> String {
    if rs.columns.is_empty() {
        return format!("OK ({} rows affected, {} ms)", rs.affected_rows, rs.elapsed_ms);
    }

    let cols: Vec<&str> = rs.columns.iter().map(|c| c.name.as_str()).collect();
    let shown_rows = rs.rows.len().min(MAX_TOOL_ROWS);
    let truncated_rows = rs.rows.len().saturating_sub(shown_rows);

    let mut rows_json = Vec::with_capacity(shown_rows);
    for row in rs.rows.iter().take(shown_rows) {
        let mut obj = serde_json::Map::with_capacity(cols.len());
        for (idx, col_name) in cols.iter().enumerate() {
            let text = row
                .get(idx)
                .map(|cell| {
                    let cow = cell.display_cow();
                    truncate_cell(&cow, MAX_CELL_CHARS)
                })
                .unwrap_or_else(|| "NULL".to_owned());
            obj.insert((*col_name).to_owned(), Value::String(text));
        }
        rows_json.push(Value::Object(obj));
    }

    let payload = json!({
        "columns": cols,
        "rowCount": rs.rows.len(),
        "shownRows": shown_rows,
        "truncatedRows": truncated_rows,
        "elapsedMs": rs.elapsed_ms,
        "rows": rows_json
    });
    serde_json::to_string_pretty(&payload).unwrap_or_else(|_| "{}".into())
}

fn truncate_cell(s: &str, max_chars: usize) -> String {
    let mut chars = s.chars();
    let prefix: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{prefix}…")
    } else {
        prefix
    }
}

/// Truncates a string to at most `max_bytes` on a valid UTF-8 char boundary.
pub fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_owned();
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    format!(
        "{}\n... [output truncated at {max_bytes} bytes]",
        &s[..end]
    )
}
