//! `RedisDriver` and `RedisSession`: rich Redis API + `navidog_db::Session` bridge.

use std::sync::Arc;
use std::time::Instant;

use anyhow::{Result, bail};
use async_trait::async_trait;
use navidog_core::ConnectionConfig;
use navidog_db::{
    ConnectSecrets, DatabaseInfo, Driver, MaintenanceAction, MaintenanceOutput, ObjectKind,
    ObjectSummary, PageResult, QueryExecution, QueryResultSet, RowChange, SchemaInfo, Session,
    TableMetadata, TableReadRequest,
};
use tokio_util::sync::CancellationToken;

use crate::command::{
    classify_redis_command, parse_redis_commands, redis_value_to_result_set,
    validate_multiplexed_command,
};
use crate::connect::{RedisTransport, SharedTransport};
use crate::ops;
use crate::realtime;
use crate::types::{
    RedisCommandResult, RedisCommandRisk, RedisCreateKeyRequest, RedisDbInfo, RedisHashPage,
    RedisKeyDetail, RedisListPage, RedisMonitorEvent, RedisPubSubEvent, RedisScanPage,
    RedisServerInfo, RedisSetPage, RedisSlowlogEntry, RedisStreamGroupInfo, RedisStreamPage,
    RedisZSetPage,
};

/// Active Redis connection session exposing both native Redis APIs and `navidog_db::Session`.
pub struct RedisSession {
    transport: SharedTransport,
    read_only: bool,
}

impl RedisSession {
    pub async fn connect(config: &ConnectionConfig, secrets: &ConnectSecrets) -> Result<Self> {
        let transport = RedisTransport::connect(config, secrets).await?;
        Ok(Self {
            transport: Arc::new(transport),
            read_only: config.read_only,
        })
    }

    pub fn default_db(&self) -> u32 {
        if self.transport.is_cluster() {
            0
        } else {
            self.transport.config.redis.db
        }
    }

    pub fn is_cluster(&self) -> bool {
        self.transport.is_cluster()
    }

    pub fn is_read_only(&self) -> bool {
        self.read_only
    }

    fn ensure_writable(&self, action: &str) -> Result<()> {
        if self.read_only {
            bail!("Cannot {action}: this Redis connection is configured as read-only.");
        }
        Ok(())
    }

    pub async fn list_dbs(&self) -> Result<Vec<RedisDbInfo>> {
        ops::list_dbs(&self.transport).await
    }

    pub async fn scan_keys(
        &self,
        db: u32,
        cursor: &str,
        pattern: &str,
        key_type: Option<&str>,
        count: usize,
    ) -> Result<RedisScanPage> {
        ops::scan_keys(&self.transport, db, cursor, pattern, key_type, count).await
    }

    pub async fn get_key_detail(&self, db: u32, key: &str) -> Result<RedisKeyDetail> {
        ops::get_key_detail(&self.transport, db, key).await
    }

    pub async fn create_key(&self, req: &RedisCreateKeyRequest) -> Result<()> {
        self.ensure_writable("create key")?;
        ops::create_key(&self.transport, req).await
    }

    pub async fn set_string(
        &self,
        db: u32,
        key: &str,
        value: &str,
        ttl_secs: Option<i64>,
    ) -> Result<()> {
        self.ensure_writable("update string key")?;
        ops::set_string(&self.transport, db, key, value, ttl_secs).await
    }

    pub async fn delete_keys(&self, db: u32, keys: &[String]) -> Result<u64> {
        self.ensure_writable("delete keys")?;
        ops::delete_keys(&self.transport, db, keys).await
    }

    pub async fn rename_key(&self, db: u32, old_key: &str, new_key: &str) -> Result<()> {
        self.ensure_writable("rename key")?;
        ops::rename_key(&self.transport, db, old_key, new_key).await
    }

    pub async fn set_ttl(&self, db: u32, key: &str, ttl_secs: i64) -> Result<()> {
        self.ensure_writable("update TTL")?;
        ops::set_ttl(&self.transport, db, key, ttl_secs).await
    }

    pub async fn flush_db(&self, db: u32) -> Result<()> {
        self.ensure_writable("flush database")?;
        ops::flush_db(&self.transport, db).await
    }

