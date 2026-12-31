use std::collections::HashSet;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Instant;

use anyhow::{Context, Result, anyhow, bail};
use async_trait::async_trait;
use navidog_core::Dialect;
use navidog_db::{
    CellValue, CheckConstraintInfo, ColumnInfo, DatabaseInfo, ForeignKeyInfo, IndexInfo,
    MaintenanceAction, MaintenanceOutput, ObjectKind, ObjectSummary, PageResult, QueryExecution,
    QueryResultSet, ResultColumn, RowChange, SchemaInfo, Session, SshTunnel, TableMetadata,
    TableReadRequest, build_order_by, build_row_change_sql, build_where_clause, quote_ident,
    quote_table,
};
use tokio::sync::Mutex;
use tokio_postgres::{Client, SimpleQueryMessage};

use crate::helpers::{
    PgTxAction, classify_pg_tx_stmt, format_pg_column_collation, pg_fk_action, pg_simple_cell,
    pg_structured_type, pg_type_display_name, should_prepare_pg_statement, split_pg_statements,
};
use crate::pool::{PgClientPool, PgConnectSpec, connect_pg_client};

pub struct PostgresSession {
    pub(crate) spec: PgConnectSpec,
    pub(crate) default_database: String,
    /// PostgreSQL connections are bound to a single database; LRU-cache clients per database
    /// while sharing the underlying SSH tunnel and TLS configuration.
    pub(crate) clients: StdMutex<PgClientPool>,
    /// Serializes concurrent cache-miss connects so parallel requests for the same database
    /// reuse a single newly opened connection instead of racing.
    pub(crate) connect_gate: Mutex<()>,
    /// Most recently targeted database (used as default for `begin_tx`).
    pub(crate) last_database: Mutex<String>,
    /// Databases currently holding an open explicit transaction; protected from LRU eviction
    /// independently of `last_database` so queries or transactions on other databases cannot unprotect them.
    pub(crate) active_tx_dbs: StdMutex<HashSet<String>>,
    /// Serializes transaction-control statements (`BEGIN`/`COMMIT`/`ROLLBACK`/`ABORT`) and their
    /// `active_tx_dbs` state updates so overlapping calls cannot clear a newly opened transaction.
    pub(crate) tx_gate: Mutex<()>,
    pub(crate) _tunnel: Option<SshTunnel>,
}

impl PostgresSession {
    fn resolve_database<'a>(&'a self, database: Option<&'a str>) -> &'a str {
        database
            .map(str::trim)
            .filter(|d| !d.is_empty())
            .unwrap_or(&self.default_database)
    }

    async fn resolve_tx_target_db(&self) -> String {
        let last_db = self.last_database.lock().await.clone();
        let active = self.active_tx_dbs.lock().unwrap_or_else(|e| e.into_inner());
        if active.contains(&last_db) {
            return last_db;
        }
        if active.len() == 1
            && let Some(only) = active.iter().next()
        {
            return only.clone();
        }
        last_db
    }

    async fn client_for(&self, database: Option<&str>) -> Result<Arc<Client>> {
        let db = self.resolve_database(database).to_owned();
        {
            let protected = self
                .active_tx_dbs
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone();
            if let Some(client) = self
                .clients
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get_live(&db, &protected)
            {
                return Ok(client);
            }
        }

        let _gate = self.connect_gate.lock().await;
        {
            let protected = self
                .active_tx_dbs
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone();
            if let Some(client) = self
                .clients
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get_live(&db, &protected)
            {
                return Ok(client);
            }
        }

        let entry = connect_pg_client(&self.spec, &db).await?;
        let protected = self
            .active_tx_dbs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let client = self
            .clients
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert_or_reuse(db, entry, &protected);
        Ok(client)
    }
}

impl Drop for PostgresSession {
    fn drop(&mut self) {
        self.clients
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .abort_all();
    }
}

#[async_trait]
impl Session for PostgresSession {
    async fn ping(&self) -> Result<u64> {
        let start = Instant::now();
        let client = self.client_for(None).await?;
        let _ = client.simple_query("SELECT 1").await?;
        Ok(start.elapsed().as_millis() as u64)
    }

    async fn server_version(&self) -> Result<String> {
        let client = self.client_for(None).await?;
        let row = client.query_one("SELECT version()", &[]).await?;
        Ok(row.get(0))
    }

    async fn list_databases(&self) -> Result<Vec<DatabaseInfo>> {
        let client = self.client_for(None).await?;
        let rows = client
            .query(
                "SELECT datname, pg_encoding_to_char(encoding), datcollate \
                 FROM pg_database WHERE datistemplate = false ORDER BY datname",
                &[],
            )
            .await?;
        Ok(rows
            .into_iter()
            .map(|r| DatabaseInfo {
                name: r.get(0),
                charset: r.get(1),
                collation: r.get(2),
            })
            .collect())
    }

    async fn list_schemas(&self, database: Option<&str>) -> Result<Vec<SchemaInfo>> {
        let client = self.client_for(database).await?;
        let rows = client
            .query(
                "SELECT nspname, pg_get_userbyid(nspowner) \
                 FROM pg_namespace \
                 WHERE nspname NOT LIKE 'pg_%' AND nspname <> 'information_schema' \
                 ORDER BY nspname",
                &[],
            )
            .await?;
        Ok(rows
            .into_iter()
            .map(|r| SchemaInfo {
                name: r.get(0),
                owner: r.get(1),
            })
            .collect())
    }

