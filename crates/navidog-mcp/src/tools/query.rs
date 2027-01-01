use std::sync::Arc;
use std::time::Duration;

use navidog_core::{Dialect, McpPermissionLevel};
use navidog_db::Session;
use navidog_sql::{contains_ddl_statement, split_statements};
use serde_json::{Value, json};

use super::{
    DEFAULT_MAX_ROWS, ExecuteBatchArgs, ExecuteQueryArgs, ExplainQueryArgs, MAX_ALLOWED_ROWS,
    McpRuntime, OpenSessionArgs, ReadOnlyQueryArgs, SessionIdArgs, clamp_max_rows,
    resolve_database, resolve_timeout, result_set_to_json,
};
use crate::error::{AppResult, McpAppError};
use crate::policy::{PolicySnapshot, contains_explain_analyze, contains_explicit_tx_control};
use crate::session::{TransactionState, open_driver_session};

impl McpRuntime {
    pub(super) async fn tool_query(
        &self,
        snap: &PolicySnapshot,
        args: ReadOnlyQueryArgs,
    ) -> AppResult<Value> {
        let conn = snap.resolve_connection(
            args.connection_id.as_deref(),
            args.connection_name.as_deref(),
        )?;
        let db = resolve_database(conn, args.database.as_deref(), snap)?;
        snap.check_strict_read_only_sql(conn, db.as_deref(), &args.sql)?;

        let timeout = resolve_timeout(snap, args.timeout_secs);
        let max_rows = clamp_max_rows(args.max_rows);
        if snap.env.debug_sql {
            eprintln!("[navidog:mcp:query] [{}] {}", conn.name, args.sql);
        }

        let session = open_driver_session(conn, &self.vault).await?;
        let exec = tokio::time::timeout(timeout, session.execute_sql(db.as_deref(), &args.sql))
            .await
            .map_err(|_| {
                McpAppError::timeout(format!("query timed out after {}s", timeout.as_secs()))
            })?
            .map_err(|e| McpAppError::runtime(format!("query failed: {e}")))?;

        let result = exec
            .results
            .first()
            .map(|rs| result_set_to_json(rs, max_rows))
            .unwrap_or_else(|| json!({ "columns": [], "rows": [], "rowCount": 0 }));

        Ok(json!({
            "connectionName": conn.name,
            "database": db,
            "totalElapsedMs": exec.total_elapsed_ms,
            "result": result,
        }))
    }

