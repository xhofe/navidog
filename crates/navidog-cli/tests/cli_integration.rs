use std::fs;
use std::path::PathBuf;
use std::process::Command;

use navidog_core::{
    ConfigStore, ConnectionConfig, CredentialKind, CredentialStore, Dialect, McpPermissionLevel,
    McpPolicy, SecretVault,
};
use serde_json::Value;
use uuid::Uuid;

fn navidog_bin() -> PathBuf {
    PathBuf::from(env!("CARGO_BIN_EXE_navidog"))
}

fn temp_dir(prefix: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("{prefix}-{}", Uuid::new_v4()));
    fs::create_dir_all(&dir).unwrap();
    dir
}

#[test]
fn cli_doctor_capabilities_connections_schema_query_and_policy_ceilings() {
    let data_dir = temp_dir("navidog-cli-test");
    let db_path = data_dir.join("sample.db");

    let mut conn = ConnectionConfig::new("local", Dialect::Sqlite);
    conn.sqlite_path = Some(db_path.to_string_lossy().into_owned());
    let mut prod = ConnectionConfig::new("prod-db", Dialect::Sqlite);
    prod.sqlite_path = Some(db_path.to_string_lossy().into_owned());
    prod.is_production = true;

    let store = ConfigStore::new(&data_dir);
    store.upsert_connection(conn).unwrap();
    store.upsert_connection(prod).unwrap();

    // 1. doctor --json
    let out = Command::new(navidog_bin())
        .env("NAVIDOG_DATA_DIR", &data_dir)
        .args(["doctor", "--json"])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let doctor: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(doctor["connectionsStore"]["count"], 2);

    // 2. capabilities --json
    let out = Command::new(navidog_bin())
        .args(["capabilities", "--json"])
        .output()
        .unwrap();
    assert!(out.status.success());
    let caps: Value = serde_json::from_slice(&out.stdout).unwrap();
    let dialects = caps["nativeDirectDialects"].as_array().unwrap();
    assert_eq!(dialects.len(), 5);
    assert!(dialects.iter().any(|d| d["dialect"] == "redis"));

    // 3. Default central policy is read-only -> CREATE TABLE blocked even with --allow-writes --allow-dangerous-sql
    let out = Command::new(navidog_bin())
        .env("NAVIDOG_DATA_DIR", &data_dir)
        .args([
            "query",
            "local",
            "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)",
            "--allow-writes",
            "--allow-dangerous-sql",
            "--json",
        ])
        .output()
        .unwrap();
    assert!(!out.status.success());
    let err_json: Value = serde_json::from_slice(&out.stderr).unwrap();
    assert_eq!(err_json["error"]["code"], "SQL_BLOCKED");

    // 4. Raise central policy to Full -> CREATE TABLE and INSERT succeed with flags,
    //    but prod-db remains blocked by isProduction!
    let mut policy = McpPolicy::default();
    policy.global_permission = McpPermissionLevel::Full;
    store.save_mcp_policy(&policy).unwrap();

    let out = Command::new(navidog_bin())
        .env("NAVIDOG_DATA_DIR", &data_dir)
        .args([
            "query",
            "local",
            "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)",
            "--allow-writes",
            "--allow-dangerous-sql",
            "--json",
        ])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&out.stderr)
    );

    // Production connection still rejects writes even with Full policy + both flags.
    let out = Command::new(navidog_bin())
        .env("NAVIDOG_DATA_DIR", &data_dir)
        .args([
            "query",
            "prod-db",
            "INSERT INTO items (id, name) VALUES (99, 'nope')",
            "--allow-writes",
            "--allow-dangerous-sql",
            "--json",
        ])
        .output()
        .unwrap();
    assert!(!out.status.success());
    let prod_err: Value = serde_json::from_slice(&out.stderr).unwrap();
    assert_eq!(prod_err["error"]["code"], "SQL_BLOCKED");

    // Without --allow-writes, DML is blocked even on local with Full policy.
    let out = Command::new(navidog_bin())
        .env("NAVIDOG_DATA_DIR", &data_dir)
        .args([
            "query",
            "local",
            "INSERT INTO items (id, name) VALUES (1, 'alpha')",
            "--json",
        ])
        .output()
        .unwrap();
    assert!(!out.status.success());

    // With --allow-writes, INSERT succeeds.
    let out = Command::new(navidog_bin())
        .env("NAVIDOG_DATA_DIR", &data_dir)
        .args([
            "query",
            "local",
            "INSERT INTO items (id, name) VALUES (1, 'alpha'), (2, 'beta')",
            "--allow-writes",
            "--json",
        ])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&out.stderr)
    );

    // 5. NAVIDOG_CONNECTION default + leading-dash SQL + CSV output + limit
    let out = Command::new(navidog_bin())
        .env("NAVIDOG_DATA_DIR", &data_dir)
        .env("NAVIDOG_CONNECTION", "local")
        .args([
            "query",
            "--limit",
            "1",
            "--timeout",
            "10s",
            "--format",
            "csv",
            "--",
            "-- leading comment\nSELECT id, name FROM items ORDER BY id",
        ])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let csv_out = String::from_utf8(out.stdout).unwrap();
    assert!(csv_out.contains("id,name"));
    assert!(csv_out.contains("1,alpha"));
    assert!(!csv_out.contains("2,beta"));

    // 6. schema list / describe / ddl / context
    let out = Command::new(navidog_bin())
        .env("NAVIDOG_DATA_DIR", &data_dir)
        .args(["schema", "describe", "local", "items", "--json"])
        .output()
        .unwrap();
    assert!(out.status.success());
    let desc: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(desc["columns"].as_array().unwrap().len(), 2);

    let out = Command::new(navidog_bin())
        .env("NAVIDOG_DATA_DIR", &data_dir)
        .env("NAVIDOG_CONNECTION", "local")
        .args(["context", "--tables", "items"])
        .output()
        .unwrap();
    assert!(out.status.success());
    let ctx_text = String::from_utf8(out.stdout).unwrap();
    assert!(ctx_text.contains("TABLE items"));

    // 7. Duplicate columns render distinct values in CSV; multi-result-set CSV is rejected
    let out = Command::new(navidog_bin())
        .env("NAVIDOG_DATA_DIR", &data_dir)
        .args(["query", "local", "SELECT 1 AS x, 2 AS x", "--format", "csv"])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let dup_csv = String::from_utf8(out.stdout).unwrap();
    assert!(dup_csv.contains("x,x"));
    assert!(dup_csv.contains("1,2"));

    let out = Command::new(navidog_bin())
        .env("NAVIDOG_DATA_DIR", &data_dir)
        .args([
            "query",
            "local",
            "INSERT INTO items (id, name) VALUES (77, 'must-not-commit'); SELECT 1 AS a; SELECT 2 AS b",
            "--allow-writes",
            "--format",
            "csv",
        ])
        .output()
        .unwrap();
    assert!(!out.status.success());

    // Confirm the rejected multi-statement CSV call did not commit the INSERT.
    let out = Command::new(navidog_bin())
        .env("NAVIDOG_DATA_DIR", &data_dir)
        .args([
            "query",
            "local",
            "SELECT COUNT(*) AS cnt FROM items WHERE id = 77",
            "--json",
        ])
        .output()
        .unwrap();
    assert!(out.status.success());
    let check_json: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(check_json["results"][0]["rows"][0]["cnt"], 0);

    // 8. Unknown option in --json mode returns UNKNOWN_OPTION error code
    let out = Command::new(navidog_bin())
        .args(["doctor", "--json", "--not-a-real-flag"])
        .output()
        .unwrap();
    assert!(!out.status.success());
    let unknown_err: Value = serde_json::from_slice(&out.stderr).unwrap();
    assert_eq!(unknown_err["error"]["code"], "UNKNOWN_OPTION");

    let _ = fs::remove_dir_all(data_dir);
}

