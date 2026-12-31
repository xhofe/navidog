use std::collections::HashMap;

use anyhow::{Result, bail};
use navidog_core::Dialect;
use navidog_db::{
    CheckConstraintInfo, ColumnInfo, ForeignKeyInfo, IndexInfo, TableMetadata, TriggerInfo,
    quote_ident, quote_table,
};

use crate::create::build_create_table_sql;
use crate::dialects::{diff_mysql, diff_postgres, diff_sqlite};
use crate::format::{
    format_check_clause, format_create_index_sql, format_create_trigger_sql, format_fk_clause,
    include_clause, normalized_index_method,
};
use crate::types::{ColumnDraft, SchemaDiffPlan, TableDraft};

pub fn diff_table_draft(
    before: Option<&TableMetadata>,
    after: &TableDraft,
) -> Result<SchemaDiffPlan> {
    let Some(old) = before else {
        let statements = build_create_table_sql(after)?;
        return Ok(SchemaDiffPlan {
            statements,
            requires_rebuild: false,
            warnings: Vec::new(),
        });
    };

    match after.dialect {
        Dialect::Sqlite => diff_sqlite(old, after),
        Dialect::MySql | Dialect::MariaDb => diff_mysql(old, after),
        Dialect::Postgres => diff_postgres(old, after),
        Dialect::Redis => bail!("schema diffing is only supported for relational SQL databases"),
    }
}

/// Builds a map of `original_name -> new_name` for columns that were renamed.
pub(crate) fn column_rename_map(columns: &[ColumnDraft]) -> HashMap<&str, &str> {
    columns
        .iter()
        .filter_map(|c| {
            let orig = c.original_name.as_deref()?;
            (orig != c.name.as_str()).then_some((orig, c.name.as_str()))
        })
        .collect()
}

pub(crate) fn remap_column_list(cols: &[String], renames: &HashMap<&str, &str>) -> Vec<String> {
    cols.iter()
        .map(|c| {
            renames
                .get(c.as_str())
                .map(|&n| n.to_owned())
                .unwrap_or_else(|| c.clone())
        })
        .collect()
}

pub(crate) fn remap_indexes(
    indexes: &[IndexInfo],
    renames: &HashMap<&str, &str>,
) -> Vec<IndexInfo> {
    indexes
        .iter()
        .map(|ix| {
            let mut copy = ix.clone();
            copy.columns = remap_column_list(&ix.columns, renames);
            copy.include_columns = remap_column_list(&ix.include_columns, renames);
            copy
        })
        .collect()
}

pub(crate) fn remap_fks(
    fks: &[ForeignKeyInfo],
    renames: &HashMap<&str, &str>,
) -> Vec<ForeignKeyInfo> {
    fks.iter()
        .map(|fk| {
            let mut copy = fk.clone();
            copy.columns = remap_column_list(&fk.columns, renames);
            copy
        })
        .collect()
}

pub(crate) fn diff_indexes(
    dialect: Dialect,
    schema: Option<&str>,
    table: &str,
    old: &[IndexInfo],
    new: &[IndexInfo],
    out: &mut Vec<String>,
) {
    let target = quote_table(dialect, schema, table);
    let is_autoindex =
        |idx: &IndexInfo| dialect == Dialect::Sqlite && idx.name.starts_with("sqlite_autoindex_");
    let same_index = |a: &IndexInfo, b: &IndexInfo| {
        a.name == b.name
            && a.columns == b.columns
            && a.unique == b.unique
            && normalized_index_method(a.method.as_deref())
                == normalized_index_method(b.method.as_deref())
            && a.predicate == b.predicate
            && a.constraint_name == b.constraint_name
            && a.include_columns == b.include_columns
    };
    for idx in old.iter().filter(|i| !i.primary && !is_autoindex(i)) {
        let unchanged = new.iter().any(|n| same_index(idx, n));
        if !unchanged {
            // An index backing a constraint cannot be dropped directly.
            if dialect == Dialect::Postgres {
                if let Some(cname) = idx
                    .constraint_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    out.push(format!(
                        "ALTER TABLE {target}\n  DROP CONSTRAINT {};",
                        quote_ident(dialect, cname)
                    ));
                    continue;
                }
            }
            match dialect {
                Dialect::MySql | Dialect::MariaDb => {
                    out.push(format!(
                        "DROP INDEX {} ON {target};",
                        quote_ident(dialect, &idx.name)
                    ));
                }
                Dialect::Postgres | Dialect::Sqlite | Dialect::Redis => {
                    out.push(format!(
                        "DROP INDEX IF EXISTS {};",
                        quote_table(dialect, schema, &idx.name)
                    ));
                }
            }
        }
    }

    for idx in new
        .iter()
        .filter(|i| !i.primary && !is_autoindex(i) && !i.columns.is_empty())
    {
        let unchanged = old.iter().any(|o| same_index(o, idx));
        if !unchanged {
            if dialect == Dialect::Postgres {
                if let Some(cname) = idx
                    .constraint_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    let cols = idx
                        .columns
                        .iter()
                        .map(|c| quote_ident(dialect, c))
                        .collect::<Vec<_>>()
                        .join(", ");
                    let unique = if idx.unique { "UNIQUE " } else { "" };
                    let include = include_clause(dialect, idx);
                    out.push(format!(
                        "ALTER TABLE {target}\n  ADD CONSTRAINT {} {unique}({cols}){include};",
                        quote_ident(dialect, cname)
                    ));
                    continue;
                }
            }
            if let Some(sql) = format_create_index_sql(dialect, schema, table, idx) {
                out.push(sql);
            }
        }
    }
}

