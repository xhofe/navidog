use std::borrow::Cow;
use std::collections::BTreeMap;

use navidog_core::Dialect;
use serde::{Deserialize, Serialize};

/// Lossless typed cell value exchanged across drivers, data grid, and query workbench.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(
    feature = "nsh",
    derive(nsh_core::prelude::JsObject),
    prop(tag = "type", content = "value")
)]
#[serde(tag = "type", content = "value", rename_all = "camelCase")]
pub enum CellValue {
    Null,
    Bool(bool),
    Int(i64),
    Uint(u64),
    Float(f64),
    Text(String),
    Bytes(Vec<u8>),
    Json(String),
}

impl CellValue {
    pub fn is_null(&self) -> bool {
        matches!(self, CellValue::Null)
    }

    /// Borrows display text without allocation for Null, Bool, Text, and Json cells.
    pub fn display_cow(&self) -> Cow<'_, str> {
        match self {
            CellValue::Null => Cow::Borrowed("NULL"),
            CellValue::Bool(b) => Cow::Borrowed(if *b { "true" } else { "false" }),
            CellValue::Int(v) => Cow::Owned(v.to_string()),
            CellValue::Uint(v) => Cow::Owned(v.to_string()),
            CellValue::Float(v) => Cow::Owned(v.to_string()),
            CellValue::Text(s) | CellValue::Json(s) => Cow::Borrowed(s.as_str()),
            CellValue::Bytes(bytes) => {
                use std::fmt::Write as _;
                let preview_len = bytes.len().min(24);
                let mut out = String::with_capacity(2 + preview_len * 3 + 20);
                out.push_str("0x");
                for (i, b) in bytes[..preview_len].iter().enumerate() {
                    if i > 0 {
                        out.push(' ');
                    }
                    let _ = write!(out, "{b:02X}");
                }
                if bytes.len() > 24 {
                    let _ = write!(out, "… ({} B)", bytes.len());
                }
                Cow::Owned(out)
            }
        }
    }

    pub fn display_text(&self) -> String {
        self.display_cow().into_owned()
    }
}

