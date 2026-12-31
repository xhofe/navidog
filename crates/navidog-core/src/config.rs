use std::collections::BTreeMap;
use std::fs;
use std::sync::atomic::{AtomicU64, Ordering};

static TMP_WRITE_SEQ: AtomicU64 = AtomicU64::new(1);

fn unique_tmp_path(dir: &Path, filename: &str) -> PathBuf {
    let seq = TMP_WRITE_SEQ.fetch_add(1, Ordering::Relaxed);
    dir.join(format!(".{filename}.{}.{seq}.tmp", std::process::id()))
}

use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::history::{SqlHistoryEntry, SqlSnippet};

/// Supported database dialects.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::PropEnum))]
#[serde(rename_all = "lowercase")]
pub enum Dialect {
    #[cfg_attr(feature = "nsh", prop(rename = "mysql"))]
    MySql,
    #[cfg_attr(feature = "nsh", prop(rename = "mariadb"))]
    MariaDb,
    #[cfg_attr(feature = "nsh", prop(rename = "postgres"))]
    Postgres,
    #[cfg_attr(feature = "nsh", prop(rename = "sqlite"))]
    Sqlite,
    Redis,
}

impl Dialect {
    pub fn default_port(self) -> u16 {
        match self {
            Dialect::MySql | Dialect::MariaDb => 3306,
            Dialect::Postgres => 5432,
            Dialect::Sqlite => 0,
            Dialect::Redis => 6379,
        }
    }

    pub fn display_name(self) -> &'static str {
        match self {
            Dialect::MySql => "MySQL",
            Dialect::MariaDb => "MariaDB",
            Dialect::Postgres => "PostgreSQL",
            Dialect::Sqlite => "SQLite",
            Dialect::Redis => "Redis",
        }
    }

    pub fn is_file_based(self) -> bool {
        matches!(self, Dialect::Sqlite)
    }

    pub fn is_redis(self) -> bool {
        matches!(self, Dialect::Redis)
    }

    pub fn is_relational(self) -> bool {
        !self.is_redis()
    }
}

/// Redis deployment topology mode.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::PropEnum))]
#[serde(rename_all = "lowercase")]
pub enum RedisConnectionMode {
    #[default]
    Standalone,
    Sentinel,
    Cluster,
}

fn default_redis_key_separator() -> String {
    ":".to_owned()
}

/// Redis-specific connection options.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct RedisConfig {
    #[serde(default)]
    pub mode: RedisConnectionMode,
    #[serde(default)]
    pub db: u32,
    #[serde(default)]
    pub sentinel_master_name: Option<String>,
    #[serde(default)]
    pub nodes: Vec<String>,
    #[serde(default = "default_redis_key_separator")]
    pub key_separator: String,
}

impl Default for RedisConfig {
    fn default() -> Self {
        Self {
            mode: RedisConnectionMode::Standalone,
            db: 0,
            sentinel_master_name: None,
            nodes: Vec::new(),
            key_separator: default_redis_key_separator(),
        }
    }
}

/// SSL verification mode for MySQL/PostgreSQL connections.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::PropEnum))]
#[serde(rename_all = "kebab-case")]
pub enum SslMode {
    #[default]
    Disable,
    Prefer,
    Require,
    #[cfg_attr(feature = "nsh", prop(rename = "verify-ca"))]
    VerifyCa,
    #[cfg_attr(feature = "nsh", prop(rename = "verify-full"))]
    VerifyFull,
}

/// TLS / SSL configuration for a connection.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct SslConfig {
    pub enabled: bool,
    pub mode: SslMode,
    pub ca_cert_path: Option<String>,
    pub client_cert_path: Option<String>,
    pub client_key_path: Option<String>,
}

/// SSH tunnel authentication strategy.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::PropEnum))]
#[serde(rename_all = "camelCase")]
pub enum SshAuthMethod {
    #[default]
    #[cfg_attr(feature = "nsh", prop(rename = "password"))]
    Password,
    #[cfg_attr(feature = "nsh", prop(rename = "privateKey"))]
    PrivateKey,
}

