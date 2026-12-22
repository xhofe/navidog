//! Redis CLI command parsing (`shlex`), safety/risk classification, and RESP value formatting.

use anyhow::{Result, bail};
use navidog_db::{CellValue, QueryResultSet, ResultColumn};
use serde_json::{Value as JsonValue, json};

use crate::types::RedisCommandRisk;

/// Splits a multi-line Redis console script into individual command argument vectors.
///
/// Blank lines and `#` / `--` comment lines are skipped; each command line is tokenized
/// with `shlex` so quoted keys/values with spaces and escapes work like `redis-cli`.
pub fn parse_redis_commands(input: &str) -> Result<Vec<(String, Vec<String>)>> {
    let mut commands = Vec::new();
    for raw_line in input.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with("--") {
            continue;
        }
        let argv = shlex::split(line)
            .ok_or_else(|| anyhow::anyhow!("unterminated quote or escape in command: {line}"))?;
        if !argv.is_empty() {
            commands.push((line.to_owned(), argv));
        }
    }
    if commands.is_empty() {
        bail!("command is empty");
    }
    Ok(commands)
}

/// Classifies a Redis command argv into Navidog's 4-tier safety model.
///
/// Unknown commands default to `Destructive` (fail-closed) so read-only / approval gates
/// never silently allow unfamiliar mutating or module commands.
pub fn classify_redis_command(argv: &[String]) -> RedisCommandRisk {
    let Some(first) = argv.first() else {
        return RedisCommandRisk::ReadOnly;
    };
    let cmd = first.to_ascii_uppercase();
    let sub = argv.get(1).map(|s| s.to_ascii_uppercase());

    match cmd.as_str() {
        // Pure read-only commands
        "PING" | "ECHO" | "TIME" | "DBSIZE" | "INFO" | "ROLE" | "LASTSAVE" | "EXISTS"
        | "TYPE" | "TTL" | "PTTL" | "EXPIRETIME" | "PEXPIRETIME" | "RANDOMKEY" | "SCAN"
        | "KEYS" | "DUMP" | "TOUCH" | "GET" | "MGET" | "GETRANGE" | "SUBSTR" | "STRLEN"
        | "GETBIT" | "BITCOUNT" | "BITPOS" | "LCS" | "HGET" | "HMGET" | "HGETALL" | "HKEYS"
        | "HVALS" | "HLEN" | "HEXISTS" | "HSTRLEN" | "HSCAN" | "HRANDFIELD" | "HTTL"
        | "HPTTL" | "LLEN" | "LRANGE" | "LINDEX" | "LPOS" | "SCARD" | "SISMEMBER"
        | "SMISMEMBER" | "SMEMBERS" | "SRANDMEMBER" | "SSCAN" | "SDIFF" | "SINTER"
        | "SINTERCARD" | "SUNION" | "ZCARD" | "ZCOUNT" | "ZLEXCOUNT" | "ZSCORE" | "ZMSCORE"
        | "ZRANK" | "ZREVRANK" | "ZRANGE" | "ZREVRANGE" | "ZRANGEBYSCORE"
        | "ZREVRANGEBYSCORE" | "ZRANGEBYLEX" | "ZREVRANGEBYLEX" | "ZSCAN" | "ZRANDMEMBER"
        | "ZDIFF" | "ZINTER" | "ZINTERCARD" | "ZUNION" | "XLEN" | "XRANGE" | "XREVRANGE"
        | "XPENDING" | "XREAD" | "PFCOUNT" | "GEOHASH" | "GEOPOS" | "GEODIST" | "GEOSEARCH"
        | "GEORADIUS_RO" | "GEORADIUSBYMEMBER_RO" | "JSON.GET" | "JSON.MGET" | "JSON.TYPE"
        | "JSON.STRLEN" | "JSON.ARRLEN" | "JSON.OBJKEYS" | "JSON.OBJLEN" | "FT.INFO"
        | "FT.SEARCH" | "FT.AGGREGATE" | "FT._LIST" | "COMMAND" => {
            RedisCommandRisk::ReadOnly
        }
        // Subcommand-gated read vs admin/write
        "CONFIG" => match sub.as_deref() {
            Some("GET") => RedisCommandRisk::ReadOnly,
            _ => RedisCommandRisk::Admin,
        },
        "CLIENT" => match sub.as_deref() {
            Some("LIST" | "ID" | "GETNAME" | "INFO" | "NO-EVICT" | "GETREDIR") => {
                RedisCommandRisk::ReadOnly
            }
            Some("KILL") => RedisCommandRisk::Destructive,
            _ => RedisCommandRisk::Admin,
        },
        "CLUSTER" => match sub.as_deref() {
            Some(
                "INFO" | "NODES" | "SLOTS" | "SHARDS" | "KEYSLOT" | "COUNTKEYSINSLOT"
                | "GETKEYSINSLOT" | "MYID" | "REPLICAS" | "LINKS",
            ) => RedisCommandRisk::ReadOnly,
            Some("RESET" | "FAILOVER" | "FLUSHSLOTS" | "FORGET") => RedisCommandRisk::Destructive,
            _ => RedisCommandRisk::Admin,
        },
        "SENTINEL" => match sub.as_deref() {
            Some("MASTERS" | "MASTER" | "REPLICAS" | "SENTINELS" | "GET-MASTER-ADDR-BY-NAME" | "CKQUORUM") => {
                RedisCommandRisk::ReadOnly
            }
            _ => RedisCommandRisk::Admin,
        },
        "SLOWLOG" => match sub.as_deref() {
            Some("GET" | "LEN") => RedisCommandRisk::ReadOnly,
            _ => RedisCommandRisk::Admin,
        },
        "MEMORY" => match sub.as_deref() {
            Some("USAGE" | "STATS" | "DOCTOR" | "MALLOC-STATS") => RedisCommandRisk::ReadOnly,
            _ => RedisCommandRisk::Admin,
        },
        "OBJECT" => match sub.as_deref() {
            Some("ENCODING" | "FREQ" | "IDLETIME" | "REFCOUNT" | "HELP") => {
                RedisCommandRisk::ReadOnly
            }
            _ => RedisCommandRisk::Admin,
        },
        "XINFO" => RedisCommandRisk::ReadOnly,
        "PUBSUB" => RedisCommandRisk::ReadOnly,
        "LATENCY" => match sub.as_deref() {
            Some("LATEST" | "HISTORY" | "DOCTOR" | "GRAPH" | "HISTOGRAM") => {
                RedisCommandRisk::ReadOnly
            }
            _ => RedisCommandRisk::Admin,
        },
        "ACL" => match sub.as_deref() {
            Some("LIST" | "USERS" | "GETUSER" | "WHOAMI" | "CAT" | "DRYRUN") => {
                RedisCommandRisk::ReadOnly
            }
            Some("LOG")
                if !argv
                    .get(2)
                    .is_some_and(|arg| arg.eq_ignore_ascii_case("RESET")) =>
            {
                RedisCommandRisk::ReadOnly
            }
            _ => RedisCommandRisk::Admin,
        },
        "SELECT" | "HELLO" | "AUTH" | "RESET" | "QUIT" => RedisCommandRisk::Admin,
        "SCRIPT" => match sub.as_deref() {
            Some("EXISTS") => RedisCommandRisk::ReadOnly,
            Some("FLUSH" | "KILL") => RedisCommandRisk::Destructive,
            _ => RedisCommandRisk::Admin,
        },
        "FUNCTION" => match sub.as_deref() {
            Some("LIST" | "STATS" | "DUMP") => RedisCommandRisk::ReadOnly,
            Some("FLUSH" | "DELETE" | "KILL") => RedisCommandRisk::Destructive,
            _ => RedisCommandRisk::Admin,
        },
        // Standard writes (DML-equivalent)
        "SET" | "SETNX" | "SETEX" | "PSETEX" | "MSET" | "MSETNX" | "APPEND" | "INCR"
        | "INCRBY" | "INCRBYFLOAT" | "DECR" | "DECRBY" | "GETSET" | "GETEX" | "SETRANGE"
        | "SETBIT" | "BITOP" | "BITFIELD" | "EXPIRE" | "PEXPIRE" | "EXPIREAT" | "PEXPIREAT"
        | "PERSIST" | "RENAME" | "RENAMENX" | "COPY" | "HSET" | "HSETNX" | "HMSET" | "HINCRBY"
        | "HINCRBYFLOAT" | "HEXPIRE" | "HPERSIST" | "LPUSH" | "LPUSHX" | "RPUSH" | "RPUSHX"
        | "LSET" | "LINSERT" | "LPOP" | "RPOP" | "LMOVE" | "LMPOP" | "LTRIM" | "LREM" | "SADD"
        | "SMOVE" | "SPOP" | "ZADD" | "ZINCRBY" | "ZPOPMIN" | "ZPOPMAX" | "ZMPOP" | "XADD"
        | "XACK" | "XCLAIM" | "XAUTOCLAIM" | "XTRIM" | "PFADD" | "PFMERGE" | "GEOADD"
        | "PUBLISH" | "SPUBLISH" | "JSON.SET" | "JSON.MERGE" | "JSON.NUMINCRBY"
        | "JSON.ARRAPPEND" | "JSON.STRAPPEND" => RedisCommandRisk::Write,
        // Destructive commands
        "DEL" | "UNLINK" | "HDEL" | "SREM" | "ZREM" | "ZREMRANGEBYRANK"
        | "ZREMRANGEBYSCORE" | "ZREMRANGEBYLEX" | "XDEL" | "XGROUP" | "FLUSHDB" | "FLUSHALL"
        | "SWAPDB" | "SHUTDOWN" | "DEBUG" | "MIGRATE" | "RESTORE" | "MOVE" | "EVAL"
        | "EVALSHA" | "FCALL" | "REPLICAOF" | "SLAVEOF" | "FAILOVER" | "BGSAVE"
        | "BGREWRITEAOF" | "SAVE" | "JSON.DEL" | "JSON.CLEAR" | "FT.DROPINDEX" => {
            RedisCommandRisk::Destructive
        }
        // Fail closed on unknown/custom commands
        _ => RedisCommandRisk::Destructive,
    }
}

