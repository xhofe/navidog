use crate::format::{format_type_ref, normalize_type_key};
use crate::*;
use navidog_core::Dialect;
use navidog_db::{
    CheckConstraintInfo, ColumnInfo, ForeignKeyInfo, IndexInfo, TableMetadata, TriggerInfo,
};

fn info_col(name: &str, base: &str, ordinal: u32) -> ColumnInfo {
    ColumnInfo {
        name: name.into(),
        data_type: base.into(),
        type_base: base.into(),
        type_schema: None,
        type_length: None,
        type_scale: None,
        type_suffix: None,
        identity_kind: None,
        character_set: None,
        collation: None,
        extra: None,
        nullable: true,
        primary_key: false,
        auto_increment: false,
        default_value: None,
        comment: None,
        ordinal,
    }
}

fn col_for_test(name: &str, base: &str) -> ColumnDraft {
    ColumnDraft {
        original_name: None,
        name: name.into(),
        data_type: String::new(),
        type_base: base.into(),
        type_schema: None,
        type_length: None,
        type_scale: None,
        type_suffix: None,
        identity_kind: None,
        character_set: None,
        collation: None,
        extra: None,
        nullable: true,
        primary_key: false,
        auto_increment: false,
        default_value: None,
        comment: None,
    }
}

#[test]
fn sqlite_rebuild_executes_cleanly_and_preserves_data_and_indexes() {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    conn.execute_batch(
        r#"
        CREATE TABLE users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            age TEXT
        );
        CREATE INDEX idx_users_name ON users (name);
        INSERT INTO users (name, age) VALUES ('Alice', '30'), ('Bob', '25');
        "#,
    )
    .unwrap();

    let old = TableMetadata {
        dialect: Dialect::Sqlite,
        database: Some("main".into()),
        schema: Some("main".into()),
        name: "users".into(),
        engine: Some("SQLite".into()),
        charset: None,
        collation: None,
        comment: None,
        owner: None,
        primary_key_name: None,
        columns: vec![
            ColumnInfo {
                nullable: false,
                primary_key: true,
                auto_increment: true,
                ..info_col("id", "INTEGER", 0)
            },
            ColumnInfo {
                nullable: false,
                ..info_col("name", "TEXT", 1)
            },
            info_col("age", "TEXT", 2),
        ],
        indexes: vec![IndexInfo {
            name: "idx_users_name".into(),
            columns: vec!["name".into()],
            unique: false,
            primary: false,
            method: None,
            predicate: None,
            constraint_name: None,
            include_columns: vec![],
        }],
        foreign_keys: Vec::new(),
        checks: Vec::new(),
        triggers: Vec::new(),
    };

    let mut after = TableDraft::from_metadata(&old);
    after.columns[2].data_type = "INTEGER".into();
    after.columns[2].type_base = "INTEGER".into();
    after.columns[2].nullable = false;
    after.columns[2].default_value = Some("0".into());

    let plan = diff_table_draft(Some(&old), &after).unwrap();
    assert!(plan.requires_rebuild);

    let full_script = plan.statements.join("\n");
    conn.execute_batch(&full_script).unwrap();

    let count: i64 = conn
        .query_row("SELECT COUNT(*) FROM users WHERE age >= 25", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(count, 2);

    let idx_exists: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name='idx_users_name'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(idx_exists, 1);
}

#[test]
fn postgres_single_alter_matches_navicat_without_begin_commit() {
    let old = TableMetadata {
        dialect: Dialect::Postgres,
        database: Some("navidog_test".into()),
        schema: Some("public".into()),
        name: "orders".into(),
        engine: None,
        charset: None,
        collation: None,
        comment: None,
        owner: Some("navidog".into()),
        primary_key_name: Some("orders_pkey".into()),
        columns: vec![ColumnInfo {
            nullable: false,
            ..info_col("order_number", "varchar", 1)
        }],
        indexes: Vec::new(),
        foreign_keys: Vec::new(),
        checks: Vec::new(),
        triggers: Vec::new(),
    };
    let mut after = TableDraft::from_metadata(&old);
    after.columns[0].nullable = true;

    let plan = diff_table_draft(Some(&old), &after).unwrap();
    assert_eq!(
        plan.statements,
        vec!["ALTER TABLE \"public\".\"orders\"\n  ALTER COLUMN \"order_number\" DROP NOT NULL;"]
    );
}

