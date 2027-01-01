//! Dialect-aware SQL statement splitting, formatting, risk classification, and completion bridge.

use navidog_core::Dialect;
use navidog_sql::{
    CompletionCatalog, CompletionItem, SqlRiskClassification, SqlStatement, classify_sql_risk,
    complete_sql, format_sql, split_statements, statement_at_offset,
};
use nsh_core::prelude::*;

/// Dialect-aware SQL statement splitting, formatting, and context-aware completion.
#[module]
pub struct NavidogSql;

#[module]
impl NavidogSql {
    /// Splits a SQL script into individual statements with byte offsets.
    pub fn split_statements(dialect: Dialect, sql: String) -> Result<Vec<SqlStatement>, String> {
        Ok(split_statements(dialect, &sql).into_iter().collect())
    }

    /// Returns the statement enclosing `offset`, or `null` if none.
    pub fn statement_at_offset(
        dialect: Dialect,
        sql: String,
        offset: u32,
    ) -> Result<Option<SqlStatement>, String> {
        Ok(statement_at_offset(dialect, &sql, offset as usize))
    }

    /// Formats a SQL script with normalized keyword casing and clause line breaks.
    pub fn format(dialect: Dialect, sql: String) -> Result<String, String> {
        Ok(format_sql(dialect, &sql))
    }

    /// Computes context-aware SQL completion candidates at `offset`.
    pub fn complete(
        dialect: Dialect,
        sql: String,
        offset: u32,
        catalog: CompletionCatalog,
    ) -> Result<Vec<CompletionItem>, String> {
        Ok(complete_sql(dialect, &sql, offset as usize, &catalog)
            .into_iter()
            .collect())
    }

    /// Classifies the execution risk level (`read-only`, `dml-write`, `ddl`, `destructive`) of SQL statements.
    pub fn classify_risk(dialect: Dialect, sql: String) -> Result<SqlRiskClassification, String> {
        Ok(classify_sql_risk(dialect, &sql))
    }
}