    pub(super) async fn tool_execute_query(
        &self,
        snap: &PolicySnapshot,
        args: ExecuteQueryArgs,
    ) -> AppResult<Value> {
        let timeout = resolve_timeout(snap, args.timeout_secs);
        let max_rows = clamp_max_rows(args.max_rows);

        if let Some(ref sid) = args.session_id {
            let stateful = self.sessions.get(sid).await?;
            let conn = snap.resolve_connection(Some(&stateful.connection_id), None)?;
            if contains_explicit_tx_control(conn.dialect, &args.sql) {
                return Err(McpAppError::sql_blocked(
                    "raw transaction statements (BEGIN/COMMIT/ROLLBACK/SAVEPOINT) are blocked on stateful sessions; use navidog_begin_transaction, navidog_commit_transaction, and navidog_rollback_transaction instead",
                ));
            }
            let db = args
                .database
                .as_deref()
                .map(str::to_owned)
                .or_else(|| stateful.database.clone());
            let risk = snap.check_sql_execution(conn, db.as_deref(), &args.sql, None)?;
            if snap.env.debug_sql {
                eprintln!("[navidog:mcp:session:{sid}] {}", args.sql);
            }
            let sql = args.sql.clone();
            let db_clone = db.clone();
            let exec = stateful
                .run_serialized(|session, tx_state| async move {
                    let fut = tokio::time::timeout(
                        timeout,
                        session.execute_sql(db_clone.as_deref(), &sql),
                    )
                    .await;
                    match fut {
                        Err(_) => {
                            let next = if tx_state == TransactionState::Active {
                                Some(TransactionState::Unknown)
                            } else {
                                None
                            };
                            (
                                Err(McpAppError::timeout(format!(
                                    "query timed out after {}s",
                                    timeout.as_secs()
                                ))),
                                next,
                            )
                        }
                        Ok(Err(e)) => (
                            Err(McpAppError::runtime(format!("query failed: {e}"))),
                            None,
                        ),
                        Ok(Ok(exec)) => (Ok(exec), None),
                    }
                })
                .await?;
            let tx_state = stateful.tx_state().await;
            let results: Vec<Value> = exec
                .results
                .iter()
                .map(|rs| result_set_to_json(rs, max_rows))
                .collect();
            return Ok(json!({
                "sessionId": sid,
                "transactionState": tx_state,
                "connectionName": conn.name,
                "database": db,
                "riskLevel": risk.as_str(),
                "totalElapsedMs": exec.total_elapsed_ms,
                "results": results,
            }));
        }

        let conn = snap.resolve_connection(
            args.connection_id.as_deref(),
            args.connection_name.as_deref(),
        )?;
        let db = resolve_database(conn, args.database.as_deref(), snap)?;
        let risk = snap.check_sql_execution(conn, db.as_deref(), &args.sql, None)?;
        if snap.env.debug_sql {
            eprintln!("[navidog:mcp:exec] [{}] {}", conn.name, args.sql);
        }

        let session = open_driver_session(conn, &self.vault).await?;
        let exec = tokio::time::timeout(timeout, session.execute_sql(db.as_deref(), &args.sql))
            .await
            .map_err(|_| {
                McpAppError::timeout(format!("query timed out after {}s", timeout.as_secs()))
            })?
            .map_err(|e| McpAppError::runtime(format!("query failed: {e}")))?;

        let results: Vec<Value> = exec
            .results
            .iter()
            .map(|rs| result_set_to_json(rs, max_rows))
            .collect();
        Ok(json!({
            "connectionName": conn.name,
            "database": db,
            "riskLevel": risk.as_str(),
            "totalElapsedMs": exec.total_elapsed_ms,
            "results": results,
        }))
    }

    pub(super) async fn tool_explain_query(
        &self,
        snap: &PolicySnapshot,
        args: ExplainQueryArgs,
    ) -> AppResult<Value> {
        let conn = snap.resolve_connection(
            args.connection_id.as_deref(),
            args.connection_name.as_deref(),
        )?;
        let db = resolve_database(conn, args.database.as_deref(), snap)?;
        if contains_explain_analyze(conn.dialect, &args.sql) {
            return Err(McpAppError::sql_blocked(
                "EXPLAIN ANALYZE is forbidden because it executes the underlying query",
            ));
        }
        snap.check_strict_read_only_sql(conn, db.as_deref(), &args.sql)?;

        let secs = args.timeout_secs.unwrap_or(30).clamp(1, 60);
        let timeout = Duration::from_secs(secs);

        let session = open_driver_session(conn, &self.vault).await?;
        let plan = tokio::time::timeout(timeout, session.explain_sql(db.as_deref(), &args.sql))
            .await
            .map_err(|_| McpAppError::timeout(format!("explain timed out after {secs}s")))?
            .map_err(|e| McpAppError::runtime(format!("explain_query failed: {e}")))?;

        Ok(json!({
            "connectionName": conn.name,
            "dialect": conn.dialect,
            "database": db,
            "plan": result_set_to_json(&plan, MAX_ALLOWED_ROWS),
        }))
    }

