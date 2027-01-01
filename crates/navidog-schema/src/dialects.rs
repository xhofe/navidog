use std::collections::BTreeSet;

use anyhow::Result;
use navidog_core::Dialect;
use navidog_db::{
    ForeignKeyInfo, IndexInfo, TableMetadata, quote_ident, quote_string, quote_table,
};

use crate::create::build_create_table_sql;
use crate::diff::{
    column_rename_map, diff_checks, diff_foreign_keys, diff_indexes, diff_triggers, draft_pk_names,
    primary_key_names, remap_fks, remap_indexes,
};
use crate::format::{
    draft_type_key, effective_draft_pg_identity, format_column_def, format_create_index_sql,
    format_create_trigger_sql, format_pg_collation_ref, format_type_ref, info_type_key,
    mysql_type_supports_charset, normalize_pg_identity, pg_identity_clause,
    pg_set_generated_clause,
};
use crate::types::{SchemaDiffPlan, TableDraft};

pub(crate) fn diff_sqlite(old: &TableMetadata, after: &TableDraft) -> Result<SchemaDiffPlan> {
    let sc = after.schema.as_deref().or(old.schema.as_deref());
    let target = quote_table(Dialect::Sqlite, sc, &old.name);
    let renames = column_rename_map(&after.columns);

    // Check if every change is expressible via lightweight ALTER TABLE or needs full rebuild.
    let old_pk = primary_key_names(&old.columns);
    let new_pk_mapped: Vec<String> = after
        .columns
        .iter()
        .filter(|c| c.primary_key)
        .map(|c| c.original_name.clone().unwrap_or_else(|| c.name.clone()))
        .collect();
    let remapped_fks = remap_fks(&old.foreign_keys, &renames);
    let mut needs_rebuild =
        remapped_fks != after.foreign_keys || old.checks != after.checks || old_pk != new_pk_mapped;

    if !needs_rebuild {
        for col in &after.columns {
            if let Some(orig) = &col.original_name {
                if let Some(old_col) = old.columns.iter().find(|c| &c.name == orig) {
                    if info_type_key(old_col) != draft_type_key(col)
                        || old_col.nullable != col.nullable
                        || old_col.default_value != col.default_value
                        || old_col.auto_increment != col.auto_increment
                    {
                        needs_rebuild = true;
                        break;
                    }
                }
            }
        }
    }

    if needs_rebuild {
        return build_sqlite_rebuild_plan(old, after);
    }

    let mut statements = Vec::new();
    let mut warnings = Vec::new();

    if old.name != after.name {
        statements.push(format!(
            "ALTER TABLE {target}\n  RENAME TO {};",
            quote_ident(Dialect::Sqlite, &after.name)
        ));
    }

    let active_target = quote_table(Dialect::Sqlite, sc, &after.name);
    let kept_originals: BTreeSet<String> = after
        .columns
        .iter()
        .filter_map(|c| c.original_name.clone())
        .collect();

    for old_col in &old.columns {
        if !kept_originals.contains(&old_col.name) {
            statements.push(format!(
                "ALTER TABLE {active_target}\n  DROP COLUMN {};",
                quote_ident(Dialect::Sqlite, &old_col.name)
            ));
            warnings.push(format!(
                "Dropping column '{}' removes its data.",
                old_col.name
            ));
        }
    }

    for col in &after.columns {
        match &col.original_name {
            Some(orig) if orig != &col.name => {
                statements.push(format!(
                    "ALTER TABLE {active_target}\n  RENAME COLUMN {} TO {};",
                    quote_ident(Dialect::Sqlite, orig),
                    quote_ident(Dialect::Sqlite, &col.name)
                ));
            }
            None => {
                statements.push(format!(
                    "ALTER TABLE {active_target}\n  ADD COLUMN {};",
                    format_column_def(Dialect::Sqlite, col, false)
                ));
            }
            _ => {}
        }
    }

    let remapped_indexes = remap_indexes(&old.indexes, &renames);
    diff_indexes(
        Dialect::Sqlite,
        sc,
        &after.name,
        &remapped_indexes,
        &after.indexes,
        &mut statements,
    );
    diff_triggers(
        Dialect::Sqlite,
        sc,
        &after.name,
        &old.triggers,
        &after.triggers,
        &mut statements,
    );

    Ok(SchemaDiffPlan {
        statements,
        requires_rebuild: false,
        warnings,
    })
}

