//! Native NSH module exposing typed Redis operations and real-time Pub/Sub / Monitor streams.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

use navidog_redis::{
    RedisCommandResult, RedisCreateKeyRequest, RedisDbInfo, RedisHashPage, RedisKeyDetail,
    RedisListPage, RedisMonitorEvent, RedisPubSubEvent, RedisScanPage, RedisServerInfo,
    RedisSetPage, RedisSlowlogEntry, RedisStreamField, RedisStreamGroupInfo, RedisStreamPage,
    RedisZSetPage,
};
use nsh_core::prelude::*;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;

use crate::bridge::{Bridge, BridgeOut};
use crate::{get_redis_session, run_bg};

struct ActiveStream {
    connection_id: String,
    generation: u64,
    cancel: CancellationToken,
}

static STREAM_GEN_SEQ: AtomicU64 = AtomicU64::new(1);

fn next_stream_generation() -> u64 {
    STREAM_GEN_SEQ.fetch_add(1, Ordering::Relaxed)
}

fn remove_stream_if_owned(
    registry: &Mutex<HashMap<String, ActiveStream>>,
    stream_id: &str,
    generation: u64,
) {
    if let Ok(mut map) = registry.lock()
        && map
            .get(stream_id)
            .is_some_and(|entry| entry.generation == generation)
    {
        map.remove(stream_id);
    }
}

fn active_pubsub_streams() -> &'static Mutex<HashMap<String, ActiveStream>> {
    static STREAMS: OnceLock<Mutex<HashMap<String, ActiveStream>>> = OnceLock::new();
    STREAMS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn active_monitor_streams() -> &'static Mutex<HashMap<String, ActiveStream>> {
    static STREAMS: OnceLock<Mutex<HashMap<String, ActiveStream>>> = OnceLock::new();
    STREAMS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Cancels any live Pub/Sub or MONITOR streams associated with `connection_id`.
pub(crate) fn cancel_streams_for_connection(connection_id: &str) {
    for registry in [active_pubsub_streams(), active_monitor_streams()] {
        if let Ok(mut map) = registry.lock() {
            map.retain(|_, stream| {
                if stream.connection_id == connection_id {
                    stream.cancel.cancel();
                    false
                } else {
                    true
                }
            });
        }
    }
}

/// Typed Redis workbench commands (DBs, SCAN, 6-type CRUD, Console, Info, Slowlog, Pub/Sub, Monitor).
#[module]
pub struct NavidogRedis;

#[module]
impl NavidogRedis {
    /// Lists logical databases (`db0..dbN`) and their key counts.
    pub async fn list_dbs(connection_id: String) -> Result<Vec<BridgeOut<RedisDbInfo>>, String> {
        let session = get_redis_session(&connection_id)?;
        run_bg(async move {
            let dbs = session.list_dbs().await.map_err(|e| format!("{e:#}"))?;
            Ok(dbs.into_iter().map(BridgeOut).collect())
        })
        .await
    }

    /// Scans keys non-blockingly using `SCAN` with optional glob pattern and Redis type filter.
    pub async fn scan_keys(
        connection_id: String,
        db: u32,
        cursor: String,
        pattern: String,
        key_type: Option<String>,
        count: u32,
    ) -> Result<BridgeOut<RedisScanPage>, String> {
        let session = get_redis_session(&connection_id)?;
        run_bg(async move {
            let page = session
                .scan_keys(db, &cursor, &pattern, key_type.as_deref(), count as usize)
                .await
                .map_err(|e| format!("{e:#}"))?;
            Ok(BridgeOut(page))
        })
        .await
    }

    /// Loads complete metadata and initial value/page for a Redis key.
    pub async fn get_key_detail(
        connection_id: String,
        db: u32,
        key: String,
    ) -> Result<BridgeOut<RedisKeyDetail>, String> {
        let session = get_redis_session(&connection_id)?;
        run_bg(async move {
            let detail = session
                .get_key_detail(db, &key)
                .await
                .map_err(|e| format!("{e:#}"))?;
            Ok(BridgeOut(detail))
        })
        .await
    }

    /// Creates a new key of one of the 6 core Redis types.
    pub async fn create_key(
        connection_id: String,
        request: Bridge<RedisCreateKeyRequest>,
    ) -> Result<(), String> {
        let session = get_redis_session(&connection_id)?;
        run_bg(async move {
            session
                .create_key(&request.0)
                .await
                .map_err(|e| format!("{e:#}"))
        })
        .await
    }