#[test]
fn cli_agent_skill_setup_status_and_dirty_protection() {
    let skills_dir = temp_dir("navidog-skills-test");

    // Initial status: not installed
    let out = Command::new(navidog_bin())
        .args(["agent", "status", "--skills-dir"])
        .arg(&skills_dir)
        .arg("--json")
        .output()
        .unwrap();
    assert!(out.status.success());
    let st: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(st["installed"], false);

    // Setup installs and reports upToDate
    let out = Command::new(navidog_bin())
        .args(["agent", "setup", "--skills-dir"])
        .arg(&skills_dir)
        .arg("--json")
        .output()
        .unwrap();
    assert!(out.status.success());
    let st: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(st["installed"], true);
    assert_eq!(st["managed"], true);
    assert_eq!(st["upToDate"], true);

    // Modify SKILL.md -> setup without --force fails with SKILL_MODIFIED
    let skill_file = skills_dir.join("navidog").join("SKILL.md");
    fs::write(&skill_file, "# locally edited\n").unwrap();

    let out = Command::new(navidog_bin())
        .args(["agent", "setup", "--skills-dir"])
        .arg(&skills_dir)
        .arg("--json")
        .output()
        .unwrap();
    assert!(!out.status.success());
    let err: Value = serde_json::from_slice(&out.stderr).unwrap();
    assert_eq!(err["error"]["code"], "SKILL_MODIFIED");

    // Setup with --force succeeds and restores managed state
    let out = Command::new(navidog_bin())
        .args(["agent", "setup", "--skills-dir"])
        .arg(&skills_dir)
        .args(["--force", "--json"])
        .output()
        .unwrap();
    assert!(out.status.success());
    let st: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(st["upToDate"], true);
    assert_eq!(st["modified"], false);

    let _ = fs::remove_dir_all(skills_dir);
}