/// SSH tunnel configuration for reaching remote databases through a bastion host.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct SshConfig {
    pub enabled: bool,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub auth_method: SshAuthMethod,
    pub private_key_path: Option<String>,
    pub save_secret: bool,
}

/// Per-connection AI assistant access & data privacy policy.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::PropEnum))]
#[serde(rename_all = "kebab-case")]
pub enum AiConnectionPolicy {
    /// Full AI access (schema metadata + bounded query execution per approval mode).
    #[default]
    Full,
    /// Schema/DDL/EXPLAIN only; row data is never sent to the LLM and execute_query is blocked.
    #[cfg_attr(feature = "nsh", prop(rename = "metadata-only"))]
    MetadataOnly,
    /// AI assistant is completely disabled for this connection.
    Disabled,
}

/// TablePlus-style interactive query protection level for desktop UI operations.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::PropEnum))]
#[serde(rename_all = "lowercase")]
pub enum SafeMode {
    /// Silent Mode — send queries to the server without any warnings.
    #[default]
    #[serde(alias = "off")]
    Silent,
    /// Alert Mode 1 — warn before sending any query to the server.
    Alert1,
    /// Alert Mode 2 — warn before sending queries except SELECT/EXPLAIN/SHOW.
    #[serde(alias = "confirm")]
    Alert2,
    /// Safe Mode 1 — require explicit confirmation before sending any query.
    Safe1,
    /// Safe Mode 2 — require explicit confirmation except SELECT/EXPLAIN/SHOW.
    #[serde(alias = "strict")]
    Safe2,
}

/// Saved connection metadata (secrets live in OS keyring, never in JSON).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct ConnectionConfig {
    pub id: String,
    pub name: String,
    pub dialect: Dialect,
    pub group_id: Option<String>,
    pub color: Option<String>,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub database: Option<String>,
    pub sqlite_path: Option<String>,
    pub save_password: bool,
    pub connect_timeout_secs: u32,
    pub read_timeout_secs: u32,
    pub charset: Option<String>,
    #[serde(default)]
    pub extra_params: BTreeMap<String, String>,
    #[serde(default)]
    pub ssl: SslConfig,
    #[serde(default)]
    pub ssh: SshConfig,
    pub notes: Option<String>,
    #[serde(default)]
    #[cfg_attr(feature = "nsh", prop(default))]
    pub ai_policy: AiConnectionPolicy,
    #[serde(default)]
    pub ai_rules: Option<String>,
    /// Hard read-only protection enforced by CLI and MCP regardless of policy overrides.
    #[serde(default)]
    #[cfg_attr(feature = "nsh", prop(default))]
    pub read_only: bool,
    /// Production environment marker blocking CLI/MCP writes and DDL unconditionally.
    #[serde(default)]
    #[cfg_attr(feature = "nsh", prop(default))]
    pub is_production: bool,
    /// Interactive write confirmation level in the desktop workbench (TablePlus Safe Mode).
    #[serde(default)]
    #[cfg_attr(feature = "nsh", prop(default))]
    pub safe_mode: SafeMode,
    /// Redis-specific topology, database index, and key-tree options.
    #[serde(default)]
    #[cfg_attr(feature = "nsh", prop(default))]
    pub redis: RedisConfig,
}

