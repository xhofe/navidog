//! Pure Rust AI assistant engine for Navidog built on `genai`.

pub mod agent;
mod checkpoint;
pub mod context;
pub mod events;
pub mod provider;
pub mod tools;

pub use agent::{AiTurnContext, ApprovalRegistrar, EventSink, run_ai_turn};
pub use checkpoint::TurnCheckpoints;
pub use context::{
    MAX_ACTIVE_SQL_CHARS, MAX_ERROR_CHARS, PromptContextInput, build_system_prompt,
    rank_tables_for_context,
};
pub use events::{AiMentionInput, AiStreamEvent, AiTestResult, AiTurnRequest};
pub use provider::{
    adapter_kind_for, build_client, curated_models, fetch_models, normalize_base_url, test_profile,
};
pub use tools::{
    GateDecision, MAX_CELL_CHARS, MAX_TOOL_OUTPUT_BYTES, MAX_TOOL_ROWS, TOOL_QUERY_TIMEOUT_SECS,
    agent_tool_definitions, evaluate_tool_gate, execute_tool, format_result_set_bounded,
    truncate_utf8_bytes,
};

#[cfg(test)]
mod tests {
    use super::*;
    use navidog_core::{AiApprovalMode, AiConnectionPolicy, Dialect};
    use navidog_db::{CellValue, ObjectKind, ObjectSummary, QueryResultSet, ResultColumn};
    use navidog_sql::SqlRiskLevel;
    use serde_json::json;

    #[test]
    fn normalizes_custom_base_urls_with_trailing_slash() {
        assert_eq!(
            normalize_base_url("https://api.example.com/v1"),
            "https://api.example.com/v1/"
        );
        assert_eq!(
            normalize_base_url("  http://localhost:11434/  "),
            "http://localhost:11434/"
        );
    }

    #[test]
    fn enforces_connection_policy_ceiling_and_four_tier_approval_matrix() {
        let select_arg = json!({ "sql": "SELECT * FROM users LIMIT 10" });
        let update_arg = json!({ "sql": "UPDATE users SET active = 1 WHERE id = 42" });
        let ddl_arg = json!({ "sql": "ALTER TABLE users ADD COLUMN bio TEXT" });
        let drop_arg = json!({ "sql": "DROP TABLE users" });

        // 1. Disabled connection blocks everything, even metadata and FullAccess.
        assert!(matches!(
            evaluate_tool_gate(
                AiConnectionPolicy::Disabled,
                AiApprovalMode::FullAccess,
                Dialect::Postgres,
                "list_tables",
                &json!({})
            ),
            GateDecision::Block(_)
        ));

        // 2. MetadataOnly allows catalog tools & read-only EXPLAIN, blocks execute_query even in FullAccess.
        assert_eq!(
            evaluate_tool_gate(
                AiConnectionPolicy::MetadataOnly,
                AiApprovalMode::FullAccess,
                Dialect::Postgres,
                "describe_table",
                &json!({ "table": "users" })
            ),
            GateDecision::AutoAllow
        );
        assert!(matches!(
            evaluate_tool_gate(
                AiConnectionPolicy::MetadataOnly,
                AiApprovalMode::FullAccess,
                Dialect::Postgres,
                "execute_query",
                &select_arg
            ),
            GateDecision::Block(_)
        ));

        // 3. ApproveAll: metadata auto-runs, SELECT requires approval.
        assert_eq!(
            evaluate_tool_gate(
                AiConnectionPolicy::Full,
                AiApprovalMode::ApproveAll,
                Dialect::MySql,
                "list_tables",
                &json!({})
            ),
            GateDecision::AutoAllow
        );
        assert!(matches!(
            evaluate_tool_gate(
                AiConnectionPolicy::Full,
                AiApprovalMode::ApproveAll,
                Dialect::MySql,
                "execute_query",
                &select_arg
            ),
            GateDecision::RequireApproval { .. }
        ));

        // 4. ReadAuto (default): SELECT auto-runs, DML/DDL/Destructive require approval.
        assert_eq!(
            evaluate_tool_gate(
                AiConnectionPolicy::Full,
                AiApprovalMode::ReadAuto,
                Dialect::MySql,
                "execute_query",
                &select_arg
            ),
            GateDecision::AutoAllow
        );
        assert!(matches!(
            evaluate_tool_gate(
                AiConnectionPolicy::Full,
                AiApprovalMode::ReadAuto,
                Dialect::MySql,
                "execute_query",
                &update_arg
            ),
            GateDecision::RequireApproval { risk, .. } if risk.level == SqlRiskLevel::DmlWrite
        ));

        // 5. AutoApprove: DML and DDL auto-run, Destructive requires approval.
        assert_eq!(
            evaluate_tool_gate(
                AiConnectionPolicy::Full,
                AiApprovalMode::AutoApprove,
                Dialect::Postgres,
                "execute_query",
                &update_arg
            ),
            GateDecision::AutoAllow
        );
        assert_eq!(
            evaluate_tool_gate(
                AiConnectionPolicy::Full,
                AiApprovalMode::AutoApprove,
                Dialect::Postgres,
                "execute_query",
                &ddl_arg
            ),
            GateDecision::AutoAllow
        );
        assert!(matches!(
            evaluate_tool_gate(
                AiConnectionPolicy::Full,
                AiApprovalMode::AutoApprove,
                Dialect::Postgres,
                "execute_query",
                &drop_arg
            ),
            GateDecision::RequireApproval { risk, .. } if risk.level == SqlRiskLevel::Destructive
        ));

        // 6. FullAccess: even destructive statements auto-run on Full-policy connections.
        assert_eq!(
            evaluate_tool_gate(
                AiConnectionPolicy::Full,
                AiApprovalMode::FullAccess,
                Dialect::Postgres,
                "execute_query",
                &drop_arg
            ),
            GateDecision::AutoAllow
        );
    }