/// Rejects connection-scoped commands that would mutate shared multiplexed connection state
/// (e.g. changing the logical DB cached under `db0` or altering auth/protocol state).
pub fn validate_multiplexed_command(argv: &[String]) -> Result<()> {
    let Some(first) = argv.first() else {
        return Ok(());
    };
    let cmd = first.to_ascii_uppercase();
    match cmd.as_str() {
        "SELECT" => bail!(
            "`SELECT` is not allowed in the shared multiplexed session because it would switch the database for subsequent operations; use the DB selector or `--database` option instead."
        ),
        "AUTH" | "HELLO" | "RESET" | "QUIT" => bail!(
            "`{cmd}` mutates connection-level session state and is blocked on shared multiplexed Redis connections."
        ),
        _ => Ok(()),
    }
}

/// Classifies a multi-line Redis script, returning the highest risk across all commands.
pub fn classify_redis_script(input: &str) -> (RedisCommandRisk, usize) {
    let Ok(cmds) = parse_redis_commands(input) else {
        return (RedisCommandRisk::Destructive, 0);
    };
    let mut worst = RedisCommandRisk::ReadOnly;
    for (_, argv) in &cmds {
        let r = classify_redis_command(argv);
        if risk_rank(r) > risk_rank(worst) {
            worst = r;
        }
    }
    (worst, cmds.len())
}