/// Object category inside a database or schema.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::PropEnum))]
#[serde(rename_all = "camelCase")]
pub enum ObjectKind {
    Table,
    View,
    Function,
    Procedure,
    Trigger,
    Event,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct DatabaseInfo {
    pub name: String,
    pub charset: Option<String>,
    pub collation: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct SchemaInfo {
    pub name: String,
    pub owner: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct ObjectSummary {
    pub name: String,
    pub kind: ObjectKind,
    pub schema: Option<String>,
    pub row_count: Option<u64>,
    pub data_length: Option<u64>,
    pub engine: Option<String>,
    pub comment: Option<String>,
    pub updated_at: Option<String>,
    /// Argument list without parentheses (`integer, text`). Set for routines so
    /// overloads can be told apart. Absent for tables and the other kinds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "nsh", prop(skip_none))]
    pub identity_args: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct ColumnInfo {
    pub name: String,
    pub data_type: String,
    /// Short base type name in dialect-native spelling (pg_dump-style for
    /// PostgreSQL, e.g. `int8`, `varchar`, `timestamptz`). Dialect knowledge
    /// stays in the drivers; consumers only see this normalized shape.
    pub type_base: String,
    /// Schema qualifying a user-defined type (e.g. a PostgreSQL enum), if any.
    #[serde(default)]
    pub type_schema: Option<String>,
    /// First type argument: length for `varchar(120)`, precision for `numeric(10,2)`.
    #[serde(default)]
    pub type_length: Option<i32>,
    /// Second type argument: scale for `numeric(10,2)`.
    #[serde(default)]
    pub type_scale: Option<i32>,
    /// Trailing modifier rendered after the arguments (MySQL `unsigned`/`zerofill`).
    #[serde(default)]
    pub type_suffix: Option<String>,
    /// Identity generation kind for PostgreSQL identity columns
    /// (`"always"` / `"by default"`); `None` for non-identity columns.
    #[serde(default)]
    pub identity_kind: Option<String>,
    /// Column character set (MySQL/MariaDB), if distinct/applicable.
    #[serde(default)]
    pub character_set: Option<String>,
    /// Column collation (MySQL/MariaDB/PostgreSQL), if applicable.
    #[serde(default)]
    pub collation: Option<String>,
    /// Raw dialect extra modifiers (e.g. `auto_increment`, `on update CURRENT_TIMESTAMP`).
    #[serde(default)]
    pub extra: Option<String>,
    pub nullable: bool,
    pub primary_key: bool,
    pub auto_increment: bool,
    pub default_value: Option<String>,
    pub comment: Option<String>,
    pub ordinal: u32,
}

/// Splits a dialect type spelling into `(base, length, scale, suffix)`.
/// The suffix is a trailing modifier rendered after the arguments
/// (e.g. MySQL `decimal(10,2) unsigned`). Non-numeric parenthesized args
/// (e.g. MySQL `enum('a','b')`) keep the whole spelling as base so
/// rendering round-trips losslessly.
pub fn split_type_args(raw: &str) -> (String, Option<i32>, Option<i32>, Option<String>) {
    let raw = raw.trim();
    // Single backward scan over trailing modifiers: each step moves `end`
    // left past one token, so total work is linear even for adversarial
    // declared types (e.g. SQLite free-form types with thousands of tokens).
    let split_suffix = |text: &str| -> (String, Option<String>) {
        let trimmed = text.trim_end();
        let lower = trimmed.to_ascii_lowercase();
        let bytes = trimmed.as_bytes();
        let mut end = trimmed.len();
        let mut mods: Vec<&str> = Vec::new();
        'outer: loop {
            for kw in ["unsigned", "zerofill"] {
                let Some(start) = end.checked_sub(kw.len()) else {
                    continue;
                };
                if lower[start..end].eq_ignore_ascii_case(kw)
                    && (start == 0 || bytes[start - 1].is_ascii_whitespace())
                {
                    mods.push(&trimmed[start..end]);
                    end = start;
                    while end > 0 && bytes[end - 1].is_ascii_whitespace() {
                        end -= 1;
                    }
                    continue 'outer;
                }
            }
            break;
        }
        mods.reverse();
        let suffix = if mods.is_empty() {
            None
        } else {
            Some(mods.join(" "))
        };
        (trimmed[..end].to_owned(), suffix)
    };
    let Some(open) = raw.find('(') else {
        let (base, suffix) = split_suffix(raw);
        return (base, None, None, suffix);
    };
    let Some(close) = raw[open..].find(')').map(|i| i + open) else {
        return (raw.to_owned(), None, None, None);
    };
    let args: Vec<&str> = raw[open + 1..close].split(',').map(str::trim).collect();
    let nums: Option<Vec<i32>> = args
        .iter()
        .map(|a| a.parse::<i32>().ok())
        .collect::<Option<Vec<_>>>();
    let Some(nums) = nums else {
        return (raw.to_owned(), None, None, None);
    };
    let suffix_text = raw[close + 1..].trim();
    let suffix = if suffix_text.is_empty() {
        None
    } else {
        Some(suffix_text.to_owned())
    };
    let base = raw[..open].trim_end().to_owned();
    match nums.as_slice() {
        [len] => (base, Some(*len), None, suffix),
        [len, scale, ..] => (base, Some(*len), Some(*scale), suffix),
        _ => (raw.to_owned(), None, None, None),
    }
}

/// Renders `(base, length, scale, suffix)` back to a type spelling, optionally
/// schema-qualified. Callers quote identifiers for DDL when needed.
pub fn join_type_text(
    base: &str,
    schema: Option<&str>,
    length: Option<i32>,
    scale: Option<i32>,
    suffix: Option<&str>,
) -> String {
    let head = match schema {
        Some(s) if !s.is_empty() => format!("{s}.{base}"),
        _ => base.to_owned(),
    };
    let with_args = match (length, scale) {
        (Some(l), Some(s)) => format!("{head}({l},{s})"),
        (Some(l), None) => format!("{head}({l})"),
        _ => head,
    };
    match suffix.filter(|s| !s.trim().is_empty()) {
        Some(s) => format!("{with_args} {s}"),
        None => with_args,
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct IndexInfo {
    pub name: String,
    pub columns: Vec<String>,
    pub unique: bool,
    pub primary: bool,
    pub method: Option<String>,
    /// Partial-index predicate expression (PostgreSQL `WHERE ...`), if any.
    #[serde(default)]
    pub predicate: Option<String>,
    /// Name of the constraint this index backs, if any (PostgreSQL unique/PK).
    #[serde(default)]
    pub constraint_name: Option<String>,
    /// Non-key `INCLUDE` columns (PostgreSQL); never part of the index key.
    #[serde(default)]
    pub include_columns: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct ForeignKeyInfo {
    pub name: String,
    pub columns: Vec<String>,
    pub ref_schema: Option<String>,
    pub ref_table: String,
    pub ref_columns: Vec<String>,
    pub on_update: Option<String>,
    pub on_delete: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct CheckConstraintInfo {
    pub name: String,
    pub expression: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct TriggerInfo {
    pub name: String,
    pub timing: String,
    pub event: String,
    pub body: String,
    #[serde(default)]
    pub created: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct TableMetadata {
    pub dialect: Dialect,
    pub database: Option<String>,
    pub schema: Option<String>,
    pub name: String,
    pub engine: Option<String>,
    pub charset: Option<String>,
    pub collation: Option<String>,
    pub comment: Option<String>,
    /// Table owner role (PostgreSQL), if known.
    #[serde(default)]
    pub owner: Option<String>,
    /// Real PRIMARY KEY constraint name when the dialect names it
    /// (PostgreSQL); `None` for unnamed dialect PKs (MySQL/SQLite).
    #[serde(default)]
    pub primary_key_name: Option<String>,
    pub columns: Vec<ColumnInfo>,
    pub indexes: Vec<IndexInfo>,
    pub foreign_keys: Vec<ForeignKeyInfo>,
    pub checks: Vec<CheckConstraintInfo>,
    pub triggers: Vec<TriggerInfo>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::PropEnum))]
#[serde(rename_all = "camelCase")]
pub enum SortDirection {
    Asc,
    Desc,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct SortSpec {
    pub column: String,
    pub direction: SortDirection,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::PropEnum))]
#[serde(rename_all = "camelCase")]
pub enum FilterOperator {
    Eq,
    Neq,
    Gt,
    Gte,
    Lt,
    Lte,
    Contains,
    NotContains,
    ContainsCi,
    NotContainsCi,
    StartsWith,
    EndsWith,
    Like,
    NotLike,
    IsNull,
    IsNotNull,
    In,
    NotIn,
    Between,
    RawSql,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct FilterCondition {
    pub column: String,
    pub operator: FilterOperator,
    pub value: Option<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::PropEnum))]
#[serde(rename_all = "camelCase")]
pub enum FilterCombinator {
    #[default]
    And,
    Or,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct TableReadRequest {
    pub database: Option<String>,
    pub schema: Option<String>,
    pub table: String,
    pub page: u64,
    pub page_size: u64,
    pub raw_where: Option<String>,
    pub filters: Vec<FilterCondition>,
    pub filter_combinator: FilterCombinator,
    pub sorts: Vec<SortSpec>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct ResultColumn {
    pub name: String,
    pub data_type: String,
    pub primary_key: bool,
    pub foreign_key: bool,
    pub nullable: bool,
    #[serde(default)]
    pub comment: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct PageResult {
    pub columns: Vec<ResultColumn>,
    pub rows: Vec<Vec<CellValue>>,
    pub total_rows: Option<u64>,
    pub elapsed_ms: u64,
    pub executed_sql: String,
}

/// Staged row mutation generated by Table Viewer editing.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject), prop(tag = "kind"))]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum RowChange {
    Insert {
        values: BTreeMap<String, CellValue>,
    },
    Update {
        key: BTreeMap<String, CellValue>,
        changes: BTreeMap<String, CellValue>,
    },
    Delete {
        key: BTreeMap<String, CellValue>,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct QueryResultSet {
    pub statement: String,
    pub columns: Vec<ResultColumn>,
    pub rows: Vec<Vec<CellValue>>,
    pub affected_rows: u64,
    pub elapsed_ms: u64,
    pub message: String,
    /// Target table when the query is a single-table editable SELECT.
    #[serde(default)]
    pub editable_table: Option<String>,
    /// Optional explicit schema for `editable_table`.
    #[serde(default)]
    pub editable_schema: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct QueryExecution {
    pub results: Vec<QueryResultSet>,
    pub total_elapsed_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::PropEnum))]
#[serde(rename_all = "camelCase")]
pub enum MaintenanceAction {
    Analyze,
    Optimize,
    Check,
    Repair,
    Vacuum,
    Reindex,
    IntegrityCheck,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct MaintenanceOutput {
    pub action: MaintenanceAction,
    pub sql: String,
    pub succeeded: bool,
    pub lines: Vec<String>,
    pub elapsed_ms: u64,
}
