//! UI-free core domain models, JSON persistence, URI parser, single-key encrypted secret vault,
//! and SQL execution history / snippet storage for Navidog.

pub mod ai;
pub mod config;
pub mod credentials;
pub mod crypto;
pub mod history;
pub mod mcp;
pub mod queries;
pub mod uri;

pub use ai::{
    AI_GLOBAL_CONNECTION_ID, AiApprovalMode, AiChatMessage, AiChatRole, AiConversation,
    AiConversationSummary, AiMode, AiProfile, AiProviderKind, AiReasoningStep, AiSettingsConfig,
    AiStore, AiToolCallRecord, AiUsage, MAX_CONVERSATION_BYTES, ai_profile_secret_slot,
};
pub use config::{
    AiConnectionPolicy, ConfigStore, ConnectionConfig, ConnectionGroup, Dialect, RedisConfig,
    RedisConnectionMode, SafeMode, SshAuthMethod, SshConfig, SslConfig, SslMode, app_data_root,
};
pub use credentials::{CredentialKind, CredentialStore, KeyringStore, SecretVault, VaultStatus};
pub use crypto::{CryptoError, CryptoMode, Key, Secret};
pub use history::{SqlHistoryEntry, SqlSnippet};
pub use mcp::{
    DEFAULT_MCP_HTTP_HOST, DEFAULT_MCP_HTTP_PATH, DEFAULT_MCP_HTTP_PORT, DEFAULT_MCP_TIMEOUT_SECS,
    MAX_MCP_TIMEOUT_SECS, MCP_HTTP_TOKEN_SECRET_SLOT, McpConnectionAccess, McpConnectionRule,
    McpDatabaseAccess, McpHttpConfig, McpPermissionLevel, McpPolicy,
};
pub use queries::{QueryStore, SavedQueryFile};
pub use uri::parse_connection_uri;