#[test]
fn builds_navicat_style_create_table_with_owner_and_comments() {
    fn col(
        name: &str,
        base: &str,
        schema: Option<&str>,
        length: Option<i32>,
        nullable: bool,
        pk: bool,
        default: Option<&str>,
        comment: Option<&str>,
    ) -> ColumnDraft {
        ColumnDraft {
            original_name: None,
            name: name.into(),
            data_type: String::new(),
            type_base: base.into(),
            type_schema: schema.map(str::to_owned),
            type_length: length,
            type_scale: None,
            type_suffix: None,
            identity_kind: None,
            character_set: None,
            collation: None,
            extra: None,
            nullable,
            primary_key: pk,
            auto_increment: false,
            default_value: default.map(str::to_owned),
            comment: comment.map(str::to_owned),
        }
    }

    let draft = TableDraft {
        dialect: Dialect::Postgres,
        database: Some("navidog_test".into()),
        schema: Some("public".into()),
        name: "addresses".into(),
        engine: None,
        charset: None,
        collation: None,
        comment: Some("Postal addresses belonging to a user.".into()),
        owner: Some("navidog".into()),
        primary_key_name: Some("addresses_pkey".into()),
        columns: vec![
            col(
                "address_id",
                "int8",
                None,
                None,
                false,
                true,
                Some("nextval('addresses_address_id_seq'::regclass)"),
                None,
            ),
            col("user_id", "int8", None, None, false, false, None, None),
            col(
                "address_type",
                "address_kind",
                Some("public"),
                None,
                false,
                false,
                Some("'shipping'::address_kind"),
                None,
            ),
            col(
                "recipient",
                "varchar",
                None,
                Some(120),
                false,
                false,
                None,
                None,
            ),
            col(
                "country_code",
                "char",
                None,
                Some(2),
                false,
                false,
                None,
                Some("ISO 3166-1 alpha-2 country code."),
            ),
            col(
                "latitude",
                "float8",
                None,
                None,
                true,
                false,
                None,
                Some("Geocoded latitude (double precision)."),
            ),
            col(
                "is_default",
                "bool",
                None,
                None,
                false,
                false,
                Some("false"),
                None,
            ),
            col(
                "created_at",
                "timestamptz",
                None,
                Some(6),
                false,
                false,
                Some("now()"),
                None,
            ),
        ],
        indexes: Vec::new(),
        foreign_keys: vec![ForeignKeyInfo {
            name: "addresses_user_id_fkey".into(),
            columns: vec!["user_id".into()],
            ref_schema: Some("public".into()),
            ref_table: "users".into(),
            ref_columns: vec!["user_id".into()],
            on_update: Some("NO ACTION".into()),
            on_delete: Some("CASCADE".into()),
        }],
        checks: Vec::new(),
        triggers: Vec::new(),
    };

    let statements = build_create_table_sql(&draft).unwrap();
    let sql = statements.join("\n\n");
    assert!(
        sql.contains(
            "\"address_id\" int8 NOT NULL DEFAULT nextval('addresses_address_id_seq'::regclass)"
        ),
        "{sql}"
    );
    assert!(
        sql.contains(
            "\"address_type\" \"public\".\"address_kind\" NOT NULL DEFAULT 'shipping'::address_kind"
        ),
        "{sql}"
    );
    assert!(sql.contains("\"recipient\" varchar(120) NOT NULL"), "{sql}");
    assert!(sql.contains("\"country_code\" char(2) NOT NULL"), "{sql}");
    assert!(sql.contains("\"latitude\" float8"), "{sql}");
    assert!(
        sql.contains("\"is_default\" bool NOT NULL DEFAULT false"),
        "{sql}"
    );
    assert!(
        sql.contains("\"created_at\" timestamptz(6) NOT NULL DEFAULT now()"),
        "{sql}"
    );
    assert!(
        sql.contains("CONSTRAINT \"addresses_pkey\" PRIMARY KEY (\"address_id\")"),
        "{sql}"
    );
    assert!(sql.contains("CONSTRAINT \"addresses_user_id_fkey\" FOREIGN KEY (\"user_id\") REFERENCES \"public\".\"users\" (\"user_id\") ON DELETE CASCADE ON UPDATE NO ACTION"), "{sql}");
    assert!(
        sql.contains("ALTER TABLE \"public\".\"addresses\"\n  OWNER TO \"navidog\";"),
        "{sql}"
    );
    assert!(sql.contains("COMMENT ON COLUMN \"public\".\"addresses\".\"country_code\" IS 'ISO 3166-1 alpha-2 country code.';"), "{sql}");
    assert!(
        sql.contains(
            "COMMENT ON TABLE \"public\".\"addresses\" IS 'Postal addresses belonging to a user.';"
        ),
        "{sql}"
    );
}

