//! Strongly typed Redis domain models shared across Rust and TSX via `ts-rs`.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Logical Redis database entry returned by `list_dbs`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RedisDbInfo {
    pub index: u32,
    pub name: String,
    #[ts(type = "number")]
    pub key_count: u64,
    #[ts(type = "number")]
    pub expires: u64,
    #[ts(type = "number | null")]
    pub avg_ttl_ms: Option<u64>,
}

/// Summary metadata for a single Redis key returned by `SCAN`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RedisKeyEntry {
    pub key: String,
    /// Redis type name (`string`, `hash`, `list`, `set`, `zset`, `stream`, `ReJSON-RL`, etc.).
    pub key_type: String,
    /// Remaining TTL in seconds (`-1` = no expiry, `-2` = key missing).
    #[ts(type = "number")]
    pub ttl: i64,
}

/// Paginated `SCAN` result over a Redis database (standalone or cluster-wide).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RedisScanPage {
    /// Opaque cursor to pass to the next `scan_keys` call (`"0"` when finished).
    pub cursor: String,
    pub finished: bool,
    pub keys: Vec<RedisKeyEntry>,
    #[ts(type = "number | null")]
    pub db_size: Option<u64>,
}

/// Value decoding format detected or applied on a Redis byte payload.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum RedisValueEncoding {
    Utf8,
    Json,
    BinaryHex,
    Gzip,
    Zlib,
    Zstd,
}

