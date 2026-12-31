use navidog_db::ObjectKind;
use serde_json::{Value, json};

use super::{
    ConnectionRefArgs, DatabaseScopeArgs, GetRoutineSourceArgs, GetSchemaContextArgs,
    ListRoutinesArgs, ListTablesArgs, McpRuntime, RedisGetKeyArgs, RedisScanKeysArgs,
    TableTargetArgs, bound_redis_key_detail_for_mcp, resolve_database, resolve_target_scope,
};
use crate::error::{AppResult, McpAppError};
use crate::policy::PolicySnapshot;
use crate::session::{open_driver_session, open_redis_session};

impl McpRuntime {
    pub(super) async fn tool_list_databases(
        &self,
        snap: &PolicySnapshot,
        args: ConnectionRefArgs,
    ) -> AppResult<Value> {
        let conn = snap.resolve_connection(
            args.connection_id.as_deref(),
            args.connection_name.as_deref(),
        )?;
        let session = open_driver_session(conn, &self.vault).await?;
        let dbs = session
            .list_databases()
            .await
            .map_err(|e| McpAppError::runtime(format!("list_databases failed: {e}")))?;
        let filtered: Vec<_> = dbs
            .into_iter()
            .filter(|db| snap.is_database_allowed(conn, Some(&db.name)))
            .collect();
        Ok(json!({
            "connectionId": conn.id,
            "connectionName": conn.name,
            "databases": filtered,
        }))
    }

    pub(super) async fn tool_redis_scan_keys(
        &self,
        snap: &PolicySnapshot,
        args: RedisScanKeysArgs,
    ) -> AppResult<Value> {
        let conn = snap.resolve_connection(
            args.connection_id.as_deref(),
            args.connection_name.as_deref(),
        )?;
        let db = args.db.unwrap_or(conn.redis.db);
        if conn.redis.mode == navidog_core::RedisConnectionMode::Cluster && db != 0 {
            return Err(McpAppError::invalid_argument(format!(
                "Redis Cluster only supports logical database db0 (requested db{db})"
            )));
        }
        let db_name = format!("db{db}");
        snap.ensure_database_allowed(conn, Some(&db_name))?;
        let session = open_redis_session(conn, &self.vault).await?;
        let cursor = args.cursor.as_deref().unwrap_or("0");
        let pattern = args.pattern.as_deref().unwrap_or("*");
        let count = args.count.unwrap_or(100).clamp(10, 500);
        let page = session
            .scan_keys(db, cursor, pattern, args.key_type.as_deref(), count)
            .await
            .map_err(|e| McpAppError::runtime(format!("redis scan failed: {e}")))?;
        Ok(json!({
            "connectionId": conn.id,
            "connectionName": conn.name,
            "db": db,
            "page": page,
        }))
    }

    pub(super) async fn tool_redis_get_key(
        &self,
        snap: &PolicySnapshot,
        args: RedisGetKeyArgs,
    ) -> AppResult<Value> {
        let conn = snap.resolve_connection(
            args.connection_id.as_deref(),
            args.connection_name.as_deref(),
        )?;
        let db = args.db.unwrap_or(conn.redis.db);
        if conn.redis.mode == navidog_core::RedisConnectionMode::Cluster && db != 0 {
            return Err(McpAppError::invalid_argument(format!(
                "Redis Cluster only supports logical database db0 (requested db{db})"
            )));
        }
        let db_name = format!("db{db}");
        snap.ensure_database_allowed(conn, Some(&db_name))?;
        let session = open_redis_session(conn, &self.vault).await?;
        let mut detail = session
            .get_key_detail(db, &args.key)
            .await
            .map_err(|e| McpAppError::runtime(format!("redis get_key failed: {e}")))?;
        let preview_truncated = bound_redis_key_detail_for_mcp(&mut detail);
        Ok(json!({
            "connectionId": conn.id,
            "connectionName": conn.name,
            "db": db,
            "previewTruncated": preview_truncated,
            "detail": detail,
        }))
    }

    pub(super) async fn tool_list_schemas(
        &self,
        snap: &PolicySnapshot,
        args: DatabaseScopeArgs,
    ) -> AppResult<Value> {
        let conn = snap.resolve_connection(
            args.connection_id.as_deref(),
            args.connection_name.as_deref(),
        )?;
        let db = resolve_database(conn, args.database.as_deref(), snap)?;
        snap.ensure_database_allowed(conn, db.as_deref())?;
        let session = open_driver_session(conn, &self.vault).await?;
        let schemas = session
            .list_schemas(db.as_deref())
            .await
            .map_err(|e| McpAppError::runtime(format!("list_schemas failed: {e}")))?;
        Ok(json!({
            "connectionId": conn.id,
            "database": db,
            "schemas": schemas,
        }))
    }

