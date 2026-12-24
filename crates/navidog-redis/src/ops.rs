//! Core Redis data operations: DB listing, SCAN pagination, 6-type CRUD,
//! console command execution, `INFO` parsing, and `SLOWLOG`.

use std::collections::{BTreeMap, HashMap};
use std::time::Instant;

use anyhow::{Context, Result, bail};
use redis::Value;

use crate::command::{
    classify_redis_command, format_redis_value, parse_redis_commands, redis_value_to_json,
    validate_multiplexed_command,
};
use crate::connect::RedisTransport;
use crate::decode::{MAX_STRING_PREVIEW_BYTES, decode_string_payload};
use crate::types::{
    RedisCommandResult, RedisCommandRisk, RedisCreateKeyRequest, RedisDbInfo, RedisHashEntry,
    RedisHashPage, RedisKeyDetail, RedisKeyEntry, RedisListItem, RedisListPage, RedisScanPage,
    RedisServerInfo, RedisSetPage, RedisSlowlogEntry, RedisStreamEntry, RedisStreamField,
    RedisStreamGroupInfo, RedisStreamPage, RedisZSetEntry, RedisZSetPage,
};

const DEFAULT_COLLECTION_PAGE: usize = 100;

/// Discovers logical databases (`db0..dbN`) and their key counts via `INFO keyspace` + `CONFIG GET databases`.
pub(crate) async fn list_dbs(transport: &RedisTransport) -> Result<Vec<RedisDbInfo>> {
    if transport.is_cluster() {
        let mut total_keys: u64 = 0;
        let mut total_expires: u64 = 0;
        let masters = transport.cluster_master_endpoints().await?;
        for (host, port) in masters {
            if let Ok(mut conn) = transport.dial_node(&host, port, 0).await {
                if let Ok(info) = redis::cmd("INFO")
                    .arg("keyspace")
                    .query_async::<String>(&mut conn)
                    .await
                {
                    let map = parse_keyspace_info(&info);
                    if let Some((keys, expires, _)) = map.get(&0) {
                        total_keys += keys;
                        total_expires += expires;
                    }
                }
            }
        }
        return Ok(vec![RedisDbInfo {
            index: 0,
            name: "db0".to_owned(),
            key_count: total_keys,
            expires: total_expires,
            avg_ttl_ms: None,
        }]);
    }

    let keyspace_raw = value_to_string(
        &transport
            .query_cmd(0, redis::cmd("INFO").arg("keyspace"))
            .await
            .unwrap_or(Value::Nil),
    )
    .unwrap_or_default();
    let keyspace = parse_keyspace_info(&keyspace_raw);

    let configured_count = transport
        .query_cmd(0, redis::cmd("CONFIG").arg("GET").arg("databases"))
        .await
        .ok()
        .and_then(|v| parse_config_databases(&v))
        .unwrap_or_else(|| {
            let max_seen = keyspace.keys().copied().max().unwrap_or(0) + 1;
            max_seen.max(16)
        })
        .clamp(1, 256);

    let mut dbs = Vec::with_capacity(configured_count as usize);
    for idx in 0..configured_count {
        let (key_count, expires, avg_ttl_ms) = keyspace.get(&idx).copied().unwrap_or((0, 0, None));
        dbs.push(RedisDbInfo {
            index: idx,
            name: format!("db{idx}"),
            key_count,
            expires,
            avg_ttl_ms,
        });
    }
    Ok(dbs)
}

/// Non-blocking `SCAN` with optional `MATCH` pattern and `TYPE` filter, pipelining `TYPE` + `TTL`.
pub(crate) async fn scan_keys(
    transport: &RedisTransport,
    db: u32,
    cursor: &str,
    pattern: &str,
    key_type: Option<&str>,
    count: usize,
) -> Result<RedisScanPage> {
    let effective_pattern = if pattern.trim().is_empty() {
        "*"
    } else {
        pattern.trim()
    };
    let batch_count = count.clamp(10, 1000);
    let type_filter = key_type
        .map(str::trim)
        .filter(|s| !s.is_empty() && !s.eq_ignore_ascii_case("all"));

    if transport.is_cluster() {
        if db != 0 {
            bail!("Redis Cluster only supports logical database db0 (requested db{db}).");
        }
        return scan_cluster_keys(transport, cursor, effective_pattern, type_filter, batch_count)
            .await;
    }

    let mut cur: u64 = cursor.trim().parse().unwrap_or(0);
    let mut collected: Vec<String> = Vec::new();
    let max_rounds = 12;

    for _ in 0..max_rounds {
        let mut cmd = redis::cmd("SCAN");
        cmd.arg(cur)
            .arg("MATCH")
            .arg(effective_pattern)
            .arg("COUNT")
            .arg(batch_count);
        if let Some(tf) = type_filter {
            cmd.arg("TYPE").arg(tf);
        }
        let raw = transport.query_cmd(db, &cmd).await?;
        let (next_cur, keys) = parse_scan_response(&raw)?;
        collected.extend(keys);
        cur = next_cur;
        if cur == 0 || collected.len() >= batch_count {
            break;
        }
    }

    let entries = fetch_key_entries_standalone(transport, db, &collected).await?;
    let db_size = transport
        .query_cmd(db, &redis::cmd("DBSIZE"))
        .await
        .ok()
        .and_then(|v| value_to_u64(&v));

    Ok(RedisScanPage {
        cursor: cur.to_string(),
        finished: cur == 0,
        keys: entries,
        db_size,
    })
}

