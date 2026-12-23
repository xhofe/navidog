//! Redis connection management for Standalone, Sentinel, and Cluster topologies
//! with `rustls` TLS and `navidog-db` SSH bastion tunneling.

use std::collections::HashMap;
use std::fs;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, bail};
use navidog_core::{ConnectionConfig, RedisConnectionMode, SslMode};
use navidog_db::{ConnectSecrets, SshTunnel};
use redis::aio::{ConnectionLike, MultiplexedConnection};
use redis::cluster::ClusterClientBuilder;
use redis::cluster_async::ClusterConnection;
use redis::sentinel::{SentinelClient, SentinelClientBuilder, SentinelServerType};
use redis::{
    AsyncConnectionConfig, Client, ClientTlsConfig, ConnectionAddr, ConnectionInfo,
    IntoConnectionInfo, RedisConnectionInfo, TlsCertificates, TlsMode,
};
use tokio::sync::Mutex;

/// Active backend transport hidden behind [`RedisTransport`].
pub(crate) enum RedisBackend {
    Standalone {
        host: String,
        port: u16,
        conns: Mutex<HashMap<u32, MultiplexedConnection>>,
    },
    Sentinel {
        sentinel: Mutex<SentinelClient>,
        conns: Mutex<HashMap<u32, MultiplexedConnection>>,
    },
    Cluster {
        conn: ClusterConnection,
        seed_endpoints: Vec<(String, u16)>,
    },
}

/// Manages pooled/multiplexed Redis connections and an optional SSH tunnel.
pub(crate) struct RedisTransport {
    pub(crate) config: ConnectionConfig,
    pub(crate) password: Option<String>,
    pub(crate) backend: RedisBackend,
    _tunnel: Option<SshTunnel>,
}

