use std::net::SocketAddr;
use std::sync::{Arc, RwLock};
use std::time::Duration;

use axum::Router;
use axum::extract::{Request, State};
use axum::http::{Method, StatusCode, header};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use navidog_core::{MCP_HTTP_TOKEN_SECRET_SLOT, McpHttpConfig, SecretVault};
use rand::Rng;
use rmcp::transport::streamable_http_server::session::never::NeverSessionManager;
use rmcp::transport::streamable_http_server::{StreamableHttpServerConfig, StreamableHttpService};
use serde::{Deserialize, Serialize};
use subtle::ConstantTimeEq;
use tokio::net::TcpListener;
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

use crate::error::{AppResult, McpAppError};
use crate::server::NavidogMcpServer;
use crate::session::{SessionManager, try_unlock_vault_from_env};
use crate::tools::McpRuntime;

const HTTP_SHUTDOWN_GRACE_PERIOD: Duration = Duration::from_secs(3);

/// Live status snapshot of the Streamable HTTP MCP server exposed to Desktop Settings UI.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject))]
#[serde(rename_all = "camelCase")]
pub struct McpHttpStatus {
    pub running: bool,
    pub endpoint: Option<String>,
    pub bind_host: String,
    pub port: u16,
    pub path: String,
    pub token: Option<String>,
    pub last_error: Option<String>,
}

/// Generates a 256-bit cryptographically random hex Bearer Token.
pub fn generate_bearer_token() -> String {
    let mut bytes = [0u8; 32];
    rand::rng().fill_bytes(&mut bytes);
    hex::encode(bytes)
}

/// Loads the existing HTTP Bearer Token from `SecretVault`, or creates and persists one if absent.
pub fn ensure_http_token(vault: &SecretVault) -> AppResult<String> {
    try_unlock_vault_from_env(vault)?;
    if let Ok(Some(existing)) = vault.get_named_secret(MCP_HTTP_TOKEN_SECRET_SLOT) {
        if !existing.trim().is_empty() {
            return Ok(existing);
        }
    }
    let token = generate_bearer_token();
    vault
        .set_named_secret(MCP_HTTP_TOKEN_SECRET_SLOT, &token)
        .map_err(|e| McpAppError::connection_store(format!("failed to persist HTTP token: {e}")))?;
    Ok(token)
}

/// Rotates the HTTP Bearer Token in `SecretVault`, invalidating the old token immediately on reload.
pub fn rotate_http_token(vault: &SecretVault) -> AppResult<String> {
    try_unlock_vault_from_env(vault)?;
    let token = generate_bearer_token();
    vault
        .set_named_secret(MCP_HTTP_TOKEN_SECRET_SLOT, &token)
        .map_err(|e| McpAppError::connection_store(format!("failed to rotate HTTP token: {e}")))?;
    Ok(token)
}

/// Reads the currently stored HTTP Bearer Token without modifying the vault.
pub fn peek_http_token(vault: &SecretVault) -> Option<String> {
    vault
        .get_named_secret(MCP_HTTP_TOKEN_SECRET_SLOT)
        .ok()
        .flatten()
        .filter(|s| !s.trim().is_empty())
}

#[derive(Clone)]
struct AuthMiddlewareState {
    token: Arc<RwLock<String>>,
}

async fn bearer_auth_and_method_guard(
    State(state): State<AuthMiddlewareState>,
    request: Request,
    next: Next,
) -> Response {
    if request.method() != Method::POST {
        return (
            StatusCode::METHOD_NOT_ALLOWED,
            [(header::ALLOW, "POST")],
            "Method Not Allowed: stateless Streamable HTTP MCP endpoint only accepts POST",
        )
            .into_response();
    }

    let expected = state
        .token
        .read()
        .map(|g| g.clone())
        .unwrap_or_default();
    let provided = request
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer ").or_else(|| v.strip_prefix("bearer ")))
        .map(str::trim);

    let authorized = match provided {
        Some(actual) if !expected.is_empty() && actual.len() == expected.len() => {
            bool::from(actual.as_bytes().ct_eq(expected.as_bytes()))
        }
        _ => false,
    };

    if !authorized {
        return (
            StatusCode::UNAUTHORIZED,
            [(header::WWW_AUTHENTICATE, "Bearer")],
            "Unauthorized: missing or invalid Bearer token",
        )
            .into_response();
    }

    next.run(request).await
}

