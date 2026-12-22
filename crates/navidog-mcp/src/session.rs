use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, Instant};

use navidog_core::{
    ConnectionConfig, CredentialKind, CredentialStore, CryptoError, Dialect, SecretVault,
};
use navidog_db::{ConnectSecrets, Driver, Session};
use navidog_mysql::MySqlDriver;
use navidog_postgres::PostgresDriver;
use navidog_redis::{RedisDriver, RedisSession};
use navidog_sqlite::SqliteDriver;
use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex, RwLock};
use uuid::Uuid;

use crate::error::{AppResult, McpAppError};

/// Maximum concurrent stateful MCP sessions allowed per host process.
pub const MAX_STATEFUL_SESSIONS: usize = 32;
const CLEANUP_ROLLBACK_TIMEOUT: Duration = Duration::from_secs(10);

/// Tracked explicit transaction lifecycle state for a stateful session.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TransactionState {
    Idle,
    Active,
    Unknown,
}

/// Attempts to unlock the vault using `NAVIDOG_MASTER_PASSWORD` if currently locked.
pub fn try_unlock_vault_from_env(vault: &SecretVault) -> AppResult<()> {
    let status = vault
        .status()
        .map_err(|e| McpAppError::connection_store(format!("failed to read secret vault: {e}")))?;
    if !status.locked {
        return Ok(());
    }
    if let Ok(pw) = std::env::var("NAVIDOG_MASTER_PASSWORD") {
        if !pw.is_empty() {
            vault.unlock_master(&pw).map_err(|e| {
                McpAppError::new(
                    "VAULT_LOCKED",
                    format!("failed to unlock vault with NAVIDOG_MASTER_PASSWORD: {e}"),
                )
            })?;
            return Ok(());
        }
    }
    Err(McpAppError::vault_locked())
}

fn map_vault_err(err: anyhow::Error) -> McpAppError {
    if matches!(err.downcast_ref::<CryptoError>(), Some(CryptoError::Locked))
        || err.to_string().contains("locked")
    {
        McpAppError::vault_locked()
    } else {
        McpAppError::connection_store(format!("failed to read credentials: {err}"))
    }
}

/// Opens a fresh database driver `Session` for a saved `ConnectionConfig`.
pub async fn open_driver_session(
    config: &ConnectionConfig,
    vault: &SecretVault,
) -> AppResult<Arc<dyn Session>> {
    let mut db_password = None;
    let mut ssh_secret = None;

    let needs_db_secret = !config.dialect.is_file_based()
        && config.save_password
        && vault
            .has_secret(&config.id, CredentialKind::DbPassword)
            .map_err(map_vault_err)?;
    let needs_ssh_secret = config.ssh.enabled
        && config.ssh.save_secret
        && vault
            .has_secret(&config.id, CredentialKind::SshPassword)
            .map_err(map_vault_err)?;

    if needs_db_secret || needs_ssh_secret {
        try_unlock_vault_from_env(vault)?;
    }

    if needs_db_secret {
        db_password = vault
            .get_secret(&config.id, CredentialKind::DbPassword)
            .map_err(map_vault_err)?;
    }
    if needs_ssh_secret {
        ssh_secret = vault
            .get_secret(&config.id, CredentialKind::SshPassword)
            .map_err(map_vault_err)?;
    }

    let secrets = ConnectSecrets {
        db_password,
        ssh_secret,
    };

    let boxed = match config.dialect {
        Dialect::Sqlite => SqliteDriver.connect(config, &secrets).await,
        Dialect::MySql | Dialect::MariaDb => MySqlDriver.connect(config, &secrets).await,
        Dialect::Postgres => PostgresDriver.connect(config, &secrets).await,
        Dialect::Redis => RedisDriver.connect(config, &secrets).await,
    }
    .map_err(|e| McpAppError::runtime(format!("failed to connect to '{}': {e}", config.name)))?;

    Ok(Arc::from(boxed))
}