async fn scan_cluster_keys(
    transport: &RedisTransport,
    cursor: &str,
    pattern: &str,
    type_filter: Option<&str>,
    count: usize,
) -> Result<RedisScanPage> {
    let masters = transport.cluster_master_endpoints().await?;
    if masters.is_empty() {
        return Ok(RedisScanPage {
            cursor: "0".to_owned(),
            finished: true,
            keys: Vec::new(),
            db_size: Some(0),
        });
    }

    // Encode cluster cursor as "{node_index}:{node_cursor}".
    let (mut node_idx, mut node_cur): (usize, u64) = match cursor.split_once(':') {
        Some((n, c)) => (n.parse().unwrap_or(0), c.parse().unwrap_or(0)),
        None => (0, 0),
    };

    let mut entries = Vec::new();
    let max_rounds = 12;
    let mut rounds = 0;

    while node_idx < masters.len() && entries.len() < count && rounds < max_rounds {
        rounds += 1;
        let (host, port) = &masters[node_idx];
        let mut conn = transport.dial_node(host, *port, 0).await?;
        let mut cmd = redis::cmd("SCAN");
        cmd.arg(node_cur)
            .arg("MATCH")
            .arg(pattern)
            .arg("COUNT")
            .arg(count);
        if let Some(tf) = type_filter {
            cmd.arg("TYPE").arg(tf);
        }
        let raw: Value = cmd.query_async(&mut conn).await?;
        let (next_cur, keys) = parse_scan_response(&raw)?;
        if !keys.is_empty() {
            let chunk = fetch_key_entries_on_conn(&mut conn, &keys).await?;
            entries.extend(chunk);
        }
        if next_cur == 0 {
            node_idx += 1;
            node_cur = 0;
        } else {
            node_cur = next_cur;
        }
    }

    let finished = node_idx >= masters.len();
    let next_cursor = if finished {
        "0".to_owned()
    } else {
        format!("{node_idx}:{node_cur}")
    };

    Ok(RedisScanPage {
        cursor: next_cursor,
        finished,
        keys: entries,
        db_size: None,
    })
}

async fn fetch_key_entries_standalone(
    transport: &RedisTransport,
    db: u32,
    keys: &[String],
) -> Result<Vec<RedisKeyEntry>> {
    if keys.is_empty() {
        return Ok(Vec::new());
    }
    let mut pipe = redis::pipe();
    for key in keys {
        pipe.cmd("TYPE").arg(key);
        pipe.cmd("TTL").arg(key);
    }
    let vals = transport.query_pipeline(db, &pipe).await?;
    let mut out = Vec::with_capacity(keys.len());
    for (idx, key) in keys.iter().enumerate() {
        let key_type = vals
            .get(idx * 2)
            .and_then(value_to_string)
            .unwrap_or_else(|| "unknown".to_owned());
        let ttl = vals
            .get(idx * 2 + 1)
            .and_then(value_to_i64)
            .unwrap_or(-1);
        out.push(RedisKeyEntry {
            key: key.clone(),
            key_type,
            ttl,
        });
    }
    Ok(out)
}

async fn fetch_key_entries_on_conn(
    conn: &mut redis::aio::MultiplexedConnection,
    keys: &[String],
) -> Result<Vec<RedisKeyEntry>> {
    if keys.is_empty() {
        return Ok(Vec::new());
    }
    let mut pipe = redis::pipe();
    for key in keys {
        pipe.cmd("TYPE").arg(key);
        pipe.cmd("TTL").arg(key);
    }
    let vals: Vec<Value> = pipe.query_async(conn).await?;
    let mut out = Vec::with_capacity(keys.len());
    for (idx, key) in keys.iter().enumerate() {
        let key_type = vals
            .get(idx * 2)
            .and_then(value_to_string)
            .unwrap_or_else(|| "unknown".to_owned());
        let ttl = vals
            .get(idx * 2 + 1)
            .and_then(value_to_i64)
            .unwrap_or(-1);
        out.push(RedisKeyEntry {
            key: key.clone(),
            key_type,
            ttl,
        });
    }
    Ok(out)
}

/// Loads metadata + initial page/value for a single Redis key.
pub(crate) async fn get_key_detail(
    transport: &RedisTransport,
    db: u32,
    key: &str,
) -> Result<RedisKeyDetail> {
    let key_type = value_to_string(
        &transport
            .query_cmd(db, redis::cmd("TYPE").arg(key))
            .await?,
    )
    .unwrap_or_else(|| "none".to_owned());

    if key_type == "none" {
        bail!("Key `{key}` does not exist");
    }

    let ttl = value_to_i64(&transport.query_cmd(db, redis::cmd("TTL").arg(key)).await?)
        .unwrap_or(-1);
    let encoding = transport
        .query_cmd(db, redis::cmd("OBJECT").arg("ENCODING").arg(key))
        .await
        .ok()
        .and_then(|v| value_to_string(&v));
    let memory_bytes = transport
        .query_cmd(db, redis::cmd("MEMORY").arg("USAGE").arg(key))
        .await
        .ok()
        .and_then(|v| value_to_u64(&v));

    let mut detail = RedisKeyDetail {
        key: key.to_owned(),
        key_type: key_type.clone(),
        ttl,
        encoding,
        memory_bytes,
        length: 0,
        string_value: None,
        hash_page: None,
        list_page: None,
        set_page: None,
        zset_page: None,
        stream_page: None,
        unsupported_notice: None,
    };

    match key_type.as_str() {
        "string" => {
            // Always issue a bounded GETRANGE (fetching up to MAX + 1 bytes) so concurrent
            // value growth after STRLEN can never bypass the 2 MiB preview cap.
            let total_len = value_to_u64(
                &transport
                    .query_cmd(db, redis::cmd("STRLEN").arg(key))
                    .await?,
            )
            .unwrap_or(0);
            let raw_val = transport
                .query_cmd(
                    db,
                    redis::cmd("GETRANGE")
                        .arg(key)
                        .arg(0)
                        .arg(MAX_STRING_PREVIEW_BYTES as i64),
                )
                .await?;
            let mut bytes = value_to_bytes(&raw_val).unwrap_or_default();
            let truncated =
                bytes.len() > MAX_STRING_PREVIEW_BYTES || total_len as usize > MAX_STRING_PREVIEW_BYTES;
            if bytes.len() > MAX_STRING_PREVIEW_BYTES {
                bytes.truncate(MAX_STRING_PREVIEW_BYTES);
            }
            let effective_len = total_len.max(bytes.len() as u64);
            detail.length = effective_len;
            detail.string_value = Some(decode_string_payload(&bytes, effective_len, truncated));
        }
        "hash" => {
            let page = hash_scan(transport, db, key, "0", "*", DEFAULT_COLLECTION_PAGE).await?;
            detail.length = page.total;
            detail.hash_page = Some(page);
        }
        "list" => {
            let page = list_range(transport, db, key, 0, DEFAULT_COLLECTION_PAGE).await?;
            detail.length = page.total;
            detail.list_page = Some(page);
        }
        "set" => {
            let page = set_scan(transport, db, key, "0", "*", DEFAULT_COLLECTION_PAGE).await?;
            detail.length = page.total;
            detail.set_page = Some(page);
        }
        "zset" => {
            let page = zset_range(transport, db, key, 0, DEFAULT_COLLECTION_PAGE, false).await?;
            detail.length = page.total;
            detail.zset_page = Some(page);
        }
        "stream" => {
            let page = stream_range(transport, db, key, None, DEFAULT_COLLECTION_PAGE, true).await?;
            detail.length = page.total;
            detail.stream_page = Some(page);
        }
        other => {
            detail.unsupported_notice = Some(format!(
                "Type `{other}` is a Redis module or specialized type. Use the Redis Console for type-specific commands; rename, TTL, and delete remain available."
            ));
        }
    }

    Ok(detail)
}

