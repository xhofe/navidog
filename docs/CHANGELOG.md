# Changelog

## Unreleased

- Show a hidden data-grid column again in its previous place instead of appending it.
- Build against Native Shell 0.9.0.
- Add a built-in AI Assistant (Ask and Agent modes) in the right sidebar with multi-provider LLM support, encrypted API keys in Secret Vault, per-connection privacy policies and custom rules, 4-tier SQL execution approval, `@` schema mentions, and Query Workbench Explain/Optimize/Fix actions.
- Fix restored workspace tab buttons (such as Connect and Close Tab) becoming unresponsive after reopening Navidog on macOS.
- Improve overall responsiveness and reduce memory usage across database sessions, virtual data grid rendering, SQL editing, navigator tree, and background tabs.
- Show MySQL and MariaDB integers, decimals, and date/time values as numbers and text instead of hexadecimal bytes.
- Keep full 64-bit integers exact in the row inspector, including edits.
- Show release notes when checking for an update.
- Refresh the open table with Command+R; the same shortcut still runs the active query.
- Run the active query with Command+Enter from the query editor.
