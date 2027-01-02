//! Async multi-dialect database session, metadata, query, mutation, and maintenance bridge.

use std::sync::atomic::Ordering;
use std::time::Instant;

use navidog_core::{
    ConfigStore, ConnectionConfig, CredentialKind, CredentialStore, Dialect, SqlHistoryEntry,
};
use navidog_db::{
    ConnectSecrets, DatabaseInfo, GridDataset, MaintenanceAction, MaintenanceOutput, ObjectKind,
    ObjectSummary, ResultColumn, RowChange, SchemaInfo, TableMetadata, TableReadRequest,
    build_row_change_sql, get_dataset, insert_dataset, quote_table,
};
use nsh_core::prelude::*;

use crate::command_log::record_command_log;
use crate::config_bridge::ConnectionStatusResult;
use crate::logging;
use crate::redis_bridge;
use crate::{
    ActiveSession, NEXT_SESSION_ID, app_data_root, clear_session_meta_cache, format_vault_err,
    get_active, get_cached_table_meta, get_session, get_session_with_id,
    invalidate_connection_meta_cache, meta_cache_generation, open_credential_store,
    open_driver_session, put_cached_table_meta, record_history_async, register_session_meta_cache,
    run_bg, session_registry,
};

#[derive(nsh_core::prelude::JsObject)]
#[cfg_attr(test, derive(serde::Serialize), serde(rename_all = "camelCase"))]
#[prop(rename = "PageResult")]
pub struct PageDatasetMeta {
    pub(crate) dataset_id: u64,
    pub(crate) columns: Vec<ResultColumn>,
    pub(crate) row_count: usize,
    pub(crate) total_rows: Option<u64>,
    pub(crate) elapsed_ms: u64,
    pub(crate) executed_sql: String,
}

#[derive(nsh_core::prelude::JsObject)]
#[cfg_attr(test, derive(serde::Serialize), serde(rename_all = "camelCase"))]
#[prop(rename = "QueryResultSet")]
pub struct QueryResultDatasetMeta {
    pub(crate) dataset_id: Option<u64>,
    pub(crate) statement: String,
    pub(crate) columns: Vec<ResultColumn>,
    pub(crate) row_count: usize,
    pub(crate) affected_rows: u64,
    pub(crate) elapsed_ms: u64,
    pub(crate) message: String,
    pub(crate) editable_table: Option<String>,
    pub(crate) editable_schema: Option<String>,
}

#[derive(nsh_core::prelude::JsObject)]
#[cfg_attr(test, derive(serde::Serialize), serde(rename_all = "camelCase"))]
#[prop(rename = "QueryExecution")]
pub struct QueryExecutionMeta {
    pub(crate) results: Vec<QueryResultDatasetMeta>,
    pub(crate) total_elapsed_ms: u64,
}

/// Async multi-dialect database session, metadata, query, mutation, and maintenance API.
#[module]
pub struct NavidogDb;

#[module]
impl NavidogDb {
    /// Tests a connection config without persisting it to the active pool.
    pub async fn test_connection(
        config: ConnectionConfig,
        db_password: Option<String>,
        ssh_secret: Option<String>,
    ) -> Result<ConnectionStatusResult, String> {
        let root = app_data_root();
        let cfg = config;
        run_bg(async move {
            let creds = open_credential_store(&root);
            let resolved_pwd = match db_password.filter(|s| !s.is_empty()) {
                Some(p) => Some(p),
                None if cfg.dialect != Dialect::Sqlite
                    && cfg.save_password
                    && !cfg.id.is_empty() =>
                {
                    creds
                        .get_secret(&cfg.id, CredentialKind::DbPassword)
                        .map_err(format_vault_err)?
                }
                None => None,
            };
            let resolved_ssh = match ssh_secret.filter(|s| !s.is_empty()) {
                Some(s) => Some(s),
                None if cfg.ssh.enabled && cfg.ssh.save_secret && !cfg.id.is_empty() => creds
                    .get_secret(&cfg.id, CredentialKind::SshPassword)
                    .map_err(format_vault_err)?,
                None => None,
            };
            let (session, _) = open_driver_session(
                &cfg,
                &ConnectSecrets {
                    db_password: resolved_pwd,
                    ssh_secret: resolved_ssh,
                },
            )
            .await
            .map_err(|e| format!("{e:#}"))?;
            let latency_ms = session.ping().await.map_err(|e| format!("{e:#}"))?;
            let version = session
                .server_version()
                .await
                .unwrap_or_else(|_| cfg.dialect.display_name().to_owned());
            Ok(ConnectionStatusResult {
                ok: true,
                version,
                latency_ms,
                dialect: cfg.dialect,
            })
        })
        .await
    }

