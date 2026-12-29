import { test } from "nsh/test";
import { assert, openMainWorkspace } from "./helpers";
import { createSqlHighlighter, tokenizeSqlSpans } from "../src/lib/sqlHighlight";
import {
  applyQueryRowLimit,
  beautifySql,
  computeCursorLocation,
  extractSelectionText,
  matchesResultSearch,
  replaceResultSearchValue,
  uglifySql,
} from "../src/features/shared/query/querySqlHelpers";
import {
  flushDefaultQuerySqlsPersist,
  getDefaultQuerySql,
  hydrateDefaultQuerySqls,
  popClosedQueryTab,
  pushClosedQueryTab,
  resetQueryDraftStoreForTest,
  saveDefaultQuerySql,
} from "../src/features/shared/query/queryDraftStore";
import { buildDbRailItemLabel } from "../src/features/tableplus/navigator/TablePlusNavigatorTree";

test("opens SQL Query Workbench and supports saving local .sql query files", async () => {
  const app = await openMainWorkspace();
  await app.waitFor("id:welcome-surface");

  // Click the single unified toolbar New Query button (must not freeze/throw infinite loop)
  await app.press("id:titlebar-new-query-btn");
  await app.waitFor("id:query-workbench");
  await app.waitFor("id:query-editor-bar");
  await app.waitFor("id:query-bottom-bar");
  await app.waitFor("id:query-ai-menu");
  await app.waitFor("id:query-limit-menu");
  await app.waitFor("id:query-beautify-btn");
  await app.waitFor("id:query-run-btn");
  await app.waitFor("No limit");
  await app.waitFor("Beautify");
  await app.waitFor("Run Current");
  await app.waitFor("Data");
  await app.waitFor("Message");
  await app.waitFor("Explain");
  await app.waitFor("Export...");

  // Opening Run dropdown -> Add to Queries on an untitled query prompts to save and convert this tab
  await app.press("id:query-run-menu");
  await app.waitFor("Explain");
  await app.waitFor("Add to Queries");
  await app.press("Add to Queries");
  await app.waitFor("Save Query");
  await app.waitFor("Query Name");
  await app.press("Cancel");

  // Clicking the tab title's × close button closes the tab cleanly
  await app.press("label:Close Tab");
  await app.waitUntil(() => app.layout("id:query-workbench") === null);
});

test("default SQL query tab uses simple title, closes without prompt, and restores last SQL on reopen", async () => {
  const app = await openMainWorkspace();
  await app.waitFor("id:welcome-surface");
  await app.press("id:titlebar-new-query-btn");
  await app.waitFor("id:query-workbench");
  await app.waitFor("SQL Query");
  await app.type("id:query-workbench", "select 1");

  // Closing the default SQL query tab should NOT prompt for unsaved changes
  await app.press("label:Close Tab");
  await app.waitUntil(() => app.layout("id:query-workbench") === null);
  assert(!app.shows("Unsaved edits in this tab will be lost."), "scratchpad query closes cleanly");

  // Reopening SQL Query restores the last SQL used in the default tab
  await app.press("id:titlebar-new-query-btn");
  await app.waitFor("id:query-workbench");
  await app.waitFor("SQL Query");
  await app.waitFor("select 1");

  // Opening a second SQL Query tab creates an independent extra tab
  await app.press("id:titlebar-new-query-btn");
  await app.waitUntil(() => app.texts().filter((txt) => txt === "SQL Query").length >= 2);
});