#[test]
fn postgres_identity_transitions_preserve_sequence_and_order_defaults() {
    let old = TableMetadata {
        dialect: Dialect::Postgres,
        database: Some("app".into()),
        schema: Some("public".into()),
        name: "items".into(),
        engine: None,
        charset: None,
        collation: None,
        comment: None,
        owner: None,
        primary_key_name: Some("items_pkey".into()),
        columns: vec![
            ColumnInfo {
                nullable: false,
                primary_key: true,
                auto_increment: true,
                identity_kind: Some("by default".into()),
                ..info_col("id", "int8", 1)
            },
            ColumnInfo {
                nullable: false,
                default_value: Some("0".into()),
                ..info_col("seq_no", "int4", 2)
            },
        ],
        indexes: Vec::new(),
        foreign_keys: Vec::new(),
        checks: Vec::new(),
        triggers: Vec::new(),
    };

    // Switching identity kind uses SET GENERATED instead of DROP+ADD.
    let mut switched = TableDraft::from_metadata(&old);
    switched.columns[0].identity_kind = Some("always".into());
    let plan = diff_table_draft(Some(&old), &switched).unwrap();
    assert_eq!(
        plan.statements,
        vec!["ALTER TABLE \"public\".\"items\"\n  ALTER COLUMN \"id\" SET GENERATED ALWAYS;"]
    );

    // Replacing a DEFAULT with IDENTITY drops DEFAULT before ADD GENERATED.
    let mut to_identity = TableDraft::from_metadata(&old);
    to_identity.columns[1].identity_kind = Some("by default".into());
    to_identity.columns[1].auto_increment = true;
    to_identity.columns[1].default_value = None;
    let plan = diff_table_draft(Some(&old), &to_identity).unwrap();
    let drop_def = plan
        .statements
        .iter()
        .position(|s| s.contains("DROP DEFAULT"))
        .expect("DROP DEFAULT");
    let add_id = plan
        .statements
        .iter()
        .position(|s| s.contains("ADD GENERATED BY DEFAULT AS IDENTITY"))
        .expect("ADD GENERATED");
    assert!(drop_def < add_id, "{:?}", plan.statements);

    // Replacing IDENTITY with a DEFAULT drops IDENTITY before SET DEFAULT.
    let mut to_default = TableDraft::from_metadata(&old);
    to_default.columns[0].identity_kind = None;
    to_default.columns[0].auto_increment = false;
    to_default.columns[0].default_value = Some("nextval('items_id_seq'::regclass)".into());
    let plan = diff_table_draft(Some(&old), &to_default).unwrap();
    let drop_id = plan
        .statements
        .iter()
        .position(|s| s.contains("DROP IDENTITY"))
        .expect("DROP IDENTITY");
    let set_def = plan
        .statements
        .iter()
        .position(|s| s.contains("SET DEFAULT"))
        .expect("SET DEFAULT");
    assert!(drop_id < set_def, "{:?}", plan.statements);
}

