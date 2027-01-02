//! AI provider profiles, assistant settings, and per-connection JSON conversation storage.

use std::sync::atomic::{AtomicU64, Ordering};
static TMP_SEQ: AtomicU64 = AtomicU64::new(1);

use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, anyhow};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// Global conversation bucket used when no database connection is active.
pub const AI_GLOBAL_CONNECTION_ID: &str = "__global__";

/// Soft byte ceiling per serialized conversation JSON before pruning oldest tool outputs.
pub const MAX_CONVERSATION_BYTES: usize = 512 * 1024;

/// Supported LLM provider presets.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::PropEnum))]
pub enum AiProviderKind {
    #[serde(rename = "openai")]
    #[cfg_attr(feature = "nsh", prop(rename = "openai"))]
    OpenAi,
    #[serde(rename = "anthropic")]
    #[cfg_attr(feature = "nsh", prop(rename = "anthropic"))]
    Anthropic,
    #[serde(rename = "gemini")]
    #[cfg_attr(feature = "nsh", prop(rename = "gemini"))]
    Gemini,
    #[serde(rename = "deepseek")]
    #[cfg_attr(feature = "nsh", prop(rename = "deepseek"))]
    DeepSeek,
    #[serde(rename = "openrouter")]
    #[cfg_attr(feature = "nsh", prop(rename = "openrouter"))]
    OpenRouter,
    #[serde(rename = "ollama")]
    #[cfg_attr(feature = "nsh", prop(rename = "ollama"))]
    Ollama,
    #[serde(rename = "openai-compatible")]
    #[cfg_attr(feature = "nsh", prop(rename = "openai-compatible"))]
    OpenAiCompatible,
}

impl AiProviderKind {
    pub fn display_name(self) -> &'static str {
        match self {
            AiProviderKind::OpenAi => "OpenAI",
            AiProviderKind::Anthropic => "Anthropic",
            AiProviderKind::Gemini => "Google Gemini",
            AiProviderKind::DeepSeek => "DeepSeek",
            AiProviderKind::OpenRouter => "OpenRouter",
            AiProviderKind::Ollama => "Ollama",
            AiProviderKind::OpenAiCompatible => "OpenAI Compatible",
        }
    }

    pub fn requires_api_key(self) -> bool {
        !matches!(self, AiProviderKind::Ollama)
    }

    pub fn default_base_url(self) -> Option<&'static str> {
        match self {
            AiProviderKind::Ollama => Some("http://127.0.0.1:11434"),
            AiProviderKind::OpenRouter => Some("https://openrouter.ai/api/v1"),
            AiProviderKind::DeepSeek => Some("https://api.deepseek.com/v1"),
            _ => None,
        }
    }

    pub fn default_model(self) -> &'static str {
        match self {
            AiProviderKind::OpenAi => "gpt-4o",
            AiProviderKind::Anthropic => "claude-sonnet-4-5",
            AiProviderKind::Gemini => "gemini-2.5-flash",
            AiProviderKind::DeepSeek => "deepseek-chat",
            AiProviderKind::OpenRouter => "anthropic/claude-sonnet-4-5",
            AiProviderKind::Ollama => "qwen2.5-coder:7b",
            AiProviderKind::OpenAiCompatible => "gpt-4o-mini",
        }
    }
}

/// Assistant operating mode.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::PropEnum))]
#[serde(rename_all = "kebab-case")]
pub enum AiMode {
    Ask,
    #[default]
    Agent,
}

/// 4-tier SQL execution approval policy for Agent mode.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::PropEnum))]
#[serde(rename_all = "kebab-case")]
pub enum AiApprovalMode {
    /// Metadata tools auto-run; all SQL queries (including SELECT) require approval.
    #[cfg_attr(feature = "nsh", prop(rename = "approve-all"))]
    ApproveAll,
    /// Read-only SELECT/EXPLAIN auto-run; DML/DDL/destructive require one-time approval.
    #[default]
    #[cfg_attr(feature = "nsh", prop(rename = "read-auto"))]
    ReadAuto,
    /// Read-only + standard DML/DDL auto-run; destructive statements require approval.
    #[cfg_attr(feature = "nsh", prop(rename = "auto-approve"))]
    AutoApprove,
    /// All tools and SQL statements execute automatically without approval prompts.
    #[cfg_attr(feature = "nsh", prop(rename = "full-access"))]
    FullAccess,
}