/// Atomically creates a new key of one of the 6 core Redis types, rejecting collisions.
pub(crate) async fn create_key(
    transport: &RedisTransport,
    req: &RedisCreateKeyRequest,
) -> Result<()> {
    let key = req.key.trim();
    if key.is_empty() {
        bail!("Key name cannot be empty");
    }
    let val = req.value.as_deref().unwrap_or("");
    let field = req.field.as_deref().unwrap_or("field1");
    let score = req.score.unwrap_or(0.0);
    let ttl = req.ttl_secs.filter(|&t| t > 0).unwrap_or(0);

    match req.key_type.to_ascii_lowercase().as_str() {
        "string" => {
            let mut cmd = redis::cmd("SET");
            cmd.arg(key).arg(val).arg("NX");
            if ttl > 0 {
                cmd.arg("EX").arg(ttl);
            }
            let reply = transport.query_cmd(req.db, &cmd).await?;
            if matches!(reply, Value::Nil) {
                bail!("Key `{key}` already exists");
            }
        }
        "hash" => {
            let lua = r#"
                if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
                redis.call('HSET', KEYS[1], ARGV[1], ARGV[2])
                if tonumber(ARGV[3]) > 0 then redis.call('EXPIRE', KEYS[1], tonumber(ARGV[3])) end
                return 1
            "#;
            let reply = transport
                .query_cmd(
                    req.db,
                    redis::cmd("EVAL")
                        .arg(lua)
                        .arg(1)
                        .arg(key)
                        .arg(field)
                        .arg(val)
                        .arg(ttl),
                )
                .await?;
            if value_to_i64(&reply).unwrap_or(0) == 0 {
                bail!("Key `{key}` already exists");
            }
        }
        "list" => {
            let lua = r#"
                if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
                redis.call('RPUSH', KEYS[1], ARGV[1])
                if tonumber(ARGV[2]) > 0 then redis.call('EXPIRE', KEYS[1], tonumber(ARGV[2])) end
                return 1
            "#;
            let reply = transport
                .query_cmd(
                    req.db,
                    redis::cmd("EVAL")
                        .arg(lua)
                        .arg(1)
                        .arg(key)
                        .arg(val)
                        .arg(ttl),
                )
                .await?;
            if value_to_i64(&reply).unwrap_or(0) == 0 {
                bail!("Key `{key}` already exists");
            }
        }
        "set" => {
            let lua = r#"
                if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
                redis.call('SADD', KEYS[1], ARGV[1])
                if tonumber(ARGV[2]) > 0 then redis.call('EXPIRE', KEYS[1], tonumber(ARGV[2])) end
                return 1
            "#;
            let reply = transport
                .query_cmd(
                    req.db,
                    redis::cmd("EVAL")
                        .arg(lua)
                        .arg(1)
                        .arg(key)
                        .arg(val)
                        .arg(ttl),
                )
                .await?;
            if value_to_i64(&reply).unwrap_or(0) == 0 {
                bail!("Key `{key}` already exists");
            }
        }
        "zset" => {
            let lua = r#"
                if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
                redis.call('ZADD', KEYS[1], tonumber(ARGV[1]), ARGV[2])
                if tonumber(ARGV[3]) > 0 then redis.call('EXPIRE', KEYS[1], tonumber(ARGV[3])) end
                return 1
            "#;
            let reply = transport
                .query_cmd(
                    req.db,
                    redis::cmd("EVAL")
                        .arg(lua)
                        .arg(1)
                        .arg(key)
                        .arg(score)
                        .arg(val)
                        .arg(ttl),
                )
                .await?;
            if value_to_i64(&reply).unwrap_or(0) == 0 {
                bail!("Key `{key}` already exists");
            }
        }
        "stream" => {
            let lua = r#"
                if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
                redis.call('XADD', KEYS[1], '*', ARGV[1], ARGV[2])
                if tonumber(ARGV[3]) > 0 then redis.call('EXPIRE', KEYS[1], tonumber(ARGV[3])) end
                return 1
            "#;
            let reply = transport
                .query_cmd(
                    req.db,
                    redis::cmd("EVAL")
                        .arg(lua)
                        .arg(1)
                        .arg(key)
                        .arg(field)
                        .arg(val)
                        .arg(ttl),
                )
                .await?;
            if value_to_i64(&reply).unwrap_or(0) == 0 {
                bail!("Key `{key}` already exists");
            }
        }
        other => bail!("Unsupported Redis key type: {other}"),
    }
    Ok(())
}