    /// Updates a String key while preserving its existing TTL unless `ttl_secs` is explicitly provided.
    pub async fn set_string(
        connection_id: String,
        db: u32,
        key: String,
        value: String,
        ttl_secs: Option<i64>,
    ) -> Result<(), String> {
        let session = get_redis_session(&connection_id)?;
        run_bg(async move {
            session
                .set_string(db, &key, &value, ttl_secs)
                .await
                .map_err(|e| format!("{e:#}"))
        })
        .await
    }

    /// Deletes one or more keys via non-blocking `UNLINK`.
    pub async fn delete_keys(
        connection_id: String,
        db: u32,
        keys: Vec<String>,
    ) -> Result<u64, String> {
        let session = get_redis_session(&connection_id)?;
        run_bg(async move {
            session
                .delete_keys(db, &keys)
                .await
                .map_err(|e| format!("{e:#}"))
        })
        .await
    }

    /// Renames a Redis key.
    pub async fn rename_key(
        connection_id: String,
        db: u32,
        old_key: String,
        new_key: String,
    ) -> Result<(), String> {
        let session = get_redis_session(&connection_id)?;
        run_bg(async move {
            session
                .rename_key(db, &old_key, &new_key)
                .await
                .map_err(|e| format!("{e:#}"))
        })
        .await
    }

    /// Sets key TTL in seconds (`< 0` calls `PERSIST`).
    pub async fn set_ttl(
        connection_id: String,
        db: u32,
        key: String,
        ttl_secs: i64,
    ) -> Result<(), String> {
        let session = get_redis_session(&connection_id)?;
        run_bg(async move {
            session
                .set_ttl(db, &key, ttl_secs)
                .await
                .map_err(|e| format!("{e:#}"))
        })
        .await
    }

    /// Flushes a logical Redis database (`FLUSHDB`).
    pub async fn flush_db(connection_id: String, db: u32) -> Result<(), String> {
        let session = get_redis_session(&connection_id)?;
        run_bg(async move { session.flush_db(db).await.map_err(|e| format!("{e:#}")) }).await
    }

    /// Scans hash fields and values using `HSCAN`.
    pub async fn hash_scan(
        connection_id: String,
        db: u32,
        key: String,
        cursor: String,
        pattern: String,
        count: u32,
    ) -> Result<BridgeOut<RedisHashPage>, String> {
        let session = get_redis_session(&connection_id)?;
        run_bg(async move {
            let page = session
                .hash_scan(db, &key, &cursor, &pattern, count as usize)
                .await
                .map_err(|e| format!("{e:#}"))?;
            Ok(BridgeOut(page))
        })
        .await
    }

    /// Sets a field value in a Redis hash (`HSET`).
    pub async fn hash_set(
        connection_id: String,
        db: u32,
        key: String,
        field: String,
        value: String,
    ) -> Result<(), String> {
        let session = get_redis_session(&connection_id)?;
        run_bg(async move {
            session
                .hash_set(db, &key, &field, &value)
                .await
                .map_err(|e| format!("{e:#}"))
        })
        .await
    }

    /// Deletes one or more fields from a Redis hash (`HDEL`).
    pub async fn hash_del(
        connection_id: String,
        db: u32,
        key: String,
        fields: Vec<String>,
    ) -> Result<u64, String> {
        let session = get_redis_session(&connection_id)?;
        run_bg(async move {
            session
                .hash_del(db, &key, &fields)
                .await
                .map_err(|e| format!("{e:#}"))
        })
        .await
    }

    /// Reads a slice of items from a Redis list (`LRANGE`).
    pub async fn list_range(
        connection_id: String,
        db: u32,
        key: String,
        start: u64,
        count: u32,
    ) -> Result<BridgeOut<RedisListPage>, String> {
        let session = get_redis_session(&connection_id)?;
        run_bg(async move {
            let page = session
                .list_range(db, &key, start, count as usize)
                .await
                .map_err(|e| format!("{e:#}"))?;
            Ok(BridgeOut(page))
        })
        .await
    }