    pub(super) async fn tool_list_tables(
        &self,
        snap: &PolicySnapshot,
        args: ListTablesArgs,
    ) -> AppResult<Value> {
        let conn = snap.resolve_connection(
            args.connection_id.as_deref(),
            args.connection_name.as_deref(),
        )?;
        let (db, eff_schema) =
            resolve_target_scope(conn, args.database.as_deref(), args.schema.as_deref(), snap)?;
        snap.ensure_database_allowed(conn, db.as_deref())?;
        let session = open_driver_session(conn, &self.vault).await?;
        let tables = session
            .list_objects(db.as_deref(), eff_schema.as_deref(), ObjectKind::Table)
            .await
            .map_err(|e| McpAppError::runtime(format!("list tables failed: {e}")))?;
        let views = session
            .list_objects(db.as_deref(), eff_schema.as_deref(), ObjectKind::View)
            .await
            .unwrap_or_default();
        Ok(json!({
            "connectionId": conn.id,
            "connectionName": conn.name,
            "database": db,
            "schema": eff_schema,
            "tables": tables,
            "views": views,
        }))
    }

    pub(super) async fn tool_describe_table(
        &self,
        snap: &PolicySnapshot,
        args: TableTargetArgs,
    ) -> AppResult<Value> {
        let conn = snap.resolve_connection(
            args.connection_id.as_deref(),
            args.connection_name.as_deref(),
        )?;
        let (db, eff_schema) =
            resolve_target_scope(conn, args.database.as_deref(), args.schema.as_deref(), snap)?;
        snap.ensure_database_allowed(conn, db.as_deref())?;
        let session = open_driver_session(conn, &self.vault).await?;
        let meta = session
            .describe_table(db.as_deref(), eff_schema.as_deref(), &args.table)
            .await
            .map_err(|e| McpAppError::runtime(format!("describe_table failed: {e}")))?;
        Ok(json!({
            "connectionId": conn.id,
            "database": db,
            "schema": eff_schema,
            "metadata": meta,
        }))
    }

    pub(super) async fn tool_get_table_ddl(
        &self,
        snap: &PolicySnapshot,
        args: TableTargetArgs,
    ) -> AppResult<Value> {
        let conn = snap.resolve_connection(
            args.connection_id.as_deref(),
            args.connection_name.as_deref(),
        )?;
        let (db, eff_schema) =
            resolve_target_scope(conn, args.database.as_deref(), args.schema.as_deref(), snap)?;
        snap.ensure_database_allowed(conn, db.as_deref())?;
        let session = open_driver_session(conn, &self.vault).await?;
        let ddl = match session
            .object_ddl(
                db.as_deref(),
                eff_schema.as_deref(),
                ObjectKind::Table,
                &args.table,
            )
            .await
        {
            Ok(ddl) => ddl,
            Err(_) => session
                .object_ddl(
                    db.as_deref(),
                    eff_schema.as_deref(),
                    ObjectKind::View,
                    &args.table,
                )
                .await
                .map_err(|e| McpAppError::runtime(format!("get_table_ddl failed: {e}")))?,
        };
        Ok(json!({
            "connectionId": conn.id,
            "database": db,
            "schema": eff_schema,
            "table": args.table,
            "ddl": ddl,
        }))
    }

    pub(super) async fn tool_list_routines(
        &self,
        snap: &PolicySnapshot,
        args: ListRoutinesArgs,
    ) -> AppResult<Value> {
        let conn = snap.resolve_connection(
            args.connection_id.as_deref(),
            args.connection_name.as_deref(),
        )?;
        let (db, eff_schema) =
            resolve_target_scope(conn, args.database.as_deref(), args.schema.as_deref(), snap)?;
        snap.ensure_database_allowed(conn, db.as_deref())?;
        let session = open_driver_session(conn, &self.vault).await?;

        let filter = args
            .routine_type
            .as_deref()
            .map(|s| s.trim().to_ascii_uppercase());
        let mut routines = Vec::new();

        if filter.is_none() || filter.as_deref() == Some("FUNCTION") {
            let funcs = session
                .list_objects(db.as_deref(), eff_schema.as_deref(), ObjectKind::Function)
                .await
                .unwrap_or_default();
            routines.extend(funcs);
        }
        if filter.is_none() || filter.as_deref() == Some("PROCEDURE") {
            let procs = session
                .list_objects(db.as_deref(), eff_schema.as_deref(), ObjectKind::Procedure)
                .await
                .unwrap_or_default();
            routines.extend(procs);
        }

        Ok(json!({
            "connectionId": conn.id,
            "database": db,
            "schema": eff_schema,
            "routines": routines,
        }))
    }

