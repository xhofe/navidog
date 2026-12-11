use std::collections::BTreeSet;

use anyhow::{Result, bail};
use navidog_core::Dialect;
use navidog_db::{
    CheckConstraintInfo, ColumnInfo, ForeignKeyInfo, IndexInfo, TableMetadata, TriggerInfo,
    quote_ident, quote_string, quote_table,
};
use serde::{Deserialize, Serialize};

/// Editable column specification inside the Table Designer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColumnDraft {
    /// Original column name when modifying an existing table (tracks renames).
    pub original_name: Option<String>,
    pub name: String,
    pub data_type: String,
    /// Structured type parts (see `ColumnInfo`); empty base falls back to `data_type`.
    #[serde(default)]
    pub type_base: String,
    #[serde(default)]
    pub type_schema: Option<String>,
    #[serde(default)]
    pub type_length: Option<i32>,
    #[serde(default)]
    pub type_scale: Option<i32>,
    #[serde(default)]
    pub type_suffix: Option<String>,
    #[serde(default)]
    pub identity_kind: Option<String>,
    pub nullable: bool,
    pub primary_key: bool,
    pub auto_increment: bool,
    pub default_value: Option<String>,
    pub comment: Option<String>,
}

impl From<&ColumnInfo> for ColumnDraft {
    fn from(c: &ColumnInfo) -> Self {
        Self {
            original_name: Some(c.name.clone()),
            name: c.name.clone(),
            data_type: c.data_type.clone(),
            type_base: c.type_base.clone(),
            type_schema: c.type_schema.clone(),
            type_length: c.type_length,
            type_scale: c.type_scale,
            type_suffix: c.type_suffix.clone(),
            identity_kind: c.identity_kind.clone(),
            nullable: c.nullable,
            primary_key: c.primary_key,
            auto_increment: c.auto_increment,
            default_value: c.default_value.clone(),
            comment: c.comment.clone(),
        }
    }
}

/// Complete editable table draft for creating or altering a table.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TableDraft {
    pub dialect: Dialect,
    pub database: Option<String>,
    pub schema: Option<String>,
    pub name: String,
    pub engine: Option<String>,
    pub charset: Option<String>,
    pub collation: Option<String>,
    pub comment: Option<String>,
    #[serde(default)]
    pub primary_key_name: Option<String>,
    pub columns: Vec<ColumnDraft>,
    pub indexes: Vec<IndexInfo>,
    pub foreign_keys: Vec<ForeignKeyInfo>,
    pub checks: Vec<CheckConstraintInfo>,
    pub triggers: Vec<TriggerInfo>,
}

impl TableDraft {
    pub fn from_metadata(meta: &TableMetadata) -> Self {
        Self {
            dialect: meta.dialect,
            database: meta.database.clone(),
            schema: meta.schema.clone(),
            name: meta.name.clone(),
            engine: meta.engine.clone(),
            charset: meta.charset.clone(),
            collation: meta.collation.clone(),
            comment: meta.comment.clone(),
            primary_key_name: meta.primary_key_name.clone(),
            columns: meta.columns.iter().map(ColumnDraft::from).collect(),
            indexes: meta.indexes.clone(),
            foreign_keys: meta.foreign_keys.clone(),
            checks: meta.checks.clone(),
            triggers: meta.triggers.clone(),
        }
    }
}

/// Result of diffing a [`TableDraft`] against existing [`TableMetadata`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SchemaDiffPlan {
    pub statements: Vec<String>,
    pub requires_rebuild: bool,
    pub warnings: Vec<String>,
}

/// Renders a column type from its structured parts. Bases that already carry
/// args/schema/array markers (MySQL `enum('a','b')`, PG `text[]`) pass through.
fn format_type_ref(dialect: Dialect, col: &ColumnDraft) -> String {
    let base = col.type_base.trim();
    if base.is_empty() {
        let dt = col.data_type.trim();
        return if dt.is_empty() { "TEXT".to_owned() } else { dt.to_owned() };
    }
    let with_suffix = |text: String| match col.type_suffix.as_deref().filter(|s| !s.trim().is_empty()) {
        Some(s) => format!("{text} {s}"),
        None => text,
    };
    let with_args = |head: &str| match (col.type_length, col.type_scale) {
        (Some(l), Some(s)) => format!("{head}({l},{s})"),
        (Some(l), None) => format!("{head}({l})"),
        _ => head.to_owned(),
    };
    // A schema-qualified base is a catalog identifier pair first — quote both
    // parts even when the name itself contains characters like `(`.
    if let Some(s) = col.type_schema.as_deref().filter(|s| !s.is_empty()) {
        let (name, array_suffix) = match base.find('[') {
            Some(i) => (&base[..i], &base[i..]),
            None => (base, ""),
        };
        let head = format!("{}.{}", quote_ident(dialect, s), quote_ident(dialect, name));
        return with_suffix(format!("{}{}", with_args(&head), array_suffix));
    }
    // Pre-rendered spellings (MySQL `enum('a','b')`, PG arrays/intervals) pass through.
    if base.contains('(') || base.contains('[') {
        return with_suffix(base.to_owned());
    }
    with_suffix(with_args(base))
}

/// Normalized comparison key for a column type: structured parts when present,
/// otherwise the raw spelling. Both sides go through the same rendering so
/// alias drift (e.g. `int8` vs a legacy `bigint` string) cannot false-positive
/// when drivers populate the structured fields.
/// Lowercases and collapses whitespace runs only outside quoted contents
/// (single-quoted literals and double-quoted identifiers), so
/// `enum('a  b','c')` vs `enum('a b','c')` and `"size  code"` vs
/// `"size code"` stay distinct.
fn normalize_type_key(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let chars: Vec<char> = raw.chars().collect();
    let mut in_single = false;
    let mut in_double = false;
    let mut pending_space = false;
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if in_single || in_double {
            out.push(c);
            let quote = if in_single { '\'' } else { '"' };
            if c == quote {
                if i + 1 < chars.len() && chars[i + 1] == quote {
                    out.push(chars[i + 1]);
                    i += 2;
                    continue;
                }
                in_single = false;
                in_double = false;
            }
            i += 1;
            continue;
        }
        if c == '\'' || c == '"' {
            if pending_space && !out.is_empty() {
                out.push(' ');
            }
            pending_space = false;
            if c == '\'' {
                in_single = true;
            } else {
                in_double = true;
            }
            out.push(c);
        } else if c.is_whitespace() {
            pending_space = true;
        } else {
            if pending_space && !out.is_empty() {
                out.push(' ');
            }
            pending_space = false;
            out.push(c.to_ascii_lowercase());
        }
        i += 1;
    }
    out
}