impl RedisTransport {
    pub(crate) async fn connect(
        config: &ConnectionConfig,
        secrets: &ConnectSecrets,
    ) -> Result<Self> {
        let password = secrets
            .db_password
            .clone()
            .filter(|s| !s.is_empty());

        let (tunnel, effective_host, effective_port) = if config.ssh.enabled {
            if config.redis.mode != RedisConnectionMode::Standalone {
                bail!(
                    "SSH tunneling is only supported for Standalone Redis connections; Sentinel and Cluster discover private node endpoints that cannot be routed through a single forwarded seed port."
                );
            }
            let t = SshTunnel::start(
                &config.ssh,
                secrets.ssh_secret.as_deref(),
                config.host.clone(),
                config.port,
            )
            .await
            .context("failed to establish SSH tunnel for Redis")?;
            let local_port = t.local_port();
            (Some(t), "127.0.0.1".to_owned(), local_port)
        } else {
            (None, config.host.clone(), config.port)
        };

        let default_db = config.redis.db;
        let backend = match config.redis.mode {
            RedisConnectionMode::Standalone => {
                let conn = dial_standalone_db(
                    config,
                    &effective_host,
                    effective_port,
                    password.as_deref(),
                    default_db,
                )
                .await?;
                let mut map = HashMap::new();
                map.insert(default_db, conn);
                RedisBackend::Standalone {
                    host: effective_host,
                    port: effective_port,
                    conns: Mutex::new(map),
                }
            }
            RedisConnectionMode::Sentinel => {
                let master_name = config
                    .redis
                    .sentinel_master_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("mymaster")
                    .to_owned();
                let endpoints = collect_endpoints(config, &effective_host, effective_port)?;
                let tls_mode = redis_tls_mode(config);
                let certs = load_tls_certificates(config)?;
                let explicit_sentinel_user = config
                    .extra_params
                    .get("sentinelUsername")
                    .or_else(|| config.extra_params.get("sentinel_username"))
                    .map(String::as_str)
                    .filter(|s| !s.is_empty());

                let build_sentinel = |s_user: Option<&str>, s_pw: Option<&str>| -> Result<SentinelClient> {
                    let addrs: Vec<ConnectionAddr> = endpoints
                        .iter()
                        .map(|(h, p)| connection_addr_for_tls(h, *p, tls_mode))
                        .collect();
                    let mut b = SentinelClientBuilder::new(
                        addrs,
                        master_name.clone(),
                        SentinelServerType::Master,
                    )
                    .with_context(|| {
                        format!("failed to initialize Redis Sentinel builder for '{master_name}'")
                    })?
                    .set_client_to_redis_db(i64::from(default_db));
                    let user = config.username.trim();
                    if !user.is_empty() {
                        b = b.set_client_to_redis_username(user);
                    }
                    if let Some(pw) = password.as_deref() {
                        b = b.set_client_to_redis_password(pw);
                    }
                    if let Some(su) = s_user {
                        b = b.set_client_to_sentinel_username(su);
                    }
                    if let Some(spw) = s_pw {
                        b = b.set_client_to_sentinel_password(spw);
                    }
                    if let Some(mode) = tls_mode {
                        b = b
                            .set_client_to_redis_tls_mode(mode)
                            .set_client_to_sentinel_tls_mode(mode);
                    }
                    if let Some(ref c) = certs {
                        b = b
                            .set_client_to_redis_certificates(c.clone())
                            .set_client_to_sentinel_certificates(c.clone());
                    }
                    b.build().with_context(|| {
                        format!("failed to build Redis Sentinel client for '{master_name}'")
                    })
                };

                // Try unauthenticated Sentinel first (most common deployment), and fall back to
                // the vaulted DB password on NOAUTH while preserving any explicit Sentinel username.
                let mut sentinel = build_sentinel(explicit_sentinel_user, None)?;
                let conn_cfg = async_conn_config(config);
                let conn = match sentinel.get_async_connection_with_config(&conn_cfg).await {
                    Ok(c) => c,
                    Err(first_err)
                        if password.is_some()
                            && first_err.to_string().to_ascii_uppercase().contains("NOAUTH") =>
                    {
                        let fallback_user = explicit_sentinel_user.or_else(|| {
                            (!config.username.trim().is_empty()).then_some(config.username.trim())
                        });
                        sentinel = build_sentinel(fallback_user, password.as_deref())?;
                        sentinel
                            .get_async_connection_with_config(&conn_cfg)
                            .await
                            .with_context(|| {
                                format!("failed to connect to Redis Sentinel master '{master_name}'")
                            })?
                    }
                    Err(err) => {
                        return Err(err).with_context(|| {
                            format!("failed to connect to Redis Sentinel master '{master_name}'")
                        });
                    }
                };
                let mut map = HashMap::new();
                map.insert(default_db, conn);
                RedisBackend::Sentinel {
                    sentinel: Mutex::new(sentinel),
                    conns: Mutex::new(map),
                }
            }
            RedisConnectionMode::Cluster => {
                let seed_endpoints = collect_endpoints(config, &effective_host, effective_port)?;
                let nodes: Vec<ConnectionInfo> = seed_endpoints
                    .iter()
                    .map(|(h, p)| build_connection_info(config, h, *p, password.as_deref(), 0))
                    .collect();
                let mut builder = ClusterClientBuilder::new(nodes)
                    .connection_timeout(Duration::from_secs(config.connect_timeout_secs.max(1) as u64))
                    .response_timeout(Duration::from_secs(config.read_timeout_secs.max(1) as u64));
                if !config.username.trim().is_empty() {
                    builder = builder.username(config.username.trim().to_owned());
                }
                if let Some(pw) = password.as_deref() {
                    builder = builder.password(pw.to_owned());
                }
                if let Some(tls_mode) = redis_tls_mode(config) {
                    builder = builder.tls(tls_mode);
                }
                if let Some(certs) = load_tls_certificates(config)? {
                    builder = builder.certs(certs);
                }
                let client = builder
                    .build()
                    .context("failed to build Redis Cluster client")?;
                let conn = client
                    .get_async_connection()
                    .await
                    .context("failed to connect to Redis Cluster")?;
                RedisBackend::Cluster {
                    conn,
                    seed_endpoints,
                }
            }
        };

        Ok(Self {
            config: config.clone(),
            password,
            backend,
            _tunnel: tunnel,
        })
    }

    pub(crate) fn is_cluster(&self) -> bool {
        matches!(self.backend, RedisBackend::Cluster { .. })
    }