    pub(super) async fn tool_get_routine_source(
        &self,
        snap: &PolicySnapshot,
        args: GetRoutineSourceArgs,
    ) -> AppResult<Value> {
        let conn = snap.resolve_connection(
            args.connection_id.as_deref(),
            args.connection_name.as_deref(),
        )?;
        let (db, eff_schema) =
            resolve_target_scope(conn, args.database.as_deref(), args.schema.as_deref(), snap)?;
        snap.ensure_database_allowed(conn, db.as_deref())?;
        let session = open_driver_session(conn, &self.vault).await?;

        let kinds = match args
            .routine_type
            .as_deref()
            .map(|s| s.trim().to_ascii_uppercase())
            .as_deref()
        {
            Some("PROCEDURE") => vec![ObjectKind::Procedure],
            Some("FUNCTION") => vec![ObjectKind::Function],
            _ => vec![ObjectKind::Function, ObjectKind::Procedure],
        };

        let mut last_err = None;
        for kind in kinds {
            match session
                .object_ddl(db.as_deref(), eff_schema.as_deref(), kind, &args.name)
                .await
            {
                Ok(source) => {
                    return Ok(json!({
                        "connectionId": conn.id,
                        "database": db,
                        "schema": eff_schema,
                        "name": args.name,
                        "routineType": kind,
                        "source": source,
                    }));
                }
                Err(err) => last_err = Some(err),
            }
        }
        Err(McpAppError::runtime(format!(
            "routine '{}' not found: {}",
            args.name,
            last_err
                .map(|e| e.to_string())
                .unwrap_or_else(|| "no source available".to_owned())
        )))
    }

    pub(super) async fn tool_get_schema_context(
        &self,
        snap: &PolicySnapshot,
        args: GetSchemaContextArgs,
    ) -> AppResult<Value> {
        let conn = snap.resolve_connection(
            args.connection_id.as_deref(),
            args.connection_name.as_deref(),
        )?;
        let (db, eff_schema) =
            resolve_target_scope(conn, args.database.as_deref(), args.schema.as_deref(), snap)?;
        snap.ensure_database_allowed(conn, db.as_deref())?;
        let session = open_driver_session(conn, &self.vault).await?;

        let target_tables: Vec<String> = if let Some(explicit) = args.tables {
            explicit
                .into_iter()
                .map(|t| t.trim().to_owned())
                .filter(|t| !t.is_empty())
                .collect()
        } else {
            session
                .list_objects(db.as_deref(), eff_schema.as_deref(), ObjectKind::Table)
                .await
                .map_err(|e| McpAppError::runtime(format!("list tables failed: {e}")))?
                .into_iter()
                .take(40)
                .map(|o| o.name)
                .collect()
        };

        let mut lines = Vec::new();
        lines.push(format!(
            "-- Connection: {} ({})",
            conn.name,
            conn.dialect.display_name()
        ));
        if let Some(ref d) = db {
            lines.push(format!("-- Database: {d}"));
        }
        if let Some(ref s) = eff_schema {
            lines.push(format!("-- Schema: {s}"));
        }

        let mut table_summaries = Vec::new();
        for tbl in &target_tables {
            if let Ok(meta) = session
                .describe_table(db.as_deref(), eff_schema.as_deref(), tbl)
                .await
            {
                let cols: Vec<String> = meta
                    .columns
                    .iter()
                    .map(|c| {
                        let mut parts = vec![format!("{} {}", c.name, c.data_type)];
                        if c.primary_key {
                            parts.push("PK".to_owned());
                        }
                        if !c.nullable {
                            parts.push("NOT NULL".to_owned());
                        }
                        parts.join(" ")
                    })
                    .collect();
                lines.push(format!("TABLE {tbl} ({})", cols.join(", ")));
                for fk in &meta.foreign_keys {
                    lines.push(format!(
                        "  FK ({}) -> {}({})",
                        fk.columns.join(", "),
                        fk.ref_table,
                        fk.ref_columns.join(", ")
                    ));
                }
                table_summaries.push(json!({
                    "table": tbl,
                    "columnCount": meta.columns.len(),
                    "primaryKey": meta.columns.iter().filter(|c| c.primary_key).map(|c| &c.name).collect::<Vec<_>>(),
                    "foreignKeyCount": meta.foreign_keys.len(),
                }));
            }
        }

        Ok(json!({
            "connectionName": conn.name,
            "dialect": conn.dialect,
            "database": db,
            "schema": args.schema,
            "tableCount": table_summaries.len(),
            "tables": table_summaries,
            "context": lines.join("\n"),
        }))
    }
}