/// Updates a String key while preserving its existing TTL (`KEEPTTL`, with atomic `PX` fallback).
pub(crate) async fn set_string(
    transport: &RedisTransport,
    db: u32,
    key: &str,
    value: &str,
    ttl_secs: Option<i64>,
) -> Result<()> {
    if let Some(ttl) = ttl_secs {
        if ttl > 0 {
            transport
                .query_cmd(db, redis::cmd("SET").arg(key).arg(value).arg("EX").arg(ttl))
                .await?;
        } else {
            transport
                .query_cmd(db, redis::cmd("SET").arg(key).arg(value))
                .await?;
        }
        return Ok(());
    }

    // Preserve existing TTL by default (Redis >= 6.0).
    let res = transport
        .query_cmd(db, redis::cmd("SET").arg(key).arg(value).arg("KEEPTTL"))
        .await;
    if res.is_ok() {
        return Ok(());
    }

    // Fallback for Redis < 6.0 without KEEPTTL: read PTTL strictly and apply SET ... PX atomically.
    let pttl_raw = transport
        .query_cmd(db, redis::cmd("PTTL").arg(key))
        .await
        .context("failed to read key PTTL for legacy KEEPTTL fallback")?;
    let pttl = value_to_i64(&pttl_raw)
        .ok_or_else(|| anyhow::anyhow!("unexpected non-integer PTTL response"))?;
    let mut cmd = redis::cmd("SET");
    cmd.arg(key).arg(value);
    if pttl > 0 {
        cmd.arg("PX").arg(pttl);
    }
    transport.query_cmd(db, &cmd).await?;
    Ok(())
}

pub(crate) async fn delete_keys(
    transport: &RedisTransport,
    db: u32,
    keys: &[String],
) -> Result<u64> {
    if keys.is_empty() {
        return Ok(0);
    }
    if transport.is_cluster() {
        let mut deleted = 0;
        for key in keys {
            let v = transport.query_cmd(0, redis::cmd("UNLINK").arg(key)).await?;
            deleted += value_to_u64(&v).unwrap_or(0);
        }
        return Ok(deleted);
    }
    let mut cmd = redis::cmd("UNLINK");
    for key in keys {
        cmd.arg(key);
    }
    let v = transport.query_cmd(db, &cmd).await?;
    Ok(value_to_u64(&v).unwrap_or(0))
}

pub(crate) async fn rename_key(
    transport: &RedisTransport,
    db: u32,
    old_key: &str,
    new_key: &str,
) -> Result<()> {
    if new_key.trim().is_empty() {
        bail!("New key name cannot be empty");
    }
    transport
        .query_cmd(db, redis::cmd("RENAME").arg(old_key).arg(new_key))
        .await?;
    Ok(())
}

pub(crate) async fn set_ttl(
    transport: &RedisTransport,
    db: u32,
    key: &str,
    ttl_secs: i64,
) -> Result<()> {
    if ttl_secs < 0 {
        transport
            .query_cmd(db, redis::cmd("PERSIST").arg(key))
            .await?;
    } else {
        transport
            .query_cmd(db, redis::cmd("EXPIRE").arg(key).arg(ttl_secs))
            .await?;
    }
    Ok(())
}

pub(crate) async fn flush_db(transport: &RedisTransport, db: u32) -> Result<()> {
    if transport.is_cluster() {
        let masters = transport.cluster_master_endpoints().await?;
        for (host, port) in masters {
            let mut conn = transport.dial_node(&host, port, 0).await?;
            let _: () = redis::cmd("FLUSHDB").query_async(&mut conn).await?;
        }
        return Ok(());
    }
    transport.query_cmd(db, &redis::cmd("FLUSHDB")).await?;
    Ok(())
}

// --- Collection operations ---

pub(crate) async fn hash_scan(
    transport: &RedisTransport,
    db: u32,
    key: &str,
    cursor: &str,
    pattern: &str,
    count: usize,
) -> Result<RedisHashPage> {
    let cur: u64 = cursor.trim().parse().unwrap_or(0);
    let pat = if pattern.trim().is_empty() { "*" } else { pattern.trim() };
    let total = value_to_u64(&transport.query_cmd(db, redis::cmd("HLEN").arg(key)).await?)
        .unwrap_or(0);
    let raw = transport
        .query_cmd(
            db,
            redis::cmd("HSCAN")
                .arg(key)
                .arg(cur)
                .arg("MATCH")
                .arg(pat)
                .arg("COUNT")
                .arg(count.clamp(10, 500)),
        )
        .await?;
    let (next_cur, items) = parse_scan_response(&raw)?;
    let mut entries = Vec::with_capacity(items.len() / 2);
    for pair in items.chunks_exact(2) {
        entries.push(RedisHashEntry {
            field: pair[0].clone(),
            value: pair[1].clone(),
        });
    }
    Ok(RedisHashPage {
        cursor: next_cur.to_string(),
        finished: next_cur == 0,
        total,
        entries,
    })
}

pub(crate) async fn hash_set(
    transport: &RedisTransport,
    db: u32,
    key: &str,
    field: &str,
    value: &str,
) -> Result<()> {
    transport
        .query_cmd(db, redis::cmd("HSET").arg(key).arg(field).arg(value))
        .await?;
    Ok(())
}

pub(crate) async fn hash_del(
    transport: &RedisTransport,
    db: u32,
    key: &str,
    fields: &[String],
) -> Result<u64> {
    if fields.is_empty() {
        return Ok(0);
    }
    let mut cmd = redis::cmd("HDEL");
    cmd.arg(key);
    for f in fields {
        cmd.arg(f);
    }
    let v = transport.query_cmd(db, &cmd).await?;
    Ok(value_to_u64(&v).unwrap_or(0))
}

pub(crate) async fn list_range(
    transport: &RedisTransport,
    db: u32,
    key: &str,
    start: u64,
    count: usize,
) -> Result<RedisListPage> {
    let total = value_to_u64(&transport.query_cmd(db, redis::cmd("LLEN").arg(key)).await?)
        .unwrap_or(0);
    let stop = start.saturating_add(count.clamp(1, 500) as u64).saturating_sub(1);
    let raw = transport
        .query_cmd(db, redis::cmd("LRANGE").arg(key).arg(start).arg(stop))
        .await?;
    let items = value_to_string_list(&raw)
        .into_iter()
        .enumerate()
        .map(|(i, value)| RedisListItem {
            index: start + i as u64,
            value,
        })
        .collect::<Vec<_>>();
    let has_more = start + (items.len() as u64) < total;
    Ok(RedisListPage {
        start,
        total,
        has_more,
        items,
    })
}