impl ConnectionConfig {
    pub fn new(name: impl Into<String>, dialect: Dialect) -> Self {
        Self {
            id: Uuid::new_v4().to_string(),
            name: name.into(),
            dialect,
            group_id: None,
            color: None,
            host: if dialect.is_file_based() {
                String::new()
            } else {
                "127.0.0.1".to_owned()
            },
            port: dialect.default_port(),
            username: match dialect {
                Dialect::MySql | Dialect::MariaDb => "root".to_owned(),
                Dialect::Postgres => "postgres".to_owned(),
                Dialect::Sqlite | Dialect::Redis => String::new(),
            },
            database: match dialect {
                Dialect::Postgres => Some("postgres".to_owned()),
                Dialect::Redis => Some("0".to_owned()),
                _ => None,
            },
            sqlite_path: None,
            save_password: true,
            connect_timeout_secs: 15,
            read_timeout_secs: 60,
            charset: match dialect {
                Dialect::MySql | Dialect::MariaDb => Some("utf8mb4".to_owned()),
                _ => None,
            },
            extra_params: BTreeMap::new(),
            ssl: SslConfig::default(),
            ssh: SshConfig {
                port: 22,
                save_secret: true,
                ..SshConfig::default()
            },
            notes: None,
            ai_policy: AiConnectionPolicy::Full,
            ai_rules: None,
            read_only: false,
            is_production: false,
            safe_mode: SafeMode::Silent,
            redis: RedisConfig::default(),
        }
    }
}

/// Logical folder grouping saved connections in the sidebar.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct ConnectionGroup {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub parent_id: Option<String>,
    #[serde(default)]
    #[cfg_attr(feature = "nsh", prop(default))]
    pub collapsed: bool,
}

impl ConnectionGroup {
    pub fn new(name: impl Into<String>) -> Self {
        Self {
            id: Uuid::new_v4().to_string(),
            name: name.into(),
            parent_id: None,
            collapsed: false,
        }
    }
}

/// Atomic JSON configuration store rooted in the application's data directory.
#[derive(Debug, Clone)]
pub struct ConfigStore {
    root: PathBuf,
}

impl ConfigStore {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    fn ensure_dir(&self) -> Result<()> {
        fs::create_dir_all(&self.root)
            .with_context(|| format!("failed to create config dir {}", self.root.display()))
    }

    fn read_json<T: for<'de> Deserialize<'de> + Default>(&self, file: &str) -> Result<T> {
        let path = self.root.join(file);
        if !path.exists() {
            return Ok(T::default());
        }
        let raw = fs::read_to_string(&path)
            .with_context(|| format!("failed to read {}", path.display()))?;
        let parsed = serde_json::from_str(&raw)
            .with_context(|| format!("failed to parse {}", path.display()))?;
        Ok(parsed)
    }

    fn write_json<T: Serialize>(&self, file: &str, value: &T) -> Result<()> {
        self.ensure_dir()?;
        let path = self.root.join(file);
        let tmp = unique_tmp_path(&self.root, file);
        let json = serde_json::to_string_pretty(value)?;
        fs::write(&tmp, json).with_context(|| format!("failed to write {}", tmp.display()))?;
        fs::rename(&tmp, &path).with_context(|| format!("failed to replace {}", path.display()))?;
        Ok(())
    }

    pub fn load_connections(&self) -> Result<Vec<ConnectionConfig>> {
        self.read_json("connections.json")
    }

    pub fn save_connections(&self, connections: &[ConnectionConfig]) -> Result<()> {
        self.write_json("connections.json", &connections)
    }

    pub fn upsert_connection(&self, config: ConnectionConfig) -> Result<Vec<ConnectionConfig>> {
        let mut items = self.load_connections()?;
        if let Some(existing) = items.iter_mut().find(|c| c.id == config.id) {
            *existing = config;
        } else {
            items.push(config);
        }
        self.save_connections(&items)?;
        Ok(items)
    }

    pub fn delete_connection(&self, id: &str) -> Result<Vec<ConnectionConfig>> {
        let mut items = self.load_connections()?;
        items.retain(|c| c.id != id);
        self.save_connections(&items)?;
        Ok(items)
    }

    pub fn load_groups(&self) -> Result<Vec<ConnectionGroup>> {
        self.read_json("groups.json")
    }

    pub fn save_groups(&self, groups: &[ConnectionGroup]) -> Result<()> {
        self.write_json("groups.json", &groups)
    }

