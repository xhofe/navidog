//! Streaming event protocol and request DTOs exchanged with the native bridge / UI.

use navidog_core::{AiApprovalMode, AiMode, AiUsage};
use navidog_sql::SqlRiskLevel;
use serde::{Deserialize, Serialize};

/// Explicit `@` mention attached to a user prompt.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct AiMentionInput {
    /// `"table"`, `"view"`, or `"query"`.
    #[cfg_attr(feature = "nsh", prop(ts = "\"table\" | \"view\" | \"query\""))]
    pub kind: String,
    pub label: String,
    #[serde(default)]
    pub schema: Option<String>,
    #[serde(default)]
    pub sql: Option<String>,
}

/// Request payload to run one AI turn (streaming response + optional Agent tool loop).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct AiTurnRequest {
    pub conversation_id: Option<String>,
    pub profile_id: Option<String>,
    pub model_override: Option<String>,
    pub mode: AiMode,
    pub approval_mode: AiApprovalMode,
    pub prompt: String,
    #[serde(default)]
    pub mentions: Vec<AiMentionInput>,
    #[serde(default)]
    pub connection_id: Option<String>,
    #[serde(default)]
    pub database: Option<String>,
    #[serde(default)]
    pub schema: Option<String>,
    #[serde(default)]
    pub active_sql: Option<String>,
    #[serde(default)]
    pub last_error: Option<String>,
    /// True when continuing after a `StepLimitReached` pause without adding a new user message.
    #[serde(default)]
    #[cfg_attr(feature = "nsh", prop(default))]
    pub continue_turn: bool,
}

/// Result of testing an AI profile's endpoint and credentials.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct AiTestResult {
    pub ok: bool,
    pub message: String,
    pub latency_ms: u64,
}

/// Incremental event streamed from Rust to the UI over `Callback<String>`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject), prop(tag = "type"))]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum AiStreamEvent {
    #[serde(rename_all = "camelCase")]
    ConversationStarted {
        conversation_id: String,
        title: String,
    },
    #[serde(rename_all = "camelCase")]
    TextDelta {
        delta: String,
    },
    #[serde(rename_all = "camelCase")]
    ReasoningDelta {
        delta: String,
    },
    #[serde(rename_all = "camelCase")]
    ToolStart {
        call_id: String,
        name: String,
        #[cfg_attr(feature = "nsh", prop(ts = "Record<string, unknown>"))]
        arguments: serde_json::Value,
        #[serde(default)]
        risk_level: Option<SqlRiskLevel>,
    },
    #[serde(rename_all = "camelCase")]
    ApprovalRequired {
        approval_id: String,
        call_id: String,
        tool_name: String,
        sql: String,
        risk_level: SqlRiskLevel,
        risk_reason: String,
        connection_id: String,
        #[serde(default)]
        database: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    ToolResult {
        call_id: String,
        name: String,
        #[serde(default)]
        output: Option<String>,
        #[serde(default)]
        error: Option<String>,
        #[serde(default)]
        approved: Option<bool>,
    },
    #[serde(rename_all = "camelCase")]
    StepLimitReached {
        conversation_id: String,
        steps_used: usize,
    },
    #[serde(rename_all = "camelCase")]
    Usage {
        usage: AiUsage,
    },
    #[serde(rename_all = "camelCase")]
    Done {
        conversation_id: String,
        cancelled: bool,
    },
    #[serde(rename_all = "camelCase")]
    Error {
        code: String,
        message: String,
    },
}