    pub(super) async fn tool_execute_batch(
        &self,
        snap: &PolicySnapshot,
        args: ExecuteBatchArgs,
    ) -> AppResult<Value> {
        let use_tx = args.use_transaction.unwrap_or(false);
        let continue_on_error = args.continue_on_error.unwrap_or(false);
        if use_tx && args.session_id.is_some() {
            return Err(McpAppError::invalid_argument(
                "use_transaction cannot be combined with session_id; use navidog_begin_transaction on the session instead",
            ));
        }
        if use_tx && continue_on_error {
            return Err(McpAppError::invalid_argument(
                "use_transaction cannot be combined with continue_on_error",
            ));
        }

        let timeout = resolve_timeout(snap, args.timeout_secs);
        let max_rows = DEFAULT_MAX_ROWS;

        let (conn, db, maybe_stateful) = if let Some(ref sid) = args.session_id {
            let stateful = self.sessions.get(sid).await?;
            let conn = snap.resolve_connection(Some(&stateful.connection_id), None)?;
            let db = args
                .database
                .as_deref()
                .map(str::to_owned)
                .or_else(|| stateful.database.clone());
            (conn, db, Some(stateful))
        } else {
            let conn = snap.resolve_connection(
                args.connection_id.as_deref(),
                args.connection_name.as_deref(),
            )?;
            let db = resolve_database(conn, args.database.as_deref(), snap)?;
            (conn, db, None)
        };

        // Validate entire script against policy before executing any statement.
        let risk = snap.check_sql_execution(conn, db.as_deref(), &args.sql, None)?;
        let stmts = split_statements(conn.dialect, &args.sql);
        if stmts.is_empty() {
            return Err(McpAppError::invalid_argument(
                "batch script contains no SQL statements",
            ));
        }

        if use_tx && contains_explicit_tx_control(conn.dialect, &args.sql) {
            return Err(McpAppError::sql_blocked(
                "raw transaction statements (BEGIN/COMMIT/ROLLBACK/SAVEPOINT) cannot be used inside use_transaction batches because the batch already manages the transaction boundary",
            ));
        }

        if use_tx
            && stmts.len() > 1
            && matches!(conn.dialect, Dialect::MySql | Dialect::MariaDb)
            && contains_ddl_statement(conn.dialect, &args.sql)
        {
            return Err(McpAppError::transaction_unsupported(
                "MySQL/MariaDB DDL statements trigger implicit commits and cannot be executed atomically with use_transaction",
            ));
        }

        let stmt_count = stmts.len();

        if let Some(stateful) = maybe_stateful {
            if contains_explicit_tx_control(conn.dialect, &args.sql) {
                return Err(McpAppError::sql_blocked(
                    "raw transaction statements (BEGIN/COMMIT/ROLLBACK/SAVEPOINT) are blocked on stateful sessions; use navidog_begin_transaction, navidog_commit_transaction, and navidog_rollback_transaction instead",
                ));
            }
            let db_clone = db.clone();
            let stmt_texts: Vec<String> = stmts.into_iter().map(|s| s.text).collect();
            let (outcomes, timed_out) = stateful
                .run_serialized(|session, tx_state| async move {
                    let (outcomes, timed_out) = run_batch_statements(
                        session,
                        db_clone.as_deref(),
                        &stmt_texts,
                        continue_on_error,
                        max_rows,
                        timeout,
                    )
                    .await;
                    let next = if timed_out && tx_state == TransactionState::Active {
                        Some(TransactionState::Unknown)
                    } else {
                        None
                    };
                    (Ok((outcomes, timed_out)), next)
                })
                .await?;
            let tx_state = stateful.tx_state().await;
            let completed = !timed_out && outcomes.len() == stmt_count;
            return Ok(json!({
                "sessionId": stateful.session_id,
                "transactionState": tx_state,
                "connectionName": conn.name,
                "database": db,
                "riskLevel": risk.as_str(),
                "timedOut": timed_out,
                "completed": completed,
                "statementResults": outcomes,
            }));
        }

        // Open driver session targeted at the resolved batch database so PostgreSQL `begin_tx()`
        // starts and commits/rolls back on the exact database selected for the batch.
        let mut batch_conn = conn.clone();
        if db.is_some() {
            batch_conn.database = db.clone();
        }
        let session = open_driver_session(&batch_conn, &self.vault).await?;
        let stmt_texts: Vec<String> = stmts.into_iter().map(|s| s.text).collect();

        if use_tx && stmt_texts.len() > 1 {
            session.begin_tx().await.map_err(|e| {
                McpAppError::transaction_unsupported(format!(
                    "failed to begin batch transaction: {e}"
                ))
            })?;
            let mut total_affected = 0u64;
            let mut total_elapsed_ms = 0u64;
            for (idx, stmt) in stmt_texts.iter().enumerate() {
                match tokio::time::timeout(timeout, session.execute_sql(db.as_deref(), stmt)).await
                {
                    Ok(Ok(exec)) => {
                        total_elapsed_ms += exec.total_elapsed_ms;
                        for r in &exec.results {
                            total_affected += r.affected_rows;
                        }
                    }
                    Ok(Err(e)) => {
                        return match session.rollback_tx().await {
                            Ok(()) => Err(McpAppError::runtime(format!(
                                "batch rolled back at statement #{}: {e}",
                                idx + 1
                            ))),
                            Err(rb_err) => Err(McpAppError::transaction_state_unknown(format!(
                                "batch failed at statement #{}: {e}; rollback also failed: {rb_err}",
                                idx + 1
                            ))),
                        };
                    }
                    Err(_) => {
                        return match session.rollback_tx().await {
                            Ok(()) => Err(McpAppError::timeout(format!(
                                "batch rolled back after timeout at statement #{}",
                                idx + 1
                            ))),
                            Err(rb_err) => Err(McpAppError::transaction_state_unknown(format!(
                                "batch timed out at statement #{}; rollback also failed: {rb_err}",
                                idx + 1
                            ))),
                        };
                    }
                }
            }
            session.commit_tx().await.map_err(|e| {
                McpAppError::runtime(format!("failed to commit batch transaction: {e}"))
            })?;
            return Ok(json!({
                "connectionName": conn.name,
                "database": db,
                "riskLevel": risk.as_str(),
                "useTransaction": true,
                "committed": true,
                "statementCount": stmt_texts.len(),
                "totalAffectedRows": total_affected,
                "totalElapsedMs": total_elapsed_ms,
            }));
        }

        let (outcomes, timed_out) = run_batch_statements(
            session,
            db.as_deref(),
            &stmt_texts,
            continue_on_error,
            max_rows,
            timeout,
        )
        .await;
        let completed = !timed_out && outcomes.len() == stmt_count;

        Ok(json!({
            "connectionName": conn.name,
            "database": db,
            "riskLevel": risk.as_str(),
            "useTransaction": false,
            "timedOut": timed_out,
            "completed": completed,
            "statementResults": outcomes,
        }))
    }

