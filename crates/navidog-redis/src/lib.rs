//! Pure-Rust Redis driver crate for Navidog.
//!
//! Built on `redis` (`tokio-comp` + `tokio-rustls-comp` + `cluster-async` + `sentinel`),
//! `shlex`, `flate2`, `ruzstd`, and `navidog-db::SshTunnel`.

pub mod command;
pub mod connect;
pub mod decode;
pub mod ops;
pub mod realtime;
pub mod session;
pub mod types;

pub use command::{
    classify_redis_command, classify_redis_script, format_redis_value, parse_redis_commands,
    redis_value_to_json,
};
pub use decode::{MAX_STRING_PREVIEW_BYTES, decode_string_payload, format_hex_preview};
pub use ops::{parse_keyspace_info, parse_server_info};
pub use session::{RedisDriver, RedisSession};
pub use types::{
    RedisCommandResult, RedisCommandRisk, RedisCreateKeyRequest, RedisDbInfo, RedisHashEntry,
    RedisHashPage, RedisKeyDetail, RedisKeyEntry, RedisListItem, RedisListPage, RedisMonitorEvent,
    RedisPubSubEvent, RedisScanPage, RedisServerInfo, RedisSetPage, RedisSlowlogEntry,
    RedisStreamEntry, RedisStreamField, RedisStreamGroupInfo, RedisStreamPage, RedisStringPayload,
    RedisValueEncoding, RedisZSetEntry, RedisZSetPage,
};