/// Decoded representation of a Redis string/binary payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(optional_fields = nullable)]
pub struct RedisStringPayload {
    /// Raw UTF-8 text (lossy when binary).
    pub text: String,
    /// Formatted hex view (`xx xx ...`) for binary inspection.
    pub hex: String,
    /// Base64 of the raw bytes (used for lossless round-trips when needed).
    pub raw_base64: String,
    pub is_binary: bool,
    /// Primary detected format (`utf8`, `json`, `binary-hex`, `gzip`, `zlib`, `zstd`).
    pub detected_encoding: RedisValueEncoding,
    /// Pretty-printed JSON or decompressed preview text when auto-decoded.
    pub decoded_preview: Option<String>,
    /// Human-readable wrapper label (e.g. `"gzip -> json"`).
    pub decode_label: Option<String>,
    /// Total byte length on server (`STRLEN`).
    #[ts(type = "number")]
    pub byte_len: u64,
    /// True when the value exceeded the preview byte cap and was truncated via `GETRANGE`.
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RedisHashEntry {
    pub field: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RedisHashPage {
    pub cursor: String,
    pub finished: bool,
    #[ts(type = "number")]
    pub total: u64,
    pub entries: Vec<RedisHashEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RedisListItem {
    #[ts(type = "number")]
    pub index: u64,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RedisListPage {
    #[ts(type = "number")]
    pub start: u64,
    #[ts(type = "number")]
    pub total: u64,
    pub has_more: bool,
    pub items: Vec<RedisListItem>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RedisSetPage {
    pub cursor: String,
    pub finished: bool,
    #[ts(type = "number")]
    pub total: u64,
    pub members: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RedisZSetEntry {
    pub member: String,
    pub score: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RedisZSetPage {
    #[ts(type = "number")]
    pub offset: u64,
    #[ts(type = "number")]
    pub total: u64,
    pub has_more: bool,
    pub entries: Vec<RedisZSetEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RedisStreamField {
    pub field: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RedisStreamEntry {
    pub id: String,
    pub fields: Vec<RedisStreamField>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RedisStreamGroupInfo {
    pub name: String,
    #[ts(type = "number")]
    pub consumers: u64,
    #[ts(type = "number")]
    pub pending: u64,
    pub last_delivered_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RedisStreamPage {
    #[ts(type = "number")]
    pub total: u64,
    pub has_more: bool,
    pub next_cursor: Option<String>,
    pub entries: Vec<RedisStreamEntry>,
}

/// Complete key detail payload loaded when selecting a key in the browser.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(optional_fields = nullable)]
pub struct RedisKeyDetail {
    pub key: String,
    pub key_type: String,
    #[ts(type = "number")]
    pub ttl: i64,
    pub encoding: Option<String>,
    #[ts(type = "number | null")]
    pub memory_bytes: Option<u64>,
    #[ts(type = "number")]
    pub length: u64,
    pub string_value: Option<RedisStringPayload>,
    pub hash_page: Option<RedisHashPage>,
    pub list_page: Option<RedisListPage>,
    pub set_page: Option<RedisSetPage>,
    pub zset_page: Option<RedisZSetPage>,
    pub stream_page: Option<RedisStreamPage>,
    pub unsupported_notice: Option<String>,
}

/// Request to create a new Redis key of any supported core type.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(optional_fields = nullable)]
pub struct RedisCreateKeyRequest {
    pub db: u32,
    pub key: String,
    /// One of `string`, `hash`, `list`, `set`, `zset`, `stream`.
    pub key_type: String,
    /// Optional TTL in seconds (`<= 0` or `None` means persistent).
    #[ts(type = "number | null")]
    pub ttl_secs: Option<i64>,
    /// Initial value for string/list/set/hash-value/zset-member.
    pub value: Option<String>,
    /// Initial field name for hash/stream.
    pub field: Option<String>,
    /// Initial score for zset.
    pub score: Option<f64>,
}

/// Risk level of a Redis command, mirroring Navidog's 4-tier SQL safety model.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum RedisCommandRisk {
    ReadOnly,
    Write,
    Admin,
    Destructive,
}

/// Output of executing a single or multi-line Redis CLI command.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RedisCommandResult {
    pub command: String,
    pub output: String,
    #[ts(type = "unknown")]
    pub json_value: serde_json::Value,
    #[ts(type = "number")]
    pub elapsed_ms: u64,
    pub risk: RedisCommandRisk,
    pub is_error: bool,
}

/// Headline + sectioned Redis `INFO` snapshot.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(optional_fields = nullable)]
pub struct RedisServerInfo {
    pub version: String,
    pub mode: String,
    pub role: String,
    pub os: String,
    #[ts(type = "number")]
    pub uptime_secs: u64,
    #[ts(type = "number")]
    pub connected_clients: u64,
    #[ts(type = "number")]
    pub blocked_clients: u64,
    #[ts(type = "number")]
    pub used_memory_bytes: u64,
    pub used_memory_human: String,
    pub max_memory_human: String,
    #[ts(type = "number")]
    pub ops_per_sec: u64,
    pub hit_rate_percent: Option<f64>,
    #[ts(type = "number")]
    pub total_keys: u64,
    pub sections: BTreeMap<String, BTreeMap<String, String>>,
    pub raw: String,
}

/// Single entry from `SLOWLOG GET`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(optional_fields = nullable)]
pub struct RedisSlowlogEntry {
    #[ts(type = "number")]
    pub id: i64,
    #[ts(type = "number")]
    pub timestamp_secs: i64,
    #[ts(type = "number")]
    pub duration_micros: u64,
    pub command: String,
    pub client_addr: Option<String>,
    pub client_name: Option<String>,
}

/// Streaming event emitted by `NavidogRedis::start_pubsub`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum RedisPubSubEvent {
    Subscribed {
        channels: Vec<String>,
        patterns: Vec<String>,
    },
    Message {
        channel: String,
        pattern: Option<String>,
        payload: String,
        #[ts(type = "number")]
        timestamp_ms: i64,
    },
    Error {
        message: String,
    },
    Closed,
}

/// Streaming event emitted by `NavidogRedis::start_monitor`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum RedisMonitorEvent {
    Started,
    Line {
        line: String,
        #[ts(type = "number")]
        timestamp_ms: i64,
    },
    Error {
        message: String,
    },
    Closed,
}
