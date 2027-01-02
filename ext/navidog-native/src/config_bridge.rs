//! Persistent connection configs, groups, credential vault, snippets, SQL history, logging, and command log.

use navidog_core::{
    ConfigStore, ConnectionConfig, ConnectionGroup, CredentialKind, CredentialStore, Dialect,
    QueryStore, SavedQueryFile, SqlHistoryEntry, SqlSnippet, VaultStatus, parse_connection_uri,
};
use nsh_core::prelude::*;
use uuid::Uuid;

use crate::command_log::{self, CommandLogEntry};
use crate::logging;
use crate::{
    app_data_root, credential_vault, ensure_history_loaded, format_vault_err, history_state,
    history_write_lock, open_credential_store, reload_snapshot_store, save_reload_snapshot_inner,
    session_registry, take_reload_snapshot_inner,
};

#[derive(nsh_core::prelude::JsObject)]
#[cfg_attr(test, derive(serde::Serialize), serde(rename_all = "camelCase"))]
#[prop(rename = "AppDataStore")]
pub struct StoreSnapshot {
    pub(crate) groups: Vec<ConnectionGroup>,
    pub(crate) connections: Vec<ConnectionConfig>,
    pub(crate) snippets: Vec<SqlSnippet>,
}

#[derive(nsh_core::prelude::JsObject)]
#[cfg_attr(test, derive(serde::Serialize), serde(rename_all = "camelCase"))]
pub struct ConnectionStatusResult {
    pub(crate) ok: bool,
    pub(crate) version: String,
    pub(crate) latency_ms: u64,
    pub(crate) dialect: Dialect,
}

#[derive(nsh_core::prelude::JsObject)]
#[cfg_attr(test, derive(serde::Serialize), serde(rename_all = "camelCase"))]
pub struct ParsedUriResult {
    pub(crate) config: ConnectionConfig,
    pub(crate) password: Option<String>,
}

/// Persistent connection configs, groups, OS keyring secrets, snippets, and SQL history.
#[module]
pub struct NavidogConfig;

#[module]
impl NavidogConfig {
    /// Loads saved connections, groups, and snippets.
    pub fn load_store() -> Result<StoreSnapshot, String> {
        let store = ConfigStore::new(app_data_root());
        Ok(StoreSnapshot {
            groups: store.load_groups().map_err(|e| e.to_string())?,
            connections: store.load_connections().map_err(|e| e.to_string())?,
            snippets: store.load_snippets().map_err(|e| e.to_string())?,
        })
    }

    /// Creates or updates a connection and optionally saves its secrets in OS keyring.
    pub fn save_connection(
        config: ConnectionConfig,
        db_password: Option<String>,
        ssh_secret: Option<String>,
    ) -> Result<ConnectionConfig, String> {
        let root = app_data_root();
        let store = ConfigStore::new(&root);
        let mut cfg = config;
        if cfg.id.trim().is_empty() {
            cfg.id = Uuid::new_v4().to_string();
        }

        let creds = open_credential_store(&root);
        if cfg.save_password {
            if let Some(pwd) = db_password.filter(|s| !s.is_empty()) {
                creds
                    .set_secret(&cfg.id, CredentialKind::DbPassword, &pwd)
                    .map_err(format_vault_err)?;
            }
        } else {
            let _ = creds.delete_secret(&cfg.id, CredentialKind::DbPassword);
        }

        if cfg.ssh.enabled && cfg.ssh.save_secret {
            if let Some(sec) = ssh_secret.filter(|s| !s.is_empty()) {
                creds
                    .set_secret(&cfg.id, CredentialKind::SshPassword, &sec)
                    .map_err(format_vault_err)?;
            }
        } else if !cfg.ssh.save_secret {
            let _ = creds.delete_secret(&cfg.id, CredentialKind::SshPassword);
        }

        let saved = cfg.clone();
        store.upsert_connection(cfg).map_err(|e| e.to_string())?;
        Ok(saved)
    }