fn type_key(
    base: &str,
    schema: Option<&str>,
    length: Option<i32>,
    scale: Option<i32>,
    suffix: Option<&str>,
    fallback: &str,
) -> String {
    let raw = if base.trim().is_empty() {
        fallback.trim().to_owned()
    } else {
        navidog_db::join_type_text(base.trim(), schema, length, scale, suffix)
    };
    normalize_type_key(&raw)
}

fn draft_type_key(col: &ColumnDraft) -> String {
    type_key(
        &col.type_base,
        col.type_schema.as_deref(),
        col.type_length,
        col.type_scale,
        col.type_suffix.as_deref(),
        &col.data_type,
    )
}

fn info_type_key(col: &ColumnInfo) -> String {
    type_key(
        &col.type_base,
        col.type_schema.as_deref(),
        col.type_length,
        col.type_scale,
        col.type_suffix.as_deref(),
        &col.data_type,
    )
}

fn include_clause(dialect: Dialect, idx: &IndexInfo) -> String {
    if idx.include_columns.is_empty() {
        return String::new();
    }
    let cols = idx
        .include_columns
        .iter()
        .map(|c| quote_ident(dialect, c))
        .collect::<Vec<_>>()
        .join(", ");
    format!(" INCLUDE ({cols})")
}

fn pg_identity_clause(kind: &str) -> Option<&'static str> {
    match kind.trim().to_ascii_lowercase().as_str() {
        "always" => Some("GENERATED ALWAYS AS IDENTITY"),
        "by default" => Some("GENERATED BY DEFAULT AS IDENTITY"),
        _ => None,
    }
}

fn format_column_def(dialect: Dialect, col: &ColumnDraft, inline_pk: bool) -> String {
    let mut parts = vec![quote_ident(dialect, &col.name), format_type_ref(dialect, col)];

    if dialect == Dialect::Postgres {
        if let Some(kind) = col.identity_kind.as_deref() {
            if let Some(clause) = pg_identity_clause(kind) {
                parts.push(clause.to_owned());
            }
        }
    }

    if inline_pk && col.primary_key {
        parts.push("PRIMARY KEY".to_owned());
        if col.auto_increment && dialect == Dialect::Sqlite {
            parts.push("AUTOINCREMENT".to_owned());
        }
    }

    if !col.nullable && !(inline_pk && col.primary_key && dialect == Dialect::Sqlite) {
        parts.push("NOT NULL".to_owned());
    }

    if col.auto_increment && matches!(dialect, Dialect::MySql | Dialect::MariaDb) {
        parts.push("AUTO_INCREMENT".to_owned());
    }

    if let Some(def) = col.default_value.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        parts.push(format!("DEFAULT {def}"));
    }

    if matches!(dialect, Dialect::MySql | Dialect::MariaDb) {
        if let Some(comment) = col.comment.as_deref().filter(|s| !s.is_empty()) {
            parts.push(format!("COMMENT {}", quote_string(comment)));
        }
    }

    parts.join(" ")
}