#[test]
fn postgres_rename_column_keeps_indexes_and_fks_and_diffs_checks() {
    let old = TableMetadata {
        dialect: Dialect::Postgres,
        database: Some("app".into()),
        schema: Some("public".into()),
        name: "orders".into(),
        engine: None,
        charset: None,
        collation: None,
        comment: None,
        owner: None,
        primary_key_name: Some("orders_pkey".into()),
        columns: vec![
            ColumnInfo {
                nullable: false,
                primary_key: true,
                ..info_col("id", "int8", 1)
            },
            ColumnInfo {
                nullable: false,
                ..info_col("user_id", "int8", 2)
            },
            ColumnInfo {
                nullable: false,
                ..info_col("total", "numeric", 3)
            },
        ],
        indexes: vec![IndexInfo {
            name: "idx_orders_user".into(),
            columns: vec!["user_id".into()],
            unique: false,
            primary: false,
            method: Some("btree".into()),
            predicate: None,
            constraint_name: None,
            include_columns: vec![],
        }],
        foreign_keys: vec![ForeignKeyInfo {
            name: "orders_user_fkey".into(),
            columns: vec!["user_id".into()],
            ref_schema: Some("public".into()),
            ref_table: "users".into(),
            ref_columns: vec!["id".into()],
            on_update: Some("NO ACTION".into()),
            on_delete: Some("CASCADE".into()),
        }],
        checks: vec![CheckConstraintInfo {
            name: "chk_total_pos".into(),
            expression: "CHECK (total >= 0)".into(),
        }],
        triggers: Vec::new(),
    };

    let mut after = TableDraft::from_metadata(&old);
    // Rename `user_id` -> `customer_id` (UI updates index/FK column refs in lockstep).
    after.columns[1].name = "customer_id".into();
    after.indexes[0].columns = vec!["customer_id".into()];
    after.foreign_keys[0].columns = vec!["customer_id".into()];
    // Edit check constraint.
    after.checks[0].expression = "total > 0".into();

    let plan = diff_table_draft(Some(&old), &after).unwrap();
    let sql = plan.statements.join("\n");
    assert!(
        sql.contains("RENAME COLUMN \"user_id\" TO \"customer_id\""),
        "{sql}"
    );
    assert!(
        !sql.contains("DROP INDEX"),
        "rename must not drop index: {sql}"
    );
    assert!(
        !sql.contains("orders_user_fkey"),
        "rename must not touch FK: {sql}"
    );
    assert!(sql.contains("DROP CONSTRAINT \"chk_total_pos\""), "{sql}");
    assert!(
        sql.contains("ADD CONSTRAINT \"chk_total_pos\" CHECK (total > 0)"),
        "{sql}"
    );
}

#[test]
fn postgres_pk_and_column_drops_skip_cascaded_constraints() {
    let old = TableMetadata {
        dialect: Dialect::Postgres,
        database: Some("app".into()),
        schema: Some("public".into()),
        name: "t".into(),
        engine: None,
        charset: None,
        collation: None,
        comment: None,
        owner: None,
        primary_key_name: Some("t_pkey".into()),
        columns: vec![
            ColumnInfo {
                nullable: false,
                primary_key: true,
                ..info_col("id", "int8", 1)
            },
            info_col("email", "text", 2),
            info_col("org_id", "int8", 3),
        ],
        indexes: vec![IndexInfo {
            name: "t_email_key".into(),
            columns: vec!["email".into()],
            unique: true,
            primary: false,
            method: Some("btree".into()),
            predicate: None,
            constraint_name: Some("t_email_key".into()),
            include_columns: vec![],
        }],
        foreign_keys: vec![ForeignKeyInfo {
            name: "t_org_fkey".into(),
            columns: vec!["org_id".into()],
            ref_schema: Some("public".into()),
            ref_table: "orgs".into(),
            ref_columns: vec!["id".into()],
            on_update: None,
            on_delete: None,
        }],
        checks: Vec::new(),
        triggers: Vec::new(),
    };

    let mut after = TableDraft::from_metadata(&old);
    after.columns.retain(|c| c.name == "id");
    after.indexes.clear();
    after.foreign_keys.clear();

    let plan = diff_table_draft(Some(&old), &after).unwrap();
    let sql = plan.statements.join("\n");
    assert!(sql.contains("DROP COLUMN \"email\""), "{sql}");
    assert!(sql.contains("DROP COLUMN \"org_id\""), "{sql}");
    assert!(!sql.contains("DROP CONSTRAINT \"t_email_key\""), "{sql}");
    assert!(!sql.contains("DROP CONSTRAINT \"t_org_fkey\""), "{sql}");
}