    /// Removes a connection and clears its stored credentials.
    pub fn delete_connection(id: String) -> Result<bool, String> {
        let root = app_data_root();
        let store = ConfigStore::new(&root);
        let before = store.load_connections().map_err(|e| e.to_string())?.len();
        let after = store
            .delete_connection(&id)
            .map_err(|e| e.to_string())?
            .len();
        let creds = open_credential_store(&root);
        let _ = creds.delete_all_for_connection(&id);
        if let Ok(mut reg) = session_registry().write() {
            reg.remove(&id);
        }
        Ok(after < before)
    }

    /// Creates or updates a connection group (rejecting cyclic `parent_id` chains).
    pub fn save_group(group: ConnectionGroup) -> Result<ConnectionGroup, String> {
        let store = ConfigStore::new(app_data_root());
        let mut group = group;
        if group.id.trim().is_empty() {
            group.id = Uuid::new_v4().to_string();
        }
        let mut groups = store.load_groups().map_err(|e| e.to_string())?;
        // Guard against self-parenting or cycles when nesting groups.
        if let Some(ref pid) = group.parent_id {
            if pid == &group.id {
                return Err("a group cannot be moved into itself".to_owned());
            }
            let mut cursor = Some(pid.as_str());
            let mut steps = 0usize;
            while let Some(cur) = cursor {
                if cur == group.id {
                    return Err("cannot create a cyclic group hierarchy".to_owned());
                }
                if steps > groups.len() {
                    break;
                }
                steps += 1;
                cursor = groups
                    .iter()
                    .find(|g| g.id == cur)
                    .and_then(|g| g.parent_id.as_deref());
            }
        }
        let saved = group.clone();
        if let Some(slot) = groups.iter_mut().find(|g| g.id == group.id) {
            *slot = group;
        } else {
            groups.push(group);
        }
        store.save_groups(&groups).map_err(|e| e.to_string())?;
        Ok(saved)
    }

    /// Deletes a connection group and promotes its child groups & connections to its parent.
    pub fn delete_group(id: String) -> Result<bool, String> {
        let store = ConfigStore::new(app_data_root());
        let mut groups = store.load_groups().map_err(|e| e.to_string())?;
        let deleted_parent = groups
            .iter()
            .find(|g| g.id == id)
            .and_then(|g| g.parent_id.clone());
        let before = groups.len();
        groups.retain(|g| g.id != id);
        for g in &mut groups {
            if g.parent_id.as_deref() == Some(id.as_str()) {
                g.parent_id = deleted_parent.clone();
            }
        }
        store.save_groups(&groups).map_err(|e| e.to_string())?;
        let mut conns = store.load_connections().map_err(|e| e.to_string())?;
        for c in &mut conns {
            if c.group_id.as_deref() == Some(id.as_str()) {
                c.group_id = deleted_parent.clone();
            }
        }
        store.save_connections(&conns).map_err(|e| e.to_string())?;
        Ok(groups.len() < before)
    }

    /// Parses a MySQL, PostgreSQL, or SQLite URI into a draft connection config.
    pub fn parse_uri(uri: String) -> Result<ParsedUriResult, String> {
        let parsed = parse_connection_uri(&uri).map_err(|e| e.to_string())?;
        Ok(ParsedUriResult {
            config: parsed.config,
            password: parsed.password,
        })
    }

    /// Checks whether a connection has a saved password in the encrypted vault without prompting.
    pub fn has_saved_password(connection_id: String) -> Result<bool, String> {
        credential_vault()
            .has_secret(&connection_id, CredentialKind::DbPassword)
            .map_err(|e| e.to_string())
    }

    /// Checks whether a connection has a saved SSH password/passphrase in the encrypted vault without prompting.
    pub fn has_saved_ssh_secret(connection_id: String) -> Result<bool, String> {
        credential_vault()
            .has_secret(&connection_id, CredentialKind::SshPassword)
            .map_err(|e| e.to_string())
    }

    /// Returns the secret vault's encryption mode (`"machine"` or `"master"`) and lock status.
    pub fn vault_status() -> Result<VaultStatus, String> {
        let status = credential_vault().status().map_err(|e| e.to_string())?;
        Ok(status)
    }