    /// Opens and registers an active session for a saved connection ID.
    pub async fn connect(
        connection_id: String,
        db_password: Option<String>,
        ssh_secret: Option<String>,
    ) -> Result<ConnectionStatusResult, String> {
        let root = app_data_root();
        run_bg(async move {
            let total_start = Instant::now();
            let store = ConfigStore::new(&root);
            let cfg = store
                .load_connections()
                .map_err(|e| e.to_string())?
                .into_iter()
                .find(|c| c.id == connection_id)
                .ok_or_else(|| format!("connection '{connection_id}' not found"))?;
            let creds_start = Instant::now();
            let creds = open_credential_store(&root);
            let resolved_pwd = match db_password.filter(|s| !s.is_empty()) {
                Some(p) => Some(p),
                None if cfg.dialect != Dialect::Sqlite && cfg.save_password => creds
                    .get_secret(&cfg.id, CredentialKind::DbPassword)
                    .map_err(format_vault_err)?,
                None => None,
            };
            let resolved_ssh = match ssh_secret.filter(|s| !s.is_empty()) {
                Some(s) => Some(s),
                None if cfg.ssh.enabled && cfg.ssh.save_secret => creds
                    .get_secret(&cfg.id, CredentialKind::SshPassword)
                    .map_err(format_vault_err)?,
                None => None,
            };
            let creds_ms = creds_start.elapsed().as_millis() as u64;

            let driver_start = Instant::now();
            let (session, redis) = open_driver_session(
                &cfg,
                &ConnectSecrets {
                    db_password: resolved_pwd,
                    ssh_secret: resolved_ssh,
                },
            )
            .await
            .map_err(|e| {
                tracing::error!(
                    connection_id = %cfg.id,
                    connection_name = %cfg.name,
                    dialect = ?cfg.dialect,
                    elapsed_ms = total_start.elapsed().as_millis() as u64,
                    error = %format!("{e:#}"),
                    "database connection failed"
                );
                format!("{e:#}")
            })?;
            let driver_ms = driver_start.elapsed().as_millis() as u64;

            let ping_start = Instant::now();
            let latency_ms = session.ping().await.map_err(|e| {
                tracing::error!(
                    connection_id = %cfg.id,
                    connection_name = %cfg.name,
                    dialect = ?cfg.dialect,
                    error = %format!("{e:#}"),
                    "database ping failed after connect"
                );
                format!("{e:#}")
            })?;
            let ping_ms = ping_start.elapsed().as_millis() as u64;

            let version_start = Instant::now();
            let version = session
                .server_version()
                .await
                .unwrap_or_else(|_| cfg.dialect.display_name().to_owned());
            let version_ms = version_start.elapsed().as_millis() as u64;

            let session_id = NEXT_SESSION_ID.fetch_add(1, Ordering::Relaxed);
            let replaced_existing = {
                let mut reg = session_registry()
                    .write()
                    .map_err(|_| "session registry lock poisoned".to_owned())?;
                register_session_meta_cache(&connection_id, session_id);
                reg.insert(
                    connection_id.clone(),
                    ActiveSession {
                        id: session_id,
                        name: cfg.name.clone(),
                        dialect: cfg.dialect,
                        session,
                        redis,
                    },
                )
                .is_some()
            };
            if replaced_existing {
                redis_bridge::cancel_streams_for_connection(&connection_id);
            }

            let total_ms = total_start.elapsed().as_millis() as u64;
            tracing::info!(
                connection_id = %cfg.id,
                connection_name = %cfg.name,
                dialect = ?cfg.dialect,
                server_version = %version,
                latency_ms,
                total_ms,
                "connected to database"
            );
            tracing::debug!(
                connection_id = %cfg.id,
                host = %cfg.host,
                port = cfg.port,
                ssh_enabled = cfg.ssh.enabled,
                creds_ms,
                driver_ms,
                ping_ms,
                version_ms,
                total_ms,
                replaced_existing,
                "connect phase breakdown"
            );

            Ok(ConnectionStatusResult {
                ok: true,
                version,
                latency_ms,
                dialect: cfg.dialect,
            })
        })
        .await
    }

    /// Closes an active session.
    pub fn disconnect(connection_id: String) -> Result<bool, String> {
        redis_bridge::cancel_streams_for_connection(&connection_id);
        let mut reg = session_registry()
            .write()
            .map_err(|_| "session registry lock poisoned".to_owned())?;
        clear_session_meta_cache(&connection_id);
        let removed = reg.remove(&connection_id).is_some();
        if removed {
            tracing::info!(connection_id = %connection_id, "disconnected database session");
        }
        Ok(removed)
    }

    /// Returns whether a connection currently has an active session.
    pub fn is_connected(connection_id: String) -> bool {
        session_registry()
            .read()
            .map(|r| r.contains_key(&connection_id))
            .unwrap_or(false)
    }

    /// Lists databases available on the connected server.
    pub async fn list_databases(connection_id: String) -> Result<Vec<DatabaseInfo>, String> {
        let session = get_session(&connection_id)?;
        run_bg(async move {
            let start = Instant::now();
            let dbs = session
                .list_databases()
                .await
                .map_err(|e| format!("{e:#}"))?;
            tracing::debug!(
                connection_id = %connection_id,
                count = dbs.len(),
                elapsed_ms = start.elapsed().as_millis() as u64,
                "list_databases completed"
            );
            Ok(dbs.into_iter().collect())
        })
        .await
    }

