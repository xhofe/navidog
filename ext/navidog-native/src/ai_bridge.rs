//! AI assistant profiles, encrypted API key storage, conversation persistence, and streaming execution.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

use navidog_ai::{
    AiStreamEvent, AiTestResult, AiTurnContext, AiTurnRequest, TurnCheckpoints, fetch_models, run_ai_turn,
    test_profile,
};
use navidog_core::{
    AiConversation, AiConversationSummary, AiProfile, AiSettingsConfig, AiStore, ConfigStore,
    CryptoError, ai_profile_secret_slot,
};
use nsh_core::prelude::*;
use tokio::sync::{mpsc, oneshot};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::{app_data_root, credential_vault, get_session, run_bg};

fn active_ai_runs() -> &'static Mutex<HashMap<String, CancellationToken>> {
    static RUNS: OnceLock<Mutex<HashMap<String, CancellationToken>>> = OnceLock::new();
    RUNS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn pending_ai_approvals() -> &'static Mutex<HashMap<String, oneshot::Sender<bool>>> {
    static APPROVALS: OnceLock<Mutex<HashMap<String, oneshot::Sender<bool>>>> = OnceLock::new();
    APPROVALS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn paused_ai_turns() -> &'static TurnCheckpoints {
    static PAUSED: OnceLock<TurnCheckpoints> = OnceLock::new();
    PAUSED.get_or_init(TurnCheckpoints::default)
}

fn format_vault_err(err: anyhow::Error) -> String {
    if err
        .downcast_ref::<CryptoError>()
        .is_some_and(|e| matches!(e, CryptoError::Locked))
        || err.to_string().to_ascii_lowercase().contains("locked")
    {
        format!("VAULT_LOCKED: {err}")
    } else {
        format!("{err:#}")
    }
}

fn enrich_ai_profiles(mut profiles: Vec<AiProfile>) -> Vec<AiProfile> {
    let vault = credential_vault();
    for p in &mut profiles {
        let slot = ai_profile_secret_slot(&p.id);
        p.has_api_key = vault.has_named_secret(&slot).unwrap_or(false);
    }
    profiles
}

fn resolve_profile_api_key(
    profile: &AiProfile,
    override_key: Option<String>,
) -> Result<Option<String>, String> {
    if let Some(k) = override_key
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
    {
        return Ok(Some(k));
    }
    let slot = ai_profile_secret_slot(&profile.id);
    credential_vault()
        .get_named_secret(&slot)
        .map_err(format_vault_err)
}

/// AI assistant profiles, encrypted API key storage, conversation persistence, and streaming execution.
#[module]
pub struct NavidogAi;

#[module]
impl NavidogAi {
    /// Lists all configured AI provider profiles with `hasApiKey` populated from the vault.
    pub fn list_profiles() -> Result<Vec<AiProfile>, String> {
        let store = AiStore::new(app_data_root());
        let profiles = store.load_profiles().map_err(|e| format!("{e:#}"))?;
        Ok(enrich_ai_profiles(profiles).into_iter().collect())
    }

    /// Saves or updates an AI provider profile and optionally stores or clears its API key in the secret vault.
    pub fn save_profile(
        profile: AiProfile,
        api_key: Option<String>,
        clear_api_key: bool,
    ) -> Result<Vec<AiProfile>, String> {
        let mut profile = profile;
        if profile.id.trim().is_empty() {
            profile.id = Uuid::new_v4().to_string();
        }
        profile.models = profile
            .models
            .into_iter()
            .map(|m| m.trim().to_owned())
            .filter(|m| !m.is_empty())
            .collect();
        if profile.models.is_empty() {
            return Err("At least one model must be configured for this provider.".into());
        }

        let slot = ai_profile_secret_slot(&profile.id);
        let vault = credential_vault();
        let store = AiStore::new(app_data_root());

        // Delete cleared key before updating endpoint settings (and restore on profile-write failure)
        // so a failed vault deletion can never leave an old API key attached to a newly saved base_url.
        if clear_api_key {
            let prev_key = vault.get_named_secret(&slot).map_err(format_vault_err)?;
            if prev_key.is_some() {
                vault.delete_named_secret(&slot).map_err(format_vault_err)?;
            }
            match store.upsert_profile(profile) {
                Ok(updated) => {
                    return Ok(enrich_ai_profiles(updated).into_iter().collect());
                }
                Err(err) => {
                    if let Some(old) = prev_key {
                        if let Err(restore_err) = vault.set_named_secret(&slot, &old) {
                            return Err(format!(
                                "Failed to save AI profile ({err:#}), and failed to restore the cleared API key ({}). Please re-enter the API key.",
                                format_vault_err(restore_err)
                            ));
                        }
                    }
                    return Err(format!("{err:#}"));
                }
            }
        }

        let new_key = api_key
            .map(|s| s.trim().to_owned())
            .filter(|s| !s.is_empty());
        let prev_key = if new_key.is_some() {
            vault.get_named_secret(&slot).map_err(format_vault_err)?
        } else {
            None
        };
        if let Some(ref key) = new_key {
            vault
                .set_named_secret(&slot, key)
                .map_err(format_vault_err)?;
        }
        match store.upsert_profile(profile) {
            Ok(updated) => Ok(enrich_ai_profiles(updated).into_iter().collect()),
            Err(err) => {
                if new_key.is_some() {
                    if let Some(old) = prev_key {
                        let _ = vault.set_named_secret(&slot, &old);
                    } else {
                        let _ = vault.delete_named_secret(&slot);
                    }
                }
                Err(format!("{err:#}"))
            }
        }
    }

