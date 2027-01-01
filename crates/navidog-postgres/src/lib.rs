use std::collections::HashSet;
use std::sync::Mutex as StdMutex;

mod helpers;
mod pool;
mod session;
mod tls;

use anyhow::Result;
use async_trait::async_trait;
use navidog_core::ConnectionConfig;
use navidog_db::{ConnectSecrets, Driver, Session, SshTunnel};
use tokio::sync::Mutex;

use crate::pool::{MAX_CACHED_PG_CLIENTS, PgClientPool, PgConnectSpec, connect_pg_client};

pub use session::PostgresSession;

/// PostgreSQL async driver with optional SSH bastion tunnel, native TLS, and per-database sessions.
pub struct PostgresDriver;

#[async_trait]
impl Driver for PostgresDriver {
    async fn connect(
        &self,
        config: &ConnectionConfig,
        secrets: &ConnectSecrets,
    ) -> Result<Box<dyn Session>> {
        let (host, port, tunnel) = if config.ssh.enabled {
            let tunnel = SshTunnel::start(
                &config.ssh,
                secrets.ssh_secret.as_deref(),
                config.host.clone(),
                config.port,
            )
            .await?;
            let local_port = tunnel.local_port();
            ("127.0.0.1".to_owned(), local_port, Some(tunnel))
        } else {
            (config.host.clone(), config.port, None)
        };

        let default_database = config
            .database
            .clone()
            .filter(|d| !d.trim().is_empty())
            .unwrap_or_else(|| "postgres".to_owned());

        let spec = PgConnectSpec {
            host,
            port,
            username: config.username.clone(),
            password: secrets.db_password.clone(),
            ssl_mode: config.ssl.mode,
            ca_cert_path: config.ssl.ca_cert_path.clone(),
        };

        let initial = connect_pg_client(&spec, &default_database).await?;
        let mut pool = PgClientPool::new(MAX_CACHED_PG_CLIENTS);
        let empty_protected = HashSet::new();
        pool.insert_or_reuse(default_database.clone(), initial, &empty_protected);

        Ok(Box::new(PostgresSession {
            spec,
            default_database: default_database.clone(),
            clients: StdMutex::new(pool),
            connect_gate: Mutex::new(()),
            last_database: Mutex::new(default_database),
            active_tx_dbs: StdMutex::new(HashSet::new()),
            tx_gate: Mutex::new(()),
            _tunnel: tunnel,
        }))
    }
}

#[cfg(test)]
mod tests;