    /// Pushes an element to the head (`LPUSH`) or tail (`RPUSH`) of a Redis list.
    pub async fn list_push(
        connection_id: String,
        db: u32,
        key: String,
        value: String,
        head: bool,
    ) -> Result<(), String> {
        let session = get_redis_session(&connection_id)?;
        run_bg(async move {
            session
                .list_push(db, &key, &value, head)
                .await
                .map_err(|e| format!("{e:#}"))
        })
        .await
    }

    /// Updates a Redis list element at the specified index (`LSET`).
    pub async fn list_set(
        connection_id: String,
        db: u32,
        key: String,
        index: i64,
        value: String,
    ) -> Result<(), String> {
        let session = get_redis_session(&connection_id)?;
        run_bg(async move {
            session
                .list_set(db, &key, index, &value)
                .await
                .map_err(|e| format!("{e:#}"))
        })
        .await
    }

    /// Removes matching elements from a Redis list (`LREM`).
    pub async fn list_rem(
        connection_id: String,
        db: u32,
        key: String,
        value: String,
        count: i64,
    ) -> Result<u64, String> {
        let session = get_redis_session(&connection_id)?;
        run_bg(async move {
            session
                .list_rem(db, &key, &value, count)
                .await
                .map_err(|e| format!("{e:#}"))
        })
        .await
    }

    /// Scans members of a Redis set using `SSCAN`.
    pub async fn set_scan(
        connection_id: String,
        db: u32,
        key: String,
        cursor: String,
        pattern: String,
        count: u32,
    ) -> Result<BridgeOut<RedisSetPage>, String> {
        let session = get_redis_session(&connection_id)?;
        run_bg(async move {
            let page = session
                .set_scan(db, &key, &cursor, &pattern, count as usize)
                .await
                .map_err(|e| format!("{e:#}"))?;
            Ok(BridgeOut(page))
        })
        .await
    }

    /// Adds one or more members to a Redis set (`SADD`).
    pub async fn set_add(
        connection_id: String,
        db: u32,
        key: String,
        members: Vec<String>,
    ) -> Result<u64, String> {
        let session = get_redis_session(&connection_id)?;
        run_bg(async move {
            session
                .set_add(db, &key, &members)
                .await
                .map_err(|e| format!("{e:#}"))
        })
        .await
    }

    /// Removes one or more members from a Redis set (`SREM`).
    pub async fn set_rem(
        connection_id: String,
        db: u32,
        key: String,
        members: Vec<String>,
    ) -> Result<u64, String> {
        let session = get_redis_session(&connection_id)?;
        run_bg(async move {
            session
                .set_rem(db, &key, &members)
                .await
                .map_err(|e| format!("{e:#}"))
        })
        .await
    }

    /// Reads a score-ordered slice of a Redis sorted set (`ZRANGE` / `ZREVRANGE`).
    pub async fn zset_range(
        connection_id: String,
        db: u32,
        key: String,
        offset: u64,
        count: u32,
        descending: bool,
    ) -> Result<BridgeOut<RedisZSetPage>, String> {
        let session = get_redis_session(&connection_id)?;
        run_bg(async move {
            let page = session
                .zset_range(db, &key, offset, count as usize, descending)
                .await
                .map_err(|e| format!("{e:#}"))?;
            Ok(BridgeOut(page))
        })
        .await
    }

    /// Adds or updates a scored member in a Redis sorted set (`ZADD`).
    pub async fn zset_add(
        connection_id: String,
        db: u32,
        key: String,
        member: String,
        score: f64,
    ) -> Result<(), String> {
        let session = get_redis_session(&connection_id)?;
        run_bg(async move {
            session
                .zset_add(db, &key, &member, score)
                .await
                .map_err(|e| format!("{e:#}"))
        })
        .await
    }

    /// Removes one or more members from a Redis sorted set (`ZREM`).
    pub async fn zset_rem(
        connection_id: String,
        db: u32,
        key: String,
        members: Vec<String>,
    ) -> Result<u64, String> {
        let session = get_redis_session(&connection_id)?;
        run_bg(async move {
            session
                .zset_rem(db, &key, &members)
                .await
                .map_err(|e| format!("{e:#}"))
        })
        .await
    }