/// Builds complete `CREATE TABLE`, index, comment, and trigger DDL for a new table draft.
pub fn build_create_table_sql(draft: &TableDraft) -> Result<Vec<String>> {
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
    let inline_sqlite_pk =
        d == Dialect::Sqlite && pk_cols.len() == 1 && pk_cols[0].auto_increment;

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
        if fk.columns.is_empty() || fk.ref_table.is_empty() || fk.ref_columns.is_empty() {
            continue;
        }
        let cols = fk
            .columns
            .iter()
            .map(|c| quote_ident(d, c))
            .collect::<Vec<_>>()
            .join(", ");
        let ref_cols = fk
            .ref_columns
            .iter()
            .map(|c| quote_ident(d, c))
            .collect::<Vec<_>>()
            .join(", ");
        let ref_tbl = quote_table(d, fk.ref_schema.as_deref(), &fk.ref_table);
        let mut clause = if fk.name.is_empty() {
            format!("  FOREIGN KEY ({cols}) REFERENCES {ref_tbl} ({ref_cols})")
        } else {
            format!(
                "  CONSTRAINT {} FOREIGN KEY ({cols}) REFERENCES {ref_tbl} ({ref_cols})",
                quote_ident(d, &fk.name)
            )
        };
        if let Some(del) = fk.on_delete.as_deref().filter(|s| !s.is_empty()) {
            clause.push_str(&format!(" ON DELETE {del}"));
        }
        if let Some(u) = fk.on_update.as_deref().filter(|s| !s.is_empty()) {
            clause.push_str(&format!(" ON UPDATE {u}"));
        }
        body.push(clause);
    }

    for chk in &draft.checks {
        if chk.expression.trim().is_empty() {
            continue;
        }
        let expr = chk.expression.trim();
        let clause = if expr.to_ascii_uppercase().starts_with("CHECK") {
            if chk.name.is_empty() {
                format!("  {expr}")
            } else {
                format!("  CONSTRAINT {} {expr}", quote_ident(d, &chk.name))
            }
        } else if chk.name.is_empty() {
            format!("  CHECK ({expr})")
        } else {
            format!("  CONSTRAINT {} CHECK ({expr})", quote_ident(d, &chk.name))
        };
        body.push(clause);
    }

    // Unique indexes backing a named constraint render as table constraints,
    // not standalone CREATE INDEX statements (dropping the index alone would
    // be rejected by PostgreSQL).
    for idx in &draft.indexes {
        if idx.primary || idx.columns.is_empty() {
            continue;
        }
        if let Some(cname) = idx.constraint_name.as_deref().filter(|s| !s.trim().is_empty()) {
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

    for idx in &draft.indexes {
        if idx.primary || idx.columns.is_empty() || idx.name.is_empty() {
            continue;
        }
        let unique = if idx.unique { "UNIQUE " } else { "" };
        let cols = idx
            .columns
            .iter()
            .map(|c| quote_ident(d, c))
            .collect::<Vec<_>>()
            .join(", ");
        if idx
            .constraint_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_some()
        {
            continue;
        }
        let (idx_name, on_target) = if d == Dialect::Sqlite {
            (quote_table(d, sc, &idx.name), quote_ident(d, &draft.name))
        } else {
            (quote_ident(d, &idx.name), target.clone())
        };
        let predicate = match idx.predicate.as_deref().filter(|s| !s.trim().is_empty()) {
            Some(p) => format!(" WHERE {p}"),
            None => String::new(),
        };
        let include = include_clause(d, idx);
        statements.push(format!(
            "CREATE {unique}INDEX {idx_name} ON {on_target} ({cols}){include}{predicate};"
        ));
    }

    if d == Dialect::Postgres {
        if let Some(comment) = draft.comment.as_deref().filter(|s| !s.is_empty()) {
            statements.push(format!(
                "COMMENT ON TABLE {target} IS {};",
                quote_string(comment)
            ));
        }
        for col in &draft.columns {
            if let Some(comment) = col.comment.as_deref().filter(|s| !s.is_empty()) {
                statements.push(format!(
                    "COMMENT ON COLUMN {target}.{} IS {};",
                    quote_ident(d, &col.name),
                    quote_string(comment)
                ));
            }
        }
    }

    for trig in &draft.triggers {
        let body = trig.body.trim();
        if !body.is_empty() {
            if body.ends_with(';') {
                statements.push(body.to_owned());
            } else {
                statements.push(format!("{body};"));
            }
        }
    }

    Ok(statements)
}

/// Computes safe dialect-specific DDL statements transitioning `before` to `after`.
pub fn diff_table_draft(
    before: Option<&TableMetadata>,
    after: &TableDraft,
) -> Result<SchemaDiffPlan> {
    let Some(old) = before else {
        let mut statements = build_create_table_sql(after)?;
        if after.dialect == Dialect::Postgres && !statements.is_empty() {
            statements.insert(0, "BEGIN;".to_owned());
            statements.push("COMMIT;".to_owned());
        }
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
    }
}

fn diff_sqlite(old: &TableMetadata, after: &TableDraft) -> Result<SchemaDiffPlan> {
    let sc = after.schema.as_deref().or(old.schema.as_deref());
    let target = quote_table(Dialect::Sqlite, sc, &old.name);

    // Check if every change is expressible via lightweight ALTER TABLE or needs full rebuild.
    let mut needs_rebuild = old.foreign_keys != after.foreign_keys
        || old.checks != after.checks
        || primary_key_names(&old.columns) != draft_pk_names(&after.columns);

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
            "ALTER TABLE {target} RENAME TO {};",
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
                "ALTER TABLE {active_target} DROP COLUMN {};",
                quote_ident(Dialect::Sqlite, &old_col.name)
            ));
            warnings.push(format!("Dropping column '{}' removes its data.", old_col.name));
        }
    }

    for col in &after.columns {
        match &col.original_name {
            Some(orig) if orig != &col.name => {
                statements.push(format!(
                    "ALTER TABLE {active_target} RENAME COLUMN {} TO {};",
                    quote_ident(Dialect::Sqlite, orig),
                    quote_ident(Dialect::Sqlite, &col.name)
                ));
            }
            None => {
                statements.push(format!(
                    "ALTER TABLE {active_target} ADD COLUMN {};",
                    format_column_def(Dialect::Sqlite, col, false)
                ));
            }
            _ => {}
        }
    }

    diff_indexes(Dialect::Sqlite, sc, &after.name, &old.indexes, &after.indexes, &mut statements);

    Ok(SchemaDiffPlan {
        statements,
        requires_rebuild: false,
        warnings,
    })
}

