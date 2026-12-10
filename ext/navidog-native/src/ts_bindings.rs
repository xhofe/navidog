//! Auto-generated TypeScript bridge bindings (`src/lib/native.generated.ts`)
//! and wire-format contract tests for `navidog-native`.

use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;

use chrono::{TimeZone, Utc};
use navidog_ai::{AiMentionInput, AiStreamEvent, AiTestResult, AiTurnRequest};
use navidog_core::{
    AiApprovalMode, AiChatMessage, AiChatRole, AiConnectionPolicy, AiConversation,
    AiConversationSummary, AiMode, AiProfile, AiProviderKind, AiReasoningStep, AiSettingsConfig,
    AiToolCallRecord, AiUsage, ConnectionConfig, ConnectionGroup, Dialect, SavedQueryFile,
    SqlHistoryEntry, SqlSnippet, SshAuthMethod, SshConfig, SslConfig, SslMode, VaultStatus,
};
use navidog_db::{
    CellValue, CheckConstraintInfo, ColumnInfo, DatabaseInfo, DatasetCellDetail,
    DatasetRowSnapshot, DatasetStats, FilterCombinator, FilterCondition, FilterOperator,
    ForeignKeyInfo, IndexInfo, MaintenanceAction, MaintenanceOutput, ObjectKind, ObjectSummary,
    ResultColumn, RowChange, SchemaInfo, SortDirection, SortSpec, TableMetadata, TableReadRequest,
    TriggerInfo,
};
use navidog_schema::{ColumnDraft, SchemaDiffPlan, TableDraft};
use navidog_sql::{CompletionItem, CompletionKind, SqlRiskClassification, SqlRiskLevel, SqlStatement};
use serde_json::{Value, json};
use ts_rs::{Config, TS};

use super::{
    ConnectionStatusResult, PageDatasetMeta, ParsedUriResult, QueryExecutionMeta,
    QueryResultDatasetMeta, StoreSnapshot,
};

fn export_decl<T: TS>(cfg: &Config) -> String {
    let decl = T::decl(cfg);
    if decl.starts_with("export ") {
        decl
    } else {
        format!("export {decl}")
    }
}

/// Renders the complete contents of `src/lib/native.generated.ts` directly from Rust `TS` types.
pub(crate) fn render_native_ts_bindings() -> String {
    let cfg = Config::default();
    let declarations = vec![
        // Core: connections, config, vault, history, saved queries
        export_decl::<Dialect>(&cfg),
        export_decl::<AiConnectionPolicy>(&cfg),
        export_decl::<SslMode>(&cfg),
        export_decl::<SshAuthMethod>(&cfg),
        export_decl::<SslConfig>(&cfg),
        export_decl::<SshConfig>(&cfg),
        export_decl::<ConnectionConfig>(&cfg),
        export_decl::<ConnectionGroup>(&cfg),
        export_decl::<SqlSnippet>(&cfg),
        export_decl::<StoreSnapshot>(&cfg),
        export_decl::<SqlHistoryEntry>(&cfg),
        export_decl::<VaultStatus>(&cfg),
        export_decl::<ConnectionStatusResult>(&cfg),
        export_decl::<ParsedUriResult>(&cfg),
        export_decl::<SavedQueryFile>(&cfg),
        // Database metadata, datasets, and queries
        export_decl::<ObjectKind>(&cfg),
        export_decl::<MaintenanceAction>(&cfg),
        export_decl::<CellValue>(&cfg),
        export_decl::<DatabaseInfo>(&cfg),
        export_decl::<SchemaInfo>(&cfg),
        export_decl::<ObjectSummary>(&cfg),
        export_decl::<ColumnInfo>(&cfg),
        export_decl::<IndexInfo>(&cfg),
        export_decl::<ForeignKeyInfo>(&cfg),
        export_decl::<CheckConstraintInfo>(&cfg),
        export_decl::<TriggerInfo>(&cfg),
        export_decl::<TableMetadata>(&cfg),
        export_decl::<SortDirection>(&cfg),
        export_decl::<SortSpec>(&cfg),
        export_decl::<FilterOperator>(&cfg),
        export_decl::<FilterCondition>(&cfg),
        export_decl::<FilterCombinator>(&cfg),
        export_decl::<TableReadRequest>(&cfg),
        export_decl::<ResultColumn>(&cfg),
        export_decl::<PageDatasetMeta>(&cfg),
        export_decl::<DatasetStats>(&cfg),
        export_decl::<DatasetCellDetail>(&cfg),
        export_decl::<DatasetRowSnapshot>(&cfg),
        export_decl::<RowChange>(&cfg),
        export_decl::<QueryResultDatasetMeta>(&cfg),
        export_decl::<QueryExecutionMeta>(&cfg),
        export_decl::<MaintenanceOutput>(&cfg),
        // SQL tooling
        export_decl::<SqlStatement>(&cfg),
        export_decl::<CompletionKind>(&cfg),
        export_decl::<CompletionItem>(&cfg),
        export_decl::<SqlRiskLevel>(&cfg),
        export_decl::<SqlRiskClassification>(&cfg),
        // Schema designer
        export_decl::<ColumnDraft>(&cfg),
        export_decl::<TableDraft>(&cfg),
        export_decl::<SchemaDiffPlan>(&cfg),
        // AI assistant
        export_decl::<AiProviderKind>(&cfg),
        export_decl::<AiMode>(&cfg),
        export_decl::<AiApprovalMode>(&cfg),
        export_decl::<AiProfile>(&cfg),
        export_decl::<AiSettingsConfig>(&cfg),
        export_decl::<AiChatRole>(&cfg),
        export_decl::<AiToolCallRecord>(&cfg),
        export_decl::<AiReasoningStep>(&cfg),
        export_decl::<AiUsage>(&cfg),
        export_decl::<AiChatMessage>(&cfg),
        export_decl::<AiConversation>(&cfg),
        export_decl::<AiConversationSummary>(&cfg),
        export_decl::<AiMentionInput>(&cfg),
        export_decl::<AiTurnRequest>(&cfg),
        export_decl::<AiTestResult>(&cfg),
        export_decl::<AiStreamEvent>(&cfg),
    ];

    let header = concat!(
        "// This file is auto-generated from Rust types via `ts-rs`. Do not edit manually.\n",
        "// Regenerate with:\n",
        "//   UPDATE_NATIVE_TS=1 cargo test -p navidog-native native_ts_bindings_are_up_to_date\n",
    );

    format!("{header}\n{}\n", declarations.join("\n\n"))
}

