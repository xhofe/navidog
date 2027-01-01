use navidog_core::Dialect;
use navidog_db::{
    CheckConstraintInfo, ColumnInfo, ForeignKeyInfo, IndexInfo, TableMetadata, TriggerInfo,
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