/// Opens a typed `RedisSession` for Redis-specific MCP tools.
pub async fn open_redis_session(
    config: &ConnectionConfig,
    vault: &SecretVault,
) -> AppResult<Arc<RedisSession>> {
    if config.dialect != Dialect::Redis {
        return Err(McpAppError::invalid_argument(format!(
            "connection '{}' is {}, not Redis",
            config.name,
            config.dialect.display_name()
        )));
    }
    let mut db_password = None;
    let mut ssh_secret = None;
    let needs_db_secret = config.save_password
        && vault
            .has_secret(&config.id, CredentialKind::DbPassword)
            .map_err(map_vault_err)?;
    let needs_ssh_secret = config.ssh.enabled
        && config.ssh.save_secret
        && vault
            .has_secret(&config.id, CredentialKind::SshPassword)
            .map_err(map_vault_err)?;
    if needs_db_secret || needs_ssh_secret {
        try_unlock_vault_from_env(vault)?;
    }
    if needs_db_secret {
        db_password = vault
            .get_secret(&config.id, CredentialKind::DbPassword)
            .map_err(map_vault_err)?;
    }
    if needs_ssh_secret {
        ssh_secret = vault
            .get_secret(&config.id, CredentialKind::SshPassword)
            .map_err(map_vault_err)?;
    }
    let secrets = ConnectSecrets {
        db_password,
        ssh_secret,
    };
    let session = RedisSession::connect(config, &secrets)
        .await
        .map_err(|e| McpAppError::runtime(format!("failed to connect to '{}': {e}", config.name)))?;
    Ok(Arc::new(session))
}

/// Pinned stateful database session managed by `SessionManager`.
pub struct StatefulSession {
    pub session_id: String,
    pub connection_id: String,
    pub connection_name: String,
    pub dialect: Dialect,
    pub database: Option<String>,
    pub enable_transactions: bool,
    pub session: Arc<dyn Session>,
    inner: Mutex<StatefulSessionState>,
}

struct StatefulSessionState {
    tx_state: TransactionState,
    last_used: Instant,
    closed: bool,
}

impl StatefulSession {
    pub async fn tx_state(&self) -> TransactionState {
        self.inner.lock().await.tx_state
    }

    pub async fn set_tx_state(&self, state: TransactionState) {
        let mut guard = self.inner.lock().await;
        guard.tx_state = state;
        guard.last_used = Instant::now();
    }

    /// Non-blocking check used by the idle reaper so long-running queries on one session
    /// never stall requests for unrelated sessions.
    fn try_is_idle_expired(&self, now: Instant, idle_ttl: Duration) -> bool {
        match self.inner.try_lock() {
            Ok(guard) => !guard.closed && now.duration_since(guard.last_used) >= idle_ttl,
            Err(_) => false,
        }
    }

    pub async fn touch(&self) -> AppResult<()> {
        let mut guard = self.inner.lock().await;
        if guard.closed {
            return Err(McpAppError::session_not_found(&self.session_id));
        }
        guard.last_used = Instant::now();
        Ok(())
    }

    /// Executes an operation while holding the per-session serialization lock.
    pub async fn run_serialized<F, Fut, T>(&self, op: F) -> AppResult<T>
    where
        F: FnOnce(Arc<dyn Session>, TransactionState) -> Fut,
        Fut: std::future::Future<Output = (AppResult<T>, Option<TransactionState>)>,
    {
        let mut guard = self.inner.lock().await;
        if guard.closed {
            return Err(McpAppError::session_not_found(&self.session_id));
        }
        if guard.tx_state == TransactionState::Unknown {
            return Err(McpAppError::transaction_state_unknown(
                "session transaction state is unknown after a prior timeout or failure; close this session and open a new one",
            ));
        }
        guard.last_used = Instant::now();
        let (res, next_state) = op(Arc::clone(&self.session), guard.tx_state).await;
        if let Some(st) = next_state {
            guard.tx_state = st;
        }
        guard.last_used = Instant::now();
        res
    }

    /// Marks the session closed under the operation lock and rolls back any active transaction.
    async fn cleanup_and_close(&self) -> bool {
        let mut guard = self.inner.lock().await;
        if guard.closed {
            return false;
        }
        guard.closed = true;
        if guard.tx_state != TransactionState::Active {
            return false;
        }
        let rolled_back =
            tokio::time::timeout(CLEANUP_ROLLBACK_TIMEOUT, self.session.rollback_tx())
                .await
                .is_ok_and(|r| r.is_ok());
        guard.tx_state = if rolled_back {
            TransactionState::Idle
        } else {
            TransactionState::Unknown
        };
        rolled_back
    }
}