    pub async fn hash_scan(
        &self,
        db: u32,
        key: &str,
        cursor: &str,
        pattern: &str,
        count: usize,
    ) -> Result<RedisHashPage> {
        ops::hash_scan(&self.transport, db, key, cursor, pattern, count).await
    }

    pub async fn hash_set(&self, db: u32, key: &str, field: &str, value: &str) -> Result<()> {
        self.ensure_writable("modify hash")?;
        ops::hash_set(&self.transport, db, key, field, value).await
    }

    pub async fn hash_del(&self, db: u32, key: &str, fields: &[String]) -> Result<u64> {
        self.ensure_writable("delete hash fields")?;
        ops::hash_del(&self.transport, db, key, fields).await
    }

    pub async fn list_range(
        &self,
        db: u32,
        key: &str,
        start: u64,
        count: usize,
    ) -> Result<RedisListPage> {
        ops::list_range(&self.transport, db, key, start, count).await
    }

    pub async fn list_push(&self, db: u32, key: &str, value: &str, head: bool) -> Result<()> {
        self.ensure_writable("push to list")?;
        ops::list_push(&self.transport, db, key, value, head).await
    }

    pub async fn list_set(&self, db: u32, key: &str, index: i64, value: &str) -> Result<()> {
        self.ensure_writable("update list item")?;
        ops::list_set(&self.transport, db, key, index, value).await
    }

    pub async fn list_rem(
        &self,
        db: u32,
        key: &str,
        value: &str,
        count: i64,
    ) -> Result<u64> {
        self.ensure_writable("remove list item")?;
        ops::list_rem(&self.transport, db, key, value, count).await
    }

    pub async fn set_scan(
        &self,
        db: u32,
        key: &str,
        cursor: &str,
        pattern: &str,
        count: usize,
    ) -> Result<RedisSetPage> {
        ops::set_scan(&self.transport, db, key, cursor, pattern, count).await
    }

    pub async fn set_add(&self, db: u32, key: &str, members: &[String]) -> Result<u64> {
        self.ensure_writable("add set members")?;
        ops::set_add(&self.transport, db, key, members).await
    }

    pub async fn set_rem(&self, db: u32, key: &str, members: &[String]) -> Result<u64> {
        self.ensure_writable("remove set members")?;
        ops::set_rem(&self.transport, db, key, members).await
    }

    pub async fn zset_range(
        &self,
        db: u32,
        key: &str,
        offset: u64,
        count: usize,
        descending: bool,
    ) -> Result<RedisZSetPage> {
        ops::zset_range(&self.transport, db, key, offset, count, descending).await
    }

    pub async fn zset_add(&self, db: u32, key: &str, member: &str, score: f64) -> Result<()> {
        self.ensure_writable("modify sorted set")?;
        ops::zset_add(&self.transport, db, key, member, score).await
    }

    pub async fn zset_rem(&self, db: u32, key: &str, members: &[String]) -> Result<u64> {
        self.ensure_writable("remove sorted set members")?;
        ops::zset_rem(&self.transport, db, key, members).await
    }

    pub async fn stream_range(
        &self,
        db: u32,
        key: &str,
        cursor: Option<&str>,
        count: usize,
        reverse: bool,
    ) -> Result<RedisStreamPage> {
        ops::stream_range(&self.transport, db, key, cursor, count, reverse).await
    }

    pub async fn stream_add(
        &self,
        db: u32,
        key: &str,
        id: Option<&str>,
        fields: &[(String, String)],
    ) -> Result<String> {
        self.ensure_writable("add stream entry")?;
        ops::stream_add(&self.transport, db, key, id, fields).await
    }

    pub async fn stream_del(&self, db: u32, key: &str, ids: &[String]) -> Result<u64> {
        self.ensure_writable("delete stream entries")?;
        ops::stream_del(&self.transport, db, key, ids).await
    }

    pub async fn stream_groups(&self, db: u32, key: &str) -> Result<Vec<RedisStreamGroupInfo>> {
        ops::stream_groups(&self.transport, db, key).await
    }

    pub async fn execute_commands(
        &self,
        db: u32,
        script: &str,
    ) -> Result<Vec<RedisCommandResult>> {
        ops::execute_commands(&self.transport, db, script, self.read_only).await
    }

    pub async fn server_info(&self) -> Result<RedisServerInfo> {
        ops::server_info(&self.transport).await
    }