    async fn list_objects(
        &self,
        database: Option<&str>,
        schema: Option<&str>,
        kind: ObjectKind,
    ) -> Result<Vec<ObjectSummary>> {
        let client = self.client_for(database).await?;
        let sc = schema.filter(|s| !s.is_empty()).unwrap_or("public");
        match kind {
            ObjectKind::Table => {
                let rows = client
                    .query(
                        "SELECT c.relname, \
                                GREATEST(c.reltuples::bigint, 0), \
                                pg_total_relation_size(c.oid), \
                                obj_description(c.oid, 'pg_class') \
                         FROM pg_class c \
                         JOIN pg_namespace n ON n.oid = c.relnamespace \
                         WHERE n.nspname = $1 AND c.relkind IN ('r', 'p') \
                         ORDER BY c.relname",
                        &[&sc],
                    )
                    .await?;
                Ok(rows
                    .into_iter()
                    .map(|r| ObjectSummary {
                        name: r.get(0),
                        kind: ObjectKind::Table,
                        schema: Some(sc.to_owned()),
                        row_count: r.get::<_, Option<i64>>(1).map(|v| v.max(0) as u64),
                        data_length: r.get::<_, Option<i64>>(2).map(|v| v.max(0) as u64),
                        engine: Some("PostgreSQL".to_owned()),
                        comment: r.get(3),
                        updated_at: None,
                        identity_args: None,
                    })
                    .collect())
            }
            ObjectKind::View => {
                let rows = client
                    .query(
                        "SELECT c.relname, obj_description(c.oid, 'pg_class') \
                         FROM pg_class c \
                         JOIN pg_namespace n ON n.oid = c.relnamespace \
                         WHERE n.nspname = $1 AND c.relkind IN ('v', 'm') \
                         ORDER BY c.relname",
                        &[&sc],
                    )
                    .await?;
                Ok(rows
                    .into_iter()
                    .map(|r| ObjectSummary {
                        name: r.get(0),
                        kind: ObjectKind::View,
                        schema: Some(sc.to_owned()),
                        row_count: None,
                        data_length: None,
                        engine: None,
                        comment: r.get(1),
                        updated_at: None,
                        identity_args: None,
                    })
                    .collect())
            }
            ObjectKind::Function | ObjectKind::Procedure => {
                let prokind = if kind == ObjectKind::Function {
                    "f"
                } else {
                    "p"
                };
                let rows = client
                    .query(
                        "SELECT p.proname, \
                                pg_get_function_identity_arguments(p.oid), \
                                obj_description(p.oid, 'pg_proc') \
                         FROM pg_proc p \
                         JOIN pg_namespace n ON n.oid = p.pronamespace \
                         WHERE n.nspname = $1 AND p.prokind::text = $2 \
                         ORDER BY p.proname, 2",
                        &[&sc, &prokind],
                    )
                    .await?;
                Ok(rows
                    .into_iter()
                    .map(|r| {
                        let args: String = r.get(1);
                        let args = args.trim();
                        ObjectSummary {
                            name: r.get(0),
                            kind,
                            schema: Some(sc.to_owned()),
                            row_count: None,
                            data_length: None,
                            engine: None,
                            comment: r.get(2),
                            updated_at: None,
                            identity_args: if args.is_empty() {
                                None
                            } else {
                                Some(args.to_owned())
                            },
                        }
                    })
                    .collect())
            }
            ObjectKind::Trigger => {
                let rows = client
                    .query(
                        "SELECT DISTINCT trigger_name FROM information_schema.triggers \
                         WHERE trigger_schema = $1 ORDER BY trigger_name",
                        &[&sc],
                    )
                    .await?;
                Ok(rows
                    .into_iter()
                    .map(|r| ObjectSummary {
                        name: r.get(0),
                        kind: ObjectKind::Trigger,
                        schema: Some(sc.to_owned()),
                        row_count: None,
                        data_length: None,
                        engine: None,
                        comment: None,
                        updated_at: None,
                        identity_args: None,
                    })
                    .collect())
            }
            ObjectKind::Event => Ok(Vec::new()),
        }
    }

