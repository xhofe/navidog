//! Table draft DDL diffing and transactional schema application bridge.

use std::time::Instant;

use navidog_core::Dialect;
use navidog_db::TableMetadata;
use navidog_schema::{SchemaDiffPlan, TableDraft, diff_table_draft};
use nsh_core::prelude::*;

use crate::command_log::record_command_log;
use crate::{get_active, invalidate_connection_meta_cache, run_bg};

/// Table draft DDL diffing and transactional schema application.
#[module]
pub struct NavidogSchema;

#[module]
impl NavidogSchema {
    /// Diffs an optional existing `TableMetadata` against a `TableDraft` and returns a `SchemaDiffPlan`.
    pub fn diff_table(
        before: Option<TableMetadata>,
        after: TableDraft,
    ) -> Result<SchemaDiffPlan, String> {
        let plan = diff_table_draft(before.as_ref(), &after).map_err(|e| format!("{e:#}"))?;
        Ok(plan)
    }

    /// Applies a `TableDraft` diff plan to an active database connection.
    pub async fn apply_table_draft(
        connection_id: String,
        database: Option<String>,
        before: Option<TableMetadata>,
        after: TableDraft,
    ) -> Result<SchemaDiffPlan, String> {
        let (_, conn_name, dialect, session) = get_active(&connection_id)?;
        let plan = diff_table_draft(before.as_ref(), &after).map_err(|e| format!("{e:#}"))?;
        let wrap_pg_tx = after.dialect == Dialect::Postgres && plan.statements.len() > 1;
        // Multi-statement PostgreSQL plans execute atomically inside BEGIN/COMMIT.
        // Refuse if a user transaction is already open so our COMMIT cannot commit
        // their work prematurely; single-statement DDL is already atomic in PostgreSQL.
        if wrap_pg_tx && session.in_transaction(database.as_deref()).await {
            return Err(
                "Commit or roll back the current transaction before applying table designer changes."
                    .to_string(),
            );
        }
        run_bg(async move {
            if plan.statements.is_empty() {
                return Ok(plan);
            }
            let script = if wrap_pg_tx {
                format!("BEGIN;\n{}\nCOMMIT;", plan.statements.join("\n"))
            } else {
                plan.statements.join("\n")
            };
            let start = Instant::now();
            let res = session
                .execute_sql(database.as_deref(), &script)
                .await
                .map_err(|e| format!("{e:#}"));
            record_command_log(
                &connection_id,
                &conn_name,
                database,
                dialect,
                "schema",
                &script,
                start.elapsed().as_millis() as u64,
                None,
                res.as_ref().err().cloned(),
            );
            invalidate_connection_meta_cache(&connection_id);
            res?;
            Ok(plan)
        })
        .await
    }
}