test("queryDraftStore persists default SQL per scope, recovers closed extra tabs, and extracts selections", async () => {
  resetQueryDraftStoreForTest();
  await hydrateDefaultQuerySqls();
  saveDefaultQuerySql("conn-1", "db_a", "SELECT 1;", true);
  saveDefaultQuerySql("conn-1", "db_b", "SELECT 2;", true);
  await flushDefaultQuerySqlsPersist();
  assert(getDefaultQuerySql("conn-1", "db_a") === "SELECT 1;", "restores default SQL for db_a");
  assert(getDefaultQuerySql("conn-1", "db_b") === "SELECT 2;", "isolates default SQL per db");

  pushClosedQueryTab({ connectionId: "conn-1", database: "db_a", sql: "   " });
  assert(popClosedQueryTab() === null, "ignores empty closed extra tabs");
  pushClosedQueryTab({ connectionId: "conn-1", database: "db_a", sql: "SELECT 99;" });
  const popped = popClosedQueryTab();
  assert(popped?.sql === "SELECT 99;", "recovers most recently closed extra query tab");
  assert(popClosedQueryTab() === null, "recovery stack drains after pop");

  const multiLine = "SELECT id\nFROM users\nWHERE id = 1;";
  assert(
    extractSelectionText(multiLine, 0, 7, 1, 10) === "id\nFROM users",
    "extracts forward multi-line selection accurately",
  );
  assert(
    extractSelectionText(multiLine, 1, 10, 0, 7) === "id\nFROM users",
    "extracts reverse selection accurately",
  );
  assert(
    extractSelectionText(multiLine, 0, 3, 0, 3) === "",
    "returns empty string for collapsed caret",
  );
  resetQueryDraftStoreForTest();

  assert(
    buildDbRailItemLabel("ucircle_gti_opp", "opp", true, false) === "ucircle_gti_opp",
    "shows database name only when only database flag is enabled",
  );
  assert(
    buildDbRailItemLabel("ucircle_gti_opp", "opp", false, true) === "opp",
    "shows connection name only when only connection flag is enabled",
  );
  assert(
    buildDbRailItemLabel("ucircle_gti_opp", "opp", true, true) === "ucircle_gti_opp:opp",
    "joins database name and connection name with colon when both flags are enabled",
  );
  assert(
    buildDbRailItemLabel("ucircle_gti_opp", "opp", false, false) === "",
    "omits label text when both flags are unchecked",
  );
});

test("asks before closing a restored query draft that differs from the saved file", async () => {
  const tabId = "saved-query:local:default:orders";
  const persistedWorkspace = JSON.stringify({
    layout: {
      center: {
        type: "tabs",
        id: 2,
        panels: [tabId],
        activeIndex: 0,
      },
    },
    tabs: {
      [tabId]: {
        id: tabId,
        kind: "query",
        title: "orders",
        connectionId: "",
        savedQueryName: "orders",
        savedSql: "select 1",
        initialSql: "select 2",
        dirty: false,
      },
    },
    activeTabId: tabId,
  });

  const app = await openMainWorkspace({
    width: 1280,
    height: 800,
    platform: "macos",
    storage: { "navidog.workspace.v2": persistedWorkspace },
  });

  await app.waitFor("id:query-workbench");
  await app.press("label:Close Tab");
  await app.waitFor("id:unsaved-tab-close");
  await app.waitFor("Unsaved edits in this tab will be lost.");
  await app.press("Cancel");
  assert(app.layout("id:query-workbench") !== null, "cancel keeps the restored query draft");
});