/// Safe transactional SQLite table rebuild preserving data, indexes, triggers, and FKs.
pub(crate) fn build_sqlite_rebuild_plan(
    old: &TableMetadata,
    after: &TableDraft,
) -> Result<SchemaDiffPlan> {
    let sc = after.schema.as_deref().or(old.schema.as_deref());
    let temp_name = format!("__navidog_rebuild_{}", after.name);
    let old_target = quote_table(Dialect::Sqlite, sc, &old.name);
    let temp_target = quote_table(Dialect::Sqlite, sc, &temp_name);

    let mut temp_draft = after.clone();
    temp_draft.name = temp_name.clone();
    temp_draft.indexes.clear();
    temp_draft.triggers.clear();
    let create_temp = build_create_table_sql(&temp_draft)?;

    // Map columns that exist in both old and new schemas for lossless data copy.
    let mut dst_cols = Vec::new();
    let mut src_cols = Vec::new();
    for col in &after.columns {
        let source_name = col
            .original_name
            .as_deref()
            .filter(|orig| old.columns.iter().any(|c| c.name == *orig))
            .or_else(|| {
                old.columns
                    .iter()
                    .find(|c| c.name == col.name)
                    .map(|c| c.name.as_str())
            });
        if let Some(src) = source_name {
            dst_cols.push(quote_ident(Dialect::Sqlite, &col.name));
            src_cols.push(quote_ident(Dialect::Sqlite, src));
        }
    }

    let mut statements = vec![
        "PRAGMA foreign_keys = OFF;".to_owned(),
        "BEGIN TRANSACTION;".to_owned(),
    ];
    statements.extend(create_temp);

    if !dst_cols.is_empty() {
        statements.push(format!(
            "INSERT INTO {temp_target} ({}) SELECT {} FROM {old_target};",
            dst_cols.join(", "),
            src_cols.join(", ")
        ));
    }

    statements.push(format!("DROP TABLE {old_target};"));
    statements.push(format!(
        "ALTER TABLE {temp_target}\n  RENAME TO {};",
        quote_ident(Dialect::Sqlite, &after.name)
    ));

    for idx in &after.indexes {
        if let Some(sql) = format_create_index_sql(Dialect::Sqlite, sc, &after.name, idx) {
            statements.push(sql);
        }
    }

    for trig in &after.triggers {
        if let Some(sql) = format_create_trigger_sql(Dialect::Sqlite, sc, &after.name, trig) {
            statements.push(sql);
        }
    }

    statements.push("COMMIT;".to_owned());
    statements.push("PRAGMA foreign_keys = ON;".to_owned());
    statements.push("PRAGMA foreign_key_check;".to_owned());

    Ok(SchemaDiffPlan {
        statements,
        requires_rebuild: true,
        warnings: vec![
            "SQLite requires a transactional table rebuild to apply structural column or constraint changes."
                .to_owned(),
        ],
    })
}

