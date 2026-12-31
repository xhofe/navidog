use navidog_core::{
    ConnectionConfig, CredentialKind, CredentialStore, Dialect, McpPermissionLevel,
    parse_connection_uri,
};
use serde_json::{Value, json};
use uuid::Uuid;

use super::{
    AddConnectionArgs, ConnectionRefArgs, ConnectionSummary, DuplicateConnectionArgs, McpRuntime,
    UpdateConnectionArgs, parse_redis_db_index_arg, summarize_connection,
};
use crate::error::{AppResult, McpAppError};
use crate::policy::PolicySnapshot;
use crate::session::try_unlock_vault_from_env;

impl McpRuntime {
    pub(super) fn tool_list_connections(&self, snap: &PolicySnapshot) -> AppResult<Value> {
        let items: Vec<ConnectionSummary> = snap
            .visible_connections()
            .into_iter()
            .map(|c| summarize_connection(snap, c))
            .collect();
        Ok(json!({
            "connections": items,
            "count": items.len(),
        }))
    }

    pub(super) fn tool_add_connection(
        &self,
        snap: &PolicySnapshot,
        args: AddConnectionArgs,
    ) -> AppResult<Value> {
        snap.check_global_connection_mutation(McpPermissionLevel::Write)?;
        let (mut cfg, uri_password) = if let Some(ref uri) = args.uri {
            let mut parsed = parse_connection_uri(uri).map_err(|e| {
                McpAppError::invalid_argument(format!("invalid connection URI: {e}"))
            })?;
            if let Some(name) = args
                .name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                parsed.config.name = name.to_owned();
            }
            (parsed.config, parsed.password)
        } else {
            let dialect_str = args.dialect.as_deref().ok_or_else(|| {
                McpAppError::invalid_argument("either 'uri' or 'dialect' must be provided")
            })?;
            let dialect = match dialect_str.trim().to_ascii_lowercase().as_str() {
                "mysql" => Dialect::MySql,
                "mariadb" => Dialect::MariaDb,
                "postgres" | "postgresql" | "pg" => Dialect::Postgres,
                "sqlite" | "sqlite3" => Dialect::Sqlite,
                "redis" | "valkey" => Dialect::Redis,
                other => {
                    return Err(McpAppError::invalid_argument(format!(
                        "unsupported dialect '{other}'; expected mysql, mariadb, postgres, sqlite, or redis"
                    )));
                }
            };
            let name = args
                .name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| McpAppError::invalid_argument("'name' is required"))?;
            (ConnectionConfig::new(name, dialect), None)
        };

        if let Some(host) = args.host {
            cfg.host = host;
        }
        if let Some(port) = args.port {
            cfg.port = port;
        }
        if let Some(username) = args.username {
            cfg.username = username;
        }
        if let Some(database) = args.database {
            if cfg.dialect == Dialect::Redis && !database.is_empty() {
                let idx = parse_redis_db_index_arg(&database)?;
                cfg.redis.db = idx;
                cfg.database = Some(idx.to_string());
            } else {
                cfg.database = if database.is_empty() {
                    None
                } else {
                    Some(database)
                };
            }
        }
        if let Some(sqlite_path) = args.sqlite_path {
            cfg.sqlite_path = Some(sqlite_path);
        }
        if let Some(notes) = args.notes {
            cfg.notes = Some(notes);
        }
        if let Some(ro) = args.read_only {
            cfg.read_only = ro;
        }
        if let Some(prod) = args.is_production {
            cfg.is_production = prod;
        }

        let password = args.password.or(uri_password);
        if let Some(ref pw) = password {
            if !pw.is_empty() {
                try_unlock_vault_from_env(&self.vault)?;
                self.vault
                    .set_secret(&cfg.id, CredentialKind::DbPassword, pw)
                    .map_err(|e| {
                        McpAppError::connection_store(format!("failed to save secret: {e}"))
                    })?;
                cfg.save_password = true;
            }
        }

        self.config_store()
            .upsert_connection(cfg.clone())
            .map_err(|e| {
                McpAppError::connection_store(format!("failed to save connection: {e}"))
            })?;

        let updated_snap = self.load_policy_snapshot()?;
        Ok(json!({
            "connection": summarize_connection(&updated_snap, &cfg),
            "created": true,
        }))
    }

    pub(super) fn tool_update_connection(
        &self,
        snap: &PolicySnapshot,
        args: UpdateConnectionArgs,
    ) -> AppResult<Value> {
        let existing = snap
            .resolve_connection(
                args.connection_id.as_deref(),
                args.connection_name.as_deref(),
            )?
            .clone();
        snap.require_permission(
            &existing,
            None,
            McpPermissionLevel::Write,
            "updating connection",
        )?;

        let mut updated = existing.clone();
        if let Some(name) = args
            .name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            updated.name = name.to_owned();
        }
        if let Some(host) = args
            .host
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            updated.host = host.to_owned();
        }
        if let Some(port) = args.port {
            updated.port = port;
        }
        if let Some(username) = args.username {
            updated.username = username;
        }
        if let Some(database) = args.database {
            if updated.dialect == Dialect::Redis && !database.is_empty() {
                let idx = parse_redis_db_index_arg(&database)?;
                updated.redis.db = idx;
                updated.database = Some(idx.to_string());
            } else {
                updated.database = if database.is_empty() {
                    None
                } else {
                    Some(database)
                };
            }
        }
        if let Some(notes) = args.notes {
            updated.notes = if notes.is_empty() { None } else { Some(notes) };
        }
        if let Some(ref pw) = args.password {
            if !pw.is_empty() {
                try_unlock_vault_from_env(&self.vault)?;
                self.vault
                    .set_secret(&updated.id, CredentialKind::DbPassword, pw)
                    .map_err(|e| {
                        McpAppError::connection_store(format!("failed to update secret: {e}"))
                    })?;
                updated.save_password = true;
            }
        }

        self.config_store()
            .upsert_connection(updated.clone())
            .map_err(|e| {
                McpAppError::connection_store(format!("failed to update connection: {e}"))
            })?;

        let updated_snap = self.load_policy_snapshot()?;
        Ok(json!({
            "connection": summarize_connection(&updated_snap, &updated),
            "updated": true,
        }))
    }

    pub(super) fn tool_duplicate_connection(
        &self,
        snap: &PolicySnapshot,
        args: DuplicateConnectionArgs,
    ) -> AppResult<Value> {
        let source = snap
            .resolve_connection(
                args.connection_id.as_deref(),
                args.connection_name.as_deref(),
            )?
            .clone();
        snap.require_permission(
            &source,
            None,
            McpPermissionLevel::Write,
            "duplicating connection",
        )?;

        let mut dup = source.clone();
        dup.id = Uuid::new_v4().to_string();
        dup.name = args
            .new_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("{} (Copy)", source.name));

        // Copy stored credentials if present, rolling back partial copies on error.
        let mut copied_slots: Vec<CredentialKind> = Vec::new();
        for kind in [
            CredentialKind::DbPassword,
            CredentialKind::SshPassword,
            CredentialKind::SshPassphrase,
        ] {
            let has = self.vault.has_secret(&source.id, kind).map_err(|e| {
                McpAppError::connection_store(format!("failed to inspect source credential: {e}"))
            })?;
            if has {
                if let Err(err) = (|| -> AppResult<()> {
                    try_unlock_vault_from_env(&self.vault)?;
                    if let Some(secret) = self.vault.get_secret(&source.id, kind).map_err(|e| {
                        McpAppError::connection_store(format!(
                            "failed to read source credential: {e}"
                        ))
                    })? {
                        self.vault.set_secret(&dup.id, kind, &secret).map_err(|e| {
                            McpAppError::connection_store(format!(
                                "failed to copy credential to duplicated connection: {e}"
                            ))
                        })?;
                        copied_slots.push(kind);
                    }
                    Ok(())
                })() {
                    for slot in copied_slots {
                        let _ = self.vault.delete_secret(&dup.id, slot);
                    }
                    return Err(err);
                }
            }
        }

        if let Err(e) = self.config_store().upsert_connection(dup.clone()) {
            for slot in copied_slots {
                let _ = self.vault.delete_secret(&dup.id, slot);
            }
            return Err(McpAppError::connection_store(format!(
                "failed to duplicate connection: {e}"
            )));
        }

        let updated_snap = self.load_policy_snapshot()?;
        Ok(json!({
            "connection": summarize_connection(&updated_snap, &dup),
            "duplicatedFrom": source.id,
        }))
    }

    pub(super) fn tool_remove_connection(
        &self,
        snap: &PolicySnapshot,
        args: ConnectionRefArgs,
    ) -> AppResult<Value> {
        let target = snap
            .resolve_connection(
                args.connection_id.as_deref(),
                args.connection_name.as_deref(),
            )?
            .clone();
        snap.require_permission(
            &target,
            None,
            McpPermissionLevel::Full,
            "removing connection",
        )?;

        // Delete encrypted credentials first so a vault failure leaves the connection profile
        // intact and retryable instead of stranding orphaned secrets.
        for kind in [
            CredentialKind::DbPassword,
            CredentialKind::SshPassword,
            CredentialKind::SshPassphrase,
        ] {
            self.vault.delete_secret(&target.id, kind).map_err(|e| {
                McpAppError::connection_store(format!(
                    "failed to delete stored credentials for '{}': {e}",
                    target.name
                ))
            })?;
        }

        self.config_store()
            .delete_connection(&target.id)
            .map_err(|e| {
                McpAppError::connection_store(format!("failed to delete connection: {e}"))
            })?;

        Ok(json!({
            "connectionId": target.id,
            "connectionName": target.name,
            "removed": true,
        }))
    }
}
