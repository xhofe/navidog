//! In-memory ring buffer recording every SQL command sent to a database session
//! (TablePlus-style Command Logger) for real-time inspection and debugging.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use navidog_core::Dialect;
use nsh_core::prelude::*;
use serde::{Deserialize, Serialize};

const MAX_COMMAND_LOG_ENTRIES: usize = 1000;
const MAX_LOG_SQL_BYTES: usize = 16 * 1024;

#[derive(Debug, Clone, Serialize, Deserialize, JsObject)]
#[serde(rename_all = "camelCase")]
pub struct CommandLogEntry {
    pub id: u64,
    pub timestamp_ms: u64,
    pub connection_id: String,
    pub connection_name: String,
    pub database: Option<String>,
    pub dialect: Dialect,
    pub source: String,
    pub sql: String,
    pub elapsed_ms: u64,
    pub rows_affected: Option<u64>,
    pub error: Option<String>,
}

fn log_buffer() -> &'static Mutex<VecDeque<CommandLogEntry>> {
    static BUF: OnceLock<Mutex<VecDeque<CommandLogEntry>>> = OnceLock::new();
    BUF.get_or_init(|| Mutex::new(VecDeque::with_capacity(256)))
}

fn next_log_id() -> u64 {
    static SEQ: AtomicU64 = AtomicU64::new(1);
    SEQ.fetch_add(1, Ordering::Relaxed)
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn truncate_sql(sql: &str) -> String {
    let trimmed = sql.trim();
    if trimmed.len() <= MAX_LOG_SQL_BYTES {
        return trimmed.to_owned();
    }
    let mut end = MAX_LOG_SQL_BYTES;
    while end > 0 && !trimmed.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n-- [truncated]", &trimmed[..end])
}

pub fn record_command_log(
    connection_id: impl Into<String>,
    connection_name: impl Into<String>,
    database: Option<String>,
    dialect: Dialect,
    source: impl Into<String>,
    sql: impl AsRef<str>,
    elapsed_ms: u64,
    rows_affected: Option<u64>,
    error: Option<String>,
) {
    let entry = CommandLogEntry {
        id: next_log_id(),
        timestamp_ms: now_ms(),
        connection_id: connection_id.into(),
        connection_name: connection_name.into(),
        database,
        dialect,
        source: source.into(),
        sql: truncate_sql(sql.as_ref()),
        elapsed_ms,
        rows_affected,
        error,
    };
    if let Ok(mut buf) = log_buffer().lock() {
        buf.push_front(entry);
        while buf.len() > MAX_COMMAND_LOG_ENTRIES {
            buf.pop_back();
        }
    }
}

pub fn list_command_logs(limit: u32, connection_id: Option<&str>) -> Vec<CommandLogEntry> {
    let max_items = (limit as usize).min(MAX_COMMAND_LOG_ENTRIES);
    let Ok(buf) = log_buffer().lock() else {
        return Vec::new();
    };
    buf.iter()
        .filter(|entry| match connection_id {
            Some(cid) if !cid.is_empty() => entry.connection_id == cid,
            _ => true,
        })
        .take(max_items)
        .cloned()
        .collect()
}

pub fn clear_command_logs() {
    if let Ok(mut buf) = log_buffer().lock() {
        buf.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn records_and_filters_command_logs() {
        clear_command_logs();
        record_command_log(
            "c1",
            "Local SQLite",
            Some("main".to_owned()),
            Dialect::Sqlite,
            "table",
            "SELECT * FROM users LIMIT 100",
            4,
            Some(12),
            None,
        );
        record_command_log(
            "c2",
            "Prod PG",
            Some("app".to_owned()),
            Dialect::Postgres,
            "query",
            "SELECT 1",
            9,
            Some(1),
            None,
        );
        let all = list_command_logs(50, None);
        assert!(all.len() >= 2);
        assert_eq!(all[0].connection_id, "c2");
        let filtered = list_command_logs(50, Some("c1"));
        assert!(!filtered.is_empty());
        assert!(filtered.iter().all(|e| e.connection_id == "c1"));
    }
}
