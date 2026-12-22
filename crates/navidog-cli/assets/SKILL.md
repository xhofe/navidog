---
name: navidog
description: Safely inspect database schemas/keys and execute policy-governed SQL or Redis commands via the Navidog CLI (`navidog`) across MySQL, MariaDB, PostgreSQL, SQLite, and Redis connections.
---

# Navidog CLI Agent Skill

Use `navidog` to inspect connections, explore database schemas, gather compact table context, and run SQL queries safely within Navidog's central permission policy (`mcp.json`).

## Core Rules

1. **Discover first**: Run `navidog connections list --json` and `navidog schema list <conn> --json` or `navidog context <conn> --tables t1,t2` before writing queries.
2. **Default read-only**: `navidog query` is read-only by default. Always pass `--json` (or `--format csv`) for structured parsing and `--limit` / `--timeout` to keep outputs bounded.
3. **Respect central policy ceilings**:
   - Never assume `--allow-writes` or `--allow-dangerous-sql` overrides Navidog Desktop policy.
   - Connections marked `readOnly` or `isProduction` block all writes and DDL unconditionally.
   - Use `navidog policy --connection <conn> --json` to inspect effective permissions before proposing write operations.
4. **Transactions**: Explicit transaction statements (`BEGIN`, `COMMIT`, `ROLLBACK`) are blocked in CLI. Use Navidog MCP stateful sessions (`navidog_open_session` / `navidog_begin_transaction`) when multi-step transactions are required.
5. **Never leak secrets**: Never echo `NAVIDOG_MASTER_PASSWORD` or database credentials in outputs or logs.

## Essential Commands

```bash
navidog doctor --json
navidog capabilities --json
navidog connections list --json
navidog policy --connection local --json
navidog schema list local --json
navidog schema describe local users --json
navidog schema ddl local users --json
navidog context local --tables users,orders
navidog query local "SELECT count(*) AS total FROM users" --limit 50 --timeout 10s --json
navidog query local --file ./query.sql --json
```

If SQL starts with a leading dash (`-- comment`), terminate options with `--`:

```bash
navidog query local --json -- "-- comment
SELECT 1"
```
