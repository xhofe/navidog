# Changelog

## Unreleased

### ✨ New Features

- Add a live-switchable **Workspace Style** selector (`TablePlus` / `Navicat`) in Settings → General → Appearance, preserving the classic Navicat single-window tree, pinned Objects home tab, bottom status bar, and Table Viewer toolbar alongside the new TablePlus experience using unified component styles.
- Add TablePlus-style Data/Structure in-tab switching in the Table Viewer bottom bar, searchable/invertible column visibility picker with per-table memory, connection-level Safe Mode (`Off` / `Confirm` / `Strict`) and UI Read-Only guards with environment header strips, and a real-time SQL Command Logger (`Cmd/Ctrl+Shift+L`).
- Add a TablePlus-style standalone Connection Manager window (`Cmd/Ctrl+N`) with Connections/Recent views, groups, search, and multi-window independent workspaces, a configurable Startup Behavior setting (Open Connection Manager vs. Restore Last Connection), toolbar Open Connection / Open Database pickers, a resizable workspace sidebar with an auto-hiding opened-database rail (hidden when ≤1 DB is open), and Items / Queries / History tabs.
- Redesign the table viewer filter bar to match TablePlus with multi-row enable/disable toggles, row-level Raw SQL mode, extended dialect-safe operators (`Not Contains`, `Contains (CI)`, `LIKE`/`NOT LIKE`, `NOT IN`, `BETWEEN`), per-row `Apply` and `Apply All` (`AND`/`OR`) actions, full keyboard shortcut navigation, filtered result export, and SQL query preview.

### ⚡ Improvements

- Redesign the New Connection engine picker with recognizable database logos, localized connection details, and arrow-key and Enter navigation.
- Replace the left opened-database rail loading spinner with a Liquid Glass left-to-right marquee light sweep and luminous bottom comet animation on the top connection status pill while connecting or refreshing.
- Streamline the Connection Manager window by removing inline row Edit/Connect buttons and bottom left-rail actions, and refresh the empty workspace canvas with a light three-color Navidog illustration and a borderless, background-free shortcuts list.
- Polish the Table Viewer Structure mode, sidebar, and Details inspector to align with TablePlus: unify Data/Structure row selection tint, add Up/Down keyboard row navigation, expand Structure grid to all 11 schema columns with native dropdown menus and per-cell/Details dirty highlighting, support `Cmd/Ctrl+Z` step undo and `Cmd/Ctrl+S` commit for both Data and Structure edits, show full table+index DDL and split Triggers popovers from the bottom bar, allow inline editing of table comments in Details with dirty highlighting, and align the left sidebar chrome and footer height.
- Remove the legacy Objects home tab, redesign the Indexes tab to match the Structure spreadsheet grid, unify modal dialogs into a clean borderless TablePlus-style sheet, streamline sidebar and Table Viewer bottom bar chrome, and add VS Code-style italic preview tabs on single-click in the sidebar (replaced on next single-click and pinned on double-click of the table or tab title).
- Build against Native Shell 0.11.1 and sync `navidog-data-table` with upstream `nsh-base` 0.11.1 improvements (proportional scrollbar projection, single-line break folding, Shift-wheel horizontal scrolling, column-update cell refreshes, and focus handling).
- Redesign the SQL Query Workbench to match TablePlus: move controls into a compact editor footer bar (caret readout, AI menu, Row Limit selector, Beautify/Uglify split button with indent settings, and Run Current/All split button with default mode and Save actions), streamline the result bottom bar (`Data | Message | Explain`, elapsed time, row count, pin, inline result Search & Replace, and `Export...`), remove the redundant DataGrid top strip, show only muted comments beneath column header names, and blend code editor line-number gutters seamlessly with the editor background.
- Widen the opened-database rail with wrapped non-truncated labels and a bottom multi-select display switcher (`Show database name` / `Show connection name`, joined with `:`), raise the tab bar and sidebar header to a unified `40px` height with aligned hairlines, simplify table tab titles to the bare table name and SQL query tab titles to `SQL Query`, and make the primary SQL tab auto-persist per database without unsaved-close prompts while keeping `Add to Queries`, right-click selection saving, and reopening closed extra query tabs non-destructive.
- Keep TablePlus background database tabs mounted when switching databases from the left rail (avoiding redundant reloads), unify Redis into a single connection-level left-rail entry without splitting by DB, automatically disconnect connections when all of their opened databases are closed, and add Copy Name to database context menus.
- Raise the default AI Agent step limit to 100 (with options up to 200), resume paused turns seamlessly from in-memory checkpoints without re-thinking, and send a `navidog/<version>` User-Agent header on all LLM API requests.

### 🐛 Bug Fixes

- Fix pressing Enter in the middle of a Raw SQL table filter inserting an extra space, fix DataGrid column header **Show Field Type** and **Show Comment** toggles failing to update reactively, and trigger interactive password or Master Password unlock dialogs instead of dead-end errors across database connections, connection tests, AI profile actions, and MCP token operations.

- Close the workspace window on a cold launch when a leftover in-process reload snapshot has no matching storage token, so the Connection Manager is the only startup window.
- Preserve live workspace windows, connected sessions, and open tabs across in-process JS reloads (`Cmd+R` in dev hosts) instead of falling back to the Connection Manager, and scope `Cmd+R` refresh/run dispatch to the focused workspace window even when a grid or editor holds focus.
- Fix cell value drawer corruption when toggling between Text, JSON, and Hex tabs by deriving UTF-8 hex dumps non-destructively without overwriting the canonical cell text.
- Fix reconnecting from the Connection Info popover failing to reload sidebar tables for non-PostgreSQL connections (MySQL, MariaDB, SQLite) and preserve opened databases and workspace tabs across reconnects.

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
