use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// SecretVault slot storing the generated Streamable HTTP MCP Bearer Token.
pub const MCP_HTTP_TOKEN_SECRET_SLOT: &str = "mcp:http_bearer_token";

/// Default per-query timeout in seconds for MCP and CLI execution.
pub const DEFAULT_MCP_TIMEOUT_SECS: u32 = 30;
/// Maximum allowed per-query timeout in seconds.
pub const MAX_MCP_TIMEOUT_SECS: u32 = 3600;
/// Default loopback bind address for the Streamable HTTP MCP server.
pub const DEFAULT_MCP_HTTP_HOST: &str = "127.0.0.1";
/// Default TCP port for the Streamable HTTP MCP server.
pub const DEFAULT_MCP_HTTP_PORT: u16 = 5277;
/// Default HTTP route path for the Streamable HTTP MCP server.
pub const DEFAULT_MCP_HTTP_PATH: &str = "/mcp";

/// Three-tier permission level shared by MCP and CLI central policy.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::PropEnum))]
#[serde(rename_all = "kebab-case")]
pub enum McpPermissionLevel {
    /// Metadata discovery and read-only SQL queries only.
    #[default]
    #[cfg_attr(feature = "nsh", prop(rename = "read-only"))]
    ReadOnly,
    /// Read-only plus bounded DML writes (`INSERT`, filtered `UPDATE`/`DELETE`) and non-destructive connection updates.
    Write,
    /// Read/Write plus DDL, destructive SQL (`DROP`, `TRUNCATE`, unfiltered writes), and connection deletion.
    Full,
}

impl McpPermissionLevel {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::ReadOnly => "read-only",
            Self::Write => "write",
            Self::Full => "full",
        }
    }
}

/// Top-level connection visibility mode for MCP / CLI.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::PropEnum))]
#[serde(rename_all = "kebab-case")]
pub enum McpConnectionAccess {
    /// Expose all saved connections (including future connections).
    #[default]
    All,
    /// Expose only connections listed in `selected_connection_ids`.
    Selected,
}

/// Per-connection database visibility mode.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::PropEnum))]
#[serde(rename_all = "kebab-case")]
pub enum McpDatabaseAccess {
    /// Allow all databases reachable by the connection.
    #[default]
    All,
    /// Allow only databases listed in `selected_databases`.
    Selected,
    /// Block all database access on this connection.
    None,
}

/// Per-connection permission and database scope override inside `mcp.json`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct McpConnectionRule {
    /// Optional permission override; `None` inherits `McpPolicy::global_permission`.
    #[serde(default)]
    pub permission: Option<McpPermissionLevel>,
    /// Database visibility mode on this connection.
    #[serde(default)]
    pub database_access: McpDatabaseAccess,
    /// Allowed database names when `database_access == Selected`.
    #[serde(default)]
    pub selected_databases: Vec<String>,
    /// Per-database permission overrides (keyed by exact database name).
    #[serde(default)]
    pub database_permissions: BTreeMap<String, McpPermissionLevel>,
}

/// Configuration for the Streamable HTTP MCP transport.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct McpHttpConfig {
    /// Whether the Desktop-hosted Streamable HTTP MCP server is enabled.
    #[serde(default)]
    pub enabled: bool,
    /// Interface IP/host to bind (defaults to `127.0.0.1`).
    #[serde(default = "default_http_host")]
    pub bind_host: String,
    /// TCP port to listen on (defaults to `5277`).
    #[serde(default = "default_http_port")]
    pub port: u16,
    /// Route path (defaults to `/mcp`).
    #[serde(default = "default_http_path")]
    pub path: String,
    /// Must be true to bind non-loopback interfaces; requires explicit `allowed_hosts`.
    #[serde(default)]
    pub allow_remote: bool,
    /// Allowed HTTP `Host` header authorities (e.g. `192.168.1.10:5277`).
    #[serde(default)]
    pub allowed_hosts: Vec<String>,
    /// Allowed HTTP `Origin` headers for browser-based MCP clients.
    #[serde(default)]
    pub allowed_origins: Vec<String>,
}

fn default_http_host() -> String {
    DEFAULT_MCP_HTTP_HOST.to_owned()
}

fn default_http_port() -> u16 {
    DEFAULT_MCP_HTTP_PORT
}

fn default_http_path() -> String {
    DEFAULT_MCP_HTTP_PATH.to_owned()
}

fn default_timeout_secs() -> u32 {
    DEFAULT_MCP_TIMEOUT_SECS
}

impl Default for McpHttpConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            bind_host: default_http_host(),
            port: default_http_port(),
            path: default_http_path(),
            allow_remote: false,
            allowed_hosts: Vec::new(),
            allowed_origins: Vec::new(),
        }
    }
}