    /// Lists schemas inside a database (PostgreSQL / SQLite).
    pub async fn list_schemas(
        connection_id: String,
        database: Option<String>,
    ) -> Result<Vec<SchemaInfo>, String> {
        let session = get_session(&connection_id)?;
        run_bg(async move {
            let start = Instant::now();
            let schemas = session
                .list_schemas(database.as_deref())
                .await
                .map_err(|e| format!("{e:#}"))?;
            tracing::debug!(
                connection_id = %connection_id,
                database = ?database,
                count = schemas.len(),
                elapsed_ms = start.elapsed().as_millis() as u64,
                "list_schemas completed"
            );
            Ok(schemas.into_iter().collect())
        })
        .await
    }

    /// Lists objects (tables, views, functions, procedures, triggers, events).
    pub async fn list_objects(
        connection_id: String,
        database: Option<String>,
        schema: Option<String>,
        kind: ObjectKind,
    ) -> Result<Vec<ObjectSummary>, String> {
        let session = get_session(&connection_id)?;
        let obj_kind = kind;
        run_bg(async move {
            let start = Instant::now();
            let items = session
                .list_objects(database.as_deref(), schema.as_deref(), obj_kind)
                .await
                .map_err(|e| format!("{e:#}"))?;
            tracing::debug!(
                connection_id = %connection_id,
                database = ?database,
                schema = ?schema,
                kind = ?obj_kind,
                count = items.len(),
                elapsed_ms = start.elapsed().as_millis() as u64,
                "list_objects completed"
            );
            Ok(items.into_iter().collect())
        })
        .await
    }

    /// Returns complete metadata (columns, indexes, FKs, checks, triggers) for a table.
    pub async fn describe_table(
        connection_id: String,
        database: Option<String>,
        schema: Option<String>,
        table: String,
    ) -> Result<TableMetadata, String> {
        let (session_id, session) = get_session_with_id(&connection_id)?;
        run_bg(async move {
            let start = Instant::now();
            let meta_gen = meta_cache_generation(&connection_id);
            let meta = session
                .describe_table(database.as_deref(), schema.as_deref(), &table)
                .await
                .map_err(|e| format!("{e:#}"))?;
            tracing::debug!(
                connection_id = %connection_id,
                database = ?database,
                schema = ?schema,
                table = %table,
                columns = meta.columns.len(),
                indexes = meta.indexes.len(),
                elapsed_ms = start.elapsed().as_millis() as u64,
                "describe_table completed"
            );
            put_cached_table_meta(
                &connection_id,
                session_id,
                database.as_deref(),
                schema.as_deref(),
                &table,
                meta.clone(),
                meta_gen,
            );
            Ok(meta)
        })
        .await
    }

    /// Fetches the formatted DDL statement for an object.
    pub async fn object_ddl(
        connection_id: String,
        database: Option<String>,
        schema: Option<String>,
        kind: ObjectKind,
        name: String,
    ) -> Result<String, String> {
        let session = get_session(&connection_id)?;
        let obj_kind = kind;
        run_bg(async move {
            session
                .object_ddl(database.as_deref(), schema.as_deref(), obj_kind, &name)
                .await
                .map_err(|e| format!("{e:#}"))
        })
        .await
    }

