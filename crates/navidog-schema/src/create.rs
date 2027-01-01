use anyhow::{Result, bail};
use navidog_core::Dialect;
use navidog_db::{quote_ident, quote_string, quote_table};

use crate::format::{
    format_check_clause, format_column_def, format_create_index_sql, format_create_trigger_sql,
    format_fk_clause, include_clause,
};
use crate::types::{ColumnDraft, TableDraft};

pub fn build_create_table_sql(draft: &TableDraft) -> Result<Vec<String>> {
    if draft.dialect == Dialect::Redis {
        bail!("SQL table DDL is not supported for Redis connections");
    }
    if draft.name.trim().is_empty() {
        bail!("table name cannot be empty");
    }
    if draft.columns.is_empty() {
        bail!("table must have at least one column");
    }

    let d = draft.dialect;
    let sc = draft.schema.as_deref().or(draft.database.as_deref());
    let target = quote_table(d, sc, &draft.name);

    let pk_cols: Vec<&ColumnDraft> = draft.columns.iter().filter(|c| c.primary_key).collect();
    let inline_sqlite_pk = d == Dialect::Sqlite && pk_cols.len() == 1 && pk_cols[0].auto_increment;

    let mut body: Vec<String> = draft
        .columns
        .iter()
        .map(|c| format!("  {}", format_column_def(d, c, inline_sqlite_pk)))
        .collect();

    if !pk_cols.is_empty() && !inline_sqlite_pk {
        let cols = pk_cols
            .iter()
            .map(|c| quote_ident(d, &c.name))
            .collect::<Vec<_>>()
            .join(", ");
        if d == Dialect::Postgres {
            let pk_name = draft
                .primary_key_name
                .as_deref()
                .filter(|s| !s.trim().is_empty())
                .map(str::to_owned)
                .unwrap_or_else(|| format!("{}_pkey", draft.name));
            body.push(format!(
                "  CONSTRAINT {} PRIMARY KEY ({cols})",
                quote_ident(d, &pk_name)
            ));
        } else {
            body.push(format!("  PRIMARY KEY ({cols})"));
        }
    }

    for fk in &draft.foreign_keys {
        if let Some(clause) = format_fk_clause(d, fk) {
            body.push(format!("  {clause}"));
        }
    }

    for chk in &draft.checks {
        if let Some(clause) = format_check_clause(d, chk) {
            body.push(format!("  {clause}"));
        }
    }

    // Unique indexes backing a named constraint render as table constraints,
    // not standalone CREATE INDEX statements (dropping the index alone would
    // be rejected by PostgreSQL).
    for idx in &draft.indexes {
        if idx.primary || idx.columns.is_empty() {
            continue;
        }
        if let Some(cname) = idx
            .constraint_name
            .as_deref()
            .filter(|s| !s.trim().is_empty())
        {
            let cols = idx
                .columns
                .iter()
                .map(|c| quote_ident(d, c))
                .collect::<Vec<_>>()
                .join(", ");
            let unique = if idx.unique { "UNIQUE " } else { "" };
            let include = include_clause(d, idx);
            body.push(format!(
                "  CONSTRAINT {} {unique}({cols}){include}",
                quote_ident(d, cname)
            ));
        }
    }

    let mut create = format!("CREATE TABLE {target} (\n{}\n)", body.join(",\n"));
    if matches!(d, Dialect::MySql | Dialect::MariaDb) {
        if let Some(eng) = draft.engine.as_deref().filter(|s| !s.is_empty()) {
            create.push_str(&format!(" ENGINE={eng}"));
        }
        if let Some(cs) = draft.charset.as_deref().filter(|s| !s.is_empty()) {
            create.push_str(&format!(" DEFAULT CHARSET={cs}"));
        }
        if let Some(col) = draft.collation.as_deref().filter(|s| !s.is_empty()) {
            create.push_str(&format!(" COLLATE={col}"));
        }
        if let Some(comment) = draft.comment.as_deref().filter(|s| !s.is_empty()) {
            create.push_str(&format!(" COMMENT={}", quote_string(comment)));
        }
    }
    create.push(';');

    let mut statements = vec![create];

    if d == Dialect::Postgres {
        if let Some(owner) = draft
            .owner
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            statements.push(format!(
                "ALTER TABLE {target}\n  OWNER TO {};",
                quote_ident(d, owner)
            ));
        }
    }

    for idx in &draft.indexes {
        if idx
            .constraint_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_some()
        {
            continue;
        }
        if let Some(sql) = format_create_index_sql(d, sc, &draft.name, idx) {
            statements.push(sql);
        }
    }

    if d == Dialect::Postgres {
        for col in &draft.columns {
            if let Some(comment) = col.comment.as_deref().filter(|s| !s.is_empty()) {
                statements.push(format!(
                    "COMMENT ON COLUMN {target}.{} IS {};",
                    quote_ident(d, &col.name),
                    quote_string(comment)
                ));
            }
        }
        if let Some(comment) = draft.comment.as_deref().filter(|s| !s.is_empty()) {
            statements.push(format!(
                "COMMENT ON TABLE {target} IS {};",
                quote_string(comment)
            ));
        }
    }

    for trig in &draft.triggers {
        if let Some(sql) = format_create_trigger_sql(d, sc, &draft.name, trig) {
            statements.push(sql);
        }
    }

    Ok(statements)
}