    pub async fn slowlog_get(&self, count: usize) -> Result<Vec<RedisSlowlogEntry>> {
        ops::slowlog_get(&self.transport, count).await
    }

    pub async fn slowlog_reset(&self) -> Result<()> {
        self.ensure_writable("reset slowlog")?;
        ops::slowlog_reset(&self.transport).await
    }

    pub async fn publish(&self, channel: &str, message: &str) -> Result<u64> {
        self.ensure_writable("publish message")?;
        ops::publish(&self.transport, channel, message).await
    }

    pub async fn run_pubsub<F>(
        &self,
        channels: Vec<String>,
        patterns: Vec<String>,
        cancel: CancellationToken,
        emit: F,
    ) -> Result<()>
    where
        F: FnMut(RedisPubSubEvent),
    {
        realtime::run_pubsub(&self.transport, channels, patterns, cancel, emit).await
    }

    pub async fn run_monitor<F>(&self, cancel: CancellationToken, emit: F) -> Result<()>
    where
        F: FnMut(RedisMonitorEvent),
    {
        realtime::run_monitor(&self.transport, cancel, emit).await
    }
}

fn parse_db_name(database: Option<&str>, fallback: u32) -> u32 {
    database
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|s| {
            s.strip_prefix("db")
                .or_else(|| s.strip_prefix("DB"))
                .unwrap_or(s)
                .parse::<u32>()
                .ok()
        })
        .unwrap_or(fallback)
}

#[async_trait]
impl Session for RedisSession {
    async fn ping(&self) -> Result<u64> {
        let started = Instant::now();
        let _ = self
            .transport
            .query_cmd(self.default_db(), &redis::cmd("PING"))
            .await?;
        Ok(started.elapsed().as_millis() as u64)
    }

    async fn server_version(&self) -> Result<String> {
        let info = ops::server_info(&self.transport).await?;
        Ok(info.version)
    }

    async fn list_databases(&self) -> Result<Vec<DatabaseInfo>> {
        let dbs = ops::list_dbs(&self.transport).await?;
        Ok(dbs
            .into_iter()
            .map(|d| DatabaseInfo {
                name: d.name,
                charset: Some(format!("{} keys", d.key_count)),
                collation: None,
            })
            .collect())
    }

    async fn list_schemas(&self, _database: Option<&str>) -> Result<Vec<SchemaInfo>> {
        Ok(Vec::new())
    }

    async fn list_objects(
        &self,
        _database: Option<&str>,
        _schema: Option<&str>,
        _kind: ObjectKind,
    ) -> Result<Vec<ObjectSummary>> {
        Ok(Vec::new())
    }

    async fn describe_table(
        &self,
        _database: Option<&str>,
        _schema: Option<&str>,
        _table: &str,
    ) -> Result<TableMetadata> {
        bail!("Redis is a key-value store and does not support relational table metadata.")
    }

    async fn object_ddl(
        &self,
        _database: Option<&str>,
        _schema: Option<&str>,
        _kind: ObjectKind,
        _name: &str,
    ) -> Result<String> {
        bail!("Redis does not support SQL DDL.")
    }

    async fn read_page(&self, _req: &TableReadRequest) -> Result<PageResult> {
        bail!("Use Redis key browser commands instead of SQL table pagination.")
    }

    async fn apply_changes(
        &self,
        _database: Option<&str>,
        _schema: Option<&str>,
        _table: &str,
        _changes: &[RowChange],
    ) -> Result<Vec<String>> {
        bail!("Relational row change batches are not supported on Redis.")
    }

    /// Executes Redis CLI commands (one per line) and renders results as `QueryResultSet`
    /// so CLI, MCP, and AI tools work seamlessly on Redis connections.
    async fn execute_sql(
        &self,
        database: Option<&str>,
        sql: &str,
    ) -> Result<QueryExecution> {
        let db = parse_db_name(database, self.default_db());
        let parsed = parse_redis_commands(sql)?;
        // Validate every command in the script before executing the first command.
        for (_, argv) in &parsed {
            validate_multiplexed_command(argv)?;
            let risk = classify_redis_command(argv);
            if self.read_only && risk != RedisCommandRisk::ReadOnly {
                bail!(
                    "Command `{}` is blocked because this Redis connection is read-only.",
                    argv.first().map(String::as_str).unwrap_or("")
                );
            }
        }

        let total_started = Instant::now();
        let mut results = Vec::with_capacity(parsed.len());

        for (line, argv) in parsed {
            let started = Instant::now();
            let mut cmd = redis::cmd(&argv[0]);
            for arg in &argv[1..] {
                cmd.arg(arg);
            }
            let val = self.transport.query_cmd(db, &cmd).await?;
            let elapsed_ms = started.elapsed().as_millis() as u64;
            results.push(redis_value_to_result_set(line, &val, elapsed_ms));
        }

        Ok(QueryExecution {
            results,
            total_elapsed_ms: total_started.elapsed().as_millis() as u64,
        })
    }