    /// Deletes an AI provider profile and its stored API key.
    pub fn delete_profile(id: String) -> Result<Vec<AiProfile>, String> {
        let store = AiStore::new(app_data_root());
        let slot = ai_profile_secret_slot(&id);
        // Fail before deleting the profile if the vault cannot remove the stored key (idempotent if absent).
        credential_vault()
            .delete_named_secret(&slot)
            .map_err(format_vault_err)?;
        let updated = store.delete_profile(&id).map_err(|e| format!("{e:#}"))?;
        if let Ok(mut settings) = store.load_settings()
            && settings.active_profile_id.as_deref() == Some(id.as_str())
        {
            settings.active_profile_id = updated.first().map(|p| p.id.clone());
            settings.active_model = updated.first().map(|p| p.primary_model().to_owned());
            let _ = store.save_settings(&settings);
        }
        Ok(enrich_ai_profiles(updated).into_iter().collect())
    }

    /// Loads global AI assistant settings.
    pub fn get_settings() -> Result<AiSettingsConfig, String> {
        let store = AiStore::new(app_data_root());
        let settings = store.load_settings().map_err(|e| format!("{e:#}"))?;
        Ok(settings)
    }

    /// Saves global AI assistant settings.
    pub fn save_settings(settings: AiSettingsConfig) -> Result<(), String> {
        let store = AiStore::new(app_data_root());
        store.save_settings(&settings).map_err(|e| format!("{e:#}"))
    }

    /// Tests connectivity and credentials for an AI profile.
    pub async fn test_profile(
        profile: AiProfile,
        api_key_override: Option<String>,
    ) -> Result<AiTestResult, String> {
        let profile = profile;
        let api_key = resolve_profile_api_key(&profile, api_key_override)?;
        run_bg(async move {
            let res = test_profile(&profile, api_key).await;
            Ok(res)
        })
        .await
    }

    /// Dynamically fetches available model names for an AI profile, falling back to built-in presets.
    pub async fn fetch_models(
        profile: AiProfile,
        api_key_override: Option<String>,
    ) -> Result<Vec<String>, String> {
        let profile = profile;
        let api_key = resolve_profile_api_key(&profile, api_key_override)?;
        run_bg(async move {
            fetch_models(&profile, api_key)
                .await
                .map_err(|e| format!("{e:#}"))
        })
        .await
    }

    /// Lists persisted conversation headers scoped to a connection id (or `"__global__"`).
    pub fn list_conversations(connection_id: String) -> Result<Vec<AiConversationSummary>, String> {
        let store = AiStore::new(app_data_root());
        let list = store
            .list_conversations(&connection_id)
            .map_err(|e| format!("{e:#}"))?;
        Ok(list.into_iter().collect())
    }

    /// Loads a full persisted AI conversation by id.
    pub fn load_conversation(id: String) -> Result<Option<AiConversation>, String> {
        let store = AiStore::new(app_data_root());
        let conv = store.load_conversation(&id).map_err(|e| format!("{e:#}"))?;
        Ok(conv)
    }

    /// Deletes a single persisted AI conversation by id.
    pub fn delete_conversation(id: String) -> Result<(), String> {
        paused_ai_turns().discard(&id);
        let store = AiStore::new(app_data_root());
        store.delete_conversation(&id).map_err(|e| format!("{e:#}"))
    }

    /// Clears all persisted AI conversations scoped to a connection id.
    pub fn clear_conversations(connection_id: String) -> Result<(), String> {
        let store = AiStore::new(app_data_root());
        if let Ok(list) = store.list_conversations(&connection_id) {
            for item in list {
                paused_ai_turns().discard(&item.id);
            }
        }
        store
            .clear_conversations(&connection_id)
            .map_err(|e| format!("{e:#}"))
    }