    pub fn load_snippets(&self) -> Result<Vec<SqlSnippet>> {
        self.read_json("snippets.json")
    }

    pub fn save_snippets(&self, snippets: &[SqlSnippet]) -> Result<()> {
        self.write_json("snippets.json", &snippets)
    }

    fn write_json_compact<T: Serialize>(&self, filename: &str, value: &T) -> Result<()> {
        fs::create_dir_all(&self.root)?;
        let path = self.root.join(filename);
        let tmp = unique_tmp_path(&self.root, filename);
        let raw = serde_json::to_vec(value)?;
        fs::write(&tmp, raw)?;
        fs::rename(&tmp, &path)?;
        Ok(())
    }

    pub fn clear_history(&self) -> Result<()> {
        self.write_json_compact::<Vec<SqlHistoryEntry>>("sql_history.json", &Vec::new())
    }

    pub fn load_history(&self) -> Result<Vec<SqlHistoryEntry>> {
        let mut items: Vec<SqlHistoryEntry> = self.read_json("sql_history.json")?;
        for item in &mut items {
            if item.sql.len() > crate::history::MAX_HISTORY_SQL_BYTES {
                let sql = std::mem::take(&mut item.sql);
                item.sql = crate::history::truncate_history_sql(sql);
            }
        }
        Ok(items)
    }

    pub fn save_history(&self, items: &[SqlHistoryEntry]) -> Result<()> {
        self.write_json_compact("sql_history.json", &items)
    }

    pub fn append_history(&self, entry: SqlHistoryEntry, max_entries: usize) -> Result<()> {
        let mut items = self.load_history()?;
        items.insert(0, entry);
        if items.len() > max_entries {
            items.truncate(max_entries);
        }
        self.save_history(&items)
    }

    pub fn load_mcp_policy(&self) -> Result<crate::mcp::McpPolicy> {
        self.read_json("mcp.json")
    }

    pub fn save_mcp_policy(&self, policy: &crate::mcp::McpPolicy) -> Result<()> {
        self.write_json("mcp.json", policy)
    }
}