    /// Reads paginated entries from a Redis stream (`XRANGE` / `XREVRANGE`).
    pub async fn stream_range(
        connection_id: String,
        db: u32,
        key: String,
        cursor: Option<String>,
        count: u32,
        reverse: bool,
    ) -> Result<BridgeOut<RedisStreamPage>, String> {
        let session = get_redis_session(&connection_id)?;
        run_bg(async move {
            let page = session
                .stream_range(db, &key, cursor.as_deref(), count as usize, reverse)
                .await
                .map_err(|e| format!("{e:#}"))?;
            Ok(BridgeOut(page))
        })
        .await
    }

    /// Appends a new entry to a Redis stream (`XADD`).
    pub async fn stream_add(
        connection_id: String,
        db: u32,
        key: String,
        id: Option<String>,
        fields: Vec<Bridge<RedisStreamField>>,
    ) -> Result<String, String> {
        let session = get_redis_session(&connection_id)?;
        let pairs: Vec<(String, String)> = fields
            .into_iter()
            .map(|f| (f.0.field, f.0.value))
            .collect();
        run_bg(async move {
            session
                .stream_add(db, &key, id.as_deref(), &pairs)
                .await
                .map_err(|e| format!("{e:#}"))
        })
        .await
    }

    /// Deletes one or more entries from a Redis stream by ID (`XDEL`).
    pub async fn stream_del(
        connection_id: String,
        db: u32,
        key: String,
        ids: Vec<String>,
    ) -> Result<u64, String> {
        let session = get_redis_session(&connection_id)?;
        run_bg(async move {
            session
                .stream_del(db, &key, &ids)
                .await
                .map_err(|e| format!("{e:#}"))
        })
        .await
    }

    /// Lists consumer groups attached to a Redis stream (`XINFO GROUPS`).
    pub async fn stream_groups(
        connection_id: String,
        db: u32,
        key: String,
    ) -> Result<Vec<BridgeOut<RedisStreamGroupInfo>>, String> {
        let session = get_redis_session(&connection_id)?;
        run_bg(async move {
            let groups = session
                .stream_groups(db, &key)
                .await
                .map_err(|e| format!("{e:#}"))?;
            Ok(groups.into_iter().map(BridgeOut).collect())
        })
        .await
    }

    /// Executes one or more Redis CLI commands from the Console.
    pub async fn execute_commands(
        connection_id: String,
        db: u32,
        script: String,
    ) -> Result<Vec<BridgeOut<RedisCommandResult>>, String> {
        let session = get_redis_session(&connection_id)?;
        run_bg(async move {
            let results = session
                .execute_commands(db, &script)
                .await
                .map_err(|e| format!("{e:#}"))?;
            Ok(results.into_iter().map(BridgeOut).collect())
        })
        .await
    }

    /// Fetches parsed Redis `INFO` snapshot.
    pub async fn server_info(connection_id: String) -> Result<BridgeOut<RedisServerInfo>, String> {
        let session = get_redis_session(&connection_id)?;
        run_bg(async move {
            let info = session.server_info().await.map_err(|e| format!("{e:#}"))?;
            Ok(BridgeOut(info))
        })
        .await
    }

    /// Fetches `SLOWLOG GET <count>`.
    pub async fn slowlog_get(
        connection_id: String,
        count: u32,
    ) -> Result<Vec<BridgeOut<RedisSlowlogEntry>>, String> {
        let session = get_redis_session(&connection_id)?;
        run_bg(async move {
            let entries = session
                .slowlog_get(count as usize)
                .await
                .map_err(|e| format!("{e:#}"))?;
            Ok(entries.into_iter().map(BridgeOut).collect())
        })
        .await
    }

    /// Resets `SLOWLOG` on the server.
    pub async fn slowlog_reset(connection_id: String) -> Result<(), String> {
        let session = get_redis_session(&connection_id)?;
        run_bg(async move {
            session
                .slowlog_reset()
                .await
                .map_err(|e| format!("{e:#}"))
        })
        .await
    }

    /// Publishes a message to a Redis Pub/Sub channel.
    pub async fn publish(
        connection_id: String,
        channel: String,
        message: String,
    ) -> Result<u64, String> {
        let session = get_redis_session(&connection_id)?;
        run_bg(async move {
            session
                .publish(&channel, &message)
                .await
                .map_err(|e| format!("{e:#}"))
        })
        .await
    }