    async fn describe_table(
        &self,
        database: Option<&str>,
        schema: Option<&str>,
        table: &str,
    ) -> Result<TableMetadata> {
        let db_name = self.resolve_database(database).to_owned();
        let client = self.client_for(Some(&db_name)).await?;
        let sc = schema.filter(|s| !s.is_empty()).unwrap_or("public");

        let pk_rows = client
            .query(
                "SELECT a.attname \
                 FROM pg_index i \
                 JOIN pg_class c ON c.oid = i.indrelid \
                 JOIN pg_namespace n ON n.oid = c.relnamespace \
                 JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey) \
                 WHERE n.nspname = $1 AND c.relname = $2 AND i.indisprimary",
                &[&sc, &table],
            )
            .await?;
        let pk_cols: std::collections::HashSet<String> =
            pk_rows.into_iter().map(|r| r.get::<_, String>(0)).collect();

        let col_rows = client
            .query(
                "SELECT a.attname, \
                        pg_catalog.format_type(a.atttypid, a.atttypmod), \
                        NOT a.attnotnull, \
                        pg_get_expr(d.adbin, d.adrelid), \
                        col_description(a.attrelid, a.attnum), \
                        a.attnum::int, \
                        a.attidentity::text, \
                        t.typname, \
                        tn.nspname, \
                        a.atttypmod, \
                        te.typname, \
                        ten.nspname, \
                        coll.collname, \
                        colln.nspname \
                 FROM pg_attribute a \
                 JOIN pg_class c ON c.oid = a.attrelid \
                 JOIN pg_namespace n ON n.oid = c.relnamespace \
                 JOIN pg_type t ON t.oid = a.atttypid \
                 JOIN pg_namespace tn ON tn.oid = t.typnamespace \
                 LEFT JOIN pg_type te ON te.oid = t.typelem \
                 LEFT JOIN pg_namespace ten ON ten.oid = te.typnamespace \
                 LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum \
                 LEFT JOIN pg_collation coll ON coll.oid = a.attcollation AND a.attcollation <> 0 \
                 LEFT JOIN pg_namespace colln ON colln.oid = coll.collnamespace \
                 WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped \
                 ORDER BY a.attnum",
                &[&sc, &table],
            )
            .await?;

        let columns: Vec<ColumnInfo> = col_rows
            .into_iter()
            .map(|r| {
                let name: String = r.get(0);
                let default_value: Option<String> = r.get(3);
                let identity: String = r.get(6);
                let auto_increment = identity == "a"
                    || identity == "d"
                    || default_value
                        .as_deref()
                        .map(|d| d.starts_with("nextval("))
                        .unwrap_or(false);
                let typname: String = r.get(7);
                let type_ns: String = r.get(8);
                let typmod: i32 = r.get(9);
                let formatted: String = r.get(1);
                let elem_name: Option<String> = r.get(10);
                let elem_ns: Option<String> = r.get(11);
                let elem = match (&elem_name, &elem_ns) {
                    (Some(n), Some(ns)) => Some((n.as_str(), ns.as_str())),
                    _ => None,
                };
                let (type_base, type_schema, type_length, type_scale) =
                    pg_structured_type(&typname, typmod, &type_ns, &formatted, elem);
                let identity_kind = match identity.as_str() {
                    "a" => Some("always".to_owned()),
                    "d" => Some("by default".to_owned()),
                    _ => None,
                };
                let data_type = navidog_db::join_type_text(
                    &type_base,
                    type_schema.as_deref(),
                    type_length,
                    type_scale,
                    None,
                );
                let col_collation_name: Option<String> = r.get(12);
                let col_collation_ns: Option<String> = r.get(13);
                let col_collation = format_pg_column_collation(
                    col_collation_ns.as_deref(),
                    col_collation_name.as_deref(),
                );
                ColumnInfo {
                    primary_key: pk_cols.contains(&name),
                    name,
                    data_type,
                    type_base,
                    type_schema,
                    type_length,
                    type_scale,
                    type_suffix: None,
                    identity_kind,
                    character_set: None,
                    collation: col_collation,
                    extra: if auto_increment {
                        Some("auto_increment".to_owned())
                    } else {
                        None
                    },
                    nullable: r.get(2),
                    auto_increment,
                    default_value,
                    comment: r.get(4),
                    ordinal: r.get::<_, i32>(5) as u32,
                }
            })
            .collect();

        let pk_name: Option<String> = client
            .query_opt(
                "SELECT con.conname \
                 FROM pg_constraint con \
                 JOIN pg_class c ON c.oid = con.conrelid \
                 JOIN pg_namespace n ON n.oid = c.relnamespace \
                 WHERE n.nspname = $1 AND c.relname = $2 AND con.contype = 'p'",
                &[&sc, &table],
            )
            .await?
            .map(|r| r.get(0));

        // Expression indexes are excluded: their key expressions cannot be
        // represented as plain column lists, and emitting a column-only
        // recreation would silently change the index definition.
        let idx_rows = client
            .query(
                "SELECT ic.relname, i.indisunique, i.indisprimary, am.amname, \
                        ARRAY(SELECT a.attname FROM unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) \
                              JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum \
                              ORDER BY k.ord), \
                        pg_get_expr(i.indpred, i.indrelid), \
                        con.conname, \
                        i.indnkeyatts \
                 FROM pg_index i \
                 JOIN pg_class tc ON tc.oid = i.indrelid \
                 JOIN pg_namespace tn ON tn.oid = tc.relnamespace \
                 JOIN pg_class ic ON ic.oid = i.indexrelid \
                 JOIN pg_am am ON am.oid = ic.relam \
                 LEFT JOIN pg_constraint con ON con.conindid = i.indexrelid AND con.contype IN ('u', 'p') \
                 WHERE tn.nspname = $1 AND tc.relname = $2 AND i.indexprs IS NULL \
                 ORDER BY ic.relname",
                &[&sc, &table],
            )
            .await?;

        let indexes = idx_rows
            .into_iter()
            .map(|r| {
                let all_columns: Vec<String> = r.get(4);
                // indkey lists key columns first, then INCLUDE columns.
                let nkey = (r.get::<_, i16>(7).max(0) as usize).min(all_columns.len());
                let (columns, include_columns) = all_columns.split_at(nkey);
                IndexInfo {
                    name: r.get(0),
                    unique: r.get(1),
                    primary: r.get(2),
                    method: Some(r.get(3)),
                    columns: columns.to_vec(),
                    predicate: r.get(5),
                    constraint_name: r.get(6),
                    include_columns: include_columns.to_vec(),
                }
            })
            .collect();

        // `confdelsetcols` exists only on PostgreSQL 15+; select a typed NULL
        // on older servers so describe_table keeps working there.
        let server_version_num: i32 = match client
            .query_opt("SELECT current_setting('server_version_num')::int", &[])
            .await
        {
            Ok(Some(row)) => row.get(0),
            _ => 160000,
        };
        let setcols_expr = if server_version_num >= 150000 {
            "con.confdelsetcols::text"
        } else {
            "NULL::text"
        };

        let fk_rows = client
            .query(
                &format!(
                "SELECT con.conname, \
                        rn.nspname, \
                        rc.relname, \
                        ARRAY(SELECT a.attname FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord) \
                              JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum \
                              ORDER BY k.ord), \
                        ARRAY(SELECT a.attname FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord) \
                              JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum \
                              ORDER BY k.ord), \
                        con.confupdtype::text, \
                        con.confdeltype::text, \
                        {setcols_expr} \
                 FROM pg_constraint con \
                 JOIN pg_class tc ON tc.oid = con.conrelid \
                 JOIN pg_namespace tn ON tn.oid = tc.relnamespace \
                 JOIN pg_class rc ON rc.oid = con.confrelid \
                 JOIN pg_namespace rn ON rn.oid = rc.relnamespace \
                 WHERE tn.nspname = $1 AND tc.relname = $2 AND con.contype = 'f' \
                 ORDER BY con.conname",
                setcols_expr = setcols_expr
                ),
                &[&sc, &table],
            )
            .await?;

        let attnum_names: std::collections::HashMap<u32, String> = columns
            .iter()
            .map(|c| (c.ordinal, c.name.clone()))
            .collect();
        let foreign_keys = fk_rows
            .into_iter()
            .map(|r| {
                // int2vector text is brace-wrapped, e.g. "{3,4}".
                let set_cols: Vec<String> = r
                    .get::<_, Option<String>>(7)
                    .unwrap_or_default()
                    .trim_matches(|c| c == '{' || c == '}')
                    .split(',')
                    .filter_map(|tok| tok.trim().parse::<u32>().ok())
                    .filter_map(|attnum| attnum_names.get(&attnum).cloned())
                    .collect();
                ForeignKeyInfo {
                    name: r.get(0),
                    ref_schema: Some(r.get(1)),
                    ref_table: r.get(2),
                    columns: r.get(3),
                    ref_columns: r.get(4),
                    on_update: pg_fk_action(&r.get::<_, String>(5), &[]),
                    on_delete: pg_fk_action(&r.get::<_, String>(6), &set_cols),
                }
            })
            .collect();

        let chk_rows = client
            .query(
                "SELECT con.conname, pg_get_constraintdef(con.oid) \
                 FROM pg_constraint con \
                 JOIN pg_class tc ON tc.oid = con.conrelid \
                 JOIN pg_namespace tn ON tn.oid = tc.relnamespace \
                 WHERE tn.nspname = $1 AND tc.relname = $2 AND con.contype = 'c' \
                 ORDER BY con.conname",
                &[&sc, &table],
            )
            .await?;
        let checks = chk_rows
            .into_iter()
            .map(|r| CheckConstraintInfo {
                name: r.get(0),
                expression: r.get(1),
            })
            .collect();

        let trig_rows = client
            .query(
                "SELECT tgname, pg_get_triggerdef(t.oid) \
                 FROM pg_trigger t \
                 JOIN pg_class c ON c.oid = t.tgrelid \
                 JOIN pg_namespace n ON n.oid = c.relnamespace \
                 WHERE n.nspname = $1 AND c.relname = $2 AND NOT t.tgisinternal \
                 ORDER BY tgname",
                &[&sc, &table],
            )
            .await?;
        let triggers = trig_rows
            .into_iter()
            .map(|r| navidog_db::TriggerInfo {
                name: r.get(0),
                timing: String::new(),
                event: String::new(),
                body: r.get(1),
                created: None,
            })
            .collect();

        let (comment, owner): (Option<String>, Option<String>) = client
            .query_opt(
                "SELECT obj_description(c.oid, 'pg_class'), pg_get_userbyid(c.relowner) \
                 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
                 WHERE n.nspname = $1 AND c.relname = $2",
                &[&sc, &table],
            )
            .await?
            .map(|r| (r.get(0), r.get(1)))
            .unwrap_or((None, None));

        Ok(TableMetadata {
            dialect: Dialect::Postgres,
            database: Some(db_name),
            schema: Some(sc.to_owned()),
            name: table.to_owned(),
            engine: Some("PostgreSQL".to_owned()),
            charset: Some("UTF8".to_owned()),
            collation: None,
            comment,
            owner,
            primary_key_name: pk_name,
            columns,
            indexes,
            foreign_keys,
            checks,
            triggers,
        })
    }