pub(crate) async fn list_push(
    transport: &RedisTransport,
    db: u32,
    key: &str,
    value: &str,
    head: bool,
) -> Result<()> {
    let cmd_name = if head { "LPUSH" } else { "RPUSH" };
    transport
        .query_cmd(db, redis::cmd(cmd_name).arg(key).arg(value))
        .await?;
    Ok(())
}

pub(crate) async fn list_set(
    transport: &RedisTransport,
    db: u32,
    key: &str,
    index: i64,
    value: &str,
) -> Result<()> {
    transport
        .query_cmd(db, redis::cmd("LSET").arg(key).arg(index).arg(value))
        .await?;
    Ok(())
}

pub(crate) async fn list_rem(
    transport: &RedisTransport,
    db: u32,
    key: &str,
    value: &str,
    count: i64,
) -> Result<u64> {
    let v = transport
        .query_cmd(db, redis::cmd("LREM").arg(key).arg(count).arg(value))
        .await?;
    Ok(value_to_u64(&v).unwrap_or(0))
}

pub(crate) async fn set_scan(
    transport: &RedisTransport,
    db: u32,
    key: &str,
    cursor: &str,
    pattern: &str,
    count: usize,
) -> Result<RedisSetPage> {
    let cur: u64 = cursor.trim().parse().unwrap_or(0);
    let pat = if pattern.trim().is_empty() { "*" } else { pattern.trim() };
    let total = value_to_u64(&transport.query_cmd(db, redis::cmd("SCARD").arg(key)).await?)
        .unwrap_or(0);
    let raw = transport
        .query_cmd(
            db,
            redis::cmd("SSCAN")
                .arg(key)
                .arg(cur)
                .arg("MATCH")
                .arg(pat)
                .arg("COUNT")
                .arg(count.clamp(10, 500)),
        )
        .await?;
    let (next_cur, members) = parse_scan_response(&raw)?;
    Ok(RedisSetPage {
        cursor: next_cur.to_string(),
        finished: next_cur == 0,
        total,
        members,
    })
}

pub(crate) async fn set_add(
    transport: &RedisTransport,
    db: u32,
    key: &str,
    members: &[String],
) -> Result<u64> {
    if members.is_empty() {
        return Ok(0);
    }
    let mut cmd = redis::cmd("SADD");
    cmd.arg(key);
    for m in members {
        cmd.arg(m);
    }
    let v = transport.query_cmd(db, &cmd).await?;
    Ok(value_to_u64(&v).unwrap_or(0))
}

pub(crate) async fn set_rem(
    transport: &RedisTransport,
    db: u32,
    key: &str,
    members: &[String],
) -> Result<u64> {
    if members.is_empty() {
        return Ok(0);
    }
    let mut cmd = redis::cmd("SREM");
    cmd.arg(key);
    for m in members {
        cmd.arg(m);
    }
    let v = transport.query_cmd(db, &cmd).await?;
    Ok(value_to_u64(&v).unwrap_or(0))
}

pub(crate) async fn zset_range(
    transport: &RedisTransport,
    db: u32,
    key: &str,
    offset: u64,
    count: usize,
    descending: bool,
) -> Result<RedisZSetPage> {
    let total = value_to_u64(&transport.query_cmd(db, redis::cmd("ZCARD").arg(key)).await?)
        .unwrap_or(0);
    let stop = offset.saturating_add(count.clamp(1, 500) as u64).saturating_sub(1);
    let cmd_name = if descending { "ZREVRANGE" } else { "ZRANGE" };
    let raw = transport
        .query_cmd(
            db,
            redis::cmd(cmd_name)
                .arg(key)
                .arg(offset)
                .arg(stop)
                .arg("WITHSCORES"),
        )
        .await?;
    let flat = value_to_string_list(&raw);
    let mut entries = Vec::with_capacity(flat.len() / 2);
    for pair in flat.chunks_exact(2) {
        entries.push(RedisZSetEntry {
            member: pair[0].clone(),
            score: pair[1].parse::<f64>().unwrap_or(0.0),
        });
    }
    let has_more = offset + (entries.len() as u64) < total;
    Ok(RedisZSetPage {
        offset,
        total,
        has_more,
        entries,
    })
}

pub(crate) async fn zset_add(
    transport: &RedisTransport,
    db: u32,
    key: &str,
    member: &str,
    score: f64,
) -> Result<()> {
    transport
        .query_cmd(db, redis::cmd("ZADD").arg(key).arg(score).arg(member))
        .await?;
    Ok(())
}

pub(crate) async fn zset_rem(
    transport: &RedisTransport,
    db: u32,
    key: &str,
    members: &[String],
) -> Result<u64> {
    if members.is_empty() {
        return Ok(0);
    }
    let mut cmd = redis::cmd("ZREM");
    cmd.arg(key);
    for m in members {
        cmd.arg(m);
    }
    let v = transport.query_cmd(db, &cmd).await?;
    Ok(value_to_u64(&v).unwrap_or(0))
}

pub(crate) async fn stream_range(
    transport: &RedisTransport,
    db: u32,
    key: &str,
    cursor: Option<&str>,
    count: usize,
    reverse: bool,
) -> Result<RedisStreamPage> {
    let total = value_to_u64(&transport.query_cmd(db, redis::cmd("XLEN").arg(key)).await?)
        .unwrap_or(0);
    let limit = count.clamp(1, 500);
    // Request limit + 1 to detect whether more entries follow cleanly.
    let fetch_count = limit + 1;
    let raw = if reverse {
        let start = cursor.map(|c| format!("({c}")).unwrap_or_else(|| "+".to_owned());
        transport
            .query_cmd(
                db,
                redis::cmd("XREVRANGE")
                    .arg(key)
                    .arg(&start)
                    .arg("-")
                    .arg("COUNT")
                    .arg(fetch_count),
            )
            .await?
    } else {
        let start = cursor.map(|c| format!("({c}")).unwrap_or_else(|| "-".to_owned());
        transport
            .query_cmd(
                db,
                redis::cmd("XRANGE")
                    .arg(key)
                    .arg(&start)
                    .arg("+")
                    .arg("COUNT")
                    .arg(fetch_count),
            )
            .await?
    };

    let mut entries = parse_stream_entries(&raw);
    let has_more = entries.len() > limit;
    if has_more {
        entries.truncate(limit);
    }
    let next_cursor = if has_more {
        entries.last().map(|e| e.id.clone())
    } else {
        None
    };

    Ok(RedisStreamPage {
        total,
        has_more,
        next_cursor,
        entries,
    })
}