test("incremental SQL highlighter matches full lexing across edits and multiline comments", () => {
  const hl = createSqlHighlighter();
  const base = "SELECT id, COUNT(*) FROM users\nWHERE status = 'active'\nORDER BY id DESC;";
  const first = hl(base);
  assert(hl(base) === first, "identical text should return cached decoration array");

  const freshLex = (text: string) => createSqlHighlighter()(text);

  const editedLine = "SELECT id, SUM(total) FROM users\nWHERE status = 'active'\nORDER BY id DESC;";
  const incEdit = hl(editedLine);
  const freshEdit = freshLex(editedLine);
  assert(
    JSON.stringify(incEdit) === JSON.stringify(freshEdit),
    "single-line incremental highlight must match full lexing",
  );

  const multilineComment = "/* start\nSELECT id FROM users\nend */\nSELECT 1;";
  const incComment = hl(multilineComment);
  const freshComment = freshLex(multilineComment);
  assert(
    JSON.stringify(incComment) === JSON.stringify(freshComment),
    "multiline block comment highlight must match full lexing",
  );

  // Opening an unclosed block comment must propagate state into previously cached suffix lines.
  const closedThenOpen = "/* start\nend */\nSELECT 1;";
  hl(closedThenOpen);
  const unclosedBlock = "/* start\nend\nSELECT 1;";
  assert(
    JSON.stringify(hl(unclosedBlock)) === JSON.stringify(freshLex(unclosedBlock)),
    "multiline state transition into suffix must match full lexing",
  );

  // Inserting and deleting lines before an unchanged suffix must shift decoration line coordinates.
  const withInsertedLine = "SELECT 1;\nSELECT 2;\nWHERE active = 1;";
  hl(withInsertedLine);
  const afterInsert = "SELECT 1;\n-- added\nSELECT 2;\nWHERE active = 1;";
  assert(
    JSON.stringify(hl(afterInsert)) === JSON.stringify(freshLex(afterInsert)),
    "inserted line before unchanged suffix must shift decoration coordinates",
  );
  const afterDelete = "SELECT 1;\nWHERE active = 1;";
  assert(
    JSON.stringify(hl(afterDelete)) === JSON.stringify(freshLex(afterDelete)),
    "deleted line before unchanged suffix must shift decoration coordinates",
  );

  // tokenizeSqlSpans round-trips exact SQL text and classifies keywords/strings/numbers/comments.
  const sampleSql = "SELECT COUNT(*) FROM \"users\" WHERE name = 'alice' AND age > 21 -- ok";
  const spans = tokenizeSqlSpans(sampleSql);
  assert(
    spans.map((s) => s.text).join("") === sampleSql,
    "tokenizeSqlSpans must preserve exact SQL text",
  );
  assert(
    spans.some((s) => s.text === "SELECT" && s.token === "keyword"),
    "expected SELECT keyword token",
  );
  assert(
    spans.some((s) => s.text === "COUNT" && s.token === "built"),
    "expected COUNT function token",
  );
  assert(
    spans.some((s) => s.text === "'alice'" && s.token === "string"),
    "expected string literal token",
  );
  assert(
    spans.some((s) => s.text === "21" && s.token === "number"),
    "expected number literal token",
  );
  assert(
    spans.some((s) => s.text === "-- ok" && s.token === "comment"),
    "expected comment token",
  );
});

test("detaches a query tab to a native window, reattaches it, and guards dirty detached closes", async () => {
  const tabId = "query:detach-test";
  const persistedWorkspace = JSON.stringify({
    layout: {
      left: {
        layout: { type: "tabs", id: 10, panels: ["__navigator__"], activeIndex: 0 },
        size: 244,
        open: true,
        collapsible: true,
      },
      center: {
        type: "split",
        id: 1,
        axis: "horizontal",
        children: [
          { type: "tabs", id: 2, panels: [tabId], activeIndex: 0 },
        ],
      },
      right: {
        layout: { type: "tabs", id: 20, panels: ["__inspector__", "__ai__"], activeIndex: 0 },
        size: 320,
        open: false,
        collapsible: true,
      },
    },
    tabs: {
      [tabId]: {
        id: tabId,
        kind: "query",
        title: "Detach Query",
        connectionId: "",
        savedQueryName: "detach_query",
        savedSql: "select 1",
        initialSql: "select 42",
        dirty: true,
      },
    },
    activeTabId: tabId,
  });

  const app = await openMainWorkspace({
    width: 1280,
    height: 800,
    platform: "macos",
    storage: { "navidog.workspace.v2": persistedWorkspace },
  });
  await app.waitFor("id:query-workbench");
  await app.waitFor(`id:dock-tab-${tabId}`);

  // Right-click the query tab and choose Move Tab to New Window
  await app.rightClick(`id:dock-tab-${tabId}`);
  await app.chooseMenuItem("Move Tab to New Window");

  await app.waitUntil(() =>
    app.windowIds().some((id) => id.startsWith("detached-tab-")),
  );
  const detachedId = app.windowIds().find((id) => id.startsWith("detached-tab-"))!;
  await app.waitFor(`id:reattach-tab-${tabId}`);

  // Closing a dirty detached window should prompt before closing and keep the window open on Cancel
  await app.window(detachedId).pressClose();
  await app.waitFor("id:unsaved-tab-close");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("Unsaved edits in this tab will be lost."));
  assert(
    app.windowIds().includes(detachedId),
    "canceling dirty close prompt should keep detached tab window open",
  );

  // Clicking Return to Main Window moves the tab back into the main dock and closes the detached window
  await app.press(`id:reattach-tab-${tabId}`);
  await app.waitUntil(() => !app.windowIds().includes(detachedId));
  await app.waitFor(`id:dock-tab-${tabId}`);

  // Detach again and confirm Discard Changes closes the detached window cleanly
  await app.rightClick(`id:dock-tab-${tabId}`);
  await app.chooseMenuItem("Move Tab to New Window");
  await app.waitUntil(() =>
    app.windowIds().some((id) => id.startsWith("detached-tab-")),
  );
  const detachedId2 = app.windowIds().find((id) => id.startsWith("detached-tab-"))!;
  await app.window(detachedId2).pressClose();
  await app.waitFor("id:unsaved-tab-close");
  await app.press("Discard Changes");
  await app.waitUntil(() => !app.windowIds().includes(detachedId2));
});