/// Named LLM provider profile persisted in `ai_profiles.json` (API keys live in `SecretVault`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct AiProfile {
    pub id: String,
    pub name: String,
    pub provider: AiProviderKind,
    #[serde(default)]
    pub base_url: Option<String>,
    /// One or more configured models available under this provider profile.
    pub models: Vec<String>,
    #[serde(default)]
    pub has_api_key: bool,
}

impl AiProfile {
    pub fn new(name: impl Into<String>, provider: AiProviderKind) -> Self {
        Self {
            id: Uuid::new_v4().to_string(),
            name: name.into(),
            provider,
            base_url: provider.default_base_url().map(str::to_owned),
            models: vec![provider.default_model().to_owned()],
            has_api_key: false,
        }
    }

    /// Returns the first non-empty configured model (falling back to the provider preset).
    pub fn primary_model(&self) -> &str {
        self.models
            .iter()
            .map(String::as_str)
            .map(str::trim)
            .find(|m| !m.is_empty())
            .unwrap_or_else(|| self.provider.default_model())
    }
}

/// Returns the `SecretVault` slot key for an AI profile's API key.
pub fn ai_profile_secret_slot(profile_id: &str) -> String {
    format!("ai_profile:{profile_id}:api_key")
}

/// Persisted global AI assistant settings (`ai_settings.json`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct AiSettingsConfig {
    #[serde(default)]
    pub active_profile_id: Option<String>,
    #[serde(default)]
    pub active_model: Option<String>,
    #[serde(default)]
    pub default_mode: AiMode,
    #[serde(default)]
    pub approval_mode: AiApprovalMode,
    #[serde(default = "default_max_schema_tables")]
    pub max_schema_tables: usize,
    #[serde(default = "default_max_agent_steps")]
    pub max_agent_steps: usize,
}

fn default_max_schema_tables() -> usize {
    25
}

fn default_max_agent_steps() -> usize {
    100
}

/// The default before it was raised. Settings are saved whole, so an install that changed any
/// AI setting has it on disk without ever choosing it.
const LEGACY_DEFAULT_MAX_AGENT_STEPS: usize = 20;

impl Default for AiSettingsConfig {
    fn default() -> Self {
        Self {
            active_profile_id: None,
            active_model: None,
            default_mode: AiMode::Agent,
            approval_mode: AiApprovalMode::ReadAuto,
            max_schema_tables: default_max_schema_tables(),
            max_agent_steps: default_max_agent_steps(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::PropEnum))]
#[serde(rename_all = "kebab-case")]
pub enum AiChatRole {
    User,
    Assistant,
}

/// Recorded tool invocation inside an assistant turn.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct AiToolCallRecord {
    pub id: String,
    pub name: String,
    #[serde(default)]
    #[cfg_attr(feature = "nsh", prop(ts = "Record<string, unknown>"))]
    pub arguments: serde_json::Value,
    #[serde(default)]
    pub output: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub risk_level: Option<String>,
    #[serde(default)]
    pub approved: Option<bool>,
}

/// Ordered output segment recorded inside an assistant turn (thinking, tool call, or visible answer text).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(
    feature = "nsh",
    derive(nsh_core::prelude::JsObject),
    prop(tag = "type")
)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum AiReasoningStep {
    Reasoning { text: String },
    ToolCall { call: AiToolCallRecord },
    Text { text: String },
}

/// Optional token usage metadata returned by the model.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct AiUsage {
    #[serde(default)]
    pub prompt_tokens: Option<u32>,
    #[serde(default)]
    pub completion_tokens: Option<u32>,
    #[serde(default)]
    pub total_tokens: Option<u32>,
}

/// Single chat message persisted inside an `AiConversation`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct AiChatMessage {
    pub id: String,
    pub role: AiChatRole,
    pub content: String,
    /// Ordered reasoning segments interleaved with tool invocations produced during this turn.
    #[serde(default)]
    pub steps: Vec<AiReasoningStep>,
    #[serde(default)]
    pub mentions: Vec<String>,
    #[serde(default)]
    pub usage: Option<AiUsage>,
    pub created_at: String,
}

