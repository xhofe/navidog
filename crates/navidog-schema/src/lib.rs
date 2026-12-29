use std::collections::{BTreeSet, HashMap};

use anyhow::{Result, bail};
use navidog_core::Dialect;
use navidog_db::{
    CheckConstraintInfo, ColumnInfo, ForeignKeyInfo, IndexInfo, TableMetadata, TriggerInfo,
    quote_ident, quote_string, quote_table,
};
use serde::{Deserialize, Serialize};

/// Editable column specification inside the Table Designer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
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
    #[serde(default)]
    pub character_set: Option<String>,
    #[serde(default)]
    pub collation: Option<String>,
    #[serde(default)]
    pub extra: Option<String>,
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
            character_set: c.character_set.clone(),
            collation: c.collation.clone(),
            extra: c.extra.clone(),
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
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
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
    pub owner: Option<String>,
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
            owner: meta.owner.clone(),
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
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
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
        return if dt.is_empty() {
            "TEXT".to_owned()
        } else {
            dt.to_owned()
        };
    }
    let with_suffix = |text: String| match col
        .type_suffix
        .as_deref()
        .filter(|s| !s.trim().is_empty())
    {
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
        let head = format!(
            "{}.{}",
            quote_ident(dialect, s),
            quote_ident(dialect, name)
        );
        return with_suffix(format!("{}{}", with_args(&head), array_suffix));
    }
    // Pre-rendered spellings (MySQL `enum('a','b')`, PG arrays/intervals) pass through.
    if base.contains('(') || base.contains('[') {
        return with_suffix(base.to_owned());
    }
    with_suffix(with_args(base))
}

/// Normalized comparison key for a column type. Lowercases and collapses
/// whitespace runs only outside quoted contents (single-quoted literals and
/// double-quoted identifiers), so `enum('a  b','c')` vs `enum('a b','c')` and
/// `"size  code"` vs `"size code"` stay distinct.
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

fn normalized_index_method(method: Option<&str>) -> String {
    let m = method.unwrap_or("").trim().to_ascii_lowercase();
    if m.is_empty() {
        "btree".to_owned()
    } else {
        m
    }
}

fn mysql_index_kind_prefix(dialect: Dialect, method: Option<&str>) -> Option<&'static str> {
    if !matches!(dialect, Dialect::MySql | Dialect::MariaDb) {
        return None;
    }
    let m = method?.trim();
    if m.eq_ignore_ascii_case("fulltext") {
        Some("FULLTEXT ")
    } else if m.eq_ignore_ascii_case("spatial") {
        Some("SPATIAL ")
    } else {
        None
    }
}

fn using_method_clause(dialect: Dialect, method: Option<&str>) -> String {
    let m = method.unwrap_or("").trim();
    if m.is_empty() || m.eq_ignore_ascii_case("btree") {
        return String::new();
    }
    if mysql_index_kind_prefix(dialect, Some(m)).is_some() {
        return String::new();
    }
    match dialect {
        Dialect::Postgres | Dialect::MySql | Dialect::MariaDb => format!(" USING {m}"),
        Dialect::Sqlite | Dialect::Redis => String::new(),
    }
}

fn normalize_pg_identity(kind: Option<&str>) -> Option<&'static str> {
    match kind?.trim().to_ascii_lowercase().as_str() {
        "always" => Some("always"),
        "by default" => Some("by default"),
        _ => None,
    }
}

/// Resolves the effective PostgreSQL identity mode for a draft column.
/// Falls back to `"by default"` when `auto_increment` is checked without a
/// `nextval(...)` serial default so checking Auto Inc always emits valid DDL.
fn effective_draft_pg_identity(col: &ColumnDraft) -> Option<&'static str> {
    if let Some(kind) = normalize_pg_identity(col.identity_kind.as_deref()) {
        return Some(kind);
    }
    let is_serial = col
        .default_value
        .as_deref()
        .map(str::trim)
        .is_some_and(|d| d.starts_with("nextval("));
    if col.auto_increment && !is_serial {
        Some("by default")
    } else {
        None
    }
}

fn pg_identity_clause(kind: &str) -> Option<&'static str> {
    match kind {
        "always" => Some("GENERATED ALWAYS AS IDENTITY"),
        "by default" => Some("GENERATED BY DEFAULT AS IDENTITY"),
        _ => None,
    }
}

fn pg_set_generated_clause(kind: &str) -> Option<&'static str> {
    match kind {
        "always" => Some("SET GENERATED ALWAYS"),
        "by default" => Some("SET GENERATED BY DEFAULT"),
        _ => None,
    }
}

/// Returns true if a MySQL/MariaDB column type accepts `CHARACTER SET` / `COLLATE` clauses.
fn mysql_type_supports_charset(base: &str, data_type: &str) -> bool {
    let raw = if !base.trim().is_empty() {
        base
    } else {
        data_type
    };
    let head = raw.split('(').next().unwrap_or(raw);
    let normalized = head
        .split_whitespace()
        .map(|w| w.to_ascii_lowercase())
        .collect::<Vec<_>>()
        .join(" ");
    matches!(
        normalized.as_str(),
        "char"
            | "varchar"
            | "tinytext"
            | "text"
            | "mediumtext"
            | "longtext"
            | "enum"
            | "set"
            | "nchar"
            | "nvarchar"
            | "character"
            | "character varying"
            | "national char"
            | "national varchar"
            | "national character"
            | "national character varying"
            | "long varchar"
    )
}