#[test]
fn postgres_gin_and_partial_and_constraint_indexes_render_faithfully() {
    let draft = TableDraft {
        dialect: Dialect::Postgres,
        database: Some("app".into()),
        schema: Some("public".into()),
        name: "t".into(),
        engine: None,
        charset: None,
        collation: None,
        comment: None,
        owner: None,
        primary_key_name: None,
        columns: vec![
            col_for_test("email", "text"),
            col_for_test("tags", "jsonb"),
            col_for_test("active", "bool"),
        ],
        indexes: vec![
            IndexInfo {
                name: "uq_active_email".into(),
                columns: vec!["email".into()],
                unique: true,
                primary: false,
                method: Some("btree".into()),
                predicate: Some("(active)".into()),
                constraint_name: None,
                include_columns: vec![],
            },
            IndexInfo {
                name: "idx_t_tags_gin".into(),
                columns: vec!["tags".into()],
                unique: false,
                primary: false,
                method: Some("gin".into()),
                predicate: None,
                constraint_name: None,
                include_columns: vec![],
            },
            IndexInfo {
                name: "t_code_key".into(),
                columns: vec!["email".into()],
                unique: true,
                primary: false,
                method: Some("btree".into()),
                predicate: None,
                constraint_name: Some("t_code_key".into()),
                include_columns: vec!["active".into()],
            },
        ],
        foreign_keys: Vec::new(),
        checks: Vec::new(),
        triggers: Vec::new(),
    };
    let sql = build_create_table_sql(&draft).unwrap().join("\n");
    assert!(sql.contains("CREATE UNIQUE INDEX \"uq_active_email\" ON \"public\".\"t\" (\"email\") WHERE (active);"), "{sql}");
    assert!(
        sql.contains("CREATE INDEX \"idx_t_tags_gin\" ON \"public\".\"t\" USING gin (\"tags\");"),
        "{sql}"
    );
    assert!(
        sql.contains("CONSTRAINT \"t_code_key\" UNIQUE (\"email\") INCLUDE (\"active\")"),
        "{sql}"
    );
    assert!(!sql.contains("CREATE UNIQUE INDEX \"t_code_key\""), "{sql}");
}

#[test]
fn mysql_modify_column_and_table_options_and_checks() {
    let old = TableMetadata {
        dialect: Dialect::MySql,
        database: Some("shop".into()),
        schema: Some("shop".into()),
        name: "products".into(),
        engine: Some("InnoDB".into()),
        charset: Some("utf8mb4".into()),
        collation: Some("utf8mb4_0900_ai_ci".into()),
        comment: None,
        owner: None,
        primary_key_name: None,
        columns: vec![ColumnInfo {
            nullable: false,
            type_length: Some(10),
            type_scale: Some(2),
            type_suffix: Some("unsigned".into()),
            ..info_col("price", "decimal", 1)
        }],
        indexes: Vec::new(),
        foreign_keys: Vec::new(),
        checks: Vec::new(),
        triggers: Vec::new(),
    };
    let mut after = TableDraft::from_metadata(&old);
    after.columns[0].nullable = true;
    after.engine = Some("MyISAM".into());
    after.checks.push(CheckConstraintInfo {
        name: "chk_price".into(),
        expression: "price >= 0".into(),
    });

    let plan = diff_table_draft(Some(&old), &after).unwrap();
    let sql = plan.statements.join("\n");
    assert!(
        sql.contains("MODIFY COLUMN `price` decimal(10,2) unsigned;"),
        "{sql}"
    );
    assert!(sql.contains("ENGINE = MyISAM;"), "{sql}");
    assert!(
        sql.contains("ADD CONSTRAINT `chk_price` CHECK (price >= 0);"),
        "{sql}"
    );
}

#[test]
fn mysql_unsigned_suffix_stays_after_dimensions() {
    let (dec_base, dec_len, dec_scale, dec_suffix) =
        navidog_db::split_type_args("decimal(10,2) unsigned zerofill");
    assert_eq!(dec_base, "decimal");
    assert_eq!((dec_len, dec_scale), (Some(10), Some(2)));
    assert_eq!(dec_suffix.as_deref(), Some("unsigned zerofill"));

    let mut draft_col = col_for_test("amount", "decimal");
    draft_col.type_length = dec_len;
    draft_col.type_scale = dec_scale;
    draft_col.type_suffix = dec_suffix;
    assert_eq!(
        format_type_ref(Dialect::MySql, &draft_col),
        "decimal(10,2) unsigned zerofill"
    );
}