    /// Unlocks a master-password-protected vault once for the current session.
    pub fn unlock_vault(password: String) -> Result<VaultStatus, String> {
        let status = credential_vault()
            .unlock_master(&password)
            .map_err(|e| e.to_string())?;
        Ok(status)
    }

    /// Locks the vault in memory (clears cached key).
    pub fn lock_vault() -> Result<VaultStatus, String> {
        let status = credential_vault().lock().map_err(|e| e.to_string())?;
        Ok(status)
    }

    /// Sets or changes the single Master Password, re-encrypting all stored secrets atomically.
    pub fn set_master_password(
        new_password: String,
        current_password: Option<String>,
    ) -> Result<VaultStatus, String> {
        let status = credential_vault()
            .set_master_password(&new_password, current_password.as_deref())
            .map_err(|e| e.to_string())?;
        Ok(status)
    }

    /// Removes the Master Password and switches back to the single per-machine keychain key.
    pub fn clear_master_password(current_password: Option<String>) -> Result<VaultStatus, String> {
        let status = credential_vault()
            .clear_master_password(current_password.as_deref())
            .map_err(|e| e.to_string())?;
        Ok(status)
    }

    /// Lists recent SQL execution history entries.
    pub fn list_history(limit: u32) -> Result<Vec<SqlHistoryEntry>, String> {
        let root = app_data_root();
        let mut state = history_state()
            .lock()
            .map_err(|_| "history lock poisoned".to_owned())?;
        ensure_history_loaded(&mut state, &root)?;
        let take = (limit as usize).min(state.entries.len());
        Ok(state.entries[..take].to_vec())
    }

    /// Clears all SQL execution history.
    pub fn clear_history() -> Result<(), String> {
        let root = app_data_root();
        let _write_guard = history_write_lock().lock();
        if let Ok(mut state) = history_state().lock() {
            state.entries.clear();
            state.loaded = true;
        }
        let store = ConfigStore::new(root);
        store.clear_history().map_err(|e| e.to_string())
    }

    /// Lists recent in-memory SQL command logs across all database operations.
    pub fn list_command_logs(
        limit: u32,
        connection_id: Option<String>,
    ) -> Result<Vec<CommandLogEntry>, String> {
        Ok(command_log::list_command_logs(
            limit,
            connection_id.as_deref(),
        ))
    }

    /// Clears the in-memory SQL command log buffer.
    pub fn clear_command_logs() -> Result<(), String> {
        command_log::clear_command_logs();
        Ok(())
    }

    /// Saves or updates a reusable SQL snippet.
    pub fn save_snippet(snippet: SqlSnippet) -> Result<SqlSnippet, String> {
        let store = ConfigStore::new(app_data_root());
        let mut snippet = snippet;
        if snippet.id.trim().is_empty() {
            snippet.id = Uuid::new_v4().to_string();
        }
        let saved = snippet.clone();
        let mut snippets = store.load_snippets().map_err(|e| e.to_string())?;
        if let Some(slot) = snippets.iter_mut().find(|s| s.id == snippet.id) {
            *slot = snippet;
        } else {
            snippets.push(snippet);
        }
        store.save_snippets(&snippets).map_err(|e| e.to_string())?;
        Ok(saved)
    }

    /// Removes a saved SQL snippet.
    pub fn delete_snippet(id: String) -> Result<bool, String> {
        let store = ConfigStore::new(app_data_root());
        let mut snippets = store.load_snippets().map_err(|e| e.to_string())?;
        let before = snippets.len();
        snippets.retain(|s| s.id != id);
        store.save_snippets(&snippets).map_err(|e| e.to_string())?;
        Ok(snippets.len() < before)
    }

    /// Lists saved `.sql` query files under `profiles/<connection>/<database>[/<schema>]/`.
    pub fn list_saved_queries(
        connection_id: String,
        database: String,
        schema: Option<String>,
    ) -> Result<Vec<SavedQueryFile>, String> {
        let store = QueryStore::new(app_data_root());
        Ok(store
            .list(&connection_id, &database, schema.as_deref())
            .into_iter()
            .collect())
    }

