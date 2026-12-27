//! NSH `.d.ts` declaration tests and wire-format contract tests for `navidog-native`.

use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;

use chrono::{TimeZone, Utc};
use navidog_ai::{AiStreamEvent, AiTurnRequest};
use navidog_core::{
    AiApprovalMode, AiConnectionPolicy, AiMode, AiUsage, ConnectionConfig, ConnectionGroup,
    Dialect, SqlHistoryEntry, SqlSnippet, SshAuthMethod, SslMode, VaultStatus,
};
use navidog_db::{
    CellValue, DatasetCellDetail, FilterCombinator, FilterOperator, ResultColumn, RowChange,
    SortDirection, TableReadRequest,
};
use navidog_sql::SqlRiskLevel;
use serde_json::{Value, json};

use super::{
    PageDatasetMeta, ParsedUriResult, QueryExecutionMeta, QueryResultDatasetMeta, StoreSnapshot,
};

fn native_ts_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../src/lib/native.ts")
}

#[test]
fn nsh_declarations_export_typed_bridge_surface() {
    let dts = nsh_core::element::declarations(&crate::registry(), &[]);

    let required_types = [
        // Core
        "Dialect",
        "RedisConnectionMode",
        "RedisConfig",
        "AiConnectionPolicy",
        "SslMode",
        "SshAuthMethod",
        "SslConfig",
        "SshConfig",
        "ConnectionConfig",
        "ConnectionGroup",
        "SqlSnippet",
        "AppDataStore",
        "SqlHistoryEntry",
        "VaultStatus",
        "ConnectionStatusResult",
        "ParsedUriResult",
        "SavedQueryFile",
        // DB & Dataset
        "ObjectKind",
        "MaintenanceAction",
        "CellValue",
        "DatabaseInfo",
        "SchemaInfo",
        "ObjectSummary",
        "ColumnInfo",
        "IndexInfo",
        "ForeignKeyInfo",
        "CheckConstraintInfo",
        "TriggerInfo",
        "TableMetadata",
        "SortDirection",
        "SortSpec",
        "FilterOperator",
        "FilterCondition",
        "FilterCombinator",
        "TableReadRequest",
        "ResultColumn",
        "PageResult",
        "DatasetStats",
        "DatasetCellDetail",
        "DatasetRowSnapshot",
        "RowChange",
        "QueryResultSet",
        "QueryExecution",
        "MaintenanceOutput",
        // SQL
        "SqlStatement",
        "CompletionCatalog",
        "CompletionKind",
        "CompletionItem",
        "SqlRiskLevel",
        "SqlRiskClassification",
        // Schema
        "ColumnDraft",
        "TableDraft",
        "SchemaDiffPlan",
        // AI
        "AiProviderKind",
        "AiMode",
        "AiApprovalMode",
        "AiProfile",
        "AiSettingsConfig",
        "AiChatRole",
        "AiToolCallRecord",
        "AiReasoningStep",
        "AiUsage",
        "AiChatMessage",
        "AiConversation",
        "AiConversationSummary",
        "AiMentionInput",
        "AiTurnRequest",
        "AiTestResult",
        "AiStreamEvent",
        // MCP
        "McpPermissionLevel",
        "McpConnectionAccess",
        "McpDatabaseAccess",
        "McpConnectionRule",
        "McpHttpConfig",
        "McpPolicy",
        "McpHttpStatus",
        "McpToolRisk",
        "McpToolDescriptor",
        "CliStatus",
        "CliInstallResult",
        // Redis
        "RedisDbInfo",
        "RedisKeyEntry",
        "RedisScanPage",
        "RedisValueEncoding",
        "RedisStringPayload",
        "RedisHashEntry",
        "RedisHashPage",
        "RedisListItem",
        "RedisListPage",
        "RedisSetPage",
        "RedisZSetEntry",
        "RedisZSetPage",
        "RedisStreamField",
        "RedisStreamEntry",
        "RedisStreamGroupInfo",
        "RedisStreamPage",
        "RedisKeyDetail",
        "RedisCreateKeyRequest",
        "RedisCommandRisk",
        "RedisCommandResult",
        "RedisServerInfo",
        "RedisSlowlogEntry",
        "RedisPubSubEvent",
        "RedisMonitorEvent",
    ];

    for ty in required_types {
        let type_needle = format!("export type {ty} =");
        let iface_needle = format!("export interface {ty} {{");
        assert!(
            dts.contains(&type_needle) || dts.contains(&iface_needle),
            "expected nsh declarations to export `{ty}`, missing `{type_needle}` / `{iface_needle}`"
        );
    }

    // Verify no legacy JSON-stringified parameter names remain in the native bridge.
    for legacy_param in [
        "configJson",
        "groupJson",
        "snippetJson",
        "requestJson",
        "changesJson",
        "valueJson",
        "catalogJson",
        "profileJson",
        "settingsJson",
        "beforeJson",
        "afterJson",
        "eventJson",
    ] {
        assert!(
            !dts.contains(legacy_param),
            "legacy JSON parameter `{legacy_param}` should no longer appear in navidog-native.d.ts"
        );
    }

    // Spot-check key method signatures including discriminated unions, arrays, nullables, and callbacks.
    assert!(dts.contains("loadStore(): AppDataStore;"));
    assert!(dts.contains("getCell(datasetId: number, row: number, col: number): CellValue | null;"));
    assert!(dts.contains("previewChanges(dialect: Dialect, schema: string | null, table: string, changes: (RowChange)[]): (string)[];"));
    assert!(dts.contains("complete(dialect: Dialect, sql: string, offset: number, catalog: CompletionCatalog): (CompletionItem)[];"));
    assert!(dts.contains("runTurn(runId: string, request: AiTurnRequest, onEvent: (event: AiStreamEvent) => void): Promise<void>;"));
}