pub(crate) fn diff_foreign_keys(
    dialect: Dialect,
    target: &str,
    old: &[ForeignKeyInfo],
    new: &[ForeignKeyInfo],
    out: &mut Vec<String>,
) {
    for fk in old {
        if !new.contains(fk) && !fk.name.trim().is_empty() {
            match dialect {
                Dialect::MySql | Dialect::MariaDb => {
                    out.push(format!(
                        "ALTER TABLE {target}\n  DROP FOREIGN KEY {};",
                        quote_ident(dialect, &fk.name)
                    ));
                }
                Dialect::Postgres => {
                    out.push(format!(
                        "ALTER TABLE {target}\n  DROP CONSTRAINT {};",
                        quote_ident(dialect, &fk.name)
                    ));
                }
                Dialect::Sqlite | Dialect::Redis => {}
            }
        }
    }

    for fk in new {
        if !old.contains(fk) {
            if let Some(clause) = format_fk_clause(dialect, fk) {
                out.push(format!("ALTER TABLE {target}\n  ADD {clause};"));
            }
        }
    }
}

pub(crate) fn diff_triggers(
    dialect: Dialect,
    schema: Option<&str>,
    table: &str,
    old: &[TriggerInfo],
    new: &[TriggerInfo],
    out: &mut Vec<String>,
) {
    let target = quote_table(dialect, schema, table);
    for trig in old {
        if !new.contains(trig) && !trig.name.trim().is_empty() {
            match dialect {
                Dialect::Postgres => {
                    out.push(format!(
                        "DROP TRIGGER IF EXISTS {} ON {target};",
                        quote_ident(dialect, &trig.name)
                    ));
                }
                Dialect::MySql | Dialect::MariaDb | Dialect::Sqlite | Dialect::Redis => {
                    out.push(format!(
                        "DROP TRIGGER IF EXISTS {};",
                        quote_table(dialect, schema, &trig.name)
                    ));
                }
            }
        }
    }

    for trig in new {
        if !old.contains(trig) {
            if let Some(sql) = format_create_trigger_sql(dialect, schema, table, trig) {
                out.push(sql);
            }
        }
    }
}

pub(crate) fn diff_checks(
    dialect: Dialect,
    target: &str,
    old: &[CheckConstraintInfo],
    new: &[CheckConstraintInfo],
    columns_dropped: bool,
    out: &mut Vec<String>,
) {
    for chk in old {
        if !new.contains(chk) && !chk.name.trim().is_empty() {
            match dialect {
                Dialect::Postgres => {
                    let if_exists = if columns_dropped { "IF EXISTS " } else { "" };
                    out.push(format!(
                        "ALTER TABLE {target}\n  DROP CONSTRAINT {if_exists}{};",
                        quote_ident(dialect, &chk.name)
                    ));
                }
                Dialect::MySql => {
                    out.push(format!(
                        "ALTER TABLE {target}\n  DROP CHECK {};",
                        quote_ident(dialect, &chk.name)
                    ));
                }
                Dialect::MariaDb => {
                    out.push(format!(
                        "ALTER TABLE {target}\n  DROP CONSTRAINT {};",
                        quote_ident(dialect, &chk.name)
                    ));
                }
                Dialect::Sqlite | Dialect::Redis => {}
            }
        }
    }

    for chk in new {
        if !old.contains(chk) {
            if let Some(clause) = format_check_clause(dialect, chk) {
                out.push(format!("ALTER TABLE {target}\n  ADD {clause};"));
            }
        }
    }
}

pub(crate) fn primary_key_names(cols: &[ColumnInfo]) -> Vec<String> {
    cols.iter()
        .filter(|c| c.primary_key)
        .map(|c| c.name.clone())
        .collect()
}

pub(crate) fn draft_pk_names(cols: &[ColumnDraft]) -> Vec<String> {
    cols.iter()
        .filter(|c| c.primary_key)
        .map(|c| c.name.clone())
        .collect()
}