/// Safe transactional SQLite table rebuild preserving data, indexes, triggers, and FKs.
fn build_sqlite_rebuild_plan(old: &TableMetadata, after: &TableDraft) -> Result<SchemaDiffPlan> {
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
        "ALTER TABLE {temp_target} RENAME TO {};",
        quote_ident(Dialect::Sqlite, &after.name)
    ));

    let final_table = quote_ident(Dialect::Sqlite, &after.name);
    for idx in &after.indexes {
        if idx.primary || idx.columns.is_empty() || idx.name.is_empty() {
            continue;
        }
        let unique = if idx.unique { "UNIQUE " } else { "" };
        let cols = idx
            .columns
            .iter()
            .map(|c| quote_ident(Dialect::Sqlite, c))
            .collect::<Vec<_>>()
            .join(", ");
        let idx_name = quote_table(Dialect::Sqlite, sc, &idx.name);
        statements.push(format!(
            "CREATE {unique}INDEX {idx_name} ON {final_table} ({cols});"
        ));
    }

    for trig in &after.triggers {
        let body = trig.body.trim();
        if !body.is_empty() {
            if body.ends_with(';') {
                statements.push(body.to_owned());
            } else {
                statements.push(format!("{body};"));
            }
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

fn diff_mysql(old: &TableMetadata, after: &TableDraft) -> Result<SchemaDiffPlan> {
    let d = after.dialect;
    let sc = after.schema.as_deref().or(after.database.as_deref()).or(old.schema.as_deref());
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
                "ALTER TABLE {target} DROP COLUMN {};",
                quote_ident(d, &old_col.name)
            ));
            warnings.push(format!("Dropping column '{}' removes its data.", old_col.name));
        }
    }

    for col in &after.columns {
        match &col.original_name {
            None => {
                statements.push(format!(
                    "ALTER TABLE {target} ADD COLUMN {};",
                    format_column_def(d, col, false)
                ));
            }
            Some(orig) => {
                if let Some(old_col) = old.columns.iter().find(|c| &c.name == orig) {
                    let changed = orig != &col.name
                        || info_type_key(old_col) != draft_type_key(col)
                        || old_col.nullable != col.nullable
                        || old_col.auto_increment != col.auto_increment
                        || old_col.default_value != col.default_value
                        || old_col.comment != col.comment;
                    if changed {
                        statements.push(format!(
                            "ALTER TABLE {target} CHANGE COLUMN {} {};",
                            quote_ident(d, orig),
                            format_column_def(d, col, false)
                        ));
                    }
                }
            }
        }
    }

    let old_pk = primary_key_names(&old.columns);
    let new_pk = draft_pk_names(&after.columns);
    if old_pk != new_pk {
        if !old_pk.is_empty() {
            statements.push(format!("ALTER TABLE {target} DROP PRIMARY KEY;"));
        }
        if !new_pk.is_empty() {
            let cols = new_pk
                .iter()
                .map(|c| quote_ident(d, c))
                .collect::<Vec<_>>()
                .join(", ");
            statements.push(format!("ALTER TABLE {target} ADD PRIMARY KEY ({cols});"));
        }
    }

    diff_indexes(d, sc, &after.name, &old.indexes, &after.indexes, &mut statements);
    diff_foreign_keys(d, &target, &old.foreign_keys, &after.foreign_keys, &mut statements);

    if old.comment != after.comment {
        let comment = after.comment.as_deref().unwrap_or("");
        statements.push(format!(
            "ALTER TABLE {target} COMMENT = {};",
            quote_string(comment)
        ));
    }

    if old.collation != after.collation {
        if let Some(collation) = after.collation.as_deref().filter(|s| !s.trim().is_empty()) {
            statements.push(format!("ALTER TABLE {target} COLLATE = {collation};"));
        }
    }

    Ok(SchemaDiffPlan {
        statements,
        requires_rebuild: false,
        warnings,
    })
}

fn diff_postgres(old: &TableMetadata, after: &TableDraft) -> Result<SchemaDiffPlan> {
    let d = Dialect::Postgres;
    let sc = after.schema.as_deref().or(old.schema.as_deref()).or(Some("public"));
    let mut statements = Vec::new();
    let mut warnings = Vec::new();

    if old.name != after.name {
        statements.push(format!(
            "ALTER TABLE {} RENAME TO {};",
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
        .unwrap_or_else(|| format!("{}_pkey", after.name));
    if pk_changed && !old_pk.is_empty() {
        statements.push(format!(
            "ALTER TABLE {target} DROP CONSTRAINT {};",
            quote_ident(d, &old_pk_name)
        ));
    }

    for old_col in &old.columns {
        if !kept.contains(&old_col.name) {
            statements.push(format!(
                "ALTER TABLE {target} DROP COLUMN {};",
                quote_ident(d, &old_col.name)
            ));
            warnings.push(format!("Dropping column '{}' removes its data.", old_col.name));
        }
    }

    for col in &after.columns {
        match &col.original_name {
            None => {
                statements.push(format!(
                    "ALTER TABLE {target} ADD COLUMN {};",
                    format_column_def(d, col, false)
                ));
            }
            Some(orig) => {
                if let Some(old_col) = old.columns.iter().find(|c| &c.name == orig) {
                    if orig != &col.name {
                        statements.push(format!(
                            "ALTER TABLE {target} RENAME COLUMN {} TO {};",
                            quote_ident(d, orig),
                            quote_ident(d, &col.name)
                        ));
                    }
                    let col_q = quote_ident(d, &col.name);
                    if info_type_key(old_col) != draft_type_key(col) {
                        statements.push(format!(
                            "ALTER TABLE {target} ALTER COLUMN {col_q} TYPE {};",
                            format_type_ref(d, col)
                        ));
                    }
                    let old_identity = old_col
                        .identity_kind
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    let new_identity = col
                        .identity_kind
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty());
                    if old_identity != new_identity {
                        if old_identity.is_some() {
                            statements.push(format!(
                                "ALTER TABLE {target} ALTER COLUMN {col_q} DROP IDENTITY;"
                            ));
                        }
                        if let Some(kind) = new_identity {
                            if let Some(clause) = pg_identity_clause(kind) {
                                statements.push(format!(
                                    "ALTER TABLE {target} ALTER COLUMN {col_q} ADD {clause};"
                                ));
                            }
                        }
                    }
                    if old_col.nullable != col.nullable {
                        let action = if col.nullable { "DROP NOT NULL" } else { "SET NOT NULL" };
                        statements.push(format!(
                            "ALTER TABLE {target} ALTER COLUMN {col_q} {action};"
                        ));
                    }
                    if old_col.default_value != col.default_value {
                        match col.default_value.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                            Some(def) => statements.push(format!(
                                "ALTER TABLE {target} ALTER COLUMN {col_q} SET DEFAULT {def};"
                            )),
                            None => statements.push(format!(
                                "ALTER TABLE {target} ALTER COLUMN {col_q} DROP DEFAULT;"
                            )),
                        }
                    }
                    if old_col.comment != col.comment {
                        let cmt = col
                            .comment
                            .as_deref()
                            .filter(|s| !s.is_empty())
                            .map(quote_string)
                            .unwrap_or_else(|| "NULL".to_owned());
                        statements.push(format!(
                            "COMMENT ON COLUMN {target}.{col_q} IS {cmt};"
                        ));
                    }
                }
            }
        }
    }

    // Constraint-backed indexes on dropped columns disappear with the column
    // drop above; emitting DROP CONSTRAINT for them would fail the plan.
    let dropped_cols: BTreeSet<&str> = old
        .columns
        .iter()
        .filter(|c| !kept.contains(&c.name))
        .map(|c| c.name.as_str())
        .collect();
    let old_indexes: Vec<IndexInfo> = old
        .indexes
        .iter()
        .filter(|ix| {
            let constraint_backed = ix
                .constraint_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .is_some();
            !(constraint_backed
                && ix.columns.iter().any(|c| dropped_cols.contains(c.as_str())))
        })
        .cloned()
        .collect();
    diff_indexes(d, sc, &after.name, &old_indexes, &after.indexes, &mut statements);
    diff_foreign_keys(d, &target, &old.foreign_keys, &after.foreign_keys, &mut statements);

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
                "ALTER TABLE {target} ADD CONSTRAINT {} PRIMARY KEY ({cols});",
                quote_ident(d, &name)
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

    // Multi-statement alterations run atomically: a mid-plan failure (e.g. a
    // new PK over duplicate values) must not leave earlier statements applied.
    if !statements.is_empty() {
        statements.insert(0, "BEGIN;".to_owned());
        statements.push("COMMIT;".to_owned());
    }

    Ok(SchemaDiffPlan {
        statements,
        requires_rebuild: false,
        warnings,
    })
}

fn diff_indexes(
    dialect: Dialect,
    schema: Option<&str>,
    table: &str,
    old: &[IndexInfo],
    new: &[IndexInfo],
    out: &mut Vec<String>,
) {
    let target = quote_table(dialect, schema, table);
    let same_index = |a: &IndexInfo, b: &IndexInfo| {
        a.name == b.name
            && a.columns == b.columns
            && a.unique == b.unique
            && a.predicate == b.predicate
            && a.constraint_name == b.constraint_name
            && a.include_columns == b.include_columns
    };
    for idx in old.iter().filter(|i| !i.primary) {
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
                        "ALTER TABLE {target} DROP CONSTRAINT {};",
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
                Dialect::Postgres | Dialect::Sqlite => {
                    out.push(format!(
                        "DROP INDEX IF EXISTS {};",
                        quote_table(dialect, schema, &idx.name)
                    ));
                }
            }
        }
    }

    for idx in new.iter().filter(|i| !i.primary && !i.columns.is_empty()) {
        let unchanged = old.iter().any(|o| same_index(o, idx));
        if !unchanged {
            let cols = idx
                .columns
                .iter()
                .map(|c| quote_ident(dialect, c))
                .collect::<Vec<_>>()
                .join(", ");
            if dialect == Dialect::Postgres {
                if let Some(cname) = idx
                    .constraint_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    let unique = if idx.unique { "UNIQUE " } else { "" };
                    let include = include_clause(dialect, idx);
                    out.push(format!(
                        "ALTER TABLE {target} ADD CONSTRAINT {} {unique}({cols}){include};",
                        quote_ident(dialect, cname)
                    ));
                    continue;
                }
            }
            let unique = if idx.unique { "UNIQUE " } else { "" };
            let (idx_name, on_target) = if dialect == Dialect::Sqlite {
                (quote_table(dialect, schema, &idx.name), quote_ident(dialect, table))
            } else {
                (quote_ident(dialect, &idx.name), target.clone())
            };
            let predicate = match idx.predicate.as_deref().filter(|s| !s.trim().is_empty()) {
                Some(p) => format!(" WHERE {p}"),
                None => String::new(),
            };
            let include = include_clause(dialect, idx);
            out.push(format!(
                "CREATE {unique}INDEX {idx_name} ON {on_target} ({cols}){include}{predicate};"
            ));
        }
    }
}

