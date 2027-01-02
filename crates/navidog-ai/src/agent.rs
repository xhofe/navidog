//! Streaming multi-turn Agent execution loop built on `genai`.

use std::sync::Arc;

use anyhow::Result;
use chrono::Utc;
use futures::StreamExt;
use genai::chat::{ChatMessage, ChatOptions, ChatRequest, ChatStreamEvent, ToolResponse};
use navidog_core::{
    AI_GLOBAL_CONNECTION_ID, AiChatMessage, AiChatRole, AiConnectionPolicy, AiConversation, AiMode,
    AiProfile, AiReasoningStep, AiStore, AiToolCallRecord, AiUsage, ConnectionConfig, Dialect,
};
use navidog_db::Session;
use navidog_sql::classify_sql_risk;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::checkpoint::{TurnCheckpoint, TurnCheckpoints};
use crate::context::{PromptContextInput, build_system_prompt};
use crate::events::{AiStreamEvent, AiTurnRequest};
use crate::provider::build_client;
use crate::tools::{
    GateDecision, agent_tool_definitions_for_dialect, evaluate_tool_gate, execute_tool,
    resolve_tool_database,
};

/// Callback sink that emits incremental JSON-serializable events to the native bridge.
pub type EventSink = Arc<dyn Fn(AiStreamEvent) + Send + Sync>;

/// Registers an approval prompt and returns a receiver that resolves to `true` (approved) or `false` (rejected).
pub type ApprovalRegistrar =
    Arc<dyn Fn(String) -> oneshot::Receiver<bool> + Send + Sync>;

/// Dependencies passed into `run_ai_turn`.
pub struct AiTurnContext<'a> {
    pub store: &'a AiStore,
    pub profile: &'a AiProfile,
    pub api_key: Option<String>,
    pub connection: Option<&'a ConnectionConfig>,
    pub session: Option<&'a dyn Session>,
    /// Unique live session generation so a paused turn never resumes against a replaced session.
    pub session_id: Option<u64>,
    pub server_version: Option<String>,
    pub max_schema_tables: usize,
    pub max_agent_steps: usize,
    pub emit: EventSink,
    pub register_approval: ApprovalRegistrar,
    pub cancel: CancellationToken,
    /// Turns paused at the step limit, so "Continue" resumes them in place.
    pub checkpoints: &'a TurnCheckpoints,
}

fn resolved_model(profile: &AiProfile, model_override: Option<&str>) -> String {
    model_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| profile.primary_model().trim())
        .to_owned()
}

