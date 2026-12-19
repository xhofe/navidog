use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Structured domain error with stable machine-readable error codes shared by MCP and CLI.
#[derive(Debug, Clone, Error, Serialize, Deserialize)]
#[error("{code}: {message}")]
pub struct McpAppError {
    pub code: String,
    pub message: String,
}

impl McpAppError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }

    pub fn connection_store(message: impl Into<String>) -> Self {
        Self::new("CONNECTION_STORE_ERROR", message)
    }

    pub fn connection_not_found(target: &str) -> Self {
        Self::new(
            "CONNECTION_NOT_FOUND",
            format!("connection '{target}' not found or not accessible under current policy"),
        )
    }

    pub fn vault_locked() -> Self {
        Self::new(
            "VAULT_LOCKED",
            "credential vault is locked by a master password; set NAVIDOG_MASTER_PASSWORD or unlock interactively",
        )
    }

    pub fn sql_blocked(message: impl Into<String>) -> Self {
        Self::new("SQL_BLOCKED", message)
    }

    pub fn database_out_of_scope(db: &str) -> Self {
        Self::new(
            "DATABASE_OUT_OF_SCOPE",
            format!("database '{db}' is not allowed under the current MCP/CLI policy"),
        )
    }

    pub fn tool_disabled(tool: &str) -> Self {
        Self::new(
            "TOOL_DISABLED",
            format!("MCP tool '{tool}' is disabled by policy"),
        )
    }

    pub fn session_not_found(session_id: &str) -> Self {
        Self::new(
            "SESSION_NOT_FOUND",
            format!("stateful session '{session_id}' not found, closed, or expired"),
        )
    }

    pub fn session_limit_reached(limit: usize) -> Self {
        Self::new(
            "SESSION_LIMIT_REACHED",
            format!("maximum concurrent stateful sessions ({limit}) reached; close an existing session first"),
        )
    }

    pub fn transaction_unsupported(message: impl Into<String>) -> Self {
        Self::new("TRANSACTION_UNSUPPORTED", message)
    }

    pub fn transaction_state_unknown(message: impl Into<String>) -> Self {
        Self::new("TRANSACTION_STATE_UNKNOWN", message)
    }

    pub fn invalid_argument(message: impl Into<String>) -> Self {
        Self::new("INVALID_ARGUMENT", message)
    }

    pub fn timeout(message: impl Into<String>) -> Self {
        Self::new("TIMEOUT", message)
    }

    pub fn runtime(message: impl Into<String>) -> Self {
        Self::new("ERROR", message)
    }
}

impl From<anyhow::Error> for McpAppError {
    fn from(err: anyhow::Error) -> Self {
        Self::runtime(err.to_string())
    }
}

pub type AppResult<T> = Result<T, McpAppError>;