    /// Reads a paginated, filtered, multi-sorted page into the in-process Rust dataset store
    /// and returns lightweight metadata (no row payload crosses JS).
    pub async fn read_page(
        connection_id: String,
        request: TableReadRequest,
    ) -> Result<PageDatasetMeta, String> {
        let (session_id, conn_name, dialect, session) = get_active(&connection_id)?;
        let req = request;
        run_bg(async move {
            let total_start = Instant::now();
            let meta_start = Instant::now();
            let mut meta_cache_hit = false;
            let cached_meta = match get_cached_table_meta(
                &connection_id,
                session_id,
                req.database.as_deref(),
                req.schema.as_deref(),
                &req.table,
            ) {
                Some(meta) => {
                    meta_cache_hit = true;
                    Some(meta)
                }
                None => {
                    let meta_gen = meta_cache_generation(&connection_id);
                    let fetched = session
                        .describe_table(req.database.as_deref(), req.schema.as_deref(), &req.table)
                        .await
                        .ok();
                    if let Some(ref meta) = fetched {
                        put_cached_table_meta(
                            &connection_id,
                            session_id,
                            req.database.as_deref(),
                            req.schema.as_deref(),
                            &req.table,
                            meta.clone(),
                            meta_gen,
                        );
                    }
                    fetched
                }
            };
            let meta_ms = meta_start.elapsed().as_millis() as u64;

            let query_start = Instant::now();
            let page = session
                .read_page_with_meta(&req, cached_meta.as_ref())
                .await
                .map_err(|e| {
                    let err_msg = format!("{e:#}");
                    record_command_log(
                        &connection_id,
                        &conn_name,
                        req.database.clone(),
                        dialect,
                        "table",
                        format!("SELECT * FROM {}", req.table),
                        total_start.elapsed().as_millis() as u64,
                        None,
                        Some(err_msg.clone()),
                    );
                    tracing::error!(
                        connection_id = %connection_id,
                        database = ?req.database,
                        schema = ?req.schema,
                        table = %req.table,
                        elapsed_ms = total_start.elapsed().as_millis() as u64,
                        error = %format!("{e:#}"),
                        "read_page failed"
                    );
                    err_msg
                })?;
            let query_ms = query_start.elapsed().as_millis() as u64;

            let ds_start = Instant::now();
            let row_count = page.rows.len();
            let columns = page.columns.clone();
            let dataset_id = insert_dataset(GridDataset::new(page.columns, page.rows));
            let dataset_insert_ms = ds_start.elapsed().as_millis() as u64;
            let total_ms = total_start.elapsed().as_millis() as u64;
            record_command_log(
                &connection_id,
                &conn_name,
                req.database.clone(),
                dialect,
                "table",
                &page.executed_sql,
                page.elapsed_ms,
                Some(row_count as u64),
                None,
            );

            tracing::info!(
                connection_id = %connection_id,
                table = %req.table,
                rows = row_count,
                page = req.page,
                page_size = req.page_size,
                elapsed_ms = total_ms,
                "read table page"
            );
            tracing::debug!(
                connection_id = %connection_id,
                database = ?req.database,
                schema = ?req.schema,
                table = %req.table,
                filters = req.filters.len(),
                has_raw_where = req.raw_where.as_deref().is_some_and(|s| !s.trim().is_empty()),
                sorts = req.sorts.len(),
                meta_cache_hit,
                meta_ms,
                driver_ms = query_ms,
                driver_reported_ms = page.elapsed_ms,
                dataset_insert_ms,
                total_ms,
                total_rows = ?page.total_rows,
                executed_sql = %logging::sql_preview(&page.executed_sql),
                "read_page phase breakdown"
            );

            Ok(PageDatasetMeta {
                dataset_id,
                columns,
                row_count,
                total_rows: page.total_rows,
                elapsed_ms: page.elapsed_ms,
                executed_sql: page.executed_sql,
            })
        })
        .await
    }

    /// Previews dialect-accurate SQL statements for staged Table Viewer edits without executing.
    pub fn preview_changes(
        dialect: Dialect,
        schema: Option<String>,
        table: String,
        changes: Vec<RowChange>,
    ) -> Result<Vec<String>, String> {
        build_row_change_sql(dialect, schema.as_deref(), &table, &changes)
            .map_err(|e| format!("{e:#}"))
    }

    /// Previews dialect-accurate SQL statements directly from a Rust `GridDataset`.
    pub fn preview_dataset_changes(
        dataset_id: u64,
        dialect: Dialect,
        schema: Option<String>,
        table: String,
    ) -> Result<Vec<String>, String> {
        let ds =
            get_dataset(dataset_id).ok_or_else(|| format!("dataset {dataset_id} not found"))?;
        let changes = ds
            .read()
            .map_err(|_| "dataset lock poisoned".to_owned())?
            .build_row_changes();
        build_row_change_sql(dialect, schema.as_deref(), &table, &changes)
            .map_err(|e| format!("{e:#}"))
    }

    /// Applies staged Table Viewer edits inside a single database transaction.
    pub async fn apply_changes(
        connection_id: String,
        database: Option<String>,
        schema: Option<String>,
        table: String,
        changes: Vec<RowChange>,
    ) -> Result<Vec<String>, String> {
        let (_, conn_name, dialect, session) = get_active(&connection_id)?;
        run_bg(async move {
            let start = Instant::now();
            let res = session
                .apply_changes(database.as_deref(), schema.as_deref(), &table, &changes)
                .await
                .map_err(|e| format!("{e:#}"));
            let elapsed_ms = start.elapsed().as_millis() as u64;
            match &res {
                Ok(stmts) => record_command_log(
                    &connection_id,
                    &conn_name,
                    database,
                    dialect,
                    "table-edit",
                    stmts.join(";\n"),
                    elapsed_ms,
                    None,
                    None,
                ),
                Err(err) => record_command_log(
                    &connection_id,
                    &conn_name,
                    database,
                    dialect,
                    "table-edit",
                    format!("-- apply_changes on {table} ({} changes)", changes.len()),
                    elapsed_ms,
                    None,
                    Some(err.clone()),
                ),
            }
            res
        })
        .await
    }