fn generated_ts_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../src/lib/native.generated.ts")
}

fn native_ts_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../src/lib/native.ts")
}

#[test]
fn native_ts_bindings_are_up_to_date() {
    let expected = render_native_ts_bindings();
    let path = generated_ts_path();

    if std::env::var("UPDATE_NATIVE_TS").as_deref() == Ok("1") {
        let tmp_path = path.with_extension(format!("generated.ts.tmp.{}", std::process::id()));
        if let Err(e) = fs::write(&tmp_path, &expected) {
            let _ = fs::remove_file(&tmp_path);
            panic!("failed to write temporary bindings {}: {e}", tmp_path.display());
        }
        if let Err(e) = fs::rename(&tmp_path, &path) {
            let _ = fs::remove_file(&tmp_path);
            panic!(
                "failed to atomically replace {} from {}: {e}",
                path.display(),
                tmp_path.display()
            );
        }
        return;
    }

    let actual = fs::read_to_string(&path).unwrap_or_else(|e| {
        panic!(
            "failed to read {} ({e}). Generate it with:\n  UPDATE_NATIVE_TS=1 cargo test -p navidog-native native_ts_bindings_are_up_to_date",
            path.display()
        )
    });
    let actual_norm = actual.replace("\r\n", "\n");

    if actual_norm != expected {
        let first_diff = actual_norm
            .lines()
            .zip(expected.lines())
            .enumerate()
            .find(|(_, (a, b))| a != b)
            .map(|(idx, (a, b))| format!("line {}:\n  actual:   {a}\n  expected: {b}", idx + 1))
            .unwrap_or_else(|| {
                format!(
                    "line count differs: actual={} lines, expected={} lines",
                    actual_norm.lines().count(),
                    expected.lines().count()
                )
            });
        panic!(
            "src/lib/native.generated.ts is out of sync with Rust bridge types ({first_diff}).\nRegenerate it with:\n  UPDATE_NATIVE_TS=1 cargo test -p navidog-native native_ts_bindings_are_up_to_date"
        );
    }
}

#[test]
fn native_ts_reexports_generated_types_without_duplicates() {
    let generated = render_native_ts_bindings();
    let generated_names: Vec<&str> = generated
        .lines()
        .filter_map(|line| {
            let rest = line.strip_prefix("export type ")?;
            rest.split_whitespace().next()
        })
        .collect();
    assert!(
        !generated_names.is_empty(),
        "expected at least one generated bridge type"
    );

    let content = fs::read_to_string(native_ts_path()).expect("read src/lib/native.ts");
    assert!(
        content.contains(r#"export * from "./native.generated";"#),
        "src/lib/native.ts must re-export all generated bridge types from ./native.generated"
    );

    let local_exports: Vec<&str> = content
        .lines()
        .filter_map(|line| {
            let trimmed = line.trim_start();
            let rest = trimmed
                .strip_prefix("export type ")
                .or_else(|| trimmed.strip_prefix("export interface "))?;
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
        "filters": [{ "column": "email", "operator": "startsWith", "value": "a@" }],
        "filterCombinator": "and",
        "sorts": [{ "column": "id", "direction": "desc" }]
    });
    let read_req: TableReadRequest =
        serde_json::from_value(ts_read_req).expect("deserialize TableReadRequest");
    assert_eq!(read_req.filter_combinator, FilterCombinator::And);
    assert_eq!(read_req.filters[0].operator, FilterOperator::StartsWith);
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