/// Returns true if `s` consists solely of one or more valid PostgreSQL double-quoted identifiers
/// joined by `.` (e.g. `"private"."casefold"`).
fn is_pg_quoted_ident_chain(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.is_empty() || bytes[0] != b'"' {
        return false;
    }
    let mut i = 0;
    loop {
        if i >= bytes.len() || bytes[i] != b'"' {
            return false;
        }
        i += 1;
        let mut closed = false;
        while i < bytes.len() {
            if bytes[i] == b'"' {
                if i + 1 < bytes.len() && bytes[i + 1] == b'"' {
                    i += 2;
                    continue;
                }
                i += 1;
                closed = true;
                break;
            }
            i += 1;
        }
        if !closed {
            return false;
        }
        if i == bytes.len() {
            return true;
        }
        if bytes[i] != b'.' {
            return false;
        }
        i += 1;
    }
}

/// Formats a PostgreSQL collation reference for DDL, preserving pre-quoted schema-qualified
/// names (`"private"."casefold"`) while quoting bare names (including dotted `en_US.utf8`).
fn format_pg_collation_ref(coll: &str) -> String {
    let trimmed = coll.trim();
    if is_pg_quoted_ident_chain(trimmed) {
        return trimmed.to_owned();
    }
    quote_ident(Dialect::Postgres, trimmed)
}

fn format_column_def(dialect: Dialect, col: &ColumnDraft, inline_pk: bool) -> String {
    let mut parts = vec![quote_ident(dialect, &col.name), format_type_ref(dialect, col)];

    if matches!(dialect, Dialect::MySql | Dialect::MariaDb) {
        if mysql_type_supports_charset(&col.type_base, &col.data_type) {
            if let Some(cs) = col
                .character_set
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                parts.push(format!("CHARACTER SET {cs}"));
            }
            if let Some(coll) = col
                .collation
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                parts.push(format!("COLLATE {coll}"));
            }
        }
    } else if dialect == Dialect::Postgres {
        if let Some(coll) = col
            .collation
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("default"))
        {
            parts.push(format!("COLLATE {}", format_pg_collation_ref(coll)));
        }
    }

    if dialect == Dialect::Postgres {
        if let Some(kind) = effective_draft_pg_identity(col) {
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

    if let Some(def) = col
        .default_value
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        // PostgreSQL forbids combining GENERATED ... AS IDENTITY with DEFAULT.
        if !(dialect == Dialect::Postgres && effective_draft_pg_identity(col).is_some()) {
            parts.push(format!("DEFAULT {def}"));
        }
    }

    if matches!(dialect, Dialect::MySql | Dialect::MariaDb) {
        let extra_raw = col.extra.as_deref().map(str::trim).unwrap_or("");
        let has_ai_in_extra = extra_raw.to_ascii_lowercase().contains("auto_increment");
        if col.auto_increment && !has_ai_in_extra {
            parts.push("AUTO_INCREMENT".to_owned());
        }
        if !extra_raw.is_empty() {
            // Strip MySQL 8 `DEFAULT_GENERATED` metadata marker which is not valid DDL syntax.
            let cleaned = extra_raw
                .split_whitespace()
                .filter(|tok| !tok.eq_ignore_ascii_case("DEFAULT_GENERATED"))
                .collect::<Vec<_>>()
                .join(" ");
            if !cleaned.is_empty() {
                parts.push(cleaned);
            }
        }
    }

    if matches!(dialect, Dialect::MySql | Dialect::MariaDb) {
        if let Some(comment) = col.comment.as_deref().filter(|s| !s.is_empty()) {
            parts.push(format!("COMMENT {}", quote_string(comment)));
        }
    }

    parts.join(" ")
}

fn format_fk_clause(dialect: Dialect, fk: &ForeignKeyInfo) -> Option<String> {
    if fk.columns.is_empty() || fk.ref_table.trim().is_empty() || fk.ref_columns.is_empty() {
        return None;
    }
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
    let mut clause = if fk.name.trim().is_empty() {
        format!("FOREIGN KEY ({cols}) REFERENCES {ref_tbl} ({ref_cols})")
    } else {
        format!(
            "CONSTRAINT {} FOREIGN KEY ({cols}) REFERENCES {ref_tbl} ({ref_cols})",
            quote_ident(dialect, &fk.name)
        )
    };
    if let Some(del) = fk.on_delete.as_deref().filter(|s| !s.is_empty()) {
        clause.push_str(&format!(" ON DELETE {del}"));
    }
    if let Some(u) = fk.on_update.as_deref().filter(|s| !s.is_empty()) {
        clause.push_str(&format!(" ON UPDATE {u}"));
    }
    Some(clause)
}