    async fn explain_sql(
        &self,
        _database: Option<&str>,
        _sql: &str,
    ) -> Result<QueryResultSet> {
        bail!("EXPLAIN is only supported on relational SQL databases.")
    }

    async fn begin_tx(&self) -> Result<()> {
        bail!("Explicit SQL transactions are not supported on Redis sessions.")
    }

    async fn commit_tx(&self) -> Result<()> {
        bail!("Explicit SQL transactions are not supported on Redis sessions.")
    }

    async fn rollback_tx(&self) -> Result<()> {
        bail!("Explicit SQL transactions are not supported on Redis sessions.")
    }

    async fn maintain_table(
        &self,
        _database: Option<&str>,
        _schema: Option<&str>,
        _table: &str,
        _action: MaintenanceAction,
    ) -> Result<MaintenanceOutput> {
        bail!("Table maintenance is only supported on relational SQL databases.")
    }

    async fn create_database(
        &self,
        _name: &str,
        _charset: Option<&str>,
        _collation: Option<&str>,
    ) -> Result<()> {
        bail!("Redis logical databases are fixed by the server `databases` configuration.")
    }

    async fn create_schema(
        &self,
        _database: Option<&str>,
        _name: &str,
        _owner: Option<&str>,
    ) -> Result<()> {
        bail!("Redis does not support SQL schemas.")
    }

    async fn drop_object(
        &self,
        _database: Option<&str>,
        _schema: Option<&str>,
        _kind: ObjectKind,
        _name: &str,
    ) -> Result<()> {
        bail!("Use Redis key deletion instead of SQL DROP.")
    }

    async fn rename_object(
        &self,
        _database: Option<&str>,
        _schema: Option<&str>,
        _kind: ObjectKind,
        _old_name: &str,
        _new_name: &str,
    ) -> Result<()> {
        bail!("Use Redis RENAME instead of SQL ALTER.")
    }

    async fn duplicate_table(
        &self,
        _database: Option<&str>,
        _schema: Option<&str>,
        _source: &str,
        _target: &str,
        _with_data: bool,
    ) -> Result<()> {
        bail!("Table duplication is only supported on relational SQL databases.")
    }

    async fn truncate_table(
        &self,
        _database: Option<&str>,
        _schema: Option<&str>,
        _table: &str,
    ) -> Result<()> {
        bail!("TRUNCATE TABLE is only supported on relational SQL databases.")
    }

    async fn empty_table(
        &self,
        _database: Option<&str>,
        _schema: Option<&str>,
        _table: &str,
    ) -> Result<()> {
        bail!("DELETE FROM TABLE is only supported on relational SQL databases.")
    }
}

/// `navidog_db::Driver` factory for Redis connections.
pub struct RedisDriver;