    /// Starts a dedicated Pub/Sub subscription stream and posts events to `on_event`.
    pub async fn start_pubsub(
        stream_id: String,
        connection_id: String,
        channels: Vec<String>,
        patterns: Vec<String>,
        #[args(event)] on_event: Callback<Bridge<RedisPubSubEvent>>,
    ) -> Result<(), String> {
        let session = get_redis_session(&connection_id)?;
        let cancel = CancellationToken::new();
        let generation = next_stream_generation();
        if let Ok(mut map) = active_pubsub_streams().lock() {
            if let Some(prev) = map.insert(
                stream_id.clone(),
                ActiveStream {
                    connection_id: connection_id.clone(),
                    generation,
                    cancel: cancel.clone(),
                },
            ) {
                prev.cancel.cancel();
            }
        }

        let (tx, mut rx) = mpsc::channel::<RedisPubSubEvent>(256);
        let bg_id = stream_id.clone();
        let bg_cancel = cancel.clone();
        let bg_handle = background(async move {
            let emit_tx = tx.clone();
            let res = session
                .run_pubsub(channels, patterns, bg_cancel, move |ev| {
                    // Defer terminal Closed to the reliable async send below so backpressure never drops it.
                    if !matches!(ev, RedisPubSubEvent::Closed) {
                        let _ = emit_tx.try_send(ev);
                    }
                })
                .await;
            if let Err(err) = res {
                let _ = tx
                    .send(RedisPubSubEvent::Error {
                        message: format!("{err:#}"),
                    })
                    .await;
            }
            let _ = tx.send(RedisPubSubEvent::Closed).await;
            remove_stream_if_owned(active_pubsub_streams(), &bg_id, generation);
            Ok::<(), String>(())
        });

        while let Some(ev) = rx.recv().await {
            on_event.post(Bridge(ev));
        }

        let _ = bg_handle.await;
        remove_stream_if_owned(active_pubsub_streams(), &stream_id, generation);
        Ok(())
    }

    /// Stops an active Pub/Sub stream immediately.
    pub fn stop_pubsub(stream_id: String) -> Result<(), String> {
        if let Ok(mut map) = active_pubsub_streams().lock()
            && let Some(stream) = map.remove(&stream_id)
        {
            stream.cancel.cancel();
        }
        Ok(())
    }

    /// Starts a dedicated Redis `MONITOR` stream and posts lines to `on_event`.
    pub async fn start_monitor(
        stream_id: String,
        connection_id: String,
        #[args(event)] on_event: Callback<Bridge<RedisMonitorEvent>>,
    ) -> Result<(), String> {
        let session = get_redis_session(&connection_id)?;
        let cancel = CancellationToken::new();
        let generation = next_stream_generation();
        if let Ok(mut map) = active_monitor_streams().lock() {
            if let Some(prev) = map.insert(
                stream_id.clone(),
                ActiveStream {
                    connection_id: connection_id.clone(),
                    generation,
                    cancel: cancel.clone(),
                },
            ) {
                prev.cancel.cancel();
            }
        }

        let (tx, mut rx) = mpsc::channel::<RedisMonitorEvent>(512);
        let bg_id = stream_id.clone();
        let bg_cancel = cancel.clone();
        let bg_handle = background(async move {
            let emit_tx = tx.clone();
            let res = session
                .run_monitor(bg_cancel, move |ev| {
                    if !matches!(ev, RedisMonitorEvent::Closed) {
                        let _ = emit_tx.try_send(ev);
                    }
                })
                .await;
            if let Err(err) = res {
                let _ = tx
                    .send(RedisMonitorEvent::Error {
                        message: format!("{err:#}"),
                    })
                    .await;
            }
            let _ = tx.send(RedisMonitorEvent::Closed).await;
            remove_stream_if_owned(active_monitor_streams(), &bg_id, generation);
            Ok::<(), String>(())
        });

        while let Some(ev) = rx.recv().await {
            on_event.post(Bridge(ev));
        }

        let _ = bg_handle.await;
        remove_stream_if_owned(active_monitor_streams(), &stream_id, generation);
        Ok(())
    }

    /// Stops an active `MONITOR` stream immediately.
    pub fn stop_monitor(stream_id: String) -> Result<(), String> {
        if let Ok(mut map) = active_monitor_streams().lock()
            && let Some(stream) = map.remove(&stream_id)
        {
            stream.cancel.cancel();
        }
        Ok(())
    }
}
