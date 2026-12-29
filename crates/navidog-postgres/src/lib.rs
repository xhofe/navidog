use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Instant;

mod tls;

use anyhow::{Context, Result, anyhow, bail};
use async_trait::async_trait;
use navidog_core::{ConnectionConfig, Dialect, SslMode};
use navidog_db::{
    CellValue, CheckConstraintInfo, ColumnInfo, ConnectSecrets, DatabaseInfo, Driver,
    ForeignKeyInfo, IndexInfo, MaintenanceAction, MaintenanceOutput, ObjectKind, ObjectSummary,
    PageResult, QueryExecution, QueryResultSet, ResultColumn, RowChange, SchemaInfo, Session,
    SshTunnel, TableMetadata, TableReadRequest, build_order_by, build_row_change_sql,
    build_where_clause, quote_ident, quote_table,
};
use tokio::sync::Mutex;
use tokio::task::JoinHandle;
use tokio_postgres::types::{Kind, Type};
use tokio_postgres::{Client, NoTls, SimpleQueryMessage};

/// PostgreSQL async driver with optional SSH bastion tunnel, native TLS, and per-database sessions.
pub struct PostgresDriver;

#[derive(Clone)]
struct PgConnectSpec {
    host: String,
    port: u16,
    username: String,
    password: Option<String>,
    ssl_mode: SslMode,
    ca_cert_path: Option<String>,
}

const MAX_CACHED_PG_CLIENTS: usize = 6;

struct PgClientEntry {
    client: Arc<Client>,
    task: JoinHandle<()>,
}

/// Bounded LRU pool of per-database PostgreSQL clients.
/// Uses a synchronous mutex (never held across `.await`) so `Drop` always aborts all tasks reliably.
struct PgClientPool {
    entries: HashMap<String, PgClientEntry>,
    lru: VecDeque<String>,
    max_clients: usize,
}