fn format_create_index_sql(
    dialect: Dialect,
    schema: Option<&str>,
    table: &str,
    idx: &IndexInfo,
) -> Option<String> {
    if idx.primary
        || idx.columns.is_empty()
        || idx.name.trim().is_empty()
        || (dialect == Dialect::Sqlite && idx.name.starts_with("sqlite_autoindex_"))
    {
        return None;
    }
    let kind_prefix = mysql_index_kind_prefix(dialect, idx.method.as_deref());
    let unique = if let Some(prefix) = kind_prefix {
        prefix
    } else if idx.unique {
        "UNIQUE "
    } else {
        ""
    };
    let cols = idx
        .columns
        .iter()
        .map(|c| quote_ident(dialect, c))
        .collect::<Vec<_>>()
        .join(", ");
    let (idx_name, on_target) = if dialect == Dialect::Sqlite {
        (quote_table(dialect, schema, &idx.name), quote_ident(dialect, table))
    } else {
        (quote_ident(dialect, &idx.name), quote_table(dialect, schema, table))
    };
    let using = using_method_clause(dialect, idx.method.as_deref());
    let predicate = match idx.predicate.as_deref().filter(|s| !s.trim().is_empty()) {
        Some(p) => format!(" WHERE {p}"),
        None => String::new(),
    };
    let include = include_clause(dialect, idx);
    Some(format!(
        "CREATE {unique}INDEX {idx_name} ON {on_target}{using} ({cols}){include}{predicate};"
    ))
}

fn format_create_trigger_sql(
    dialect: Dialect,
    schema: Option<&str>,
    table: &str,
    trig: &TriggerInfo,
) -> Option<String> {
    let body = trig.body.trim();
    if body.is_empty() {
        return None;
    }
    // Drivers like PostgreSQL (`pg_get_triggerdef`) and SQLite (`sqlite_master.sql`)
    // already store the full `CREATE TRIGGER ...` DDL as `body`.
    let upper = body.to_ascii_uppercase();
    if upper.starts_with("CREATE ") || upper.starts_with("CREATE\n") || upper.starts_with("CREATE\t")
    {
        return Some(if body.ends_with(';') {
            body.to_owned()
        } else {
            format!("{body};")
        });
    }
    if trig.name.trim().is_empty() {
        return None;
    }
    let timing = if trig.timing.trim().is_empty() {
        "AFTER"
    } else {
        trig.timing.trim()
    };
    let event = if trig.event.trim().is_empty() {
        "INSERT"
    } else {
        trig.event.trim()
    };
    let target = quote_table(dialect, schema, table);
    let trig_name = match dialect {
        Dialect::MySql | Dialect::MariaDb | Dialect::Sqlite | Dialect::Redis => {
            quote_table(dialect, schema, &trig.name)
        }
        Dialect::Postgres => quote_ident(dialect, &trig.name),
    };
    let body_clean = body.trim_end_matches(';');
    Some(format!(
        "CREATE TRIGGER {trig_name} {timing} {event} ON {target}\n  FOR EACH ROW\n  {body_clean};"
    ))
}

fn format_check_clause(dialect: Dialect, chk: &CheckConstraintInfo) -> Option<String> {
    let expr = chk.expression.trim();
    if expr.is_empty() {
        return None;
    }
    let has_check_kw = expr.to_ascii_uppercase().starts_with("CHECK");
    let body = if has_check_kw {
        expr.to_owned()
    } else {
        format!("CHECK ({expr})")
    };
    if chk.name.trim().is_empty() {
        Some(body)
    } else {
        Some(format!("CONSTRAINT {} {body}", quote_ident(dialect, &chk.name)))
    }
}