fn diff_foreign_keys(
    dialect: Dialect,
    target: &str,
    old: &[ForeignKeyInfo],
    new: &[ForeignKeyInfo],
    out: &mut Vec<String>,
) {
    for fk in old {
        if !new.contains(fk) && !fk.name.is_empty() {
            match dialect {
                Dialect::MySql | Dialect::MariaDb => {
                    out.push(format!(
                        "ALTER TABLE {target} DROP FOREIGN KEY {};",
                        quote_ident(dialect, &fk.name)
                    ));
                }
                Dialect::Postgres => {
                    out.push(format!(
                        "ALTER TABLE {target} DROP CONSTRAINT {};",
                        quote_ident(dialect, &fk.name)
                    ));
                }
                Dialect::Sqlite => {}
            }
        }
    }

    for fk in new {
        if !old.contains(fk) && !fk.columns.is_empty() && !fk.ref_table.is_empty() {
            let cols = fk
                .columns
                .iter()
                .map(|c| quote_ident(dialect, c))
                .collect::<Vec<_>>()
                .join(", ");
            let ref_cols = fk
                .ref_columns
                .iter()
                .map(|c| quote_ident(dialect, c))
                .collect::<Vec<_>>()
                .join(", ");
            let ref_tbl = quote_table(dialect, fk.ref_schema.as_deref(), &fk.ref_table);
            let mut sql = format!(
                "ALTER TABLE {target} ADD CONSTRAINT {} FOREIGN KEY ({cols}) REFERENCES {ref_tbl} ({ref_cols})",
                quote_ident(dialect, &fk.name)
            );
            if let Some(del) = fk.on_delete.as_deref().filter(|s| !s.is_empty()) {
                sql.push_str(&format!(" ON DELETE {del}"));
            }
            if let Some(u) = fk.on_update.as_deref().filter(|s| !s.is_empty()) {
                sql.push_str(&format!(" ON UPDATE {u}"));
            }
            sql.push(';');
            out.push(sql);
        }
    }
}

fn primary_key_names(cols: &[ColumnInfo]) -> Vec<String> {
    cols.iter()
        .filter(|c| c.primary_key)
        .map(|c| c.name.clone())
        .collect()
}