impl AiChatMessage {
    pub fn user(content: impl Into<String>, mentions: Vec<String>) -> Self {
        Self {
            id: Uuid::new_v4().to_string(),
            role: AiChatRole::User,
            content: content.into(),
            steps: Vec::new(),
            mentions,
            usage: None,
            created_at: Utc::now().to_rfc3339(),
        }
    }

    pub fn assistant(content: impl Into<String>) -> Self {
        Self {
            id: Uuid::new_v4().to_string(),
            role: AiChatRole::Assistant,
            content: content.into(),
            steps: Vec::new(),
            mentions: Vec::new(),
            usage: None,
            created_at: Utc::now().to_rfc3339(),
        }
    }

    /// Returns the visible message text: joins non-empty `AiReasoningStep::Text`
    /// segments in chronological order when present, otherwise falls back to `content`.
    pub fn visible_text(&self) -> String {
        let mut parts = Vec::new();
        for step in &self.steps {
            if let AiReasoningStep::Text { text } = step
                && !text.trim().is_empty()
            {
                parts.push(text.as_str());
            }
        }
        if !parts.is_empty() {
            parts.join("\n\n")
        } else {
            self.content.clone()
        }
    }
}

/// Full persisted AI conversation bound to a connection/database/schema scope.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct AiConversation {
    pub id: String,
    pub title: String,
    pub connection_id: String,
    #[serde(default)]
    pub database: Option<String>,
    #[serde(default)]
    pub schema: Option<String>,
    #[serde(default)]
    pub mode: AiMode,
    pub created_at: String,
    pub updated_at: String,
    #[serde(default)]
    pub messages: Vec<AiChatMessage>,
}

impl AiConversation {
    pub fn new(
        connection_id: impl Into<String>,
        database: Option<String>,
        schema: Option<String>,
        mode: AiMode,
        title: impl Into<String>,
    ) -> Self {
        let now = Utc::now().to_rfc3339();
        Self {
            id: Uuid::new_v4().to_string(),
            title: title.into(),
            connection_id: connection_id.into(),
            database,
            schema,
            mode,
            created_at: now.clone(),
            updated_at: now,
            messages: Vec::new(),
        }
    }

    pub fn summary(&self) -> AiConversationSummary {
        AiConversationSummary {
            id: self.id.clone(),
            title: self.title.clone(),
            connection_id: self.connection_id.clone(),
            database: self.database.clone(),
            schema: self.schema.clone(),
            mode: self.mode,
            message_count: self.messages.len(),
            updated_at: self.updated_at.clone(),
        }
    }
}

/// Lightweight conversation header returned when listing history.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct AiConversationSummary {
    pub id: String,
    pub title: String,
    pub connection_id: String,
    #[serde(default)]
    pub database: Option<String>,
    #[serde(default)]
    pub schema: Option<String>,
    #[serde(default)]
    pub mode: AiMode,
    pub message_count: usize,
    pub updated_at: String,
}

/// Lightweight deserialization view to list conversations without allocating full message bodies.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConversationHeaderProbe {
    id: String,
    title: String,
    connection_id: String,
    #[serde(default)]
    database: Option<String>,
    #[serde(default)]
    schema: Option<String>,
    #[serde(default)]
    mode: AiMode,
    updated_at: String,
    #[serde(default)]
    messages: Vec<serde::de::IgnoredAny>,
}

/// Atomic JSON store for AI profiles, settings, and per-connection chat transcripts.
#[derive(Debug, Clone)]
pub struct AiStore {
    root: PathBuf,
}

impl AiStore {
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    fn chats_dir(&self) -> PathBuf {
        self.root.join("ai_chats")
    }

