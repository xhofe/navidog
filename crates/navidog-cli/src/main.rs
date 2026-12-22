mod agent_skill;
mod output;

use std::fs;
use std::io::IsTerminal;
use std::path::PathBuf;
use std::process::ExitCode;
use std::time::Duration;

use clap::error::ErrorKind;
use clap::{Args, Parser, Subcommand};
use navidog_core::{McpHttpConfig, app_data_root};
use navidog_mcp::{
    AppResult, CliWriteFlags, McpAppError, McpRuntime, ensure_http_token, serve_http_blocking,
    serve_stdio,
};
use serde_json::{Value, json};

use crate::output::{OutputFormat, emit_error, json_cell_to_string, print_csv, print_json, print_table};

pub(crate) const CLI_VERSION: &str = match option_env!("NAVIDOG_RELEASE_VERSION") {
    Some(v) if !v.is_empty() => v,
    _ => env!("CARGO_PKG_VERSION"),
};

#[derive(Debug, Parser)]
#[command(
    name = "navidog",
    version = CLI_VERSION,
    about = "Navidog CLI and MCP Server for MySQL, MariaDB, PostgreSQL, and SQLite"
)]
struct Cli {
    /// Override Navidog data directory (defaults to NAVIDOG_DATA_DIR or OS data dir)
    #[arg(long, global = true, env = "NAVIDOG_DATA_DIR")]
    data_dir: Option<PathBuf>,

    #[command(subcommand)]
    command: Commands,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// Diagnose local data paths, config files, vault status, and compiled drivers
    Doctor {
        #[arg(long)]
        json: bool,
    },
    /// Show supported database dialects and native direct-query capabilities
    Capabilities {
        #[arg(long)]
        json: bool,
    },
    /// Inspect effective central permission policy (mcp.json) and guards
    Policy {
        /// Optional connection name or ID
        #[arg(long)]
        connection: Option<String>,
        /// Optional database name
        #[arg(long)]
        database: Option<String>,
        #[arg(long)]
        json: bool,
    },
    /// Inspect or test saved database connections
    Connections {
        #[command(subcommand)]
        action: ConnectionAction,
    },
    /// Inspect tables, columns, and DDL for a connection
    Schema {
        #[command(subcommand)]
        action: SchemaAction,
    },
    /// Execute SQL against a connection (read-only by default, governed by central policy)
    Query(QueryArgs),
    /// Build compact AI-friendly schema context for a connection
    Context(ContextArgs),
    /// Manage the built-in Navidog CLI Agent Skill for Codex, Claude Code, and shell agents
    Agent {
        #[command(subcommand)]
        action: AgentAction,
    },
    /// Run the Navidog MCP Server (stdio by default, or Streamable HTTP with --http)
    Mcp(McpArgs),
}

#[derive(Debug, Subcommand)]
enum ConnectionAction {
    /// List visible saved connections
    List {
        #[arg(long)]
        json: bool,
        #[arg(long, value_enum)]
        format: Option<OutputFormat>,
    },
    /// Test connectivity to a saved connection
    Test {
        /// Connection name or ID
        connection: String,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Debug, Subcommand)]
enum SchemaAction {
    /// List tables and views in a connection
    List {
        connection: String,
        #[arg(long)]
        database: Option<String>,
        #[arg(long)]
        schema: Option<String>,
        #[arg(long)]
        json: bool,
        #[arg(long, value_enum)]
        format: Option<OutputFormat>,
    },
    /// Describe columns, keys, and indexes of a table
    Describe {
        connection: String,
        table: String,
        #[arg(long)]
        database: Option<String>,
        #[arg(long)]
        schema: Option<String>,
        #[arg(long)]
        json: bool,
        #[arg(long, value_enum)]
        format: Option<OutputFormat>,
    },
    /// Print CREATE TABLE / CREATE VIEW DDL for a table
    Ddl {
        connection: String,
        table: String,
        #[arg(long)]
        database: Option<String>,
        #[arg(long)]
        schema: Option<String>,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Debug, Args)]