/// Resolves the canonical Navidog application data root directory.
///
/// Honors `NAVIDOG_DATA_DIR` when non-empty; otherwise falls back to the OS-standard
/// application data directory shared by Navidog Desktop, CLI, and MCP Server.
pub fn app_data_root() -> PathBuf {
    if let Ok(explicit) = std::env::var("NAVIDOG_DATA_DIR") {
        if !explicit.is_empty() {
            return PathBuf::from(explicit);
        }
    }
    #[cfg(target_os = "macos")]
    if let Some(home) = std::env::var_os("HOME") {
        return PathBuf::from(home)
            .join("Library")
            .join("Application Support")
            .join("Navidog");
    }
    #[cfg(target_os = "windows")]
    if let Some(appdata) = std::env::var_os("APPDATA") {
        return PathBuf::from(appdata).join("Navidog");
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Some(xdg) = std::env::var_os("XDG_DATA_HOME") {
            if !xdg.is_empty() {
                return PathBuf::from(xdg).join("navidog");
            }
        }
        if let Some(home) = std::env::var_os("HOME") {
            return PathBuf::from(home)
                .join(".local")
                .join("share")
                .join("navidog");
        }
    }
    std::env::temp_dir().join("navidog")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_store() -> ConfigStore {
        let dir = std::env::temp_dir().join(format!("navidog-core-test-{}", Uuid::new_v4()));
        ConfigStore::new(dir)
    }

    #[test]
    fn roundtrips_connections_and_groups() {
        let store = temp_store();
        let mut conn = ConnectionConfig::new("Local PG", Dialect::Postgres);
        conn.host = "localhost".into();
        conn.database = Some("app".into());

        let saved = store.upsert_connection(conn.clone()).unwrap();
        assert_eq!(saved.len(), 1);
        assert_eq!(saved[0].name, "Local PG");

        let loaded = store.load_connections().unwrap();
        assert_eq!(loaded, saved);

        let after_delete = store.delete_connection(&conn.id).unwrap();
        assert!(after_delete.is_empty());

        let _ = fs::remove_dir_all(store.root());
    }

    #[test]
    fn truncates_oversized_history_sql_and_roundtrips_compact_json() {
        use crate::history::MAX_HISTORY_SQL_BYTES;

        let store = temp_store();
        let huge = "SELECT 1; ".repeat(10_000);
        assert!(huge.len() > MAX_HISTORY_SQL_BYTES);
        let entry =
            SqlHistoryEntry::success("c1", "Local", None, Dialect::Sqlite, huge, 5, Some(1));
        assert!(entry.sql.len() <= MAX_HISTORY_SQL_BYTES);
        assert!(entry.sql.ends_with("-- [truncated]"));

        store.append_history(entry.clone(), 500).unwrap();
        let loaded = store.load_history().unwrap();
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[0].sql, entry.sql);

        // Legacy untruncated entries already on disk must also be bounded on load.
        let mut legacy = entry;
        legacy.sql = "SELECT 2; ".repeat(10_000);
        store.save_history(&[legacy]).unwrap();
        let bounded = store.load_history().unwrap();
        assert_eq!(bounded.len(), 1);
        assert!(bounded[0].sql.len() <= MAX_HISTORY_SQL_BYTES);
        assert!(bounded[0].sql.ends_with("-- [truncated]"));

        let _ = fs::remove_dir_all(store.root());
    }

    #[test]
    fn connection_config_defaults_read_only_and_production_to_false() {
        let legacy_json = serde_json::json!({
            "id": "legacy-1",
            "name": "Legacy",
            "dialect": "sqlite",
            "host": "",
            "port": 0,
            "username": "",
            "sqlitePath": "/tmp/a.db",
            "savePassword": true,
            "connectTimeoutSecs": 15,
            "readTimeoutSecs": 60
        });
        let conn: ConnectionConfig = serde_json::from_value(legacy_json).unwrap();
        assert!(!conn.read_only);
        assert!(!conn.is_production);
        assert_eq!(conn.redis.mode, RedisConnectionMode::Standalone);
        assert_eq!(conn.redis.db, 0);
        assert_eq!(conn.redis.key_separator, ":");
    }

    #[test]
    fn redis_connection_defaults() {
        let conn = ConnectionConfig::new("Cache", Dialect::Redis);
        assert_eq!(conn.port, 6379);
        assert!(conn.username.is_empty());
        assert_eq!(conn.database.as_deref(), Some("0"));
        assert!(conn.dialect.is_redis());
        assert!(!conn.dialect.is_relational());
    }

    #[test]
    fn concurrent_persistence_never_corrupts_connections_or_history() {
        let store = std::sync::Arc::new(temp_store());
        let mut handles = Vec::new();
        for tid in 0..8usize {
            let store = std::sync::Arc::clone(&store);
            handles.push(std::thread::spawn(move || {
                for iter in 0..10usize {
                    let conn = ConnectionConfig::new(format!("conn-{tid}-{iter}"), Dialect::Sqlite);
                    store.save_connections(&[conn]).unwrap();
                    let entry = SqlHistoryEntry::success(
                        format!("c-{tid}"),
                        format!("conn-{tid}"),
                        Some("main".into()),
                        Dialect::Sqlite,
                        format!("SELECT {tid} + {iter};"),
                        1,
                        Some(1),
                    );
                    store.save_history(&[entry]).unwrap();
                }
            }));
        }
        for handle in handles {
            handle.join().unwrap();
        }
        let loaded_conns = store.load_connections().unwrap();
        assert_eq!(loaded_conns.len(), 1);
        let loaded_hist = store.load_history().unwrap();
        assert_eq!(loaded_hist.len(), 1);
    }
}