impl PgClientPool {
    fn new(max_clients: usize) -> Self {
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

    fn get_live(&mut self, db: &str, protected_dbs: &HashSet<String>) -> Option<Arc<Client>> {
        let is_live = self
            .entries
            .get(db)
            .is_some_and(|e| !e.client.is_closed());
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
    fn insert_or_reuse(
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

    fn abort_all(&mut self) {
        self.lru.clear();
        for (_, entry) in self.entries.drain() {
            entry.task.abort();
        }
    }
}

async fn connect_pg_client(spec: &PgConnectSpec, dbname: &str) -> Result<PgClientEntry> {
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

pub struct PostgresSession {
    spec: PgConnectSpec,
    default_database: String,
    /// PostgreSQL connections are bound to a single database; LRU-cache clients per database
    /// while sharing the underlying SSH tunnel and TLS configuration.
    clients: StdMutex<PgClientPool>,
    /// Serializes concurrent cache-miss connects so parallel requests for the same database
    /// reuse a single newly opened connection instead of racing.
    connect_gate: Mutex<()>,
    /// Most recently targeted database (used as default for `begin_tx`).
    last_database: Mutex<String>,
    /// Databases currently holding an open explicit transaction; protected from LRU eviction
    /// independently of `last_database` so queries or transactions on other databases cannot unprotect them.
    active_tx_dbs: StdMutex<HashSet<String>>,
    /// Serializes transaction-control statements (`BEGIN`/`COMMIT`/`ROLLBACK`/`ABORT`) and their
    /// `active_tx_dbs` state updates so overlapping calls cannot clear a newly opened transaction.
    tx_gate: Mutex<()>,
    _tunnel: Option<SshTunnel>,
}

impl PostgresSession {
    fn resolve_database<'a>(&'a self, database: Option<&'a str>) -> &'a str {
        database
            .map(str::trim)
            .filter(|d| !d.is_empty())
            .unwrap_or(&self.default_database)
    }

    async fn resolve_tx_target_db(&self) -> String {
        let last_db = self.last_database.lock().await.clone();
        let active = self
            .active_tx_dbs
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if active.contains(&last_db) {
            return last_db;
        }
        if active.len() == 1
            && let Some(only) = active.iter().next()
        {
            return only.clone();
        }
        last_db
    }

    async fn client_for(&self, database: Option<&str>) -> Result<Arc<Client>> {
        let db = self.resolve_database(database).to_owned();
        {
            let protected = self
                .active_tx_dbs
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone();
            if let Some(client) = self
                .clients
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get_live(&db, &protected)
            {
                return Ok(client);
            }
        }

        let _gate = self.connect_gate.lock().await;
        {
            let protected = self
                .active_tx_dbs
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone();
            if let Some(client) = self
                .clients
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get_live(&db, &protected)
            {
                return Ok(client);
            }
        }

        let entry = connect_pg_client(&self.spec, &db).await?;
        let protected = self
            .active_tx_dbs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let client = self
            .clients
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert_or_reuse(db, entry, &protected);
        Ok(client)
    }
}

impl Drop for PostgresSession {
    fn drop(&mut self) {
        self.clients
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .abort_all();
    }
}

fn pg_type_display_name(ty: &Type) -> String {
    match ty.kind() {
        Kind::Array(inner) => format!("{}[]", inner.name()),
        _ => ty.name().to_owned(),
    }
}

fn decode_pg_bytea_hex(s: &str) -> Option<Vec<u8>> {
    let hex = s.strip_prefix("\\x")?;
    if !hex.len().is_multiple_of(2) {
        return None;
    }
    let mut out = Vec::with_capacity(hex.len() / 2);
    let bytes = hex.as_bytes();
    for pair in bytes.chunks_exact(2) {
        let hi = (pair[0] as char).to_digit(16)?;
        let lo = (pair[1] as char).to_digit(16)?;
        out.push(((hi << 4) | lo) as u8);
    }
    Some(out)
}

/// Converts a PostgreSQL simple-query text value into a typed `CellValue`.
///
/// Using PostgreSQL's simple query protocol delegates formatting of every built-in and
/// user-defined type (`timestamptz`, `numeric`, `uuid`, `inet`, `interval`, enums, arrays,
/// ranges, PostGIS, etc.) to the server's own `typoutput` function so values are never lost
/// to binary `FromSql` mismatches.
/// PostgreSQL identifier quoting like `quote_ident`: bare when the name is a
/// plain lowercase identifier, double-quoted otherwise.
fn pg_ident(name: &str) -> String {
    let safe = !name.is_empty()
        && name.bytes().enumerate().all(|(i, b)| {
            b.is_ascii_lowercase() || b == b'_' || (i > 0 && (b.is_ascii_digit() || b == b'$'))
        });
    // `quote_ident` in navidog-db always quotes; keep bare safe names bare.
    if safe {
        name.to_owned()
    } else {
        navidog_db::quote_ident(Dialect::Postgres, name)
    }
}

/// Maps a `pg_constraint.conf*type` code to its referential action keyword,
/// appending the `SET NULL`/`SET DEFAULT` column list when present.
fn pg_fk_action(code: &str, set_cols: &[String]) -> Option<String> {
    let action = match code.trim() {
        "a" => "NO ACTION",
        "r" => "RESTRICT",
        "c" => "CASCADE",
        "n" => "SET NULL",
        "d" => "SET DEFAULT",
        _ => return None,
    };
    if matches!(action, "SET NULL" | "SET DEFAULT") && !set_cols.is_empty() {
        let quoted: Vec<String> = set_cols
            .iter()
            .map(|c| pg_ident(c))
            .collect();
        Some(format!("{action} ({})", quoted.join(", ")))
    } else {
        Some(action.to_owned())
    }
}

fn pg_is_system_ns(ns: &str) -> bool {
    matches!(ns, "pg_catalog" | "information_schema")
}

/// Derives the structured `(base, schema, length, scale)` for a column from
/// `pg_type`/`atttypmod`, using pg_dump short names. Built-in-ness is decided
/// by namespace only, so a user type named like a built-in (e.g. `public.text`)
/// keeps its schema. Types whose typmod cannot be represented structurally
/// (arrays, intervals, the internal `"char"` type) keep the server-rendered
/// `format_type` spelling as the base (passthrough), with user element types
/// schema-qualified so the spelling resolves under any `search_path`.
fn pg_structured_type(
    typname: &str,
    typmod: i32,
    type_ns: &str,
    formatted: &str,
    elem: Option<(&str, &str)>,
) -> (String, Option<String>, Option<i32>, Option<i32>) {
    let formatted = formatted.trim();
    // The internal single-byte `"char"` type is not the SQL `char` alias.
    if typname == "char" && pg_is_system_ns(type_ns) {
        return (formatted.to_owned(), None, None, None);
    }
    if typname.starts_with('_') {
        if let Some((elem_name, elem_ns)) = elem {
            if !pg_is_system_ns(elem_ns) && !formatted.contains('(') {
                let elem_base = if elem_name == "bpchar" && typmod > 0 {
                    "char"
                } else {
                    elem_name
                };
                return (
                    format!(
                        "{}.{}[]",
                        navidog_db::quote_ident(Dialect::Postgres, elem_ns),
                        navidog_db::quote_ident(Dialect::Postgres, elem_base)
                    ),
                    None,
                    None,
                    None,
                );
            }
        }
        return (formatted.to_owned(), None, None, None);
    }
    // Interval typmod packs field restrictions + precision; keep the server
    // spelling (e.g. `interval day to second(2)`) instead of losing it.
    // System types only: a user type named `interval` must stay schema-bound.
    if typname == "interval" && pg_is_system_ns(type_ns) {
        return (formatted.to_owned(), None, None, None);
    }
    let system_ns = pg_is_system_ns(type_ns);
    // `bpchar` aliases to `char` only with a length; unbounded stays `bpchar`.
    // Aliasing and typmod decoding apply to system types only: a user type
    // named e.g. `timestamp` must not gain a precision it does not accept.
    let base = if system_ns && typname == "bpchar" && typmod > 0 {
        "char"
    } else {
        typname
    }
    .to_owned();
    let type_schema = if system_ns {
        None
    } else {
        Some(type_ns.to_owned())
    };
    let (length, scale) = if !system_ns {
        (None, None)
    } else {
        match base.as_str() {
        // typmod packs length+4 for char/varchar; bit/varbit store it directly.
        "varchar" | "char" => ((typmod > 0).then(|| typmod - 4), None),
        "bit" | "varbit" => ((typmod > 0).then_some(typmod), None),
        // typmod packs ((precision << 16) | sign-extended 11-bit scale) + 4.
        "numeric" => {
            if typmod >= 4 {
                let packed = typmod - 4;
                let raw_scale = packed & 0x7ff;
                let scale = if raw_scale & 0x400 != 0 {
                    raw_scale - 0x800
                } else {
                    raw_scale
                };
                (Some(packed >> 16), Some(scale))
            } else {
                (None, None)
            }
        }
        // Temporal precision is stored directly; -1 means the default of 6,
        // which pg_dump/Navicat spell out as e.g. `timestamptz(6)`.
        "timestamp" | "timestamptz" | "time" | "timetz" => {
            (Some(if typmod < 0 { 6 } else { typmod }), None)
        }
        _ => (None, None),
        }
    };
    (base, type_schema, length, scale)
}

fn pg_simple_cell(raw: Option<&str>, data_type: Option<&str>) -> CellValue {
    let Some(s) = raw else {
        return CellValue::Null;
    };
    let ty = data_type.unwrap_or("").trim().to_ascii_lowercase();
    match ty.as_str() {
        "bool" | "boolean" => match s {
            "t" | "true" => CellValue::Bool(true),
            "f" | "false" => CellValue::Bool(false),
            _ => CellValue::Text(s.to_owned()),
        },
        "int2" | "int4" | "int8" | "smallint" | "integer" | "bigint" => s
            .parse::<i64>()
            .map(CellValue::Int)
            .unwrap_or_else(|_| CellValue::Text(s.to_owned())),
        "float4" | "float8" | "real" | "double precision" => s
            .parse::<f64>()
            .ok()
            .filter(|v| v.is_finite())
            .map(CellValue::Float)
            .unwrap_or_else(|| CellValue::Text(s.to_owned())),
        "json" | "jsonb" => CellValue::Json(s.to_owned()),
        "bytea" => decode_pg_bytea_hex(s)
            .map(CellValue::Bytes)
            .unwrap_or_else(|| CellValue::Text(s.to_owned())),
        // Preserve exact string representation for numeric/decimal, timestamps, dates,
        // intervals, uuid, inet, arrays, enums, custom types, and text.
        _ => CellValue::Text(s.to_owned()),
    }
}

fn split_pg_statements(sql: &str) -> Vec<String> {
    navidog_sql::split_statements(Dialect::Postgres, sql)
        .into_iter()
        .map(|s| s.text)
        .collect()
}

/// Strips leading whitespace and SQL comments (`--` and PostgreSQL nested `/* /* */ */`)
/// and returns the remaining slice.
fn strip_leading_pg_comments(sql: &str) -> &str {
    let mut s = sql.trim_start();
    loop {
        if let Some(rest) = s.strip_prefix("--") {
            s = rest.split_once('\n').map(|(_, r)| r).unwrap_or("").trim_start();
        } else if let Some(rest) = s.strip_prefix("/*") {
            let bytes = rest.as_bytes();
            let mut depth = 1usize;
            let mut i = 0;
            while i < bytes.len() && depth > 0 {
                if i + 1 < bytes.len() && bytes[i] == b'/' && bytes[i + 1] == b'*' {
                    depth += 1;
                    i += 2;
                } else if i + 1 < bytes.len() && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                    depth -= 1;
                    i += 2;
                } else {
                    i += 1;
                }
            }
            s = if depth == 0 {
                rest[i..].trim_start()
            } else {
                ""
            };
        } else {
            break;
        }
    }
    s
}

/// Extracts up to `max_words` leading uppercase ASCII SQL words, skipping whitespace and comments
/// (including newlines and PostgreSQL nested block comments).
fn leading_pg_words(sql: &str, max_words: usize) -> Vec<String> {
    let mut out = Vec::with_capacity(max_words);
    let mut s = sql;
    while out.len() < max_words {
        s = strip_leading_pg_comments(s);
        let word_len = s
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || *b == b'_')
            .count();
        if word_len == 0 {
            break;
        }
        out.push(s[..word_len].to_ascii_uppercase());
        s = &s[word_len..];
    }
    out
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PgTxAction {
    None,
    /// Statement starts (or chains into) an open transaction that must be protected from eviction.
    Begin,
    /// Statement ends the active transaction so the client may return to normal LRU eviction.
    End,
}

/// Classifies PostgreSQL transaction-control statements while respecting nested comments,
/// multi-line savepoint rollbacks (`ROLLBACK [WORK|TRANSACTION] TO [SAVEPOINT]`),
/// 2PC (`COMMIT/ROLLBACK PREPARED`), and chained transactions (`AND CHAIN` vs `AND NO CHAIN`).
fn classify_pg_tx_stmt(sql: &str) -> PgTxAction {
    let words = leading_pg_words(sql, 6);
    let Some(first) = words.first().map(String::as_str) else {
        return PgTxAction::None;
    };
    let has_and_chain = words.windows(2).any(|w| w[0] == "AND" && w[1] == "CHAIN");
    match first {
        "BEGIN" | "START" => PgTxAction::Begin,
        "COMMIT" | "END" => {
            if words.get(1).map(String::as_str) == Some("PREPARED") {
                PgTxAction::None
            } else if has_and_chain {
                PgTxAction::Begin
            } else {
                PgTxAction::End
            }
        }
        "ROLLBACK" => {
            let w1 = words.get(1).map(String::as_str);
            let w2 = words.get(2).map(String::as_str);
            if w1 == Some("PREPARED")
                || w1 == Some("TO")
                || (matches!(w1, Some("WORK" | "TRANSACTION")) && w2 == Some("TO"))
            {
                PgTxAction::None
            } else if has_and_chain {
                PgTxAction::Begin
            } else {
                PgTxAction::End
            }
        }
        "ABORT" => {
            if has_and_chain {
                PgTxAction::Begin
            } else {
                PgTxAction::End
            }
        }
        _ => PgTxAction::None,
    }
}

/// Returns true when a PostgreSQL statement may return rows with typed columns worth preparing.
/// Utility/DDL/transaction control statements cannot be prepared or never return data rows.
fn should_prepare_pg_statement(sql: &str) -> bool {
    let s = strip_leading_pg_comments(sql);
    if s.is_empty() {
        return false;
    }
    let first: String = s
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
        .collect::<String>()
        .to_ascii_uppercase();
    !matches!(
        first.as_str(),
        "CREATE"
            | "ALTER"
            | "DROP"
            | "SET"
            | "RESET"
            | "BEGIN"
            | "START"
            | "COMMIT"
            | "END"
            | "ROLLBACK"
            | "ABORT"
            | "SAVEPOINT"
            | "RELEASE"
            | "TRUNCATE"
            | "VACUUM"
            | "ANALYZE"
            | "REINDEX"
            | "GRANT"
            | "REVOKE"
            | "COMMENT"
            | "CLUSTER"
            | "DISCARD"
            | "LOCK"
            | "LISTEN"
            | "UNLISTEN"
            | "NOTIFY"
    )
}

#[async_trait]
impl Session for PostgresSession {
    async fn ping(&self) -> Result<u64> {
        let start = Instant::now();
        let client = self.client_for(None).await?;
        let _ = client.simple_query("SELECT 1").await?;
        Ok(start.elapsed().as_millis() as u64)
    }

    async fn server_version(&self) -> Result<String> {
        let client = self.client_for(None).await?;
        let row = client.query_one("SELECT version()", &[]).await?;
        Ok(row.get(0))
    }

    async fn list_databases(&self) -> Result<Vec<DatabaseInfo>> {
        let client = self.client_for(None).await?;
        let rows = client
            .query(
                "SELECT datname, pg_encoding_to_char(encoding), datcollate \
                 FROM pg_database WHERE datistemplate = false ORDER BY datname",
                &[],
            )
            .await?;
        Ok(rows
            .into_iter()
            .map(|r| DatabaseInfo {
                name: r.get(0),
                charset: r.get(1),
                collation: r.get(2),
            })
            .collect())
    }

    async fn list_schemas(&self, database: Option<&str>) -> Result<Vec<SchemaInfo>> {
        let client = self.client_for(database).await?;
        let rows = client
            .query(
                "SELECT nspname, pg_get_userbyid(nspowner) \
                 FROM pg_namespace \
                 WHERE nspname NOT LIKE 'pg_%' AND nspname <> 'information_schema' \
                 ORDER BY nspname",
                &[],
            )
            .await?;
        Ok(rows
            .into_iter()
            .map(|r| SchemaInfo {
                name: r.get(0),
                owner: r.get(1),
            })
            .collect())
    }

    async fn list_objects(
        &self,
        database: Option<&str>,
        schema: Option<&str>,
        kind: ObjectKind,
    ) -> Result<Vec<ObjectSummary>> {
        let client = self.client_for(database).await?;
        let sc = schema.filter(|s| !s.is_empty()).unwrap_or("public");
        match kind {
            ObjectKind::Table => {
                let rows = client
                    .query(
                        "SELECT c.relname, \
                                GREATEST(c.reltuples::bigint, 0), \
                                pg_total_relation_size(c.oid), \
                                obj_description(c.oid, 'pg_class') \
                         FROM pg_class c \
                         JOIN pg_namespace n ON n.oid = c.relnamespace \
                         WHERE n.nspname = $1 AND c.relkind IN ('r', 'p') \
                         ORDER BY c.relname",
                        &[&sc],
                    )
                    .await?;
                Ok(rows
                    .into_iter()
                    .map(|r| ObjectSummary {
                        name: r.get(0),
                        kind: ObjectKind::Table,
                        schema: Some(sc.to_owned()),
                        row_count: r.get::<_, Option<i64>>(1).map(|v| v.max(0) as u64),
                        data_length: r.get::<_, Option<i64>>(2).map(|v| v.max(0) as u64),
                        engine: Some("PostgreSQL".to_owned()),
                        comment: r.get(3),
                        updated_at: None,
                        identity_args: None,
                    })
                    .collect())
            }
            ObjectKind::View => {
                let rows = client
                    .query(
                        "SELECT c.relname, obj_description(c.oid, 'pg_class') \
                         FROM pg_class c \
                         JOIN pg_namespace n ON n.oid = c.relnamespace \
                         WHERE n.nspname = $1 AND c.relkind IN ('v', 'm') \
                         ORDER BY c.relname",
                        &[&sc],
                    )
                    .await?;
                Ok(rows
                    .into_iter()
                    .map(|r| ObjectSummary {
                        name: r.get(0),
                        kind: ObjectKind::View,
                        schema: Some(sc.to_owned()),
                        row_count: None,
                        data_length: None,
                        engine: None,
                        comment: r.get(1),
                        updated_at: None,
                        identity_args: None,
                    })
                    .collect())
            }
            ObjectKind::Function | ObjectKind::Procedure => {
                let prokind = if kind == ObjectKind::Function { "f" } else { "p" };
                let rows = client
                    .query(
                        "SELECT p.proname, \
                                pg_get_function_identity_arguments(p.oid), \
                                obj_description(p.oid, 'pg_proc') \
                         FROM pg_proc p \
                         JOIN pg_namespace n ON n.oid = p.pronamespace \
                         WHERE n.nspname = $1 AND p.prokind::text = $2 \
                         ORDER BY p.proname, 2",
                        &[&sc, &prokind],
                    )
                    .await?;
                Ok(rows
                    .into_iter()
                    .map(|r| {
                        let args: String = r.get(1);
                        let args = args.trim();
                        ObjectSummary {
                            name: r.get(0),
                            kind,
                            schema: Some(sc.to_owned()),
                            row_count: None,
                            data_length: None,
                            engine: None,
                            comment: r.get(2),
                            updated_at: None,
                            identity_args: if args.is_empty() {
                                None
                            } else {
                                Some(args.to_owned())
                            },
                        }
                    })
                    .collect())
            }
            ObjectKind::Trigger => {
                let rows = client
                    .query(
                        "SELECT DISTINCT trigger_name FROM information_schema.triggers \
                         WHERE trigger_schema = $1 ORDER BY trigger_name",
                        &[&sc],
                    )
                    .await?;
                Ok(rows
                    .into_iter()
                    .map(|r| ObjectSummary {
                        name: r.get(0),
                        kind: ObjectKind::Trigger,
                        schema: Some(sc.to_owned()),
                        row_count: None,
                        data_length: None,
                        engine: None,
                        comment: None,
                        updated_at: None,
                        identity_args: None,
                    })
                    .collect())
            }
            ObjectKind::Event => Ok(Vec::new()),
        }
    }

    async fn describe_table(
        &self,
        database: Option<&str>,
        schema: Option<&str>,
        table: &str,
    ) -> Result<TableMetadata> {
        let db_name = self.resolve_database(database).to_owned();
        let client = self.client_for(Some(&db_name)).await?;
        let sc = schema.filter(|s| !s.is_empty()).unwrap_or("public");

        let pk_rows = client
            .query(
                "SELECT a.attname \
                 FROM pg_index i \
                 JOIN pg_class c ON c.oid = i.indrelid \
                 JOIN pg_namespace n ON n.oid = c.relnamespace \
                 JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey) \
                 WHERE n.nspname = $1 AND c.relname = $2 AND i.indisprimary",
                &[&sc, &table],
            )
            .await?;
        let pk_cols: std::collections::HashSet<String> =
            pk_rows.into_iter().map(|r| r.get::<_, String>(0)).collect();

        let col_rows = client
            .query(
                "SELECT a.attname, \
                        pg_catalog.format_type(a.atttypid, a.atttypmod), \
                        NOT a.attnotnull, \
                        pg_get_expr(d.adbin, d.adrelid), \
                        col_description(a.attrelid, a.attnum), \
                        a.attnum::int, \
                        a.attidentity::text, \
                        t.typname, \
                        tn.nspname, \
                        a.atttypmod, \
                        te.typname, \
                        ten.nspname, \
                        coll.collname, \
                        colln.nspname \
                 FROM pg_attribute a \
                 JOIN pg_class c ON c.oid = a.attrelid \
                 JOIN pg_namespace n ON n.oid = c.relnamespace \
                 JOIN pg_type t ON t.oid = a.atttypid \
                 JOIN pg_namespace tn ON tn.oid = t.typnamespace \
                 LEFT JOIN pg_type te ON te.oid = t.typelem \
                 LEFT JOIN pg_namespace ten ON ten.oid = te.typnamespace \
                 LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum \
                 LEFT JOIN pg_collation coll ON coll.oid = a.attcollation AND a.attcollation <> 0 \
                 LEFT JOIN pg_namespace colln ON colln.oid = coll.collnamespace \
                 WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped \
                 ORDER BY a.attnum",
                &[&sc, &table],
            )
            .await?;

        let columns: Vec<ColumnInfo> = col_rows
            .into_iter()
            .map(|r| {
                let name: String = r.get(0);
                let default_value: Option<String> = r.get(3);
                let identity: String = r.get(6);
                let auto_increment = identity == "a"
                    || identity == "d"
                    || default_value
                        .as_deref()
                        .map(|d| d.starts_with("nextval("))
                        .unwrap_or(false);
                let typname: String = r.get(7);
                let type_ns: String = r.get(8);
                let typmod: i32 = r.get(9);
                let formatted: String = r.get(1);
                let elem_name: Option<String> = r.get(10);
                let elem_ns: Option<String> = r.get(11);
                let elem = match (&elem_name, &elem_ns) {
                    (Some(n), Some(ns)) => Some((n.as_str(), ns.as_str())),
                    _ => None,
                };
                let (type_base, type_schema, type_length, type_scale) =
                    pg_structured_type(&typname, typmod, &type_ns, &formatted, elem);
                let identity_kind = match identity.as_str() {
                    "a" => Some("always".to_owned()),
                    "d" => Some("by default".to_owned()),
                    _ => None,
                };
                let data_type = navidog_db::join_type_text(
                    &type_base,
                    type_schema.as_deref(),
                    type_length,
                    type_scale,
                    None,
                );
                let col_collation_name: Option<String> = r.get(12);
                let col_collation_ns: Option<String> = r.get(13);
                let col_collation = format_pg_column_collation(
                    col_collation_ns.as_deref(),
                    col_collation_name.as_deref(),
                );
                ColumnInfo {
                    primary_key: pk_cols.contains(&name),
                    name,
                    data_type,
                    type_base,
                    type_schema,
                    type_length,
                    type_scale,
                    type_suffix: None,
                    identity_kind,
                    character_set: None,
                    collation: col_collation,
                    extra: if auto_increment {
                        Some("auto_increment".to_owned())
                    } else {
                        None
                    },
                    nullable: r.get(2),
                    auto_increment,
                    default_value,
                    comment: r.get(4),
                    ordinal: r.get::<_, i32>(5) as u32,
                }
            })
            .collect();

        let pk_name: Option<String> = client
            .query_opt(
                "SELECT con.conname \
                 FROM pg_constraint con \
                 JOIN pg_class c ON c.oid = con.conrelid \
                 JOIN pg_namespace n ON n.oid = c.relnamespace \
                 WHERE n.nspname = $1 AND c.relname = $2 AND con.contype = 'p'",
                &[&sc, &table],
            )
            .await?
            .map(|r| r.get(0));

        // Expression indexes are excluded: their key expressions cannot be
        // represented as plain column lists, and emitting a column-only
        // recreation would silently change the index definition.
        let idx_rows = client
            .query(
                "SELECT ic.relname, i.indisunique, i.indisprimary, am.amname, \
                        ARRAY(SELECT a.attname FROM unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) \
                              JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum \
                              ORDER BY k.ord), \
                        pg_get_expr(i.indpred, i.indrelid), \
                        con.conname, \
                        i.indnkeyatts \
                 FROM pg_index i \
                 JOIN pg_class tc ON tc.oid = i.indrelid \
                 JOIN pg_namespace tn ON tn.oid = tc.relnamespace \
                 JOIN pg_class ic ON ic.oid = i.indexrelid \
                 JOIN pg_am am ON am.oid = ic.relam \
                 LEFT JOIN pg_constraint con ON con.conindid = i.indexrelid AND con.contype IN ('u', 'p') \
                 WHERE tn.nspname = $1 AND tc.relname = $2 AND i.indexprs IS NULL \
                 ORDER BY ic.relname",
                &[&sc, &table],
            )
            .await?;

        let indexes = idx_rows
            .into_iter()
            .map(|r| {
                let all_columns: Vec<String> = r.get(4);
                // indkey lists key columns first, then INCLUDE columns.
                let nkey = (r.get::<_, i16>(7).max(0) as usize).min(all_columns.len());
                let (columns, include_columns) = all_columns.split_at(nkey);
                IndexInfo {
                    name: r.get(0),
                    unique: r.get(1),
                    primary: r.get(2),
                    method: Some(r.get(3)),
                    columns: columns.to_vec(),
                    predicate: r.get(5),
                    constraint_name: r.get(6),
                    include_columns: include_columns.to_vec(),
                }
            })
            .collect();

        // `confdelsetcols` exists only on PostgreSQL 15+; select a typed NULL
        // on older servers so describe_table keeps working there.
        let server_version_num: i32 = match client
            .query_opt("SELECT current_setting('server_version_num')::int", &[])
            .await
        {
            Ok(Some(row)) => row.get(0),
            _ => 160000,
        };
        let setcols_expr = if server_version_num >= 150000 {
            "con.confdelsetcols::text"
        } else {
            "NULL::text"
        };

        let fk_rows = client
            .query(
                &format!(
                "SELECT con.conname, \
                        rn.nspname, \
                        rc.relname, \
                        ARRAY(SELECT a.attname FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord) \
                              JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum \
                              ORDER BY k.ord), \
                        ARRAY(SELECT a.attname FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord) \
                              JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum \
                              ORDER BY k.ord), \
                        con.confupdtype::text, \
                        con.confdeltype::text, \
                        {setcols_expr} \
                 FROM pg_constraint con \
                 JOIN pg_class tc ON tc.oid = con.conrelid \
                 JOIN pg_namespace tn ON tn.oid = tc.relnamespace \
                 JOIN pg_class rc ON rc.oid = con.confrelid \
                 JOIN pg_namespace rn ON rn.oid = rc.relnamespace \
                 WHERE tn.nspname = $1 AND tc.relname = $2 AND con.contype = 'f' \
                 ORDER BY con.conname",
                setcols_expr = setcols_expr
                ),
                &[&sc, &table],
            )
            .await?;

        let attnum_names: std::collections::HashMap<u32, String> = columns
            .iter()
            .map(|c| (c.ordinal, c.name.clone()))
            .collect();
        let foreign_keys = fk_rows
            .into_iter()
            .map(|r| {
                // int2vector text is brace-wrapped, e.g. "{3,4}".
                let set_cols: Vec<String> = r
                    .get::<_, Option<String>>(7)
                    .unwrap_or_default()
                    .trim_matches(|c| c == '{' || c == '}')
                    .split(',')
                    .filter_map(|tok| tok.trim().parse::<u32>().ok())
                    .filter_map(|attnum| attnum_names.get(&attnum).cloned())
                    .collect();
                ForeignKeyInfo {
                    name: r.get(0),
                    ref_schema: Some(r.get(1)),
                    ref_table: r.get(2),
                    columns: r.get(3),
                    ref_columns: r.get(4),
                    on_update: pg_fk_action(&r.get::<_, String>(5), &[]),
                    on_delete: pg_fk_action(&r.get::<_, String>(6), &set_cols),
                }
            })
            .collect();

        let chk_rows = client
            .query(
                "SELECT con.conname, pg_get_constraintdef(con.oid) \
                 FROM pg_constraint con \
                 JOIN pg_class tc ON tc.oid = con.conrelid \
                 JOIN pg_namespace tn ON tn.oid = tc.relnamespace \
                 WHERE tn.nspname = $1 AND tc.relname = $2 AND con.contype = 'c' \
                 ORDER BY con.conname",
                &[&sc, &table],
            )
            .await?;
        let checks = chk_rows
            .into_iter()
            .map(|r| CheckConstraintInfo {
                name: r.get(0),
                expression: r.get(1),
            })
            .collect();

        let trig_rows = client
            .query(
                "SELECT tgname, pg_get_triggerdef(t.oid) \
                 FROM pg_trigger t \
                 JOIN pg_class c ON c.oid = t.tgrelid \
                 JOIN pg_namespace n ON n.oid = c.relnamespace \
                 WHERE n.nspname = $1 AND c.relname = $2 AND NOT t.tgisinternal \
                 ORDER BY tgname",
                &[&sc, &table],
            )
            .await?;
        let triggers = trig_rows
            .into_iter()
            .map(|r| navidog_db::TriggerInfo {
                name: r.get(0),
                timing: String::new(),
                event: String::new(),
                body: r.get(1),
                created: None,
            })
            .collect();

        let (comment, owner): (Option<String>, Option<String>) = client
            .query_opt(
                "SELECT obj_description(c.oid, 'pg_class'), pg_get_userbyid(c.relowner) \
                 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
                 WHERE n.nspname = $1 AND c.relname = $2",
                &[&sc, &table],
            )
            .await?
            .map(|r| (r.get(0), r.get(1)))
            .unwrap_or((None, None));

        Ok(TableMetadata {
            dialect: Dialect::Postgres,
            database: Some(db_name),
            schema: Some(sc.to_owned()),
            name: table.to_owned(),
            engine: Some("PostgreSQL".to_owned()),
            charset: Some("UTF8".to_owned()),
            collation: None,
            comment,
            owner,
            primary_key_name: pk_name,
            columns,
            indexes,
            foreign_keys,
            checks,
            triggers,
        })
    }

    async fn object_ddl(
        &self,
        database: Option<&str>,
        schema: Option<&str>,
        kind: ObjectKind,
        name: &str,
    ) -> Result<String> {
        let client = self.client_for(database).await?;
        let sc = schema.filter(|s| !s.is_empty()).unwrap_or("public");
        match kind {
            ObjectKind::View => {
                let row = client
                    .query_opt(
                        "SELECT pg_get_viewdef(c.oid, true) \
                         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
                         WHERE n.nspname = $1 AND c.relname = $2",
                        &[&sc, &name],
                    )
                    .await?;
                Ok(row
                    .map(|r| {
                        format!(
                            "CREATE OR REPLACE VIEW {} AS\n{};",
                            quote_table(Dialect::Postgres, Some(sc), name),
                            r.get::<_, String>(0)
                        )
                    })
                    .unwrap_or_default())
            }
            ObjectKind::Function | ObjectKind::Procedure => {
                let row = client
                    .query_opt(
                        "SELECT pg_get_functiondef(p.oid) \
                         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace \
                         WHERE n.nspname = $1 AND p.proname = $2 LIMIT 1",
                        &[&sc, &name],
                    )
                    .await?;
                Ok(row.map(|r| r.get(0)).unwrap_or_default())
            }
            ObjectKind::Table => {
                // Reuse the shared DDL generator so object DDL and the table
                // designer preview never drift apart (FKs, named constraints,
                // owner, comments included).
                let meta = self.describe_table(database, Some(sc), name).await?;
                let draft = navidog_schema::TableDraft::from_metadata(&meta);
                Ok(navidog_schema::build_create_table_sql(&draft)?.join("\n\n"))
            }
            ObjectKind::Trigger => {
                let row = client
                    .query_opt(
                        "SELECT pg_get_triggerdef(t.oid) \
                         FROM pg_trigger t \
                         JOIN pg_class c ON c.oid = t.tgrelid \
                         JOIN pg_namespace n ON n.oid = c.relnamespace \
                         WHERE n.nspname = $1 AND t.tgname = $2 LIMIT 1",
                        &[&sc, &name],
                    )
                    .await?;
                Ok(row.map(|r| r.get(0)).unwrap_or_default())
            }
            ObjectKind::Event => Ok(String::new()),
        }
    }

    async fn read_page(&self, req: &TableReadRequest) -> Result<PageResult> {
        self.read_page_with_meta(req, None).await
    }

    async fn read_page_with_meta(
        &self,
        req: &TableReadRequest,
        cached_meta: Option<&TableMetadata>,
    ) -> Result<PageResult> {
        let start = Instant::now();
        let db = req.database.as_deref();
        let client = self.client_for(db).await?;
        let sc = req.schema.as_deref().filter(|s| !s.is_empty()).unwrap_or("public");
        let owned_meta;
        let meta = match cached_meta {
            Some(m) => Some(m),
            None => {
                owned_meta = self.describe_table(db, Some(sc), &req.table).await.ok();
                owned_meta.as_ref()
            }
        };
        let fk_cols: std::collections::HashSet<String> = meta
            .as_ref()
            .map(|m| {
                m.foreign_keys
                    .iter()
                    .flat_map(|fk| fk.columns.iter().cloned())
                    .collect()
            })
            .unwrap_or_default();

        let target = quote_table(Dialect::Postgres, Some(sc), &req.table);
        let where_sql = build_where_clause(
            Dialect::Postgres,
            req.raw_where.as_deref(),
            &req.filters,
            req.filter_combinator,
        );
        let order_sql = build_order_by(Dialect::Postgres, &req.sorts);
        let page_size = req.page_size.clamp(1, 50_000);
        let offset = req.page.saturating_mul(page_size);

        let mut select_sql = format!("SELECT * FROM {target}");
        let mut count_sql = format!("SELECT COUNT(*) FROM {target}");
        if let Some(w) = &where_sql {
            select_sql.push_str(&format!(" WHERE {w}"));
            count_sql.push_str(&format!(" WHERE {w}"));
        }
        if let Some(o) = &order_sql {
            select_sql.push_str(&format!(" ORDER BY {o}"));
        }
        select_sql.push_str(&format!(" LIMIT {page_size} OFFSET {offset}"));

        let total_rows = client
            .query_one(&count_sql, &[])
            .await
            .ok()
            .map(|r| r.get::<_, i64>(0).max(0) as u64);

        let msgs = client.simple_query(&select_sql).await?;
        let mut columns: Vec<ResultColumn> = Vec::new();
        let mut rows: Vec<Vec<CellValue>> = Vec::new();

        for msg in msgs {
            match msg {
                SimpleQueryMessage::RowDescription(desc) => {
                    columns = desc
                        .iter()
                        .map(|c| {
                            let name = c.name().to_owned();
                            let col_meta = meta
                                .as_ref()
                                .and_then(|m| m.columns.iter().find(|mc| mc.name == name));
                            ResultColumn {
                                primary_key: col_meta.map(|m| m.primary_key).unwrap_or(false),
                                foreign_key: fk_cols.contains(&name),
                                nullable: col_meta.map(|m| m.nullable).unwrap_or(true),
                                data_type: col_meta
                                    .map(|m| m.data_type.clone())
                                    .unwrap_or_default(),
                                comment: col_meta.and_then(|m| m.comment.clone()),
                                name,
                            }
                        })
                        .collect();
                }
                SimpleQueryMessage::Row(r) => {
                    let row_cells = (0..r.len())
                        .map(|i| {
                            pg_simple_cell(r.get(i), columns.get(i).map(|c| c.data_type.as_str()))
                        })
                        .collect();
                    rows.push(row_cells);
                }
                _ => {}
            }
        }

        if columns.is_empty()
            && let Some(m) = &meta
        {
            columns = m
                .columns
                .iter()
                .map(|c| ResultColumn {
                    name: c.name.clone(),
                    data_type: c.data_type.clone(),
                    primary_key: c.primary_key,
                    foreign_key: fk_cols.contains(&c.name),
                    nullable: c.nullable,
                    comment: c.comment.clone(),
                })
                .collect();
        }

        Ok(PageResult {
            columns,
            rows,
            total_rows,
            elapsed_ms: start.elapsed().as_millis() as u64,
            executed_sql: select_sql,
        })
    }

    async fn apply_changes(
        &self,
        database: Option<&str>,
        schema: Option<&str>,
        table: &str,
        changes: &[RowChange],
    ) -> Result<Vec<String>> {
        let client = self.client_for(database).await?;
        let sc = schema.filter(|s| !s.is_empty()).unwrap_or("public");
        let stmts = build_row_change_sql(Dialect::Postgres, Some(sc), table, changes)?;
        client.batch_execute("BEGIN;").await?;
        for sql in &stmts {
            if let Err(err) = client.batch_execute(sql).await {
                let _ = client.batch_execute("ROLLBACK;").await;
                return Err(err).with_context(|| format!("failed executing: {sql}"));
            }
        }
        client.batch_execute("COMMIT;").await?;
        Ok(stmts)
    }

    async fn execute_sql(&self, database: Option<&str>, sql: &str) -> Result<QueryExecution> {
        let total_start = Instant::now();
        let db_name = self.resolve_database(database).to_owned();
        let client_start = Instant::now();
        let client = self.client_for(Some(&db_name)).await?;
        let client_acquire_ms = client_start.elapsed().as_millis() as u64;
        *self.last_database.lock().await = db_name.clone();

        let statements = split_pg_statements(sql);

        // A generated BEGIN...COMMIT script must never end a transaction the
        // script itself did not claim (PostgreSQL treats nested BEGIN as a
        // warning, so the trailing COMMIT would commit the user's work).
        // Reject before executing anything when a BEGIN in this script would
        // not claim the already-active transaction.
        {
            let already_active = self
                .active_tx_dbs
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .contains(&db_name);
            if already_active {
                let mut active = true;
                for stmt_sql in &statements {
                    match classify_pg_tx_stmt(stmt_sql) {
                        PgTxAction::Begin => {
                            if active {
                                bail!(
                                    "Refusing to run a nested transaction script while a transaction is already active on this connection; commit or roll back first."
                                );
                            }
                            active = true;
                        }
                        PgTxAction::End => active = false,
                        PgTxAction::None => {}
                    }
                }
            }
        }

        let mut results = Vec::new();
        // True when this script claimed a transaction via BEGIN and has not
        // ended it yet; a later failure must roll back instead of leaving
        // the pooled client inside an aborted transaction.
        let mut began_here = false;

        for stmt_sql in statements {
            let start = Instant::now();
            let tx_action = classify_pg_tx_stmt(&stmt_sql);
            let _tx_guard = if tx_action != PgTxAction::None {
                Some(self.tx_gate.lock().await)
            } else {
                None
            };
            let mut claimed_tx = false;
            if tx_action == PgTxAction::Begin {
                claimed_tx = self
                    .active_tx_dbs
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(db_name.clone());
            }
            // Prepare only to enrich column type metadata when PostgreSQL supports it;
            // skip the round-trip for utility/DDL/tx statements that cannot be prepared or return no rows.
            let prepare_start = Instant::now();
            let prepared_types: Option<Vec<String>> = if should_prepare_pg_statement(&stmt_sql) {
                client
                    .prepare(&stmt_sql)
                    .await
                    .ok()
                    .filter(|s| !s.columns().is_empty())
                    .map(|s| {
                        s.columns()
                            .iter()
                            .map(|c| pg_type_display_name(c.type_()))
                            .collect()
                    })
            } else {
                None
            };
            let prepare_ms = prepare_start.elapsed().as_millis() as u64;

            if claimed_tx {
                began_here = true;
            }
            let query_start = Instant::now();
            let msgs = match client.simple_query(&stmt_sql).await {
                Ok(msgs) => msgs,
                Err(err) => {
                    if began_here {
                        let _ = client.simple_query("ROLLBACK").await;
                        self.active_tx_dbs
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .remove(&db_name);
                    }
                    return Err(err.into());
                }
            };
            let query_ms = query_start.elapsed().as_millis() as u64;
            tracing::debug!(
                database = %db_name,
                client_acquire_ms,
                prepare_ms,
                query_ms,
                messages = msgs.len(),
                "postgres statement executed"
            );
            if tx_action == PgTxAction::End {
                began_here = false;
                self.active_tx_dbs
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&db_name);
            }
            drop(_tx_guard);
            let mut cur_cols: Vec<ResultColumn> = Vec::new();
            let mut cur_rows: Vec<Vec<CellValue>> = Vec::new();
            let mut produced_any = false;

            for msg in msgs {
                match msg {
                    SimpleQueryMessage::RowDescription(desc) => {
                        cur_cols = desc
                            .iter()
                            .enumerate()
                            .map(|(idx, c)| ResultColumn {
                                name: c.name().to_owned(),
                                data_type: prepared_types
                                    .as_ref()
                                    .and_then(|tys| tys.get(idx))
                                    .cloned()
                                    .unwrap_or_default(),
                                primary_key: false,
                                foreign_key: false,
                                nullable: true,
                                comment: None,
                            })
                            .collect();
                        cur_rows.clear();
                    }
                    SimpleQueryMessage::Row(r) => {
                        let cells = (0..r.len())
                            .map(|i| {
                                pg_simple_cell(
                                    r.get(i),
                                    cur_cols.get(i).map(|c| c.data_type.as_str()),
                                )
                            })
                            .collect();
                        cur_rows.push(cells);
                    }
                    SimpleQueryMessage::CommandComplete(affected) => {
                        produced_any = true;
                        let elapsed_ms = start.elapsed().as_millis() as u64;
                        if !cur_cols.is_empty() {
                            let count = cur_rows.len() as u64;
                            results.push(QueryResultSet {
                                statement: stmt_sql.clone(),
                                columns: std::mem::take(&mut cur_cols),
                                rows: std::mem::take(&mut cur_rows),
                                affected_rows: count,
                                elapsed_ms,
                                message: format!("{count} row(s) returned"),
                                editable_table: None,
                                editable_schema: None,
                            });
                        } else {
                            results.push(QueryResultSet {
                                statement: stmt_sql.clone(),
                                columns: Vec::new(),
                                rows: Vec::new(),
                                affected_rows: affected,
                                elapsed_ms,
                                message: if affected > 0 {
                                    format!("{affected} row(s) affected")
                                } else {
                                    "Command completed".to_owned()
                                },
                                editable_table: None,
                                editable_schema: None,
                            });
                        }
                    }
                    _ => {}
                }
            }

            if !produced_any {
                results.push(QueryResultSet {
                    statement: stmt_sql,
                    columns: cur_cols,
                    rows: cur_rows,
                    affected_rows: 0,
                    elapsed_ms: start.elapsed().as_millis() as u64,
                    message: "Command completed".to_owned(),
                    editable_table: None,
                    editable_schema: None,
                });
            }
        }

        Ok(QueryExecution {
            results,
            total_elapsed_ms: total_start.elapsed().as_millis() as u64,
        })
    }

    async fn explain_sql(&self, database: Option<&str>, sql: &str) -> Result<QueryResultSet> {
        let explain = format!(
            "EXPLAIN (ANALYZE false, FORMAT TEXT) {}",
            sql.trim().trim_end_matches(';')
        );
        let exec = self.execute_sql(database, &explain).await?;
        exec.results
            .into_iter()
            .next()
            .ok_or_else(|| anyhow!("EXPLAIN produced no output"))
    }

    async fn begin_tx(&self) -> Result<()> {
        let _tx_guard = self.tx_gate.lock().await;
        let db = self.last_database.lock().await.clone();
        // Protect the transaction database before connecting or issuing BEGIN so no concurrent
        // pool insertion can evict this client during transaction startup.
        let inserted = self
            .active_tx_dbs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(db.clone());
        let res: Result<()> = async {
            let client = self.client_for(Some(&db)).await?;
            client.batch_execute("BEGIN;").await?;
            Ok(())
        }
        .await;
        if res.is_err() && inserted {
            self.active_tx_dbs
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&db);
        }
        res
    }

    async fn commit_tx(&self) -> Result<()> {
        let _tx_guard = self.tx_gate.lock().await;
        let db = self.resolve_tx_target_db().await;
        let client = self.client_for(Some(&db)).await?;
        client.batch_execute("COMMIT;").await?;
        self.active_tx_dbs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&db);
        Ok(())
    }