impl McpHttpConfig {
    /// Returns a normalized path always starting with `/`.
    pub fn normalized_path(&self) -> String {
        let trimmed = self.path.trim();
        if trimmed.is_empty() {
            return DEFAULT_MCP_HTTP_PATH.to_owned();
        }
        if trimmed.starts_with('/') {
            trimmed.to_owned()
        } else {
            format!("/{trimmed}")
        }
    }

    /// Returns true if `bind_host` resolves to a loopback interface.
    pub fn is_loopback_bind(&self) -> bool {
        let host = self.bind_host.trim().trim_matches(|c| c == '[' || c == ']');
        if host.eq_ignore_ascii_case("localhost") {
            return true;
        }
        host.parse::<std::net::IpAddr>()
            .map(|ip| ip.is_loopback())
            .unwrap_or(false)
    }
}

/// Central MCP and CLI access/permission policy stored in `<data_dir>/mcp.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct McpPolicy {
    /// Global default permission level (`read-only` by default).
    #[serde(default)]
    pub global_permission: McpPermissionLevel,
    /// Whether all connections or only selected connections are visible.
    #[serde(default)]
    pub connection_access: McpConnectionAccess,
    /// Visible connection IDs when `connection_access == Selected`.
    #[serde(default)]
    pub selected_connection_ids: Vec<String>,
    /// Per-connection permission and database scope overrides (keyed by connection ID).
    #[serde(default)]
    pub connection_rules: BTreeMap<String, McpConnectionRule>,
    /// Built-in MCP tool names explicitly disabled by the user.
    #[serde(default)]
    pub disabled_tools: Vec<String>,
    /// Optional explicit allowlist of MCP tool names; when `Some`, only listed tools are enabled.
    #[serde(default)]
    pub tool_allowlist: Option<Vec<String>>,
    /// Default SQL execution timeout in seconds (clamped to `1..=3600`).
    #[serde(default = "default_timeout_secs")]
    pub default_timeout_secs: u32,
    /// Streamable HTTP MCP transport configuration.
    #[serde(default)]
    pub http: McpHttpConfig,
}

impl Default for McpPolicy {
    fn default() -> Self {
        Self {
            global_permission: McpPermissionLevel::ReadOnly,
            connection_access: McpConnectionAccess::All,
            selected_connection_ids: Vec::new(),
            connection_rules: BTreeMap::new(),
            disabled_tools: Vec::new(),
            tool_allowlist: None,
            default_timeout_secs: DEFAULT_MCP_TIMEOUT_SECS,
            http: McpHttpConfig::default(),
        }
    }
}

impl McpPolicy {
    /// Returns the default query timeout clamped to `1..=3600` seconds.
    pub fn effective_timeout_secs(&self) -> u64 {
        u64::from(self.default_timeout_secs.clamp(1, MAX_MCP_TIMEOUT_SECS))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ConfigStore;
    use std::fs;
    use uuid::Uuid;

    #[test]
    fn default_policy_is_all_connections_read_only() {
        let policy = McpPolicy::default();
        assert_eq!(policy.global_permission, McpPermissionLevel::ReadOnly);
        assert_eq!(policy.connection_access, McpConnectionAccess::All);
        assert_eq!(policy.effective_timeout_secs(), 30);
        assert!(!policy.http.enabled);
        assert_eq!(policy.http.bind_host, "127.0.0.1");
        assert_eq!(policy.http.port, 5277);
        assert_eq!(policy.http.normalized_path(), "/mcp");
        assert!(policy.http.is_loopback_bind());
    }

    #[test]
    fn mcp_policy_roundtrips_through_config_store() {
        let dir = std::env::temp_dir().join(format!("navidog-mcp-policy-{}", Uuid::new_v4()));
        let store = ConfigStore::new(&dir);

        // Missing file yields defaults.
        assert_eq!(store.load_mcp_policy().unwrap(), McpPolicy::default());

        let mut policy = McpPolicy {
            global_permission: McpPermissionLevel::Write,
            connection_access: McpConnectionAccess::Selected,
            selected_connection_ids: vec!["conn-1".into()],
            disabled_tools: vec!["navidog_remove_connection".into()],
            default_timeout_secs: 45,
            ..McpPolicy::default()
        };
        policy.connection_rules.insert(
            "conn-1".into(),
            McpConnectionRule {
                permission: Some(McpPermissionLevel::Full),
                database_access: McpDatabaseAccess::Selected,
                selected_databases: vec!["analytics".into()],
                database_permissions: BTreeMap::from([(
                    "analytics".into(),
                    McpPermissionLevel::ReadOnly,
                )]),
            },
        );
        policy.http.enabled = true;
        policy.http.port = 5226;

        store.save_mcp_policy(&policy).unwrap();
        let loaded = store.load_mcp_policy().unwrap();
        assert_eq!(loaded, policy);

        let _ = fs::remove_dir_all(dir);
    }
}
