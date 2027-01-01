use navidog_core::Dialect;
use navidog_db::{
    CheckConstraintInfo, ColumnInfo, ForeignKeyInfo, IndexInfo, TriggerInfo, quote_ident,
    quote_string, quote_table,
};

use crate::types::ColumnDraft;

pub(crate) fn format_type_ref(dialect: Dialect, col: &ColumnDraft) -> String {
    let base = col.type_base.trim();
    if base.is_empty() {
        let dt = col.data_type.trim();
        return if dt.is_empty() {
            "TEXT".to_owned()
        } else {
            dt.to_owned()
        };
    }
    let with_suffix =
        |text: String| match col.type_suffix.as_deref().filter(|s| !s.trim().is_empty()) {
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

/// Normalized comparison key for a column type. Lowercases and collapses
/// whitespace runs only outside quoted contents (single-quoted literals and
/// double-quoted identifiers), so `enum('a  b','c')` vs `enum('a b','c')` and
/// `"size  code"` vs `"size code"` stay distinct.
pub(crate) fn normalize_type_key(raw: &str) -> String {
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

pub(crate) fn type_key(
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

pub(crate) fn draft_type_key(col: &ColumnDraft) -> String {
    type_key(
        &col.type_base,
        col.type_schema.as_deref(),
        col.type_length,
        col.type_scale,
        col.type_suffix.as_deref(),
        &col.data_type,
    )
}

pub(crate) fn info_type_key(col: &ColumnInfo) -> String {
    type_key(
        &col.type_base,
        col.type_schema.as_deref(),
        col.type_length,
        col.type_scale,
        col.type_suffix.as_deref(),
        &col.data_type,
    )
}

pub(crate) fn include_clause(dialect: Dialect, idx: &IndexInfo) -> String {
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

pub(crate) fn normalized_index_method(method: Option<&str>) -> String {
    let m = method.unwrap_or("").trim().to_ascii_lowercase();
    if m.is_empty() { "btree".to_owned() } else { m }
}

pub(crate) fn mysql_index_kind_prefix(
    dialect: Dialect,
    method: Option<&str>,
) -> Option<&'static str> {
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

pub(crate) fn using_method_clause(dialect: Dialect, method: Option<&str>) -> String {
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

pub(crate) fn normalize_pg_identity(kind: Option<&str>) -> Option<&'static str> {
    match kind?.trim().to_ascii_lowercase().as_str() {
        "always" => Some("always"),
        "by default" => Some("by default"),
        _ => None,
    }
}

/// Resolves the effective PostgreSQL identity mode for a draft column.
/// Falls back to `"by default"` when `auto_increment` is checked without a
/// `nextval(...)` serial default so checking Auto Inc always emits valid DDL.
pub(crate) fn effective_draft_pg_identity(col: &ColumnDraft) -> Option<&'static str> {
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

pub(crate) fn pg_identity_clause(kind: &str) -> Option<&'static str> {
    match kind {
        "always" => Some("GENERATED ALWAYS AS IDENTITY"),
        "by default" => Some("GENERATED BY DEFAULT AS IDENTITY"),
        _ => None,
    }
}

pub(crate) fn pg_set_generated_clause(kind: &str) -> Option<&'static str> {
    match kind {
        "always" => Some("SET GENERATED ALWAYS"),
        "by default" => Some("SET GENERATED BY DEFAULT"),
        _ => None,
    }
}

/// Returns true if a MySQL/MariaDB column type accepts `CHARACTER SET` / `COLLATE` clauses.
pub(crate) fn mysql_type_supports_charset(base: &str, data_type: &str) -> bool {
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
pub(crate) fn is_pg_quoted_ident_chain(s: &str) -> bool {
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
pub(crate) fn format_pg_collation_ref(coll: &str) -> String {
    let trimmed = coll.trim();
    if is_pg_quoted_ident_chain(trimmed) {
        return trimmed.to_owned();
    }
    quote_ident(Dialect::Postgres, trimmed)
}

pub(crate) fn format_column_def(dialect: Dialect, col: &ColumnDraft, inline_pk: bool) -> String {
    let mut parts = vec![
        quote_ident(dialect, &col.name),
        format_type_ref(dialect, col),
    ];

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

pub(crate) fn format_fk_clause(dialect: Dialect, fk: &ForeignKeyInfo) -> Option<String> {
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

pub(crate) fn format_create_index_sql(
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
        (
            quote_table(dialect, schema, &idx.name),
            quote_ident(dialect, table),
        )
    } else {
        (
            quote_ident(dialect, &idx.name),
            quote_table(dialect, schema, table),
        )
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

pub(crate) fn format_create_trigger_sql(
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
    if upper.starts_with("CREATE ")
        || upper.starts_with("CREATE\n")
        || upper.starts_with("CREATE\t")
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

pub(crate) fn format_check_clause(dialect: Dialect, chk: &CheckConstraintInfo) -> Option<String> {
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
        Some(format!(
            "CONSTRAINT {} {body}",
            quote_ident(dialect, &chk.name)
        ))
    }
}