/// Runs a single streaming user turn (and multi-step Agent tool loop if enabled),
/// persisting the updated conversation atomically in `AiStore`.
pub async fn run_ai_turn(req: AiTurnRequest, ctx: AiTurnContext<'_>) -> Result<()> {
    // 1. Enforce connection-level Disabled policy immediately before touching any LLM.
    if let Some(conn) = ctx.connection
        && conn.ai_policy == AiConnectionPolicy::Disabled
    {
        (ctx.emit)(AiStreamEvent::Error {
            code: "ai_disabled".into(),
            message: format!(
                "AI assistant is disabled for connection '{}' (change AI Access Policy in connection settings).",
                conn.name
            ),
        });
        return Ok(());
    }

    // 2. Load existing conversation or create a new one bound to `(connection_id, database, schema)`.
    let conn_id = req
        .connection_id
        .as_deref()
        .filter(|s| !s.is_empty())
        .unwrap_or(AI_GLOBAL_CONNECTION_ID)
        .to_owned();

    let mut conv = if let Some(ref id) = req.conversation_id {
        match ctx.store.load_conversation(id)? {
            Some(existing) => existing,
            None => AiConversation::new(
                conn_id.clone(),
                req.database.clone(),
                req.schema.clone(),
                req.mode,
                derive_title(&req.prompt),
            ),
        }
    } else {
        AiConversation::new(
            conn_id.clone(),
            req.database.clone(),
            req.schema.clone(),
            req.mode,
            derive_title(&req.prompt),
        )
    };
    conv.mode = req.mode;

    let policy = ctx
        .connection
        .map(|c| c.ai_policy)
        .unwrap_or(AiConnectionPolicy::Disabled);

    if !req.continue_turn {
        // Any new user message invalidates a previously paused turn for this conversation.
        ctx.checkpoints.discard(&conv.id);
        let mention_labels: Vec<String> = req.mentions.iter().map(|m| m.label.clone()).collect();
        conv.messages
            .push(AiChatMessage::user(req.prompt.clone(), mention_labels));
        conv.updated_at = Utc::now().to_rfc3339();
        if conv.title.is_empty() {
            conv.title = derive_title(&req.prompt);
        }
        ctx.store.save_conversation(&conv)?;
    }

    (ctx.emit)(AiStreamEvent::ConversationStarted {
        conversation_id: conv.id.clone(),
        title: conv.title.clone(),
    });

    // 3. Build genai client & system prompt before consuming a continuation checkpoint,
    //    so a transient config error (e.g. cleared API key) preserves the paused turn for Retry.
    let (client, model_iden) = match build_client(
        ctx.profile,
        ctx.api_key,
        req.model_override.as_deref(),
    ) {
        Ok(pair) => pair,
        Err(err) => {
            (ctx.emit)(AiStreamEvent::Error {
                code: "config_error".into(),
                message: err.to_string(),
            });
            return Ok(());
        }
    };

    let resumed = if req.continue_turn {
        ctx.checkpoints.take(&conv.id).filter(|cp| {
            req.mode == AiMode::Agent
                && ctx.session.is_some()
                && cp.session_id == ctx.session_id
                && conv.messages.last().is_some_and(|m| m.id == cp.last_message_id)
                && cp.profile_id == ctx.profile.id
                && cp.model == resolved_model(ctx.profile, req.model_override.as_deref())
                && cp.policy == policy
        })
    } else {
        None
    };

    // A continued turn carries no prompt of its own; rank schema context by the original question.
    let context_prompt = if req.continue_turn && req.prompt.trim().is_empty() {
        conv.messages
            .iter()
            .rev()
            .find(|m| m.role == AiChatRole::User)
            .map(|m| m.content.clone())
            .unwrap_or_default()
    } else {
        req.prompt.clone()
    };
    let prompt_input = PromptContextInput {
        mode: req.mode,
        connection: ctx.connection,
        database: conv.database.as_deref(),
        schema: conv.schema.as_deref(),
        server_version: ctx.server_version.as_deref(),
        active_sql: req.active_sql.as_deref(),
        last_error: req.last_error.as_deref(),
        prompt: &context_prompt,
        mentions: &req.mentions,
        max_schema_tables: ctx.max_schema_tables,
    };
    // 4. Resume the paused transcript as it was, or rebuild one from persisted history.
    //    `tool_calls` holds calls the model already asked for that have not run yet.
    let (system_prompt, mut chat_messages, mut tool_calls) = if let Some(cp) = resumed {
        (cp.system_prompt, cp.chat_messages, cp.pending_tool_calls)
    } else {
        let system_prompt = tokio::select! {
            _ = ctx.cancel.cancelled() => {
                (ctx.emit)(AiStreamEvent::Done {
                    conversation_id: conv.id,
                    cancelled: true,
                });
                return Ok(());
            }
            prompt = build_system_prompt(&prompt_input, ctx.session) => prompt,
        };
        let mut messages = build_history_messages(&conv.messages);
        if req.continue_turn {
            messages.push(ChatMessage::user(
                "Continue from where you stopped and finish answering the user's request.",
            ));
        }
        (system_prompt, messages, Vec::new())
    };

    let dialect = ctx
        .connection
        .map(|c| c.dialect)
        .unwrap_or(Dialect::Sqlite);
    let tools = if req.mode == AiMode::Agent && ctx.session.is_some() {
        agent_tool_definitions_for_dialect(policy, dialect)
    } else {
        Vec::new()
    };

    let mut assistant_record = AiChatMessage::assistant("");
    let mut accumulated_text = String::new();
    let mut total_usage = AiUsage::default();
    let mut steps_used = 0usize;
    let max_steps = ctx.max_agent_steps.max(1);
    let mut cancelled = false;
    let mut hit_step_limit = false;

    let chat_options = ChatOptions::default()
        .with_capture_content(true)
        .with_capture_reasoning_content(true)
        .with_capture_tool_calls(true)
        .with_capture_usage(true)
        .with_normalize_reasoning_content(true);

    // 5. Multi-step streaming loop (1 step for Ask or direct answer, up to `max_steps` for Agent tool use).
    loop {
        if ctx.cancel.is_cancelled() {
            cancelled = true;
            break;
        }

        if tool_calls.is_empty() {
            let mut chat_req = ChatRequest::from_messages(chat_messages.clone())
                .with_system(system_prompt.clone());
            if !tools.is_empty() {
                chat_req = chat_req.with_tools(tools.clone());
            }

            let stream_resp = tokio::select! {
                _ = ctx.cancel.cancelled() => {
                    cancelled = true;
                    break;
                }
                res = client.exec_chat_stream(model_iden.clone(), chat_req, Some(&chat_options)) => res,
            };

            let mut stream = match stream_resp {
                Ok(resp) => resp.stream,
                Err(err) => {
                    (ctx.emit)(AiStreamEvent::Error {
                        code: "llm_error".into(),
                        message: err.to_string(),
                    });
                    let _ = save_partial_assistant(
                        ctx.store,
                        &mut conv,
                        &mut assistant_record,
                        &accumulated_text,
                        &total_usage,
                    );
                    return Ok(());
                }
            };

            let mut stream_end = None;
            loop {
                let next_item = tokio::select! {
                    _ = ctx.cancel.cancelled() => {
                        cancelled = true;
                        break;
                    }
                    item = stream.next() => item,
                };
                let Some(item) = next_item else {
                    break;
                };
                match item {
                    Ok(ChatStreamEvent::Chunk(chunk)) => {
                        if !chunk.content.is_empty() {
                            let starting_new_text_segment = !matches!(
                                assistant_record.steps.last(),
                                Some(AiReasoningStep::Text { .. })
                            );
                            if starting_new_text_segment
                                && !accumulated_text.is_empty()
                                && !accumulated_text.ends_with('\n')
                                && !chunk.content.starts_with('\n')
                            {
                                accumulated_text.push_str("\n\n");
                            }
                            accumulated_text.push_str(&chunk.content);
                            append_text_step(&mut assistant_record.steps, &chunk.content);
                            (ctx.emit)(AiStreamEvent::TextDelta {
                                delta: chunk.content,
                            });
                        }
                    }
                    Ok(ChatStreamEvent::ReasoningChunk(chunk)) => {
                        if !chunk.content.is_empty() {
                            append_reasoning_step(&mut assistant_record.steps, &chunk.content);
                            (ctx.emit)(AiStreamEvent::ReasoningDelta {
                                delta: chunk.content,
                            });
                        }
                    }
                    Ok(ChatStreamEvent::End(end)) => {
                        if let Some(ref usage) = end.captured_usage {
                            merge_usage(&mut total_usage, usage);
                            (ctx.emit)(AiStreamEvent::Usage {
                                usage: total_usage.clone(),
                            });
                        }
                        stream_end = Some(end);
                    }
                    Ok(_) => {}
                    Err(err) => {
                        (ctx.emit)(AiStreamEvent::Error {
                            code: "stream_error".into(),
                            message: err.to_string(),
                        });
                        let _ = save_partial_assistant(
                            ctx.store,
                            &mut conv,
                            &mut assistant_record,
                            &accumulated_text,
                            &total_usage,
                        );
                        return Ok(());
                    }
                }
            }

            if cancelled {
                break;
            }

            let Some(end) = stream_end else {
                break;
            };

            tool_calls = end
                .captured_tool_calls()
                .map(|calls| calls.into_iter().cloned().collect())
                .unwrap_or_default();

            if tool_calls.is_empty() || req.mode != AiMode::Agent || ctx.session.is_none() {
                break;
            }

            // Preserve provider-specific continuation blocks (including Anthropic signed thinking / Gemini thoughts).
            if let Some(assistant_msg) = end.into_assistant_message_for_tool_use() {
                chat_messages.push(assistant_msg);
            } else {
                chat_messages.push(ChatMessage::from(tool_calls.clone()));
            }
        }

        // Pause before running the next batch, never inside one: every requested call either
        // has a result in the transcript or waits in the checkpoint for "Continue".
        if steps_used >= max_steps {
            hit_step_limit = true;
            break;
        }

        let dialect = ctx.connection.map(|c| c.dialect).unwrap_or(Dialect::Sqlite);
        let sess = ctx.session.unwrap();

        for tc in std::mem::take(&mut tool_calls) {
            if ctx.cancel.is_cancelled() {
                cancelled = true;
                break;
            }
            steps_used += 1;

            let risk_level = if tc.fn_name == "execute_query" || tc.fn_name == "explain_query" {
                tc.fn_arguments["sql"]
                    .as_str()
                    .map(|sql| classify_sql_risk(dialect, sql).level)
            } else {
                None
            };

            (ctx.emit)(AiStreamEvent::ToolStart {
                call_id: tc.call_id.clone(),
                name: tc.fn_name.clone(),
                arguments: tc.fn_arguments.clone(),
                risk_level,
            });

            let gate = evaluate_tool_gate(
                policy,
                req.approval_mode,
                dialect,
                &tc.fn_name,
                &tc.fn_arguments,
            );

            let effective_db = resolve_tool_database(conv.database.as_deref(), &tc.fn_arguments)
                .map(str::to_owned);

            let (output, error, approved_flag) = match gate {
                GateDecision::Block(reason) => (None, Some(reason), Some(false)),
                GateDecision::AutoAllow => {
                    let tool_res = tokio::select! {
                        _ = ctx.cancel.cancelled() => {
                            cancelled = true;
                            None
                        }
                        res = execute_tool(
                            sess,
                            dialect,
                            effective_db.as_deref(),
                            conv.schema.as_deref(),
                            &tc.fn_name,
                            &tc.fn_arguments,
                        ) => Some(res),
                    };
                    match tool_res {
                        None => (
                            None,
                            Some(
                                "Turn cancelled while tool was executing; it may have completed, so verify state before retrying."
                                    .into(),
                            ),
                            Some(true),
                        ),
                        Some(Ok(out)) => (Some(out), None, Some(true)),
                        Some(Err(err)) => (None, Some(err.to_string()), Some(true)),
                    }
                }
                GateDecision::RequireApproval { sql, risk } => {
                    let approval_id = Uuid::new_v4().to_string();
                    let rx = (ctx.register_approval)(approval_id.clone());
                    (ctx.emit)(AiStreamEvent::ApprovalRequired {
                        approval_id: approval_id.clone(),
                        call_id: tc.call_id.clone(),
                        tool_name: tc.fn_name.clone(),
                        sql: sql.clone(),
                        risk_level: risk.level,
                        risk_reason: risk.reason,
                        connection_id: conv.connection_id.clone(),
                        database: effective_db.clone(),
                    });

                    let approved = tokio::select! {
                        _ = ctx.cancel.cancelled() => {
                            cancelled = true;
                            false
                        }
                        decision = rx => decision.unwrap_or(false),
                    };

                    if cancelled {
                        break;
                    }

                    if approved {
                        // Execute the exact approved SQL string once against the exact displayed database.
                        let mut exact_args = tc.fn_arguments.clone();
                        if let Some(map) = exact_args.as_object_mut() {
                            map.insert("sql".into(), serde_json::Value::String(sql));
                            if let Some(ref db_name) = effective_db {
                                map.insert("database".into(), serde_json::Value::String(db_name.clone()));
                            }
                        }
                        let tool_res = tokio::select! {
                            _ = ctx.cancel.cancelled() => {
                                cancelled = true;
                                None
                            }
                            res = execute_tool(
                                sess,
                                dialect,
                                effective_db.as_deref(),
                                conv.schema.as_deref(),
                                &tc.fn_name,
                                &exact_args,
                            ) => Some(res),
                        };
                        match tool_res {
                            None => (
                                None,
                                Some(
                                    "Turn cancelled while waiting for SQL result; verify database state before retrying."
                                        .into(),
                                ),
                                Some(true),
                            ),
                            Some(Ok(out)) => (Some(out), None, Some(true)),
                            Some(Err(err)) => (None, Some(err.to_string()), Some(true)),
                        }
                    } else {
                        (
                            None,
                            Some("User rejected SQL execution. Do not retry the same statement without asking.".into()),
                            Some(false),
                        )
                    }
                }
            };

            (ctx.emit)(AiStreamEvent::ToolResult {
                call_id: tc.call_id.clone(),
                name: tc.fn_name.clone(),
                output: output.clone(),
                error: error.clone(),
                approved: approved_flag,
            });

            assistant_record.steps.push(AiReasoningStep::ToolCall {
                call: AiToolCallRecord {
                    id: tc.call_id.clone(),
                    name: tc.fn_name.clone(),
                    arguments: tc.fn_arguments.clone(),
                    output: output.clone(),
                    error: error.clone(),
                    risk_level: risk_level.map(|r| r.as_str().to_owned()),
                    approved: approved_flag,
                },
            });

            if cancelled {
                break;
            }

            let tool_payload = match (&output, &error) {
                (Some(out), _) => out.clone(),
                (None, Some(err)) => format!("ERROR: {err}"),
                (None, None) => "OK".to_owned(),
            };
            chat_messages.push(ChatMessage::from(ToolResponse::from_tool_call(&tc, tool_payload)));
        }

        if cancelled {
            break;
        }
    }

    if let Err(err) = save_partial_assistant(
        ctx.store,
        &mut conv,
        &mut assistant_record,
        &accumulated_text,
        &total_usage,
    ) {
        (ctx.emit)(AiStreamEvent::Error {
            code: "save_error".into(),
            message: format!("Failed to save conversation: {err}"),
        });
        (ctx.emit)(AiStreamEvent::Done {
            conversation_id: conv.id,
            cancelled,
        });
        return Ok(());
    }

    if hit_step_limit {
        ctx.checkpoints.put(TurnCheckpoint {
            conversation_id: conv.id.clone(),
            last_message_id: assistant_record.id.clone(),
            session_id: ctx.session_id,
            profile_id: ctx.profile.id.clone(),
            model: resolved_model(ctx.profile, req.model_override.as_deref()),
            policy,
            system_prompt,
            chat_messages,
            pending_tool_calls: tool_calls,
        });
        (ctx.emit)(AiStreamEvent::StepLimitReached {
            conversation_id: conv.id.clone(),
            steps_used,
        });
    }

    (ctx.emit)(AiStreamEvent::Done {
        conversation_id: conv.id,
        cancelled,
    });
    Ok(())
}

