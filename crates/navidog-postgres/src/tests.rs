use crate::helpers::*;
use crate::*;
use navidog_core::{ConnectionConfig, Dialect};
use navidog_db::{
    CellValue, ConnectSecrets, Driver, MaintenanceAction, ObjectKind, TableReadRequest,
};

#[test]
fn splits_pg_script_with_dollar_quoted_functions() {
    let sql = r#"
        CREATE FUNCTION f() RETURNS int AS $$
        BEGIN
            RETURN 1;
        END;
        $$ LANGUAGE plpgsql;
        SELECT f();
    "#;
    let stmts = split_pg_statements(sql);
    assert_eq!(stmts.len(), 2);
    assert!(stmts[0].contains("RETURN 1;"));
    assert_eq!(stmts[1], "SELECT f()");
}

#[test]
fn structured_types_use_pg_dump_short_names() {
    // addresses.address_id bigint -> int8; recipient varchar(120) typmod packs +4.
    assert_eq!(
        pg_structured_type("int8", -1, "pg_catalog", "bigint", None),
        ("int8".into(), None, None, None)
    );
    assert_eq!(
        pg_structured_type("varchar", 124, "pg_catalog", "character varying(120)", None),
        ("varchar".into(), None, Some(120), None)
    );
    assert_eq!(
        pg_structured_type("bpchar", 6, "pg_catalog", "character(2)", None),
        ("char".into(), None, Some(2), None)
    );
    // Unbounded bpchar has typmod -1 and must not become char(1).
    assert_eq!(
        pg_structured_type("bpchar", -1, "pg_catalog", "character", None),
        ("bpchar".into(), None, None, None)
    );
    // Internal single-byte "char" type stays quoted, distinct from SQL char.
    assert_eq!(
        pg_structured_type("char", -1, "pg_catalog", "\"char\"", None),
        ("\"char\"".into(), None, None, None)
    );
    // timestamptz default precision -1 spells out as (6), pg_dump-style.
    assert_eq!(
        pg_structured_type(
            "timestamptz",
            -1,
            "pg_catalog",
            "timestamp with time zone",
            None
        ),
        ("timestamptz".into(), None, Some(6), None)
    );
    assert_eq!(
        pg_structured_type(
            "numeric",
            (10 << 16) | 2 + 4,
            "pg_catalog",
            "numeric(10,2)",
            None
        ),
        ("numeric".into(), None, Some(10), Some(2))
    );
    // Negative scale is sign-extended 11-bit: numeric(10,-2).
    assert_eq!(
        pg_structured_type(
            "numeric",
            (10 << 16) | 0x7fe + 4,
            "pg_catalog",
            "numeric(10,-2)",
            None
        ),
        ("numeric".into(), None, Some(10), Some(-2))
    );
    // User-defined enum keeps its schema, even when named like a built-in.
    assert_eq!(
        pg_structured_type("address_kind", -1, "public", "public.address_kind", None),
        ("address_kind".into(), Some("public".into()), None, None)
    );
    assert_eq!(
        pg_structured_type("text", -1, "public", "public.text", None),
        ("text".into(), Some("public".into()), None, None)
    );
    // Interval qualifiers/precision survive via the server spelling.
    assert_eq!(
        pg_structured_type(
            "interval",
            470286338,
            "pg_catalog",
            "interval day to second(2)",
            None
        ),
        ("interval day to second(2)".into(), None, None, None)
    );
    // Arrays of user types are schema-qualified regardless of search_path.
    assert_eq!(
        pg_structured_type(
            "_address_kind",
            -1,
            "public",
            "address_kind[]",
            Some(("address_kind", "public"))
        ),
        ("\"public\".\"address_kind\"[]".into(), None, None, None)
    );
    assert_eq!(
        pg_structured_type(
            "_int8",
            -1,
            "pg_catalog",
            "bigint[]",
            Some(("int8", "pg_catalog"))
        ),
        ("bigint[]".into(), None, None, None)
    );
    assert_eq!(pg_fk_action("c", &[]), Some("CASCADE".into()));
    assert_eq!(pg_fk_action("a", &[]), Some("NO ACTION".into()));
    assert_eq!(pg_fk_action("x", &[]), None);
    assert_eq!(
        pg_fk_action("n", &["author_id".into()]),
        Some("SET NULL (author_id)".into())
    );
    assert_eq!(
        pg_fk_action("n", &["Author ID".into()]),
        Some("SET NULL (\"Author ID\")".into())
    );
    // User-defined type named like a built-in keeps its schema.
    assert_eq!(
        pg_structured_type("interval", -1, "public", "public.interval", None),
        ("interval".into(), Some("public".into()), None, None)
    );
    // Typmod decoding is for system types only: no precision on user types.
    assert_eq!(
        pg_structured_type("timestamp", -1, "public", "public.timestamp", None),
        ("timestamp".into(), Some("public".into()), None, None)
    );
}