    async fn object_ddl(
        &self,
        database: Option<&str>,
        schema: Option<&str>,
        kind: ObjectKind,
        name: &str,
    ) -> Result<String> {
        let client = self.client_for(database).await?;
        let sc = schema.filter(|s| !s.is_empty()).unwrap_or("public");
        match kind {
            ObjectKind::View => {
                let row = client
                    .query_opt(
                        "SELECT pg_get_viewdef(c.oid, true) \
                         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
                         WHERE n.nspname = $1 AND c.relname = $2",
                        &[&sc, &name],
                    )
                    .await?;
                Ok(row
                    .map(|r| {
                        format!(
                            "CREATE OR REPLACE VIEW {} AS\n{};",
                            quote_table(Dialect::Postgres, Some(sc), name),
                            r.get::<_, String>(0)
                        )
                    })
                    .unwrap_or_default())
            }
            ObjectKind::Function | ObjectKind::Procedure => {
                let row = client
                    .query_opt(
                        "SELECT pg_get_functiondef(p.oid) \
                         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace \
                         WHERE n.nspname = $1 AND p.proname = $2 LIMIT 1",
                        &[&sc, &name],
                    )
                    .await?;
                Ok(row.map(|r| r.get(0)).unwrap_or_default())
            }
            ObjectKind::Table => {
                // Reuse the shared DDL generator so object DDL and the table
                // designer preview never drift apart (FKs, named constraints,
                // owner, comments included).
                let meta = self.describe_table(database, Some(sc), name).await?;
                let draft = navidog_schema::TableDraft::from_metadata(&meta);
                Ok(navidog_schema::build_create_table_sql(&draft)?.join("\n\n"))
            }
            ObjectKind::Trigger => {
                let row = client
                    .query_opt(
                        "SELECT pg_get_triggerdef(t.oid) \
                         FROM pg_trigger t \
                         JOIN pg_class c ON c.oid = t.tgrelid \
                         JOIN pg_namespace n ON n.oid = c.relnamespace \
                         WHERE n.nspname = $1 AND t.tgname = $2 LIMIT 1",
                        &[&sc, &name],
                    )
                    .await?;
                Ok(row.map(|r| r.get(0)).unwrap_or_default())
            }
            ObjectKind::Event => Ok(String::new()),
        }
    }