    /// Executes a `redis::Cmd` against logical database `db` (Cluster only supports db0).
    ///
    /// Server error replies (for example `NOAUTH` when a password is required but none
    /// was provided) are returned as errors rather than successful values, so callers
    /// such as connection testing do not mistake them for a working connection.
    pub(crate) async fn query_cmd(&self, db: u32, cmd: &redis::Cmd) -> Result<redis::Value> {
        match &self.backend {
            RedisBackend::Standalone { host, port, conns } => {
                let mut conn = {
                    let guard = conns.lock().await;
                    guard.get(&db).cloned()
                };
                if conn.is_none() {
                    let fresh = dial_standalone_db(
                        &self.config,
                        host,
                        *port,
                        self.password.as_deref(),
                        db,
                    )
                    .await?;
                    conns.lock().await.insert(db, fresh.clone());
                    conn = Some(fresh);
                }
                let mut c = conn.expect("connection inserted");
                match c.req_packed_command(cmd).await {
                    Ok(v) => ensure_no_server_error(v),
                    Err(e) => {
                        if should_invalidate_connection(&e) {
                            conns.lock().await.remove(&db);
                        }
                        Err(anyhow::anyhow!("{e}"))
                    }
                }
            }
            RedisBackend::Sentinel { sentinel, conns } => {
                let mut conn = {
                    let guard = conns.lock().await;
                    guard.get(&db).cloned()
                };
                if conn.is_none() {
                    let mut guard = sentinel.lock().await;
                    let mut fresh = guard
                        .get_async_connection_with_config(&async_conn_config(&self.config))
                        .await
                        .context("failed to connect to Sentinel master")?;
                    if db != self.config.redis.db {
                        let _: () = redis::cmd("SELECT")
                            .arg(db)
                            .query_async(&mut fresh)
                            .await
                            .with_context(|| format!("failed to SELECT db {db}"))?;
                    }
                    conns.lock().await.insert(db, fresh.clone());
                    conn = Some(fresh);
                }
                let mut c = conn.expect("connection inserted");
                match c.req_packed_command(cmd).await {
                    Ok(v) => ensure_no_server_error(v),
                    Err(e) => {
                        if should_invalidate_connection(&e) {
                            conns.lock().await.remove(&db);
                        }
                        Err(anyhow::anyhow!("{e}"))
                    }
                }
            }
            RedisBackend::Cluster { conn, .. } => {
                if db != 0 {
                    bail!("Redis Cluster only supports logical database db0 (requested db{db}).");
                }
                let mut c = conn.clone();
                let value = c
                    .req_packed_command(cmd)
                    .await
                    .map_err(|e| anyhow::anyhow!("{e}"))?;
                ensure_no_server_error(value)
            }
        }
    }

    /// Executes a `redis::Pipeline` against logical database `db`.
    pub(crate) async fn query_pipeline(
        &self,
        db: u32,
        pipe: &redis::Pipeline,
    ) -> Result<Vec<redis::Value>> {
        match &self.backend {
            RedisBackend::Standalone { host, port, conns } => {
                let mut conn = {
                    let guard = conns.lock().await;
                    guard.get(&db).cloned()
                };
                if conn.is_none() {
                    let fresh = dial_standalone_db(
                        &self.config,
                        host,
                        *port,
                        self.password.as_deref(),
                        db,
                    )
                    .await?;
                    conns.lock().await.insert(db, fresh.clone());
                    conn = Some(fresh);
                }
                let mut c = conn.expect("connection inserted");
                match pipe.query_async(&mut c).await {
                    Ok(v) => Ok(v),
                    Err(e) => {
                        if should_invalidate_connection(&e) {
                            conns.lock().await.remove(&db);
                        }
                        Err(anyhow::anyhow!("{e}"))
                    }
                }
            }
            RedisBackend::Sentinel { sentinel, conns } => {
                let mut conn = {
                    let guard = conns.lock().await;
                    guard.get(&db).cloned()
                };
                if conn.is_none() {
                    let mut guard = sentinel.lock().await;
                    let mut fresh = guard
                        .get_async_connection_with_config(&async_conn_config(&self.config))
                        .await
                        .context("failed to connect to Sentinel master")?;
                    if db != self.config.redis.db {
                        let _: () = redis::cmd("SELECT")
                            .arg(db)
                            .query_async(&mut fresh)
                            .await?;
                    }
                    conns.lock().await.insert(db, fresh.clone());
                    conn = Some(fresh);
                }
                let mut c = conn.expect("connection inserted");
                match pipe.query_async(&mut c).await {
                    Ok(v) => Ok(v),
                    Err(e) => {
                        if should_invalidate_connection(&e) {
                            conns.lock().await.remove(&db);
                        }
                        Err(anyhow::anyhow!("{e}"))
                    }
                }
            }
            RedisBackend::Cluster { conn, .. } => {
                if db != 0 {
                    bail!("Redis Cluster only supports logical database db0 (requested db{db}).");
                }
                // Cluster pipeline works when keys live in the same slot; for heterogeneous keys
                // callers fall back to per-key execution or direct master node connections.
                let mut c = conn.clone();
                pipe.query_async(&mut c)
                    .await
                    .map_err(|e| anyhow::anyhow!("{e}"))
            }
        }
    }

