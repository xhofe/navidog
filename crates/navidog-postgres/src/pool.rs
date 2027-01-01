use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;

use anyhow::{Context, Result};
use navidog_core::SslMode;
use tokio::task::JoinHandle;
use tokio_postgres::{Client, NoTls};

use crate::tls;

#[derive(Clone)]
pub(crate) struct PgConnectSpec {
    pub(crate) host: String,
    pub(crate) port: u16,
    pub(crate) username: String,
    pub(crate) password: Option<String>,
    pub(crate) ssl_mode: SslMode,
    pub(crate) ca_cert_path: Option<String>,
}

pub(crate) const MAX_CACHED_PG_CLIENTS: usize = 6;

pub(crate) struct PgClientEntry {
    pub(crate) client: Arc<Client>,
    pub(crate) task: JoinHandle<()>,
}

/// Bounded LRU pool of per-database PostgreSQL clients.
/// Uses a synchronous mutex (never held across `.await`) so `Drop` always aborts all tasks reliably.
pub(crate) struct PgClientPool {
    entries: HashMap<String, PgClientEntry>,
    lru: VecDeque<String>,
    max_clients: usize,
}

impl PgClientPool {
    pub(crate) fn new(max_clients: usize) -> Self {
        Self {
            entries: HashMap::new(),
            lru: VecDeque::new(),
            max_clients: max_clients.max(1),
        }
    }

    fn touch(&mut self, db: &str) {
        if let Some(pos) = self.lru.iter().position(|k| k == db) {
            self.lru.remove(pos);
        }
        self.lru.push_back(db.to_owned());
    }

    pub(crate) fn get_live(
        &mut self,
        db: &str,
        protected_dbs: &HashSet<String>,
    ) -> Option<Arc<Client>> {
        let is_live = self.entries.get(db).is_some_and(|e| !e.client.is_closed());
        if is_live {
            self.touch(db);
            let client = self.entries.get(db).map(|e| Arc::clone(&e.client));
            self.evict_excess(db, protected_dbs);
            return client;
        }
        if let Some(dead) = self.entries.remove(db) {
            dead.task.abort();
            self.lru.retain(|k| k != db);
        }
        None
    }

    fn evict_excess(&mut self, keep_db: &str, protected_dbs: &HashSet<String>) {
        while self.entries.len() > self.max_clients {
            let victim_idx = self.lru.iter().position(|k| {
                k != keep_db
                    && !protected_dbs.contains(k.as_str())
                    && self
                        .entries
                        .get(k)
                        .is_some_and(|e| Arc::strong_count(&e.client) == 1)
            });
            let Some(idx) = victim_idx else {
                break;
            };
            if let Some(victim_db) = self.lru.remove(idx)
                && let Some(evicted) = self.entries.remove(&victim_db)
            {
                evicted.task.abort();
            }
        }
    }

    /// Inserts a newly established client unless another caller already raced and installed a live one.
    /// Returns the winning `Arc<Client>` and aborts any evicted or duplicate connection task.
    pub(crate) fn insert_or_reuse(
        &mut self,
        db: String,
        entry: PgClientEntry,
        protected_dbs: &HashSet<String>,
    ) -> Arc<Client> {
        if let Some(existing) = self.entries.get(&db)
            && !existing.client.is_closed()
        {
            entry.task.abort();
            let client = Arc::clone(&existing.client);
            self.touch(&db);
            self.evict_excess(&db, protected_dbs);
            return client;
        }
        let client = Arc::clone(&entry.client);
        if let Some(old) = self.entries.insert(db.clone(), entry) {
            old.task.abort();
        }
        self.touch(&db);
        self.evict_excess(&db, protected_dbs);
        client
    }

    pub(crate) fn abort_all(&mut self) {
        self.lru.clear();
        for (_, entry) in self.entries.drain() {
            entry.task.abort();
        }
    }
}

pub(crate) async fn connect_pg_client(spec: &PgConnectSpec, dbname: &str) -> Result<PgClientEntry> {
    let mut pg = tokio_postgres::Config::new();
    pg.host(&spec.host)
        .port(spec.port)
        .user(&spec.username)
        .dbname(dbname);
    if let Some(pwd) = spec.password.as_deref() {
        pg.password(pwd);
    }

    let (client, conn_task) = match spec.ssl_mode {
        SslMode::Disable => {
            let (client, connection) = pg
                .connect(NoTls)
                .await
                .with_context(|| format!("PostgreSQL connection to database '{dbname}' failed"))?;
            let task = tokio::spawn(async move {
                let _ = connection.await;
            });
            (client, task)
        }
        SslMode::Prefer | SslMode::Require | SslMode::VerifyCa | SslMode::VerifyFull => {
            let tls = tls::build_rustls_connector(spec.ssl_mode, spec.ca_cert_path.as_deref())?;
            match pg.connect(tls).await {
                Ok((client, connection)) => {
                    let task = tokio::spawn(async move {
                        let _ = connection.await;
                    });
                    (client, task)
                }
                Err(tls_err) if spec.ssl_mode == SslMode::Prefer => {
                    let (client, connection) = pg.connect(NoTls).await.with_context(|| {
                        format!(
                            "PostgreSQL TLS failed ({tls_err}) and plaintext fallback failed for '{dbname}'"
                        )
                    })?;
                    let task = tokio::spawn(async move {
                        let _ = connection.await;
                    });
                    (client, task)
                }
                Err(err) => {
                    return Err(err).with_context(|| {
                        format!("PostgreSQL TLS connection to database '{dbname}' failed")
                    });
                }
            }
        }
    };

    Ok(PgClientEntry {
        client: Arc::new(client),
        task: conn_task,
    })
}
