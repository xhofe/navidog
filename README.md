<div align="center">

<img src="assets/icon.png" alt="Navidog" width="96" height="96" />

# Navidog

**A fast, native, open-source database workbench for MySQL, MariaDB, PostgreSQL, SQLite, and Redis.**

Built with pure-Rust database drivers and [Native Shell (`nsh`)](https://nsh.dev) — with a built-in AI assistant, standalone CLI, and MCP server.

[![CI](https://github.com/xhofe/navidog/actions/workflows/ci.yml/badge.svg)](https://github.com/xhofe/navidog/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/xhofe/navidog?include_prereleases&label=release)](https://github.com/xhofe/navidog/releases)
[![Nightly](https://img.shields.io/badge/nightly-builds-blue)](https://github.com/xhofe/navidog/releases/tag/nightly)
[![License](https://img.shields.io/badge/license-Apache--2.0-green)](https://www.apache.org/licenses/LICENSE-2.0)
[![Platforms](https://img.shields.io/badge/platforms-macOS%20%7C%20Linux%20%7C%20Windows-lightgrey)](#supported-databases--platforms)

[Features](#features) · [Installation](#installation) · [CLI & MCP Server](#cli--mcp-server) · [Development](#development) · [Architecture](#architecture) · [Roadmap](#roadmap)

<br />

![Navidog Workbench](https://i.ibb.co/4ZC3MB73/image.webp)

</div>

---

## Overview

Navidog brings Navicat-style database workbench ergonomics to a lightweight, native cross-platform desktop app — no Electron, fast startup, low memory footprint, and authentic macOS vibrancy and Liquid Glass styling.

Everything shares a single local foundation:

- **Navidog Desktop** — Full graphical workbench for browsing schemas, editing data in a custom Rust virtualized grid, designing tables, and running SQL.
- **`navidog` CLI** — Standalone Rust binary for querying, inspecting schemas, and scripting directly from the terminal.
- **Navidog MCP Server** — Built-in [Model Context Protocol](https://modelcontextprotocol.io) server (`stdio` & Streamable HTTP) for connecting coding agents like Claude Code, Cursor, and Codex safely to your databases.

All three surfaces share the same connection store, encrypted Secret Vault, and centralized safety policies.

---

## Supported Databases & Platforms

### Database Engines

| Engine | Core Features | Connectivity & Guards |
| :--- | :--- | :--- |
| **MySQL** | Table browser, visual designer, DDL diff, routines/triggers/events, maintenance | SSL/TLS (`rustls`), SSH tunneling (`russh`), URI import |
| **MariaDB** | Full MySQL-compatible driver with MariaDB-aware types & metadata | SSL/TLS (`rustls`), SSH tunneling (`russh`), URI import |
| **PostgreSQL** | Multi-schema navigation, enums/identity/checks/indexes, overloaded functions, DDL diff | SSL/TLS (`rustls`), SSH tunneling (`russh`), URI import |
| **SQLite** | Local file databases, safe transactional table rebuilds, `VACUUM` & `integrity_check` | Direct local access, zero external runtime dependencies |
| **Redis** | Multi-DB Prefix Tree / Flat Key Browser (`SCAN`), String/Hash/List/Set/ZSet/Stream editors, Console, Server Info & Slowlog, live Pub/Sub & Monitor | Standalone / Sentinel / Cluster, TLS (`rustls`), SSH tunneling (`russh`, Standalone only), `redis://` / `rediss://` URI import |

Connections can be organized into groups with color tags, notes, and explicit **`readOnly`** / **`isProduction`** protection flags enforced across Desktop, CLI, and MCP.

---

## Features

### High-Performance Data Grid & Table Viewer
- **Custom Rust virtualized grid** (`navidog-data-table`) built for large result sets without UI jank.
- **Spreadsheet-like selection & editing**: inline cell editing, `Cmd/Ctrl` multi-cell/row selection, drag-range selection, multi-column sorting, frozen and hideable columns, double-click auto-fit, and rectangular paste.
- **Safe staged edits**: batch cell edits, row inserts, and deletes with live SQL preview and transactional apply.
- **Flexible filtering & inspection**: pagination, hybrid SQL `WHERE` bar + visual Filter Wizard, JSON/Hex/Text value inspector, and multi-format copy (`TSV`, `CSV`, `JSON`, `INSERT` SQL).

### SQL Query Workbench
- **Dialect-aware SQL intelligence** (`navidog-sql`): syntax highlighting, formatter, statement splitter, and schema-aware completion.
- **Full execution workflow**: run current statement (`Cmd/Ctrl+R` or `Cmd/Ctrl+Enter`) or entire script (`Cmd/Ctrl+Shift+R`), inspect multi-result tabs, view `EXPLAIN` plans, and manage explicit transactions.
- **Organized SQL assets**: local `.sql` saved queries per connection/database/schema, reusable snippets, and query history.

### Visual Schema & Object Designers
- **Master-detail Table Designer**: edit columns, primary keys, indexes, foreign keys, check constraints, triggers, and table options with live DDL diff preview — including safe transactional table rebuilds for SQLite.
- **Object DDL Designers**: create and edit Views, Functions/Procedures, Triggers, Events, and Databases/Schemas.
- **Dialect-aware Maintenance**: run `ANALYZE`, `OPTIMIZE`, `CHECK`, `REPAIR`, `VACUUM`, `REINDEX`, and SQLite `integrity_check` directly from the workbench.

### Redis Workbench
- **Standalone, Sentinel, and Cluster support**: connect over TLS (`rustls`) or SSH tunnels (`russh`, Standalone only), or import `redis://` / `rediss://` URIs.
- **Non-blocking Key Browser**: switch between Namespace Prefix Tree and Flat List views, filter by glob pattern and data type, paginate via `SCAN`, edit TTLs, rename keys, and batch-delete safely.
- **6 Core Data Type Editors**: String (Plain / Pretty JSON / Hex / bounded auto-decompression for gzip, zlib, and zstd), Hash, List, Set, Sorted Set, and Stream (entries + consumer groups).
- **Diagnostics & Real-time Tools**: interactive Command Console with 4-tier safety classification, Server `INFO` & `SLOWLOG` viewer, live **Pub/Sub** (`SUBSCRIBE` / `PSUBSCRIBE` / `PUBLISH`), and live **MONITOR** stream.

### Built-in AI Assistant
- **Ask & Agent modes** right inside the workbench sidebar with `@` schema mentions and Query Workbench **Explain / Optimize / Fix** actions.
- **Multi-provider LLM support**: OpenAI, Anthropic, Google Gemini, DeepSeek, OpenRouter, Ollama, and custom OpenAI-compatible endpoints (API keys stored encrypted in Secret Vault).
- **Defense-in-depth safety**: per-connection privacy policies (`Disabled`, `MetadataOnly`, `Full`), custom per-connection rules, and a 4-tier SQL execution approval gate.

### Security & Secret Vault
- Credentials and API keys are encrypted in a local **XChaCha20-Poly1305** vault (`secrets.enc.json`), protected either by your OS keyring (`MachineKey`) or an **Argon2id** `MasterPassword`.
- Connection-level `readOnly` and `isProduction` flags act as hard safety ceilings that prevent accidental writes or DDL.

### Desktop Ergonomics
- Free-docking and split workspace tabs with unsaved-changes prompts.
- Keyboard-first workflow: `Cmd/Ctrl+K` Command Palette, `Cmd/Ctrl+P` Quick Object Switcher, `Cmd/Ctrl+1/2` sidebar/inspector toggles, `Cmd/Ctrl+Shift+A` AI panel.
- Light, Dark, and System appearance with 6 accent presets (`Blue`, `Indigo`, `Graphite`, `Emerald`, `Crimson`, `Amber`).
- Native localization for **English (`en`)** and **Simplified Chinese (`zh-CN`)**.

---

## CLI & MCP Server

Navidog ships with a standalone `navidog` CLI and an official `rmcp`-based MCP Server so both shell workflows and AI coding agents can inspect schemas and query databases under strict, centralized guardrails.

### CLI Quick Start

```bash
# List and test configured connections
navidog connections list
navidog connections test local-pg

# Inspect schemas and table DDL
navidog schema list local-pg --database app
navidog schema describe local-pg users --database app
navidog schema ddl local-pg users --database app

# Run read-only queries (table, json, or csv output)
navidog query local-pg "SELECT id, email FROM users LIMIT 20" --format json

# Install the bundled offline Agent Skill for Codex / Claude Code
navidog agent setup
```

`navidog query` is **read-only by default**. Writes require `--allow-writes`, destructive SQL requires `--allow-dangerous-sql`, and CLI flags can never override `mcp.json`, `readOnly`, or `isProduction` ceilings. See [`docs/CLI.md`](docs/CLI.md) for the complete command and error-code reference.

### MCP Server Quick Start

**Stdio transport** (Claude Code, Cursor, and generic MCP clients):

```json
{
  "mcpServers": {
    "navidog": {
      "command": "/path/to/navidog",
      "args": ["mcp"]
    }
  }
}
```

**Streamable HTTP transport**: enable it directly in **Settings → MCP & CLI → Access & HTTP** (defaults to `http://127.0.0.1:5277/mcp` with a vault-encrypted Bearer token and copy-ready snippets) or run headlessly:

```bash
navidog mcp --http 127.0.0.1:5277
```

Includes `navidog_*` tools for connections, schema discovery, read-only & policy-governed queries, `EXPLAIN`, batch scripts, stateful SQL sessions with explicit transactions, and `navidog://` MCP Resources. See [`docs/MCP.md`](docs/MCP.md) for full tool documentation and security policy configuration.

---

## Installation

> **Note:** Navidog is currently in active alpha development (`0.1.0-alpha.*`). Expect rapid iteration.

### Prebuilt Releases

Download the latest Desktop installer or standalone `navidog-cli` archive from:

- **[GitHub Releases](https://github.com/xhofe/navidog/releases)** — Versioned releases and prereleases (includes `CLI-SHA256SUMS` for CLI verification)
- **[Nightly Builds](https://github.com/xhofe/navidog/releases/tag/nightly)** — Automated builds from `main`

> Built-in auto-updater supports both **Stable** and **Nightly** channels with Ed25519-signed manifests and zstd delta patches.

For the standalone CLI on macOS / Linux:

```bash
tar -xzf navidog-cli-<version>-<platform>.tar.gz
chmod +x navidog
mv navidog /usr/local/bin/navidog
navidog --version
```

---

## Development

### Prerequisites

- **Rust** (stable toolchain, Rust Edition 2024)
- **[`nsh` CLI](https://nsh.dev)** pinned to `v0.11.1`:
  - macOS / Linux:
    ```bash
    curl -fsSL https://nsh.dev/install.sh | NSH_VERSION="v0.11.1" sh
    ```
  - Windows (PowerShell):
    ```powershell
    $env:NSH_VERSION = "v0.11.1"; irm https://nsh.dev/install.ps1 | iex
    ```
- **Linux only** (GTK4 & D-Bus headers):
  ```bash
  sudo apt-get install -y libgtk-4-dev libglib2.0-dev libdbus-1-dev pkg-config
  ```

### Run & Build

```bash
# Run Navidog Desktop in development mode (TSX hot-reload, Rust auto-restart)
nsh run

# Build the standalone navidog CLI binary
cargo build --release -p navidog-cli
```

### Checks & Tests

```bash
# Full verification suite (Rust unit tests, typecheck, headless UI tests, bundle)
cargo test --workspace
nsh check
nsh test -j 1
nsh build
```

To run live integration tests against MySQL 8.4, MariaDB 11.4, PostgreSQL 16, and Redis 7 via Docker:

```bash
docker compose up -d --wait
NAVIDOG_MYSQL_URL="mysql://navidog:navidog_password@127.0.0.1:13306/navidog_test" \
NAVIDOG_MARIADB_URL="mysql://navidog:navidog_password@127.0.0.1:13307/navidog_test" \
NAVIDOG_POSTGRES_URL="postgres://navidog:navidog_password@127.0.0.1:15432/navidog_test" \
NAVIDOG_REDIS_URL="redis://127.0.0.1:16379/0" \
cargo test --workspace -- --ignored --nocapture
docker compose down -v
```

---

## Architecture

Navidog keeps all database, SQL, schema, AI, and MCP logic in UI-free Rust crates and connects them to the TSX desktop interface through typed NSH native extensions.

```text
navidog/
├── crates/
│   ├── navidog-core        # Config, connection groups, URI parser, XChaCha20-Poly1305 vault, query store
│   ├── navidog-db          # Async driver traits, pooling, SSL/TLS, russh SSH tunnels
│   ├── navidog-mysql       # MySQL & MariaDB driver
│   ├── navidog-postgres    # PostgreSQL driver
│   ├── navidog-sqlite      # SQLite driver
│   ├── navidog-redis       # Redis driver (Standalone / Sentinel / Cluster, Pub/Sub, Monitor)
│   ├── navidog-sql         # Dialect-aware SQL lexer, splitter, formatter, completion engine
│   ├── navidog-schema      # Table draft model, DDL diff generator, safe SQLite rebuilds
│   ├── navidog-ai          # Multi-provider AI engine (genai), context builder, 4-tier approval gate
│   ├── navidog-mcp         # rmcp MCP server (stdio + Streamable HTTP), stateful sessions, policy engine
│   └── navidog-cli         # Standalone `navidog` CLI binary & bundled Agent Skill
├── ext/
│   ├── navidog-native      # Typed NSH native bridge (JsValue + ts-rs bindings)
│   └── navidog-data-table  # Custom Rust virtualized data grid view
├── src/
│   ├── components/         # Styled wrapper primitives over nsh/base
│   ├── features/           # Navigator, Table Viewer, Query Workbench, Designers, AI, Settings
│   ├── stores/             # Reactive signals (connections, workspace, settings, ai, updater)
│   └── theme/              # Semantic tokens & accent presets
├── tests/                  # Headless UI and unit tests (`nsh test -j 1`)
├── locales/                # i18n translations (en.yml, zh-CN.yml)
└── docs/                   # CLI, MCP, Design System, Roadmap, and Changelog
```

---

## Roadmap

Core workbench capabilities (Phases 1–4) plus the AI Assistant, CLI, and MCP Server are implemented. Planned areas include:

- **Security & Administration**: User, role, and privilege management for MySQL and PostgreSQL.
- **Data Transfer & Sync**: Streaming Import/Export wizards (CSV, JSON, SQL, Excel), Schema Sync, Data Sync, and SQL Dump/Restore.
- **Visual Modeling & More Engines**: Interactive ER diagram viewer/editor and additional non-relational engines (MongoDB).

See [`docs/ROADMAP.md`](docs/ROADMAP.md), [`docs/CHANGELOG.md`](docs/CHANGELOG.md), and [`docs/DESIGN.md`](docs/DESIGN.md) for details.

---

## Contributing

Contributions, bug reports, and feature discussions are welcome! Please open an [issue](https://github.com/xhofe/navidog/issues) or submit a pull request. Before opening a PR, please run the full check suite listed under [Checks & Tests](#checks--tests).

## License

Navidog is licensed under the [Apache License 2.0](https://www.apache.org/licenses/LICENSE-2.0).