    async fn read_page(&self, req: &TableReadRequest) -> Result<PageResult> {
        self.read_page_with_meta(req, None).await
    }

    async fn read_page_with_meta(
        &self,
        req: &TableReadRequest,
        cached_meta: Option<&TableMetadata>,
    ) -> Result<PageResult> {
        let start = Instant::now();
        let db = req.database.as_deref();
        let client = self.client_for(db).await?;
        let sc = req
            .schema
            .as_deref()
            .filter(|s| !s.is_empty())
            .unwrap_or("public");
        let owned_meta;
        let meta = match cached_meta {
            Some(m) => Some(m),
            None => {
                owned_meta = self.describe_table(db, Some(sc), &req.table).await.ok();
                owned_meta.as_ref()
            }
        };
        let fk_cols: std::collections::HashSet<String> = meta
            .as_ref()
            .map(|m| {
                m.foreign_keys
                    .iter()
                    .flat_map(|fk| fk.columns.iter().cloned())
                    .collect()
            })
            .unwrap_or_default();

        let target = quote_table(Dialect::Postgres, Some(sc), &req.table);
        let where_sql = build_where_clause(
            Dialect::Postgres,
            req.raw_where.as_deref(),
            &req.filters,
            req.filter_combinator,
        );
        let order_sql = build_order_by(Dialect::Postgres, &req.sorts);
        let page_size = req.page_size.clamp(1, 50_000);
        let offset = req.page.saturating_mul(page_size);

        let mut select_sql = format!("SELECT * FROM {target}");
        let mut count_sql = format!("SELECT COUNT(*) FROM {target}");
        if let Some(w) = &where_sql {
            select_sql.push_str(&format!(" WHERE {w}"));
            count_sql.push_str(&format!(" WHERE {w}"));
        }
        if let Some(o) = &order_sql {
            select_sql.push_str(&format!(" ORDER BY {o}"));
        }
        select_sql.push_str(&format!(" LIMIT {page_size} OFFSET {offset}"));

        let total_rows = client
            .query_one(&count_sql, &[])
            .await
            .ok()
            .map(|r| r.get::<_, i64>(0).max(0) as u64);

        let msgs = client.simple_query(&select_sql).await?;
        let mut columns: Vec<ResultColumn> = Vec::new();
        let mut rows: Vec<Vec<CellValue>> = Vec::new();

        for msg in msgs {
            match msg {
                SimpleQueryMessage::RowDescription(desc) => {
                    columns = desc
                        .iter()
                        .map(|c| {
                            let name = c.name().to_owned();
                            let col_meta = meta
                                .as_ref()
                                .and_then(|m| m.columns.iter().find(|mc| mc.name == name));
                            ResultColumn {
                                primary_key: col_meta.map(|m| m.primary_key).unwrap_or(false),
                                foreign_key: fk_cols.contains(&name),
                                nullable: col_meta.map(|m| m.nullable).unwrap_or(true),
                                data_type: col_meta
                                    .map(|m| m.data_type.clone())
                                    .unwrap_or_default(),
                                comment: col_meta.and_then(|m| m.comment.clone()),
                                name,
                            }
                        })
                        .collect();
                }
                SimpleQueryMessage::Row(r) => {
                    let row_cells = (0..r.len())
                        .map(|i| {
                            pg_simple_cell(r.get(i), columns.get(i).map(|c| c.data_type.as_str()))
                        })
                        .collect();
                    rows.push(row_cells);
                }
                _ => {}
            }
        }

        if columns.is_empty()
            && let Some(m) = &meta
        {
            columns = m
                .columns
                .iter()
                .map(|c| ResultColumn {
                    name: c.name.clone(),
                    data_type: c.data_type.clone(),
                    primary_key: c.primary_key,
                    foreign_key: fk_cols.contains(&c.name),
                    nullable: c.nullable,
                    comment: c.comment.clone(),
                })
                .collect();
        }

        Ok(PageResult {
            columns,
            rows,
            total_rows,
            elapsed_ms: start.elapsed().as_millis() as u64,
            executed_sql: select_sql,
        })
    }