fn draft_pk_names(cols: &[ColumnDraft]) -> Vec<String> {
    cols.iter()
        .filter(|c| c.primary_key)
        .map(|c| c.name.clone())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sqlite_rebuild_executes_cleanly_and_preserves_data_and_indexes() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        conn.execute_batch(
            r#"
            CREATE TABLE users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                age TEXT
            );
            CREATE INDEX idx_users_name ON users (name);
            INSERT INTO users (name, age) VALUES ('Alice', '30'), ('Bob', '25');
            "#,
        )
        .unwrap();

        let old = TableMetadata {
            dialect: Dialect::Sqlite,
            database: Some("main".into()),
            schema: Some("main".into()),
            name: "users".into(),
            engine: Some("SQLite".into()),
            charset: None,
            collation: None,
            comment: None,
            primary_key_name: None,
            columns: vec![
                ColumnInfo {
                    name: "id".into(),
                    data_type: "INTEGER".into(),
                    type_base: "INTEGER".into(),
                    type_schema: None,
                    type_length: None,
                    type_scale: None,
                    type_suffix: None,
                    identity_kind: None,
                    nullable: false,
                    primary_key: true,
                    auto_increment: true,
                    default_value: None,
                    comment: None,
                    ordinal: 0,
                },
                ColumnInfo {
                    name: "name".into(),
                    data_type: "TEXT".into(),
                    type_base: "TEXT".into(),
                    type_schema: None,
                    type_length: None,
                    type_scale: None,
                    type_suffix: None,
                    identity_kind: None,
                    nullable: false,
                    primary_key: false,
                    auto_increment: false,
                    default_value: None,
                    comment: None,
                    ordinal: 1,
                },
                ColumnInfo {
                    name: "age".into(),
                    data_type: "TEXT".into(),
                    type_base: "TEXT".into(),
                    type_schema: None,
                    type_length: None,
                    type_scale: None,
                    type_suffix: None,
                    identity_kind: None,
                    nullable: true,
                    primary_key: false,
                    auto_increment: false,
                    default_value: None,
                    comment: None,
                    ordinal: 2,
                },
            ],
            indexes: vec![IndexInfo {
                name: "idx_users_name".into(),
                columns: vec!["name".into()],
                unique: false,
                primary: false,
                method: None,
                predicate: None,
                constraint_name: None,
                include_columns: vec![],
            }],
            foreign_keys: Vec::new(),
            checks: Vec::new(),
            triggers: Vec::new(),
        };

        let mut after = TableDraft::from_metadata(&old);
        // Change column type of `age` from TEXT to INTEGER (triggers SQLite rebuild)
        after.columns[2].data_type = "INTEGER".into();
        after.columns[2].type_base = "INTEGER".into();
        after.columns[2].nullable = false;
        after.columns[2].default_value = Some("0".into());

        let plan = diff_table_draft(Some(&old), &after).unwrap();
        assert!(plan.requires_rebuild);

        let full_script = plan.statements.join("\n");
        conn.execute_batch(&full_script).unwrap();

        let count: i64 = conn
            .query_row("SELECT COUNT(*) FROM users WHERE age >= 25", [], |r| r.get(0))
            .unwrap();
        assert_eq!(count, 2);

        let idx_exists: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name='idx_users_name'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(idx_exists, 1);
    }

    #[test]
    fn generates_postgres_and_mysql_alter_diffs() {
        let old = TableMetadata {
            dialect: Dialect::Postgres,
            database: Some("app".into()),
            schema: Some("public".into()),
            name: "accounts".into(),
            engine: None,
            charset: None,
            collation: None,
            comment: None,
            primary_key_name: Some("accounts_pkey".into()),
            columns: vec![ColumnInfo {
                name: "id".into(),
                data_type: "int4".into(),
                type_base: "int4".into(),
                type_schema: None,
                type_length: None,
                type_scale: None,
                type_suffix: None,
                identity_kind: None,
                nullable: false,
                primary_key: true,
                auto_increment: false,
                default_value: None,
                comment: None,
                ordinal: 1,
            }],
            indexes: Vec::new(),
            foreign_keys: Vec::new(),
            checks: Vec::new(),
            triggers: Vec::new(),
        };
        let mut after = TableDraft::from_metadata(&old);
        after.columns.push(ColumnDraft {
            original_name: None,
            name: "email".into(),
            data_type: "varchar(255)".into(),
            type_base: "varchar".into(),
            type_schema: None,
            type_length: Some(255),
            type_scale: None,
            type_suffix: None,
            identity_kind: None,
            nullable: false,
            primary_key: false,
            auto_increment: false,
            default_value: None,
            comment: Some("Primary contact".into()),
        });
        let plan = diff_table_draft(Some(&old), &after).unwrap();
        assert!(!plan.requires_rebuild);
        assert!(plan
            .statements
            .iter()
            .any(|s| s.contains("ADD COLUMN \"email\" varchar(255) NOT NULL")));
    }

    #[test]
    fn builds_pg_dump_style_create_table() {
        fn col(
            name: &str,
            base: &str,
            schema: Option<&str>,
            length: Option<i32>,
            nullable: bool,
            pk: bool,
            default: Option<&str>,
            comment: Option<&str>,
        ) -> ColumnDraft {
            ColumnDraft {
                original_name: None,
                name: name.into(),
                data_type: String::new(),
                type_base: base.into(),
                type_schema: schema.map(str::to_owned),
                type_length: length,
                type_scale: None,
                type_suffix: None,
                identity_kind: None,
                nullable,
                primary_key: pk,
                auto_increment: false,
                default_value: default.map(str::to_owned),
                comment: comment.map(str::to_owned),
            }
        }

        let draft = TableDraft {
            dialect: Dialect::Postgres,
            database: Some("navidog_test".into()),
            schema: Some("public".into()),
            name: "addresses".into(),
            engine: None,
            charset: None,
            collation: None,
            comment: Some("Postal addresses belonging to a user.".into()),
            primary_key_name: Some("addresses_pkey".into()),
            columns: vec![
                col("address_id", "int8", None, None, false, true, Some("nextval('addresses_address_id_seq'::regclass)"), None),
                col("user_id", "int8", None, None, false, false, None, None),
                col("address_type", "address_kind", Some("public"), None, false, false, Some("'shipping'::address_kind"), None),
                col("recipient", "varchar", None, Some(120), false, false, None, None),
                col("country_code", "char", None, Some(2), false, false, None, Some("ISO 3166-1 alpha-2 country code.")),
                col("latitude", "float8", None, None, true, false, None, Some("Geocoded latitude (double precision).")),
                col("is_default", "bool", None, None, false, false, Some("false"), None),
                col("created_at", "timestamptz", None, Some(6), false, false, Some("now()"), None),
            ],
            indexes: Vec::new(),
            foreign_keys: vec![ForeignKeyInfo {
                name: "addresses_user_id_fkey".into(),
                columns: vec!["user_id".into()],
                ref_schema: Some("public".into()),
                ref_table: "users".into(),
                ref_columns: vec!["user_id".into()],
                on_update: Some("NO ACTION".into()),
                on_delete: Some("CASCADE".into()),
            }],
            checks: Vec::new(),
            triggers: Vec::new(),
        };

        let statements = build_create_table_sql(&draft).unwrap();
        let sql = statements.join("\n");
        assert!(sql.contains("\"address_id\" int8 NOT NULL DEFAULT nextval('addresses_address_id_seq'::regclass)"), "{sql}");
        assert!(sql.contains("\"address_type\" \"public\".\"address_kind\" NOT NULL DEFAULT 'shipping'::address_kind"), "{sql}");
        assert!(sql.contains("\"recipient\" varchar(120) NOT NULL"), "{sql}");
        assert!(sql.contains("\"country_code\" char(2) NOT NULL"), "{sql}");
        assert!(sql.contains("\"latitude\" float8"), "{sql}");
        assert!(sql.contains("\"is_default\" bool NOT NULL DEFAULT false"), "{sql}");
        assert!(sql.contains("\"created_at\" timestamptz(6) NOT NULL DEFAULT now()"), "{sql}");
        assert!(sql.contains("CONSTRAINT \"addresses_pkey\" PRIMARY KEY (\"address_id\")"), "{sql}");
        assert!(sql.contains("CONSTRAINT \"addresses_user_id_fkey\" FOREIGN KEY (\"user_id\") REFERENCES \"public\".\"users\" (\"user_id\") ON DELETE CASCADE ON UPDATE NO ACTION"), "{sql}");
        assert!(sql.contains("COMMENT ON TABLE \"public\".\"addresses\" IS 'Postal addresses belonging to a user.';"), "{sql}");
        assert!(sql.contains("COMMENT ON COLUMN \"public\".\"addresses\".\"country_code\" IS 'ISO 3166-1 alpha-2 country code.';"), "{sql}");
    }

    #[test]
    fn mysql_unsigned_suffix_stays_after_dimensions() {
        let (dec_base, dec_len, dec_scale, dec_suffix) =
            navidog_db::split_type_args("decimal(10,2) unsigned zerofill");
        assert_eq!(dec_base, "decimal");
        assert_eq!((dec_len, dec_scale), (Some(10), Some(2)));
        assert_eq!(dec_suffix.as_deref(), Some("unsigned zerofill"));
        let (bare_base, _, _, bare_suffix) = navidog_db::split_type_args("int unsigned zerofill");
        assert_eq!(bare_base, "int");
        assert_eq!(bare_suffix.as_deref(), Some("unsigned zerofill"));

        let (base, len, scale, suffix) = navidog_db::split_type_args("decimal(10,2) unsigned");
        assert_eq!(base, "decimal");
        assert_eq!((len, scale), (Some(10), Some(2)));
        assert_eq!(suffix.as_deref(), Some("unsigned"));
        assert_eq!(
            navidog_db::join_type_text(&base, None, len, scale, suffix.as_deref()),
            "decimal(10,2) unsigned"
        );

        let mut draft_col = col_for_test("amount", "decimal");
        draft_col.type_length = len;
        draft_col.type_scale = scale;
        draft_col.type_suffix = suffix;
        let rendered = format_type_ref(Dialect::MySql, &draft_col);
        assert_eq!(rendered, "decimal(10,2) unsigned");
    }

    #[test]
    fn postgres_pk_rename_and_drop_column_plans_are_safe() {
        let old = TableMetadata {
            dialect: Dialect::Postgres,
            database: Some("app".into()),
            schema: Some("public".into()),
            name: "t".into(),
            engine: None,
            charset: None,
            collation: None,
            comment: None,
            primary_key_name: Some("t_pkey".into()),
            columns: vec![
                ColumnInfo {
                    name: "id".into(),
                    data_type: "int8".into(),
                    type_base: "int8".into(),
                    type_schema: None,
                    type_length: None,
                    type_scale: None,
                    type_suffix: None,
                    identity_kind: Some("by default".into()),
                    nullable: false,
                    primary_key: true,
                    auto_increment: true,
                    default_value: None,
                    comment: None,
                    ordinal: 1,
                },
                ColumnInfo {
                    name: "x".into(),
                    data_type: "text".into(),
                    type_base: "text".into(),
                    type_schema: None,
                    type_length: None,
                    type_scale: None,
                    type_suffix: None,
                    identity_kind: None,
                    nullable: true,
                    primary_key: false,
                    auto_increment: false,
                    default_value: None,
                    comment: None,
                    ordinal: 2,
                },
            ],
            indexes: Vec::new(),
            foreign_keys: Vec::new(),
            checks: Vec::new(),
            triggers: Vec::new(),
        };

        // Rename-only PK edit: no constraint drop, identity preserved in plan.
        let mut renamed = TableDraft::from_metadata(&old);
        renamed.columns[0].name = "uid".into();
        let plan = diff_table_draft(Some(&old), &renamed).unwrap();
        let sql = plan.statements.join("\n");
        assert!(sql.contains("RENAME COLUMN \"id\" TO \"uid\""), "{sql}");
        assert!(!sql.contains("DROP CONSTRAINT"), "{sql}");
        assert_eq!(plan.statements.first().map(String::as_str), Some("BEGIN;"));
        assert_eq!(plan.statements.last().map(String::as_str), Some("COMMIT;"));

        // Dropping the PK column: exactly one DROP CONSTRAINT, before DROP COLUMN.
        let mut dropped = TableDraft::from_metadata(&old);
        dropped.columns.retain(|c| c.name != "id");
        let plan = diff_table_draft(Some(&old), &dropped).unwrap();
        let drop_constraint_at = plan
            .statements
            .iter()
            .position(|s| s.contains("DROP CONSTRAINT"))
            .expect("one DROP CONSTRAINT");
        let drop_column_at = plan
            .statements
            .iter()
            .position(|s| s.contains("DROP COLUMN"))
            .expect("DROP COLUMN");
        assert!(drop_constraint_at < drop_column_at, "{:?}", plan.statements);
        assert_eq!(
            plan.statements
                .iter()
                .filter(|s| s.contains("DROP CONSTRAINT"))
                .count(),
            1
        );

        // Identity rendering in CREATE and DROP IDENTITY on uncheck.
        let mut identity_draft = TableDraft::from_metadata(&old);
        let create_sql = build_create_table_sql(&identity_draft)
            .unwrap()
            .join("\n");
        assert!(create_sql.contains("\"id\" int8 GENERATED BY DEFAULT AS IDENTITY NOT NULL"), "{create_sql}");
        identity_draft.columns[0].identity_kind = None;
        identity_draft.columns[0].auto_increment = false;
        let plan = diff_table_draft(Some(&old), &identity_draft).unwrap();
        assert!(
            plan.statements.iter().any(|s| s.contains("DROP IDENTITY")),
            "{:?}",
            plan.statements
        );
    }

    #[test]
    fn partial_and_constraint_indexes_render_faithfully() {
        let mut draft = TableDraft {
            dialect: Dialect::Postgres,
            database: Some("app".into()),
            schema: Some("public".into()),
            name: "t".into(),
            engine: None,
            charset: None,
            collation: None,
            comment: None,
            primary_key_name: None,
            columns: vec![col_for_test("email", "text"), col_for_test("active", "bool")],
            indexes: vec![
                IndexInfo {
                    name: "uq_active_email".into(),
                    columns: vec!["email".into()],
                    unique: true,
                    primary: false,
                    method: Some("btree".into()),
                    predicate: Some("(active)".into()),
                    constraint_name: None,
                    include_columns: vec![],
                },
                IndexInfo {
                    name: "t_code_key".into(),
                    columns: vec!["email".into()],
                    unique: true,
                    primary: false,
                    method: Some("btree".into()),
                    predicate: None,
                    constraint_name: Some("t_code_key".into()),
                    include_columns: vec!["active".into()],
                },
            ],
            foreign_keys: Vec::new(),
            checks: Vec::new(),
            triggers: Vec::new(),
        };
        draft.columns[1].nullable = false;
        let sql = build_create_table_sql(&draft).unwrap().join("\n");
        assert!(sql.contains("CREATE UNIQUE INDEX \"uq_active_email\" ON \"public\".\"t\" (\"email\") WHERE (active);"), "{sql}");
        assert!(sql.contains("CONSTRAINT \"t_code_key\" UNIQUE (\"email\") INCLUDE (\"active\")"), "{sql}");
        assert!(!sql.contains("CREATE UNIQUE INDEX \"t_code_key\""), "{sql}");
    }

    #[test]
    fn dropping_column_skips_its_unique_constraint_drop() {
        fn info_col(name: &str, base: &str, ordinal: u32) -> ColumnInfo {
            ColumnInfo {
                name: name.into(),
                data_type: base.into(),
                type_base: base.into(),
                type_schema: None,
                type_length: None,
                type_scale: None,
                type_suffix: None,
                identity_kind: None,
                nullable: true,
                primary_key: false,
                auto_increment: false,
                default_value: None,
                comment: None,
                ordinal,
            }
        }
        let old = TableMetadata {
            dialect: Dialect::Postgres,
            database: Some("app".into()),
            schema: Some("public".into()),
            name: "t".into(),
            engine: None,
            charset: None,
            collation: None,
            comment: None,
            primary_key_name: None,
            columns: vec![
                info_col("id", "int8", 1),
                info_col("email", "text", 2),
                info_col("x", "text", 3),
            ],
            indexes: vec![IndexInfo {
                name: "t_email_key".into(),
                columns: vec!["email".into()],
                unique: true,
                primary: false,
                method: Some("btree".into()),
                predicate: None,
                constraint_name: Some("t_email_key".into()),
                include_columns: vec![],
            }],
            foreign_keys: Vec::new(),
            checks: Vec::new(),
            triggers: Vec::new(),
        };
        let mut after = TableDraft::from_metadata(&old);
        after.columns.retain(|c| c.name != "email");
        after.indexes.clear();
        let plan = diff_table_draft(Some(&old), &after).unwrap();
        let sql = plan.statements.join("\n");
        assert!(sql.contains("DROP COLUMN \"email\""), "{sql}");
        assert!(!sql.contains("DROP CONSTRAINT \"t_email_key\""), "{sql}");
        assert!(!sql.contains("DROP INDEX"), "{sql}");
    }

    #[test]
    fn type_key_preserves_quoted_whitespace() {
        assert_ne!(
            normalize_type_key("enum('a  b','c')"),
            normalize_type_key("enum('a b','c')")
        );
        assert_eq!(
            normalize_type_key("DECIMAL(10,  2)  UNSIGNED"),
            "decimal(10, 2) unsigned"
        );
        assert_ne!(
            normalize_type_key("enum('A B')"),
            normalize_type_key("enum('a b')")
        );
        assert_ne!(
            normalize_type_key("public.\"size  code\""),
            normalize_type_key("public.\"size code\"")
        );
        assert_ne!(
            normalize_type_key("public.\"Size\""),
            normalize_type_key("public.\"size\"")
        );
        assert_eq!(
            normalize_type_key("PUBLIC.\"size\""),
            normalize_type_key("public.\"size\"")
        );
    }

    fn col_for_test(name: &str, base: &str) -> ColumnDraft {
        ColumnDraft {
            original_name: None,
            name: name.into(),
            data_type: String::new(),
            type_base: base.into(),
            type_schema: None,
            type_length: None,
            type_scale: None,
            type_suffix: None,
            identity_kind: None,
            nullable: true,
            primary_key: false,
            auto_increment: false,
            default_value: None,
            comment: None,
        }
    }
}