    /// Discovers primary/master node endpoints for cluster-wide `SCAN` / `INFO` / `SLOWLOG`.
    pub(crate) async fn cluster_master_endpoints(&self) -> Result<Vec<(String, u16)>> {
        let RedisBackend::Cluster {
            conn,
            seed_endpoints,
        } = &self.backend
        else {
            return Ok(Vec::new());
        };
        let mut c = conn.clone();
        let raw: redis::Value = redis::cmd("CLUSTER")
            .arg("SLOTS")
            .query_async(&mut c)
            .await
            .unwrap_or(redis::Value::Nil);
        let fallback_host = seed_endpoints
            .first()
            .map(|(h, _)| h.as_str())
            .unwrap_or("127.0.0.1");
        let mut masters = parse_cluster_slot_masters(&raw, fallback_host);
        if masters.is_empty() {
            masters = seed_endpoints.clone();
        }
        masters.sort();
        masters.dedup();
        Ok(masters)
    }

    /// Opens a direct multiplexed connection to a specific cluster master node.
    pub(crate) async fn dial_node(&self, host: &str, port: u16, db: u32) -> Result<MultiplexedConnection> {
        dial_standalone_db(&self.config, host, port, self.password.as_deref(), db).await
    }

    /// Builds a dedicated `redis::Client` for streaming features (Pub/Sub or `MONITOR`).
    pub(crate) async fn dedicated_client(&self, db: u32) -> Result<Client> {
        let timeout_dur = Duration::from_secs(self.config.connect_timeout_secs.max(1) as u64);
        match &self.backend {
            RedisBackend::Standalone { host, port, .. } => {
                build_client(&self.config, host, *port, self.password.as_deref(), db)
            }
            RedisBackend::Sentinel { sentinel, .. } => {
                let mut guard = sentinel.lock().await;
                let client = tokio::time::timeout(timeout_dur, guard.async_get_client())
                    .await
                    .context("timed out resolving Redis Sentinel master")?
                    .context("failed to resolve Sentinel master client")?;
                Ok(client)
            }
            RedisBackend::Cluster { seed_endpoints, .. } => {
                if db != 0 {
                    bail!("Redis Cluster only supports logical database db0 (requested db{db}).");
                }
                let masters = self.cluster_master_endpoints().await?;
                let (host, port) = masters
                    .first()
                    .or_else(|| seed_endpoints.first())
                    .cloned()
                    .ok_or_else(|| anyhow::anyhow!("no Redis cluster nodes available"))?;
                build_client(&self.config, &host, port, self.password.as_deref(), 0)
            }
        }
    }

    pub(crate) fn connect_timeout(&self) -> Duration {
        Duration::from_secs(self.config.connect_timeout_secs.max(1) as u64)
    }
}

/// Converts a Redis server error reply into an `Err`.
///
/// `req_packed_command` returns error replies such as `NOAUTH` as
/// `Value::ServerError` instead of failing, unlike typed `query_async` calls.
fn ensure_no_server_error(value: redis::Value) -> Result<redis::Value> {
    match value {
        redis::Value::ServerError(err) => match err.details() {
            Some(detail) if !detail.is_empty() => {
                Err(anyhow::anyhow!("{} {}", err.code(), detail))
            }
            _ => Err(anyhow::anyhow!("{}", err.code())),
        },
        other => Ok(other),
    }
}

fn should_invalidate_connection(err: &redis::RedisError) -> bool {
    err.is_io_error()
        || err.is_connection_dropped()
        || err.is_connection_refusal()
        || err.is_unrecoverable_error()
        || err.is_timeout()
}