    pub(super) async fn tool_open_session(
        &self,
        snap: &PolicySnapshot,
        args: OpenSessionArgs,
    ) -> AppResult<Value> {
        let conn = snap.resolve_connection(
            args.connection_id.as_deref(),
            args.connection_name.as_deref(),
        )?;
        let db = resolve_database(conn, args.database.as_deref(), snap)?;
        snap.ensure_database_allowed(conn, db.as_deref())?;
        let enable_tx = args.enable_transactions.unwrap_or(true);

        let handle = self
            .sessions
            .open(conn, db.clone(), enable_tx, &self.vault)
            .await?;

        Ok(json!({
            "sessionId": handle.session_id,
            "connectionId": conn.id,
            "connectionName": conn.name,
            "dialect": conn.dialect,
            "database": db,
            "enableTransactions": enable_tx,
            "transactionState": TransactionState::Idle,
            "idleTtlSecs": self.sessions.idle_ttl_secs(),
        }))
    }

    pub(super) async fn tool_begin_transaction(
        &self,
        snap: &PolicySnapshot,
        args: SessionIdArgs,
    ) -> AppResult<Value> {
        let stateful = self.sessions.get(&args.session_id).await?;
        if !stateful.enable_transactions {
            return Err(McpAppError::transaction_unsupported(
                "transactions were disabled when this session was opened",
            ));
        }
        let conn = snap.resolve_connection(Some(&stateful.connection_id), None)?;
        snap.require_permission(
            conn,
            stateful.database.as_deref(),
            McpPermissionLevel::Write,
            "beginning a transaction",
        )?;

        stateful
            .run_serialized(|session, tx_state| async move {
                if tx_state == TransactionState::Active {
                    return (
                        Err(McpAppError::invalid_argument(
                            "a transaction is already active on this session",
                        )),
                        None,
                    );
                }
                match session.begin_tx().await {
                    Ok(()) => (Ok(()), Some(TransactionState::Active)),
                    Err(e) => (
                        Err(McpAppError::runtime(format!(
                            "begin_transaction failed: {e}"
                        ))),
                        None,
                    ),
                }
            })
            .await?;

        Ok(json!({
            "sessionId": stateful.session_id,
            "transactionState": TransactionState::Active,
        }))
    }