/// Builds complete `CREATE TABLE`, owner, index, comment, and trigger DDL for a table draft.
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

    if d == Dialect::Postgres {
        if let Some(owner) = draft.owner.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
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

/// Computes clean, dialect-specific DDL statements transitioning `before` to `after`.
/// Transaction wrapping for multi-statement PostgreSQL plans is handled at
/// execution time (`apply_table_draft`), keeping preview SQL clean like Navicat.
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
fn column_rename_map(columns: &[ColumnDraft]) -> HashMap<&str, &str> {
    columns
        .iter()
        .filter_map(|c| {
            let orig = c.original_name.as_deref()?;
            (orig != c.name.as_str()).then_some((orig, c.name.as_str()))
        })
        .collect()
}

fn remap_column_list(cols: &[String], renames: &HashMap<&str, &str>) -> Vec<String> {
    cols.iter()
        .map(|c| {
            renames
                .get(c.as_str())
                .map(|&n| n.to_owned())
                .unwrap_or_else(|| c.clone())
        })
        .collect()
}

fn remap_indexes(indexes: &[IndexInfo], renames: &HashMap<&str, &str>) -> Vec<IndexInfo> {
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

fn remap_fks(fks: &[ForeignKeyInfo], renames: &HashMap<&str, &str>) -> Vec<ForeignKeyInfo> {
    fks.iter()
        .map(|fk| {
            let mut copy = fk.clone();
            copy.columns = remap_column_list(&fk.columns, renames);
            copy
        })
        .collect()
}

fn diff_sqlite(old: &TableMetadata, after: &TableDraft) -> Result<SchemaDiffPlan> {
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
    let mut needs_rebuild = remapped_fks != after.foreign_keys
        || old.checks != after.checks
        || old_pk != new_pk_mapped;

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

fn diff_mysql(old: &TableMetadata, after: &TableDraft) -> Result<SchemaDiffPlan> {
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
                    let old_cs = old_supports_cs.then_some(old_col.character_set.as_deref()).flatten();
                    let new_cs = new_supports_cs.then_some(col.character_set.as_deref()).flatten();
                    let old_coll = old_supports_cs.then_some(old_col.collation.as_deref()).flatten();
                    let new_coll = new_supports_cs.then_some(col.collation.as_deref()).flatten();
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
            statements.push(format!(
                "ALTER TABLE {target}\n  ADD PRIMARY KEY ({cols});"
            ));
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
    diff_foreign_keys(d, &target, &remapped_fks, &after.foreign_keys, &mut statements);
    diff_checks(d, &target, &old.checks, &after.checks, false, &mut statements);
    diff_triggers(d, sc, &after.name, &old.triggers, &after.triggers, &mut statements);

    if old.engine != after.engine {
        if let Some(eng) = after.engine.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            statements.push(format!("ALTER TABLE {target}\n  ENGINE = {eng};"));
        }
    }

    if old.charset != after.charset {
        if let Some(cs) = after.charset.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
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

fn diff_postgres(old: &TableMetadata, after: &TableDraft) -> Result<SchemaDiffPlan> {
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
                        statements.push(format!(
                            "COMMENT ON COLUMN {target}.{col_q} IS {cmt};"
                        ));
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
            !(constraint_backed
                && ix.columns.iter().any(|c| dropped_cols.contains(c.as_str())))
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

    diff_indexes(d, sc, &after.name, &old_indexes, &after.indexes, &mut statements);
    diff_foreign_keys(d, &target, &old_fks, &after.foreign_keys, &mut statements);
    diff_checks(
        d,
        &target,
        &old.checks,
        &after.checks,
        !dropped_cols.is_empty(),
        &mut statements,
    );
    diff_triggers(d, sc, &after.name, &old.triggers, &after.triggers, &mut statements);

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
        if let Some(owner) = after.owner.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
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

fn diff_indexes(
    dialect: Dialect,
    schema: Option<&str>,
    table: &str,
    old: &[IndexInfo],
    new: &[IndexInfo],
    out: &mut Vec<String>,
) {
    let target = quote_table(dialect, schema, table);
    let is_autoindex = |idx: &IndexInfo| {
        dialect == Dialect::Sqlite && idx.name.starts_with("sqlite_autoindex_")
    };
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

fn diff_foreign_keys(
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

fn diff_triggers(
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

fn diff_checks(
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
            character_set: None,
            collation: None,
            extra: None,
            nullable: true,
            primary_key: false,
            auto_increment: false,
            default_value: None,
            comment: None,
            ordinal,
        }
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
            character_set: None,
            collation: None,
            extra: None,
            nullable: true,
            primary_key: false,
            auto_increment: false,
            default_value: None,
            comment: None,
        }
    }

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
            owner: None,
            primary_key_name: None,
            columns: vec![
                ColumnInfo {
                    nullable: false,
                    primary_key: true,
                    auto_increment: true,
                    ..info_col("id", "INTEGER", 0)
                },
                ColumnInfo {
                    nullable: false,
                    ..info_col("name", "TEXT", 1)
                },
                info_col("age", "TEXT", 2),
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
    fn postgres_single_alter_matches_navicat_without_begin_commit() {
        let old = TableMetadata {
            dialect: Dialect::Postgres,
            database: Some("navidog_test".into()),
            schema: Some("public".into()),
            name: "orders".into(),
            engine: None,
            charset: None,
            collation: None,
            comment: None,
            owner: Some("navidog".into()),
            primary_key_name: Some("orders_pkey".into()),
            columns: vec![ColumnInfo {
                nullable: false,
                ..info_col("order_number", "varchar", 1)
            }],
            indexes: Vec::new(),
            foreign_keys: Vec::new(),
            checks: Vec::new(),
            triggers: Vec::new(),
        };
        let mut after = TableDraft::from_metadata(&old);
        after.columns[0].nullable = true;

        let plan = diff_table_draft(Some(&old), &after).unwrap();
        assert_eq!(
            plan.statements,
            vec!["ALTER TABLE \"public\".\"orders\"\n  ALTER COLUMN \"order_number\" DROP NOT NULL;"]
        );
    }

    #[test]
    fn builds_navicat_style_create_table_with_owner_and_comments() {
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
                character_set: None,
                collation: None,
                extra: None,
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
            owner: Some("navidog".into()),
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
        let sql = statements.join("\n\n");
        assert!(sql.contains("\"address_id\" int8 NOT NULL DEFAULT nextval('addresses_address_id_seq'::regclass)"), "{sql}");
        assert!(sql.contains("\"address_type\" \"public\".\"address_kind\" NOT NULL DEFAULT 'shipping'::address_kind"), "{sql}");
        assert!(sql.contains("\"recipient\" varchar(120) NOT NULL"), "{sql}");
        assert!(sql.contains("\"country_code\" char(2) NOT NULL"), "{sql}");
        assert!(sql.contains("\"latitude\" float8"), "{sql}");
        assert!(sql.contains("\"is_default\" bool NOT NULL DEFAULT false"), "{sql}");
        assert!(sql.contains("\"created_at\" timestamptz(6) NOT NULL DEFAULT now()"), "{sql}");
        assert!(sql.contains("CONSTRAINT \"addresses_pkey\" PRIMARY KEY (\"address_id\")"), "{sql}");
        assert!(sql.contains("CONSTRAINT \"addresses_user_id_fkey\" FOREIGN KEY (\"user_id\") REFERENCES \"public\".\"users\" (\"user_id\") ON DELETE CASCADE ON UPDATE NO ACTION"), "{sql}");
        assert!(sql.contains("ALTER TABLE \"public\".\"addresses\"\n  OWNER TO \"navidog\";"), "{sql}");
        assert!(sql.contains("COMMENT ON COLUMN \"public\".\"addresses\".\"country_code\" IS 'ISO 3166-1 alpha-2 country code.';"), "{sql}");
        assert!(sql.contains("COMMENT ON TABLE \"public\".\"addresses\" IS 'Postal addresses belonging to a user.';"), "{sql}");
    }

    #[test]
    fn postgres_identity_transitions_preserve_sequence_and_order_defaults() {
        let old = TableMetadata {
            dialect: Dialect::Postgres,
            database: Some("app".into()),
            schema: Some("public".into()),
            name: "items".into(),
            engine: None,
            charset: None,
            collation: None,
            comment: None,
            owner: None,
            primary_key_name: Some("items_pkey".into()),
            columns: vec![
                ColumnInfo {
                    nullable: false,
                    primary_key: true,
                    auto_increment: true,
                    identity_kind: Some("by default".into()),
                    ..info_col("id", "int8", 1)
                },
                ColumnInfo {
                    nullable: false,
                    default_value: Some("0".into()),
                    ..info_col("seq_no", "int4", 2)
                },
            ],
            indexes: Vec::new(),
            foreign_keys: Vec::new(),
            checks: Vec::new(),
            triggers: Vec::new(),
        };

        // Switching identity kind uses SET GENERATED instead of DROP+ADD.
        let mut switched = TableDraft::from_metadata(&old);
        switched.columns[0].identity_kind = Some("always".into());
        let plan = diff_table_draft(Some(&old), &switched).unwrap();
        assert_eq!(
            plan.statements,
            vec!["ALTER TABLE \"public\".\"items\"\n  ALTER COLUMN \"id\" SET GENERATED ALWAYS;"]
        );

        // Replacing a DEFAULT with IDENTITY drops DEFAULT before ADD GENERATED.
        let mut to_identity = TableDraft::from_metadata(&old);
        to_identity.columns[1].identity_kind = Some("by default".into());
        to_identity.columns[1].auto_increment = true;
        to_identity.columns[1].default_value = None;
        let plan = diff_table_draft(Some(&old), &to_identity).unwrap();
        let drop_def = plan
            .statements
            .iter()
            .position(|s| s.contains("DROP DEFAULT"))
            .expect("DROP DEFAULT");
        let add_id = plan
            .statements
            .iter()
            .position(|s| s.contains("ADD GENERATED BY DEFAULT AS IDENTITY"))
            .expect("ADD GENERATED");
        assert!(drop_def < add_id, "{:?}", plan.statements);

        // Replacing IDENTITY with a DEFAULT drops IDENTITY before SET DEFAULT.
        let mut to_default = TableDraft::from_metadata(&old);
        to_default.columns[0].identity_kind = None;
        to_default.columns[0].auto_increment = false;
        to_default.columns[0].default_value = Some("nextval('items_id_seq'::regclass)".into());
        let plan = diff_table_draft(Some(&old), &to_default).unwrap();
        let drop_id = plan
            .statements
            .iter()
            .position(|s| s.contains("DROP IDENTITY"))
            .expect("DROP IDENTITY");
        let set_def = plan
            .statements
            .iter()
            .position(|s| s.contains("SET DEFAULT"))
            .expect("SET DEFAULT");
        assert!(drop_id < set_def, "{:?}", plan.statements);
    }

    #[test]
    fn postgres_rename_column_keeps_indexes_and_fks_and_diffs_checks() {
        let old = TableMetadata {
            dialect: Dialect::Postgres,
            database: Some("app".into()),
            schema: Some("public".into()),
            name: "orders".into(),
            engine: None,
            charset: None,
            collation: None,
            comment: None,
            owner: None,
            primary_key_name: Some("orders_pkey".into()),
            columns: vec![
                ColumnInfo {
                    nullable: false,
                    primary_key: true,
                    ..info_col("id", "int8", 1)
                },
                ColumnInfo {
                    nullable: false,
                    ..info_col("user_id", "int8", 2)
                },
                ColumnInfo {
                    nullable: false,
                    ..info_col("total", "numeric", 3)
                },
            ],
            indexes: vec![IndexInfo {
                name: "idx_orders_user".into(),
                columns: vec!["user_id".into()],
                unique: false,
                primary: false,
                method: Some("btree".into()),
                predicate: None,
                constraint_name: None,
                include_columns: vec![],
            }],
            foreign_keys: vec![ForeignKeyInfo {
                name: "orders_user_fkey".into(),
                columns: vec!["user_id".into()],
                ref_schema: Some("public".into()),
                ref_table: "users".into(),
                ref_columns: vec!["id".into()],
                on_update: Some("NO ACTION".into()),
                on_delete: Some("CASCADE".into()),
            }],
            checks: vec![CheckConstraintInfo {
                name: "chk_total_pos".into(),
                expression: "CHECK (total >= 0)".into(),
            }],
            triggers: Vec::new(),
        };

        let mut after = TableDraft::from_metadata(&old);
        // Rename `user_id` -> `customer_id` (UI updates index/FK column refs in lockstep).
        after.columns[1].name = "customer_id".into();
        after.indexes[0].columns = vec!["customer_id".into()];
        after.foreign_keys[0].columns = vec!["customer_id".into()];
        // Edit check constraint.
        after.checks[0].expression = "total > 0".into();

        let plan = diff_table_draft(Some(&old), &after).unwrap();
        let sql = plan.statements.join("\n");
        assert!(sql.contains("RENAME COLUMN \"user_id\" TO \"customer_id\""), "{sql}");
        assert!(!sql.contains("DROP INDEX"), "rename must not drop index: {sql}");
        assert!(!sql.contains("orders_user_fkey"), "rename must not touch FK: {sql}");
        assert!(sql.contains("DROP CONSTRAINT \"chk_total_pos\""), "{sql}");
        assert!(sql.contains("ADD CONSTRAINT \"chk_total_pos\" CHECK (total > 0)"), "{sql}");
    }

    #[test]
    fn postgres_pk_and_column_drops_skip_cascaded_constraints() {
        let old = TableMetadata {
            dialect: Dialect::Postgres,
            database: Some("app".into()),
            schema: Some("public".into()),
            name: "t".into(),
            engine: None,
            charset: None,
            collation: None,
            comment: None,
            owner: None,
            primary_key_name: Some("t_pkey".into()),
            columns: vec![
                ColumnInfo {
                    nullable: false,
                    primary_key: true,
                    ..info_col("id", "int8", 1)
                },
                info_col("email", "text", 2),
                info_col("org_id", "int8", 3),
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
            foreign_keys: vec![ForeignKeyInfo {
                name: "t_org_fkey".into(),
                columns: vec!["org_id".into()],
                ref_schema: Some("public".into()),
                ref_table: "orgs".into(),
                ref_columns: vec!["id".into()],
                on_update: None,
                on_delete: None,
            }],
            checks: Vec::new(),
            triggers: Vec::new(),
        };

        let mut after = TableDraft::from_metadata(&old);
        after.columns.retain(|c| c.name == "id");
        after.indexes.clear();
        after.foreign_keys.clear();

        let plan = diff_table_draft(Some(&old), &after).unwrap();
        let sql = plan.statements.join("\n");
        assert!(sql.contains("DROP COLUMN \"email\""), "{sql}");
        assert!(sql.contains("DROP COLUMN \"org_id\""), "{sql}");
        assert!(!sql.contains("DROP CONSTRAINT \"t_email_key\""), "{sql}");
        assert!(!sql.contains("DROP CONSTRAINT \"t_org_fkey\""), "{sql}");
    }

    #[test]
    fn postgres_gin_and_partial_and_constraint_indexes_render_faithfully() {
        let draft = TableDraft {
            dialect: Dialect::Postgres,
            database: Some("app".into()),
            schema: Some("public".into()),
            name: "t".into(),
            engine: None,
            charset: None,
            collation: None,
            comment: None,
            owner: None,
            primary_key_name: None,
            columns: vec![
                col_for_test("email", "text"),
                col_for_test("tags", "jsonb"),
                col_for_test("active", "bool"),
            ],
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
                    name: "idx_t_tags_gin".into(),
                    columns: vec!["tags".into()],
                    unique: false,
                    primary: false,
                    method: Some("gin".into()),
                    predicate: None,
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
        let sql = build_create_table_sql(&draft).unwrap().join("\n");
        assert!(sql.contains("CREATE UNIQUE INDEX \"uq_active_email\" ON \"public\".\"t\" (\"email\") WHERE (active);"), "{sql}");
        assert!(sql.contains("CREATE INDEX \"idx_t_tags_gin\" ON \"public\".\"t\" USING gin (\"tags\");"), "{sql}");
        assert!(sql.contains("CONSTRAINT \"t_code_key\" UNIQUE (\"email\") INCLUDE (\"active\")"), "{sql}");
        assert!(!sql.contains("CREATE UNIQUE INDEX \"t_code_key\""), "{sql}");
    }

    #[test]
    fn mysql_modify_column_and_table_options_and_checks() {
        let old = TableMetadata {
            dialect: Dialect::MySql,
            database: Some("shop".into()),
            schema: Some("shop".into()),
            name: "products".into(),
            engine: Some("InnoDB".into()),
            charset: Some("utf8mb4".into()),
            collation: Some("utf8mb4_0900_ai_ci".into()),
            comment: None,
            owner: None,
            primary_key_name: None,
            columns: vec![ColumnInfo {
                nullable: false,
                type_length: Some(10),
                type_scale: Some(2),
                type_suffix: Some("unsigned".into()),
                ..info_col("price", "decimal", 1)
            }],
            indexes: Vec::new(),
            foreign_keys: Vec::new(),
            checks: Vec::new(),
            triggers: Vec::new(),
        };
        let mut after = TableDraft::from_metadata(&old);
        after.columns[0].nullable = true;
        after.engine = Some("MyISAM".into());
        after.checks.push(CheckConstraintInfo {
            name: "chk_price".into(),
            expression: "price >= 0".into(),
        });

        let plan = diff_table_draft(Some(&old), &after).unwrap();
        let sql = plan.statements.join("\n");
        assert!(sql.contains("MODIFY COLUMN `price` decimal(10,2) unsigned;"), "{sql}");
        assert!(sql.contains("ENGINE = MyISAM;"), "{sql}");
        assert!(sql.contains("ADD CONSTRAINT `chk_price` CHECK (price >= 0);"), "{sql}");
    }

    #[test]
    fn mysql_unsigned_suffix_stays_after_dimensions() {
        let (dec_base, dec_len, dec_scale, dec_suffix) =
            navidog_db::split_type_args("decimal(10,2) unsigned zerofill");
        assert_eq!(dec_base, "decimal");
        assert_eq!((dec_len, dec_scale), (Some(10), Some(2)));
        assert_eq!(dec_suffix.as_deref(), Some("unsigned zerofill"));

        let mut draft_col = col_for_test("amount", "decimal");
        draft_col.type_length = dec_len;
        draft_col.type_scale = dec_scale;
        draft_col.type_suffix = dec_suffix;
        assert_eq!(
            format_type_ref(Dialect::MySql, &draft_col),
            "decimal(10,2) unsigned zerofill"
        );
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
            normalize_type_key("public.\"size  code\""),
            normalize_type_key("public.\"size code\"")
        );
        assert_ne!(
            normalize_type_key("public.\"Size\""),
            normalize_type_key("public.\"size\"")
        );
    }

    #[test]
    fn diffs_triggers_and_skips_incomplete_fks() {
        let mut id = info_col("id", "int8", 1);
        id.primary_key = true;
        id.nullable = false;
        let old = TableMetadata {
            dialect: Dialect::Postgres,
            database: Some("app".into()),
            schema: Some("public".into()),
            name: "orders".into(),
            engine: None,
            charset: None,
            collation: None,
            comment: None,
            owner: None,
            primary_key_name: Some("orders_pkey".into()),
            columns: vec![id],
            indexes: Vec::new(),
            foreign_keys: Vec::new(),
            checks: Vec::new(),
            triggers: vec![TriggerInfo {
                name: "trg_old".into(),
                timing: String::new(),
                event: String::new(),
                body: "CREATE TRIGGER trg_old AFTER INSERT ON public.orders FOR EACH ROW EXECUTE FUNCTION fn_old()".into(),
                created: None,
            }],
        };

        let mut after = TableDraft::from_metadata(&old);
        after.triggers = vec![TriggerInfo {
            name: "trg_new".into(),
            timing: "AFTER".into(),
            event: "UPDATE".into(),
            body: "EXECUTE FUNCTION fn_new()".into(),
            created: None,
        }];
        // Incomplete FK (empty ref_columns) must not emit invalid SQL.
        after.foreign_keys.push(ForeignKeyInfo {
            name: "fk_incomplete".into(),
            columns: vec!["id".into()],
            ref_schema: Some("public".into()),
            ref_table: "users".into(),
            ref_columns: Vec::new(),
            on_update: None,
            on_delete: None,
        });

        let plan = diff_table_draft(Some(&old), &after).unwrap();
        assert_eq!(
            plan.statements,
            vec![
                "DROP TRIGGER IF EXISTS \"trg_old\" ON \"public\".\"orders\";",
                "CREATE TRIGGER \"trg_new\" AFTER UPDATE ON \"public\".\"orders\"\n  FOR EACH ROW\n  EXECUTE FUNCTION fn_new();",
            ]
        );
    }

    #[test]
    fn mysql_and_mariadb_omit_charset_and_collation_for_numeric_types() {
        for dialect in [Dialect::MySql, Dialect::MariaDb] {
            let mut old_col = info_col("code", "varchar(64)", 1);
            old_col.type_base = "varchar".into();
            old_col.type_length = Some(64);
            old_col.character_set = Some("utf8mb4".into());
            old_col.collation = Some("utf8mb4_unicode_ci".into());

            let old = TableMetadata {
                dialect,
                database: Some("app".into()),
                schema: Some("app".into()),
                name: "items".into(),
                engine: Some("InnoDB".into()),
                charset: Some("utf8mb4".into()),
                collation: Some("utf8mb4_unicode_ci".into()),
                comment: None,
                owner: None,
                primary_key_name: None,
                columns: vec![old_col],
                indexes: Vec::new(),
                foreign_keys: Vec::new(),
                checks: Vec::new(),
                triggers: Vec::new(),
            };

            let mut after = TableDraft::from_metadata(&old);
            // Switching type to int while stale character_set/collation remain on the draft.
            after.columns[0].type_base = "int".into();
            after.columns[0].type_length = None;
            after.columns[0].data_type = "int".into();

            let modify_plan = diff_table_draft(Some(&old), &after).unwrap();
            assert_eq!(modify_plan.statements.len(), 1);
            assert!(
                !modify_plan.statements[0].contains("CHARACTER SET")
                    && !modify_plan.statements[0].contains("COLLATE"),
                "unexpected charset/collation in MODIFY COLUMN: {}",
                modify_plan.statements[0]
            );

            // CREATE TABLE uses the same column formatter.
            let create_plan = diff_table_draft(None, &after).unwrap();
            assert!(!create_plan.statements[0].contains("CHARACTER SET utf8mb4"));
            assert!(!create_plan.statements[0].contains("COLLATE utf8mb4_unicode_ci"));
        }
    }

    #[test]
    fn postgres_preserves_schema_qualified_and_dotted_collations() {
        let mut custom = ColumnDraft::from(&info_col("a", "text", 1));
        custom.original_name = None;
        custom.collation = Some("\"private\".\"casefold\"".into());
        let mut builtin = ColumnDraft::from(&info_col("b", "text", 2));
        builtin.original_name = None;
        builtin.collation = Some("en_US.utf8".into());

        let draft = TableDraft {
            dialect: Dialect::Postgres,
            database: Some("app".into()),
            schema: Some("public".into()),
            name: "docs".into(),
            engine: None,
            charset: None,
            collation: None,
            comment: None,
            owner: None,
            primary_key_name: None,
            columns: vec![custom, builtin],
            indexes: Vec::new(),
            foreign_keys: Vec::new(),
            checks: Vec::new(),
            triggers: Vec::new(),
        };

        let plan = diff_table_draft(None, &draft).unwrap();
        assert!(plan.statements[0].contains("COLLATE \"private\".\"casefold\""));
        assert!(plan.statements[0].contains("COLLATE \"en_US.utf8\""));
    }

    #[test]
    fn postgres_diffs_column_collation_changes() {
        let mut old_col = info_col("title", "text", 1);
        old_col.type_base = "text".into();
        let old = TableMetadata {
            dialect: Dialect::Postgres,
            database: Some("app".into()),
            schema: Some("public".into()),
            name: "posts".into(),
            engine: None,
            charset: None,
            collation: None,
            comment: None,
            owner: None,
            primary_key_name: None,
            columns: vec![old_col],
            indexes: Vec::new(),
            foreign_keys: Vec::new(),
            checks: Vec::new(),
            triggers: Vec::new(),
        };
        let mut after = TableDraft::from_metadata(&old);
        after.columns[0].collation = Some("\"private\".\"casefold\"".into());

        let plan = diff_table_draft(Some(&old), &after).unwrap();
        assert_eq!(
            plan.statements,
            vec!["ALTER TABLE \"public\".\"posts\"\n  ALTER COLUMN \"title\" TYPE text COLLATE \"private\".\"casefold\";"]
        );
    }

    #[test]
    fn mysql_maps_fulltext_and_spatial_to_index_kinds_not_using_methods() {
        let draft = TableDraft {
            dialect: Dialect::MySql,
            database: Some("app".into()),
            schema: Some("app".into()),
            name: "docs".into(),
            engine: Some("InnoDB".into()),
            charset: None,
            collation: None,
            comment: None,
            owner: None,
            primary_key_name: None,
            columns: vec![
                ColumnDraft::from(&info_col("body", "text", 1)),
                ColumnDraft::from(&info_col("geom", "geometry", 2)),
            ],
            indexes: vec![
                IndexInfo {
                    name: "idx_body_ft".into(),
                    columns: vec!["body".into()],
                    unique: false,
                    primary: false,
                    method: Some("FULLTEXT".into()),
                    predicate: None,
                    include_columns: Vec::new(),
                    constraint_name: None,
                },
                IndexInfo {
                    name: "idx_geom_sp".into(),
                    columns: vec!["geom".into()],
                    unique: false,
                    primary: false,
                    method: Some("SPATIAL".into()),
                    predicate: None,
                    include_columns: Vec::new(),
                    constraint_name: None,
                },
            ],
            foreign_keys: Vec::new(),
            checks: Vec::new(),
            triggers: Vec::new(),
        };
        let plan = diff_table_draft(None, &draft).unwrap();
        let joined = plan.statements.join("\n");
        assert!(joined.contains("CREATE FULLTEXT INDEX `idx_body_ft`"), "{joined}");
        assert!(joined.contains("CREATE SPATIAL INDEX `idx_geom_sp`"), "{joined}");
        assert!(!joined.contains("USING FULLTEXT") && !joined.contains("USING SPATIAL"), "{joined}");
    }
}