struct QueryArgs {
    /// Connection name/ID and SQL string (omit connection when NAVIDOG_CONNECTION is set)
    #[arg(value_name = "ARGS")]
    positional: Vec<String>,

    /// Read SQL from a file instead of positional argument
    #[arg(long)]
    file: Option<PathBuf>,

    /// Override target database name
    #[arg(long)]
    database: Option<String>,

    /// Maximum rows returned per result set
    #[arg(long)]
    limit: Option<usize>,

    /// Query timeout (supports ms, s, m, e.g. 500ms, 10s, 1m)
    #[arg(long)]
    timeout: Option<String>,

    /// Opt in to non-destructive DML writes (subject to central policy and connection guards)
    #[arg(long)]
    allow_writes: bool,

    /// Opt in to DDL and destructive SQL (requires --allow-writes and Full central policy)
    #[arg(long)]
    allow_dangerous_sql: bool,

    /// Output JSON
    #[arg(long)]
    json: bool,

    /// Output format (table, json, csv)
    #[arg(long, value_enum)]
    format: Option<OutputFormat>,
}

#[derive(Debug, Args)]
struct ContextArgs {
    /// Connection name or ID (optional when NAVIDOG_CONNECTION is set)
    connection: Option<String>,

    /// Override target database name
    #[arg(long)]
    database: Option<String>,

    /// Optional schema name (e.g. public)
    #[arg(long)]
    schema: Option<String>,

    /// Comma-separated list of table names to include
    #[arg(long, value_delimiter = ',')]
    tables: Option<Vec<String>>,

    #[arg(long)]
    json: bool,
}

#[derive(Debug, Subcommand)]
enum AgentAction {
    /// Install or upgrade the built-in Navidog CLI Agent Skill
    Setup {
        /// Custom skills root directory (defaults to ~/.agents/skills)
        #[arg(long)]
        skills_dir: Option<PathBuf>,
        /// Overwrite locally modified or unmanaged skill files
        #[arg(long)]
        force: bool,
        #[arg(long)]
        json: bool,
    },
    /// Inspect installation status of the built-in Agent Skill
    Status {
        /// Custom skills root directory (defaults to ~/.agents/skills)
        #[arg(long)]
        skills_dir: Option<PathBuf>,
        #[arg(long)]
        json: bool,
    },
}

#[derive(Debug, Args)]
struct McpArgs {
    /// Serve stateless Streamable HTTP instead of stdio (optional bind address, e.g. 127.0.0.1:5277)
    #[arg(long, num_args = 0..=1, default_missing_value = "default")]
    http: Option<String>,

    /// Override HTTP port when --http is enabled
    #[arg(long)]
    port: Option<u16>,

    /// Override HTTP route path (defaults to /mcp)
    #[arg(long)]
    path: Option<String>,

    /// Explicit Bearer Token for HTTP mode (defaults to NAVIDOG_MCP_HTTP_TOKEN or vault token)
    #[arg(long, env = "NAVIDOG_MCP_HTTP_TOKEN")]
    token: Option<String>,

    /// Read HTTP Bearer Token from file (mutually exclusive with --token)
    #[arg(long, env = "NAVIDOG_MCP_HTTP_TOKEN_FILE")]
    token_file: Option<PathBuf>,

    /// Allow binding to non-loopback network interfaces (requires --allowed-hosts)
    #[arg(long)]
    allow_remote: bool,

    /// Allowed HTTP Host header authorities (comma-separated)
    #[arg(long, value_delimiter = ',', env = "NAVIDOG_MCP_ALLOWED_HOSTS")]
    allowed_hosts: Vec<String>,

    /// Allowed HTTP Origin headers for browser clients (comma-separated)
    #[arg(long, value_delimiter = ',', env = "NAVIDOG_MCP_ALLOWED_ORIGINS")]
    allowed_origins: Vec<String>,
}