pub(crate) async fn stream_add(
    transport: &RedisTransport,
    db: u32,
    key: &str,
    id: Option<&str>,
    fields: &[(String, String)],
) -> Result<String> {
    if fields.is_empty() {
        bail!("Stream entry requires at least one field/value pair");
    }
    let entry_id = id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("*");
    let mut cmd = redis::cmd("XADD");
    cmd.arg(key).arg(entry_id);
    for (f, v) in fields {
        cmd.arg(f).arg(v);
    }
    let raw = transport.query_cmd(db, &cmd).await?;
    Ok(value_to_string(&raw).unwrap_or_else(|| entry_id.to_owned()))
}

pub(crate) async fn stream_del(
    transport: &RedisTransport,
    db: u32,
    key: &str,
    ids: &[String],
) -> Result<u64> {
    if ids.is_empty() {
        return Ok(0);
    }
    let mut cmd = redis::cmd("XDEL");
    cmd.arg(key);
    for id in ids {
        cmd.arg(id);
    }
    let v = transport.query_cmd(db, &cmd).await?;
    Ok(value_to_u64(&v).unwrap_or(0))
}

pub(crate) async fn stream_groups(
    transport: &RedisTransport,
    db: u32,
    key: &str,
) -> Result<Vec<RedisStreamGroupInfo>> {
    let raw = transport
        .query_cmd(db, redis::cmd("XINFO").arg("GROUPS").arg(key))
        .await?;
    Ok(parse_stream_groups(&raw))
}

// --- Console, Info, Slowlog, Publish ---

/// Executes one or more Redis commands from the interactive console.
pub(crate) async fn execute_commands(
    transport: &RedisTransport,
    db: u32,
    script: &str,
    read_only_guard: bool,
) -> Result<Vec<RedisCommandResult>> {
    let parsed = parse_redis_commands(script)?;
    // Validate the entire script up front so no earlier command mutates state if a later one is disallowed.
    let mut validated = Vec::with_capacity(parsed.len());
    for (line, argv) in parsed {
        validate_multiplexed_command(&argv)?;
        let risk = classify_redis_command(&argv);
        if read_only_guard && risk != RedisCommandRisk::ReadOnly {
            bail!(
                "Command `{}` is blocked because this connection is read-only.",
                argv.first().map(String::as_str).unwrap_or("")
            );
        }
        validated.push((line, argv, risk));
    }

    let mut results = Vec::with_capacity(validated.len());
    for (line, argv, risk) in validated {
        let started = Instant::now();
        let mut cmd = redis::cmd(&argv[0]);
        for arg in &argv[1..] {
            cmd.arg(arg);
        }
        match transport.query_cmd(db, &cmd).await {
            Ok(val) => {
                let elapsed_ms = started.elapsed().as_millis() as u64;
                // Log only command name and argument count; arguments may contain secrets.
                tracing::debug!(
                    db,
                    command = %argv[0],
                    arg_count = argv.len().saturating_sub(1),
                    elapsed_ms,
                    "redis command executed"
                );
                results.push(RedisCommandResult {
                    command: line,
                    output: format_redis_value(&val),
                    json_value: redis_value_to_json(&val),
                    elapsed_ms,
                    risk,
                    is_error: false,
                });
            }
            Err(err) => {
                let elapsed_ms = started.elapsed().as_millis() as u64;
                // Log only the error category so server responses echoing command args never leak secrets.
                let error_kind = err
                    .downcast_ref::<redis::RedisError>()
                    .map(|e| format!("{:?}", e.kind()))
                    .unwrap_or_else(|| "RedisCommandError".to_owned());
                tracing::warn!(
                    db,
                    command = %argv[0],
                    arg_count = argv.len().saturating_sub(1),
                    elapsed_ms,
                    error_kind = %error_kind,
                    "redis command failed"
                );
                let msg = format!("(error) {err}");
                results.push(RedisCommandResult {
                    command: line,
                    output: msg.clone(),
                    json_value: serde_json::json!({ "error": msg }),
                    elapsed_ms,
                    risk,
                    is_error: true,
                });
            }
        }
    }
    Ok(results)
}

pub(crate) async fn server_info(transport: &RedisTransport) -> Result<RedisServerInfo> {
    let raw_val = if transport.is_cluster() {
        let masters = transport.cluster_master_endpoints().await?;
        let (host, port) = masters
            .first()
            .cloned()
            .ok_or_else(|| anyhow::anyhow!("no cluster master available for INFO"))?;
        let mut conn = transport.dial_node(&host, port, 0).await?;
        redis::cmd("INFO").query_async::<Value>(&mut conn).await?
    } else {
        transport.query_cmd(0, &redis::cmd("INFO")).await?
    };
    let raw = value_to_string(&raw_val).context("unexpected non-string INFO reply")?;
    Ok(parse_server_info(&raw))
}

pub(crate) async fn slowlog_get(
    transport: &RedisTransport,
    count: usize,
) -> Result<Vec<RedisSlowlogEntry>> {
    let limit = count.clamp(1, 256);
    let raw = if transport.is_cluster() {
        let masters = transport.cluster_master_endpoints().await?;
        let (host, port) = masters
            .first()
            .cloned()
            .ok_or_else(|| anyhow::anyhow!("no cluster master available for SLOWLOG"))?;
        let mut conn = transport.dial_node(&host, port, 0).await?;
        redis::cmd("SLOWLOG")
            .arg("GET")
            .arg(limit)
            .query_async::<Value>(&mut conn)
            .await?
    } else {
        transport
            .query_cmd(0, redis::cmd("SLOWLOG").arg("GET").arg(limit))
            .await?
    };
    Ok(parse_slowlog_entries(&raw))
}