#[test]
fn type_key_preserves_quoted_whitespace() {
    assert_ne!(
        normalize_type_key("enum('a  b','c')"),
        normalize_type_key("enum('a b','c')")
    );
    assert_eq!(
        normalize_type_key("DECIMAL(10,  2)  UNSIGNED"),
        "decimal(10, 2) unsigned"
    );
    assert_ne!(
        normalize_type_key("public.\"size  code\""),
        normalize_type_key("public.\"size code\"")
    );
    assert_ne!(
        normalize_type_key("public.\"Size\""),
        normalize_type_key("public.\"size\"")
    );
}

#[test]
fn diffs_triggers_and_skips_incomplete_fks() {
    let mut id = info_col("id", "int8", 1);
    id.primary_key = true;
    id.nullable = false;
    let old = TableMetadata {
        dialect: Dialect::Postgres,
        database: Some("app".into()),
        schema: Some("public".into()),
        name: "orders".into(),
        engine: None,
        charset: None,
        collation: None,
        comment: None,
        owner: None,
        primary_key_name: Some("orders_pkey".into()),
        columns: vec![id],
        indexes: Vec::new(),
        foreign_keys: Vec::new(),
        checks: Vec::new(),
        triggers: vec![TriggerInfo {
            name: "trg_old".into(),
            timing: String::new(),
            event: String::new(),
            body: "CREATE TRIGGER trg_old AFTER INSERT ON public.orders FOR EACH ROW EXECUTE FUNCTION fn_old()".into(),
            created: None,
        }],
    };

    let mut after = TableDraft::from_metadata(&old);
    after.triggers = vec![TriggerInfo {
        name: "trg_new".into(),
        timing: "AFTER".into(),
        event: "UPDATE".into(),
        body: "EXECUTE FUNCTION fn_new()".into(),
        created: None,
    }];
    // Incomplete FK (empty ref_columns) must not emit invalid SQL.
    after.foreign_keys.push(ForeignKeyInfo {
        name: "fk_incomplete".into(),
        columns: vec!["id".into()],
        ref_schema: Some("public".into()),
        ref_table: "users".into(),
        ref_columns: Vec::new(),
        on_update: None,
        on_delete: None,
    });

    let plan = diff_table_draft(Some(&old), &after).unwrap();
    assert_eq!(
        plan.statements,
        vec![
            "DROP TRIGGER IF EXISTS \"trg_old\" ON \"public\".\"orders\";",
            "CREATE TRIGGER \"trg_new\" AFTER UPDATE ON \"public\".\"orders\"\n  FOR EACH ROW\n  EXECUTE FUNCTION fn_new();",
        ]
    );
}

#[test]
fn mysql_and_mariadb_omit_charset_and_collation_for_numeric_types() {
    for dialect in [Dialect::MySql, Dialect::MariaDb] {
        let mut old_col = info_col("code", "varchar(64)", 1);
        old_col.type_base = "varchar".into();
        old_col.type_length = Some(64);
        old_col.character_set = Some("utf8mb4".into());
        old_col.collation = Some("utf8mb4_unicode_ci".into());

        let old = TableMetadata {
            dialect,
            database: Some("app".into()),
            schema: Some("app".into()),
            name: "items".into(),
            engine: Some("InnoDB".into()),
            charset: Some("utf8mb4".into()),
            collation: Some("utf8mb4_unicode_ci".into()),
            comment: None,
            owner: None,
            primary_key_name: None,
            columns: vec![old_col],
            indexes: Vec::new(),
            foreign_keys: Vec::new(),
            checks: Vec::new(),
            triggers: Vec::new(),
        };

        let mut after = TableDraft::from_metadata(&old);
        // Switching type to int while stale character_set/collation remain on the draft.
        after.columns[0].type_base = "int".into();
        after.columns[0].type_length = None;
        after.columns[0].data_type = "int".into();

        let modify_plan = diff_table_draft(Some(&old), &after).unwrap();
        assert_eq!(modify_plan.statements.len(), 1);
        assert!(
            !modify_plan.statements[0].contains("CHARACTER SET")
                && !modify_plan.statements[0].contains("COLLATE"),
            "unexpected charset/collation in MODIFY COLUMN: {}",
            modify_plan.statements[0]
        );

        // CREATE TABLE uses the same column formatter.
        let create_plan = diff_table_draft(None, &after).unwrap();
        assert!(!create_plan.statements[0].contains("CHARACTER SET utf8mb4"));
        assert!(!create_plan.statements[0].contains("COLLATE utf8mb4_unicode_ci"));
    }
}