fn connection_addr_for_tls(host: &str, port: u16, tls_mode: Option<TlsMode>) -> ConnectionAddr {
    if let Some(mode) = tls_mode {
        ConnectionAddr::TcpTls {
            host: host.to_owned(),
            port,
            insecure: matches!(mode, TlsMode::Insecure),
            tls_params: None,
        }
    } else {
        ConnectionAddr::Tcp(host.to_owned(), port)
    }
}

pub(crate) type SharedTransport = Arc<RedisTransport>;

fn async_conn_config(config: &ConnectionConfig) -> AsyncConnectionConfig {
    AsyncConnectionConfig::new()
        .set_connection_timeout(Some(Duration::from_secs(
            config.connect_timeout_secs.max(1) as u64,
        )))
        .set_response_timeout(Some(Duration::from_secs(
            config.read_timeout_secs.max(1) as u64,
        )))
}

fn redis_tls_mode(config: &ConnectionConfig) -> Option<TlsMode> {
    if !config.ssl.enabled || config.ssl.mode == SslMode::Disable {
        return None;
    }
    match config.ssl.mode {
        SslMode::Disable => None,
        SslMode::Prefer | SslMode::Require => Some(TlsMode::Insecure),
        SslMode::VerifyCa | SslMode::VerifyFull => Some(TlsMode::Secure),
    }
}

fn build_redis_conn_info(
    config: &ConnectionConfig,
    password: Option<&str>,
    db: u32,
) -> RedisConnectionInfo {
    let mut info = RedisConnectionInfo::default().set_db(i64::from(db));
    let user = config.username.trim();
    if !user.is_empty() {
        info = info.set_username(user.to_owned());
    }
    if let Some(pw) = password
        && !pw.is_empty()
    {
        info = info.set_password(pw.to_owned());
    }
    info
}

fn build_connection_info(
    config: &ConnectionConfig,
    host: &str,
    port: u16,
    password: Option<&str>,
    db: u32,
) -> ConnectionInfo {
    let addr = if let Some(tls_mode) = redis_tls_mode(config) {
        ConnectionAddr::TcpTls {
            host: host.to_owned(),
            port,
            insecure: matches!(tls_mode, TlsMode::Insecure),
            tls_params: None,
        }
    } else {
        ConnectionAddr::Tcp(host.to_owned(), port)
    };
    addr.into_connection_info()
        .expect("TCP ConnectionAddr always produces valid ConnectionInfo")
        .set_redis_settings(build_redis_conn_info(config, password, db))
}

fn load_tls_certificates(config: &ConnectionConfig) -> Result<Option<TlsCertificates>> {
    if !config.ssl.enabled || config.ssl.mode == SslMode::Disable {
        return Ok(None);
    }
    let root_cert = match config
        .ssl
        .ca_cert_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(path) => Some(
            fs::read(path)
                .with_context(|| format!("failed to read Redis CA certificate at {path}"))?,
        ),
        None => None,
    };

    let cert_path = config
        .ssl
        .client_cert_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let key_path = config
        .ssl
        .client_key_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let client_tls = match (cert_path, key_path) {
        (Some(cp), Some(kp)) => Some(ClientTlsConfig {
            client_cert: fs::read(cp)
                .with_context(|| format!("failed to read Redis client certificate at {cp}"))?,
            client_key: fs::read(kp)
                .with_context(|| format!("failed to read Redis client key at {kp}"))?,
        }),
        (Some(_), None) | (None, Some(_)) => {
            bail!("both client certificate and client key paths are required for mTLS");
        }
        (None, None) => None,
    };

    if root_cert.is_none() && client_tls.is_none() {
        Ok(None)
    } else {
        Ok(Some(TlsCertificates {
            client_tls,
            root_cert,
        }))
    }
}

fn build_client(
    config: &ConnectionConfig,
    host: &str,
    port: u16,
    password: Option<&str>,
    db: u32,
) -> Result<Client> {
    let info = build_connection_info(config, host, port, password, db);
    if let Some(certs) = load_tls_certificates(config)? {
        Client::build_with_tls(info, certs).context("failed to build TLS Redis client")
    } else {
        Client::open(info).context("failed to build Redis client")
    }
}

