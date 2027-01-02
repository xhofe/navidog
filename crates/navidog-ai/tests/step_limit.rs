//! Drives `run_ai_turn` against a local OpenAI-compatible server.

use std::sync::{Arc, Mutex};

use navidog_ai::{AiStreamEvent, AiTurnContext, AiTurnRequest, TurnCheckpoints, run_ai_turn};
use navidog_core::{
    AiApprovalMode, AiMode, AiProfile, AiProviderKind, AiStore, ConnectionConfig, Dialect,
};
use navidog_db::{ConnectSecrets, Driver, Session};
use navidog_sqlite::SqliteDriver;
use serde_json::{Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio_util::sync::CancellationToken;

struct Request {
    user_agent: String,
    body: Value,
}

fn sse(chunks: &[Value]) -> String {
    let mut out = String::new();
    for chunk in chunks {
        out.push_str(&format!("data: {chunk}\n\n"));
    }
    out.push_str("data: [DONE]\n\n");
    out
}

fn tool_call_reply(ids: &[&str]) -> String {
    let calls: Vec<Value> = ids
        .iter()
        .enumerate()
        .map(|(i, id)| {
            json!({ "index": i, "id": id, "type": "function",
                    "function": { "name": "list_tables", "arguments": "{}" } })
        })
        .collect();
    sse(&[
        json!({ "choices": [{ "index": 0, "delta": { "role": "assistant", "tool_calls": calls } }] }),
        json!({ "choices": [{ "index": 0, "delta": {}, "finish_reason": "tool_calls" }] }),
    ])
}

fn text_reply(text: &str) -> String {
    sse(&[
        json!({ "choices": [{ "index": 0, "delta": { "role": "assistant", "content": text } }] }),
        json!({ "choices": [{ "index": 0, "delta": {}, "finish_reason": "stop" }] }),
    ])
}

/// Answers each request with the next scripted reply and records what was asked.
async fn serve(replies: Vec<String>) -> (String, Arc<Mutex<Vec<Request>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}/v1/", listener.local_addr().unwrap());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = Arc::clone(&seen);
    tokio::spawn(async move {
        for reply in replies {
            let (mut sock, _) = listener.accept().await.unwrap();
            let mut raw = Vec::new();
            let mut buf = [0u8; 8192];
            let (head, body) = loop {
                let n = sock.read(&mut buf).await.unwrap();
                raw.extend_from_slice(&buf[..n]);
                let Some(at) = raw.windows(4).position(|w| w == b"\r\n\r\n") else {
                    continue;
                };
                let head = String::from_utf8_lossy(&raw[..at]).to_lowercase();
                let len: usize = head
                    .lines()
                    .find_map(|l| l.strip_prefix("content-length:"))
                    .map(|v| v.trim().parse().unwrap())
                    .unwrap_or(0);
                if raw.len() >= at + 4 + len {
                    break (head, raw[at + 4..at + 4 + len].to_vec());
                }
            };
            log.lock().unwrap().push(Request {
                user_agent: head
                    .lines()
                    .find_map(|l| l.strip_prefix("user-agent:"))
                    .unwrap_or("")
                    .trim()
                    .to_owned(),
                body: serde_json::from_slice(&body).unwrap(),
            });
            let head = "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\n\r\n";
            sock.write_all(format!("{head}{reply}").as_bytes()).await.unwrap();
            let _ = sock.shutdown().await;
        }
    });
    (base, seen)
}

struct Fixture {
    store: AiStore,
    profile: AiProfile,
    connection: ConnectionConfig,
    session: Box<dyn Session>,
    checkpoints: TurnCheckpoints,
    _dir: tempfile::TempDir,
}

impl Fixture {
    async fn new(base_url: String) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let mut connection = ConnectionConfig::new("test", Dialect::Sqlite);
        connection.sqlite_path = Some(":memory:".into());
        let session = SqliteDriver
            .connect(&connection, &ConnectSecrets::default())
            .await
            .unwrap();
        let mut profile = AiProfile::new("mock", AiProviderKind::OpenAiCompatible);
        profile.base_url = Some(base_url);
        Self {
            store: AiStore::new(dir.path()),
            profile,
            connection,
            session,
            checkpoints: TurnCheckpoints::default(),
            _dir: dir,
        }
    }

    async fn run(
        &self,
        conversation_id: Option<String>,
        max_steps: usize,
    ) -> Vec<AiStreamEvent> {
        self.run_with(conversation_id, max_steps, Some(1), Some("key".into()))
            .await
    }

    async fn run_with(
        &self,
        conversation_id: Option<String>,
        max_steps: usize,
        session_id: Option<u64>,
        api_key: Option<String>,
    ) -> Vec<AiStreamEvent> {
        let events = Arc::new(Mutex::new(Vec::new()));
        let sink = Arc::clone(&events);
        let continue_turn = conversation_id.is_some();
        run_ai_turn(
            AiTurnRequest {
                conversation_id,
                profile_id: None,
                model_override: None,
                mode: AiMode::Agent,
                approval_mode: AiApprovalMode::ReadAuto,
                prompt: if continue_turn { String::new() } else { "which tables?".into() },
                mentions: vec![],
                connection_id: Some(self.connection.id.clone()),
                database: Some("main".into()),
                schema: None,
                active_sql: None,
                last_error: None,
                continue_turn,
            },
            AiTurnContext {
                store: &self.store,
                profile: &self.profile,
                api_key,
                connection: Some(&self.connection),
                session: Some(self.session.as_ref()),
                session_id,
                server_version: None,
                max_schema_tables: 10,
                max_agent_steps: max_steps,
                emit: Arc::new(move |ev| sink.lock().unwrap().push(ev)),
                register_approval: Arc::new(|_| tokio::sync::oneshot::channel().1),
                cancel: CancellationToken::new(),
                checkpoints: &self.checkpoints,
            },
        )
        .await
        .unwrap();
        std::mem::take(&mut *events.lock().unwrap())
    }
}

