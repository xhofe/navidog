# Navidog CLI

`navidog` is a standalone Rust command-line binary built on Navidog's pure-Rust database drivers (`MySQL`, `MariaDB`, `PostgreSQL`, `SQLite`, and `Redis`). It shares the same connection store (`connections.json`), encrypted secret vault (`secrets.enc.json`), and central permission policy (`mcp.json`) as Navidog Desktop and the Navidog MCP Server.

## Installation

### GitHub Releases

Download the platform archive (`navidog-cli-<version>-<platform>.tar.gz` or `.zip`) from GitHub Releases, verify it against `CLI-SHA256SUMS`, extract it, and place `navidog` on your `PATH`.

```bash
tar -xzf navidog-cli-<version>-macos-aarch64.tar.gz
chmod +x navidog
./navidog --version
```

### Build from Source

```bash
cargo build --release -p navidog-cli
./target/release/navidog --version
```

## Built-in Agent Skill

`navidog` bundles an offline Agent Skill for Codex, Claude Code, and other shell-capable AI coding agents:

```bash
navidog agent setup
navidog agent status --json
```

By default it installs to `~/.agents/skills/navidog/SKILL.md`. Use `--skills-dir <path>` to target a custom skill root, or `--force` to overwrite locally modified files. Symlinked targets are rejected with `SKILL_PATH_UNSAFE`.

## Commands

```bash
navidog doctor [--json]
navidog capabilities [--json]
navidog policy [--connection <name|id>] [--database <db>] [--json]

navidog connections list [--json | --format table|json|csv]
navidog connections test <conn> [--json]

navidog schema list <conn> [--database <db>] [--schema <schema>] [--format table|json|csv] [--json]
navidog schema describe <conn> <table> [--database <db>] [--schema <schema>] [--format table|json|csv] [--json]
navidog schema ddl <conn> <table> [--database <db>] [--schema <schema>] [--json]

navidog query [conn] <sql> [--database <db>] [--limit 50] [--timeout 10s] [--format table|json|csv] [--json]
navidog query [conn] --file ./query.sql [--json]

navidog context [conn] [--database <db>] [--schema <schema>] [--tables users,orders] [--json]

navidog mcp
navidog mcp --http 127.0.0.1:5277
```

## Default Connection & Data Directory

- `NAVIDOG_DATA_DIR` (or `--data-dir <path>`): overrides the default Navidog application data directory.
- `NAVIDOG_CONNECTION`: sets the default connection name/ID so `navidog query` and `navidog context` can omit the connection argument.
- `NAVIDOG_MASTER_PASSWORD`: unlocks a Master-Password-protected `secrets.enc.json` vault non-interactively. When omitted in an interactive terminal, CLI commands prompt securely without echo; non-interactive calls return `VAULT_LOCKED`.

## Query Safety & Central Policy Ceiling

`navidog query` is **read-only by default** and shares the same central policy (`mcp.json`) and connection guards as MCP:

- Non-destructive DML writes require `--allow-writes`.
- DDL and destructive statements (`DROP`, `TRUNCATE`, unfiltered `UPDATE`/`DELETE`, etc.) require both `--allow-writes` and `--allow-dangerous-sql`.
- CLI flags **never expand** saved policy: `mcp.json` effective permission (`database -> connection -> global`), `ConnectionConfig.readOnly`, and `ConnectionConfig.isProduction` form hard ceilings. Production connections reject writes and DDL unconditionally.
- Explicit transaction statements (`BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT`) are blocked in CLI; use Navidog MCP stateful sessions or Navidog Desktop instead.
- If SQL starts with a leading dash (`-- comment`), pass `--` before the SQL string:

```bash
navidog query local --json -- "-- leading comment
SELECT 1"
```

## Output Formats & Stable Error Codes

Use `--json` (or `--format json`) for machine-readable output, or `--format csv` for piping into other tools. On error, `--json` writes `{ "error": { "code": "...", "message": "..." } }` to stderr and exits non-zero.

Stable error codes:
- `UNKNOWN_OPTION`, `INVALID_OPTION`, `INVALID_ARGUMENT`
- `CONNECTION_STORE_ERROR`, `CONNECTION_NOT_FOUND`, `VAULT_LOCKED`
- `SQL_BLOCKED`, `DATABASE_OUT_OF_SCOPE`, `TIMEOUT`
- `HOME_NOT_FOUND`, `SKILL_MODIFIED`, `SKILL_PATH_UNSAFE`, `SKILL_READ_FAILED`, `SKILL_WRITE_FAILED`
- `ERROR`