    async fn apply_changes(
        &self,
        database: Option<&str>,
        schema: Option<&str>,
        table: &str,
        changes: &[RowChange],
    ) -> Result<Vec<String>> {
        let client = self.client_for(database).await?;
        let sc = schema.filter(|s| !s.is_empty()).unwrap_or("public");
        let stmts = build_row_change_sql(Dialect::Postgres, Some(sc), table, changes)?;
        client.batch_execute("BEGIN;").await?;
        for sql in &stmts {
            if let Err(err) = client.batch_execute(sql).await {
                let _ = client.batch_execute("ROLLBACK;").await;
                return Err(err).with_context(|| format!("failed executing: {sql}"));
            }
        }
        client.batch_execute("COMMIT;").await?;
        Ok(stmts)
    }

    async fn execute_sql(&self, database: Option<&str>, sql: &str) -> Result<QueryExecution> {
        let total_start = Instant::now();
        let db_name = self.resolve_database(database).to_owned();
        let client_start = Instant::now();
        let client = self.client_for(Some(&db_name)).await?;
        let client_acquire_ms = client_start.elapsed().as_millis() as u64;
        *self.last_database.lock().await = db_name.clone();

        let statements = split_pg_statements(sql);

        // A generated BEGIN...COMMIT script must never end a transaction the
        // script itself did not claim (PostgreSQL treats nested BEGIN as a
        // warning, so the trailing COMMIT would commit the user's work).
        // Reject before executing anything when a BEGIN in this script would
        // not claim the already-active transaction.
        {
            let already_active = self
                .active_tx_dbs
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .contains(&db_name);
            if already_active {
                let mut active = true;
                for stmt_sql in &statements {
                    match classify_pg_tx_stmt(stmt_sql) {
                        PgTxAction::Begin => {
                            if active {
                                bail!(
                                    "Refusing to run a nested transaction script while a transaction is already active on this connection; commit or roll back first."
                                );
                            }
                            active = true;
                        }
                        PgTxAction::End => active = false,
                        PgTxAction::None => {}
                    }
                }
            }
        }

        let mut results = Vec::new();
        // True when this script claimed a transaction via BEGIN and has not
        // ended it yet; a later failure must roll back instead of leaving
        // the pooled client inside an aborted transaction.
        let mut began_here = false;

        for stmt_sql in statements {
            let start = Instant::now();
            let tx_action = classify_pg_tx_stmt(&stmt_sql);
            let _tx_guard = if tx_action != PgTxAction::None {
                Some(self.tx_gate.lock().await)
            } else {
                None
            };
            let mut claimed_tx = false;
            if tx_action == PgTxAction::Begin {
                claimed_tx = self
                    .active_tx_dbs
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .insert(db_name.clone());
            }
            // Prepare only to enrich column type metadata when PostgreSQL supports it;
            // skip the round-trip for utility/DDL/tx statements that cannot be prepared or return no rows.
            let prepare_start = Instant::now();
            let prepared_types: Option<Vec<String>> = if should_prepare_pg_statement(&stmt_sql) {
                client
                    .prepare(&stmt_sql)
                    .await
                    .ok()
                    .filter(|s| !s.columns().is_empty())
                    .map(|s| {
                        s.columns()
                            .iter()
                            .map(|c| pg_type_display_name(c.type_()))
                            .collect()
                    })
            } else {
                None
            };
            let prepare_ms = prepare_start.elapsed().as_millis() as u64;

            if claimed_tx {
                began_here = true;
            }
            let query_start = Instant::now();
            let msgs = match client.simple_query(&stmt_sql).await {
                Ok(msgs) => msgs,
                Err(err) => {
                    if began_here {
                        let _ = client.simple_query("ROLLBACK").await;
                        self.active_tx_dbs
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .remove(&db_name);
                    }
                    return Err(err.into());
                }
            };
            let query_ms = query_start.elapsed().as_millis() as u64;
            tracing::debug!(
                database = %db_name,
                client_acquire_ms,
                prepare_ms,
                query_ms,
                messages = msgs.len(),
                "postgres statement executed"
            );
            if tx_action == PgTxAction::End {
                began_here = false;
                self.active_tx_dbs
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .remove(&db_name);
            }
            drop(_tx_guard);
            let mut cur_cols: Vec<ResultColumn> = Vec::new();
            let mut cur_rows: Vec<Vec<CellValue>> = Vec::new();
            let mut produced_any = false;

            for msg in msgs {
                match msg {
                    SimpleQueryMessage::RowDescription(desc) => {
                        cur_cols = desc
                            .iter()
                            .enumerate()
                            .map(|(idx, c)| ResultColumn {
                                name: c.name().to_owned(),
                                data_type: prepared_types
                                    .as_ref()
                                    .and_then(|tys| tys.get(idx))
                                    .cloned()
                                    .unwrap_or_default(),
                                primary_key: false,
                                foreign_key: false,
                                nullable: true,
                                comment: None,
                            })
                            .collect();
                        cur_rows.clear();
                    }
                    SimpleQueryMessage::Row(r) => {
                        let cells = (0..r.len())
                            .map(|i| {
                                pg_simple_cell(
                                    r.get(i),
                                    cur_cols.get(i).map(|c| c.data_type.as_str()),
                                )
                            })
                            .collect();
                        cur_rows.push(cells);
                    }
                    SimpleQueryMessage::CommandComplete(affected) => {
                        produced_any = true;
                        let elapsed_ms = start.elapsed().as_millis() as u64;
                        if !cur_cols.is_empty() {
                            let count = cur_rows.len() as u64;
                            results.push(QueryResultSet {
                                statement: stmt_sql.clone(),
                                columns: std::mem::take(&mut cur_cols),
                                rows: std::mem::take(&mut cur_rows),
                                affected_rows: count,
                                elapsed_ms,
                                message: format!("{count} row(s) returned"),
                                editable_table: None,
                                editable_schema: None,
                            });
                        } else {
                            results.push(QueryResultSet {
                                statement: stmt_sql.clone(),
                                columns: Vec::new(),
                                rows: Vec::new(),
                                affected_rows: affected,
                                elapsed_ms,
                                message: if affected > 0 {
                                    format!("{affected} row(s) affected")
                                } else {
                                    "Command completed".to_owned()
                                },
                                editable_table: None,
                                editable_schema: None,
                            });
                        }
                    }
                    _ => {}
                }
            }

            if !produced_any {
                results.push(QueryResultSet {
                    statement: stmt_sql,
                    columns: cur_cols,
                    rows: cur_rows,
                    affected_rows: 0,
                    elapsed_ms: start.elapsed().as_millis() as u64,
                    message: "Command completed".to_owned(),
                    editable_table: None,
                    editable_schema: None,
                });
            }
        }

        Ok(QueryExecution {
            results,
            total_elapsed_ms: total_start.elapsed().as_millis() as u64,
        })
    }

