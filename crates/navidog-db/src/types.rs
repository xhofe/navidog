use std::borrow::Cow;
use std::collections::BTreeMap;

use navidog_core::Dialect;
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Lossless typed cell value exchanged across drivers, data grid, and query workbench.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "type", content = "value", rename_all = "camelCase")]
pub enum CellValue {
    Null,
    Bool(bool),
    Int(#[ts(type = "number")] i64),
    Uint(#[ts(type = "number")] u64),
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
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum ObjectKind {
    Table,
    View,
    Function,
    Procedure,
    Trigger,
    Event,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(optional_fields = nullable)]
pub struct DatabaseInfo {
    pub name: String,
    pub charset: Option<String>,
    pub collation: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(optional_fields = nullable)]
pub struct SchemaInfo {
    pub name: String,
    pub owner: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(optional_fields = nullable)]
pub struct ObjectSummary {
    pub name: String,
    pub kind: ObjectKind,
    pub schema: Option<String>,
    #[ts(type = "number | null")]
    pub row_count: Option<u64>,
    #[ts(type = "number | null")]
    pub data_length: Option<u64>,
    pub engine: Option<String>,
    pub comment: Option<String>,
    pub updated_at: Option<String>,
    /// Argument list without parentheses (`integer, text`). Set for routines so
    /// overloads can be told apart. Absent for tables and the other kinds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity_args: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(optional_fields = nullable)]
pub struct ColumnInfo {
    pub name: String,
    pub data_type: String,
    pub nullable: bool,
    pub primary_key: bool,
    pub auto_increment: bool,
    pub default_value: Option<String>,
    pub comment: Option<String>,
    pub ordinal: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(optional_fields = nullable)]
pub struct IndexInfo {
    pub name: String,
    pub columns: Vec<String>,
    pub unique: bool,
    pub primary: bool,
    pub method: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(optional_fields = nullable)]
pub struct ForeignKeyInfo {
    pub name: String,
    pub columns: Vec<String>,
    pub ref_schema: Option<String>,
    pub ref_table: String,
    pub ref_columns: Vec<String>,
    pub on_update: Option<String>,
    pub on_delete: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct CheckConstraintInfo {
    pub name: String,
    pub expression: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct TriggerInfo {
    pub name: String,
    pub timing: String,
    pub event: String,
    pub body: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(optional_fields = nullable)]
pub struct TableMetadata {
    pub dialect: Dialect,
    pub database: Option<String>,
    pub schema: Option<String>,
    pub name: String,
    pub engine: Option<String>,
    pub charset: Option<String>,
    pub collation: Option<String>,
    pub comment: Option<String>,
    pub columns: Vec<ColumnInfo>,
    pub indexes: Vec<IndexInfo>,
    pub foreign_keys: Vec<ForeignKeyInfo>,
    pub checks: Vec<CheckConstraintInfo>,
    pub triggers: Vec<TriggerInfo>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum SortDirection {
    Asc,
    Desc,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SortSpec {
    pub column: String,
    pub direction: SortDirection,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum FilterOperator {
    Eq,
    Neq,
    Gt,
    Gte,
    Lt,
    Lte,
    Contains,
    StartsWith,
    EndsWith,
    IsNull,
    IsNotNull,
    In,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(optional_fields = nullable)]
pub struct FilterCondition {
    pub column: String,
    pub operator: FilterOperator,
    pub value: Option<String>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum FilterCombinator {
    #[default]
    And,
    Or,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(optional_fields = nullable)]
pub struct TableReadRequest {
    pub database: Option<String>,
    pub schema: Option<String>,
    pub table: String,
    #[ts(type = "number")]
    pub page: u64,
    #[ts(type = "number")]
    pub page_size: u64,
    pub raw_where: Option<String>,
    pub filters: Vec<FilterCondition>,
    pub filter_combinator: FilterCombinator,
    pub sorts: Vec<SortSpec>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(optional_fields = nullable)]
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
#[serde(rename_all = "camelCase")]
pub struct PageResult {
    pub columns: Vec<ResultColumn>,
    pub rows: Vec<Vec<CellValue>>,
    pub total_rows: Option<u64>,
    pub elapsed_ms: u64,
    pub executed_sql: String,
}

/// Staged row mutation generated by Table Viewer editing.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum RowChange {
    Insert {
        #[ts(type = "Record<string, CellValue>")]
        values: BTreeMap<String, CellValue>,
    },
    Update {
        #[ts(type = "Record<string, CellValue>")]
        key: BTreeMap<String, CellValue>,
        #[ts(type = "Record<string, CellValue>")]
        changes: BTreeMap<String, CellValue>,
    },
    Delete {
        #[ts(type = "Record<string, CellValue>")]
        key: BTreeMap<String, CellValue>,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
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
#[serde(rename_all = "camelCase")]
pub struct QueryExecution {
    pub results: Vec<QueryResultSet>,
    pub total_elapsed_ms: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MaintenanceOutput {
    pub action: MaintenanceAction,
    pub sql: String,
    pub succeeded: bool,
    pub lines: Vec<String>,
    #[ts(type = "number")]
    pub elapsed_ms: u64,
}