    /// Reads the SQL contents of a saved `.sql` query file.
    pub fn read_saved_query(
        connection_id: String,
        database: String,
        schema: Option<String>,
        name: String,
    ) -> Result<String, String> {
        let store = QueryStore::new(app_data_root());
        store
            .read(&connection_id, &database, schema.as_deref(), &name)
            .map_err(|e| e.to_string())
    }

    /// Writes a `.sql` query file atomically under the connection's profile folder.
    pub fn save_saved_query(
        connection_id: String,
        database: String,
        schema: Option<String>,
        name: String,
        sql: String,
    ) -> Result<SavedQueryFile, String> {
        let store = QueryStore::new(app_data_root());
        let saved = store
            .write(&connection_id, &database, schema.as_deref(), &name, &sql)
            .map_err(|e| e.to_string())?;
        Ok(saved)
    }

    /// Deletes a saved `.sql` query file.
    pub fn delete_saved_query(
        connection_id: String,
        database: String,
        schema: Option<String>,
        name: String,
    ) -> Result<(), String> {
        let store = QueryStore::new(app_data_root());
        store
            .delete(&connection_id, &database, schema.as_deref(), &name)
            .map_err(|e| e.to_string())
    }

    /// Renames a saved `.sql` query file in place.
    pub fn rename_saved_query(
        connection_id: String,
        database: String,
        schema: Option<String>,
        old_name: String,
        new_name: String,
    ) -> Result<SavedQueryFile, String> {
        let store = QueryStore::new(app_data_root());
        let renamed = store
            .rename(
                &connection_id,
                &database,
                schema.as_deref(),
                &old_name,
                &new_name,
            )
            .map_err(|e| e.to_string())?;
        Ok(renamed)
    }

    /// Duplicates a saved `.sql` query file to `<name>_copyN.sql`.
    pub fn duplicate_saved_query(
        connection_id: String,
        database: String,
        schema: Option<String>,
        name: String,
    ) -> Result<SavedQueryFile, String> {
        let store = QueryStore::new(app_data_root());
        let copy = store
            .duplicate(&connection_id, &database, schema.as_deref(), &name)
            .map_err(|e| e.to_string())?;
        Ok(copy)
    }

    /// Toggles verbose DEBUG file logging at runtime without restarting the app.
    pub fn set_debug_logging(enabled: bool) -> Result<bool, String> {
        logging::set_debug_logging(enabled)
    }

    /// Returns whether verbose DEBUG file logging is currently enabled.
    pub fn is_debug_logging() -> bool {
        logging::is_debug_logging()
    }

    /// Returns the filesystem path where Navidog writes rolling log files.
    pub fn get_log_dir() -> String {
        logging::log_dir().to_string_lossy().into_owned()
    }

    /// Creates the log directory if needed and opens it in the OS file manager.
    pub fn open_log_dir() -> Result<String, String> {
        logging::open_log_dir()
    }

    /// Stores an in-process JSON workspace snapshot keyed by a per-storage token so
    /// full JS reloads (such as `Cmd+R` in the dev host) restore the live workspace
    /// instead of dropping back into the cold-startup Connection Manager.
    pub fn save_reload_snapshot(token: String, payload: String) {
        save_reload_snapshot_inner(token, payload);
    }

    /// Consumes and returns the stored in-process reload snapshot only when `token`
    /// matches, keeping isolated test runs and cold launches unaffected.
    pub fn take_reload_snapshot(token: String) -> Option<String> {
        take_reload_snapshot_inner(&token)
    }

    /// Returns true when an in-process reload snapshot is waiting to be restored,
    /// allowing the main window to stay open on frame 0 without a close/reopen flash.
    pub fn has_reload_snapshot() -> bool {
        reload_snapshot_store()
            .lock()
            .ok()
            .is_some_and(|guard| guard.is_some())
    }
}