fn append_reasoning_step(steps: &mut Vec<AiReasoningStep>, delta: &str) {
    if let Some(AiReasoningStep::Reasoning { text }) = steps.last_mut() {
        text.push_str(delta);
    } else {
        steps.push(AiReasoningStep::Reasoning {
            text: delta.to_owned(),
        });
    }
}

fn append_text_step(steps: &mut Vec<AiReasoningStep>, delta: &str) {
    if let Some(AiReasoningStep::Text { text }) = steps.last_mut() {
        text.push_str(delta);
    } else {
        steps.push(AiReasoningStep::Text {
            text: delta.to_owned(),
        });
    }
}

fn save_partial_assistant(
    store: &AiStore,
    conv: &mut AiConversation,
    record: &mut AiChatMessage,
    text: &str,
    usage: &AiUsage,
) -> Result<()> {
    if text.is_empty() && record.steps.is_empty() {
        return Ok(());
    }
    // Keep one canonical copy of visible text on disk: when ordered `Text` steps
    // are present, leave `content` empty so long answers do not double storage size.
    let has_text_step = record
        .steps
        .iter()
        .any(|s| matches!(s, AiReasoningStep::Text { text } if !text.is_empty()));
    record.content = if has_text_step {
        String::new()
    } else {
        text.to_owned()
    };
    if usage.total_tokens.is_some() || usage.prompt_tokens.is_some() {
        record.usage = Some(usage.clone());
    }
    record.created_at = Utc::now().to_rfc3339();
    conv.messages.push(record.clone());
    conv.updated_at = Utc::now().to_rfc3339();
    store.save_conversation(conv)?;
    Ok(())
}

