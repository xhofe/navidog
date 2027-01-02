//! Central MCP policy persistence, Desktop-hosted Streamable HTTP MCP server control, and CLI installer bridge.

use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::{Arc, OnceLock};

use navidog_core::{ConfigStore, McpPolicy};
use navidog_mcp::{
    HttpServerManager, McpHttpStatus, McpRuntime, McpToolDescriptor, builtin_tool_catalog,
    ensure_http_token, peek_http_token, rotate_http_token,
};
use nsh_core::prelude::*;

use crate::cli_installer::{self, CliInstallResult, CliStatus};
use crate::{app_data_root, credential_vault, run_bg};

fn format_mcp_err(err: navidog_mcp::McpAppError) -> String {
    if err.code == "VAULT_LOCKED" || err.message.to_ascii_lowercase().contains("vault is locked") {
        format!("VAULT_LOCKED: {}", err.message)
    } else {
        err.to_string()
    }
}

fn mcp_http_manager() -> &'static Arc<HttpServerManager> {
    static MANAGER: OnceLock<Arc<HttpServerManager>> = OnceLock::new();
    MANAGER.get_or_init(|| Arc::new(HttpServerManager::new()))
}

fn mcp_runtime_for_desktop() -> McpRuntime {
    let root = app_data_root();
    let vault = Arc::new(credential_vault().clone());
    McpRuntime::with_vault(root, vault, navidog_mcp::RuntimeEnvOverrides::from_env())
}

fn paths_refer_to_same_file(left: &Path, right: &Path) -> bool {
    match (left.canonicalize(), right.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => left == right,
    }
}

pub(crate) fn is_macos_app_bundle_executable(path: &Path) -> bool {
    let mut saw_app = false;
    let mut saw_contents = false;
    for component in path.components() {
        let name = component.as_os_str().to_string_lossy();
        if name.ends_with(".app") {
            saw_app = true;
            saw_contents = false;
        } else if saw_app && name == "Contents" {
            saw_contents = true;
        } else if saw_contents && name == "MacOS" {
            return true;
        }
    }
    false
}

pub(crate) fn is_cli_candidate(path: &Path, current_exe: Option<&Path>) -> bool {
    if !path.is_file() {
        return false;
    }
    if current_exe.is_some_and(|cur| paths_refer_to_same_file(path, cur)) {
        return false;
    }
    !is_macos_app_bundle_executable(path)
}

pub(crate) fn first_cli_candidate(
    candidates: impl IntoIterator<Item = PathBuf>,
    current_exe: Option<&Path>,
) -> Option<String> {
    candidates
        .into_iter()
        .find(|path| is_cli_candidate(path, current_exe))
        .map(|path| path.display().to_string())
}

fn detect_navidog_cli_binary() -> Option<String> {
    let exe_name = if cfg!(windows) {
        "navidog.exe"
    } else {
        "navidog"
    };
    let current_exe = std::env::current_exe().ok();
    let mut candidates: Vec<PathBuf> = Vec::new();

    if let Some(cur) = current_exe.as_ref() {
        if let Some(parent) = cur.parent() {
            candidates.push(parent.join(exe_name));
        }
    }
    // Check Navidog's managed install directory before general PATH entries so a newly
    // installed CLI is preferred over an older stale binary earlier on PATH.
    if let Ok(install_dir) = cli_installer::default_install_dir() {
        candidates.push(install_dir.join(exe_name));
    }
    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            candidates.push(dir.join(exe_name));
        }
    }
    if let Some(home) = std::env::var_os("HOME") {
        let home = PathBuf::from(home);
        candidates.push(home.join(".local").join("bin").join(exe_name));
        candidates.push(home.join(".cargo").join("bin").join(exe_name));
    }
    #[cfg(target_os = "macos")]
    {
        candidates.push(PathBuf::from("/opt/homebrew/bin").join(exe_name));
        candidates.push(PathBuf::from("/usr/local/bin").join(exe_name));
    }

    first_cli_candidate(candidates, current_exe.as_deref())
}

/// Central MCP policy persistence and Desktop-hosted Streamable HTTP MCP server control.
#[module]
pub struct NavidogMcp;

#[module]
impl NavidogMcp {
    /// Loads `<data_dir>/mcp.json` (returning safe defaults when absent).
    pub fn get_policy() -> Result<McpPolicy, String> {
        let store = ConfigStore::new(app_data_root());
        let policy = store.load_mcp_policy().map_err(|e| format!("{e:#}"))?;
        Ok(policy)
    }

    /// Saves `mcp.json` and reconciles the Desktop Streamable HTTP server state accordingly.
    pub async fn save_policy(policy: McpPolicy) -> Result<McpHttpStatus, String> {
        let policy = policy;
        if policy.http.enabled {
            navidog_mcp::validate_http_config(&policy.http).map_err(|e| e.to_string())?;
        }
        let store = ConfigStore::new(app_data_root());
        store
            .save_mcp_policy(&policy)
            .map_err(|e| format!("{e:#}"))?;
        let mgr = Arc::clone(mcp_http_manager());
        run_bg(async move {
            let vault = credential_vault();
            if policy.http.enabled {
                let token = ensure_http_token(vault).map_err(format_mcp_err)?;
                // If bind fails after policy persistence, return the status carrying `lastError`
                // so the UI keeps `saved` in sync with disk instead of pretending nothing persisted.
                let status = match mgr
                    .start(mcp_runtime_for_desktop(), &policy.http, token.clone())
                    .await
                {
                    Ok(st) => st,
                    Err(_) => mgr.status(&policy.http, Some(token)).await,
                };
                Ok(status)
            } else {
                mgr.stop().await;
                let status = mgr.status(&policy.http, peek_http_token(vault)).await;
                Ok(status)
            }
        })
        .await
    }