#[test]
fn postgres_preserves_schema_qualified_and_dotted_collations() {
    let mut custom = ColumnDraft::from(&info_col("a", "text", 1));
    custom.original_name = None;
    custom.collation = Some("\"private\".\"casefold\"".into());
    let mut builtin = ColumnDraft::from(&info_col("b", "text", 2));
    builtin.original_name = None;
    builtin.collation = Some("en_US.utf8".into());

    let draft = TableDraft {
        dialect: Dialect::Postgres,
        database: Some("app".into()),
        schema: Some("public".into()),
        name: "docs".into(),
        engine: None,
        charset: None,
        collation: None,
        comment: None,
        owner: None,
        primary_key_name: None,
        columns: vec![custom, builtin],
        indexes: Vec::new(),
        foreign_keys: Vec::new(),
        checks: Vec::new(),
        triggers: Vec::new(),
    };

    let plan = diff_table_draft(None, &draft).unwrap();
    assert!(plan.statements[0].contains("COLLATE \"private\".\"casefold\""));
    assert!(plan.statements[0].contains("COLLATE \"en_US.utf8\""));
}

#[test]
fn postgres_diffs_column_collation_changes() {
    let mut old_col = info_col("title", "text", 1);
    old_col.type_base = "text".into();
    let old = TableMetadata {
        dialect: Dialect::Postgres,
        database: Some("app".into()),
        schema: Some("public".into()),
        name: "posts".into(),
        engine: None,
        charset: None,
        collation: None,
        comment: None,
        owner: None,
        primary_key_name: None,
        columns: vec![old_col],
        indexes: Vec::new(),
        foreign_keys: Vec::new(),
        checks: Vec::new(),
        triggers: Vec::new(),
    };
    let mut after = TableDraft::from_metadata(&old);
    after.columns[0].collation = Some("\"private\".\"casefold\"".into());

    let plan = diff_table_draft(Some(&old), &after).unwrap();
    assert_eq!(
        plan.statements,
        vec![
            "ALTER TABLE \"public\".\"posts\"\n  ALTER COLUMN \"title\" TYPE text COLLATE \"private\".\"casefold\";"
        ]
    );
}

#[test]
fn mysql_maps_fulltext_and_spatial_to_index_kinds_not_using_methods() {
    let draft = TableDraft {
        dialect: Dialect::MySql,
        database: Some("app".into()),
        schema: Some("app".into()),
        name: "docs".into(),
        engine: Some("InnoDB".into()),
        charset: None,
        collation: None,
        comment: None,
        owner: None,
        primary_key_name: None,
        columns: vec![
            ColumnDraft::from(&info_col("body", "text", 1)),
            ColumnDraft::from(&info_col("geom", "geometry", 2)),
        ],
        indexes: vec![
            IndexInfo {
                name: "idx_body_ft".into(),
                columns: vec!["body".into()],
                unique: false,
                primary: false,
                method: Some("FULLTEXT".into()),
                predicate: None,
                include_columns: Vec::new(),
                constraint_name: None,
            },
            IndexInfo {
                name: "idx_geom_sp".into(),
                columns: vec!["geom".into()],
                unique: false,
                primary: false,
                method: Some("SPATIAL".into()),
                predicate: None,
                include_columns: Vec::new(),
                constraint_name: None,
            },
        ],
        foreign_keys: Vec::new(),
        checks: Vec::new(),
        triggers: Vec::new(),
    };
    let plan = diff_table_draft(None, &draft).unwrap();
    let joined = plan.statements.join("\n");
    assert!(
        joined.contains("CREATE FULLTEXT INDEX `idx_body_ft`"),
        "{joined}"
    );
    assert!(
        joined.contains("CREATE SPATIAL INDEX `idx_geom_sp`"),
        "{joined}"
    );
    assert!(
        !joined.contains("USING FULLTEXT") && !joined.contains("USING SPATIAL"),
        "{joined}"
    );
}