#[test]
fn native_ts_reexports_nsh_types_without_duplicates() {
    let dts = nsh_core::element::declarations(&crate::registry(), &[]);
    let generated_names: Vec<&str> = dts
        .lines()
        .filter_map(|line| {
            let trimmed = line.trim_start();
            let rest = trimmed
                .strip_prefix("export type ")
                .or_else(|| trimmed.strip_prefix("export interface "))?;
            if rest.starts_with('*') {
                return None;
            }
            rest.split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                .next()
                .filter(|name| !name.is_empty())
        })
        .collect();
    assert!(
        !generated_names.is_empty(),
        "expected at least one generated bridge type"
    );

    let content = fs::read_to_string(native_ts_path()).expect("read src/lib/native.ts");
    assert!(
        content.contains(r#"export type * from "navidog-native";"#),
        "src/lib/native.ts must re-export all generated bridge types from \"navidog-native\""
    );
    assert!(
        !content.contains("native.generated"),
        "src/lib/native.ts must not reference removed ./native.generated"
    );
    assert!(
        !content.contains("JSON.parse") && !content.contains("JSON.stringify"),
        "src/lib/native.ts should pass typed objects directly without manual JSON.parse/JSON.stringify"
    );

    let local_exports: Vec<&str> = content
        .lines()
        .filter_map(|line| {
            let trimmed = line.trim_start();
            let rest = trimmed
                .strip_prefix("export type ")
                .or_else(|| trimmed.strip_prefix("export interface "))?;
            if rest.starts_with('*') || rest.starts_with('{') {
                return None;
            }
            rest.split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                .next()
                .filter(|name| !name.is_empty())
        })
        .collect();

    for name in &local_exports {
        assert!(
            !generated_names.contains(name),
            "src/lib/native.ts must not shadow or duplicate generated type `{name}`"
        );
    }
}

#[test]
fn bridge_wire_format_contracts_match_typescript() {
    // 1. ConnectionConfig & StoreSnapshot (camelCase fields, kebab-case enums, default fields)
    let ts_conn_json = json!({
        "id": "conn-1",
        "name": "Local PG",
        "dialect": "postgres",
        "host": "127.0.0.1",
        "port": 5432,
        "username": "postgres",
        "savePassword": true,
        "connectTimeoutSecs": 15,
        "readTimeoutSecs": 60,
        "extraParams": { "application_name": "navidog" },
        "ssl": { "enabled": true, "mode": "verify-full" },
        "ssh": {
            "enabled": false,
            "host": "",
            "port": 22,
            "username": "",
            "authMethod": "privateKey",
            "saveSecret": true
        }
    });
    let conn: ConnectionConfig =
        serde_json::from_value(ts_conn_json).expect("deserialize ConnectionConfig from TS payload");
    assert_eq!(conn.dialect, Dialect::Postgres);
    assert_eq!(conn.ssl.mode, SslMode::VerifyFull);
    assert_eq!(conn.ssh.auth_method, SshAuthMethod::PrivateKey);
    assert_eq!(conn.ai_policy, AiConnectionPolicy::Full);

    let snapshot_val = serde_json::to_value(StoreSnapshot {
        groups: vec![ConnectionGroup::new("Work")],
        connections: vec![conn.clone()],
        snippets: vec![SqlSnippet::new("Select 1", "SELECT 1;", Some(Dialect::Postgres))],
    })
    .expect("serialize StoreSnapshot");
    assert!(snapshot_val.get("groups").is_some());
    assert!(snapshot_val.get("connections").is_some());
    assert!(snapshot_val.get("snippets").is_some());
    assert_eq!(snapshot_val["connections"][0]["aiPolicy"], "full");

    // 2. VaultStatus & SqlHistoryEntry & ParsedUriResult
    let vault_val = serde_json::to_value(VaultStatus {
        mode: "machine".into(),
        locked: false,
        secret_count: 3,
    })
    .expect("serialize VaultStatus");
    assert_eq!(vault_val, json!({ "mode": "machine", "locked": false, "secretCount": 3 }));

    let history_val = serde_json::to_value(SqlHistoryEntry {
        id: "h1".into(),
        connection_id: "conn-1".into(),
        connection_name: "Local PG".into(),
        database: Some("app".into()),
        dialect: Dialect::Postgres,
        sql: "SELECT 1".into(),
        executed_at: Utc.with_ymd_and_hms(2026, 1, 2, 3, 4, 5).unwrap(),
        elapsed_ms: 12,
        rows_affected: Some(1),
        error: None,
    })
    .expect("serialize SqlHistoryEntry");
    assert_eq!(history_val["executedAt"], "2026-01-02T03:04:05Z");
    assert_eq!(history_val["elapsedMs"], 12);
    assert_eq!(history_val["rowsAffected"], 1);

    let parsed_uri_val = serde_json::to_value(ParsedUriResult {
        config: conn,
        password: Some("secret".into()),
    })
    .expect("serialize ParsedUriResult");
    assert_eq!(parsed_uri_val["password"], "secret");

    // 3. CellValue tagged union variants
    let cell_cases: Vec<(CellValue, Value)> = vec![
        (CellValue::Null, json!({ "type": "null" })),
        (CellValue::Bool(true), json!({ "type": "bool", "value": true })),
        (CellValue::Int(-42), json!({ "type": "int", "value": -42 })),
        (CellValue::Uint(42), json!({ "type": "uint", "value": 42 })),
        (CellValue::Float(3.5), json!({ "type": "float", "value": 3.5 })),
        (CellValue::Text("hi".into()), json!({ "type": "text", "value": "hi" })),
        (CellValue::Bytes(vec![1, 2]), json!({ "type": "bytes", "value": [1, 2] })),
        (CellValue::Json("{}".into()), json!({ "type": "json", "value": "{}" })),
    ];
    for (cell, expected_json) in cell_cases {
        let serialized = serde_json::to_value(&cell).expect("serialize CellValue");
        assert_eq!(serialized, expected_json);
        let roundtrip: CellValue =
            serde_json::from_value(serialized).expect("deserialize CellValue");
        assert_eq!(roundtrip, cell);
    }

    // 4. TableReadRequest & RowChange & DatasetCellDetail
    let ts_read_req = json!({
        "table": "users",
        "page": 1,
        "pageSize": 100,
        "filters": [
            { "column": "email", "operator": "startsWith", "value": "a@" },
            { "column": "role", "operator": "notIn", "value": "guest, banned" },
            { "column": "", "operator": "rawSql", "value": "age >= 18" }
        ],
        "filterCombinator": "and",
        "sorts": [{ "column": "id", "direction": "desc" }]
    });
    let read_req: TableReadRequest =
        serde_json::from_value(ts_read_req).expect("deserialize TableReadRequest");
    assert_eq!(read_req.filter_combinator, FilterCombinator::And);
    assert_eq!(read_req.filters[0].operator, FilterOperator::StartsWith);
    assert_eq!(read_req.filters[1].operator, FilterOperator::NotIn);
    assert_eq!(read_req.filters[2].operator, FilterOperator::RawSql);
    assert_eq!(read_req.sorts[0].direction, SortDirection::Desc);

    let row_change = RowChange::Update {
        key: BTreeMap::from([("id".into(), CellValue::Int(1))]),
        changes: BTreeMap::from([("name".into(), CellValue::Text("Alice".into()))]),
    };
    let row_change_val = serde_json::to_value(&row_change).expect("serialize RowChange");
    assert_eq!(row_change_val["kind"], "update");
    let row_change_rt: RowChange =
        serde_json::from_value(row_change_val).expect("deserialize RowChange");
    assert_eq!(row_change_rt, row_change);

    let cell_detail_no_bytes = serde_json::to_value(DatasetCellDetail {
        kind: "text".into(),
        text: "hello".into(),
        bytes: None,
    })
    .expect("serialize DatasetCellDetail");
    assert!(cell_detail_no_bytes.get("bytes").is_none());

    // 5. PageDatasetMeta (TS PageResult) & QueryExecutionMeta (TS QueryExecution)
    let page_val = serde_json::to_value(PageDatasetMeta {
        dataset_id: 7,
        columns: vec![ResultColumn {
            name: "id".into(),
            data_type: "int8".into(),
            primary_key: true,
            foreign_key: false,
            nullable: false,
            comment: None,
        }],
        row_count: 1,
        total_rows: Some(10),
        elapsed_ms: 4,
        executed_sql: "SELECT * FROM users".into(),
    })
    .expect("serialize PageDatasetMeta");
    assert_eq!(page_val["datasetId"], 7);
    assert_eq!(page_val["rowCount"], 1);
    assert_eq!(page_val["totalRows"], 10);

    let exec_val = serde_json::to_value(QueryExecutionMeta {
        results: vec![
            QueryResultDatasetMeta {
                dataset_id: Some(9),
                statement: "SELECT 1".into(),
                columns: vec![],
                row_count: 1,
                affected_rows: 0,
                elapsed_ms: 2,
                message: "OK".into(),
                editable_table: Some("users".into()),
                editable_schema: None,
            },
            QueryResultDatasetMeta {
                dataset_id: None,
                statement: "UPDATE users SET active = true".into(),
                columns: vec![],
                row_count: 0,
                affected_rows: 3,
                elapsed_ms: 5,
                message: "3 rows affected".into(),
                editable_table: None,
                editable_schema: None,
            },
        ],
        total_elapsed_ms: 7,
    })
    .expect("serialize QueryExecutionMeta");
    assert_eq!(exec_val["totalElapsedMs"], 7);
    assert_eq!(exec_val["results"][0]["datasetId"], 9);
    assert_eq!(exec_val["results"][0]["editableTable"], "users");
    assert_eq!(exec_val["results"][1]["datasetId"], Value::Null);
    assert_eq!(exec_val["results"][1]["affectedRows"], 3);

    // 6. AI turn request (omitted optional fields) & all AiStreamEvent variants
    let ts_ai_req = json!({
        "mode": "agent",
        "approvalMode": "read-auto",
        "prompt": "Show top 10 users",
        "mentions": [{ "kind": "table", "label": "users" }]
    });
    let ai_req: AiTurnRequest =
        serde_json::from_value(ts_ai_req).expect("deserialize AiTurnRequest from TS payload");
    assert_eq!(ai_req.mode, AiMode::Agent);
    assert_eq!(ai_req.approval_mode, AiApprovalMode::ReadAuto);
    assert!(!ai_req.continue_turn);

    let stream_events = vec![
        (
            AiStreamEvent::ConversationStarted {
                conversation_id: "c1".into(),
                title: "Chat".into(),
            },
            "conversationStarted",
        ),
        (AiStreamEvent::TextDelta { delta: "hi".into() }, "textDelta"),
        (AiStreamEvent::ReasoningDelta { delta: "hmm".into() }, "reasoningDelta"),
        (
            AiStreamEvent::ToolStart {
                call_id: "call-1".into(),
                name: "execute_query".into(),
                arguments: json!({ "sql": "SELECT 1" }),
                risk_level: Some(SqlRiskLevel::ReadOnly),
            },
            "toolStart",
        ),
        (
            AiStreamEvent::ApprovalRequired {
                approval_id: "ap-1".into(),
                call_id: "call-1".into(),
                tool_name: "execute_query".into(),
                sql: "DELETE FROM users".into(),
                risk_level: SqlRiskLevel::Destructive,
                risk_reason: "DELETE without WHERE".into(),
                connection_id: "conn-1".into(),
                database: Some("app".into()),
            },
            "approvalRequired",
        ),
        (
            AiStreamEvent::ToolResult {
                call_id: "call-1".into(),
                name: "execute_query".into(),
                output: Some("1 row".into()),
                error: None,
                approved: Some(true),
            },
            "toolResult",
        ),
        (
            AiStreamEvent::StepLimitReached {
                conversation_id: "c1".into(),
                steps_used: 20,
            },
            "stepLimitReached",
        ),
        (
            AiStreamEvent::Usage {
                usage: AiUsage {
                    prompt_tokens: Some(10),
                    completion_tokens: Some(20),
                    total_tokens: Some(30),
                },
            },
            "usage",
        ),
        (
            AiStreamEvent::Done {
                conversation_id: "c1".into(),
                cancelled: false,
            },
            "done",
        ),
        (
            AiStreamEvent::Error {
                code: "timeout".into(),
                message: "request timed out".into(),
            },
            "error",
        ),
    ];
    for (event, expected_tag) in stream_events {
        let val = serde_json::to_value(&event).expect("serialize AiStreamEvent");
        assert_eq!(val["type"], expected_tag);
        let roundtrip: AiStreamEvent =
            serde_json::from_value(val).expect("round-trip deserialize AiStreamEvent");
        assert_eq!(roundtrip, event);
    }
}