#[test]
fn decodes_pg_simple_query_types_without_losing_values() {
    assert_eq!(
        pg_simple_cell(
            Some("2026-01-15 08:30:00+00"),
            Some("timestamp with time zone")
        ),
        CellValue::Text("2026-01-15 08:30:00+00".to_owned())
    );
    assert_eq!(
        pg_simple_cell(Some("12345.67"), Some("numeric(10,2)")),
        CellValue::Text("12345.67".to_owned())
    );
    assert_eq!(
        pg_simple_cell(Some("t"), Some("boolean")),
        CellValue::Bool(true)
    );
    assert_eq!(
        pg_simple_cell(Some("42"), Some("bigint")),
        CellValue::Int(42)
    );
    assert_eq!(
        pg_simple_cell(Some(r#"{"a":1}"#), Some("jsonb")),
        CellValue::Json(r#"{"a":1}"#.to_owned())
    );
    assert_eq!(
        pg_simple_cell(Some("\\xdeadbeef"), Some("bytea")),
        CellValue::Bytes(vec![0xde, 0xad, 0xbe, 0xef])
    );
    assert_eq!(pg_simple_cell(None, Some("timestamptz")), CellValue::Null);
}

#[tokio::test]
#[ignore = "requires Docker PostgreSQL instance from docker-compose.yml on localhost:15432"]
async fn live_postgres_integration() {
    let mut cfg = ConnectionConfig::new("Docker PG", Dialect::Postgres);
    cfg.host = "127.0.0.1".into();
    cfg.port = 15432;
    cfg.username = "navidog".into();
    cfg.database = Some("navidog_test".into());
    let session = PostgresDriver
        .connect(
            &cfg,
            &ConnectSecrets {
                db_password: Some("navidog_password".into()),
                ssh_secret: None,
            },
        )
        .await
        .unwrap();
    assert!(session.ping().await.is_ok());
    let schemas = session.list_schemas(Some("navidog_test")).await.unwrap();
    assert!(schemas.iter().any(|s| s.name == "public"));

    // Verify database isolation and rich PostgreSQL type decoding via simple_query.
    session
        .execute_sql(
            Some("navidog_test"),
            "DROP TABLE IF EXISTS public.navidog_it; \
             CREATE TABLE public.navidog_it (\
               id SERIAL PRIMARY KEY, \
               name TEXT NOT NULL, \
               amount NUMERIC(10,2) NOT NULL, \
               created_at TIMESTAMPTZ NOT NULL DEFAULT '2026-01-15 08:30:00+00', \
               ref_id UUID NOT NULL DEFAULT 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11', \
               client_ip INET NOT NULL DEFAULT '192.168.1.10', \
               dob DATE NOT NULL DEFAULT '2000-05-01', \
               span INTERVAL NOT NULL DEFAULT '2 days 03:00:00', \
               tags TEXT[] NOT NULL DEFAULT ARRAY['vip','beta'], \
               meta JSONB NOT NULL DEFAULT '{\"k\":1}'::jsonb, \
               raw BYTEA NOT NULL DEFAULT '\\xdeadbeef'::bytea\
             ); \
             INSERT INTO public.navidog_it (name, amount) VALUES ('alpha', 19.95), ('beta', 0.50);",
        )
        .await
        .unwrap();

    let pg_tables = session
        .list_objects(Some("postgres"), Some("public"), ObjectKind::Table)
        .await
        .unwrap();
    assert!(
        !pg_tables.iter().any(|t| t.name == "navidog_it"),
        "postgres database must not show tables from navidog_test"
    );

    let meta = session
        .describe_table(Some("navidog_test"), Some("public"), "navidog_it")
        .await
        .unwrap();
    assert_eq!(meta.columns.len(), 11);
    assert_eq!(meta.database.as_deref(), Some("navidog_test"));

    let page = session
        .read_page(&TableReadRequest {
            database: Some("navidog_test".into()),
            schema: Some("public".into()),
            table: "navidog_it".into(),
            page: 0,
            page_size: 10,
            raw_where: None,
            filters: vec![],
            filter_combinator: navidog_db::FilterCombinator::And,
            sorts: vec![],
        })
        .await
        .unwrap();
    assert_eq!(page.rows.len(), 2);
    assert_eq!(page.rows[0][2], CellValue::Text("19.95".into()));
    assert!(matches!(&page.rows[0][3], CellValue::Text(ts) if ts.contains("2026-01-15")));
    assert_eq!(
        page.rows[0][4],
        CellValue::Text("a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11".into())
    );
    assert_eq!(page.rows[0][5], CellValue::Text("192.168.1.10".into()));
    assert_eq!(page.rows[0][6], CellValue::Text("2000-05-01".into()));
    assert!(matches!(&page.rows[0][7], CellValue::Text(s) if s.contains("2 days")));
    assert_eq!(page.rows[0][8], CellValue::Text("{vip,beta}".into()));
    assert_eq!(page.rows[0][9], CellValue::Json("{\"k\": 1}".into()));
    assert_eq!(
        page.rows[0][10],
        CellValue::Bytes(vec![0xde, 0xad, 0xbe, 0xef])
    );

    let maint = session
        .maintain_table(
            Some("navidog_test"),
            Some("public"),
            "navidog_it",
            MaintenanceAction::Analyze,
        )
        .await
        .unwrap();
    assert!(maint.succeeded);
    session
        .drop_object(
            Some("navidog_test"),
            Some("public"),
            ObjectKind::Table,
            "navidog_it",
        )
        .await
        .unwrap();
}

#[tokio::test]
#[ignore = "requires Docker PostgreSQL instance from docker-compose.yml on localhost:15432"]
async fn live_pg_dump_style_ddl_for_addresses_shape() {
    let mut cfg = ConnectionConfig::new("Docker PG", Dialect::Postgres);
    cfg.host = "127.0.0.1".into();
    cfg.port = 15432;
    cfg.username = "navidog".into();
    cfg.database = Some("navidog_test".into());
    let session = PostgresDriver
        .connect(
            &cfg,
            &ConnectSecrets {
                db_password: Some("navidog_password".into()),
                ssh_secret: None,
            },
        )
        .await
        .unwrap();

    session
        .execute_sql(
            Some("navidog_test"),
            "DROP TABLE IF EXISTS public.navidog_addr_it; \
             DROP TABLE IF EXISTS public.navidog_fops_it; \
             DROP TABLE IF EXISTS public.navidog_parents_it; \
             DROP TABLE IF EXISTS public.navidog_users_it; \
             DROP TYPE IF EXISTS public.navidog_addr_kind_it; \
             CREATE TYPE public.navidog_addr_kind_it AS ENUM ('shipping', 'billing'); \
             CREATE TABLE public.navidog_users_it (user_id bigint PRIMARY KEY); \
             CREATE TABLE public.navidog_addr_it (\
               address_id bigint GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY, \
               user_id bigint NOT NULL REFERENCES public.navidog_users_it(user_id) ON DELETE CASCADE, \
               address_type public.navidog_addr_kind_it NOT NULL DEFAULT 'shipping', \
               recipient varchar(120) NOT NULL, \
               city varchar(100), \
               country_code char(2) NOT NULL, \
               latitude float8, \
               is_default bool NOT NULL DEFAULT false, \
               created_at timestamptz NOT NULL DEFAULT now()\
             ); \
             CREATE TABLE public.navidog_parents_it (tenant_id bigint NOT NULL, author_id bigint NOT NULL, PRIMARY KEY (tenant_id, author_id)); \
             CREATE TABLE public.navidog_fops_it (\
               id bigint PRIMARY KEY, tenant_id bigint NOT NULL, author_id bigint, \
               FOREIGN KEY (tenant_id, author_id) REFERENCES public.navidog_parents_it(tenant_id, author_id) ON DELETE SET NULL (author_id)\
             ); \
             COMMENT ON COLUMN public.navidog_addr_it.country_code IS 'ISO 3166-1 alpha-2 country code.'; \
             CREATE UNIQUE INDEX navidog_addr_uq ON public.navidog_addr_it(recipient) INCLUDE (city);",
        )
        .await
        .unwrap();

    let meta = session
        .describe_table(Some("navidog_test"), Some("public"), "navidog_addr_it")
        .await
        .unwrap();
    let by_name = |n: &str| meta.columns.iter().find(|c| c.name == n).unwrap();
    assert_eq!(by_name("address_id").type_base, "int8");
    assert_eq!(
        by_name("address_id").identity_kind.as_deref(),
        Some("by default")
    );
    assert_eq!(
        (
            by_name("recipient").type_base.as_str(),
            by_name("recipient").type_length
        ),
        ("varchar", Some(120))
    );
    assert_eq!(
        (
            by_name("country_code").type_base.as_str(),
            by_name("country_code").type_length
        ),
        ("char", Some(2))
    );
    assert_eq!(by_name("latitude").type_base, "float8");
    assert_eq!(by_name("is_default").type_base, "bool");
    assert_eq!(
        (
            by_name("created_at").type_base.as_str(),
            by_name("created_at").type_length
        ),
        ("timestamptz", Some(6))
    );
    let kind = by_name("address_type");
    assert_eq!(kind.type_base, "navidog_addr_kind_it");
    assert_eq!(kind.type_schema.as_deref(), Some("public"));
    assert_eq!(
        meta.primary_key_name.as_deref(),
        Some("navidog_addr_it_pkey")
    );
    assert_eq!(meta.foreign_keys.len(), 1);
    assert_eq!(meta.foreign_keys[0].on_delete.as_deref(), Some("CASCADE"));
    let uq = meta
        .indexes
        .iter()
        .find(|i| i.name == "navidog_addr_uq")
        .expect("unique INCLUDE index described");
    assert_eq!(uq.columns, vec!["recipient".to_string()]);
    assert_eq!(uq.include_columns, vec!["city".to_string()]);
    assert_eq!(meta.foreign_keys[0].on_update.as_deref(), Some("NO ACTION"));

    let ddl = session
        .object_ddl(
            Some("navidog_test"),
            Some("public"),
            ObjectKind::Table,
            "navidog_addr_it",
        )
        .await
        .unwrap();
    assert!(
        ddl.contains("\"address_id\" int8 GENERATED BY DEFAULT AS IDENTITY NOT NULL"),
        "{ddl}"
    );
    assert!(ddl.contains("\"recipient\" varchar(120) NOT NULL"), "{ddl}");
    assert!(ddl.contains("\"country_code\" char(2) NOT NULL"), "{ddl}");
    assert!(
        ddl.contains("\"address_type\" \"public\".\"navidog_addr_kind_it\" NOT NULL"),
        "{ddl}"
    );
    assert!(
        ddl.contains("\"created_at\" timestamptz(6) NOT NULL DEFAULT now()"),
        "{ddl}"
    );
    assert!(
        ddl.contains("CONSTRAINT \"navidog_addr_it_pkey\" PRIMARY KEY (\"address_id\")"),
        "{ddl}"
    );
    assert!(ddl.contains("ON DELETE CASCADE"), "{ddl}");
    assert!(ddl.contains("CREATE UNIQUE INDEX \"navidog_addr_uq\" ON \"public\".\"navidog_addr_it\" (\"recipient\") INCLUDE (\"city\");"), "{ddl}");
    assert!(ddl.contains("COMMENT ON COLUMN \"public\".\"navidog_addr_it\".\"country_code\" IS 'ISO 3166-1 alpha-2 country code.';"), "{ddl}");

    // Round-trip through the shared generator: describe -> draft -> diff is a no-op.
    let plan = navidog_schema::diff_table_draft(
        Some(&meta),
        &navidog_schema::TableDraft::from_metadata(&meta),
    )
    .unwrap();
    assert!(plan.statements.is_empty(), "{:?}", plan.statements);

    // Composite FK: ON DELETE SET NULL (author_id) column list survives.
    let fops_meta = session
        .describe_table(Some("navidog_test"), Some("public"), "navidog_fops_it")
        .await
        .unwrap();
    assert_eq!(fops_meta.foreign_keys.len(), 1);
    assert_eq!(
        fops_meta.foreign_keys[0].on_delete.as_deref(),
        Some("SET NULL (author_id)")
    );
    let fops_ddl = session
        .object_ddl(
            Some("navidog_test"),
            Some("public"),
            ObjectKind::Table,
            "navidog_fops_it",
        )
        .await
        .unwrap();
    assert!(
        fops_ddl.contains("ON DELETE SET NULL (author_id)"),
        "{fops_ddl}"
    );
    let fops_plan = navidog_schema::diff_table_draft(
        Some(&fops_meta),
        &navidog_schema::TableDraft::from_metadata(&fops_meta),
    )
    .unwrap();
    assert!(
        fops_plan.statements.is_empty(),
        "{:?}",
        fops_plan.statements
    );

    session
        .execute_sql(
            Some("navidog_test"),
            "DROP TABLE public.navidog_addr_it; DROP TABLE public.navidog_fops_it; DROP TABLE public.navidog_parents_it; DROP TABLE public.navidog_users_it; DROP TYPE public.navidog_addr_kind_it;",
        )
        .await
        .unwrap();
}

#[tokio::test]
#[ignore = "requires Docker PostgreSQL instance from docker-compose.yml on localhost:15432"]
async fn live_execute_sql_rejects_nested_generated_transaction() {
    let mut cfg = ConnectionConfig::new("Docker PG", Dialect::Postgres);
    cfg.host = "127.0.0.1".into();
    cfg.port = 15432;
    cfg.username = "navidog".into();
    cfg.database = Some("navidog_test".into());
    let session = PostgresDriver
        .connect(
            &cfg,
            &ConnectSecrets {
                db_password: Some("navidog_password".into()),
                ssh_secret: None,
            },
        )
        .await
        .unwrap();

    // User transaction claimed by a standalone BEGIN.
    session
        .execute_sql(Some("navidog_test"), "BEGIN;")
        .await
        .unwrap();
    assert!(session.in_transaction(Some("navidog_test")).await);

    // A generated BEGIN...COMMIT script must be rejected whole, leaving
    // the user's transaction untouched (still active afterwards).
    let res = session
        .execute_sql(Some("navidog_test"), "BEGIN; SELECT 1; COMMIT;")
        .await;
    assert!(
        res.is_err(),
        "nested BEGIN script must be rejected: {res:?}"
    );
    assert!(session.in_transaction(Some("navidog_test")).await);

    session.rollback_tx().await.unwrap();
    assert!(!session.in_transaction(Some("navidog_test")).await);
}

#[test]
fn skips_speculative_prepare_for_ddl_and_tx_statements() {
    assert!(should_prepare_pg_statement("SELECT * FROM users"));
    assert!(should_prepare_pg_statement("(SELECT 1) UNION (SELECT 2)"));
    assert!(should_prepare_pg_statement(
        "-- lead comment\nWITH cte AS (SELECT 1) SELECT * FROM cte"
    ));
    assert!(should_prepare_pg_statement(
        "/* block */ INSERT INTO t VALUES (1) RETURNING id"
    ));
    assert!(!should_prepare_pg_statement("   -- only a comment\n"));
    assert!(!should_prepare_pg_statement("CREATE TABLE t (id INT)"));
    assert!(!should_prepare_pg_statement("-- tx\nBEGIN"));
    assert!(!should_prepare_pg_statement("SET search_path TO public"));
    assert!(!should_prepare_pg_statement(
        "ALTER TABLE t ADD COLUMN x INT"
    ));
    assert!(!should_prepare_pg_statement(
        "/* outer /* inner */ tail */ BEGIN"
    ));
    assert!(!should_prepare_pg_statement("ABORT;"));
}

#[test]
fn classifies_pg_transaction_statements_with_nested_comments_savepoints_and_chaining() {
    assert_eq!(
        classify_pg_tx_stmt("/* outer /* inner */ tail */ BEGIN;"),
        PgTxAction::Begin
    );
    assert_eq!(
        classify_pg_tx_stmt("START TRANSACTION ISOLATION LEVEL SERIALIZABLE"),
        PgTxAction::Begin
    );
    assert_eq!(classify_pg_tx_stmt("COMMIT;"), PgTxAction::End);
    assert_eq!(classify_pg_tx_stmt("END WORK;"), PgTxAction::End);
    assert_eq!(classify_pg_tx_stmt("ABORT;"), PgTxAction::End);
    assert_eq!(classify_pg_tx_stmt("COMMIT AND NO CHAIN;"), PgTxAction::End);
    assert_eq!(
        classify_pg_tx_stmt("COMMIT /* chained */ AND CHAIN;"),
        PgTxAction::Begin
    );
    assert_eq!(
        classify_pg_tx_stmt("ROLLBACK TRANSACTION AND CHAIN;"),
        PgTxAction::Begin
    );
    assert_eq!(classify_pg_tx_stmt("ABORT AND CHAIN;"), PgTxAction::Begin);
    assert_eq!(
        classify_pg_tx_stmt("ROLLBACK\n  TO SAVEPOINT sp1;"),
        PgTxAction::None
    );
    assert_eq!(
        classify_pg_tx_stmt("ROLLBACK WORK /* keep tx */\n TO sp1;"),
        PgTxAction::None
    );
    assert_eq!(
        classify_pg_tx_stmt("COMMIT PREPARED 'tx_1';"),
        PgTxAction::None
    );
    assert_eq!(
        classify_pg_tx_stmt("ROLLBACK PREPARED 'tx_1';"),
        PgTxAction::None
    );
}

#[test]
fn formats_pg_column_collations_preserving_custom_namespaces() {
    assert_eq!(
        format_pg_column_collation(Some("pg_catalog"), Some("default")),
        None
    );
    assert_eq!(
        format_pg_column_collation(Some("pg_catalog"), Some("en_US.utf8")),
        Some("en_US.utf8".into())
    );
    assert_eq!(
        format_pg_column_collation(Some("private"), Some("casefold")),
        Some("\"private\".\"casefold\"".into())
    );
    assert_eq!(
        format_pg_column_collation(Some("my.ns"), Some("my\"coll")),
        Some("\"my.ns\".\"my\"\"coll\"".into())
    );
}