pub(crate) fn diff_mysql(old: &TableMetadata, after: &TableDraft) -> Result<SchemaDiffPlan> {
    let d = after.dialect;
    let sc = after
        .schema
        .as_deref()
        .or(after.database.as_deref())
        .or(old.schema.as_deref());
    let mut statements = Vec::new();
    let mut warnings = Vec::new();

    if old.name != after.name {
        statements.push(format!(
            "RENAME TABLE {} TO {};",
            quote_table(d, sc, &old.name),
            quote_table(d, sc, &after.name)
        ));
    }

    let target = quote_table(d, sc, &after.name);
    let kept: BTreeSet<String> = after
        .columns
        .iter()
        .filter_map(|c| c.original_name.clone())
        .collect();

    for old_col in &old.columns {
        if !kept.contains(&old_col.name) {
            statements.push(format!(
                "ALTER TABLE {target}\n  DROP COLUMN {};",
                quote_ident(d, &old_col.name)
            ));
            warnings.push(format!(
                "Dropping column '{}' removes its data.",
                old_col.name
            ));
        }
    }

    for col in &after.columns {
        match &col.original_name {
            None => {
                statements.push(format!(
                    "ALTER TABLE {target}\n  ADD COLUMN {};",
                    format_column_def(d, col, false)
                ));
            }
            Some(orig) => {
                if let Some(old_col) = old.columns.iter().find(|c| &c.name == orig) {
                    let renamed = orig != &col.name;
                    let old_supports_cs =
                        mysql_type_supports_charset(&old_col.type_base, &old_col.data_type);
                    let new_supports_cs =
                        mysql_type_supports_charset(&col.type_base, &col.data_type);
                    let old_cs = old_supports_cs
                        .then_some(old_col.character_set.as_deref())
                        .flatten();
                    let new_cs = new_supports_cs
                        .then_some(col.character_set.as_deref())
                        .flatten();
                    let old_coll = old_supports_cs
                        .then_some(old_col.collation.as_deref())
                        .flatten();
                    let new_coll = new_supports_cs
                        .then_some(col.collation.as_deref())
                        .flatten();
                    let changed = renamed
                        || info_type_key(old_col) != draft_type_key(col)
                        || old_cs != new_cs
                        || old_coll != new_coll
                        || old_col.extra != col.extra
                        || old_col.nullable != col.nullable
                        || old_col.auto_increment != col.auto_increment
                        || old_col.default_value != col.default_value
                        || old_col.comment != col.comment;
                    if changed {
                        if renamed {
                            statements.push(format!(
                                "ALTER TABLE {target}\n  CHANGE COLUMN {} {};",
                                quote_ident(d, orig),
                                format_column_def(d, col, false)
                            ));
                        } else {
                            statements.push(format!(
                                "ALTER TABLE {target}\n  MODIFY COLUMN {};",
                                format_column_def(d, col, false)
                            ));
                        }
                    }
                }
            }
        }
    }

    let old_pk = primary_key_names(&old.columns);
    let new_pk_mapped: Vec<String> = after
        .columns
        .iter()
        .filter(|c| c.primary_key)
        .map(|c| c.original_name.clone().unwrap_or_else(|| c.name.clone()))
        .collect();
    if old_pk != new_pk_mapped {
        if !old_pk.is_empty() {
            statements.push(format!("ALTER TABLE {target}\n  DROP PRIMARY KEY;"));
        }
        let new_pk = draft_pk_names(&after.columns);
        if !new_pk.is_empty() {
            let cols = new_pk
                .iter()
                .map(|c| quote_ident(d, c))
                .collect::<Vec<_>>()
                .join(", ");
            statements.push(format!("ALTER TABLE {target}\n  ADD PRIMARY KEY ({cols});"));
        }
    }

    let renames = column_rename_map(&after.columns);
    let remapped_indexes = remap_indexes(&old.indexes, &renames);
    let remapped_fks = remap_fks(&old.foreign_keys, &renames);

    diff_indexes(
        d,
        sc,
        &after.name,
        &remapped_indexes,
        &after.indexes,
        &mut statements,
    );
    diff_foreign_keys(
        d,
        &target,
        &remapped_fks,
        &after.foreign_keys,
        &mut statements,
    );
    diff_checks(
        d,
        &target,
        &old.checks,
        &after.checks,
        false,
        &mut statements,
    );
    diff_triggers(
        d,
        sc,
        &after.name,
        &old.triggers,
        &after.triggers,
        &mut statements,
    );

    if old.engine != after.engine {
        if let Some(eng) = after
            .engine
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            statements.push(format!("ALTER TABLE {target}\n  ENGINE = {eng};"));
        }
    }

    if old.charset != after.charset {
        if let Some(cs) = after
            .charset
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let col_clause = after
                .collation
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(|c| format!(" COLLATE = {c}"))
                .unwrap_or_default();
            statements.push(format!(
                "ALTER TABLE {target}\n  DEFAULT CHARACTER SET = {cs}{col_clause};"
            ));
        }
    } else if old.collation != after.collation {
        if let Some(collation) = after
            .collation
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            statements.push(format!("ALTER TABLE {target}\n  COLLATE = {collation};"));
        }
    }

    if old.comment != after.comment {
        let comment = after.comment.as_deref().unwrap_or("");
        statements.push(format!(
            "ALTER TABLE {target}\n  COMMENT = {};",
            quote_string(comment)
        ));
    }

    Ok(SchemaDiffPlan {
        statements,
        requires_rebuild: false,
        warnings,
    })
}

