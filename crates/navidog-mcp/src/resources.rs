use std::collections::HashMap;

use rmcp::model::{Resource, ResourceContents, ResourceTemplate};
use serde_json::{Value, json};
use url::Url;

use crate::error::{AppResult, McpAppError};
use crate::policy::PolicySnapshot;
use crate::tools::McpRuntime;

pub const URI_CONNECTIONS: &str = "navidog://connections";
pub const TEMPLATE_DATABASES: &str = "navidog://connections/{connection_id}/databases";
pub const TEMPLATE_TABLES: &str = "navidog://connections/{connection_id}/tables{?database,schema}";
pub const TEMPLATE_TABLE_SCHEMA: &str =
    "navidog://connections/{connection_id}/table-schema{?database,schema,table}";

/// Lists static MCP resources visible under the current policy snapshot.
pub fn list_resources(snap: &PolicySnapshot) -> Vec<Resource> {
    if !snap.is_tool_enabled("navidog_list_connections") {
        return Vec::new();
    }
    vec![
        Resource::new(URI_CONNECTIONS, "connections")
            .with_title("Navidog Connections")
            .with_description("Database connections visible under current MCP policy")
            .with_mime_type("application/json"),
    ]
}

/// Lists MCP resource templates visible under the current policy snapshot.
pub fn list_resource_templates(snap: &PolicySnapshot) -> Vec<ResourceTemplate> {
    let mut out = Vec::new();
    if snap.is_tool_enabled("navidog_list_databases") {
        out.push(
            ResourceTemplate::new(TEMPLATE_DATABASES, "connection-databases")
                .with_title("Connection Databases")
                .with_description("Databases accessible on a saved connection")
                .with_mime_type("application/json"),
        );
    }
    if snap.is_tool_enabled("navidog_list_tables") {
        out.push(
            ResourceTemplate::new(TEMPLATE_TABLES, "connection-tables")
                .with_title("Database Tables and Views")
                .with_description("Tables and views in a database or schema")
                .with_mime_type("application/json"),
        );
    }
    if snap.is_tool_enabled("navidog_describe_table") {
        out.push(
            ResourceTemplate::new(TEMPLATE_TABLE_SCHEMA, "table-schema")
                .with_title("Table Schema")
                .with_description("Column definitions, keys, and indexes for a table (`table` required)")
                .with_mime_type("application/json"),
        );
    }
    out
}

/// Resolves and reads a `navidog://` resource URI by delegating through policy-checked tools.
pub async fn read_resource(runtime: &McpRuntime, uri: &str) -> AppResult<ResourceContents> {
    let parsed = Url::parse(uri)
        .map_err(|e| McpAppError::invalid_argument(format!("invalid resource URI '{uri}': {e}")))?;
    if parsed.scheme() != "navidog" || parsed.host_str() != Some("connections") {
        return Err(McpAppError::invalid_argument(format!(
            "unsupported resource URI '{uri}'"
        )));
    }

    let segments: Vec<String> = parsed
        .path_segments()
        .map(|it| it.filter(|s| !s.is_empty()).map(str::to_owned).collect())
        .unwrap_or_default();
    let query: HashMap<String, String> = parsed
        .query_pairs()
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();

    let payload: Value = match segments.as_slice() {
        [] => runtime.call_tool("navidog_list_connections", json!({})).await?,
        [conn_id, kind] if kind == "databases" => {
            runtime
                .call_tool("navidog_list_databases", json!({ "connection_id": conn_id }))
                .await?
        }
        [conn_id, kind] if kind == "tables" => {
            runtime
                .call_tool(
                    "navidog_list_tables",
                    json!({
                        "connection_id": conn_id,
                        "database": query.get("database"),
                        "schema": query.get("schema"),
                    }),
                )
                .await?
        }
        [conn_id, kind] if kind == "table-schema" => {
            let table = query
                .get("table")
                .map(String::as_str)
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| {
                    McpAppError::invalid_argument(
                        "resource URI navidog://connections/{id}/table-schema requires ?table=<name>",
                    )
                })?;
            runtime
                .call_tool(
                    "navidog_describe_table",
                    json!({
                        "connection_id": conn_id,
                        "database": query.get("database"),
                        "schema": query.get("schema"),
                        "table": table,
                    }),
                )
                .await?
        }
        _ => {
            return Err(McpAppError::invalid_argument(format!(
                "unknown resource URI '{uri}'"
            )));
        }
    };

    let json_text = serde_json::to_string_pretty(&payload)
        .map_err(|e| McpAppError::runtime(format!("failed to serialize resource payload: {e}")))?;

    Ok(ResourceContents::text(json_text, uri).with_mime_type("application/json"))
}