    /// Executes one streaming AI turn (and Agent tool loop when enabled), pushing typed events to `on_event`.
    pub async fn run_turn(
        run_id: String,
        request: AiTurnRequest,
        #[args(event)] on_event: Callback<AiStreamEvent>,
    ) -> Result<(), String> {
        let mut req = request;
        let root = app_data_root();
        let ai_store = AiStore::new(&root);
        let settings = ai_store.load_settings().map_err(|e| format!("{e:#}"))?;
        let profiles = ai_store.load_profiles().map_err(|e| format!("{e:#}"))?;

        let target_profile_id = req
            .profile_id
            .clone()
            .or_else(|| settings.active_profile_id.clone());
        let profile = target_profile_id
            .as_deref()
            .and_then(|pid| profiles.iter().find(|p| p.id == pid))
            .or_else(|| profiles.first())
            .cloned()
            .ok_or_else(|| {
                "NO_AI_PROFILE: Configure an AI provider profile in Settings first.".to_owned()
            })?;

        if req
            .model_override
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .is_none()
        {
            req.model_override = settings
                .active_model
                .clone()
                .filter(|m| profile.models.iter().any(|pm| pm == m))
                .or_else(|| Some(profile.primary_model().to_owned()));
        }

        let api_key = resolve_profile_api_key(&profile, None)?;

        // Fail closed when a scoped turn cannot load its connection policy or the connection is missing.
        let connection = if let Some(ref cid) = req.connection_id
            && !cid.is_empty()
        {
            let all_conns = ConfigStore::new(&root)
                .load_connections()
                .map_err(|e| format!("Failed to load connection policy for `{cid}`: {e:#}"))?;
            let found = all_conns
                .into_iter()
                .find(|c| c.id == *cid)
                .ok_or_else(|| {
                    format!("Connection `{cid}` not found; cannot verify AI access policy.")
                })?;
            Some(found)
        } else {
            None
        };

        let active_session = req
            .connection_id
            .as_deref()
            .filter(|s| !s.is_empty())
            .and_then(|cid| get_session(cid).ok());

        let cancel = CancellationToken::new();
        if let Ok(mut runs) = active_ai_runs().lock() {
            runs.insert(run_id.clone(), cancel.clone());
        }

        let (tx, mut rx) = mpsc::unbounded_channel::<AiStreamEvent>();
        let emit_tx = tx.clone();
        let emit: navidog_ai::EventSink = Arc::new(move |ev: AiStreamEvent| {
            let _ = emit_tx.send(ev);
        });

        let register_approval: navidog_ai::ApprovalRegistrar = Arc::new(|approval_id: String| {
            let (atx, arx) = oneshot::channel::<bool>();
            if let Ok(mut map) = pending_ai_approvals().lock() {
                map.insert(approval_id, atx);
            }
            arx
        });

        let bg_run_id = run_id.clone();
        let bg_cancel = cancel.clone();
        let bg_handle = background(async move {
            let server_version = match active_session.as_ref() {
                Some(s) => s.server_version().await.ok(),
                None => None,
            };
            let res = run_ai_turn(
                req,
                AiTurnContext {
                    store: &ai_store,
                    profile: &profile,
                    api_key,
                    connection: connection.as_ref(),
                    session: active_session.as_deref(),
                    server_version,
                    max_schema_tables: settings.max_schema_tables,
                    max_agent_steps: settings.max_agent_steps,
                    emit: emit.clone(),
                    register_approval,
                    cancel: bg_cancel,
                    checkpoints: paused_ai_turns(),
                },
            )
            .await;
            if let Err(err) = res {
                (emit)(AiStreamEvent::Error {
                    code: "internal_error".into(),
                    message: format!("{err:#}"),
                });
            }
            if let Ok(mut runs) = active_ai_runs().lock() {
                runs.remove(&bg_run_id);
            }
            drop(tx);
            Ok::<(), String>(())
        });

        // Pump events onto the NSH engine thread in real time so UI receives streaming chunks.
        while let Some(ev) = rx.recv().await {
            on_event.post(ev);
        }

        let _ = bg_handle.await;
        if let Ok(mut runs) = active_ai_runs().lock() {
            runs.remove(&run_id);
        }
        Ok(())
    }

    /// Cancels an in-flight AI streaming turn immediately.
    pub fn cancel_turn(run_id: String) -> Result<(), String> {
        if let Ok(runs) = active_ai_runs().lock()
            && let Some(token) = runs.get(&run_id)
        {
            token.cancel();
        }
        Ok(())
    }

    /// Resolves a pending SQL approval card (`approved = true` executes the exact SQL once).
    pub fn resolve_approval(approval_id: String, approved: bool) -> Result<(), String> {
        if let Ok(mut map) = pending_ai_approvals().lock()
            && let Some(tx) = map.remove(&approval_id)
        {
            let _ = tx.send(approved);
        }
        Ok(())
    }
}