    async fn rollback_tx(&self) -> Result<()> {
        let _tx_guard = self.tx_gate.lock().await;
        let db = self.resolve_tx_target_db().await;
        let client = self.client_for(Some(&db)).await?;
        let res = client.batch_execute("ROLLBACK;").await;
        self.active_tx_dbs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&db);
        res?;
        Ok(())
    }

    async fn in_transaction(&self, database: Option<&str>) -> bool {
        let db = self.resolve_database(database);
        self.active_tx_dbs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(db)
    }

    async fn maintain_table(
        &self,
        database: Option<&str>,
        schema: Option<&str>,
        table: &str,
        action: MaintenanceAction,
    ) -> Result<MaintenanceOutput> {
        let client = self.client_for(database).await?;
        let sc = schema.filter(|s| !s.is_empty()).unwrap_or("public");
        let target = quote_table(Dialect::Postgres, Some(sc), table);
        let sql = match action {
            MaintenanceAction::Analyze => format!("ANALYZE {target};"),
            MaintenanceAction::Vacuum | MaintenanceAction::Optimize => {
                format!("VACUUM (ANALYZE) {target};")
            }
            MaintenanceAction::Reindex => format!("REINDEX TABLE {target};"),
            MaintenanceAction::Check
            | MaintenanceAction::Repair
            | MaintenanceAction::IntegrityCheck => {
                bail!("{action:?} is not supported directly by PostgreSQL")
            }
        };
        let start = Instant::now();
        client.batch_execute(&sql).await?;
        Ok(MaintenanceOutput {
            action,
            sql,
            succeeded: true,
            lines: vec!["OK".to_owned()],
            elapsed_ms: start.elapsed().as_millis() as u64,
        })
    }

    async fn create_database(
        &self,
        name: &str,
        charset: Option<&str>,
        collation: Option<&str>,
    ) -> Result<()> {
        let client = self.client_for(None).await?;
        let mut sql = format!("CREATE DATABASE {}", quote_ident(Dialect::Postgres, name));
        if let Some(enc) = charset.filter(|s| !s.is_empty()) {
            sql.push_str(&format!(" ENCODING '{enc}'"));
        }
        if let Some(col) = collation.filter(|s| !s.is_empty()) {
            sql.push_str(&format!(" LC_COLLATE '{col}'"));
        }
        client.batch_execute(&sql).await?;
        Ok(())
    }

    async fn create_schema(
        &self,
        database: Option<&str>,
        name: &str,
        owner: Option<&str>,
    ) -> Result<()> {
        let client = self.client_for(database).await?;
        let mut sql = format!("CREATE SCHEMA {}", quote_ident(Dialect::Postgres, name));
        if let Some(o) = owner.filter(|s| !s.is_empty()) {
            sql.push_str(&format!(" AUTHORIZATION {}", quote_ident(Dialect::Postgres, o)));
        }
        client.batch_execute(&sql).await?;
        Ok(())
    }

    async fn drop_object(
        &self,
        database: Option<&str>,
        schema: Option<&str>,
        kind: ObjectKind,
        name: &str,
    ) -> Result<()> {
        let client = self.client_for(database).await?;
        let sc = schema.filter(|s| !s.is_empty()).unwrap_or("public");
        let target = quote_table(Dialect::Postgres, Some(sc), name);
        let kw = match kind {
            ObjectKind::Table => "TABLE",
            ObjectKind::View => "VIEW",
            ObjectKind::Function => "FUNCTION",
            ObjectKind::Procedure => "PROCEDURE",
            _ => bail!("unsupported PostgreSQL drop object kind {kind:?}"),
        };
        client
            .batch_execute(&format!("DROP {kw} IF EXISTS {target};"))
            .await?;
        Ok(())
    }

    async fn rename_object(
        &self,
        database: Option<&str>,
        schema: Option<&str>,
        kind: ObjectKind,
        old_name: &str,
        new_name: &str,
    ) -> Result<()> {
        let client = self.client_for(database).await?;
        let sc = schema.filter(|s| !s.is_empty()).unwrap_or("public");
        let src = quote_table(Dialect::Postgres, Some(sc), old_name);
        let dst = quote_ident(Dialect::Postgres, new_name);
        let kw = match kind {
            ObjectKind::Table => "TABLE",
            ObjectKind::View => "VIEW",
            _ => bail!("PostgreSQL direct rename only supported for tables and views"),
        };
        client
            .batch_execute(&format!("ALTER {kw} {src} RENAME TO {dst};"))
            .await?;
        Ok(())
    }

    async fn duplicate_table(
        &self,
        database: Option<&str>,
        schema: Option<&str>,
        source: &str,
        target: &str,
        with_data: bool,
    ) -> Result<()> {
        let client = self.client_for(database).await?;
        let sc = schema.filter(|s| !s.is_empty()).unwrap_or("public");
        let src = quote_table(Dialect::Postgres, Some(sc), source);
        let dst = quote_table(Dialect::Postgres, Some(sc), target);
        client
            .batch_execute(&format!(
                "CREATE TABLE {dst} (LIKE {src} INCLUDING ALL);"
            ))
            .await?;
        if with_data {
            client
                .batch_execute(&format!("INSERT INTO {dst} SELECT * FROM {src};"))
                .await?;
        }
        Ok(())
    }

    async fn truncate_table(
        &self,
        database: Option<&str>,
        schema: Option<&str>,
        table: &str,
    ) -> Result<()> {
        let client = self.client_for(database).await?;
        let sc = schema.filter(|s| !s.is_empty()).unwrap_or("public");
        let target = quote_table(Dialect::Postgres, Some(sc), table);
        client
            .batch_execute(&format!("TRUNCATE TABLE {target};"))
            .await?;
        Ok(())
    }

    async fn empty_table(
        &self,
        database: Option<&str>,
        schema: Option<&str>,
        table: &str,
    ) -> Result<()> {
        let client = self.client_for(database).await?;
        let sc = schema.filter(|s| !s.is_empty()).unwrap_or("public");
        let target = quote_table(Dialect::Postgres, Some(sc), table);
        client
            .batch_execute(&format!("DELETE FROM {target};"))
            .await?;
        Ok(())
    }
}

