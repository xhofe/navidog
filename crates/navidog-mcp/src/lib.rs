//! Shared Model Context Protocol (MCP) engine, central policy evaluator,
//! stateful SQL session manager, and stdio + Streamable HTTP transports for Navidog.

pub mod error;
pub mod http;
pub mod policy;
pub mod resources;
pub mod server;
pub mod session;
pub mod tools;

pub use error::{AppResult, McpAppError};
pub use http::{
    HttpServerManager, McpHttpStatus, ensure_http_token, generate_bearer_token, peek_http_token,
    rotate_http_token, serve_http_blocking, validate_http_config,
};
pub use policy::{
    CliWriteFlags, DEFAULT_SESSION_IDLE_TTL_SECS, EffectivePermission, McpToolDescriptor,
    McpToolRisk, PolicySnapshot, RuntimeEnvOverrides, builtin_tool_catalog,
};
pub use server::{NavidogMcpServer, serve_stdio};
pub use session::{MAX_STATEFUL_SESSIONS, SessionManager, TransactionState, open_driver_session};
pub use tools::{ConnectionSummary, McpRuntime, cell_value_to_json, result_set_to_json};

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;
    use std::sync::Arc;

    use navidog_core::{
        ConfigStore, ConnectionConfig, Dialect, McpHttpConfig, McpPermissionLevel, McpPolicy,
        SecretVault,
    };
    use serde_json::{Value, json};
    use uuid::Uuid;

    use super::*;

    fn setup_sqlite_fixture() -> (PathBuf, PathBuf, McpRuntime, ConnectionConfig) {
        let dir = std::env::temp_dir().join(format!("navidog-mcp-int-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let db_path = dir.join("test.db");

        let mut conn = ConnectionConfig::new("Local SQLite", Dialect::Sqlite);
        conn.sqlite_path = Some(db_path.to_string_lossy().into_owned());

        let store = ConfigStore::new(&dir);
        store.upsert_connection(conn.clone()).unwrap();

        let vault = Arc::new(SecretVault::new_file_backed(&dir));
        let runtime = McpRuntime::with_vault(&dir, vault, RuntimeEnvOverrides::default());
        (dir, db_path, runtime, conn)
    }

    #[tokio::test]
    async fn full_mcp_tool_lifecycle_against_sqlite() {
        let (dir, _db_path, runtime, conn) = setup_sqlite_fixture();
        let store = runtime.config_store();

        // 1. Default policy is read-only -> CREATE TABLE must be blocked.
        let blocked = runtime
            .call_tool(
                "navidog_execute_query",
                json!({
                    "connection_id": conn.id,
                    "sql": "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)"
                }),
            )
            .await
            .unwrap_err();
        assert_eq!(blocked.code, "SQL_BLOCKED");

        // 2. Raise policy to Full to create table, insert rows, and test stateful transaction.
        let mut policy = McpPolicy::default();
        policy.global_permission = McpPermissionLevel::Full;
        store.save_mcp_policy(&policy).unwrap();

        runtime
            .call_tool(
                "navidog_execute_query",
                json!({
                    "connection_id": conn.id,
                    "sql": "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)"
                }),
            )
            .await
            .unwrap();

        // Batch with atomic transaction
        let batch = runtime
            .call_tool(
                "navidog_execute_batch",
                json!({
                    "connection_name": "Local SQLite",
                    "sql": "INSERT INTO notes (id, body) VALUES (1, 'hello'); INSERT INTO notes (id, body) VALUES (2, 'world');",
                    "use_transaction": true
                }),
            )
            .await
            .unwrap();
        assert_eq!(batch["committed"], true);
        assert_eq!(batch["statementCount"], 2);

        // Raw transaction control inside use_transaction must be rejected before execution.
        let raw_tx_err = runtime
            .call_tool(
                "navidog_execute_batch",
                json!({
                    "connection_name": "Local SQLite",
                    "sql": "INSERT INTO notes (id, body) VALUES (99, 'bad'); COMMIT;",
                    "use_transaction": true
                }),
            )
            .await
            .unwrap_err();
        assert_eq!(raw_tx_err.code, "SQL_BLOCKED");

        // Interrupted non-atomic batch must report completed = false.
        let interrupted = runtime
            .call_tool(
                "navidog_execute_batch",
                json!({
                    "connection_name": "Local SQLite",
                    "sql": "SELECT 1; SELECT * FROM nonexistent_table_xyz; SELECT 2;",
                    "continue_on_error": false
                }),
            )
            .await
            .unwrap();
        assert_eq!(interrupted["completed"], false);
        assert_eq!(interrupted["timedOut"], false);
        assert_eq!(interrupted["statementResults"].as_array().unwrap().len(), 2);

        // Strict read-only query + describe + schema context + resources
        let q = runtime
            .call_tool(
                "navidog_query",
                json!({
                    "connection_name": "Local SQLite",
                    "sql": "SELECT id, body FROM notes ORDER BY id"
                }),
            )
            .await
            .unwrap();
        assert_eq!(q["result"]["rowCount"], 2);
        assert_eq!(q["result"]["rows"][0]["body"], "hello");

        let desc = runtime
            .call_tool(
                "navidog_describe_table",
                json!({ "connection_id": conn.id, "table": "notes" }),
            )
            .await
            .unwrap();
        assert_eq!(desc["metadata"]["columns"].as_array().unwrap().len(), 2);

        let ctx = runtime
            .call_tool(
                "navidog_get_schema_context",
                json!({ "connection_id": conn.id, "tables": ["notes"] }),
            )
            .await
            .unwrap();
        assert!(ctx["context"].as_str().unwrap().contains("TABLE notes"));

        // Resource read
        let res = resources::read_resource(
            &runtime,
            &format!("navidog://connections/{}/table-schema?table=notes", conn.id),
        )
        .await
        .unwrap();
        let res_json = serde_json::to_string(&res).unwrap();
        assert!(res_json.contains("body"));

        // Stateful session + explicit rollback
        let opened = runtime
            .call_tool(
                "navidog_open_session",
                json!({ "connection_id": conn.id, "enable_transactions": true }),
            )
            .await
            .unwrap();
        let sid = opened["sessionId"].as_str().unwrap().to_owned();

        runtime
            .call_tool("navidog_begin_transaction", json!({ "session_id": sid }))
            .await
            .unwrap();
        runtime
            .call_tool(
                "navidog_execute_query",
                json!({
                    "session_id": sid,
                    "sql": "INSERT INTO notes (id, body) VALUES (3, 'rolled-back')"
                }),
            )
            .await
            .unwrap();
        runtime
            .call_tool("navidog_rollback_transaction", json!({ "session_id": sid }))
            .await
            .unwrap();
        runtime
            .call_tool("navidog_close_session", json!({ "session_id": sid }))
            .await
            .unwrap();

        let after_rb = runtime
            .call_tool(
                "navidog_query",
                json!({ "connection_id": conn.id, "sql": "SELECT COUNT(*) AS cnt FROM notes" }),
            )
            .await
            .unwrap();
        assert_eq!(after_rb["result"]["rows"][0]["cnt"], 2);

        // Connection CRUD: add -> duplicate -> remove
        let added = runtime
            .call_tool(
                "navidog_add_connection",
                json!({
                    "name": "Temp Conn",
                    "dialect": "sqlite",
                    "sqlite_path": ":memory:"
                }),
            )
            .await
            .unwrap();
        let added_id = added["connection"]["id"].as_str().unwrap().to_owned();
        let dup = runtime
            .call_tool(
                "navidog_duplicate_connection",
                json!({ "connection_id": added_id, "new_name": "Temp Copy" }),
            )
            .await
            .unwrap();
        let dup_id = dup["connection"]["id"].as_str().unwrap().to_owned();
        runtime
            .call_tool(
                "navidog_remove_connection",
                json!({ "connection_id": added_id }),
            )
            .await
            .unwrap();
        runtime
            .call_tool(
                "navidog_remove_connection",
                json!({ "connection_id": dup_id }),
            )
            .await
            .unwrap();

        let _ = fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn streamable_http_enforces_bearer_auth_and_serves_tools() {
        let (dir, _db_path, runtime, _conn) = setup_sqlite_fixture();
        let mgr = HttpServerManager::new();
        let cfg = McpHttpConfig {
            enabled: true,
            bind_host: "127.0.0.1".into(),
            port: 0, // ephemeral port
            path: "/mcp".into(),
            allow_remote: false,
            allowed_hosts: vec![],
            allowed_origins: vec![],
        };
        let token = generate_bearer_token();
        let status = mgr.start(runtime, &cfg, token.clone()).await.unwrap();
        assert!(status.running);
        let endpoint = status.endpoint.unwrap();

        let client = reqwest::Client::new();

        // GET -> 405
        let get_resp = client.get(&endpoint).send().await.unwrap();
        assert_eq!(get_resp.status(), reqwest::StatusCode::METHOD_NOT_ALLOWED);

        // Missing auth -> 401
        let unauth_resp = client
            .post(&endpoint)
            .header("Content-Type", "application/json")
            .header("Accept", "application/json, text/event-stream")
            .body(r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#)
            .send()
            .await
            .unwrap();
        assert_eq!(unauth_resp.status(), reqwest::StatusCode::UNAUTHORIZED);

        // Valid Bearer auth -> tools/list returns navidog_list_connections
        let ok_resp = client
            .post(&endpoint)
            .header("Authorization", format!("Bearer {token}"))
            .header("Content-Type", "application/json")
            .header("Accept", "application/json, text/event-stream")
            .body(r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#)
            .send()
            .await
            .unwrap();
        assert_eq!(ok_resp.status(), reqwest::StatusCode::OK);
        let body: Value = ok_resp.json().await.unwrap();
        let tools = body["result"]["tools"].as_array().unwrap();
        assert!(
            tools
                .iter()
                .any(|t| t["name"] == "navidog_list_connections")
        );

        // Token rotation immediately invalidates old token.
        let rotated = generate_bearer_token();
        mgr.update_live_token(&rotated).await;
        let stale_resp = client
            .post(&endpoint)
            .header("Authorization", format!("Bearer {token}"))
            .header("Content-Type", "application/json")
            .header("Accept", "application/json, text/event-stream")
            .body(r#"{"jsonrpc":"2.0","id":2,"method":"tools/list"}"#)
            .send()
            .await
            .unwrap();
        assert_eq!(stale_resp.status(), reqwest::StatusCode::UNAUTHORIZED);

        // Origin-bearing request must be rejected when allowed_origins is empty.
        let bad_origin = client
            .post(&endpoint)
            .header("Authorization", format!("Bearer {rotated}"))
            .header("Origin", "https://evil.example.com")
            .header("Content-Type", "application/json")
            .header("Accept", "application/json, text/event-stream")
            .body(r#"{"jsonrpc":"2.0","id":3,"method":"tools/list"}"#)
            .send()
            .await
            .unwrap();
        assert_eq!(bad_origin.status(), reqwest::StatusCode::FORBIDDEN);

        mgr.stop().await;
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn localhost_bind_and_duplicate_column_keys_and_pg_default_db() {
        let cfg = McpHttpConfig {
            bind_host: "localhost".into(),
            port: 5277,
            ..McpHttpConfig::default()
        };
        assert_eq!(
            validate_http_config(&cfg).unwrap().to_string(),
            "127.0.0.1:5277"
        );

        // PostgreSQL connection with no saved database defaults to "postgres" and must be rejected
        // when selected_databases excludes "postgres".
        let mut pg = ConnectionConfig::new("PG", Dialect::Postgres);
        pg.id = "pg-1".into();
        pg.database = None;
        let mut policy = McpPolicy::default();
        policy.connection_rules.insert(
            "pg-1".into(),
            navidog_core::McpConnectionRule {
                permission: None,
                database_access: navidog_core::McpDatabaseAccess::Selected,
                selected_databases: vec!["analytics".into()],
                database_permissions: Default::default(),
            },
        );
        let snap = PolicySnapshot {
            policy,
            connections: vec![pg.clone()],
            env: RuntimeEnvOverrides::default(),
        };
        assert!(!snap.is_database_allowed(&pg, None));
        assert!(snap.is_database_allowed(&pg, Some("analytics")));

        // Colliding aliases `x_3`, `x`, `x` must produce 3 distinct keys and preserve all values.
        let rs = navidog_db::QueryResultSet {
            statement: "SELECT 1 AS x_3, 2 AS x, 3 AS x".into(),
            columns: vec![
                navidog_db::ResultColumn {
                    name: "x_3".into(),
                    data_type: "int".into(),
                    nullable: false,
                    primary_key: false,
                    foreign_key: false,
                    comment: None,
                },
                navidog_db::ResultColumn {
                    name: "x".into(),
                    data_type: "int".into(),
                    nullable: false,
                    primary_key: false,
                    foreign_key: false,
                    comment: None,
                },
                navidog_db::ResultColumn {
                    name: "x".into(),
                    data_type: "int".into(),
                    nullable: false,
                    primary_key: false,
                    foreign_key: false,
                    comment: None,
                },
            ],
            rows: vec![vec![
                navidog_db::CellValue::Int(1),
                navidog_db::CellValue::Int(2),
                navidog_db::CellValue::Int(3),
            ]],
            affected_rows: 0,
            elapsed_ms: 1,
            message: "OK".into(),
            editable_table: None,
            editable_schema: None,
        };
        let out = result_set_to_json(&rs, 100);
        let cols = out["columns"].as_array().unwrap();
        let row = &out["rows"][0];
        assert_eq!(row[cols[0]["key"].as_str().unwrap()], 1);
        assert_eq!(row[cols[1]["key"].as_str().unwrap()], 2);
        assert_eq!(row[cols[2]["key"].as_str().unwrap()], 3);
    }

    #[tokio::test]
    async fn mcp_rejects_unknown_tool_invalid_args_and_missing_session() {
        let (root, _db, runtime, _conn) = setup_sqlite_fixture();

        let unknown = runtime.call_tool("does_not_exist", json!({})).await;
        assert!(unknown.is_err());

        let bad_args = runtime
            .call_tool("navidog_describe_table", json!({ "connection": "missing" }))
            .await;
        assert!(bad_args.is_err());

        let missing_session = runtime
            .call_tool(
                "navidog_commit_transaction",
                json!({ "session_id": "nonexistent-session" }),
            )
            .await;
        assert!(missing_session.is_err());

        let _ = std::fs::remove_dir_all(root);
    }

    #[tokio::test]
    async fn mcp_enforces_read_only_and_production_ceilings_on_execute_query() {
        let (root, db_path, runtime, mut conn) = setup_sqlite_fixture();
        conn.read_only = true;
        conn.is_production = true;
        runtime
            .config_store()
            .upsert_connection(conn.clone())
            .unwrap();

        let mut policy = runtime.config_store().load_mcp_policy().unwrap();
        policy.global_permission = navidog_core::McpPermissionLevel::Full;
        runtime.config_store().save_mcp_policy(&policy).unwrap();

        let write_err = runtime
            .call_tool(
                "navidog_execute_query",
                json!({
                    "connection_id": conn.id,
                    "sql": "INSERT INTO items (name) VALUES ('blocked')"
                }),
            )
            .await;
        assert!(
            write_err.is_err(),
            "read_only/production ceiling must block writes"
        );

        let read_ok = runtime
            .call_tool(
                "navidog_query",
                json!({
                    "connection_id": conn.id,
                    "sql": "SELECT 1 AS ok"
                }),
            )
            .await
            .unwrap();
        assert_eq!(
            read_ok["result"]["rows"].as_array().map(|r| r.len()),
            Some(1)
        );

        let _ = std::fs::remove_file(db_path);
        let _ = std::fs::remove_dir_all(root);
    }
}
