use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::config::Dialect;

/// One executed SQL statement recorded in the local history log.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SqlHistoryEntry {
    pub id: String,
    pub connection_id: String,
    pub connection_name: String,
    pub database: Option<String>,
    pub dialect: Dialect,
    pub sql: String,
    pub executed_at: DateTime<Utc>,
    pub elapsed_ms: u64,
    pub rows_affected: Option<u64>,
    pub error: Option<String>,
}

#[cfg(feature = "nsh")]
impl nsh_core::element::JsValue for SqlHistoryEntry {
    fn ts_type(types: &mut nsh_core::element::TsTypes) -> String {
        types.declare("SqlHistoryEntry", |types| {
            let dialect_ts = <Dialect as nsh_core::element::JsValue>::ts_type(types);
            format!(
                "export interface SqlHistoryEntry {{\n  id: string;\n  connectionId: string;\n  connectionName: string;\n  database?: string | null;\n  dialect: {dialect_ts};\n  sql: string;\n  executedAt: string;\n  elapsedMs: number;\n  rowsAffected?: number | null;\n  error?: string | null;\n}}"
            )
        });
        "SqlHistoryEntry".into()
    }

    fn from_js(value: nsh_core::element::JsIn<'_>) -> Result<Self, nsh_core::element::PropError> {
        let json = value.to_json()?;
        serde_json::from_value(json)
            .map_err(|e| nsh_core::element::PropError(format!("invalid SqlHistoryEntry: {e}")))
    }

    fn to_js<'a>(
        &self,
        host: &'a dyn nsh_core::element::JsHost,
    ) -> Result<nsh_core::element::JsOwned<'a>, nsh_core::element::PropError> {
        use nsh_core::element::JsOwned;
        let obj = host.new_object()?;
        host.set_field(obj, "id", self.id.to_js(host)?.into_raw())?;
        host.set_field(obj, "connectionId", self.connection_id.to_js(host)?.into_raw())?;
        host.set_field(obj, "connectionName", self.connection_name.to_js(host)?.into_raw())?;
        if let Some(db) = &self.database {
            host.set_field(obj, "database", db.to_js(host)?.into_raw())?;
        }
        host.set_field(obj, "dialect", self.dialect.to_js(host)?.into_raw())?;
        host.set_field(obj, "sql", self.sql.to_js(host)?.into_raw())?;
        host.set_field(
            obj,
            "executedAt",
            self.executed_at
                .to_rfc3339_opts(chrono::SecondsFormat::AutoSi, true)
                .to_js(host)?
                .into_raw(),
        )?;
        host.set_field(obj, "elapsedMs", self.elapsed_ms.to_js(host)?.into_raw())?;
        if let Some(rows) = self.rows_affected {
            host.set_field(obj, "rowsAffected", rows.to_js(host)?.into_raw())?;
        }
        if let Some(err) = &self.error {
            host.set_field(obj, "error", err.to_js(host)?.into_raw())?;
        }
        Ok(JsOwned::new(host, obj))
    }
}

/// Maximum SQL byte length persisted per history entry to keep `sql_history.json` bounded.
pub const MAX_HISTORY_SQL_BYTES: usize = 64 * 1024;
const HISTORY_TRUNCATION_SUFFIX: &str = "\n-- [truncated]";

pub(crate) fn truncate_history_sql(sql: String) -> String {
    if sql.len() <= MAX_HISTORY_SQL_BYTES {
        return sql;
    }
    let mut end = MAX_HISTORY_SQL_BYTES.saturating_sub(HISTORY_TRUNCATION_SUFFIX.len());
    while end > 0 && !sql.is_char_boundary(end) {
        end -= 1;
    }
    let mut out = String::with_capacity(end + HISTORY_TRUNCATION_SUFFIX.len());
    out.push_str(&sql[..end]);
    out.push_str(HISTORY_TRUNCATION_SUFFIX);
    out
}

impl SqlHistoryEntry {
    pub fn success(
        connection_id: impl Into<String>,
        connection_name: impl Into<String>,
        database: Option<String>,
        dialect: Dialect,
        sql: impl Into<String>,
        elapsed_ms: u64,
        rows_affected: Option<u64>,
    ) -> Self {
        Self {
            id: Uuid::new_v4().to_string(),
            connection_id: connection_id.into(),
            connection_name: connection_name.into(),
            database,
            dialect,
            sql: truncate_history_sql(sql.into()),
            executed_at: Utc::now(),
            elapsed_ms,
            rows_affected,
            error: None,
        }
    }

    pub fn failure(
        connection_id: impl Into<String>,
        connection_name: impl Into<String>,
        database: Option<String>,
        dialect: Dialect,
        sql: impl Into<String>,
        elapsed_ms: u64,
        error: impl Into<String>,
    ) -> Self {
        Self {
            id: Uuid::new_v4().to_string(),
            connection_id: connection_id.into(),
            connection_name: connection_name.into(),
            database,
            dialect,
            sql: truncate_history_sql(sql.into()),
            executed_at: Utc::now(),
            elapsed_ms,
            rows_affected: None,
            error: Some(error.into()),
        }
    }
}

/// Reusable SQL snippet stored locally by the user.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct SqlSnippet {
    pub id: String,
    pub title: String,
    pub dialect: Option<Dialect>,
    pub tags: Vec<String>,
    pub body: String,
}

impl SqlSnippet {
    pub fn new(title: impl Into<String>, body: impl Into<String>, dialect: Option<Dialect>) -> Self {
        Self {
            id: Uuid::new_v4().to_string(),
            title: title.into(),
            dialect,
            tags: Vec::new(),
            body: body.into(),
        }
    }
}