/// Manages pinned stateful MCP sessions with idle TTL and bounded concurrency.
pub struct SessionManager {
    idle_ttl: Duration,
    sessions: RwLock<HashMap<String, Arc<StatefulSession>>>,
}

impl SessionManager {
    pub fn new(idle_ttl_secs: u64) -> Self {
        Self {
            idle_ttl: Duration::from_secs(idle_ttl_secs.max(1)),
            sessions: RwLock::new(HashMap::new()),
        }
    }

    pub fn idle_ttl_secs(&self) -> u64 {
        self.idle_ttl.as_secs()
    }

    /// Reaps idle sessions without waiting for sessions currently executing queries.
    pub async fn reap_expired(&self) {
        let candidates: Vec<(String, Arc<StatefulSession>)> = {
            let map = self.sessions.read().await;
            map.iter().map(|(k, v)| (k.clone(), Arc::clone(v))).collect()
        };
        let now = Instant::now();
        let mut expired = Vec::new();
        for (id, sess) in candidates {
            if sess.try_is_idle_expired(now, self.idle_ttl) {
                expired.push(id);
            }
        }
        if expired.is_empty() {
            return;
        }
        let mut removed = Vec::new();
        {
            let mut map = self.sessions.write().await;
            let recheck_now = Instant::now();
            for id in expired {
                let still_expired = map
                    .get(&id)
                    .is_some_and(|sess| sess.try_is_idle_expired(recheck_now, self.idle_ttl));
                if still_expired {
                    if let Some(sess) = map.remove(&id) {
                        removed.push(sess);
                    }
                }
            }
        }
        for sess in removed {
            let _ = sess.cleanup_and_close().await;
        }
    }

    pub async fn open(
        &self,
        config: &ConnectionConfig,
        database: Option<String>,
        enable_transactions: bool,
        vault: &SecretVault,
    ) -> AppResult<Arc<StatefulSession>> {
        self.reap_expired().await;
        {
            let map = self.sessions.read().await;
            if map.len() >= MAX_STATEFUL_SESSIONS {
                return Err(McpAppError::session_limit_reached(MAX_STATEFUL_SESSIONS));
            }
        }

        let db_effective = database.or_else(|| config.database.clone());
        let mut effective_cfg = config.clone();
        if db_effective.is_some() {
            effective_cfg.database = db_effective.clone();
        }
        let driver_session = open_driver_session(&effective_cfg, vault).await?;

        let session_id = Uuid::new_v4().to_string();
        let handle = Arc::new(StatefulSession {
            session_id: session_id.clone(),
            connection_id: config.id.clone(),
            connection_name: config.name.clone(),
            dialect: config.dialect,
            database: db_effective,
            enable_transactions,
            session: driver_session,
            inner: Mutex::new(StatefulSessionState {
                tx_state: TransactionState::Idle,
                last_used: Instant::now(),
                closed: false,
            }),
        });

        let mut map = self.sessions.write().await;
        if map.len() >= MAX_STATEFUL_SESSIONS {
            return Err(McpAppError::session_limit_reached(MAX_STATEFUL_SESSIONS));
        }
        map.insert(session_id, Arc::clone(&handle));
        Ok(handle)
    }

    pub async fn get(&self, session_id: &str) -> AppResult<Arc<StatefulSession>> {
        self.reap_expired().await;
        let map = self.sessions.read().await;
        let sess = map
            .get(session_id)
            .cloned()
            .ok_or_else(|| McpAppError::session_not_found(session_id))?;
        drop(map);
        sess.touch().await?;
        Ok(sess)
    }

    pub async fn close(&self, session_id: &str) -> AppResult<bool> {
        let removed = self.sessions.write().await.remove(session_id);
        let Some(sess) = removed else {
            return Err(McpAppError::session_not_found(session_id));
        };
        let rolled_back = sess.cleanup_and_close().await;
        Ok(rolled_back)
    }

    pub async fn close_all(&self) {
        let all: Vec<Arc<StatefulSession>> = {
            let mut map = self.sessions.write().await;
            map.drain().map(|(_, v)| v).collect()
        };
        for sess in all {
            let _ = sess.cleanup_and_close().await;
        }
    }
}