    /// Applies staged edits directly from a Rust `GridDataset` inside a single transaction.
    pub async fn apply_dataset_changes(
        connection_id: String,
        dataset_id: u64,
        database: Option<String>,
        schema: Option<String>,
        table: String,
    ) -> Result<Vec<String>, String> {
        let (_, conn_name, dialect, session) = get_active(&connection_id)?;
        let ds =
            get_dataset(dataset_id).ok_or_else(|| format!("dataset {dataset_id} not found"))?;
        let changes = ds
            .read()
            .map_err(|_| "dataset lock poisoned".to_owned())?
            .build_row_changes();
        run_bg(async move {
            let start = Instant::now();
            let res = session
                .apply_changes(database.as_deref(), schema.as_deref(), &table, &changes)
                .await
                .map_err(|e| format!("{e:#}"));
            let elapsed_ms = start.elapsed().as_millis() as u64;
            match res {
                Ok(executed) => {
                    record_command_log(
                        &connection_id,
                        &conn_name,
                        database,
                        dialect,
                        "table-edit",
                        executed.join(";\n"),
                        elapsed_ms,
                        None,
                        None,
                    );
                    // Fold committed changes into base_rows immediately so a subsequent refresh
                    // failure can never replay already-committed inserts/updates/deletes.
                    if let Ok(mut guard) = ds.write() {
                        guard.mark_changes_applied();
                    }
                    Ok(executed)
                }
                Err(err) => {
                    record_command_log(
                        &connection_id,
                        &conn_name,
                        database,
                        dialect,
                        "table-edit",
                        format!(
                            "-- apply_dataset_changes on {table} ({} changes)",
                            changes.len()
                        ),
                        elapsed_ms,
                        None,
                        Some(err.clone()),
                    );
                    Err(err)
                }
            }
        })
        .await
    }