pub(crate) async fn slowlog_reset(transport: &RedisTransport) -> Result<()> {
    if transport.is_cluster() {
        let masters = transport.cluster_master_endpoints().await?;
        for (host, port) in masters {
            let mut conn = transport.dial_node(&host, port, 0).await?;
            let _: () = redis::cmd("SLOWLOG")
                .arg("RESET")
                .query_async(&mut conn)
                .await?;
        }
        return Ok(());
    }
    transport
        .query_cmd(0, redis::cmd("SLOWLOG").arg("RESET"))
        .await?;
    Ok(())
}

pub(crate) async fn publish(
    transport: &RedisTransport,
    channel: &str,
    message: &str,
) -> Result<u64> {
    if channel.trim().is_empty() {
        bail!("Channel name cannot be empty");
    }
    let val = transport
        .query_cmd(0, redis::cmd("PUBLISH").arg(channel).arg(message))
        .await?;
    Ok(value_to_u64(&val).unwrap_or(0))
}

// --- Pure parsers (unit-tested below) ---

pub fn parse_server_info(raw: &str) -> RedisServerInfo {
    let mut sections: BTreeMap<String, BTreeMap<String, String>> = BTreeMap::new();
    let mut current_section = "Server".to_owned();

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if let Some(sec) = trimmed.strip_prefix('#') {
            current_section = sec.trim().to_owned();
            sections.entry(current_section.clone()).or_default();
            continue;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            sections
                .entry(current_section.clone())
                .or_default()
                .insert(k.trim().to_owned(), v.trim().to_owned());
        }
    }

    let get = |section: &str, key: &str| -> String {
        sections
            .get(section)
            .and_then(|m| m.get(key))
            .cloned()
            .unwrap_or_default()
    };
    let get_u64 = |section: &str, key: &str| -> u64 {
        get(section, key).parse::<u64>().unwrap_or(0)
    };

    let hits = get_u64("Stats", "keyspace_hits");
    let misses = get_u64("Stats", "keyspace_misses");
    let hit_rate_percent = if hits + misses > 0 {
        Some(((hits as f64) / ((hits + misses) as f64) * 10_000.0).round() / 100.0)
    } else {
        None
    };

    let keyspace = parse_keyspace_info(raw);
    let total_keys: u64 = keyspace.values().map(|(k, _, _)| *k).sum();

    let version = {
        let v = get("Server", "valkey_version");
        if !v.is_empty() {
            format!("Valkey {v}")
        } else {
            let rv = get("Server", "redis_version");
            if rv.is_empty() { "unknown".to_owned() } else { rv }
        }
    };

    let max_mem = get("Memory", "maxmemory_human");

    RedisServerInfo {
        version,
        mode: {
            let m = get("Server", "redis_mode");
            if m.is_empty() { "standalone".to_owned() } else { m }
        },
        role: {
            let r = get("Replication", "role");
            if r.is_empty() { "master".to_owned() } else { r }
        },
        os: get("Server", "os"),
        uptime_secs: get_u64("Server", "uptime_in_seconds"),
        connected_clients: get_u64("Clients", "connected_clients"),
        blocked_clients: get_u64("Clients", "blocked_clients"),
        used_memory_bytes: get_u64("Memory", "used_memory"),
        used_memory_human: {
            let h = get("Memory", "used_memory_human");
            if h.is_empty() { "0B".to_owned() } else { h }
        },
        max_memory_human: if max_mem.is_empty() || max_mem == "0B" {
            "unlimited".to_owned()
        } else {
            max_mem
        },
        ops_per_sec: get_u64("Stats", "instantaneous_ops_per_sec"),
        hit_rate_percent,
        total_keys,
        sections,
        raw: raw.to_owned(),
    }
}

pub fn parse_keyspace_info(info: &str) -> HashMap<u32, (u64, u64, Option<u64>)> {
    let mut map = HashMap::new();
    for line in info.lines() {
        let trimmed = line.trim();
        let Some((db_label, metrics)) = trimmed.split_once(':') else {
            continue;
        };
        let Some(idx_str) = db_label.strip_prefix("db") else {
            continue;
        };
        let Ok(idx) = idx_str.parse::<u32>() else {
            continue;
        };
        let mut keys = 0u64;
        let mut expires = 0u64;
        let mut avg_ttl = None;
        for part in metrics.split(',') {
            if let Some((k, v)) = part.split_once('=') {
                match k.trim() {
                    "keys" => keys = v.trim().parse().unwrap_or(0),
                    "expires" => expires = v.trim().parse().unwrap_or(0),
                    "avg_ttl" => avg_ttl = v.trim().parse().ok(),
                    _ => {}
                }
            }
        }
        map.insert(idx, (keys, expires, avg_ttl));
    }
    map
}

fn parse_config_databases(value: &Value) -> Option<u32> {
    match value {
        Value::Array(items) if items.len() >= 2 => {
            value_to_string(&items[1]).and_then(|s| s.parse().ok())
        }
        Value::Map(pairs) => pairs
            .first()
            .and_then(|(_, v)| value_to_string(v))
            .and_then(|s| s.parse().ok()),
        _ => None,
    }
}

fn parse_scan_response(value: &Value) -> Result<(u64, Vec<String>)> {
    let Value::Array(parts) = value else {
        bail!("unexpected SCAN response format");
    };
    if parts.len() < 2 {
        bail!("incomplete SCAN response");
    }
    let next_cursor = value_to_string(&parts[0])
        .and_then(|s| s.parse::<u64>().ok())
        .or_else(|| value_to_u64(&parts[0]))
        .unwrap_or(0);
    let items = value_to_string_list(&parts[1]);
    Ok((next_cursor, items))
}