#[async_trait]
impl Driver for RedisDriver {
    async fn connect(
        &self,
        config: &ConnectionConfig,
        secrets: &ConnectSecrets,
    ) -> Result<Box<dyn Session>> {
        let session = RedisSession::connect(config, secrets).await?;
        Ok(Box::new(session))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use navidog_core::Dialect;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpListener;

    async fn read_resp_command<R: tokio::io::AsyncRead + Unpin>(
        reader: &mut BufReader<R>,
    ) -> Option<Vec<String>> {
        let mut header = String::new();
        if reader.read_line(&mut header).await.ok()? == 0 {
            return None;
        }
        let count: usize = header.trim().strip_prefix('*')?.parse().ok()?;
        let mut args = Vec::with_capacity(count);
        for _ in 0..count {
            let mut len_line = String::new();
            if reader.read_line(&mut len_line).await.ok()? == 0 {
                return None;
            }
            let len: usize = len_line.trim().strip_prefix('$')?.parse().ok()?;
            let mut buf = vec![0u8; len + 2];
            reader.read_exact(&mut buf).await.ok()?;
            buf.truncate(len);
            args.push(String::from_utf8_lossy(&buf).into_owned());
        }
        Some(args)
    }

    async fn spawn_auth_mock_redis(required_password: &'static str) -> (u16, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind mock redis");
        let port = listener.local_addr().expect("local addr").port();
        let handle = tokio::spawn(async move {
            loop {
                let Ok((socket, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let (read_half, mut write_half) = socket.into_split();
                    let mut reader = BufReader::new(read_half);
                    let mut authed = false;
                    while let Some(args) = read_resp_command(&mut reader).await {
                        let cmd = args.first().map(|s| s.to_ascii_uppercase()).unwrap_or_default();
                        let reply: &[u8] = if cmd == "AUTH" {
                            let provided = args.last().map(String::as_str).unwrap_or("");
                            if provided == required_password {
                                authed = true;
                                b"+OK\r\n"
                            } else {
                                b"-WRONGPASS invalid username-password pair or user is disabled.\r\n"
                            }
                        } else if !authed {
                            b"-NOAUTH Authentication required.\r\n"
                        } else {
                            match cmd.as_str() {
                                "PING" => b"+PONG\r\n",
                                "CLIENT" => b"+OK\r\n",
                                "GET" if args.get(1).map(String::as_str) == Some("wrongtype") => {
                                    b"-WRONGTYPE Operation against a key holding the wrong kind of value\r\n"
                                }
                                _ => b"+OK\r\n",
                            }
                        };
                        if write_half.write_all(reply).await.is_err() {
                            break;
                        }
                    }
                });
            }
        });
        (port, handle)
    }

    #[tokio::test]
    async fn connect_rejects_missing_and_wrong_password_and_surfaces_server_errors() {
        let (port, server) = spawn_auth_mock_redis("top-secret").await;
        let mut cfg = ConnectionConfig::new("Mock Redis", Dialect::Redis);
        cfg.host = "127.0.0.1".to_owned();
        cfg.port = port;
        cfg.redis.db = 0;

        // 1. Missing password on db0 must fail instead of silently succeeding.
        let missing_err = RedisSession::connect(&cfg, &ConnectSecrets::default())
            .await
            .err()
            .expect("missing password must fail");
        let missing_msg = format!("{missing_err:#}");
        assert!(
            missing_msg.contains("Authentication") || missing_msg.contains("NOAUTH"),
            "unexpected error for missing password: {missing_msg}"
        );

        // 2. Wrong password must fail.
        let wrong_err = RedisSession::connect(
            &cfg,
            &ConnectSecrets {
                db_password: Some("wrong-pw".to_owned()),
                ssh_secret: None,
            },
        )
        .await
        .err()
        .expect("wrong password must fail");
        let wrong_msg = format!("{wrong_err:#}");
        assert!(
            wrong_msg.contains("WRONGPASS") || wrong_msg.contains("invalid"),
            "unexpected error for wrong password: {wrong_msg}"
        );

        // 3. Valid password succeeds, ping succeeds, and subsequent RESP server errors are surfaced.
        let session = RedisSession::connect(
            &cfg,
            &ConnectSecrets {
                db_password: Some("top-secret".to_owned()),
                ssh_secret: None,
            },
        )
        .await
        .expect("valid password should connect");
        session.ping().await.expect("authenticated ping should succeed");

        let console_res = session
            .execute_commands(0, "GET wrongtype")
            .await
            .expect("console returns structured results");
        assert_eq!(console_res.len(), 1);
        assert!(console_res[0].is_error, "RESP ServerError must set is_error=true");
        assert!(
            console_res[0].output.contains("WRONGTYPE") || console_res[0].output.contains("wrong kind"),
            "unexpected console error output: {}",
            console_res[0].output
        );

        let sql_err = session
            .execute_sql(None, "GET wrongtype")
            .await
            .expect_err("Session::execute_sql must fail on RESP ServerError");
        assert!(
            sql_err.to_string().contains("WRONGTYPE") || sql_err.to_string().contains("wrong kind"),
            "unexpected execute_sql error: {sql_err}"
        );

        server.abort();
    }
}