    /// Executes one or more SQL statements, stores result sets in the Rust dataset store,
    /// and logs the run in SQL history.
    pub async fn execute_sql(
        connection_id: String,
        database: Option<String>,
        sql: String,
    ) -> Result<QueryExecutionMeta, String> {
        let (session_id, conn_name, dialect, session) = get_active(&connection_id)?;
        let root = app_data_root();
        let conn_id_for_log = connection_id.clone();
        let db_for_log = database.clone();
        let sql_for_log = sql.clone();
        run_bg(async move {
            let total_start = Instant::now();
            let driver_start = Instant::now();
            let res = session.execute_sql(database.as_deref(), &sql).await;
            let driver_ms = driver_start.elapsed().as_millis() as u64;
            let had_ddl = navidog_sql::contains_ddl_statement(dialect, &sql_for_log);
            if had_ddl {
                invalidate_connection_meta_cache(&conn_id_for_log);
            }
            match res {
                Ok(mut exec) => {
                    let enrich_start = Instant::now();
                    let mut meta_hits = 0usize;
                    let mut meta_misses = 0usize;
                    // Enrich single-table SELECT results with target table + primary key info for inline editing.
                    for r in &mut exec.results {
                        if r.columns.is_empty() {
                            continue;
                        }
                        if let Some((schema, table)) =
                            navidog_sql::editable_source_table(dialect, &r.statement)
                        {
                            r.editable_table = Some(table.clone());
                            r.editable_schema = schema.clone();
                            let meta = match get_cached_table_meta(
                                &conn_id_for_log,
                                session_id,
                                db_for_log.as_deref(),
                                schema.as_deref(),
                                &table,
                            ) {
                                Some(m) => {
                                    meta_hits += 1;
                                    Some(m)
                                }
                                None => {
                                    meta_misses += 1;
                                    let meta_gen = meta_cache_generation(&conn_id_for_log);
                                    let fetched = session
                                        .describe_table(
                                            db_for_log.as_deref(),
                                            schema.as_deref(),
                                            &table,
                                        )
                                        .await
                                        .ok();
                                    if let Some(ref m) = fetched {
                                        put_cached_table_meta(
                                            &conn_id_for_log,
                                            session_id,
                                            db_for_log.as_deref(),
                                            schema.as_deref(),
                                            &table,
                                            m.clone(),
                                            meta_gen,
                                        );
                                    }
                                    fetched
                                }
                            };
                            if let Some(meta) = meta {
                                for col in &mut r.columns {
                                    if let Some(cm) = meta
                                        .columns
                                        .iter()
                                        .find(|c| c.name.eq_ignore_ascii_case(&col.name))
                                    {
                                        if cm.primary_key {
                                            col.primary_key = true;
                                        }
                                        if col.data_type.is_empty() {
                                            col.data_type = cm.data_type.clone();
                                        }
                                        if col.comment.is_none() {
                                            col.comment = cm.comment.clone();
                                        }
                                    }
                                }
                            }
                        }
                    }
                    let enrich_ms = enrich_start.elapsed().as_millis() as u64;
                    let stmt_count = exec.results.len();
                    let total_rows: u64 = exec.results.iter().map(|r| r.affected_rows).sum();
                    let sql_preview = logging::sql_preview(&sql_for_log);
                    record_history_async(
                        root,
                        SqlHistoryEntry::success(
                            conn_id_for_log.clone(),
                            conn_name.clone(),
                            db_for_log.clone(),
                            dialect,
                            sql_for_log.clone(),
                            exec.total_elapsed_ms,
                            Some(total_rows),
                        ),
                    );
                    let ds_start = Instant::now();
                    let meta_results: Vec<QueryResultDatasetMeta> = exec
                        .results
                        .into_iter()
                        .map(|r| {
                            let row_count = r.rows.len();
                            let columns = r.columns.clone();
                            let dataset_id = if !r.columns.is_empty() {
                                Some(insert_dataset(GridDataset::new(r.columns, r.rows)))
                            } else {
                                None
                            };
                            QueryResultDatasetMeta {
                                dataset_id,
                                statement: r.statement,
                                columns,
                                row_count,
                                affected_rows: r.affected_rows,
                                elapsed_ms: r.elapsed_ms,
                                message: r.message,
                                editable_table: r.editable_table,
                                editable_schema: r.editable_schema,
                            }
                        })
                        .collect();
                    let dataset_insert_ms = ds_start.elapsed().as_millis() as u64;
                    let total_ms = total_start.elapsed().as_millis() as u64;

                    record_command_log(
                        &conn_id_for_log,
                        &conn_name,
                        db_for_log.clone(),
                        dialect,
                        "query",
                        &sql_for_log,
                        exec.total_elapsed_ms,
                        Some(total_rows as u64),
                        None,
                    );

                    tracing::info!(
                        connection_id = %conn_id_for_log,
                        connection_name = %conn_name,
                        dialect = ?dialect,
                        statements = stmt_count,
                        total_rows,
                        elapsed_ms = total_ms,
                        "executed sql"
                    );
                    tracing::debug!(
                        connection_id = %conn_id_for_log,
                        database = ?db_for_log,
                        dialect = ?dialect,
                        driver_ms,
                        driver_reported_ms = exec.total_elapsed_ms,
                        enrich_ms,
                        meta_hits,
                        meta_misses,
                        had_ddl,
                        dataset_insert_ms,
                        total_ms,
                        sql = %sql_preview,
                        "execute_sql phase breakdown"
                    );
                    Ok(QueryExecutionMeta {
                        results: meta_results,
                        total_elapsed_ms: exec.total_elapsed_ms,
                    })
                }
                Err(err) => {
                    let msg = format!("{err:#}");
                    record_command_log(
                        &conn_id_for_log,
                        &conn_name,
                        db_for_log.clone(),
                        dialect,
                        "query",
                        &sql_for_log,
                        driver_ms,
                        None,
                        Some(msg.clone()),
                    );
                    let sanitized_err = logging::sanitize_error(&err);
                    let sql_preview = logging::sql_preview(&sql_for_log);
                    tracing::error!(
                        connection_id = %conn_id_for_log,
                        connection_name = %conn_name,
                        dialect = ?dialect,
                        elapsed_ms = total_start.elapsed().as_millis() as u64,
                        error = %sanitized_err,
                        "sql execution failed"
                    );
                    tracing::debug!(
                        connection_id = %conn_id_for_log,
                        database = ?db_for_log,
                        driver_ms,
                        sql = %sql_preview,
                        "failed sql preview"
                    );
                    record_history_async(
                        root,
                        SqlHistoryEntry::failure(
                            conn_id_for_log,
                            conn_name,
                            db_for_log,
                            dialect,
                            sql_for_log,
                            0,
                            msg.clone(),
                        ),
                    );
                    Err(msg)
                }
            }
        })
        .await
    }

    /// Runs `EXPLAIN` / `EXPLAIN QUERY PLAN` for a SQL statement and stores the plan in the dataset store.
    pub async fn explain_sql(
        connection_id: String,
        database: Option<String>,
        sql: String,
    ) -> Result<QueryResultDatasetMeta, String> {
        let (_, conn_name, dialect, session) = get_active(&connection_id)?;
        run_bg(async move {
            let start = Instant::now();
            let plan = session
                .explain_sql(database.as_deref(), &sql)
                .await
                .map_err(|e| {
                    let err = format!("{e:#}");
                    record_command_log(
                        &connection_id,
                        &conn_name,
                        database.clone(),
                        dialect,
                        "explain",
                        format!("EXPLAIN {sql}"),
                        start.elapsed().as_millis() as u64,
                        None,
                        Some(err.clone()),
                    );
                    err
                })?;
            record_command_log(
                &connection_id,
                &conn_name,
                database,
                dialect,
                "explain",
                &plan.statement,
                plan.elapsed_ms,
                Some(plan.rows.len() as u64),
                None,
            );
            let row_count = plan.rows.len();
            let columns = plan.columns.clone();
            let dataset_id = if !plan.columns.is_empty() {
                Some(insert_dataset(GridDataset::new(plan.columns, plan.rows)))
            } else {
                None
            };
            Ok(QueryResultDatasetMeta {
                dataset_id,
                statement: plan.statement,
                columns,
                row_count,
                affected_rows: plan.affected_rows,
                elapsed_ms: plan.elapsed_ms,
                message: plan.message,
                editable_table: plan.editable_table,
                editable_schema: plan.editable_schema,
            })
        })
        .await
    }