    async fn explain_sql(&self, database: Option<&str>, sql: &str) -> Result<QueryResultSet> {
        let explain = format!(
            "EXPLAIN (ANALYZE false, FORMAT TEXT) {}",
            sql.trim().trim_end_matches(';')
        );
        let exec = self.execute_sql(database, &explain).await?;
        exec.results
            .into_iter()
            .next()
            .ok_or_else(|| anyhow!("EXPLAIN produced no output"))
    }

    async fn begin_tx(&self) -> Result<()> {
        let _tx_guard = self.tx_gate.lock().await;
        let db = self.last_database.lock().await.clone();
        // Protect the transaction database before connecting or issuing BEGIN so no concurrent
        // pool insertion can evict this client during transaction startup.
        let inserted = self
            .active_tx_dbs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(db.clone());
        let res: Result<()> = async {
            let client = self.client_for(Some(&db)).await?;
            client.batch_execute("BEGIN;").await?;
            Ok(())
        }
        .await;
        if res.is_err() && inserted {
            self.active_tx_dbs
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&db);
        }
        res
    }

    async fn commit_tx(&self) -> Result<()> {
        let _tx_guard = self.tx_gate.lock().await;
        let db = self.resolve_tx_target_db().await;
        let client = self.client_for(Some(&db)).await?;
        client.batch_execute("COMMIT;").await?;
        self.active_tx_dbs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&db);
        Ok(())
    }

    async fn rollback_tx(&self) -> Result<()> {
        let _tx_guard = self.tx_gate.lock().await;
        let db = self.resolve_tx_target_db().await;
        let client = self.client_for(Some(&db)).await?;
        let res = client.batch_execute("ROLLBACK;").await;
        self.active_tx_dbs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&db);
        res?;
        Ok(())
    }

    async fn in_transaction(&self, database: Option<&str>) -> bool {
        let db = self.resolve_database(database);
        self.active_tx_dbs
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .contains(db)
    }

    async fn maintain_table(
        &self,
        database: Option<&str>,
        schema: Option<&str>,
        table: &str,
        action: MaintenanceAction,
    ) -> Result<MaintenanceOutput> {
        let client = self.client_for(database).await?;
        let sc = schema.filter(|s| !s.is_empty()).unwrap_or("public");
        let target = quote_table(Dialect::Postgres, Some(sc), table);
        let sql = match action {
            MaintenanceAction::Analyze => format!("ANALYZE {target};"),
            MaintenanceAction::Vacuum | MaintenanceAction::Optimize => {
                format!("VACUUM (ANALYZE) {target};")
            }
            MaintenanceAction::Reindex => format!("REINDEX TABLE {target};"),
            MaintenanceAction::Check
            | MaintenanceAction::Repair
            | MaintenanceAction::IntegrityCheck => {
                bail!("{action:?} is not supported directly by PostgreSQL")
            }
        };
        let start = Instant::now();
        client.batch_execute(&sql).await?;
        Ok(MaintenanceOutput {
            action,
            sql,
            succeeded: true,
            lines: vec!["OK".to_owned()],
            elapsed_ms: start.elapsed().as_millis() as u64,
        })
    }

    async fn create_database(
        &self,
        name: &str,
        charset: Option<&str>,
        collation: Option<&str>,
    ) -> Result<()> {
        let client = self.client_for(None).await?;
        let mut sql = format!("CREATE DATABASE {}", quote_ident(Dialect::Postgres, name));
        if let Some(enc) = charset.filter(|s| !s.is_empty()) {
            sql.push_str(&format!(" ENCODING '{enc}'"));
        }
        if let Some(col) = collation.filter(|s| !s.is_empty()) {
            sql.push_str(&format!(" LC_COLLATE '{col}'"));
        }
        client.batch_execute(&sql).await?;
        Ok(())
    }

    async fn create_schema(
        &self,
        database: Option<&str>,
        name: &str,
        owner: Option<&str>,
    ) -> Result<()> {
        let client = self.client_for(database).await?;
        let mut sql = format!("CREATE SCHEMA {}", quote_ident(Dialect::Postgres, name));
        if let Some(o) = owner.filter(|s| !s.is_empty()) {
            sql.push_str(&format!(
                " AUTHORIZATION {}",
                quote_ident(Dialect::Postgres, o)
            ));
        }
        client.batch_execute(&sql).await?;
        Ok(())
    }

    async fn drop_object(
        &self,
        database: Option<&str>,
        schema: Option<&str>,
        kind: ObjectKind,
        name: &str,
    ) -> Result<()> {
        let client = self.client_for(database).await?;
        let sc = schema.filter(|s| !s.is_empty()).unwrap_or("public");
        let target = quote_table(Dialect::Postgres, Some(sc), name);
        let kw = match kind {
            ObjectKind::Table => "TABLE",
            ObjectKind::View => "VIEW",
            ObjectKind::Function => "FUNCTION",
            ObjectKind::Procedure => "PROCEDURE",
            _ => bail!("unsupported PostgreSQL drop object kind {kind:?}"),
        };
        client
            .batch_execute(&format!("DROP {kw} IF EXISTS {target};"))
            .await?;
        Ok(())
    }

    async fn rename_object(
        &self,
        database: Option<&str>,
        schema: Option<&str>,
        kind: ObjectKind,
        old_name: &str,
        new_name: &str,
    ) -> Result<()> {
        let client = self.client_for(database).await?;
        let sc = schema.filter(|s| !s.is_empty()).unwrap_or("public");
        let src = quote_table(Dialect::Postgres, Some(sc), old_name);
        let dst = quote_ident(Dialect::Postgres, new_name);
        let kw = match kind {
            ObjectKind::Table => "TABLE",
            ObjectKind::View => "VIEW",
            _ => bail!("PostgreSQL direct rename only supported for tables and views"),
        };
        client
            .batch_execute(&format!("ALTER {kw} {src} RENAME TO {dst};"))
            .await?;
        Ok(())
    }

    async fn duplicate_table(
        &self,
        database: Option<&str>,
        schema: Option<&str>,
        source: &str,
        target: &str,
        with_data: bool,
    ) -> Result<()> {
        let client = self.client_for(database).await?;
        let sc = schema.filter(|s| !s.is_empty()).unwrap_or("public");
        let src = quote_table(Dialect::Postgres, Some(sc), source);
        let dst = quote_table(Dialect::Postgres, Some(sc), target);
        client
            .batch_execute(&format!("CREATE TABLE {dst} (LIKE {src} INCLUDING ALL);"))
            .await?;
        if with_data {
            client
                .batch_execute(&format!("INSERT INTO {dst} SELECT * FROM {src};"))
                .await?;
        }
        Ok(())
    }

    async fn truncate_table(
        &self,
        database: Option<&str>,
        schema: Option<&str>,
        table: &str,
    ) -> Result<()> {
        let client = self.client_for(database).await?;
        let sc = schema.filter(|s| !s.is_empty()).unwrap_or("public");
        let target = quote_table(Dialect::Postgres, Some(sc), table);
        client
            .batch_execute(&format!("TRUNCATE TABLE {target};"))
            .await?;
        Ok(())
    }

    async fn empty_table(
        &self,
        database: Option<&str>,
        schema: Option<&str>,
        table: &str,
    ) -> Result<()> {
        let client = self.client_for(database).await?;
        let sc = schema.filter(|s| !s.is_empty()).unwrap_or("public");
        let target = quote_table(Dialect::Postgres, Some(sc), table);
        client
            .batch_execute(&format!("DELETE FROM {target};"))
            .await?;
        Ok(())
    }
}