/// Validates bind configuration before starting the HTTP listener.
pub fn validate_http_config(config: &McpHttpConfig) -> AppResult<SocketAddr> {
    if !config.is_loopback_bind() {
        if !config.allow_remote {
            return Err(McpAppError::invalid_argument(
                "non-loopback bind_host requires allow_remote = true",
            ));
        }
        if config.allowed_hosts.is_empty() {
            return Err(McpAppError::invalid_argument(
                "non-loopback bind_host requires at least one explicit entry in allowed_hosts",
            ));
        }
    }

    let host = config.bind_host.trim();
    let resolved_host = if host.eq_ignore_ascii_case("localhost") {
        "127.0.0.1"
    } else {
        host
    };
    let bind_str = if resolved_host.contains(':') && !resolved_host.starts_with('[') {
        format!("[{resolved_host}]:{}", config.port)
    } else {
        format!("{resolved_host}:{}", config.port)
    };
    bind_str.parse::<SocketAddr>().map_err(|e| {
        McpAppError::invalid_argument(format!("invalid HTTP bind address '{bind_str}': {e}"))
    })
}

fn build_http_router(
    runtime: McpRuntime,
    config: &McpHttpConfig,
    token_state: Arc<RwLock<String>>,
    ct: CancellationToken,
) -> Router {
    let mut allowed_hosts = vec![
        "localhost".to_owned(),
        "127.0.0.1".to_owned(),
        "::1".to_owned(),
    ];
    for host in &config.allowed_hosts {
        let trimmed = host.trim();
        if !trimmed.is_empty() && !allowed_hosts.iter().any(|h| h == trimmed) {
            allowed_hosts.push(trimmed.to_owned());
        }
    }

    let allowed_origins: Vec<String> = config
        .allowed_origins
        .iter()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .collect();

    let mut http_cfg = StreamableHttpServerConfig::default().enforce_origin_validation();
    http_cfg.legacy_session_mode = false;
    http_cfg.json_response = true;
    http_cfg.cancellation_token = ct;
    http_cfg.allowed_hosts = allowed_hosts;
    http_cfg.allowed_origins = allowed_origins;

    let mcp_service = StreamableHttpService::new(
        move || Ok(NavidogMcpServer::new(runtime.clone())),
        Arc::new(NeverSessionManager::default()),
        http_cfg,
    );

    let path = config.normalized_path();
    Router::new()
        .route_service(&path, mcp_service)
        .layer(middleware::from_fn_with_state(
            AuthMiddlewareState { token: token_state },
            bearer_auth_and_method_guard,
        ))
}

struct RunningHttpServer {
    endpoint: String,
    bind_host: String,
    port: u16,
    path: String,
    token_state: Arc<RwLock<String>>,
    ct: CancellationToken,
    sessions: Arc<SessionManager>,
    join_handle: tokio::task::JoinHandle<()>,
}

/// Manages a live embedded Streamable HTTP MCP server (used by Desktop Settings and tests).
#[derive(Default)]
pub struct HttpServerManager {
    /// Serializes full start/stop transitions so overlapping starts cannot leak a listener.
    lifecycle: Mutex<()>,
    inner: Mutex<HttpManagerState>,
}

#[derive(Default)]
struct HttpManagerState {
    running: Option<RunningHttpServer>,
    last_error: Option<String>,
}

impl HttpServerManager {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn is_running(&self) -> bool {
        self.inner.lock().await.running.is_some()
    }

    async fn stop_unlocked(&self) {
        let active = self.inner.lock().await.running.take();
        if let Some(mut server) = active {
            server.ct.cancel();
            if tokio::time::timeout(HTTP_SHUTDOWN_GRACE_PERIOD, &mut server.join_handle)
                .await
                .is_err()
            {
                // Force-close stalled in-flight HTTP connections so Stop / restart never hangs.
                server.join_handle.abort();
                let _ = server.join_handle.await;
            }
            server.sessions.close_all().await;
        }
    }