#[test]
#[ignore]
fn cli_live_redis_connections_test_query_and_policy_gates() {
    let url = match std::env::var("NAVIDOG_REDIS_URL") {
        Ok(v) if !v.trim().is_empty() => v,
        _ => return,
    };
    let parsed = navidog_core::parse_connection_uri(&url).expect("valid NAVIDOG_REDIS_URL");
    let data_dir = temp_dir("navidog-cli-redis-live");
    let mut cfg = parsed.config;
    cfg.name = "live-redis".into();
    cfg.redis.db = 6;
    cfg.database = Some("6".into());

    let store = ConfigStore::new(&data_dir);
    let vault_master = "cli-live-redis-test-master";
    if let Some(pw) = parsed.password.as_deref().filter(|s| !s.is_empty()) {
        cfg.save_password = true;
        let vault = SecretVault::new(&data_dir);
        vault.set_master_password(vault_master, None).unwrap();
        vault
            .set_secret(&cfg.id, CredentialKind::DbPassword, pw)
            .unwrap();
    }
    store.upsert_connection(cfg).unwrap();

    let run_cli = |args: &[&str]| {
        let mut cmd = Command::new(navidog_bin());
        cmd.env("NAVIDOG_DATA_DIR", &data_dir).args(args);
        if parsed.password.as_deref().is_some_and(|s| !s.is_empty()) {
            cmd.env("NAVIDOG_MASTER_PASSWORD", vault_master);
        }
        cmd.output().unwrap()
    };

    // 1. connections test
    let out = run_cli(&["connections", "test", "live-redis", "--json"]);
    assert!(
        out.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let test_res: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(test_res["ok"], true);

    // 2. Read-only PING works under default policy
    let out = run_cli(&["query", "live-redis", "PING", "--json"]);
    assert!(
        out.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&out.stderr)
    );

    // 3. Write blocked under default read-only policy
    let out = run_cli(&["query", "live-redis", "SET cli:live:k1 hello", "--json"]);
    assert!(
        !out.status.success(),
        "write should be blocked by default policy"
    );

    // 4. Raise policy to Write, allow --allow-writes, verify SET -> GET -> DEL round-trip
    let mut policy = McpPolicy::default();
    policy.global_permission = McpPermissionLevel::Write;
    store.save_mcp_policy(&policy).unwrap();

    let out = run_cli(&[
        "query",
        "live-redis",
        "SET cli:live:k1 hello",
        "--allow-writes",
        "--json",
    ]);
    assert!(
        out.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&out.stderr)
    );

    let out = run_cli(&["query", "live-redis", "GET cli:live:k1", "--json"]);
    assert!(
        out.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let get_out = String::from_utf8_lossy(&out.stdout);
    assert!(
        get_out.contains("hello"),
        "expected GET output to contain hello, got {get_out}"
    );

    // Destructive FLUSHDB still blocked under Write policy even with --allow-writes
    let out = run_cli(&["query", "live-redis", "FLUSHDB", "--allow-writes", "--json"]);
    assert!(
        !out.status.success(),
        "FLUSHDB must be blocked under Write policy"
    );

    // Raise policy to Full and cleanup key with --allow-writes --allow-dangerous-sql
    policy.global_permission = McpPermissionLevel::Full;
    store.save_mcp_policy(&policy).unwrap();

    let out = run_cli(&[
        "query",
        "live-redis",
        "DEL cli:live:k1",
        "--allow-writes",
        "--allow-dangerous-sql",
        "--json",
    ]);
    assert!(
        out.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&out.stderr)
    );

    let _ = fs::remove_dir_all(data_dir);
}

#[test]
fn cli_rejects_missing_connection_and_write_sql_without_allow_writes() {
    let data_dir = temp_dir("navidog-cli-errors");
    let db_path = data_dir.join("guard.sqlite");

    let mut conn = ConnectionConfig::new("GuardDB", Dialect::Sqlite);
    conn.sqlite_path = Some(db_path.to_string_lossy().into_owned());
    let store = ConfigStore::new(&data_dir);
    store.upsert_connection(conn).unwrap();

    // Missing connection must exit non-zero with structured JSON error
    let missing = Command::new(navidog_bin())
        .env("NAVIDOG_DATA_DIR", &data_dir)
        .args([
            "query",
            "--connection",
            "no-such-conn",
            "--sql",
            "SELECT 1",
            "--json",
        ])
        .output()
        .unwrap();
    assert!(!missing.status.success());
    let err_json: Value = serde_json::from_slice(&missing.stderr).unwrap();
    assert!(err_json["error"]["code"].is_string());

    // Write SQL without --allow-writes must be rejected
    let blocked_write = Command::new(navidog_bin())
        .env("NAVIDOG_DATA_DIR", &data_dir)
        .args([
            "query",
            "--connection",
            "GuardDB",
            "--sql",
            "CREATE TABLE blocked (id INTEGER)",
            "--json",
        ])
        .output()
        .unwrap();
    assert!(!blocked_write.status.success());

    let _ = fs::remove_dir_all(data_dir);
}
