//! Lossless table draft model, guarded DDL diff generator, and safe transactional SQLite rebuilds.

mod create;
mod dialects;
mod diff;
mod format;
mod types;

pub use create::build_create_table_sql;
pub use diff::diff_table_draft;
pub use types::{ColumnDraft, SchemaDiffPlan, TableDraft};

#[cfg(test)]
mod tests;