fn build_history_messages(messages: &[AiChatMessage]) -> Vec<ChatMessage> {
    // Keep up to the latest 30 messages to keep token usage predictable across long sessions.
    let start = messages.len().saturating_sub(30);
    let mut out = Vec::new();
    for msg in &messages[start..] {
        match msg.role {
            AiChatRole::User => out.push(ChatMessage::user(msg.content.clone())),
            AiChatRole::Assistant => {
                let mut combined = String::new();
                let tool_calls: Vec<&AiToolCallRecord> = msg
                    .steps
                    .iter()
                    .filter_map(|s| match s {
                        AiReasoningStep::ToolCall { call } => Some(call),
                        AiReasoningStep::Reasoning { .. } | AiReasoningStep::Text { .. } => None,
                    })
                    .collect();
                if !tool_calls.is_empty() {
                    combined.push_str("[Completed tool calls from previous step — do not repeat unnecessarily]\n");
                    for tc in tool_calls {
                        let args_str = serde_json::to_string(&tc.arguments).unwrap_or_default();
                        let res_str = match (&tc.output, &tc.error) {
                            (Some(o), _) => o.chars().take(1200).collect::<String>(),
                            (None, Some(e)) => format!("ERROR: {e}"),
                            (None, None) => "OK".to_owned(),
                        };
                        combined.push_str(&format!("- {}({}): {}\n", tc.name, args_str, res_str));
                    }
                }
                let visible = msg.visible_text();
                if !visible.trim().is_empty() {
                    if !combined.is_empty() {
                        combined.push('\n');
                    }
                    combined.push_str(&visible);
                }
                if !combined.is_empty() {
                    out.push(ChatMessage::assistant(combined));
                }
            }
        }
    }
    out
}

fn derive_title(prompt: &str) -> String {
    let first_line = prompt.lines().next().unwrap_or("").trim();
    let clean: String = first_line.chars().take(48).collect();
    if clean.is_empty() {
        "New Chat".to_owned()
    } else if first_line.chars().count() > 48 {
        format!("{clean}…")
    } else {
        clean
    }
}

fn merge_usage(acc: &mut AiUsage, u: &genai::chat::Usage) {
    let add = |cur: &mut Option<u32>, inc: Option<i32>| {
        if let Some(v) = inc.filter(|&n| n > 0) {
            *cur = Some(cur.unwrap_or(0).saturating_add(v as u32));
        }
    };
    add(&mut acc.prompt_tokens, u.prompt_tokens);
    add(&mut acc.completion_tokens, u.completion_tokens);
    add(&mut acc.total_tokens, u.total_tokens);
}