    /// Returns the live status of the Desktop Streamable HTTP MCP server (auto-starting once if enabled).
    pub async fn http_status() -> Result<McpHttpStatus, String> {
        static AUTO_STARTED: std::sync::atomic::AtomicBool =
            std::sync::atomic::AtomicBool::new(false);
        let store = ConfigStore::new(app_data_root());
        let policy = store.load_mcp_policy().map_err(|e| format!("{e:#}"))?;
        let mgr = Arc::clone(mcp_http_manager());
        // Always consume the one-time auto-start gate on the first status call so a later
        // revisit to Settings never restarts an explicitly started listener and drops sessions.
        let first_check = !AUTO_STARTED.swap(true, Ordering::SeqCst);
        let should_autostart = first_check && policy.http.enabled;

        run_bg(async move {
            let vault = credential_vault();
            if should_autostart && !mgr.is_running().await {
                if let Ok(token) = ensure_http_token(vault) {
                    let _ = mgr
                        .start(mcp_runtime_for_desktop(), &policy.http, token)
                        .await;
                }
            }
            let status = mgr.status(&policy.http, peek_http_token(vault)).await;
            Ok(status)
        })
        .await
    }

    /// Explicitly starts (or restarts) the Desktop Streamable HTTP MCP server using saved `mcp.json`.
    pub async fn start_http() -> Result<McpHttpStatus, String> {
        let store = ConfigStore::new(app_data_root());
        let mut policy = store.load_mcp_policy().map_err(|e| format!("{e:#}"))?;
        policy.http.enabled = true;
        navidog_mcp::validate_http_config(&policy.http).map_err(|e| e.to_string())?;
        let mgr = Arc::clone(mcp_http_manager());
        let mgr_for_rollback = Arc::clone(&mgr);
        let status = run_bg(async move {
            let vault = credential_vault();
            let token = ensure_http_token(vault).map_err(format_mcp_err)?;
            mgr.start(mcp_runtime_for_desktop(), &policy.http, token)
                .await
                .map_err(|e| e.to_string())
        })
        .await?;
        let persist_res: Result<(), String> = (|| {
            let mut persisted = store.load_mcp_policy().map_err(|e| format!("{e:#}"))?;
            persisted.http.enabled = true;
            store
                .save_mcp_policy(&persisted)
                .map_err(|e| format!("{e:#}"))
        })();
        if let Err(err) = persist_res {
            let _ = run_bg(async move {
                mgr_for_rollback.stop().await;
                Ok(())
            })
            .await;
            return Err(err);
        }
        Ok(status)
    }

    /// Stops the Desktop Streamable HTTP MCP server and marks `http.enabled = false`.
    pub async fn stop_http() -> Result<McpHttpStatus, String> {
        let store = ConfigStore::new(app_data_root());
        let mut policy = store.load_mcp_policy().map_err(|e| format!("{e:#}"))?;
        policy.http.enabled = false;
        store
            .save_mcp_policy(&policy)
            .map_err(|e| format!("{e:#}"))?;
        let mgr = Arc::clone(mcp_http_manager());
        run_bg(async move {
            mgr.stop().await;
            let status = mgr
                .status(&policy.http, peek_http_token(credential_vault()))
                .await;
            Ok(status)
        })
        .await
    }

    /// Rotates the encrypted Streamable HTTP Bearer Token and updates any running server immediately.
    pub async fn rotate_http_token() -> Result<McpHttpStatus, String> {
        let store = ConfigStore::new(app_data_root());
        let policy = store.load_mcp_policy().map_err(|e| format!("{e:#}"))?;
        let mgr = Arc::clone(mcp_http_manager());
        run_bg(async move {
            let vault = credential_vault();
            let token = rotate_http_token(vault).map_err(format_mcp_err)?;
            mgr.update_live_token(&token).await;
            let status = mgr.status(&policy.http, Some(token)).await;
            Ok(status)
        })
        .await
    }

    /// Returns the complete catalog of built-in `navidog_*` MCP tools for Settings -> MCP UI.
    pub fn list_tool_catalog() -> Result<Vec<McpToolDescriptor>, String> {
        Ok(builtin_tool_catalog())
    }

    /// Detects the installed `navidog` CLI binary path if present on PATH or standard locations.
    pub fn detect_cli_path() -> Result<Option<String>, String> {
        Ok(detect_navidog_cli_binary())
    }

    /// Returns detected `navidog` CLI path, installed version, PATH membership, and default install directory.
    /// Runs off the engine thread because probing `--version` spawns a child process.
    pub async fn get_cli_status() -> Result<CliStatus, String> {
        run_bg(async move {
            tokio::task::spawn_blocking(|| {
                cli_installer::build_cli_status(detect_navidog_cli_binary())
            })
            .await
            .map_err(|e| format!("CLI status probe failed: {e}"))
        })
        .await
    }

    /// Downloads and installs the `navidog` CLI binary matching `app_version` from GitHub Releases.
    pub async fn install_cli(app_version: String) -> Result<CliInstallResult, String> {
        run_bg(async move { cli_installer::install_cli_from_github(&app_version).await }).await
    }
}
