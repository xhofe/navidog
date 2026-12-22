# Navidog MCP Server

Navidog includes a Model Context Protocol (MCP) server powered by the official Rust SDK (`rmcp`), supporting both **stdio** (`navidog mcp`) and **stateless Streamable HTTP** (hosted directly from Navidog Desktop `Settings → MCP` or headlessly via `navidog mcp --http`).

## Quick Start

### 1. Stdio Transport (Claude Code / Cursor / Generic MCP Clients)

Configure your MCP client with the absolute path to `navidog` (you can copy a ready-to-paste snippet from **Navidog Desktop → Settings → MCP & CLI → Access & HTTP**):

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

### 2. Streamable HTTP Transport

#### Via Navidog Desktop
1. Open **Settings → MCP & CLI → Access & HTTP**.
2. Toggle **Enable Streamable HTTP** to start the server immediately (defaults to `http://127.0.0.1:5277/mcp`). If you edit host, port, or path, click **Save & Apply** to restart on the new address.
3. Copy the generated JSON snippet including the vault-encrypted Bearer Token.

#### Via CLI (Headless)
```bash
navidog mcp --http 127.0.0.1:5277
```

Client configuration:
```json
{
  "mcpServers": {
    "navidog": {
      "type": "http",
      "url": "http://127.0.0.1:5277/mcp",
      "headers": {
        "Authorization": "Bearer <TOKEN>"
      }
    }
  }
}
```

- Stateless endpoint: accepts `POST` only (`GET` and `DELETE` return `405 Method Not Allowed`).
- Constant-time Bearer Token verification; rotating the token in Desktop Settings invalidates the old token on the Desktop-hosted listener immediately (restart any running standalone `navidog mcp --http` process so it reloads the rotated vault token).
- Origin validation is enforced even when `allowedOrigins` is empty (requests carrying an unlisted `Origin` header are rejected; non-browser MCP clients without an `Origin` header continue to work).
- Non-loopback bindings require explicit `allowRemote: true` (`--allow-remote`) and explicit `allowedHosts` (`--allowed-hosts`). Because the built-in listener serves HTTP without TLS, keep it bound to loopback (`127.0.0.1`) or place remote deployments behind a TLS-terminating reverse proxy or encrypted tunnel (SSH / WireGuard / Tailscale) so Bearer tokens are never sent in plaintext across untrusted networks.

## Built-in MCP Tools (`navidog_*`)

### Connection Management
- `navidog_list_connections`: List visible connections (includes notes, never passwords).
- `navidog_add_connection` (`write`): Create and persist a connection (URI or structured fields).
- `navidog_update_connection` (`write`): Update credentials or metadata of an existing connection.
- `navidog_duplicate_connection` (`write`): Duplicate a connection and its saved credentials.
- `navidog_remove_connection` (`full`): Delete a connection and its stored credentials.

*(Connection mutation tools are automatically hidden and disabled whenever `NAVIDOG_MCP_SCOPE_CONNECTION_*` runtime scoping is active.)*

### Schema & Metadata
- `navidog_list_databases`
- `navidog_list_schemas`
- `navidog_list_tables`
- `navidog_describe_table`
- `navidog_get_table_ddl`
- `navidog_list_routines` (optional `routine_type`: `PROCEDURE` or `FUNCTION`)
- `navidog_get_routine_source`
- `navidog_get_schema_context` (compact AI-friendly schema summary)

### Query & Batch Execution
- `navidog_query`: Strict read-only single statement (`SELECT`, `SHOW`, `DESC`, `EXPLAIN`, `WITH`, or read-only Redis commands); blocks writes, DDL, multi-statement input, `EXPLAIN ANALYZE`, and locking reads (`FOR UPDATE` / `LOCK IN SHARE MODE`).
- `navidog_execute_query`: Policy-governed SQL or Redis command execution supporting `max_rows` (`1..=1000`, default `100`), `timeout_secs` (`1..=3600`), and optional `session_id`.
- `navidog_explain_query`: Safe dialect execution plan without executing the query (`EXPLAIN ANALYZE` blocked; timeout `1..=60s`).
- `navidog_execute_batch`: Multi-statement script execution with `continue_on_error` or atomic `use_transaction` (rejects MySQL/MariaDB DDL inside `use_transaction`, and cannot mix `use_transaction` with `session_id` or `continue_on_error`).

### Redis Inspection
- `navidog_redis_scan_keys` (`read-only`): Non-blocking cursor-paginated `SCAN` over a Redis logical database with optional glob `pattern`, `key_type` filter, and bounded `count`.
- `navidog_redis_get_key` (`read-only`): Bounded inspection of a single Redis key (metadata, TTL, encoding, memory usage, and decoded String/Hash/List/Set/ZSet/Stream preview).

### Stateful Sessions & Explicit Transactions
- `navidog_open_session`: Pin a stateful SQL session (preserves `USE`, temporary tables, session variables, and explicit transactions across calls; up to 32 concurrent sessions, idle TTL from `NAVIDOG_SESSION_IDLE_TTL_SECS`, default `1800s`).
- `navidog_begin_transaction` (`write`)
- `navidog_commit_transaction` (`write`)
- `navidog_rollback_transaction` (`read-only`, always allowed for cleanup)
- `navidog_close_session` (`read-only`, rolls back any active transaction before closing)

## MCP Resources (`navidog://`)

- `navidog://connections`
- `navidog://connections/{connection_id}/databases`
- `navidog://connections/{connection_id}/tables{?database,schema}`
- `navidog://connections/{connection_id}/table-schema{?database,schema,table}`

Resources reuse the same tool allowlist and connection/database visibility policies.

## Security Policy & Environment Variables

Central policy is stored in `<data_dir>/mcp.json` and reloaded fresh on every request. Defaults on a fresh installation are **All Connections + Read Only**.

Permission resolution order (most specific wins):
`Database Override -> Connection Override -> Global Default`

Hard ceilings that can never be bypassed:
- `ConnectionConfig.readOnly`
- `ConnectionConfig.isProduction` (blocks all writes and DDL)
- `NAVIDOG_MCP_ALLOW_WRITES=0` (or `false`)
- `NAVIDOG_MCP_SCOPE_CONNECTION_ID`, `NAVIDOG_MCP_SCOPE_CONNECTION_IDS`, `NAVIDOG_MCP_SCOPE_CONNECTION_NAME`, `NAVIDOG_MCP_SCOPE_DATABASE`

Other runtime variables:
- `NAVIDOG_DATA_DIR`: Override data directory.
- `NAVIDOG_MASTER_PASSWORD`: Unlock a Master-Password-protected vault for headless MCP processes.
- `NAVIDOG_SESSION_IDLE_TTL_SECS`: Positive integer idle TTL for stateful sessions (default `1800`).
- `NAVIDOG_MCP_DEBUG_SQL=1`: Log executed SQL statements to stderr for diagnostics.