fn wants_json_from_raw_args() -> bool {
    let args: Vec<String> = std::env::args().collect();
    for (i, arg) in args.iter().enumerate() {
        if arg == "--json" || arg == "--format=json" {
            return true;
        }
        if arg == "--format" && args.get(i + 1).map(String::as_str) == Some("json") {
            return true;
        }
    }
    false
}

fn map_clap_error(err: &clap::Error) -> McpAppError {
    let code = match err.kind() {
        ErrorKind::UnknownArgument => "UNKNOWN_OPTION",
        ErrorKind::InvalidValue
        | ErrorKind::ValueValidation
        | ErrorKind::NoEquals
        | ErrorKind::TooFewValues => "INVALID_OPTION",
        _ => "INVALID_ARGUMENT",
    };
    McpAppError::new(code, err.to_string().trim())
}

fn maybe_unlock_vault_interactive(runtime: &McpRuntime) -> AppResult<()> {
    let status = runtime
        .vault()
        .status()
        .map_err(|e| McpAppError::connection_store(format!("failed to read vault status: {e}")))?;
    if !status.locked {
        return Ok(());
    }
    if let Ok(pw) = std::env::var("NAVIDOG_MASTER_PASSWORD") {
        if !pw.is_empty() {
            runtime.vault().unlock_master(&pw).map_err(|e| {
                McpAppError::new(
                    "VAULT_LOCKED",
                    format!("failed to unlock vault with NAVIDOG_MASTER_PASSWORD: {e}"),
                )
            })?;
            return Ok(());
        }
    }
    if std::io::stdin().is_terminal() {
        let pw = rpassword::prompt_password("Navidog master password: ").map_err(|e| {
            McpAppError::new("VAULT_LOCKED", format!("failed to read master password: {e}"))
        })?;
        runtime.vault().unlock_master(&pw).map_err(|e| {
            McpAppError::new("VAULT_LOCKED", format!("invalid master password: {e}"))
        })?;
    }
    Ok(())
}

fn default_connection_env() -> Option<String> {
    std::env::var("NAVIDOG_CONNECTION")
        .ok()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
}

fn resolve_query_inputs(args: &QueryArgs) -> AppResult<(String, String)> {
    let env_conn = default_connection_env();

    if let Some(ref file_path) = args.file {
        let conn = match args.positional.as_slice() {
            [] => env_conn.ok_or_else(|| {
                McpAppError::invalid_argument(
                    "connection argument is required (or set NAVIDOG_CONNECTION)",
                )
            })?,
            [c] => c.clone(),
            _ => {
                return Err(McpAppError::invalid_argument(
                    "cannot pass both positional SQL and --file",
                ));
            }
        };
        let sql = fs::read_to_string(file_path).map_err(|e| {
            McpAppError::new(
                "INVALID_OPTION",
                format!("failed to read SQL file '{}': {e}", file_path.display()),
            )
        })?;
        return Ok((conn, sql));
    }

    match args.positional.as_slice() {
        [conn, sql] => Ok((conn.clone(), sql.clone())),
        [sql] => {
            let conn = env_conn.ok_or_else(|| {
                McpAppError::invalid_argument(
                    "missing connection name/ID (pass `<connection> <sql>` or set NAVIDOG_CONNECTION)",
                )
            })?;
            Ok((conn, sql.clone()))
        }
        [] => Err(McpAppError::invalid_argument(
            "missing SQL query (pass `<connection> <sql>` or `--file <path>`)",
        )),
        _ => Err(McpAppError::invalid_argument(
            "too many positional arguments for `navidog query`",
        )),
    }
}