    fn validate_id(id: &str) -> Result<()> {
        if id.is_empty()
            || !id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            return Err(anyhow!("invalid conversation id"));
        }
        Ok(())
    }

    fn chat_path(&self, id: &str) -> Result<PathBuf> {
        Self::validate_id(id)?;
        Ok(self.chats_dir().join(format!("{id}.json")))
    }

    fn read_json<T: for<'de> Deserialize<'de> + Default>(&self, file: &str) -> Result<T> {
        let path = self.root.join(file);
        if !path.exists() {
            return Ok(T::default());
        }
        let raw = fs::read_to_string(&path)
            .with_context(|| format!("failed to read {}", path.display()))?;
        serde_json::from_str(&raw).with_context(|| format!("failed to parse {}", path.display()))
    }

    fn write_json_atomic<T: Serialize>(&self, path: &Path, value: &T) -> Result<()> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)
                .with_context(|| format!("failed to create {}", parent.display()))?;
        }
        let file_name = path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("data.json");
        let tmp = path.with_file_name(format!(
            ".{file_name}.{}.{}.tmp",
            std::process::id(),
            TMP_SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let json = serde_json::to_vec_pretty(value)?;
        fs::write(&tmp, json).with_context(|| format!("failed to write {}", tmp.display()))?;
        fs::rename(&tmp, path).with_context(|| format!("failed to replace {}", path.display()))?;
        Ok(())
    }

    pub fn load_profiles(&self) -> Result<Vec<AiProfile>> {
        self.read_json("ai_profiles.json")
    }

    pub fn save_profiles(&self, profiles: &[AiProfile]) -> Result<()> {
        // Strip transient `has_api_key` flags before writing so vault remains source of truth.
        let sanitized: Vec<AiProfile> = profiles
            .iter()
            .cloned()
            .map(|mut p| {
                p.has_api_key = false;
                p
            })
            .collect();
        self.write_json_atomic(&self.root.join("ai_profiles.json"), &sanitized)
    }

    pub fn upsert_profile(&self, mut profile: AiProfile) -> Result<Vec<AiProfile>> {
        if profile.id.trim().is_empty() {
            profile.id = Uuid::new_v4().to_string();
        }
        let mut items = self.load_profiles()?;
        if let Some(existing) = items.iter_mut().find(|p| p.id == profile.id) {
            *existing = profile;
        } else {
            items.push(profile);
        }
        self.save_profiles(&items)?;
        Ok(items)
    }

    pub fn delete_profile(&self, id: &str) -> Result<Vec<AiProfile>> {
        let mut items = self.load_profiles()?;
        items.retain(|p| p.id != id);
        self.save_profiles(&items)?;
        Ok(items)
    }

    pub fn load_settings(&self) -> Result<AiSettingsConfig> {
        let mut settings: AiSettingsConfig = self.read_json("ai_settings.json")?;
        if settings.max_agent_steps == LEGACY_DEFAULT_MAX_AGENT_STEPS {
            settings.max_agent_steps = default_max_agent_steps();
        }
        Ok(settings)
    }

    pub fn save_settings(&self, settings: &AiSettingsConfig) -> Result<()> {
        self.write_json_atomic(&self.root.join("ai_settings.json"), settings)
    }

    pub fn list_conversations(&self, connection_id: &str) -> Result<Vec<AiConversationSummary>> {
        let dir = self.chats_dir();
        if !dir.exists() {
            return Ok(Vec::new());
        }
        let mut summaries = Vec::new();
        for entry in fs::read_dir(&dir)? {
            let entry = entry?;
            let path = entry.path();
            if path.extension().and_then(|s| s.to_str()) != Some("json") {
                continue;
            }
            let Ok(raw) = fs::read_to_string(&path) else {
                continue;
            };
            let Ok(probe) = serde_json::from_str::<ConversationHeaderProbe>(&raw) else {
                continue;
            };
            if probe.connection_id == connection_id {
                summaries.push(AiConversationSummary {
                    id: probe.id,
                    title: probe.title,
                    connection_id: probe.connection_id,
                    database: probe.database,
                    schema: probe.schema,
                    mode: probe.mode,
                    message_count: probe.messages.len(),
                    updated_at: probe.updated_at,
                });
            }
        }
        summaries.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        Ok(summaries)
    }

    pub fn load_conversation(&self, id: &str) -> Result<Option<AiConversation>> {
        let path = self.chat_path(id)?;
        if !path.exists() {
            return Ok(None);
        }
        let raw = fs::read_to_string(&path)
            .with_context(|| format!("failed to read {}", path.display()))?;
        let conv = serde_json::from_str(&raw)
            .with_context(|| format!("failed to parse {}", path.display()))?;
        Ok(Some(conv))
    }

    /// Saves a conversation atomically, pruning oldest tool outputs first if serialized size
    /// exceeds `MAX_CONVERSATION_BYTES` (`512 KiB`).
    pub fn save_conversation(&self, conv: &AiConversation) -> Result<()> {
        let path = self.chat_path(&conv.id)?;
        let mut bounded = conv.clone();
        prune_conversation_to_budget(&mut bounded, MAX_CONVERSATION_BYTES);
        self.write_json_atomic(&path, &bounded)
    }

    pub fn delete_conversation(&self, id: &str) -> Result<()> {
        let path = self.chat_path(id)?;
        if path.exists() {
            fs::remove_file(&path)
                .with_context(|| format!("failed to remove {}", path.display()))?;
        }
        Ok(())
    }

    pub fn clear_conversations(&self, connection_id: &str) -> Result<()> {
        for item in self.list_conversations(connection_id)? {
            let _ = self.delete_conversation(&item.id);
        }
        Ok(())
    }
}