    /// Begins an explicit transaction on the connection session.
    pub async fn begin_tx(connection_id: String) -> Result<(), String> {
        let (_, conn_name, dialect, session) = get_active(&connection_id)?;
        run_bg(async move {
            let start = Instant::now();
            let res = session.begin_tx().await.map_err(|e| format!("{e:#}"));
            record_command_log(
                &connection_id,
                &conn_name,
                None,
                dialect,
                "tx",
                "BEGIN",
                start.elapsed().as_millis() as u64,
                None,
                res.as_ref().err().cloned(),
            );
            res
        })
        .await
    }

    /// Commits the active explicit transaction.
    pub async fn commit_tx(connection_id: String) -> Result<(), String> {
        let (_, conn_name, dialect, session) = get_active(&connection_id)?;
        run_bg(async move {
            let start = Instant::now();
            let res = session.commit_tx().await.map_err(|e| format!("{e:#}"));
            record_command_log(
                &connection_id,
                &conn_name,
                None,
                dialect,
                "tx",
                "COMMIT",
                start.elapsed().as_millis() as u64,
                None,
                res.as_ref().err().cloned(),
            );
            res
        })
        .await
    }

    /// Rolls back the active explicit transaction.
    pub async fn rollback_tx(connection_id: String) -> Result<(), String> {
        let (_, conn_name, dialect, session) = get_active(&connection_id)?;
        run_bg(async move {
            let start = Instant::now();
            let res = session.rollback_tx().await.map_err(|e| format!("{e:#}"));
            record_command_log(
                &connection_id,
                &conn_name,
                None,
                dialect,
                "tx",
                "ROLLBACK",
                start.elapsed().as_millis() as u64,
                None,
                res.as_ref().err().cloned(),
            );
            // Rolling back a transaction may revert DDL whose schema was cached mid-transaction.
            invalidate_connection_meta_cache(&connection_id);
            res
        })
        .await
    }

    /// Runs a dialect-specific table maintenance action.
    pub async fn maintain_table(
        connection_id: String,
        database: Option<String>,
        schema: Option<String>,
        table: String,
        action: MaintenanceAction,
    ) -> Result<MaintenanceOutput, String> {
        let (_, conn_name, dialect, session) = get_active(&connection_id)?;
        let act = action;
        run_bg(async move {
            let start = Instant::now();
            let out = session
                .maintain_table(database.as_deref(), schema.as_deref(), &table, act)
                .await
                .map_err(|e| {
                    let err = format!("{e:#}");
                    record_command_log(
                        &connection_id,
                        &conn_name,
                        database.clone(),
                        dialect,
                        "maintenance",
                        format!("{act:?} {table}"),
                        start.elapsed().as_millis() as u64,
                        None,
                        Some(err.clone()),
                    );
                    err
                })?;
            record_command_log(
                &connection_id,
                &conn_name,
                database,
                dialect,
                "maintenance",
                &out.sql,
                out.elapsed_ms,
                None,
                None,
            );
            Ok(out)
        })
        .await
    }

    /// Creates a new database on the connected server.
    pub async fn create_database(
        connection_id: String,
        name: String,
        charset: Option<String>,
        collation: Option<String>,
    ) -> Result<(), String> {
        let session = get_session(&connection_id)?;
        run_bg(async move {
            session
                .create_database(&name, charset.as_deref(), collation.as_deref())
                .await
                .map_err(|e| format!("{e:#}"))
        })
        .await
    }

    /// Creates a new schema inside a database.
    pub async fn create_schema(
        connection_id: String,
        database: Option<String>,
        name: String,
        owner: Option<String>,
    ) -> Result<(), String> {
        let session = get_session(&connection_id)?;
        run_bg(async move {
            session
                .create_schema(database.as_deref(), &name, owner.as_deref())
                .await
                .map_err(|e| format!("{e:#}"))
        })
        .await
    }

    /// Drops an object (table, view, function, procedure, trigger, event).
    pub async fn drop_object(
        connection_id: String,
        database: Option<String>,
        schema: Option<String>,
        kind: ObjectKind,
        name: String,
    ) -> Result<(), String> {
        let (_, conn_name, dialect, session) = get_active(&connection_id)?;
        let obj_kind = kind;
        run_bg(async move {
            let start = Instant::now();
            let logged_sql = format_drop_object_sql(
                dialect,
                database.as_deref(),
                schema.as_deref(),
                obj_kind,
                &name,
            );
            let res = session
                .drop_object(database.as_deref(), schema.as_deref(), obj_kind, &name)
                .await
                .map_err(|e| format!("{e:#}"));
            record_command_log(
                &connection_id,
                &conn_name,
                database,
                dialect,
                "ddl",
                logged_sql,
                start.elapsed().as_millis() as u64,
                None,
                res.as_ref().err().cloned(),
            );
            res?;
            invalidate_connection_meta_cache(&connection_id);
            Ok(())
        })
        .await
    }