fn risk_rank(r: RedisCommandRisk) -> u8 {
    match r {
        RedisCommandRisk::ReadOnly => 0,
        RedisCommandRisk::Write => 1,
        RedisCommandRisk::Admin => 2,
        RedisCommandRisk::Destructive => 3,
    }
}

/// Converts a RESP `redis::Value` to a human-readable `redis-cli`-like string.
pub fn format_redis_value(value: &redis::Value) -> String {
    format_value_indented(value, 0)
}

fn format_value_indented(value: &redis::Value, indent: usize) -> String {
    let pad = " ".repeat(indent);
    match value {
        redis::Value::Nil => "(nil)".to_owned(),
        redis::Value::Int(i) => format!("(integer) {i}"),
        redis::Value::Double(f) => format!("(double) {f}"),
        redis::Value::Boolean(b) => format!("(boolean) {b}"),
        redis::Value::Okay => "OK".to_owned(),
        redis::Value::SimpleString(s) => s.clone(),
        redis::Value::BulkString(bytes) => match std::str::from_utf8(bytes) {
            Ok(s) => format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\"")),
            Err(_) => format!("(binary {} bytes)", bytes.len()),
        },
        redis::Value::VerbatimString { text, .. } => text.clone(),
        redis::Value::BigNumber(n) => n.to_string(),
        redis::Value::Array(items) | redis::Value::Set(items) => {
            if items.is_empty() {
                "(empty array)".to_owned()
            } else {
                items
                    .iter()
                    .enumerate()
                    .map(|(idx, item)| {
                        let rendered = format_value_indented(item, indent + 3);
                        if idx == 0 {
                            format!("{}) {}", idx + 1, rendered)
                        } else {
                            format!("{pad}{}) {}", idx + 1, rendered)
                        }
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
            }
        }
        redis::Value::Map(pairs) => {
            if pairs.is_empty() {
                "(empty map)".to_owned()
            } else {
                pairs
                    .iter()
                    .enumerate()
                    .map(|(idx, (k, v))| {
                        let ks = format_value_indented(k, 0);
                        let vs = format_value_indented(v, indent + 3);
                        if idx == 0 {
                            format!("{ks} => {vs}")
                        } else {
                            format!("{pad}{ks} => {vs}")
                        }
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
            }
        }
        redis::Value::Attribute { data, .. } => format_value_indented(data, indent),
        redis::Value::Push { kind, data } => {
            let body = data
                .iter()
                .map(|v| format_value_indented(v, indent + 2))
                .collect::<Vec<_>>()
                .join(", ");
            format!("(push {kind:?}) [{body}]")
        }
        redis::Value::ServerError(err) => format!("(error) {err}"),
        other => format!("{other:?}"),
    }
}

/// Converts a RESP `redis::Value` to a structured JSON value.
pub fn redis_value_to_json(value: &redis::Value) -> JsonValue {
    match value {
        redis::Value::Nil => JsonValue::Null,
        redis::Value::Int(i) => json!(i),
        redis::Value::Double(f) => json!(f),
        redis::Value::Boolean(b) => json!(b),
        redis::Value::Okay => JsonValue::String("OK".to_owned()),
        redis::Value::SimpleString(s) => JsonValue::String(s.clone()),
        redis::Value::BulkString(bytes) => match std::str::from_utf8(bytes) {
            Ok(s) => JsonValue::String(s.to_owned()),
            Err(_) => json!({
                "encoding": "hex",
                "byteLen": bytes.len(),
                "hex": bytes.iter().take(64).map(|b| format!("{b:02x}")).collect::<Vec<_>>().join(" "),
            }),
        },
        redis::Value::VerbatimString { text, .. } => JsonValue::String(text.clone()),
        redis::Value::BigNumber(n) => JsonValue::String(n.to_string()),
        redis::Value::Array(items) | redis::Value::Set(items) => {
            JsonValue::Array(items.iter().map(redis_value_to_json).collect())
        }
        redis::Value::Map(pairs) => {
            let mut obj = serde_json::Map::new();
            for (k, v) in pairs {
                let key = match k {
                    redis::Value::SimpleString(s) => s.clone(),
                    redis::Value::BulkString(b) => String::from_utf8_lossy(b).into_owned(),
                    other => format_redis_value(other),
                };
                obj.insert(key, redis_value_to_json(v));
            }
            JsonValue::Object(obj)
        }
        redis::Value::Attribute { data, .. } => redis_value_to_json(data),
        redis::Value::Push { kind, data } => json!({
            "push": format!("{kind:?}"),
            "data": data.iter().map(redis_value_to_json).collect::<Vec<_>>(),
        }),
        redis::Value::ServerError(err) => json!({ "error": err.to_string() }),
        other => JsonValue::String(format!("{other:?}")),
    }
}

/// Converts a RESP `redis::Value` into a tabular `QueryResultSet` for unified CLI/MCP/AI output.
pub fn redis_value_to_result_set(
    statement: String,
    value: &redis::Value,
    elapsed_ms: u64,
) -> QueryResultSet {
    let col = |name: &str, data_type: &str| ResultColumn {
        name: name.to_owned(),
        data_type: data_type.to_owned(),
        primary_key: false,
        foreign_key: false,
        nullable: true,
        comment: None,
    };

    match value {
        redis::Value::Array(items) | redis::Value::Set(items) => {
            let rows = items
                .iter()
                .enumerate()
                .map(|(i, item)| {
                    vec![
                        CellValue::Int((i + 1) as i64),
                        redis_scalar_to_cell(item),
                    ]
                })
                .collect::<Vec<_>>();
            let count = rows.len();
            QueryResultSet {
                statement,
                columns: vec![col("index", "integer"), col("value", "text")],
                rows,
                affected_rows: count as u64,
                elapsed_ms,
                message: format!("{count} item(s)"),
                editable_table: None,
                editable_schema: None,
            }
        }
        redis::Value::Map(pairs) => {
            let rows = pairs
                .iter()
                .map(|(k, v)| vec![redis_scalar_to_cell(k), redis_scalar_to_cell(v)])
                .collect::<Vec<_>>();
            let count = rows.len();
            QueryResultSet {
                statement,
                columns: vec![col("field", "text"), col("value", "text")],
                rows,
                affected_rows: count as u64,
                elapsed_ms,
                message: format!("{count} entry(s)"),
                editable_table: None,
                editable_schema: None,
            }
        }
        other => {
            let formatted = format_redis_value(other);
            QueryResultSet {
                statement,
                columns: vec![col("result", "text")],
                rows: vec![vec![redis_scalar_to_cell(other)]],
                affected_rows: 1,
                elapsed_ms,
                message: formatted,
                editable_table: None,
                editable_schema: None,
            }
        }
    }
}

fn redis_scalar_to_cell(value: &redis::Value) -> CellValue {
    match value {
        redis::Value::Nil => CellValue::Null,
        redis::Value::Int(i) => CellValue::Int(*i),
        redis::Value::Double(f) => CellValue::Float(*f),
        redis::Value::Boolean(b) => CellValue::Bool(*b),
        redis::Value::Okay => CellValue::Text("OK".to_owned()),
        redis::Value::SimpleString(s) => CellValue::Text(s.clone()),
        redis::Value::BulkString(bytes) => match std::str::from_utf8(bytes) {
            Ok(s) => CellValue::Text(s.to_owned()),
            Err(_) => CellValue::Bytes(bytes.clone()),
        },
        other => CellValue::Text(format_redis_value(other)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_quoted_and_multiline_redis_commands() {
        let script = r#"
            # comment line
            SET "user:1:name" "Alice Smith" EX 60
            GET user:1:name
        "#;
        let cmds = parse_redis_commands(script).unwrap();
        assert_eq!(cmds.len(), 2);
        assert_eq!(
            cmds[0].1,
            vec!["SET", "user:1:name", "Alice Smith", "EX", "60"]
        );
        assert_eq!(cmds[1].1, vec!["GET", "user:1:name"]);
    }

    #[test]
    fn classifies_redis_command_risks_accurately() {
        let classify = |s: &str| classify_redis_command(&shlex::split(s).unwrap());
        assert_eq!(classify("GET foo"), RedisCommandRisk::ReadOnly);
        assert_eq!(classify("HSCAN myhash 0 MATCH a*"), RedisCommandRisk::ReadOnly);
        assert_eq!(classify("CONFIG GET databases"), RedisCommandRisk::ReadOnly);
        assert_eq!(classify("ACL LOG 10"), RedisCommandRisk::ReadOnly);
        assert_eq!(classify("ACL LOG RESET"), RedisCommandRisk::Admin);
        assert_eq!(classify("SELECT 1"), RedisCommandRisk::Admin);
        assert_eq!(classify("CONFIG SET maxmemory 1gb"), RedisCommandRisk::Admin);
        assert_eq!(classify("SET foo bar"), RedisCommandRisk::Write);
        assert_eq!(classify("DEL foo"), RedisCommandRisk::Destructive);
        assert_eq!(classify("FLUSHDB"), RedisCommandRisk::Destructive);
        assert_eq!(classify("UNKNOWN_CUSTOM_CMD 1"), RedisCommandRisk::Destructive);
        assert!(validate_multiplexed_command(&["SELECT".into(), "1".into()]).is_err());
        assert!(validate_multiplexed_command(&["GET".into(), "foo".into()]).is_ok());
    }

    #[test]
    fn formats_resp_values_cleanly() {
        assert_eq!(format_redis_value(&redis::Value::Nil), "(nil)");
        assert_eq!(format_redis_value(&redis::Value::Int(42)), "(integer) 42");
        assert_eq!(format_redis_value(&redis::Value::Okay), "OK");
        let arr = redis::Value::Array(vec![
            redis::Value::BulkString(b"a".to_vec()),
            redis::Value::BulkString(b"b".to_vec()),
        ]);
        assert_eq!(format_redis_value(&arr), "1) \"a\"\n2) \"b\"");
    }
}