    pub async fn start(
        &self,
        runtime: McpRuntime,
        config: &McpHttpConfig,
        token: String,
    ) -> AppResult<McpHttpStatus> {
        let _lifecycle_guard = self.lifecycle.lock().await;
        self.stop_unlocked().await;

        let addr = match validate_http_config(config) {
            Ok(a) => a,
            Err(err) => {
                self.inner.lock().await.last_error = Some(err.message.clone());
                return Err(err);
            }
        };

        let listener = match TcpListener::bind(addr).await {
            Ok(l) => l,
            Err(err) => {
                let msg = format!("failed to bind {addr}: {err}");
                self.inner.lock().await.last_error = Some(msg.clone());
                return Err(McpAppError::runtime(msg));
            }
        };

        let local_addr = listener.local_addr().unwrap_or(addr);
        let path = config.normalized_path();
        let host_display = if local_addr.ip().is_ipv6() {
            format!("[{}]", local_addr.ip())
        } else {
            local_addr.ip().to_string()
        };
        let endpoint = format!("http://{host_display}:{}{path}", local_addr.port());

        let token_state = Arc::new(RwLock::new(token.clone()));
        let ct = CancellationToken::new();
        let router = build_http_router(runtime.clone(), config, Arc::clone(&token_state), ct.clone());
        let shutdown_ct = ct.clone();
        let sessions = runtime.sessions().clone();
        let task_sessions = Arc::clone(&sessions);

        let join_handle = tokio::spawn(async move {
            let _ = axum::serve(listener, router)
                .with_graceful_shutdown(async move {
                    shutdown_ct.cancelled().await;
                })
                .await;
            task_sessions.close_all().await;
        });

        let status = McpHttpStatus {
            running: true,
            endpoint: Some(endpoint.clone()),
            bind_host: config.bind_host.clone(),
            port: local_addr.port(),
            path: path.clone(),
            token: Some(token),
            last_error: None,
        };

        let mut guard = self.inner.lock().await;
        guard.last_error = None;
        guard.running = Some(RunningHttpServer {
            endpoint,
            bind_host: config.bind_host.clone(),
            port: local_addr.port(),
            path,
            token_state,
            ct,
            sessions,
            join_handle,
        });
        Ok(status)
    }

    pub async fn stop(&self) {
        let _lifecycle_guard = self.lifecycle.lock().await;
        self.stop_unlocked().await;
    }

    /// Updates the live Bearer Token in memory immediately without restarting the socket.
    pub async fn update_live_token(&self, new_token: &str) {
        let guard = self.inner.lock().await;
        if let Some(ref server) = guard.running {
            if let Ok(mut tok) = server.token_state.write() {
                *tok = new_token.to_owned();
            }
        }
    }

    pub async fn status(&self, config: &McpHttpConfig, stored_token: Option<String>) -> McpHttpStatus {
        let guard = self.inner.lock().await;
        if let Some(ref server) = guard.running {
            let live_token = server
                .token_state
                .read()
                .ok()
                .map(|g| g.clone())
                .or(stored_token);
            McpHttpStatus {
                running: true,
                endpoint: Some(server.endpoint.clone()),
                bind_host: server.bind_host.clone(),
                port: server.port,
                path: server.path.clone(),
                token: live_token,
                last_error: None,
            }
        } else {
            McpHttpStatus {
                running: false,
                endpoint: None,
                bind_host: config.bind_host.clone(),
                port: config.port,
                path: config.normalized_path(),
                token: stored_token,
                last_error: guard.last_error.clone(),
            }
        }
    }
}

/// Runs the Streamable HTTP MCP server in the foreground until Ctrl-C / SIGTERM (used by CLI).
pub async fn serve_http_blocking(
    runtime: McpRuntime,
    config: &McpHttpConfig,
    token: String,
) -> AppResult<()> {
    let addr = validate_http_config(config)?;
    let listener = TcpListener::bind(addr)
        .await
        .map_err(|e| McpAppError::runtime(format!("failed to bind {addr}: {e}")))?;
    let local_addr = listener.local_addr().unwrap_or(addr);
    let path = config.normalized_path();
    eprintln!(
        "Navidog MCP Streamable HTTP listening on http://{}{path}",
        local_addr
    );

    let token_state = Arc::new(RwLock::new(token));
    let ct = CancellationToken::new();
    let router = build_http_router(runtime.clone(), config, token_state, ct.clone());
    let shutdown_ct = ct.clone();
    let sessions = runtime.sessions().clone();

    axum::serve(listener, router)
        .with_graceful_shutdown(async move {
            let _ = tokio::signal::ctrl_c().await;
            shutdown_ct.cancel();
        })
        .await
        .map_err(|e| McpAppError::runtime(format!("HTTP server error: {e}")))?;

    sessions.close_all().await;
    Ok(())
}