test("TablePlus SQL query helpers handle cursor location, row limit injection, beautify/uglify, and result search", () => {
  const sample = "SELECT * FROM t\nWHERE id = 1\nAND name = 'ok';";
  const pos = computeCursorLocation(sample, 1, 5);
  assert(
    pos.line === 2 && pos.column === 6 && pos.location === 21,
    `unexpected cursor position: ${JSON.stringify(pos)}`,
  );

  // Row limit applies to bare SELECT/WITH, skips existing LIMIT and DML
  assert(
    applyQueryRowLimit("mysql", "SELECT * FROM users;", 500) === "SELECT * FROM users LIMIT 500;",
    "should inject LIMIT 500 before trailing semicolon",
  );
  assert(
    applyQueryRowLimit("mysql", "SELECT * FROM users LIMIT 100;", 500) ===
      "SELECT * FROM users LIMIT 100;",
    "should preserve explicit LIMIT",
  );
  assert(
    applyQueryRowLimit("mysql", "UPDATE users SET active = 1;", 500) ===
      "UPDATE users SET active = 1;",
    "should not modify UPDATE statements",
  );

  // Beautify indentation modes & Uglify
  const rawSql = "select id, name from users where a = 1 and b = 'hello   world';";
  const tabFormatted = beautifySql("mysql", rawSql, {
    indentWith: "tab",
    indentWidth: 4,
    indentType: "standard",
  });
  assert(tabFormatted.includes("\n\tAND"), `expected tab-indented AND, got:\n${tabFormatted}`);

  const tabularRight = beautifySql("mysql", rawSql, {
    indentWith: "spaces",
    indentWidth: 2,
    indentType: "tabular-right",
  });
  assert(
    tabularRight.includes("  FROM users") && tabularRight.includes("SELECT id"),
    `expected right-aligned tabular clauses, got:\n${tabularRight}`,
  );

  const uglified = uglifySql("SELECT id,\n  name -- drop comment\nFROM users\nWHERE msg = 'a   b';");
  assert(
    uglified === "SELECT id, name FROM users WHERE msg = 'a   b';",
    `unexpected uglified SQL: ${uglified}`,
  );

  // Result search and replace helpers
  assert(matchesResultSearch("Hello World", "world", "contains", false), "case-insensitive contains");
  assert(!matchesResultSearch("Hello World", "world", "contains", true), "case-sensitive contains");
  assert(
    replaceResultSearchValue("Hello World", "world", "Navidog", "contains", false) ===
      "Hello Navidog",
    "case-insensitive replace mismatch",
  );
});