    /// Renames a table or view.
    pub async fn rename_object(
        connection_id: String,
        database: Option<String>,
        schema: Option<String>,
        kind: ObjectKind,
        old_name: String,
        new_name: String,
    ) -> Result<(), String> {
        let session = get_session(&connection_id)?;
        let obj_kind = kind;
        run_bg(async move {
            session
                .rename_object(
                    database.as_deref(),
                    schema.as_deref(),
                    obj_kind,
                    &old_name,
                    &new_name,
                )
                .await
                .map_err(|e| format!("{e:#}"))?;
            invalidate_connection_meta_cache(&connection_id);
            Ok(())
        })
        .await
    }

    /// Duplicates a table's structure (and optionally copies all rows).
    pub async fn duplicate_table(
        connection_id: String,
        database: Option<String>,
        schema: Option<String>,
        source: String,
        target: String,
        with_data: bool,
    ) -> Result<(), String> {
        let session = get_session(&connection_id)?;
        run_bg(async move {
            session
                .duplicate_table(
                    database.as_deref(),
                    schema.as_deref(),
                    &source,
                    &target,
                    with_data,
                )
                .await
                .map_err(|e| format!("{e:#}"))
        })
        .await
    }

    /// Truncates a table.
    pub async fn truncate_table(
        connection_id: String,
        database: Option<String>,
        schema: Option<String>,
        table: String,
    ) -> Result<(), String> {
        let (_, conn_name, dialect, session) = get_active(&connection_id)?;
        run_bg(async move {
            let start = Instant::now();
            let logged_sql =
                format_truncate_table_sql(dialect, database.as_deref(), schema.as_deref(), &table);
            let res = session
                .truncate_table(database.as_deref(), schema.as_deref(), &table)
                .await
                .map_err(|e| format!("{e:#}"));
            record_command_log(
                &connection_id,
                &conn_name,
                database,
                dialect,
                "ddl",
                logged_sql,
                start.elapsed().as_millis() as u64,
                None,
                res.as_ref().err().cloned(),
            );
            res
        })
        .await
    }

    /// Empties a table via `DELETE FROM`.
    pub async fn empty_table(
        connection_id: String,
        database: Option<String>,
        schema: Option<String>,
        table: String,
    ) -> Result<(), String> {
        let (_, conn_name, dialect, session) = get_active(&connection_id)?;
        run_bg(async move {
            let start = Instant::now();
            let logged_sql =
                format_empty_table_sql(dialect, database.as_deref(), schema.as_deref(), &table);
            let res = session
                .empty_table(database.as_deref(), schema.as_deref(), &table)
                .await
                .map_err(|e| format!("{e:#}"));
            record_command_log(
                &connection_id,
                &conn_name,
                database,
                dialect,
                "ddl",
                logged_sql,
                start.elapsed().as_millis() as u64,
                None,
                res.as_ref().err().cloned(),
            );
            res
        })
        .await
    }
}

pub(crate) fn qualify_ddl_target(
    dialect: Dialect,
    database: Option<&str>,
    schema: Option<&str>,
    name: &str,
) -> String {
    let scope = match dialect {
        Dialect::Postgres => Some(schema.filter(|s| !s.is_empty()).unwrap_or("public")),
        Dialect::MySql | Dialect::MariaDb | Dialect::Sqlite | Dialect::Redis => {
            schema.or(database).filter(|s| !s.is_empty())
        }
    };
    quote_table(dialect, scope, name)
}

pub(crate) fn format_drop_object_sql(
    dialect: Dialect,
    database: Option<&str>,
    schema: Option<&str>,
    kind: ObjectKind,
    name: &str,
) -> String {
    let target = qualify_ddl_target(dialect, database, schema, name);
    let kw = match kind {
        ObjectKind::Table => "TABLE",
        ObjectKind::View => "VIEW",
        ObjectKind::Function => "FUNCTION",
        ObjectKind::Procedure => "PROCEDURE",
        ObjectKind::Trigger => "TRIGGER",
        ObjectKind::Event => "EVENT",
    };
    format!("DROP {kw} IF EXISTS {target};")
}

pub(crate) fn format_truncate_table_sql(
    dialect: Dialect,
    database: Option<&str>,
    schema: Option<&str>,
    table: &str,
) -> String {
    let target = qualify_ddl_target(dialect, database, schema, table);
    if dialect == Dialect::Sqlite {
        format!("DELETE FROM {target};")
    } else {
        format!("TRUNCATE TABLE {target};")
    }
}

pub(crate) fn format_empty_table_sql(
    dialect: Dialect,
    database: Option<&str>,
    schema: Option<&str>,
    table: &str,
) -> String {
    let target = qualify_ddl_target(dialect, database, schema, table);
    format!("DELETE FROM {target};")
}