pub(crate) fn diff_postgres(old: &TableMetadata, after: &TableDraft) -> Result<SchemaDiffPlan> {
    let d = Dialect::Postgres;
    let sc = after
        .schema
        .as_deref()
        .or(old.schema.as_deref())
        .or(Some("public"));
    let mut statements = Vec::new();
    let mut warnings = Vec::new();

    if old.name != after.name {
        statements.push(format!(
            "ALTER TABLE {}\n  RENAME TO {};",
            quote_table(d, sc, &old.name),
            quote_ident(d, &after.name)
        ));
    }

    let target = quote_table(d, sc, &after.name);
    let kept: BTreeSet<String> = after
        .columns
        .iter()
        .filter_map(|c| c.original_name.clone())
        .collect();

    // PK membership is compared by column identity (original_name), so a
    // rename-only edit does not drop/recreate the constraint. The drop goes
    // first: it must precede DROP COLUMN of a former key column (which would
    // remove the constraint implicitly) and DROP NOT NULL on a former key
    // column (which the constraint still forbids).
    let old_pk = primary_key_names(&old.columns);
    let new_pk_mapped: Vec<String> = after
        .columns
        .iter()
        .filter(|c| c.primary_key)
        .map(|c| c.original_name.clone().unwrap_or_else(|| c.name.clone()))
        .collect();
    let pk_changed = old_pk != new_pk_mapped;
    let old_pk_name = old
        .primary_key_name
        .clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("{}_pkey", old.name));
    if pk_changed && !old_pk.is_empty() {
        statements.push(format!(
            "ALTER TABLE {target}\n  DROP CONSTRAINT {};",
            quote_ident(d, &old_pk_name)
        ));
    }

    let dropped_cols: BTreeSet<&str> = old
        .columns
        .iter()
        .filter(|c| !kept.contains(&c.name))
        .map(|c| c.name.as_str())
        .collect();

    for old_col in &old.columns {
        if !kept.contains(&old_col.name) {
            statements.push(format!(
                "ALTER TABLE {target}\n  DROP COLUMN {};",
                quote_ident(d, &old_col.name)
            ));
            warnings.push(format!(
                "Dropping column '{}' removes its data.",
                old_col.name
            ));
        }
    }

    for col in &after.columns {
        match &col.original_name {
            None => {
                statements.push(format!(
                    "ALTER TABLE {target}\n  ADD COLUMN {};",
                    format_column_def(d, col, false)
                ));
            }
            Some(orig) => {
                if let Some(old_col) = old.columns.iter().find(|c| &c.name == orig) {
                    if orig != &col.name {
                        statements.push(format!(
                            "ALTER TABLE {target}\n  RENAME COLUMN {} TO {};",
                            quote_ident(d, orig),
                            quote_ident(d, &col.name)
                        ));
                    }
                    let col_q = quote_ident(d, &col.name);
                    let old_coll = old_col
                        .collation
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("default"));
                    let new_coll = col
                        .collation
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("default"));
                    if info_type_key(old_col) != draft_type_key(col) || old_coll != new_coll {
                        let collate_clause = match new_coll {
                            Some(c) => format!(" COLLATE {}", format_pg_collation_ref(c)),
                            None if old_coll.is_some() => " COLLATE \"default\"".to_owned(),
                            None => String::new(),
                        };
                        statements.push(format!(
                            "ALTER TABLE {target}\n  ALTER COLUMN {col_q} TYPE {}{collate_clause};",
                            format_type_ref(d, col)
                        ));
                    }

                    let old_identity = normalize_pg_identity(old_col.identity_kind.as_deref());
                    let new_identity = effective_draft_pg_identity(col);
                    let old_default = old_col
                        .default_value
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    // PostgreSQL rejects DEFAULT alongside IDENTITY.
                    let new_default = if new_identity.is_some() {
                        None
                    } else {
                        col.default_value
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                    };

                    // Order DROP DEFAULT before ADD GENERATED, and DROP IDENTITY before SET DEFAULT.
                    let default_changed = old_default != new_default;
                    if default_changed && old_default.is_some() && new_default.is_none() {
                        statements.push(format!(
                            "ALTER TABLE {target}\n  ALTER COLUMN {col_q} DROP DEFAULT;"
                        ));
                    }

                    if old_identity != new_identity {
                        match (old_identity, new_identity) {
                            (Some(_), None) => {
                                statements.push(format!(
                                    "ALTER TABLE {target}\n  ALTER COLUMN {col_q} DROP IDENTITY;"
                                ));
                            }
                            (Some(_), Some(next_kind)) => {
                                if let Some(clause) = pg_set_generated_clause(next_kind) {
                                    statements.push(format!(
                                        "ALTER TABLE {target}\n  ALTER COLUMN {col_q} {clause};"
                                    ));
                                }
                            }
                            (None, Some(next_kind)) => {
                                if let Some(clause) = pg_identity_clause(next_kind) {
                                    statements.push(format!(
                                        "ALTER TABLE {target}\n  ALTER COLUMN {col_q} ADD {clause};"
                                    ));
                                }
                            }
                            (None, None) => {}
                        }
                    }

                    if default_changed {
                        if let Some(def) = new_default {
                            statements.push(format!(
                                "ALTER TABLE {target}\n  ALTER COLUMN {col_q} SET DEFAULT {def};"
                            ));
                        }
                    }

                    if old_col.nullable != col.nullable {
                        let action = if col.nullable {
                            "DROP NOT NULL"
                        } else {
                            "SET NOT NULL"
                        };
                        statements.push(format!(
                            "ALTER TABLE {target}\n  ALTER COLUMN {col_q} {action};"
                        ));
                    }

                    if old_col.comment != col.comment {
                        let cmt = col
                            .comment
                            .as_deref()
                            .filter(|s| !s.is_empty())
                            .map(quote_string)
                            .unwrap_or_else(|| "NULL".to_owned());
                        statements.push(format!("COMMENT ON COLUMN {target}.{col_q} IS {cmt};"));
                    }
                }
            }
        }
    }

    let renames = column_rename_map(&after.columns);

    // Constraint-backed indexes and foreign keys on dropped columns disappear
    // with DROP COLUMN above; emitting DROP CONSTRAINT for them would fail.
    // Remap surviving references through `renames` so renaming a column does
    // not spuriously drop and recreate its indexes or foreign keys.
    let surviving_indexes: Vec<IndexInfo> = old
        .indexes
        .iter()
        .filter(|ix| {
            let constraint_backed = ix
                .constraint_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .is_some();
            !(constraint_backed && ix.columns.iter().any(|c| dropped_cols.contains(c.as_str())))
        })
        .cloned()
        .collect();
    let old_indexes = remap_indexes(&surviving_indexes, &renames);

    let surviving_fks: Vec<ForeignKeyInfo> = old
        .foreign_keys
        .iter()
        .filter(|fk| !fk.columns.iter().any(|c| dropped_cols.contains(c.as_str())))
        .cloned()
        .collect();
    let old_fks = remap_fks(&surviving_fks, &renames);

    diff_indexes(
        d,
        sc,
        &after.name,
        &old_indexes,
        &after.indexes,
        &mut statements,
    );
    diff_foreign_keys(d, &target, &old_fks, &after.foreign_keys, &mut statements);
    diff_checks(
        d,
        &target,
        &old.checks,
        &after.checks,
        !dropped_cols.is_empty(),
        &mut statements,
    );
    diff_triggers(
        d,
        sc,
        &after.name,
        &old.triggers,
        &after.triggers,
        &mut statements,
    );

    if pk_changed {
        let new_pk = draft_pk_names(&after.columns);
        if !new_pk.is_empty() {
            let name = after
                .primary_key_name
                .clone()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| format!("{}_pkey", after.name));
            let cols = new_pk
                .iter()
                .map(|c| quote_ident(d, c))
                .collect::<Vec<_>>()
                .join(", ");
            statements.push(format!(
                "ALTER TABLE {target}\n  ADD CONSTRAINT {} PRIMARY KEY ({cols});",
                quote_ident(d, &name)
            ));
        }
    }

    if old.owner != after.owner {
        if let Some(owner) = after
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

    if old.comment != after.comment {
        let cmt = after
            .comment
            .as_deref()
            .filter(|s| !s.is_empty())
            .map(quote_string)
            .unwrap_or_else(|| "NULL".to_owned());
        statements.push(format!("COMMENT ON TABLE {target} IS {cmt};"));
    }

    Ok(SchemaDiffPlan {
        statements,
        requires_rebuild: false,
        warnings,
    })
}