fn parse_stream_entries(raw: &Value) -> Vec<RedisStreamEntry> {
    let Value::Array(entries) = raw else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(entries.len());
    for entry in entries {
        let Value::Array(parts) = entry else {
            continue;
        };
        let Some(id) = parts.first().and_then(value_to_string) else {
            continue;
        };
        let mut fields = Vec::new();
        if let Some(raw_fields) = parts.get(1) {
            match raw_fields {
                Value::Array(kv) => {
                    for pair in kv.chunks_exact(2) {
                        fields.push(RedisStreamField {
                            field: value_to_string(&pair[0]).unwrap_or_default(),
                            value: value_to_string(&pair[1]).unwrap_or_default(),
                        });
                    }
                }
                Value::Map(pairs) => {
                    for (k, v) in pairs {
                        fields.push(RedisStreamField {
                            field: value_to_string(k).unwrap_or_default(),
                            value: value_to_string(v).unwrap_or_default(),
                        });
                    }
                }
                _ => {}
            }
        }
        out.push(RedisStreamEntry { id, fields });
    }
    out
}

fn parse_stream_groups(raw: &Value) -> Vec<RedisStreamGroupInfo> {
    let Value::Array(groups) = raw else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for g in groups {
        let attrs = value_to_attr_map(g);
        let Some(name) = attrs.get("name").and_then(value_to_string) else {
            continue;
        };
        out.push(RedisStreamGroupInfo {
            name,
            consumers: attrs.get("consumers").and_then(value_to_u64).unwrap_or(0),
            pending: attrs.get("pending").and_then(value_to_u64).unwrap_or(0),
            last_delivered_id: attrs
                .get("last-delivered-id")
                .and_then(value_to_string)
                .unwrap_or_else(|| "0-0".to_owned()),
        });
    }
    out
}

fn parse_slowlog_entries(raw: &Value) -> Vec<RedisSlowlogEntry> {
    let Value::Array(items) = raw else {
        return Vec::new();
    };
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let Value::Array(parts) = item else {
            continue;
        };
        if parts.len() < 4 {
            continue;
        }
        let id = value_to_i64(&parts[0]).unwrap_or(0);
        let timestamp_secs = value_to_i64(&parts[1]).unwrap_or(0);
        let duration_micros = value_to_u64(&parts[2]).unwrap_or(0);
        let command = value_to_string_list(&parts[3]).join(" ");
        let client_addr = parts.get(4).and_then(value_to_string).filter(|s| !s.is_empty());
        let client_name = parts.get(5).and_then(value_to_string).filter(|s| !s.is_empty());
        out.push(RedisSlowlogEntry {
            id,
            timestamp_secs,
            duration_micros,
            command,
            client_addr,
            client_name,
        });
    }
    out
}

fn value_to_attr_map(v: &Value) -> HashMap<String, Value> {
    let mut map = HashMap::new();
    match v {
        Value::Array(items) => {
            for pair in items.chunks_exact(2) {
                if let Some(k) = value_to_string(&pair[0]) {
                    map.insert(k, pair[1].clone());
                }
            }
        }
        Value::Map(pairs) => {
            for (k, val) in pairs {
                if let Some(ks) = value_to_string(k) {
                    map.insert(ks, val.clone());
                }
            }
        }
        _ => {}
    }
    map
}

pub(crate) fn value_to_bytes(v: &Value) -> Option<Vec<u8>> {
    match v {
        Value::BulkString(b) => Some(b.clone()),
        Value::SimpleString(s) => Some(s.as_bytes().to_vec()),
        Value::VerbatimString { text, .. } => Some(text.as_bytes().to_vec()),
        Value::Int(i) => Some(i.to_string().into_bytes()),
        Value::Double(f) => Some(f.to_string().into_bytes()),
        _ => None,
    }
}

pub(crate) fn value_to_string(v: &Value) -> Option<String> {
    match v {
        Value::SimpleString(s) => Some(s.clone()),
        Value::BulkString(b) => Some(String::from_utf8_lossy(b).into_owned()),
        Value::VerbatimString { text, .. } => Some(text.clone()),
        Value::Okay => Some("OK".to_owned()),
        Value::Int(i) => Some(i.to_string()),
        Value::Double(f) => Some(f.to_string()),
        Value::Boolean(b) => Some(b.to_string()),
        _ => None,
    }
}

pub(crate) fn value_to_i64(v: &Value) -> Option<i64> {
    match v {
        Value::Int(i) => Some(*i),
        Value::SimpleString(s) => s.parse().ok(),
        Value::BulkString(b) => std::str::from_utf8(b).ok()?.parse().ok(),
        _ => None,
    }
}

pub(crate) fn value_to_u64(v: &Value) -> Option<u64> {
    value_to_i64(v).and_then(|i| u64::try_from(i).ok())
}

fn value_to_string_list(v: &Value) -> Vec<String> {
    match v {
        Value::Array(items) | Value::Set(items) => {
            items.iter().filter_map(value_to_string).collect()
        }
        _ => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_info_sections_and_keyspace() {
        let raw = "\
# Server\r\n\
redis_version:7.4.2\r\n\
redis_mode:standalone\r\n\
os:Darwin 25.6.0 arm64\r\n\
uptime_in_seconds:3600\r\n\
# Clients\r\n\
connected_clients:12\r\n\
blocked_clients:1\r\n\
# Memory\r\n\
used_memory:1048576\r\n\
used_memory_human:1.00M\r\n\
maxmemory_human:0B\r\n\
# Stats\r\n\
instantaneous_ops_per_sec:250\r\n\
keyspace_hits:800\r\n\
keyspace_misses:200\r\n\
# Replication\r\n\
role:master\r\n\
# Keyspace\r\n\
db0:keys=42,expires=5,avg_ttl=12000\r\n\
db2:keys=10,expires=0,avg_ttl=0\r\n";

        let info = parse_server_info(raw);
        assert_eq!(info.version, "7.4.2");
        assert_eq!(info.mode, "standalone");
        assert_eq!(info.connected_clients, 12);
        assert_eq!(info.used_memory_human, "1.00M");
        assert_eq!(info.max_memory_human, "unlimited");
        assert_eq!(info.ops_per_sec, 250);
        assert_eq!(info.hit_rate_percent, Some(80.0));
        assert_eq!(info.total_keys, 52);

        let ks = parse_keyspace_info(raw);
        assert_eq!(ks.get(&0), Some(&(42, 5, Some(12000))));
        assert_eq!(ks.get(&2), Some(&(10, 0, Some(0))));
    }
}