async fn dial_standalone_db(
    config: &ConnectionConfig,
    host: &str,
    port: u16,
    password: Option<&str>,
    db: u32,
) -> Result<MultiplexedConnection> {
    let client = build_client(config, host, port, password, db)?;
    let conn = client
        .get_multiplexed_async_connection_with_config(&async_conn_config(config))
        .await
        .with_context(|| format!("failed to connect to Redis at {host}:{port} (db {db})"))?;
    Ok(conn)
}

fn collect_endpoints(
    config: &ConnectionConfig,
    primary_host: &str,
    primary_port: u16,
) -> Result<Vec<(String, u16)>> {
    let mut out = Vec::new();
    let default_port = if config.redis.mode == RedisConnectionMode::Sentinel {
        26379
    } else {
        6379
    };
    if !primary_host.trim().is_empty() {
        out.push((
            primary_host.trim().to_owned(),
            if primary_port == 0 {
                default_port
            } else {
                primary_port
            },
        ));
    }
    for raw in &config.redis.nodes {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let ep = parse_endpoint(trimmed, default_port)?;
        if !out.contains(&ep) {
            out.push(ep);
        }
    }
    if out.is_empty() {
        bail!("at least one Redis host:port endpoint is required");
    }
    Ok(out)
}

fn parse_endpoint(raw: &str, default_port: u16) -> Result<(String, u16)> {
    // Handle IPv6 `[::1]:6379` as well as `host:port` or bare `host`.
    if let Some(rest) = raw.strip_prefix('[') {
        if let Some((host, after)) = rest.split_once(']') {
            let port = match after.strip_prefix(':') {
                Some(p) => p
                    .parse::<u16>()
                    .with_context(|| format!("invalid port in Redis endpoint '{raw}'"))?,
                None => default_port,
            };
            return Ok((host.to_owned(), port));
        }
    }
    if let Some((host, port_str)) = raw.rsplit_once(':')
        && !host.contains(':')
    {
        let port = port_str
            .parse::<u16>()
            .with_context(|| format!("invalid port in Redis endpoint '{raw}'"))?;
        return Ok((host.trim().to_owned(), port));
    }
    Ok((raw.to_owned(), default_port))
}

fn parse_cluster_slot_masters(raw: &redis::Value, fallback_host: &str) -> Vec<(String, u16)> {
    let redis::Value::Array(slots) = raw else {
        return Vec::new();
    };
    let mut masters = Vec::new();
    for slot in slots {
        let redis::Value::Array(parts) = slot else {
            continue;
        };
        // Format: [start_slot, end_slot, [master_host, master_port, ...], ...]
        let Some(redis::Value::Array(master)) = parts.get(2) else {
            continue;
        };
        let host = match master.first() {
            Some(redis::Value::BulkString(b)) => {
                let s = String::from_utf8_lossy(b);
                if s.is_empty() {
                    fallback_host.to_owned()
                } else {
                    s.into_owned()
                }
            }
            Some(redis::Value::SimpleString(s)) if !s.is_empty() => s.clone(),
            _ => fallback_host.to_owned(),
        };
        let port = match master.get(1) {
            Some(redis::Value::Int(p)) if *p > 0 && *p <= i64::from(u16::MAX) => *p as u16,
            _ => continue,
        };
        masters.push((host, port));
    }
    masters
}

#[cfg(test)]
mod tests {
    use super::ensure_no_server_error;

    #[test]
    fn noauth_reply_is_an_error() {
        // A password-protected server replies to an unauthenticated PING with
        // NOAUTH; treating that reply as success made connection tests pass
        // when no password had been provided.
        let reply = redis::parse_redis_value(b"-NOAUTH Authentication required.\r\n")
            .expect("parse NOAUTH reply");
        let err = ensure_no_server_error(reply).expect_err("NOAUTH must be an error");
        assert_eq!(err.to_string(), "NOAUTH Authentication required.");
    }

    #[test]
    fn successful_reply_passes_through() {
        let reply = redis::parse_redis_value(b"+PONG\r\n").expect("parse PONG reply");
        let value = ensure_no_server_error(reply).expect("PONG must succeed");
        assert!(matches!(
            value,
            redis::Value::SimpleString(ref s) if s == "PONG"
        ));
    }
}