fn parse_timeout_option(raw: Option<&str>) -> AppResult<Option<Duration>> {
    let Some(text) = raw else {
        return Ok(None);
    };
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err(McpAppError::new("INVALID_OPTION", "--timeout cannot be empty"));
    }
    let dur = humantime::parse_duration(trimmed).map_err(|e| {
        McpAppError::new(
            "INVALID_OPTION",
            format!("invalid --timeout value '{trimmed}': {e} (examples: 500ms, 10s, 1m)"),
        )
    })?;
    if dur.is_zero() {
        return Err(McpAppError::new(
            "INVALID_OPTION",
            "--timeout must be greater than zero",
        ));
    }
    Ok(Some(dur))
}

async fn run(cli: Cli) -> AppResult<()> {
    let data_root = cli.data_dir.unwrap_or_else(app_data_root);
    let runtime = McpRuntime::new(&data_root);

    match cli.command {
        Commands::Doctor { json } => {
            let store = runtime.config_store();
            let connections_path = data_root.join("connections.json");
            let mcp_path = data_root.join("mcp.json");
            let connections_res = store.load_connections();
            let policy_res = store.load_mcp_policy();
            let vault_res = runtime.vault().status();

            let report = json!({
                "version": CLI_VERSION,
                "dataDir": data_root.display().to_string(),
                "dataDirExists": data_root.exists(),
                "connectionsStore": {
                    "path": connections_path.display().to_string(),
                    "exists": connections_path.exists(),
                    "ok": connections_res.is_ok(),
                    "count": connections_res.as_ref().map(|v| v.len()).unwrap_or(0),
                    "error": connections_res.err().map(|e| e.to_string()),
                },
                "mcpPolicy": {
                    "path": mcp_path.display().to_string(),
                    "exists": mcp_path.exists(),
                    "ok": policy_res.is_ok(),
                    "globalPermission": policy_res.as_ref().ok().map(|p| p.global_permission),
                    "connectionAccess": policy_res.as_ref().ok().map(|p| p.connection_access),
                    "httpEnabled": policy_res.as_ref().ok().map(|p| p.http.enabled),
                    "error": policy_res.err().map(|e| e.to_string()),
                },
                "vault": match vault_res {
                    Ok(v) => json!({ "ok": true, "mode": v.mode, "locked": v.locked, "secretCount": v.secret_count }),
                    Err(e) => json!({ "ok": false, "error": e.to_string() }),
                },
                "drivers": ["mysql", "mariadb", "postgres", "sqlite", "redis"],
            });

            if json {
                print_json(&report)?;
            } else {
                println!("Navidog CLI v{CLI_VERSION}");
                println!("Data dir:         {}", data_root.display());
                if report["connectionsStore"]["ok"] == true {
                    println!("Connections:      {} (ok)", report["connectionsStore"]["count"]);
                } else {
                    println!(
                        "Connections:      error ({})",
                        report["connectionsStore"]["error"]
                            .as_str()
                            .unwrap_or("unreadable")
                    );
                }
                if report["mcpPolicy"]["ok"] == true {
                    println!(
                        "MCP policy:       global={}, access={}",
                        report["mcpPolicy"]["globalPermission"]
                            .as_str()
                            .unwrap_or("read-only"),
                        report["mcpPolicy"]["connectionAccess"]
                            .as_str()
                            .unwrap_or("all")
                    );
                } else {
                    println!(
                        "MCP policy:       error ({})",
                        report["mcpPolicy"]["error"]
                            .as_str()
                            .unwrap_or("unreadable")
                    );
                }
                if report["vault"]["ok"] == true {
                    println!(
                        "Vault:            mode={}, locked={}, secrets={}",
                        report["vault"]["mode"].as_str().unwrap_or("unknown"),
                        report["vault"]["locked"],
                        report["vault"]["secretCount"]
                    );
                } else {
                    println!(
                        "Vault:            error ({})",
                        report["vault"]["error"].as_str().unwrap_or("unreadable")
                    );
                }
                println!("Native drivers:   mysql, mariadb, postgres, sqlite, redis");
            }
            Ok(())
        }

        Commands::Capabilities { json } => {
            let payload = json!({
                "version": CLI_VERSION,
                "nativeDirectDialects": [
                    { "dialect": "mysql", "displayName": "MySQL", "transactions": true, "sshTunnel": true, "ssl": true },
                    { "dialect": "mariadb", "displayName": "MariaDB", "transactions": true, "sshTunnel": true, "ssl": true },
                    { "dialect": "postgres", "displayName": "PostgreSQL", "transactions": true, "sshTunnel": true, "ssl": true },
                    { "dialect": "sqlite", "displayName": "SQLite", "transactions": true, "sshTunnel": false, "ssl": false },
                    { "dialect": "redis", "displayName": "Redis", "transactions": false, "sshTunnel": true, "ssl": true }
                ],
                "mcp": {
                    "transports": ["stdio", "streamable-http"],
                    "resources": true,
                    "statefulSessions": true,
                    "toolCount": navidog_mcp::builtin_tool_catalog().len(),
                }
            });
            if json {
                print_json(&payload)?;
            } else {
                let headers = vec![
                    "Dialect".into(),
                    "Direct Query".into(),
                    "Transactions".into(),
                    "SSH / SSL".into(),
                ];
                let rows = vec![
                    vec!["MySQL".into(), "native".into(), "yes".into(), "yes / yes".into()],
                    vec!["MariaDB".into(), "native".into(), "yes".into(), "yes / yes".into()],
                    vec!["PostgreSQL".into(), "native".into(), "yes".into(), "yes / yes".into()],
                    vec!["SQLite".into(), "native".into(), "yes".into(), "n/a".into()],
                    vec!["Redis".into(), "native".into(), "no".into(), "yes / yes".into()],
                ];
                print_table(&headers, &rows);
                println!(
                    "MCP: stdio + streamable-http ({} tools, resources, stateful sessions)",
                    navidog_mcp::builtin_tool_catalog().len()
                );
            }
            Ok(())
        }

        Commands::Policy {
            connection,
            database,
            json,
        } => {
            let info = runtime.cli_inspect_policy(connection.as_deref(), database.as_deref())?;
            if json {
                print_json(&info)?;
            } else {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&info).unwrap_or_else(|_| info.to_string())
                );
            }
            Ok(())
        }

        Commands::Connections { action } => match action {
            ConnectionAction::List { json, format } => {
                let fmt = OutputFormat::resolve(json, format);
                let items = runtime.cli_list_connections()?;
                match fmt {
                    OutputFormat::Json => print_json(&json!({ "connections": items }))?,
                    OutputFormat::Table | OutputFormat::Csv => {
                        let headers = vec![
                            "Name".into(),
                            "Dialect".into(),
                            "Endpoint".into(),
                            "Database".into(),
                            "Permission".into(),
                            "Guards".into(),
                        ];
                        let rows: Vec<Vec<String>> = items
                            .iter()
                            .map(|c| {
                                let endpoint = if c.dialect.is_file_based() {
                                    c.sqlite_path.clone().unwrap_or_default()
                                } else {
                                    format!("{}:{}", c.host, c.port)
                                };
                                let mut guards = Vec::new();
                                if c.read_only {
                                    guards.push("read-only");
                                }
                                if c.is_production {
                                    guards.push("production");
                                }
                                vec![
                                    c.name.clone(),
                                    c.dialect.display_name().to_owned(),
                                    endpoint,
                                    c.database.clone().unwrap_or_default(),
                                    c.effective_permission.level.as_str().to_owned(),
                                    guards.join(","),
                                ]
                            })
                            .collect();
                        if fmt == OutputFormat::Csv {
                            print_csv(&headers, &rows)?;
                        } else {
                            print_table(&headers, &rows);
                        }
                    }
                }
                Ok(())
            }
            ConnectionAction::Test { connection, json } => {
                maybe_unlock_vault_interactive(&runtime)?;
                let res = runtime.cli_test_connection(&connection).await?;
                if json {
                    print_json(&res)?;
                } else {
                    println!(
                        "OK: {} ({}) - {}",
                        res["connectionName"].as_str().unwrap_or(&connection),
                        res["dialect"].as_str().unwrap_or(""),
                        res["serverVersion"].as_str().unwrap_or("")
                    );
                }
                Ok(())
            }
        },

        Commands::Schema { action } => match action {
            SchemaAction::List {
                connection,
                database,
                schema,
                json,
                format,
            } => {
                maybe_unlock_vault_interactive(&runtime)?;
                let fmt = OutputFormat::resolve(json, format);
                let data = runtime
                    .cli_list_tables(&connection, database.as_deref(), schema.as_deref())
                    .await?;
                match fmt {
                    OutputFormat::Json => print_json(&data)?,
                    OutputFormat::Table | OutputFormat::Csv => {
                        let headers = vec!["Kind".into(), "Name".into(), "Schema".into()];
                        let mut rows = Vec::new();
                        for (kind, key) in [("table", "tables"), ("view", "views")] {
                            if let Some(arr) = data[key].as_array() {
                                for item in arr {
                                    rows.push(vec![
                                        kind.to_owned(),
                                        item["name"].as_str().unwrap_or("").to_owned(),
                                        item["schema"].as_str().unwrap_or("").to_owned(),
                                    ]);
                                }
                            }
                        }
                        if fmt == OutputFormat::Csv {
                            print_csv(&headers, &rows)?;
                        } else {
                            print_table(&headers, &rows);
                        }
                    }
                }
                Ok(())
            }
            SchemaAction::Describe {
                connection,
                table,
                database,
                schema,
                json,
                format,
            } => {
                maybe_unlock_vault_interactive(&runtime)?;
                let fmt = OutputFormat::resolve(json, format);
                let meta = runtime
                    .cli_describe_table(&connection, &table, database.as_deref(), schema.as_deref())
                    .await?;
                match fmt {
                    OutputFormat::Json => print_json(&meta)?,
                    OutputFormat::Table | OutputFormat::Csv => {
                        let headers = vec![
                            "Column".into(),
                            "Type".into(),
                            "Nullable".into(),
                            "PK".into(),
                            "Default".into(),
                        ];
                        let rows: Vec<Vec<String>> = meta
                            .columns
                            .iter()
                            .map(|c| {
                                vec![
                                    c.name.clone(),
                                    c.data_type.clone(),
                                    if c.nullable { "YES" } else { "NO" }.to_owned(),
                                    if c.primary_key { "YES" } else { "" }.to_owned(),
                                    c.default_value.clone().unwrap_or_default(),
                                ]
                            })
                            .collect();
                        if fmt == OutputFormat::Csv {
                            print_csv(&headers, &rows)?;
                        } else {
                            print_table(&headers, &rows);
                        }
                    }
                }
                Ok(())
            }
            SchemaAction::Ddl {
                connection,
                table,
                database,
                schema,
                json,
            } => {
                maybe_unlock_vault_interactive(&runtime)?;
                let ddl = runtime
                    .cli_get_table_ddl(&connection, &table, database.as_deref(), schema.as_deref())
                    .await?;
                if json {
                    print_json(&json!({ "table": table, "ddl": ddl }))?;
                } else {
                    println!("{ddl}");
                }
                Ok(())
            }
        },

        Commands::Query(args) => {
            maybe_unlock_vault_interactive(&runtime)?;
            let fmt = OutputFormat::resolve(args.json, args.format);
            let (conn, sql) = resolve_query_inputs(&args)?;
            let timeout = parse_timeout_option(args.timeout.as_deref())?;
            let flags = CliWriteFlags {
                allow_writes: args.allow_writes,
                allow_dangerous_sql: args.allow_dangerous_sql,
            };

            let data = runtime
                .cli_query(
                    &conn,
                    &sql,
                    args.database.as_deref(),
                    args.limit,
                    timeout,
                    flags,
                    fmt == OutputFormat::Csv,
                )
                .await?;

            match fmt {
                OutputFormat::Json => print_json(&data)?,
                OutputFormat::Table | OutputFormat::Csv => {
                    let results = data["results"].as_array().cloned().unwrap_or_default();
                    if fmt == OutputFormat::Csv {
                        let tabular_count = results
                            .iter()
                            .filter(|rs| {
                                rs["columns"]
                                    .as_array()
                                    .is_some_and(|cols| !cols.is_empty())
                            })
                            .count();
                        if tabular_count > 1 {
                            return Err(McpAppError::invalid_argument(
                                "CSV output only supports a single tabular result set; use --json or --format table for multi-statement queries",
                            ));
                        }
                    }
                    for (idx, rs) in results.iter().enumerate() {
                        if results.len() > 1 && fmt == OutputFormat::Table {
                            println!("--- Result #{} ---", idx + 1);
                        }
                        let col_specs: Vec<(String, String)> = rs["columns"]
                            .as_array()
                            .map(|cols| {
                                cols.iter()
                                    .map(|c| {
                                        let name = c["name"].as_str().unwrap_or("").to_owned();
                                        let key = c["key"]
                                            .as_str()
                                            .map(str::to_owned)
                                            .unwrap_or_else(|| name.clone());
                                        (name, key)
                                    })
                                    .collect()
                            })
                            .unwrap_or_default();
                        let headers: Vec<String> =
                            col_specs.iter().map(|(name, _)| name.clone()).collect();
                        if headers.is_empty() {
                            if fmt == OutputFormat::Table {
                                println!(
                                    "{} (affected rows: {})",
                                    rs["message"].as_str().unwrap_or("OK"),
                                    rs["affectedRows"].as_u64().unwrap_or(0)
                                );
                            }
                            continue;
                        }
                        let rows: Vec<Vec<String>> = rs["rows"]
                            .as_array()
                            .map(|arr| {
                                arr.iter()
                                    .map(|obj| {
                                        col_specs
                                            .iter()
                                            .map(|(_, key)| {
                                                let val = obj.get(key).unwrap_or(&Value::Null);
                                                json_cell_to_string(val)
                                            })
                                            .collect()
                                    })
                                    .collect()
                            })
                            .unwrap_or_default();
                        if fmt == OutputFormat::Csv {
                            print_csv(&headers, &rows)?;
                        } else {
                            print_table(&headers, &rows);
                            if rs["truncated"] == true {
                                println!(
                                    "(showing {} of {} rows)",
                                    rs["rowCount"], rs["totalRows"]
                                );
                            }
                        }
                    }
                }
            }
            Ok(())
        }

        Commands::Context(args) => {
            maybe_unlock_vault_interactive(&runtime)?;
            let conn = args
                .connection
                .or_else(default_connection_env)
                .ok_or_else(|| {
                    McpAppError::invalid_argument(
                        "connection argument is required (or set NAVIDOG_CONNECTION)",
                    )
                })?;
            let data = runtime
                .cli_build_context(&conn, args.database.as_deref(), args.schema.as_deref(), args.tables)
                .await?;
            if args.json {
                print_json(&data)?;
            } else {
                println!("{}", data["context"].as_str().unwrap_or(""));
            }
            Ok(())
        }

        Commands::Agent { action } => match action {
            AgentAction::Setup {
                skills_dir,
                force,
                json,
            } => {
                let st = agent_skill::setup(skills_dir.as_deref(), force)?;
                if json {
                    print_json(&st)?;
                } else {
                    println!(
                        "Installed Navidog Agent Skill v{} at {}",
                        st.cli_version, st.skill_file
                    );
                }
                Ok(())
            }
            AgentAction::Status { skills_dir, json } => {
                let st = agent_skill::status(skills_dir.as_deref())?;
                if json {
                    print_json(&st)?;
                } else if !st.installed {
                    println!("Not installed (target: {})", st.skill_file);
                } else if st.up_to_date {
                    println!(
                        "Installed and up to date (v{}) at {}",
                        st.installed_version.as_deref().unwrap_or(&st.cli_version),
                        st.skill_file
                    );
                } else if st.modified {
                    println!(
                        "Installed at {} (locally modified or unmanaged; use --force to overwrite)",
                        st.skill_file
                    );
                } else {
                    println!(
                        "Outdated (installed {}, CLI {}) at {}; run `navidog agent setup` to update",
                        st.installed_version.as_deref().unwrap_or("unknown"),
                        st.cli_version,
                        st.skill_file
                    );
                }
                Ok(())
            }
        },

        Commands::Mcp(args) => {
            if let Some(http_target) = args.http {
                let mut cfg: McpHttpConfig = runtime
                    .config_store()
                    .load_mcp_policy()
                    .map_err(|e| {
                        McpAppError::connection_store(format!("failed to load mcp.json: {e}"))
                    })?
                    .http;
                cfg.enabled = true;
                if http_target != "default" {
                    if let Ok(sock) = http_target.parse::<std::net::SocketAddr>() {
                        cfg.bind_host = sock.ip().to_string();
                        cfg.port = sock.port();
                    } else if let Some((h, p)) = http_target.rsplit_once(':') {
                        cfg.bind_host = h.trim_matches(|c| c == '[' || c == ']').to_owned();
                        cfg.port = p.parse::<u16>().map_err(|e| {
                            McpAppError::new(
                                "INVALID_OPTION",
                                format!("invalid port in --http '{http_target}': {e}"),
                            )
                        })?;
                    } else {
                        cfg.bind_host = http_target;
                    }
                }
                if let Some(port) = args.port {
                    cfg.port = port;
                }
                if let Some(path) = args.path {
                    cfg.path = path;
                }
                if args.allow_remote {
                    cfg.allow_remote = true;
                }
                if !args.allowed_hosts.is_empty() {
                    cfg.allowed_hosts = args.allowed_hosts;
                }
                if !args.allowed_origins.is_empty() {
                    cfg.allowed_origins = args.allowed_origins;
                }

                if args.token.is_some() && args.token_file.is_some() {
                    return Err(McpAppError::new(
                        "INVALID_OPTION",
                        "--token and --token-file cannot be set simultaneously",
                    ));
                }

                let token = if let Some(tok) = args.token {
                    tok
                } else if let Some(path) = args.token_file {
                    fs::read_to_string(&path)
                        .map_err(|e| {
                            McpAppError::new(
                                "INVALID_OPTION",
                                format!("failed to read token file '{}': {e}", path.display()),
                            )
                        })?
                        .trim()
                        .to_owned()
                } else {
                    maybe_unlock_vault_interactive(&runtime)?;
                    ensure_http_token(runtime.vault())?
                };

                if token.is_empty() {
                    return Err(McpAppError::new(
                        "INVALID_OPTION",
                        "HTTP Bearer token cannot be empty",
                    ));
                }

                serve_http_blocking(runtime, &cfg, token).await
            } else {
                serve_stdio(runtime)
                    .await
                    .map_err(|e| McpAppError::runtime(format!("MCP stdio server failed: {e}")))
            }
        }
    }
}

#[tokio::main]
async fn main() -> ExitCode {
    let raw_json = wants_json_from_raw_args();
    let cli = match Cli::try_parse() {
        Ok(c) => c,
        Err(err) => {
            if matches!(err.kind(), ErrorKind::DisplayHelp | ErrorKind::DisplayVersion) {
                let _ = err.print();
                return ExitCode::SUCCESS;
            }
            let mapped = map_clap_error(&err);
            emit_error(&mapped, raw_json);
            return ExitCode::from(2);
        }
    };

    match run(cli).await {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            emit_error(&err, raw_json);
            ExitCode::FAILURE
        }
    }
}