    #[test]
    fn ranks_mentioned_and_sql_referenced_tables_ahead_of_others() {
        let mk = |name: &str| ObjectSummary {
            name: name.into(),
            kind: ObjectKind::Table,
            schema: None,
            row_count: None,
            data_length: None,
            engine: None,
            comment: None,
            updated_at: None,
            identity_args: None,
        };
        let tables = vec![
            mk("audit_logs"),
            mk("users"),
            mk("orders"),
            mk("payments"),
            mk("sessions"),
        ];
        let (ranked, hidden) = rank_tables_for_context(
            &tables,
            &["payments".into()],
            &["orders".into()],
            "find active users",
            3,
        );
        assert_eq!(hidden, 2);
        let names: Vec<&str> = ranked.iter().map(|t| t.name.as_str()).collect();
        assert_eq!(names, vec!["payments", "orders", "users"]);
    }

    #[test]
    fn bounds_result_set_rows_and_cells_and_utf8_byte_limit() {
        let mut rows = Vec::new();
        for i in 0..80 {
            rows.push(vec![CellValue::Text(format!("{i}-{}", "a".repeat(300)))]);
        }
        let rs = QueryResultSet {
            columns: vec![ResultColumn {
                name: "payload".into(),
                data_type: "text".into(),
                primary_key: false,
                foreign_key: false,
                nullable: true,
                comment: None,
            }],
            rows,
            affected_rows: 0,
            elapsed_ms: 12,
            statement: "SELECT payload FROM t".into(),
            message: String::new(),
            editable_table: None,
            editable_schema: None,
        };
        let formatted = format_result_set_bounded(&rs);
        assert!(formatted.contains("\"shownRows\": 50"));
        assert!(formatted.contains("\"truncatedRows\": 30"));
        assert!(formatted.contains('…'));

        let multi_byte = "你好世界".repeat(500);
        let cut = truncate_utf8_bytes(&multi_byte, 100);
        assert!(cut.contains("output truncated"));
    }