fn paused_conversation(events: &[AiStreamEvent]) -> Option<(String, usize)> {
    events.iter().find_map(|ev| match ev {
        AiStreamEvent::StepLimitReached {
            conversation_id,
            steps_used,
        } => Some((conversation_id.clone(), *steps_used)),
        _ => None,
    })
}

fn tool_results(events: &[AiStreamEvent]) -> Vec<String> {
    events
        .iter()
        .filter_map(|ev| match ev {
            AiStreamEvent::ToolResult { call_id, .. } => Some(call_id.clone()),
            _ => None,
        })
        .collect()
}

#[tokio::test]
async fn continue_runs_the_pending_calls_before_asking_the_model_again() {
    let (base, seen) = serve(vec![
        tool_call_reply(&["call-a", "call-b"]),
        tool_call_reply(&["call-c"]),
        text_reply("done"),
    ])
    .await;
    let fx = Fixture::new(base).await;

    let first = fx.run(None, 1).await;
    let (conversation_id, steps) = paused_conversation(&first).expect("should pause");
    assert_eq!(tool_results(&first), ["call-a", "call-b"], "a batch is never cut short");
    assert_eq!(steps, 2);
    assert_eq!(seen.lock().unwrap().len(), 2);

    let second = fx.run(Some(conversation_id), 5).await;
    assert!(
        !second.iter().any(|ev| matches!(ev, AiStreamEvent::Error { .. })),
        "{second:?}"
    );
    assert_eq!(tool_results(&second), ["call-c"]);

    let seen = seen.lock().unwrap();
    assert_eq!(seen.len(), 3, "only the final answer needed another request");
    assert!(seen.iter().all(|r| r.user_agent.starts_with("navidog/")));
    let transcript = seen[2].body["messages"].as_array().unwrap();
    let earlier = seen[1].body["messages"].as_array().unwrap();
    assert_eq!(&transcript[..earlier.len()], &earlier[..], "transcript resumes unchanged");
    let answered: Vec<&str> = transcript
        .iter()
        .filter_map(|m| m["tool_call_id"].as_str())
        .collect();
    assert_eq!(answered, ["call-a", "call-b", "call-c"]);
    assert!(!seen[2].body["messages"].to_string().contains("Continue from where"));
}

#[tokio::test]
async fn continue_without_a_checkpoint_rebuilds_from_history() {
    let (base, seen) = serve(vec![
        tool_call_reply(&["call-a"]),
        tool_call_reply(&["call-b"]),
        text_reply("done"),
    ])
    .await;
    let fx = Fixture::new(base).await;
    let (conversation_id, _) = paused_conversation(&fx.run(None, 1).await).unwrap();
    fx.checkpoints.discard(&conversation_id);

    fx.run(Some(conversation_id), 5).await;
    let seen = seen.lock().unwrap();
    assert!(seen[2].body["messages"].to_string().contains("Continue from where"));
}

#[tokio::test]
async fn continue_rejects_checkpoint_when_session_is_replaced() {
    let (base, seen) = serve(vec![
        tool_call_reply(&["call-a"]),
        tool_call_reply(&["call-stale"]),
        text_reply("rebuilt"),
    ])
    .await;
    let fx = Fixture::new(base).await;
    let (conversation_id, _) = paused_conversation(&fx.run_with(None, 1, Some(10), Some("key".into())).await).unwrap();

    // Reconnect under the same connection_id produces a new session_id (11); stale pending calls must not execute.
    let second = fx.run_with(Some(conversation_id), 5, Some(11), Some("key".into())).await;
    assert!(tool_results(&second).is_empty(), "stale pending call must not execute on replaced session");
    let seen = seen.lock().unwrap();
    assert!(seen[2].body["messages"].to_string().contains("Continue from where"));
}

#[tokio::test]
async fn continue_preserves_checkpoint_when_client_config_fails() {
    let (base, seen) = serve(vec![
        tool_call_reply(&["call-a"]),
        tool_call_reply(&["call-b"]),
        text_reply("done"),
    ])
    .await;
    let mut fx = Fixture::new(base).await;
    fx.profile.provider = AiProviderKind::OpenAi;
    let (conversation_id, _) = paused_conversation(&fx.run_with(None, 1, Some(1), Some("key".into())).await).unwrap();

    // Missing API key fails client validation before consuming the checkpoint.
    let err_events = fx.run_with(Some(conversation_id.clone()), 5, Some(1), None).await;
    assert!(
        err_events.iter().any(|ev| matches!(ev, AiStreamEvent::Error { code, .. } if code == "config_error")),
        "expected config_error when API key is missing: {err_events:?}"
    );

    // Restoring the key and retrying Continue resumes from the preserved checkpoint.
    let resumed = fx.run_with(Some(conversation_id), 5, Some(1), Some("key".into())).await;
    assert_eq!(tool_results(&resumed), ["call-b"]);
    let seen = seen.lock().unwrap();
    assert_eq!(seen.len(), 3);
    assert!(!seen[2].body["messages"].to_string().contains("Continue from where"));
}
