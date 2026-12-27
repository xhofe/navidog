# Changelog

## Unreleased

### ✨ New Features

- Redesign the table viewer filter bar to match TablePlus with multi-row enable/disable toggles, row-level Raw SQL mode, extended dialect-safe operators (`Not Contains`, `Contains (CI)`, `LIKE`/`NOT LIKE`, `NOT IN`, `BETWEEN`), per-row `Apply` and `Apply All` (`AND`/`OR`) actions, full keyboard shortcut navigation, filtered result export, and SQL query preview.

### ⚡ Improvements

- Build against Native Shell 0.11.1 and sync `navidog-data-table` with upstream `nsh-base` 0.11.1 improvements (proportional scrollbar projection, single-line break folding, Shift-wheel horizontal scrolling, column-update cell refreshes, and focus handling).

## 0.1.0-alpha.3 - 2026-12-25

### ✨ New Features

- Add a live-reloadable Debug Logging switch and Open Log Folder button in Settings → General backed by daily rolling log files with connection and query phase timings for diagnosing slow queries.
- Add in-app Navidog CLI installation from GitHub Releases matching the running app version (with SHA-256 verification and PATH hints) in Settings → MCP & CLI, the application menu, and Command Palette.
- Support detaching workspace document tabs into native secondary windows by dragging a tab outside the window or via the tab context menu, with Return to Main Window and unsaved-changes close protection.
- Add full Redis workbench support across Standalone, Sentinel, and Cluster deployments (TLS, SSH tunneling, `redis://` / `rediss://` URIs, multi-DB navigation, Prefix Tree / Flat Key Browser with `SCAN`, editors for String [Plain/JSON/Hex/gzip/zlib/zstd preview], Hash, List, Set, Sorted Set, and Stream, interactive Command Console, Server Info & Slowlog, real-time Pub/Sub and Monitor streams, plus CLI, MCP, and AI integration).

### ⚡ Improvements

- Auto-scroll streaming and log views (AI Assistant, Redis Console/Monitor/PubSub, and Query Messages) while pinned to the bottom, and show a floating scroll-to-bottom button when scrolled up with more content below.
- Build against Native Shell 0.11.0.
- Replace `ts-rs` and the JSON `Bridge<T>` wrapper with native NSH 0.11.0 `JsObject`/`PropEnum` derives (behind an opt-in `nsh` Cargo feature on domain crates) and represent binary cells as `Uint8Array`.
- Unify the PostgreSQL TLS stack on `rustls` and align `argon2`, `base64`, and `chacha20poly1305` to reduce duplicate dependencies.

### 🐛 Bug Fixes

- Fix MySQL connections failing with `Unknown system variable 'socket'` on MySQL-compatible servers and proxies (such as OceanBase or Doris/StarRocks) by disabling automatic Unix socket fallback over TCP.
- Keep AI approval mode, MCP permission, and welcome-screen shortcut labels in sync when switching the app language.
- Reject unauthenticated Redis connections during connection testing and surface RESP server errors instead of treating them as successful replies.

## 0.1.0-alpha.2 - 2026-12-19

### ✨ New Features

- Add Crimson and Amber accent color presets in Settings.
- Add a standalone `navidog` CLI binary (`doctor`, `capabilities`, `policy`, `connections`, `schema`, `query`, `context`, `agent setup/status`, and `mcp`) and an official `rmcp`-based MCP Server supporting stdio, stateless Streamable HTTP, stateful SQL sessions with explicit transactions, MCP Resources, connection protection flags (`readOnly` / `isProduction`), and a Desktop `Settings → MCP` management page.
- Ask before closing a tab, or several tabs, that still have unsaved changes.
- Add a GitHub link on the Settings About page.

### ⚡ Improvements

- Highlight MCP client configuration snippets in Settings with a read-only editor.
- Show the app icon on the Settings About page.
- Build against Native Shell 0.10.0.
- Focus the name field when opening New Group, rename, duplicate, save query, new snippet, and create database or schema.

### 🐛 Bug Fixes

- Raise and focus an already-open Settings or connection window when it is opened again.
- Detect the installed `navidog` CLI instead of the desktop app binary, and default MCP client setup to Streamable HTTP.
- Mask the MCP bearer token in the Settings HTTP client snippet until it is revealed.
- Only count quick clicks on the same data-grid cell, row, or column header as a double click.
- Keep asking before a restored or duplicated query draft is closed, and leave that prompt up when a clean tab closes.
- Keep the new-group name, saved-query rename, master-password, and new-column name fields focused while typing.
- Keep a new column's pending custom type on that column when columns are reordered.

## 0.1.0-alpha.1 - 2026-12-11

### ✨ New Features

- Redesign the table designer with a Navicat-style master-detail fields grid, field properties inspector, live SQL preview, and accurate PostgreSQL/MySQL/SQLite DDL diffing (short PG type names, schema-qualified enums, owner/identity/checks/indexes, and clean ALTER formatting).
- Add a built-in AI Assistant (Ask and Agent modes) in the right sidebar with multi-provider LLM support, encrypted API keys in Secret Vault, per-connection privacy policies and custom rules, 4-tier SQL execution approval, `@` schema mentions, and Query Workbench Explain/Optimize/Fix actions.
- Show release notes when checking for an update.
- Refresh the open table with Command+R; the same shortcut still runs the active query.
- Run the active query with Command+Enter from the query editor.

### ⚡ Improvements

- Show icons in the command palette and quick open, and list overloaded functions by their arguments.
- Show a status line while an update check is in progress.
- Tint only the active document tab's icon; inactive tabs, including Objects, stay muted.
- Tighten the credential-vault unlock dialog so the prompt, password field, and actions sit together without a spare gap.
- Use a stronger Ask/Agent selection, SQL colors, and row selection, and draw sidebar controls as translucent washes on the frosted-glass surface.
- Match toolbar capsule corners to the controls inside them, and keep selected states on a neutral wash instead of the accent.
- Build against Native Shell 0.9.0.
- Improve overall responsiveness and reduce memory usage across database sessions, virtual data grid rendering, SQL editing, navigator tree, and background tabs.

### 🐛 Bug Fixes

- Support auto-focused keyboard navigation, filtering, Enter selection, Escape dismissal, and glass styling in the AI Assistant `@` mention popover.
- Keep New Connection form fields focused while typing instead of rebuilding conditional sections on each keystroke.
- Auto-focus the password field when opening the connection password or master-password unlock dialogs.
- Let a preview build update to the latest stable or nightly release.
- Copy selected text outside a data grid instead of the grid's cells, including text selected in the AI assistant.
- Keep preview versions valid when the commit SHA starts with a zero.
- Keep a table load that is already running when another connection is selected, and still remember that table for eviction.
- Keep grid paste aligned after freezing columns, including columns with an empty name, and do not publish a finished query's row count onto a different connection.
- After freezing, paste still targets the selected cell, and a table's row count returns to the status bar when its connection is selected again.
- Show a hidden data-grid column again in its previous place instead of appending it.
- Keep sidebar connection icons and the status bar in sync when connecting again, and reopen the main window from the Dock after it is closed.
- Fix restored workspace tab buttons (such as Connect and Close Tab) becoming unresponsive after reopening Navidog on macOS.
- Show MySQL and MariaDB integers, decimals, and date/time values as numbers and text instead of hexadecimal bytes.
- Keep full 64-bit integers exact in the row inspector, including edits.