    #[test]
    fn explain_query_blocks_multi_statement_and_allows_single_statement_under_metadata_only() {
        let multi = evaluate_tool_gate(
            AiConnectionPolicy::MetadataOnly,
            AiApprovalMode::ReadAuto,
            Dialect::Postgres,
            "explain_query",
            &serde_json::json!({ "sql": "SELECT 1; SELECT * FROM users" }),
        );
        assert!(matches!(multi, GateDecision::Block(_)));

        let single = evaluate_tool_gate(
            AiConnectionPolicy::MetadataOnly,
            AiApprovalMode::ReadAuto,
            Dialect::Postgres,
            "explain_query",
            &serde_json::json!({ "sql": "SELECT * FROM users WHERE id = 1" }),
        );
        assert!(matches!(single, GateDecision::AutoAllow));
    }

    #[test]
    fn tool_gate_blocks_disabled_connection_unknown_tool_and_empty_sql() {
        assert!(matches!(
            evaluate_tool_gate(
                AiConnectionPolicy::Disabled,
                AiApprovalMode::FullAccess,
                Dialect::Postgres,
                "list_tables",
                &serde_json::json!({}),
            ),
            GateDecision::Block(_)
        ));
        assert!(matches!(
            evaluate_tool_gate(
                AiConnectionPolicy::Full,
                AiApprovalMode::FullAccess,
                Dialect::Postgres,
                "nonexistent_tool",
                &serde_json::json!({}),
            ),
            GateDecision::Block(_)
        ));
        assert!(matches!(
            evaluate_tool_gate(
                AiConnectionPolicy::Full,
                AiApprovalMode::FullAccess,
                Dialect::Postgres,
                "execute_query",
                &serde_json::json!({ "sql": "   " }),
            ),
            GateDecision::Block(_)
        ));
        assert!(matches!(
            evaluate_tool_gate(
                AiConnectionPolicy::Full,
                AiApprovalMode::FullAccess,
                Dialect::Postgres,
                "explain_query",
                &serde_json::json!({ "sql": "" }),
            ),
            GateDecision::Block(_)
        ));
    }

    #[test]
    fn tool_gate_metadata_only_allows_catalog_and_blocks_execute_query() {
        for catalog_tool in [
            "list_databases",
            "list_tables",
            "describe_table",
            "get_table_ddl",
        ] {
            assert_eq!(
                evaluate_tool_gate(
                    AiConnectionPolicy::MetadataOnly,
                    AiApprovalMode::ApproveAll,
                    Dialect::MySql,
                    catalog_tool,
                    &serde_json::json!({}),
                ),
                GateDecision::AutoAllow
            );
        }
        assert!(matches!(
            evaluate_tool_gate(
                AiConnectionPolicy::MetadataOnly,
                AiApprovalMode::FullAccess,
                Dialect::MySql,
                "execute_query",
                &serde_json::json!({ "sql": "SELECT 1" }),
            ),
            GateDecision::Block(_)
        ));
    }

    #[test]
    fn tool_gate_confirm_all_and_read_auto_require_approval_for_writes_and_ddl() {
        let sel = serde_json::json!({ "sql": "SELECT id FROM users" });
        let upd = serde_json::json!({ "sql": "UPDATE users SET active = 1 WHERE id = 1" });
        let drp = serde_json::json!({ "sql": "DROP TABLE users" });

        assert!(matches!(
            evaluate_tool_gate(
                AiConnectionPolicy::Full,
                AiApprovalMode::ApproveAll,
                Dialect::Sqlite,
                "execute_query",
                &sel,
            ),
            GateDecision::RequireApproval { .. }
        ));
        assert_eq!(
            evaluate_tool_gate(
                AiConnectionPolicy::Full,
                AiApprovalMode::ReadAuto,
                Dialect::Sqlite,
                "execute_query",
                &sel,
            ),
            GateDecision::AutoAllow
        );
        assert!(matches!(
            evaluate_tool_gate(
                AiConnectionPolicy::Full,
                AiApprovalMode::ReadAuto,
                Dialect::Sqlite,
                "execute_query",
                &upd,
            ),
            GateDecision::RequireApproval { .. }
        ));
        assert!(matches!(
            evaluate_tool_gate(
                AiConnectionPolicy::Full,
                AiApprovalMode::AutoApprove,
                Dialect::Sqlite,
                "execute_query",
                &drp,
            ),
            GateDecision::RequireApproval { .. }
        ));
    }
}