/// Trims oldest tool outputs first, then oldest messages, then oversized individual text
/// segments if a conversation still exceeds `max_bytes` in its on-disk pretty JSON encoding.
fn prune_conversation_to_budget(conv: &mut AiConversation, max_bytes: usize) {
    let serialized_len =
        |c: &AiConversation| serde_json::to_vec_pretty(c).map(|v| v.len()).unwrap_or(0);
    if serialized_len(conv) <= max_bytes {
        return;
    }

    // Pass 1: prune oldest verbose tool outputs while preserving conversation flow.
    for msg_idx in 0..conv.messages.len() {
        let step_len = conv.messages[msg_idx].steps.len();
        for step_idx in 0..step_len {
            let needs_prune = matches!(
                &conv.messages[msg_idx].steps[step_idx],
                AiReasoningStep::ToolCall { call }
                    if call.output.as_ref().is_some_and(|out| out.len() > 256)
            );
            if needs_prune {
                if let AiReasoningStep::ToolCall { call } =
                    &mut conv.messages[msg_idx].steps[step_idx]
                {
                    call.output = Some("[output pruned to stay within storage limit]".to_owned());
                }
                if serialized_len(conv) <= max_bytes {
                    return;
                }
            }
        }
    }

    // Pass 2: drop oldest messages (keeping at least the latest turn) if still over budget.
    while conv.messages.len() > 2 && serialized_len(conv) > max_bytes {
        conv.messages.remove(0);
    }

    // Pass 3: truncate oversized text/reasoning/content fields so even a single huge turn
    // cannot exceed the on-disk budget.
    const TRUNC_SUFFIX: &str = "\n… [truncated to stay within storage limit]";
    for _ in 0..64 {
        let current = serialized_len(conv);
        if current <= max_bytes {
            return;
        }
        let excess = current - max_bytes;
        let mut best: Option<(usize, Option<usize>, usize)> = None;
        for (mi, msg) in conv.messages.iter().enumerate() {
            if msg.content.len() > TRUNC_SUFFIX.len() + 64
                && best.is_none_or(|(_, _, len)| msg.content.len() > len)
            {
                best = Some((mi, None, msg.content.len()));
            }
            for (si, step) in msg.steps.iter().enumerate() {
                let len = match step {
                    AiReasoningStep::Text { text } | AiReasoningStep::Reasoning { text } => {
                        text.len()
                    }
                    AiReasoningStep::ToolCall { call } => {
                        call.output.as_ref().map_or(0, String::len)
                    }
                };
                if len > TRUNC_SUFFIX.len() + 64 && best.is_none_or(|(_, _, b)| len > b) {
                    best = Some((mi, Some(si), len));
                }
            }
        }
        let Some((mi, si, field_len)) = best else {
            break;
        };
        let target_len = field_len
            .saturating_sub(excess.max(field_len / 4))
            .max(TRUNC_SUFFIX.len() + 32);
        let target_body = target_len.saturating_sub(TRUNC_SUFFIX.len());
        let shrink = |s: &mut String| {
            let mut end = target_body.min(s.len());
            while end > 0 && !s.is_char_boundary(end) {
                end -= 1;
            }
            s.truncate(end);
            s.push_str(TRUNC_SUFFIX);
        };
        match si {
            None => shrink(&mut conv.messages[mi].content),
            Some(idx) => match &mut conv.messages[mi].steps[idx] {
                AiReasoningStep::Text { text } | AiReasoningStep::Reasoning { text } => {
                    shrink(text);
                }
                AiReasoningStep::ToolCall { call } => {
                    if let Some(out) = call.output.as_mut() {
                        shrink(out);
                    }
                }
            },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::credentials::SecretVault;

    fn temp_dir(prefix: &str) -> PathBuf {
        std::env::temp_dir().join(format!("{prefix}-{}", Uuid::new_v4()))
    }

    #[test]
    fn roundtrips_profiles_and_settings() {
        let dir = temp_dir("navidog-ai-store");
        let store = AiStore::new(&dir);

        let mut profile = AiProfile::new("Work Claude", AiProviderKind::Anthropic);
        profile.models = vec!["claude-sonnet-4-5".into(), "claude-opus-4-1".into()];
        let list = store.upsert_profile(profile.clone()).unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].name, "Work Claude");
        assert_eq!(list[0].models.len(), 2);

        let mut settings = AiSettingsConfig::default();
        settings.active_profile_id = Some(profile.id.clone());
        settings.active_model = Some("claude-opus-4-1".into());
        settings.approval_mode = AiApprovalMode::AutoApprove;
        store.save_settings(&settings).unwrap();
        assert_eq!(store.load_settings().unwrap(), settings);

        let after_del = store.delete_profile(&profile.id).unwrap();
        assert!(after_del.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn encrypts_ai_api_key_in_secret_vault_across_master_password_rotation() {
        let dir = temp_dir("navidog-ai-vault");
        let vault = SecretVault::new_file_backed(&dir);
        let slot = ai_profile_secret_slot("prof-1");

        vault.set_named_secret(&slot, "sk-test-secret-123").unwrap();
        assert!(vault.has_named_secret(&slot).unwrap());
        assert_eq!(
            vault.get_named_secret(&slot).unwrap().as_deref(),
            Some("sk-test-secret-123")
        );

        vault.set_master_password("master-pw", None).unwrap();
        vault.lock().unwrap();
        assert!(vault.get_named_secret(&slot).is_err());

        vault.unlock_master("master-pw").unwrap();
        assert_eq!(
            vault.get_named_secret(&slot).unwrap().as_deref(),
            Some("sk-test-secret-123")
        );

        vault.delete_named_secret(&slot).unwrap();
        assert!(!vault.has_named_secret(&slot).unwrap());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn isolates_conversations_by_connection_and_prunes_oversized_tool_outputs() {
        let dir = temp_dir("navidog-ai-chats");
        let store = AiStore::new(&dir);

        let mut c1 =
            AiConversation::new("conn-a", Some("app".into()), None, AiMode::Agent, "Chat A");
        let mut assistant = AiChatMessage::assistant("Intro\n\nDone");
        assistant.steps.push(AiReasoningStep::Reasoning {
            text: "Inspecting orders table first.".into(),
        });
        assistant.steps.push(AiReasoningStep::ToolCall {
            call: AiToolCallRecord {
                id: "tc-1".into(),
                name: "execute_query".into(),
                arguments: serde_json::json!({"sql": "SELECT 1"}),
                output: Some("x".repeat(MAX_CONVERSATION_BYTES + 10_000)),
                error: None,
                risk_level: Some("read-only".into()),
                approved: Some(true),
            },
        });
        assistant.steps.push(AiReasoningStep::Text {
            text: "Intro".into(),
        });
        assistant.steps.push(AiReasoningStep::Reasoning {
            text: "Checking details next.".into(),
        });
        assistant.steps.push(AiReasoningStep::Text {
            text: "Done".into(),
        });
        c1.messages
            .push(AiChatMessage::user("check orders", vec![]));
        c1.messages.push(assistant);

        let c2 = AiConversation::new("conn-b", None, None, AiMode::Ask, "Chat B");

        store.save_conversation(&c1).unwrap();
        store.save_conversation(&c2).unwrap();

        let list_a = store.list_conversations("conn-a").unwrap();
        assert_eq!(list_a.len(), 1);
        assert_eq!(list_a[0].title, "Chat A");

        let loaded_a = store.load_conversation(&c1.id).unwrap().unwrap();
        assert_eq!(loaded_a.messages[1].steps.len(), 5);
        let pruned_out = match &loaded_a.messages[1].steps[1] {
            AiReasoningStep::ToolCall { call } => call.output.as_deref().unwrap(),
            other => panic!("expected toolCall step, got {other:?}"),
        };
        assert!(pruned_out.contains("pruned"));
        assert!(matches!(
            &loaded_a.messages[1].steps[2],
            AiReasoningStep::Text { text } if text == "Intro"
        ));
        assert!(matches!(
            &loaded_a.messages[1].steps[3],
            AiReasoningStep::Reasoning { text } if text == "Checking details next."
        ));
        assert!(matches!(
            &loaded_a.messages[1].steps[4],
            AiReasoningStep::Text { text } if text == "Done"
        ));

        let list_b = store.list_conversations("conn-b").unwrap();
        assert_eq!(list_b.len(), 1);

        store.clear_conversations("conn-a").unwrap();
        assert!(store.list_conversations("conn-a").unwrap().is_empty());
        assert_eq!(store.list_conversations("conn-b").unwrap().len(), 1);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn raises_only_the_legacy_default_step_limit() {
        let dir = std::env::temp_dir().join(format!("navidog-ai-steps-{}", Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let store = AiStore::new(&dir);
        assert_eq!(store.load_settings().unwrap().max_agent_steps, 100);
        for (saved, loaded) in [(20, 100), (10, 10), (50, 50)] {
            let settings = AiSettingsConfig {
                max_agent_steps: saved,
                ..Default::default()
            };
            store.save_settings(&settings).unwrap();
            assert_eq!(store.load_settings().unwrap().max_agent_steps, loaded);
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn enforces_budget_for_single_oversized_assistant_message() {
        let dir = temp_dir("navidog-ai-budget");
        let store = AiStore::new(&dir);

        let mut conv = AiConversation::new("conn-a", None, None, AiMode::Ask, "Huge Answer");
        conv.messages
            .push(AiChatMessage::user("Explain everything", vec![]));
        let mut assistant = AiChatMessage::assistant("");
        assistant.steps.push(AiReasoningStep::Text {
            text: "A".repeat(MAX_CONVERSATION_BYTES + 128_000),
        });
        conv.messages.push(assistant);

        store.save_conversation(&conv).unwrap();
        let on_disk = fs::metadata(store.chat_path(&conv.id).unwrap())
            .unwrap()
            .len() as usize;
        assert!(
            on_disk <= MAX_CONVERSATION_BYTES,
            "expected on-disk conversation <= {MAX_CONVERSATION_BYTES} bytes, got {on_disk}"
        );

        let loaded = store.load_conversation(&conv.id).unwrap().unwrap();
        assert_eq!(loaded.messages.len(), 2);
        let visible = loaded.messages[1].visible_text();
        assert!(visible.starts_with("AAAA"));
        assert!(visible.contains("truncated to stay within storage limit"));

        let legacy = AiChatMessage::assistant("legacy body");
        assert_eq!(legacy.visible_text(), "legacy body");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn backward_compatible_connection_config_deserializes_default_ai_fields() {
        use crate::config::{AiConnectionPolicy, ConnectionConfig};
        let legacy_json = r#"{
            "id": "c1",
            "name": "Legacy",
            "dialect": "postgres",
            "groupId": null,
            "color": null,
            "host": "127.0.0.1",
            "port": 5432,
            "username": "postgres",
            "database": "app",
            "sqlitePath": null,
            "savePassword": true,
            "connectTimeoutSecs": 15,
            "readTimeoutSecs": 60,
            "charset": null,
            "extraParams": {},
            "ssl": { "enabled": false, "mode": "disable" },
            "ssh": { "enabled": false, "host": "", "port": 22, "username": "", "authMethod": "password", "saveSecret": true },
            "notes": null
        }"#;
        let parsed: ConnectionConfig = serde_json::from_str(legacy_json).unwrap();
        assert_eq!(parsed.ai_policy, AiConnectionPolicy::Full);
        assert_eq!(parsed.ai_rules, None);
    }
}