    pub(super) async fn tool_commit_transaction(
        &self,
        snap: &PolicySnapshot,
        args: SessionIdArgs,
    ) -> AppResult<Value> {
        let stateful = self.sessions.get(&args.session_id).await?;
        let conn = snap.resolve_connection(Some(&stateful.connection_id), None)?;
        snap.require_permission(
            conn,
            stateful.database.as_deref(),
            McpPermissionLevel::Write,
            "committing a transaction",
        )?;

        stateful
            .run_serialized(|session, tx_state| async move {
                if tx_state != TransactionState::Active {
                    return (
                        Err(McpAppError::invalid_argument(
                            "no active transaction to commit on this session",
                        )),
                        None,
                    );
                }
                match session.commit_tx().await {
                    Ok(()) => (Ok(()), Some(TransactionState::Idle)),
                    Err(e) => (
                        Err(McpAppError::transaction_state_unknown(format!(
                            "commit_transaction failed: {e}"
                        ))),
                        Some(TransactionState::Unknown),
                    ),
                }
            })
            .await?;

        Ok(json!({
            "sessionId": stateful.session_id,
            "transactionState": TransactionState::Idle,
            "transactionOutcome": "committed",
        }))
    }

    pub(super) async fn tool_rollback_transaction(
        &self,
        _snap: &PolicySnapshot,
        args: SessionIdArgs,
    ) -> AppResult<Value> {
        // Always allow rollback for cleanup even if write permission was revoked mid-session.
        let stateful = self.sessions.get(&args.session_id).await?;
        stateful
            .run_serialized(|session, tx_state| async move {
                if tx_state != TransactionState::Active {
                    return (
                        Err(McpAppError::invalid_argument(
                            "no active transaction to roll back on this session",
                        )),
                        None,
                    );
                }
                match session.rollback_tx().await {
                    Ok(()) => (Ok(()), Some(TransactionState::Idle)),
                    Err(e) => (
                        Err(McpAppError::transaction_state_unknown(format!(
                            "rollback_transaction failed: {e}"
                        ))),
                        Some(TransactionState::Unknown),
                    ),
                }
            })
            .await?;

        Ok(json!({
            "sessionId": stateful.session_id,
            "transactionState": TransactionState::Idle,
            "transactionOutcome": "rolled_back",
        }))
    }

    pub(super) async fn tool_close_session(&self, args: SessionIdArgs) -> AppResult<Value> {
        let rolled_back = self.sessions.close(&args.session_id).await?;
        Ok(json!({
            "sessionId": args.session_id,
            "closed": true,
            "rolledBackActiveTransaction": rolled_back,
        }))
    }
}

async fn run_batch_statements(
    session: Arc<dyn Session>,
    database: Option<&str>,
    statements: &[String],
    continue_on_error: bool,
    max_rows: usize,
    timeout: Duration,
) -> (Vec<Value>, bool) {
    let mut outcomes = Vec::with_capacity(statements.len());
    let mut timed_out = false;
    for (idx, stmt) in statements.iter().enumerate() {
        let res = tokio::time::timeout(timeout, session.execute_sql(database, stmt)).await;
        match res {
            Ok(Ok(exec)) => {
                let first = exec
                    .results
                    .first()
                    .map(|rs| result_set_to_json(rs, max_rows));
                outcomes.push(json!({
                    "index": idx + 1,
                    "statement": stmt,
                    "ok": true,
                    "elapsedMs": exec.total_elapsed_ms,
                    "result": first,
                }));
            }
            Ok(Err(e)) => {
                outcomes.push(json!({
                    "index": idx + 1,
                    "statement": stmt,
                    "ok": false,
                    "error": e.to_string(),
                }));
                if !continue_on_error {
                    break;
                }
            }
            Err(_) => {
                outcomes.push(json!({
                    "index": idx + 1,
                    "statement": stmt,
                    "ok": false,
                    "timedOut": true,
                    "error": format!("statement timed out after {}s", timeout.as_secs()),
                }));
                timed_out = true;
                break;
            }
        }
    }
    (outcomes, timed_out)
}