/// Formats a PostgreSQL column collation while preserving non-`pg_catalog` namespaces.
/// Built-in `pg_catalog` collations (including dotted names like `en_US.utf8`) stay bare,
/// while schema-qualified collations are emitted with quoted components (`"private"."casefold"`).
fn format_pg_column_collation(nsp: Option<&str>, name: Option<&str>) -> Option<String> {
    let name = name.map(str::trim).filter(|c| !c.is_empty() && *c != "default")?;
    let ns = nsp.map(str::trim).filter(|s| !s.is_empty() && *s != "pg_catalog");
    match ns {
        Some(schema) => Some(format!(
            "{}.{}",
            quote_ident(Dialect::Postgres, schema),
            quote_ident(Dialect::Postgres, name)
        )),
        None => Some(name.to_owned()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_pg_script_with_dollar_quoted_functions() {
        let sql = r#"
            CREATE FUNCTION f() RETURNS int AS $$
            BEGIN
                RETURN 1;
            END;
            $$ LANGUAGE plpgsql;
            SELECT f();
        "#;
        let stmts = split_pg_statements(sql);
        assert_eq!(stmts.len(), 2);
        assert!(stmts[0].contains("RETURN 1;"));
        assert_eq!(stmts[1], "SELECT f()");
    }

    #[test]
    fn structured_types_use_pg_dump_short_names() {
        // addresses.address_id bigint -> int8; recipient varchar(120) typmod packs +4.
        assert_eq!(
            pg_structured_type("int8", -1, "pg_catalog", "bigint", None),
            ("int8".into(), None, None, None)
        );
        assert_eq!(
            pg_structured_type("varchar", 124, "pg_catalog", "character varying(120)", None),
            ("varchar".into(), None, Some(120), None)
        );
        assert_eq!(
            pg_structured_type("bpchar", 6, "pg_catalog", "character(2)", None),
            ("char".into(), None, Some(2), None)
        );
        // Unbounded bpchar has typmod -1 and must not become char(1).
        assert_eq!(
            pg_structured_type("bpchar", -1, "pg_catalog", "character", None),
            ("bpchar".into(), None, None, None)
        );
        // Internal single-byte "char" type stays quoted, distinct from SQL char.
        assert_eq!(
            pg_structured_type("char", -1, "pg_catalog", "\"char\"", None),
            ("\"char\"".into(), None, None, None)
        );
        // timestamptz default precision -1 spells out as (6), pg_dump-style.
        assert_eq!(
            pg_structured_type("timestamptz", -1, "pg_catalog", "timestamp with time zone", None),
            ("timestamptz".into(), None, Some(6), None)
        );
        assert_eq!(
            pg_structured_type("numeric", (10 << 16) | 2 + 4, "pg_catalog", "numeric(10,2)", None),
            ("numeric".into(), None, Some(10), Some(2))
        );
        // Negative scale is sign-extended 11-bit: numeric(10,-2).
        assert_eq!(
            pg_structured_type("numeric", (10 << 16) | 0x7fe + 4, "pg_catalog", "numeric(10,-2)", None),
            ("numeric".into(), None, Some(10), Some(-2))
        );
        // User-defined enum keeps its schema, even when named like a built-in.
        assert_eq!(
            pg_structured_type("address_kind", -1, "public", "public.address_kind", None),
            ("address_kind".into(), Some("public".into()), None, None)
        );
        assert_eq!(
            pg_structured_type("text", -1, "public", "public.text", None),
            ("text".into(), Some("public".into()), None, None)
        );
        // Interval qualifiers/precision survive via the server spelling.
        assert_eq!(
            pg_structured_type("interval", 470286338, "pg_catalog", "interval day to second(2)", None),
            ("interval day to second(2)".into(), None, None, None)
        );
        // Arrays of user types are schema-qualified regardless of search_path.
        assert_eq!(
            pg_structured_type("_address_kind", -1, "public", "address_kind[]", Some(("address_kind", "public"))),
            ("\"public\".\"address_kind\"[]".into(), None, None, None)
        );
        assert_eq!(
            pg_structured_type("_int8", -1, "pg_catalog", "bigint[]", Some(("int8", "pg_catalog"))),
            ("bigint[]".into(), None, None, None)
        );
        assert_eq!(pg_fk_action("c", &[]), Some("CASCADE".into()));
        assert_eq!(pg_fk_action("a", &[]), Some("NO ACTION".into()));
        assert_eq!(pg_fk_action("x", &[]), None);
        assert_eq!(
            pg_fk_action("n", &["author_id".into()]),
            Some("SET NULL (author_id)".into())
        );
        assert_eq!(
            pg_fk_action("n", &["Author ID".into()]),
            Some("SET NULL (\"Author ID\")".into())
        );
        // User-defined type named like a built-in keeps its schema.
        assert_eq!(
            pg_structured_type("interval", -1, "public", "public.interval", None),
            ("interval".into(), Some("public".into()), None, None)
        );
        // Typmod decoding is for system types only: no precision on user types.
        assert_eq!(
            pg_structured_type("timestamp", -1, "public", "public.timestamp", None),
            ("timestamp".into(), Some("public".into()), None, None)
        );
    }

    #[test]
    fn decodes_pg_simple_query_types_without_losing_values() {
        assert_eq!(
            pg_simple_cell(Some("2026-01-15 08:30:00+00"), Some("timestamp with time zone")),
            CellValue::Text("2026-01-15 08:30:00+00".to_owned())
        );
        assert_eq!(
            pg_simple_cell(Some("12345.67"), Some("numeric(10,2)")),
            CellValue::Text("12345.67".to_owned())
        );
        assert_eq!(
            pg_simple_cell(Some("t"), Some("boolean")),
            CellValue::Bool(true)
        );
        assert_eq!(
            pg_simple_cell(Some("42"), Some("bigint")),
            CellValue::Int(42)
        );
        assert_eq!(
            pg_simple_cell(Some(r#"{"a":1}"#), Some("jsonb")),
            CellValue::Json(r#"{"a":1}"#.to_owned())
        );
        assert_eq!(
            pg_simple_cell(Some("\\xdeadbeef"), Some("bytea")),
            CellValue::Bytes(vec![0xde, 0xad, 0xbe, 0xef])
        );
        assert_eq!(pg_simple_cell(None, Some("timestamptz")), CellValue::Null);
    }

    #[tokio::test]
    #[ignore = "requires Docker PostgreSQL instance from docker-compose.yml on localhost:15432"]
    async fn live_postgres_integration() {
        let mut cfg = ConnectionConfig::new("Docker PG", Dialect::Postgres);
        cfg.host = "127.0.0.1".into();
        cfg.port = 15432;
        cfg.username = "navidog".into();
        cfg.database = Some("navidog_test".into());
        let session = PostgresDriver
            .connect(
                &cfg,
                &ConnectSecrets {
                    db_password: Some("navidog_password".into()),
                    ssh_secret: None,
                },
            )
            .await
            .unwrap();
        assert!(session.ping().await.is_ok());
        let schemas = session.list_schemas(Some("navidog_test")).await.unwrap();
        assert!(schemas.iter().any(|s| s.name == "public"));

        // Verify database isolation and rich PostgreSQL type decoding via simple_query.
        session
            .execute_sql(
                Some("navidog_test"),
                "DROP TABLE IF EXISTS public.navidog_it; \
                 CREATE TABLE public.navidog_it (\
                   id SERIAL PRIMARY KEY, \
                   name TEXT NOT NULL, \
                   amount NUMERIC(10,2) NOT NULL, \
                   created_at TIMESTAMPTZ NOT NULL DEFAULT '2026-01-15 08:30:00+00', \
                   ref_id UUID NOT NULL DEFAULT 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', \
                   client_ip INET NOT NULL DEFAULT '192.168.1.10', \
                   dob DATE NOT NULL DEFAULT '2000-05-01', \
                   span INTERVAL NOT NULL DEFAULT '2 days 03:00:00', \
                   tags TEXT[] NOT NULL DEFAULT ARRAY['vip','beta'], \
                   meta JSONB NOT NULL DEFAULT '{\"k\":1}'::jsonb, \
                   raw BYTEA NOT NULL DEFAULT '\\xdeadbeef'::bytea\
                 ); \
                 INSERT INTO public.navidog_it (name, amount) VALUES ('alpha', 19.95), ('beta', 0.50);",
            )
            .await
            .unwrap();

        let pg_tables = session
            .list_objects(Some("postgres"), Some("public"), ObjectKind::Table)
            .await
            .unwrap();
        assert!(
            !pg_tables.iter().any(|t| t.name == "navidog_it"),
            "postgres database must not show tables from navidog_test"
        );

        let meta = session
            .describe_table(Some("navidog_test"), Some("public"), "navidog_it")
            .await
            .unwrap();
        assert_eq!(meta.columns.len(), 11);
        assert_eq!(meta.database.as_deref(), Some("navidog_test"));

        let page = session
            .read_page(&TableReadRequest {
                database: Some("navidog_test".into()),
                schema: Some("public".into()),
                table: "navidog_it".into(),
                page: 0,
                page_size: 10,
                raw_where: None,
                filters: vec![],
                filter_combinator: navidog_db::FilterCombinator::And,
                sorts: vec![],
            })
            .await
            .unwrap();
        assert_eq!(page.rows.len(), 2);
        assert_eq!(page.rows[0][2], CellValue::Text("19.95".into()));
        assert!(matches!(&page.rows[0][3], CellValue::Text(ts) if ts.contains("2026-01-15")));
        assert_eq!(
            page.rows[0][4],
            CellValue::Text("a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11".into())
        );
        assert_eq!(page.rows[0][5], CellValue::Text("192.168.1.10".into()));
        assert_eq!(page.rows[0][6], CellValue::Text("2000-05-01".into()));
        assert!(matches!(&page.rows[0][7], CellValue::Text(s) if s.contains("2 days")));
        assert_eq!(page.rows[0][8], CellValue::Text("{vip,beta}".into()));
        assert_eq!(page.rows[0][9], CellValue::Json("{\"k\": 1}".into()));
        assert_eq!(page.rows[0][10], CellValue::Bytes(vec![0xde, 0xad, 0xbe, 0xef]));

        let maint = session
            .maintain_table(
                Some("navidog_test"),
                Some("public"),
                "navidog_it",
                MaintenanceAction::Analyze,
            )
            .await
            .unwrap();
        assert!(maint.succeeded);
        session
            .drop_object(
                Some("navidog_test"),
                Some("public"),
                ObjectKind::Table,
                "navidog_it",
            )
            .await
            .unwrap();
    }

    #[tokio::test]
    #[ignore = "requires Docker PostgreSQL instance from docker-compose.yml on localhost:15432"]
    async fn live_pg_dump_style_ddl_for_addresses_shape() {
        let mut cfg = ConnectionConfig::new("Docker PG", Dialect::Postgres);
        cfg.host = "127.0.0.1".into();
        cfg.port = 15432;
        cfg.username = "navidog".into();
        cfg.database = Some("navidog_test".into());
        let session = PostgresDriver
            .connect(
                &cfg,
                &ConnectSecrets {
                    db_password: Some("navidog_password".into()),
                    ssh_secret: None,
                },
            )
            .await
            .unwrap();

        session
            .execute_sql(
                Some("navidog_test"),
                "DROP TABLE IF EXISTS public.navidog_addr_it; \
                 DROP TABLE IF EXISTS public.navidog_fops_it; \
                 DROP TABLE IF EXISTS public.navidog_parents_it; \
                 DROP TABLE IF EXISTS public.navidog_users_it; \
                 DROP TYPE IF EXISTS public.navidog_addr_kind_it; \
                 CREATE TYPE public.navidog_addr_kind_it AS ENUM ('shipping', 'billing'); \
                 CREATE TABLE public.navidog_users_it (user_id bigint PRIMARY KEY); \
                 CREATE TABLE public.navidog_addr_it (\
                   address_id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, \
                   user_id bigint NOT NULL REFERENCES public.navidog_users_it(user_id) ON DELETE CASCADE, \
                   address_type public.navidog_addr_kind_it NOT NULL DEFAULT 'shipping', \
                   recipient varchar(120) NOT NULL, \
                   city varchar(100), \
                   country_code char(2) NOT NULL, \
                   latitude float8, \
                   is_default bool NOT NULL DEFAULT false, \
                   created_at timestamptz NOT NULL DEFAULT now()\
                 ); \
                 CREATE TABLE public.navidog_parents_it (tenant_id bigint NOT NULL, author_id bigint NOT NULL, PRIMARY KEY (tenant_id, author_id)); \
                 CREATE TABLE public.navidog_fops_it (\
                   id bigint PRIMARY KEY, tenant_id bigint NOT NULL, author_id bigint, \
                   FOREIGN KEY (tenant_id, author_id) REFERENCES public.navidog_parents_it(tenant_id, author_id) ON DELETE SET NULL (author_id)\
                 ); \
                 COMMENT ON COLUMN public.navidog_addr_it.country_code IS 'ISO 3166-1 alpha-2 country code.'; \
                 CREATE UNIQUE INDEX navidog_addr_uq ON public.navidog_addr_it(recipient) INCLUDE (city);",
            )
            .await
            .unwrap();

        let meta = session
            .describe_table(Some("navidog_test"), Some("public"), "navidog_addr_it")
            .await
            .unwrap();
        let by_name = |n: &str| meta.columns.iter().find(|c| c.name == n).unwrap();
        assert_eq!(by_name("address_id").type_base, "int8");
        assert_eq!(by_name("address_id").identity_kind.as_deref(), Some("by default"));
        assert_eq!(
            (by_name("recipient").type_base.as_str(), by_name("recipient").type_length),
            ("varchar", Some(120))
        );
        assert_eq!(
            (by_name("country_code").type_base.as_str(), by_name("country_code").type_length),
            ("char", Some(2))
        );
        assert_eq!(by_name("latitude").type_base, "float8");
        assert_eq!(by_name("is_default").type_base, "bool");
        assert_eq!(
            (by_name("created_at").type_base.as_str(), by_name("created_at").type_length),
            ("timestamptz", Some(6))
        );
        let kind = by_name("address_type");
        assert_eq!(kind.type_base, "navidog_addr_kind_it");
        assert_eq!(kind.type_schema.as_deref(), Some("public"));
        assert_eq!(meta.primary_key_name.as_deref(), Some("navidog_addr_it_pkey"));
        assert_eq!(meta.foreign_keys.len(), 1);
        assert_eq!(meta.foreign_keys[0].on_delete.as_deref(), Some("CASCADE"));
        let uq = meta
            .indexes
            .iter()
            .find(|i| i.name == "navidog_addr_uq")
            .expect("unique INCLUDE index described");
        assert_eq!(uq.columns, vec!["recipient".to_string()]);
        assert_eq!(uq.include_columns, vec!["city".to_string()]);
        assert_eq!(meta.foreign_keys[0].on_update.as_deref(), Some("NO ACTION"));

        let ddl = session
            .object_ddl(
                Some("navidog_test"),
                Some("public"),
                ObjectKind::Table,
                "navidog_addr_it",
            )
            .await
            .unwrap();
        assert!(ddl.contains("\"address_id\" int8 GENERATED BY DEFAULT AS IDENTITY NOT NULL"), "{ddl}");
        assert!(ddl.contains("\"recipient\" varchar(120) NOT NULL"), "{ddl}");
        assert!(ddl.contains("\"country_code\" char(2) NOT NULL"), "{ddl}");
        assert!(ddl.contains("\"address_type\" \"public\".\"navidog_addr_kind_it\" NOT NULL"), "{ddl}");
        assert!(ddl.contains("\"created_at\" timestamptz(6) NOT NULL DEFAULT now()"), "{ddl}");
        assert!(ddl.contains("CONSTRAINT \"navidog_addr_it_pkey\" PRIMARY KEY (\"address_id\")"), "{ddl}");
        assert!(ddl.contains("ON DELETE CASCADE"), "{ddl}");
        assert!(ddl.contains("CREATE UNIQUE INDEX \"navidog_addr_uq\" ON \"public\".\"navidog_addr_it\" (\"recipient\") INCLUDE (\"city\");"), "{ddl}");
        assert!(ddl.contains("COMMENT ON COLUMN \"public\".\"navidog_addr_it\".\"country_code\" IS 'ISO 3166-1 alpha-2 country code.';"), "{ddl}");

        // Round-trip through the shared generator: describe -> draft -> diff is a no-op.
        let plan = navidog_schema::diff_table_draft(
            Some(&meta),
            &navidog_schema::TableDraft::from_metadata(&meta),
        )
        .unwrap();
        assert!(plan.statements.is_empty(), "{:?}", plan.statements);

        // Composite FK: ON DELETE SET NULL (author_id) column list survives.
        let fops_meta = session
            .describe_table(Some("navidog_test"), Some("public"), "navidog_fops_it")
            .await
            .unwrap();
        assert_eq!(fops_meta.foreign_keys.len(), 1);
        assert_eq!(
            fops_meta.foreign_keys[0].on_delete.as_deref(),
            Some("SET NULL (author_id)")
        );
        let fops_ddl = session
            .object_ddl(
                Some("navidog_test"),
                Some("public"),
                ObjectKind::Table,
                "navidog_fops_it",
            )
            .await
            .unwrap();
        assert!(fops_ddl.contains("ON DELETE SET NULL (author_id)"), "{fops_ddl}");
        let fops_plan = navidog_schema::diff_table_draft(
            Some(&fops_meta),
            &navidog_schema::TableDraft::from_metadata(&fops_meta),
        )
        .unwrap();
        assert!(fops_plan.statements.is_empty(), "{:?}", fops_plan.statements);

        session
            .execute_sql(
                Some("navidog_test"),
                "DROP TABLE public.navidog_addr_it; DROP TABLE public.navidog_fops_it; DROP TABLE public.navidog_parents_it; DROP TABLE public.navidog_users_it; DROP TYPE public.navidog_addr_kind_it;",
            )
            .await
            .unwrap();
    }

    #[tokio::test]
    #[ignore = "requires Docker PostgreSQL instance from docker-compose.yml on localhost:15432"]
    async fn live_execute_sql_rejects_nested_generated_transaction() {
        let mut cfg = ConnectionConfig::new("Docker PG", Dialect::Postgres);
        cfg.host = "127.0.0.1".into();
        cfg.port = 15432;
        cfg.username = "navidog".into();
        cfg.database = Some("navidog_test".into());
        let session = PostgresDriver
            .connect(
                &cfg,
                &ConnectSecrets {
                    db_password: Some("navidog_password".into()),
                    ssh_secret: None,
                },
            )
            .await
            .unwrap();

        // User transaction claimed by a standalone BEGIN.
        session.execute_sql(Some("navidog_test"), "BEGIN;").await.unwrap();
        assert!(session.in_transaction(Some("navidog_test")).await);

        // A generated BEGIN...COMMIT script must be rejected whole, leaving
        // the user's transaction untouched (still active afterwards).
        let res = session
            .execute_sql(Some("navidog_test"), "BEGIN; SELECT 1; COMMIT;")
            .await;
        assert!(res.is_err(), "nested BEGIN script must be rejected: {res:?}");
        assert!(session.in_transaction(Some("navidog_test")).await);

        session.rollback_tx().await.unwrap();
        assert!(!session.in_transaction(Some("navidog_test")).await);
    }

    #[test]
    fn skips_speculative_prepare_for_ddl_and_tx_statements() {
        assert!(should_prepare_pg_statement("SELECT * FROM users"));
        assert!(should_prepare_pg_statement("(SELECT 1) UNION (SELECT 2)"));
        assert!(should_prepare_pg_statement("-- lead comment\nWITH cte AS (SELECT 1) SELECT * FROM cte"));
        assert!(should_prepare_pg_statement("/* block */ INSERT INTO t VALUES (1) RETURNING id"));
        assert!(!should_prepare_pg_statement("   -- only a comment\n"));
        assert!(!should_prepare_pg_statement("CREATE TABLE t (id INT)"));
        assert!(!should_prepare_pg_statement("-- tx\nBEGIN"));
        assert!(!should_prepare_pg_statement("SET search_path TO public"));
        assert!(!should_prepare_pg_statement("ALTER TABLE t ADD COLUMN x INT"));
        assert!(!should_prepare_pg_statement(
            "/* outer /* inner */ tail */ BEGIN"
        ));
        assert!(!should_prepare_pg_statement("ABORT;"));
    }

    #[test]
    fn classifies_pg_transaction_statements_with_nested_comments_savepoints_and_chaining() {
        assert_eq!(
            classify_pg_tx_stmt("/* outer /* inner */ tail */ BEGIN;"),
            PgTxAction::Begin
        );
        assert_eq!(
            classify_pg_tx_stmt("START TRANSACTION ISOLATION LEVEL SERIALIZABLE"),
            PgTxAction::Begin
        );
        assert_eq!(classify_pg_tx_stmt("COMMIT;"), PgTxAction::End);
        assert_eq!(classify_pg_tx_stmt("END WORK;"), PgTxAction::End);
        assert_eq!(classify_pg_tx_stmt("ABORT;"), PgTxAction::End);
        assert_eq!(classify_pg_tx_stmt("COMMIT AND NO CHAIN;"), PgTxAction::End);
        assert_eq!(
            classify_pg_tx_stmt("COMMIT /* chained */ AND CHAIN;"),
            PgTxAction::Begin
        );
        assert_eq!(
            classify_pg_tx_stmt("ROLLBACK TRANSACTION AND CHAIN;"),
            PgTxAction::Begin
        );
        assert_eq!(
            classify_pg_tx_stmt("ABORT AND CHAIN;"),
            PgTxAction::Begin
        );
        assert_eq!(
            classify_pg_tx_stmt("ROLLBACK\n  TO SAVEPOINT sp1;"),
            PgTxAction::None
        );
        assert_eq!(
            classify_pg_tx_stmt("ROLLBACK WORK /* keep tx */\n TO sp1;"),
            PgTxAction::None
        );
        assert_eq!(
            classify_pg_tx_stmt("COMMIT PREPARED 'tx_1';"),
            PgTxAction::None
        );
        assert_eq!(
            classify_pg_tx_stmt("ROLLBACK PREPARED 'tx_1';"),
            PgTxAction::None
        );
    }

    #[test]
    fn formats_pg_column_collations_preserving_custom_namespaces() {
        assert_eq!(format_pg_column_collation(Some("pg_catalog"), Some("default")), None);
        assert_eq!(
            format_pg_column_collation(Some("pg_catalog"), Some("en_US.utf8")),
            Some("en_US.utf8".into())
        );
        assert_eq!(
            format_pg_column_collation(Some("private"), Some("casefold")),
            Some("\"private\".\"casefold\"".into())
        );
        assert_eq!(
            format_pg_column_collation(Some("my.ns"), Some("my\"coll")),
            Some("\"my.ns\".\"my\"\"coll\"".into())
        );
    }
}
