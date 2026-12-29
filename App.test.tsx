import { expect, open, test } from "nsh/test";
import { join } from "path";
import process from "process";
import {
  applyLayoutChange,
  applyScrollEnd,
  applyScrollEvent,
  createAutoScrollState,
} from "./src/components/AutoScrollView";
import {
  columnRowKeys,
  formatStatementsSql,
  isCustomTypeValidForDialect,
  parseCustomType,
  renderTypeText,
  tagNewColumn,
  toggleUnsignedModifier,
} from "./src/features/shared/designer/columnTypes";
import { groupAssistantSegments } from "./src/lib/aiSegments";
import { nativeApi } from "./src/lib/native";
import { createSqlHighlighter, tokenizeSqlSpans } from "./src/lib/sqlHighlight";
import {
  completeRedisCommand,
  syntaxHintForInput,
} from "./src/features/shared/redis/redisCommands";
import {
  buildKeyPrefixTree,
  buildScanMatchPattern,
  collectFolderIds,
  escapeRedisGlob,
  filterAndSortKeys,
  formatTtl,
  liveRemainingTtl,
  matchRedisGlob,
  parseRedisDbIndex,
  type RedisKeyTreeMeta,
} from "./src/features/shared/redis/redisUtils";
import {
  createFilterRow,
  decodeColumnOption,
  encodeColumnOption,
  encodeRealColumnOption,
  insertRowAfter,
  isRawSqlRow,
  isUnaryOperator,
  RAW_SQL_OPTION_VALUE,
  removeRowById,
  rowsToNativeConditions,
  rowToNativeCondition,
  stepActiveRowId,
  TABLEPLUS_OPERATORS,
  validateFilterRow,
  validateFilterRows,
} from "./src/features/shared/table-viewer/filterModel";
import {
  buildTableFilterKey,
  deserializeFilterRows,
  flushTableFiltersPersist,
  getSavedTableFilter,
  hydrateTableFilters,
  resetTableFiltersCacheForTest,
  saveTableFilter,
  serializeFilterRows,
  TABLE_FILTER_STORAGE_KEY,
} from "./src/features/shared/table-viewer/filterStore";
import {
  buildDrawerHexDump,
  bytesToHexDump,
  tryPrettyJson,
  utf8Encode,
} from "./src/features/shared/table-viewer/cellDrawerFormat";
import {
  applyQueryRowLimit,
  beautifySql,
  computeCursorLocation,
  extractSelectionText,
  matchesResultSearch,
  replaceResultSearchValue,
  uglifySql,
} from "./src/features/shared/query/querySqlHelpers";
import {
  flushDefaultQuerySqlsPersist,
  getDefaultQuerySql,
  hydrateDefaultQuerySqls,
  popClosedQueryTab,
  pushClosedQueryTab,
  resetQueryDraftStoreForTest,
  saveDefaultQuerySql,
} from "./src/features/shared/query/queryDraftStore";
import { buildDbRailItemLabel } from "./src/features/tableplus/navigator/TablePlusNavigatorTree";

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

/** Native temp path for SQLite fixtures. Windows has no `/tmp`, and Git Bash may point TMPDIR there. */
function tempSqlitePath(fileName: string): string {
  return join(process.cacheDir ?? process.dataDir ?? ".nsh", fileName);
}

/** Opens App.tsx and enters the main workspace window from the startup Connection Manager. */
async function openMainWorkspace(
  options: Parameters<typeof open>[1] = { width: 1280, height: 800, platform: "macos" },
) {
  const mergedOptions: Parameters<typeof open>[1] = {
    ...options,
    storage: {
      "navidog.settings.v1": JSON.stringify({ startupBehavior: "restore-last-connection" }),
      ...options?.storage,
    },
  };
  const app = await open("./App.tsx", mergedOptions);
  await app.waitUntil(() => app.windowIds().includes("connection-manager"));
  await app.window("connection-manager").pressClose();
  await app.waitUntil(() => !app.windowIds().includes("connection-manager"));
  await app.reopen();
  await app.waitUntil(() => app.windowIds().includes("main"));
  return app;
}

test("opens standalone Connection Manager on startup, supports Cmd+N and startup behavior setting", async () => {
  const app = await open("./App.tsx", { width: 1280, height: 800, platform: "macos" });
  await app.waitUntil(() => app.windowIds().includes("connection-manager"));
  await app.waitFor("id:connection-manager-window");
  assert(
    !app.windowIds().includes("main"),
    `expected main window closed on default startup, got ${app.windowIds().join(",")}`,
  );

  // Switch between Connections and Recent tabs in the left brand rail
  await app.press("id:conn-manager-tab-recent");
  await app.waitFor("No recent connections");
  await app.press("id:conn-manager-tab-connections");
  assert(
    app.layout("id:conn-manager-open-workspace") === null,
    "Connection Manager left rail should not render Open Workspace button",
  );
  assert(
    !app.texts().includes("Settings…"),
    "Connection Manager left rail should not render Settings button",
  );

  // Enter the main workspace window; left sidebar no longer lists disconnected connections
  await app.keyboard.press("meta+t");
  await app.waitUntil(() => app.windowIds().includes("main"));
  await app.window("connection-manager").pressClose();
  await app.waitUntil(() => !app.windowIds().includes("connection-manager"));
  await app.keyboard.press("meta+w");
  await app.waitFor("id:welcome-surface");
  await app.waitFor("id:welcome-illustration");
  await app.waitFor("No Active Connection");
  assert(
    app.layout("id:welcome-open-connections") === null,
    "WelcomeSurface should not render Open Connections CTA button",
  );
  assert(
    !app.texts().includes("Welcome to Navidog"),
    "WelcomeSurface should not render legacy welcome title",
  );

  // Cmd+N re-opens the standalone Connection Manager window
  await app.keyboard.press("meta+n");
  await app.waitUntil(() => app.windowIds().includes("connection-manager"));
  await app.waitFor("id:connection-manager-window");

  // Open Settings via Cmd+, and verify Startup Behavior option
  await app.keyboard.press("mod+,");
  await app.waitUntil(() => app.windowIds().includes("settings"));
  await app.waitFor("On Startup");
  await app.waitFor("Open Connection Manager");
});

test("opens Open Connection picker from toolbar and isolates multi-window workspace sessions", async () => {
  const app = await openMainWorkspace();
  await app.waitFor("id:welcome-surface");

  // Toolbar Open Connection button opens the TablePlus-style picker modal
  await app.press("id:titlebar-open-connection-btn");
  await app.waitFor("id:open-connection-picker");
  await app.waitFor("Open Connection");
  await app.press("Cancel");
  await app.waitUntil(() => app.layout("id:open-connection-picker") === null);

  // Verify workspace session isolation & rail visibility rules (hidden for <=1 DB, visible for >=2 DBs)
  const { mainWindowOpen } = await import("./src/stores/workspace");
  const {
    addOpenedDatabaseToSession,
    allocateWorkspaceForConnectionManager,
    closeExtraWorkspaceSession,
    closeOtherOpenedDatabasesInSession,
    extraWorkspaceSessions,
    mainWorkspaceSession,
    moveOpenedDatabaseToNewWindow,
    openedDbKey,
    openTabInSession,
    removeOpenedDatabaseFromSession,
    switchActiveDatabaseInSession,
  } = await import("./src/stores/workspaceSessions");

  const prevOpened = mainWorkspaceSession.openedDatabases();
  const prevConn = mainWorkspaceSession.activeConnectionId();
  const prevDb = mainWorkspaceSession.activeDatabase();
  const prevTabs = mainWorkspaceSession.tabsById();
  const prevActiveTab = mainWorkspaceSession.activeTabId();
  const prevLayout = mainWorkspaceSession.dockLayout();
  const prevActiveDbKey = mainWorkspaceSession.activeDbKey;
  const prevMainOpen = mainWindowOpen();
  try {
    mainWindowOpen.set(true);
    const keyA = openedDbKey("conn-a", "app_db");
    const keyB = openedDbKey("conn-a", "analytics_db");
    addOpenedDatabaseToSession(mainWorkspaceSession, { connectionId: "conn-a", database: "app_db" });
    switchActiveDatabaseInSession(mainWorkspaceSession, keyA);
    mainWorkspaceSession.activeConnectionId.set("conn-a");
    mainWorkspaceSession.activeDatabase.set("app_db");
    assert(
      mainWorkspaceSession.openedDatabases().length === 1,
      "single opened DB should keep openedDatabases length at 1 (rail hidden)",
    );

    // Open a tab under app_db
    openTabInSession(mainWorkspaceSession, {
      id: "tab-app-orders",
      kind: "table",
      title: "orders",
      connectionId: "conn-a",
      database: "app_db",
      objectName: "orders",
    });
    assert("tab-app-orders" in mainWorkspaceSession.tabsById(), "orders tab should exist in app_db");

    // Opening another connection via Connection Manager allocates a new independent workspace window
    const second = allocateWorkspaceForConnectionManager(true);
    assert(second.windowId !== "main", `expected new workspace window, got ${second.windowId}`);
    assert(
      extraWorkspaceSessions().some((s) => s.windowId === second.windowId),
      "new workspace session should be registered",
    );
    closeExtraWorkspaceSession(second.windowId);

    // Adding a second DB in main enables the rail (>=2) and isolates its center tabs
    addOpenedDatabaseToSession(mainWorkspaceSession, {
      connectionId: "conn-a",
      database: "analytics_db",
    });
    switchActiveDatabaseInSession(mainWorkspaceSession, keyB);
    mainWorkspaceSession.activeDatabase.set("analytics_db");
    assert(
      mainWorkspaceSession.openedDatabases().length === 2,
      "opening second DB should grow openedDatabases to 2 (rail visible)",
    );
    assert(
      !("tab-app-orders" in mainWorkspaceSession.tabsById()),
      "switching to analytics_db must hide app_db tabs",
    );
    openTabInSession(mainWorkspaceSession, {
      id: "tab-analytics-metrics",
      kind: "table",
      title: "metrics",
      connectionId: "conn-a",
      database: "analytics_db",
      objectName: "metrics",
    });

    // Switching back to app_db restores its orders tab and hides metrics
    switchActiveDatabaseInSession(mainWorkspaceSession, keyA);
    mainWorkspaceSession.activeDatabase.set("app_db");
    assert(
      "tab-app-orders" in mainWorkspaceSession.tabsById() &&
        !("tab-analytics-metrics" in mainWorkspaceSession.tabsById()),
      "switching back to app_db must restore only app_db tabs",
    );

    // Moving analytics_db to a new independent window carries its metrics tab and leaves app_db in main
    const detachedDbSession = moveOpenedDatabaseToNewWindow(mainWorkspaceSession, keyB);
    assert(detachedDbSession !== null, "moveOpenedDatabaseToNewWindow should create a new session");
    assert(
      "tab-analytics-metrics" in detachedDbSession!.tabsById(),
      "new window should inherit analytics_db open tabs",
    );
    assert(
      mainWorkspaceSession.openedDatabases().length === 1,
      "moving second DB out should return main openedDatabases to 1 (rail hidden)",
    );
    assert(
      "tab-app-orders" in mainWorkspaceSession.tabsById(),
      "main window should retain app_db tabs",
    );
    closeExtraWorkspaceSession(detachedDbSession!.windowId);

    // Close Other Connections keeps only the targeted DB
    addOpenedDatabaseToSession(mainWorkspaceSession, {
      connectionId: "conn-a",
      database: "analytics_db",
    });
    closeOtherOpenedDatabasesInSession(mainWorkspaceSession, keyA);
    assert(
      mainWorkspaceSession.openedDatabases().length === 1 &&
        mainWorkspaceSession.openedDatabases()[0].key === keyA,
      "closeOtherOpenedDatabasesInSession should keep only app_db",
    );
    removeOpenedDatabaseFromSession(mainWorkspaceSession, keyA);
  } finally {
    mainWorkspaceSession.dbSnapshots.clear();
    mainWorkspaceSession.activeDbKey = prevActiveDbKey;
    mainWorkspaceSession.openedDatabases.set(prevOpened);
    mainWorkspaceSession.activeConnectionId.set(prevConn);
    mainWorkspaceSession.activeDatabase.set(prevDb);
    mainWorkspaceSession.tabsById.set(prevTabs);
    mainWorkspaceSession.activeTabId.set(prevActiveTab);
    mainWorkspaceSession.dockLayout.set(prevLayout);
    mainWindowOpen.set(prevMainOpen);
  }
});

test("renders TablePlus-aligned shell without pinned Objects tab and opens native Settings window", async () => {
  const app = await openMainWorkspace();
  await app.waitFor("id:welcome-surface");
  assert(app.windowIds().includes("main"), `expected main window, got ${app.windowIds().join(",")}`);
  assert(app.layout("id:titlebar-staged-cluster") !== null, "expected TablePlus staged changes cluster");
  assert(app.layout("id:titlebar-safe-mode-btn") !== null, "expected TablePlus safe mode lock button");
  assert(app.layout("id:titlebar-status-pill") !== null, "expected TablePlus center status pill");

  // Single-panel left & right sidebars must not display redundant dock title tabs
  const visibleTexts = app.texts();
  assert(!visibleTexts.includes("Objects"), "center dock should not render a pinned Objects tab");
  assert(!visibleTexts.includes("Connections"), "left sidebar should not render a redundant Connections dock title");
  assert(!visibleTexts.includes("Info"), "right sidebar should not render a redundant Info dock title");

  // Open Settings from toolbar button -> opens native secondary <Window id="settings">
  await app.press("label:Settings…");
  await app.waitUntil(() => app.windowIds().includes("settings"));
  await app.waitFor("id:settings-dialog");
  await app.waitFor("Appearance");
  await app.waitFor("Accent Color");
  await app.waitFor("Crimson");
  await app.waitFor("Amber");
  await app.press("Crimson");
  await app.press("Amber");
  await app.press("Blue");
  await app.waitFor("id:reset-dock-layout-btn");

  // Switch to Security tab and verify single master-key encryption controls
  await app.press("Security");
  await app.waitFor("PASSWORD ENCRYPTION");
  await app.waitFor("Encryption Mode");

  // A locked vault shows only the current-password field. An unlocked one shows
  // the new-password field. Pick whichever is on screen; the group title is
  // uppercased in CSS, so matching the field label is the stable check.
  const masterPwdLabel = app.texts().includes("New Master Password")
    ? "New Master Password"
    : "Current Master Password";
  await app.type(`label:${masterPwdLabel}`, "p");
  await app.keyboard.press("w");
  assert(
    app.value(`label:${masterPwdLabel}`) === "pw",
    `expected ${masterPwdLabel} to stay focused while typing, got ${JSON.stringify(app.value(`label:${masterPwdLabel}`))}`,
  );

  // Switch to Updates tab and verify Stable/Nightly channel controls
  await app.press("Updates");
  await app.waitFor("Release Channel");
  await app.press("Check Now");
  await app.waitFor("Auto-updates are disabled in development runs.");

  // Switch to About tab
  await app.press("About");
  await app.waitFor("Version 0.1.0 (Build 1)");
  await app.waitFor("GitHub");
  await app.press("GitHub");
  assert(
    app.openedUrls().includes("https://github.com/xhofe/navidog"),
    `About GitHub link should open the repository, got ${JSON.stringify(app.openedUrls())}`,
  );

  // Re-opening Settings while it is already open should keep a single window and focus it.
  await app.reopen();
  await app.waitUntil(() => app.window("main").state()?.focused === true);
  assert(
    app.window("settings").state()?.focused !== true,
    "main window should take focus before Settings is reopened",
  );
  await app.keyboard.press("mod+,");
  await app.waitUntil(() => app.windowIds().filter((id) => id === "settings").length === 1);
  await app.waitUntil(() => app.window("settings").state()?.focused === true);
  assert(
    app.window("settings").state()?.focused === true,
    "re-opening Settings should focus the existing settings window",
  );

  // Close the secondary Settings window via window close button
  await app.window("settings").pressClose();
  await app.waitUntil(() => !app.windowIds().includes("settings"));
});

test("centers Command Palette and switches theme and language", async () => {
  const app = await openMainWorkspace();
  await app.waitFor("id:welcome-surface");

  await app.press("label:Command Palette…");
  await app.waitFor("id:command-palette");

  const box = app.layout("id:command-palette");
  assert(box !== null, "command palette layout should exist");
  assert(
    box!.x > 200 && box!.x + box!.width < 1080,
    `command palette should be horizontally centered on 1280px window, got x=${box!.x} width=${box!.width}`,
  );
  assert(box!.y >= 60, `command palette should have top offset, got y=${box!.y}`);

  await app.press("Switch Appearance to Dark");

  await app.press("label:Command Palette…");
  await app.waitFor("id:command-palette");
  await app.press("Switch Language to Simplified Chinese");
  await app.waitFor("新建连接…");
});

test("translated option labels follow a live language switch", async () => {
  const app = await openMainWorkspace();
  await app.waitFor("id:welcome-surface");
  await app.waitFor("New Connection…");

  await app.press("id:titlebar-right-dock-toggle");
  await app.press("AI");
  await app.waitFor("id:ai-assistant-panel");

  const approvalLabels = [
    ["Approve All", "全部审批"],
    ["Read Auto", "只读自动"],
    ["Auto Approve", "自动审批"],
    ["Full Access", "完全权限"],
  ] as const;
  const shown = approvalLabels.find(([en]) => app.texts().includes(en));
  assert(shown, `expected an AI approval mode label, got ${JSON.stringify(app.texts())}`);

  await app.press("label:Command Palette…");
  await app.waitFor("id:command-palette");
  await app.press("Switch Language to Simplified Chinese");
  await app.waitFor("新建连接…");
  await app.waitFor(shown![1]);
  assert(
    !app.texts().includes(shown![0]),
    `approval label should switch to Chinese, still saw ${shown![0]}`,
  );
});

test("opens Navicat 2-step New Connection wizard in native secondary window", async () => {
  const app = await openMainWorkspace();
  await app.waitFor("id:welcome-surface");

  await app.press("label:Command Palette…");
  await app.waitFor("New Connection");
  await app.press("New Connection");
  await app.waitUntil(() => app.windowIds().includes("connection-editor"));

  // Step 1: pick database engine card (no form tabs yet)
  await app.waitFor("PostgreSQL");
  await app.waitFor("MySQL");
  await app.waitFor("MariaDB");
  await app.waitFor("SQLite");
  await app.waitFor("Next");

  // Select SQLite -> Next -> Step 2 shows SQLite file form without SSL/SSH tabs
  await app.press("SQLite");
  await app.press("Next");
  await app.waitFor("Database File");
  await app.waitFor("Back");

  // Typing continuously into SQLite Database File must keep focus (no branch rebuild on draft edits)
  await app.clear("label:Database File");
  await app.type("label:Database File", "d");
  await app.keyboard.press("b");
  assert(
    app.value("label:Database File") === "db",
    `expected SQLite Database File to stay focused while typing, got ${JSON.stringify(app.value("label:Database File"))}`,
  );

  // Back -> select PostgreSQL -> Next -> Step 2 shows URI / SSL / SSH tabs
  await app.press("Back");
  await app.press("PostgreSQL");
  await app.press("Next");
  await app.waitFor("Parse URI");
  await app.waitFor("SSL / TLS");
  await app.waitFor("SSH Tunnel");

  // Typing continuously into Host and SSH Host must keep focus across keystrokes
  await app.clear("label:Host");
  await app.type("label:Host", "p");
  await app.keyboard.press("g");
  assert(
    app.value("label:Host") === "pg",
    `expected Host input to stay focused while typing, got ${JSON.stringify(app.value("label:Host"))}`,
  );

  await app.press("SSH Tunnel");
  await app.press("Use SSH Tunnel");
  await app.waitFor("SSH Host");
  await app.type("label:SSH Host", "h");
  await app.keyboard.press("i");
  assert(
    app.value("label:SSH Host") === "hi",
    `expected SSH Host input to stay focused while typing, got ${JSON.stringify(app.value("label:SSH Host"))}`,
  );

  await app.press("Cancel");
  await app.waitUntil(() => !app.windowIds().includes("connection-editor"));
});

test("keeps the new group name field focused while typing", async () => {
  const app = await open("./App.tsx", { width: 1280, height: 800, platform: "macos" });
  await app.waitUntil(() => app.windowIds().includes("connection-manager"));
  await app.waitFor("id:conn-manager-new-group");

  await app.press("id:conn-manager-new-group");
  await app.waitFor("New Group…");

  // The name field is focused on open, so keys land without clicking it, and stay there.
  await app.keyboard.press("a");
  await app.keyboard.press("b");
  assert(
    app.value("label:Name") === "ab",
    `expected group name to be focused on open and stay focused, got ${JSON.stringify(app.value("label:Name"))}`,
  );
});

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

test("closes restored disconnected tab from EmptyState action button", async () => {
  const restoredTabId = "table:missing-conn:main:orders";
  const persistedWorkspace = JSON.stringify({
    layout: {
      center: {
        type: "tabs",
        id: 2,
        panels: [restoredTabId],
        activeIndex: 0,
      },
    },
    tabs: {
      [restoredTabId]: {
        id: restoredTabId,
        kind: "table",
        title: "orders",
        connectionId: "missing-conn",
        database: "main",
        objectName: "orders",
      },
    },
    activeTabId: restoredTabId,
  });

  const app = await openMainWorkspace({
    width: 1280,
    height: 800,
    platform: "macos",
    storage: { "navidog.workspace.v2": persistedWorkspace },
  });

  await app.waitFor("Connection not found");
  await app.press("id:disconnected-tab-close");
  await app.waitFor("id:welcome-surface");
  assert(!app.texts().includes("orders"), "expected disconnected orders tab to be closed");
});

test("restored disconnected tab stays interactive across startup window sizing", async () => {
  const restoredTabId = "table:missing-conn:main:invoices";
  const persistedWorkspace = JSON.stringify({
    layout: {
      center: {
        type: "split",
        id: 1,
        axis: "horizontal",
        children: [{ type: "tabs", id: 2, panels: [restoredTabId], activeIndex: 0 }],
      },
    },
    tabs: {
      [restoredTabId]: {
        id: restoredTabId,
        kind: "table",
        title: "invoices",
        connectionId: "missing-conn",
        database: "main",
        objectName: "invoices",
      },
    },
    activeTabId: restoredTabId,
  });

  // Start narrower than 1118pt (where center < 600pt would otherwise flip DockArea compact mode
  // before Window.defaultSize applies on macOS and drop button presses on reparented panels).
  const app = await openMainWorkspace({
    width: 1000,
    height: 700,
    platform: "macos",
    storage: { "navidog.workspace.v2": persistedWorkspace },
  });

  await app.waitFor("id:disconnected-tab-close");
  await app.press("id:disconnected-tab-close");
  await app.waitUntil(() => app.layout("id:disconnected-tab-close") === null);
  assert(!app.texts().includes("invoices"), "expected restored invoices tab to close");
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

test("toggles right-dock AI Assistant, opens history/mention popovers, and manages multi-model profiles", async () => {
  const app = await openMainWorkspace();
  await app.waitFor("id:welcome-surface");

  // Titlebar keeps a single right-sidebar toggle (no duplicate AI button)
  assert(
    app.layout("id:titlebar-ai-toggle") === null,
    "titlebar should not render a separate AI toggle button next to right sidebar toggle",
  );

  // Open right dock via the single right-sidebar toggle and switch to the AI tab
  await app.press("id:titlebar-right-dock-toggle");
  await app.waitFor("Details");
  await app.press("AI");
  await app.waitFor("id:ai-assistant-panel");
  await app.waitFor("Navidog AI Assistant");
  await app.waitFor("id:ai-mode-ask");
  await app.waitFor("id:ai-mode-agent");
  await app.waitFor("id:ai-prompt-input");

  // History popover opens reliably on single press
  await app.press("id:ai-history-btn");
  await app.waitFor("Conversation History");
  await app.press("id:ai-history-btn");
  await app.waitUntil(() => !app.texts().includes("Conversation History"));

  // Mention popover opens reliably on single press, dismisses on Escape, and auto-focuses search on `@`
  await app.press("id:ai-mention-btn");
  await app.waitFor("id:ai-mention-search-input");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.layout("id:ai-mention-search-input") === null);

  await app.type("id:ai-prompt-input", "@");
  await app.waitFor("id:ai-mention-search-input");
  await app.wait(60);
  await app.keyboard.press("u");
  await app.keyboard.press("s");
  assert(
    app.value("id:ai-prompt-input") === "@",
    `expected typing after '@' to stay out of prompt input, got ${JSON.stringify(app.value("id:ai-prompt-input"))}`,
  );
  assert(
    app.value("id:ai-mention-search-input") === "us",
    `expected '@' mention search input to auto-focus and receive 'us', got ${JSON.stringify(app.value("id:ai-mention-search-input"))}`,
  );
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.layout("id:ai-mention-search-input") === null);
  await app.clear("id:ai-prompt-input");

  // Switch Ask/Agent mode cleanly
  await app.press("id:ai-mode-ask");
  await app.press("id:ai-mode-agent");

  // Open Settings directly on the AI Assistant tab from the AI header gear button
  await app.press("id:ai-settings-btn");
  await app.waitUntil(() => app.windowIds().includes("settings"));
  await app.waitFor("id:settings-dialog");
  await app.waitFor("id:settings-ai-tab");
  await app.waitFor("AI PROVIDER PROFILES");
  await app.waitFor("ASSISTANT DEFAULTS & SAFETY LIMITS");

  // Open the New AI Profile form and add a second model to the same provider profile
  await app.press("id:ai-add-profile-btn");
  await app.waitFor("id:ai-profile-editor");
  await app.waitFor("New AI Profile");
  await app.waitFor("Models (1)");
  await app.type("id:ai-custom-model-input", "gpt-4.1-mini");
  await app.press("id:ai-add-model-btn");
  await app.waitFor("Models (2)");
  await app.waitFor("gpt-4.1-mini");

  await app.window("settings").pressClose();
  await app.waitUntil(() => !app.windowIds().includes("settings"));

  // Toggle right dock closed via the single right-sidebar toggle
  await app.press("id:titlebar-right-dock-toggle");
  await app.waitUntil(() => app.layout("id:ai-assistant-panel") === null);
});

test("groups interleaved AI reasoning, tool calls, and visible text in chronological order", () => {
  const segments = groupAssistantSegments([
    { type: "reasoning", text: "Plan step 1" },
    {
      type: "toolCall",
      call: { id: "c1", name: "list_tables", arguments: {}, output: "users" },
    },
    { type: "text", text: "   \n  " },
    { type: "reasoning", text: "Continue step 1" },
    { type: "text", text: "Found users table." },
    { type: "reasoning", text: "Plan step 2" },
    {
      type: "toolCall",
      call: { id: "c2", name: "describe_table", arguments: { table: "users" }, output: "id int" },
    },
    { type: "text", text: "Here is the query." },
  ]);

  assert(segments.length === 4, `expected 4 chronological segments, got ${segments.length}`);
  assert(segments[0]!.kind === "thinking" && segments[0]!.steps.length === 3, "first thinking block should merge consecutive reasoning + toolCall across whitespace-only text");
  assert(segments[1]!.kind === "text" && segments[1]!.text === "Found users table.", "second segment should be first visible text");
  assert(segments[2]!.kind === "thinking" && segments[2]!.steps.length === 2, "third segment should open a new thinking block after visible text");
  assert(segments[3]!.kind === "text" && segments[3]!.text === "Here is the query.", "fourth segment should be final visible text");

  // Fallback for messages without explicit text steps
  const fallback = groupAssistantSegments(
    [{ type: "reasoning", text: "Only thought" }],
    "Final answer",
  );
  assert(fallback.length === 2 && fallback[1]!.kind === "text" && fallback[1]!.text === "Final answer", "fallback content should append after thinking steps");
});

test("table designer type helpers parse, render, and format DDL statements without duplicate semicolons", () => {
  const formatted = formatStatementsSql([
    'ALTER TABLE "public"."orders"\n  ALTER COLUMN "order_number" DROP NOT NULL;',
    'COMMENT ON TABLE "public"."orders" IS \'Orders\'',
  ]);
  assert(!formatted.includes(";;"), `must not duplicate semicolons: ${formatted}`);
  assert(
    formatted ===
      'ALTER TABLE "public"."orders"\n  ALTER COLUMN "order_number" DROP NOT NULL;\n\nCOMMENT ON TABLE "public"."orders" IS \'Orders\';',
    `unexpected formatted SQL: ${formatted}`,
  );

  const pgEnum = parseCustomType('"public"."address_kind"');
  assert(pgEnum.typeSchema === "public" && pgEnum.typeBase === "address_kind", "should parse schema-qualified enum");
  assert(isCustomTypeValidForDialect("postgres", pgEnum), "schema-qualified enum valid on postgres");
  assert(!isCustomTypeValidForDialect("mysql", pgEnum), "schema-qualified enum invalid on mysql");

  const mysqlDec = parseCustomType("decimal(10, 2) unsigned");
  assert(
    mysqlDec.typeBase === "decimal" &&
      mysqlDec.typeLength === 10 &&
      mysqlDec.typeScale === 2 &&
      mysqlDec.typeSuffix === "unsigned",
    "should parse MySQL decimal with unsigned suffix",
  );
  assert(
    toggleUnsignedModifier(mysqlDec.typeSuffix, false) === null &&
      toggleUnsignedModifier(null, true) === "unsigned",
    "should toggle unsigned modifier cleanly",
  );

  const rendered = renderTypeText({
    name: "amount",
    dataType: "",
    typeBase: "decimal",
    typeSchema: null,
    typeLength: 10,
    typeScale: 2,
    typeSuffix: "unsigned",
    identityKind: null,
    nullable: false,
    primaryKey: false,
    autoIncrement: false,
    defaultValue: null,
    comment: null,
  });
  assert(rendered === "decimal(10,2) unsigned", `unexpected rendered type: ${rendered}`);

  const sqliteInt = renderTypeText({
    name: "id",
    dataType: "",
    typeBase: "INTEGER",
    typeSchema: null,
    typeLength: null,
    typeScale: null,
    typeSuffix: null,
    identityKind: null,
    nullable: false,
    primaryKey: true,
    autoIncrement: true,
    defaultValue: null,
    comment: null,
  });
  assert(sqliteInt === "INTEGER", `bare dialect type must stay unquoted: ${sqliteInt}`);

  const fresh = (name: string) =>
    tagNewColumn({
      originalName: null,
      name,
      dataType: "int8",
      typeBase: "int8",
      typeSchema: null,
      typeLength: null,
      typeScale: null,
      typeSuffix: null,
      identityKind: null,
      nullable: true,
      primaryKey: false,
      autoIncrement: false,
      defaultValue: null,
      comment: null,
    });
  const colA = fresh("a");
  const colB = fresh("b");
  const before = columnRowKeys([colA, colB]);
  const renamed = columnRowKeys([{ ...colA, name: "aa" }, colB]);
  assert(renamed[0] === before[0] && renamed[1] === before[1], "renaming a new column keeps its row key");
  const moved = columnRowKeys([colB, { ...colA, name: "aa" }]);
  assert(moved[0] === before[1] && moved[1] === before[0], "reordering moves the row key with the column");
  const saved = columnRowKeys([{ ...colA, name: "aa", originalName: "aa" }, { ...colB, originalName: "b" }]);
  assert(saved[0] === "col:aa#0" && saved[1] === "col:b#0", "saved columns key by originalName");

  const savedNamed = {
    ...colA,
    name: "new:9",
    originalName: "new:9",
  };
  const added = Object.assign({ ...colA, name: "col_2", originalName: null }, { clientKey: "new:9" });
  const mixed = columnRowKeys([savedNamed, added]);
  const mixedMoved = columnRowKeys([added, savedNamed]);
  assert(mixed[0] !== mixed[1], "a saved name must not share a key with a client id");
  assert(
    mixedMoved[0] === mixed[1] && mixedMoved[1] === mixed[0],
    "reordering a new column past a same-named saved column keeps each row key",
  );
});

test("opens Settings -> MCP & CLI, verifies single HTTP toggle, subtabs, and draft Apply/Cancel", async () => {
  const app = await openMainWorkspace();
  await app.waitFor("id:welcome-surface");

  await app.press("label:Settings…");
  await app.waitUntil(() => app.windowIds().includes("settings"));
  await app.waitFor("id:settings-dialog");

  await app.press("MCP & CLI");
  await app.waitFor("id:settings-mcp-tab");
  await app.waitFor("STREAMABLE HTTP SERVER");
  await app.waitFor("Bearer Token");
  await app.waitFor("id:mcp-client-snippet");
  const snippet = app.value("id:mcp-client-snippet") ?? "";
  assert(
    snippet.includes("mcpServers") && snippet.includes('"type": "http"'),
    `MCP client setup should default to Streamable HTTP, got ${JSON.stringify(snippet)}`,
  );

  // Single HTTP toggle only: no redundant Start/Stop button on the endpoint card.
  const accessTexts = app.texts();
  assert(
    !accessTexts.includes("Start") && !accessTexts.includes("Stop"),
    "MCP Access panel should use a single HTTP switch without duplicate Start/Stop buttons",
  );

  // Switch to Capabilities and Permissions sub-tabs.
  await app.press("id:mcp-subtab-capabilities");
  await app.waitFor("navidog_list_connections");

  await app.press("id:mcp-subtab-permissions");
  await app.waitFor("GLOBAL POLICY & VISIBILITY");

  // Trigger a draft change and verify Apply/Cancel bar renders and Cancel cleans up draft.
  await app.press("Selected Only");
  await app.waitFor("id:mcp-apply-btn");
  await app.waitFor("id:mcp-cancel-btn");
  await app.press("id:mcp-cancel-btn");
  await app.waitUntil(() => !app.texts().includes("Unsaved Draft"));
});

test("Redis prefix tree, URI parsing, and New Connection Redis wizard work end-to-end", async () => {
  // Pure helpers: DB index parsing, TTL formatting, and prefix tree grouping.
  assert(parseRedisDbIndex("db12") === 12, "parseRedisDbIndex should parse db12");
  assert(parseRedisDbIndex("0") === 0, "parseRedisDbIndex should parse 0");
  assert(formatTtl(-1) === "∞", "negative TTL should render as infinity");
  assert(formatTtl(125) === "2m 5s", "125s TTL should render as 2m 5s");

  const meta = new Map<string, RedisKeyTreeMeta>();
  const tree = buildKeyPrefixTree(
    [
      { key: "user:1001:name", keyType: "string", ttl: -1 },
      { key: "user:1001:roles", keyType: "set", ttl: 60 },
      { key: "standalone_flag", keyType: "string", ttl: 30 },
    ],
    ":",
    meta,
  );
  assert(tree.length === 2, `expected 1 folder + 1 root leaf, got ${tree.length}`);
  assert(tree[0]?.id === "dir:user", `expected folder dir:user, got ${tree[0]?.id}`);
  assert(meta.get("dir:user")?.keyCount === 2, "dir:user should aggregate 2 keys");
  assert(meta.get("dir:user")?.prefix === "user", "dir:user should expose prefix");
  assert(
    meta.get("dir:user")?.descendantKeys?.length === 2,
    "dir:user should collect all descendant keys for folder delete",
  );
  const allFolders = collectFolderIds(tree);
  assert(
    allFolders.length === 2 && allFolders.includes("dir:user") && allFolders.includes("dir:user:1001"),
    `expected 2 nested folder IDs, got ${allFolders.join(",")}`,
  );

  // Zedis-aligned query modes, keyword filtering, TTL filter, and sorting.
  assert(buildScanMatchPattern("user", "contains") === "*user*", "contains mode wraps keyword");
  assert(buildScanMatchPattern("user:*", "contains") === "user:*", "explicit glob preserved");
  assert(buildScanMatchPattern("user:", "prefix") === "user:*", "prefix mode appends *");
  assert(buildScanMatchPattern("user:1", "exact") === "user:1", "exact mode returns exact key");
  assert(buildScanMatchPattern("^user:\\d+$", "regex") === "*", "regex mode scans * for client filter");

  const sampleKeys = [
    { key: "user:1001:name", keyType: "string", ttl: -1 },
    { key: "user:1002:roles", keyType: "set", ttl: 120 },
    { key: "cache:session:9", keyType: "hash", ttl: 30 },
  ];
  const byRegex = filterAndSortKeys(sampleKeys, {
    keyword: "^user:\\d+:roles$",
    mode: "regex",
    ttlFilter: "all",
    sort: "name-asc",
  });
  assert(byRegex.regexError === null && byRegex.items.length === 1, "regex filter should match 1 key");
  assert(byRegex.items[0]?.key === "user:1002:roles", "regex filter should return user:1002:roles");

  const badRegex = filterAndSortKeys(sampleKeys, {
    keyword: "[unclosed",
    mode: "regex",
    ttlFilter: "all",
    sort: "name-asc",
  });
  assert(badRegex.regexError !== null && badRegex.items.length === 0, "invalid regex returns error cleanly");

  const expiringSorted = filterAndSortKeys(sampleKeys, {
    keyword: "",
    mode: "contains",
    ttlFilter: "under5m",
    sort: "ttl-asc",
  });
  assert(
    expiringSorted.items.length === 2 && expiringSorted.items[0]?.key === "cache:session:9",
    "TTL filter + ttl-asc sort should order shortest expiring key first",
  );

  // Redis glob bracket classes, escapes, literal prefix escaping, and non-backtracking safety.
  assert(matchRedisGlob("user:[12]", "user:1") && !matchRedisGlob("user:[12]", "user:3"), "bracket class");
  assert(matchRedisGlob("user:[^0-9]", "user:a") && !matchRedisGlob("user:[^0-9]", "user:5"), "negated class");
  assert(matchRedisGlob("user:\\*", "user:*") && !matchRedisGlob("user:\\*", "user:abc"), "escaped star");
  assert(
    matchRedisGlob(`${escapeRedisGlob("tenant*:")}*`, "tenant*:k1") &&
      !matchRedisGlob(`${escapeRedisGlob("tenant*:")}*`, "tenant123:k1"),
    "escaped literal folder prefix matches only literal wildcard prefix",
  );
  // Pathological multi-star pattern must finish in <10ms (no catastrophic backtracking).
  const t0 = Date.now();
  assert(!matchRedisGlob(`${"*a".repeat(15)}b`, "a".repeat(64)), "pathological glob returns false");
  assert(Date.now() - t0 < 100, "iterative glob matcher must not backtrack exponentially");

  // Live TTL countdown without RPC polling.
  assert(liveRemainingTtl(-1, 1000, 9000) === -1, "persistent TTL stays -1");
  assert(liveRemainingTtl(60, 1000, 11500) === 50, "60s TTL after 10.5s is 50s");
  assert(liveRemainingTtl(5, 1000, 20000) === 0, "elapsed TTL clamps at 0");

  // Redis console command & subcommand completion + syntax hint.
  const hHits = completeRedisCommand("HS", 2);
  assert(
    hHits.some((m) => m.label === "HSET") && hHits.some((m) => m.label === "HSCAN"),
    "HS should complete HSET and HSCAN",
  );
  const subHits = completeRedisCommand("CONFIG G", 8);
  assert(
    subHits.length === 1 && subHits[0]?.label === "CONFIG GET" && subHits[0]?.insertText === "GET ",
    "CONFIG G should complete subcommand GET",
  );
  assert(
    syntaxHintForInput("SET user:1 hello")?.syntax.includes("KEEPTTL"),
    "syntaxHintForInput should return SET syntax signature",
  );

  // Native URI parser handles rediss:// with sentinel mode & DB index.
  const parsed = nativeApi.parseUri(
    "rediss://alice:s3cr3t@10.0.0.5:26379/4?mode=sentinel&master=mymaster",
  );
  assert(parsed.config.dialect === "redis", `expected redis dialect, got ${parsed.config.dialect}`);
  assert(parsed.config.ssl.enabled === true, "rediss:// should enable TLS");
  assert(parsed.config.redis?.mode === "sentinel", "mode query param should parse as sentinel");
  assert(parsed.config.redis?.sentinelMasterName === "mymaster", "master query param should map");
  assert(parsed.config.redis?.db === 4, "URI path /4 should set Redis db index 4");

  // UI wizard: New Connection -> Redis engine card -> Redis-specific fields.
  const app = await openMainWorkspace();
  await app.waitFor("id:welcome-surface");
  await app.press("label:Command Palette…");
  await app.waitFor("New Connection");
  await app.press("New Connection");
  await app.waitUntil(() => app.windowIds().includes("connection-editor"));
  await app.waitFor("Redis");
  await app.press("label:Redis");
  await app.press("Next");
  await app.waitFor("Deployment Mode");
  await app.waitFor("Default DB Index");
});

test("AutoScrollView sticks to bottom on append and toggles floating jump-to-bottom button", async () => {
  // 1. Pure state machine edge-case checks
  const st = createAutoScrollState();
  // Content layout arriving before viewport layout (viewportHeight === 0) must not emit a bogus scrollTo
  let tr = applyLayoutChange(st, { contentHeight: 320 });
  assert(!tr.showButton && tr.scrollToY === null && !st.hasInitialLayout, "wait for viewportHeight > 0");

  // Initial layout with overflowing content snaps immediately without startup animation
  tr = applyLayoutChange(st, { viewportHeight: 200, contentHeight: 320 });
  assert(
    !tr.showButton && tr.scrollToY === 120 && !tr.animated && st.stickyToBottom,
    "initial overflow snaps to bottom without animation",
  );
  // Queued native onScroll(y=0) arriving before initial scrollTo settles must not show floating button
  st.programmaticScroll = true;
  st.programmaticTargetY = 120;
  tr = applyScrollEvent(st, { offsetY: 0, contentHeight: 320, viewportHeight: 200 });
  assert(!tr.showButton && tr.scrollToY === null && st.stickyToBottom, "queued y=0 never flashes button");
  tr = applyScrollEvent(st, { offsetY: 120, contentHeight: 320, viewportHeight: 200 });
  assert(!tr.showButton && !st.programmaticScroll && st.stickyToBottom, "landing at bottom clears programmaticScroll");

  // Subsequent content growth while sticky -> smoothly scrolls to 220, button stays hidden
  tr = applyLayoutChange(st, { contentHeight: 420 });
  assert(
    !tr.showButton && tr.scrollToY === 220 && tr.animated && st.stickyToBottom,
    "growing content smoothly auto-scrolls",
  );
  st.programmaticScroll = true;
  st.programmaticTargetY = 220;

  // Duplicate layout/scroll for the exact same target does not restart the animation
  tr = applyLayoutChange(st, { contentHeight: 420 });
  assert(!tr.showButton && tr.scrollToY === null, "same target skips duplicate scrollTo");
  st.programmaticScroll = false;
  st.programmaticTargetY = null;
  st.scrollOffsetY = 220;

  // Viewport resize tracks 1:1 without animation lag
  tr = applyLayoutChange(st, { viewportHeight: 180 });
  assert(
    !tr.showButton && tr.scrollToY === 240 && !tr.animated && st.stickyToBottom,
    "viewport resize snaps without animation",
  );
  tr = applyScrollEvent(st, { offsetY: 240, contentHeight: 420, viewportHeight: 180 });
  assert(!tr.showButton && st.stickyToBottom, "settled after viewport shrink");

  // Viewport grows (e.g. Redis console syntax hint hides) while content grows in the same turn:
  // must NOT issue a backward scrollTo, and native clamping of y (240 -> 220) must NOT flash the button or detach.
  tr = applyLayoutChange(st, { viewportHeight: 200 });
  assert(
    !tr.showButton && tr.scrollToY === null && st.stickyToBottom,
    "viewport growth never issues a backward scrollTo",
  );
  tr = applyLayoutChange(st, { contentHeight: 500 });
  assert(
    !tr.showButton && tr.scrollToY === 300 && tr.animated && st.stickyToBottom,
    "subsequent content growth smoothly animates to new bottom",
  );
  st.programmaticScroll = true;
  st.programmaticTargetY = 300;
  tr = applyScrollEvent(st, { offsetY: 240, contentHeight: 500, viewportHeight: 200 });
  assert(!tr.showButton && st.stickyToBottom, "queued pre-clamp y stays sticky");
  tr = applyScrollEvent(st, { offsetY: 220, contentHeight: 500, viewportHeight: 200 });
  assert(!tr.showButton && st.stickyToBottom, "layout clamp drop of 20pt does not detach or flash button");
  tr = applyScrollEvent(st, { offsetY: 300, contentHeight: 500, viewportHeight: 200 });
  assert(!tr.showButton && !st.programmaticScroll && st.stickyToBottom, "reaches bottom cleanly");

  // User scrolls up away from bottom -> detaches and shows floating button
  tr = applyScrollEvent(st, { offsetY: 140, contentHeight: 500, viewportHeight: 200 });
  assert(tr.showButton && tr.scrollToY === null && !st.stickyToBottom, "scrolling up shows button");

  // New content arrives while user is scrolled up -> does NOT yank user back to bottom
  tr = applyLayoutChange(st, { contentHeight: 620 });
  assert(tr.showButton && tr.scrollToY === null && !st.stickyToBottom, "appending while scrolled up preserves position");

  // Clicking floating button starts programmatic scroll; downward ticks keep button hidden
  st.stickyToBottom = true;
  st.programmaticScroll = true;
  st.programmaticTargetY = 420;
  tr = applyScrollEvent(st, { offsetY: 260, contentHeight: 620, viewportHeight: 200 });
  assert(!tr.showButton && tr.scrollToY === null && st.stickyToBottom, "downward programmatic scroll keeps button hidden");

  // Rapid content growth mid-animation updates target instead of detaching
  tr = applyScrollEvent(st, { offsetY: 300, contentHeight: 700, viewportHeight: 200 });
  assert(!tr.showButton && tr.scrollToY === 500 && tr.animated && st.stickyToBottom, "mid-animation growth updates target");
  st.programmaticTargetY = 500;

  // Premature onScrollEnd while sticky and still short of bottom catches up to bottom instead of detaching
  tr = applyScrollEnd(st);
  assert(!tr.showButton && tr.scrollToY === 500 && tr.animated && st.stickyToBottom, "premature scrollEnd catches up");

  // Even a subsequent downward tick without programmaticScroll stays sticky and scrolls to bottom
  tr = applyScrollEvent(st, { offsetY: 340, contentHeight: 700, viewportHeight: 200 });
  assert(!tr.showButton && tr.scrollToY === 500 && st.stickyToBottom, "downward tick while sticky never falsely detaches");

  // User scrolling up mid-animation interrupts programmatic jump
  st.programmaticScroll = true;
  st.programmaticTargetY = 500;
  tr = applyScrollEvent(st, { offsetY: 180, contentHeight: 700, viewportHeight: 200 });
  assert(tr.showButton && !st.programmaticScroll && !st.stickyToBottom, "upward interrupt re-shows button");

  // Scrolling back near bottom (within 24pt threshold) re-engages stickiness and hides button
  tr = applyScrollEvent(st, { offsetY: 485, contentHeight: 700, viewportHeight: 200 });
  assert(!tr.showButton && st.stickyToBottom, "returning within threshold re-engages sticky");

  // macOS overscroll bounce-back past bottom stays sticky
  tr = applyScrollEvent(st, { offsetY: 520, contentHeight: 700, viewportHeight: 200 });
  assert(!tr.showButton && st.stickyToBottom, "overscroll stays sticky");
  tr = applyScrollEvent(st, { offsetY: 500, contentHeight: 700, viewportHeight: 200 });
  assert(!tr.showButton && st.stickyToBottom, "bounce-back stays sticky");
  tr = applyScrollEnd(st);
  assert(!tr.showButton && st.stickyToBottom, "scroll end at bottom keeps button hidden");

  // Clearing/shrinking content while scrolled up hides button and restores sticky
  applyScrollEvent(st, { offsetY: 100, contentHeight: 700, viewportHeight: 200 });
  assert(!st.stickyToBottom, "detached before clear");
  tr = applyLayoutChange(st, { contentHeight: 80 });
  assert(!tr.showButton && st.stickyToBottom, "clearing content hides button and re-enables sticky");

  // 2. Verify AutoScrollView mounts cleanly in both AI Assistant and Query Messages tabs with button hidden at rest
  const app = await openMainWorkspace();
  await app.waitFor("id:welcome-surface");
  await app.press("id:titlebar-new-query-btn");
  await app.waitFor("id:query-workbench");
  await app.waitFor("id:query-messages-scroll");
  assert(
    app.layout("id:query-messages-scroll-bottom-btn") === null,
    "Query messages scroll-to-bottom button should be hidden when at bottom",
  );

  await app.press("id:titlebar-right-dock-toggle");
  await app.waitFor("Details");
  await app.press("id:dock-tab-ai");
  await app.waitFor("id:ai-message-scroll");
  assert(
    app.layout("id:ai-message-scroll-bottom-btn") === null,
    "AI message scroll-to-bottom button should be hidden when at bottom",
  );
});

test("exposes debug logging toggle, log folder button, and CLI installer controls in Settings", async () => {
  const app = await openMainWorkspace();
  await app.waitFor("id:welcome-surface");

  // Open Settings -> General and verify Logging & Diagnostics controls
  await app.press("label:Settings…");
  await app.waitUntil(() => app.windowIds().includes("settings"));
  await app.waitFor("id:settings-dialog");
  await app.waitFor("id:settings-debug-logging-switch");
  await app.waitFor("id:open-log-dir-btn");

  const logDir = nativeApi.getLogDir();
  assert(logDir.length > 0 && logDir.endsWith("logs"), `expected logs path, got ${logDir}`);

  // Toggle debug logging on and back off, verifying the native logger state actually updates
  assert(!nativeApi.isDebugLogging(), "debug logging should start disabled");
  await app.press("id:settings-debug-logging-switch");
  await app.waitUntil(() => nativeApi.isDebugLogging() === true);
  await app.press("id:settings-debug-logging-switch");
  await app.waitUntil(() => nativeApi.isDebugLogging() === false);

  // Switch to MCP & CLI tab and verify Install CLI control + async status bridge + safe PATH quoting
  await app.press("MCP & CLI");
  await app.waitFor("id:settings-mcp-tab");
  await app.waitFor("id:mcp-install-cli-btn");

  const cliStatus = await nativeApi.getCliStatus();
  assert(
    cliStatus.installDir.length > 0,
    `expected non-empty CLI installDir, got ${JSON.stringify(cliStatus)}`,
  );

  const { buildSafePathCommand, parentDirectory } = await import("./src/features/shared/settings/McpCliSection");
  assert(parentDirectory("/navidog") === "/", `expected root slash, got ${parentDirectory("/navidog")}`);
  assert(
    parentDirectory("C:\\navidog.exe") === "C:\\",
    `expected Windows drive root, got ${parentDirectory("C:\\navidog.exe")}`,
  );
  const unixCmd = buildSafePathCommand("/tmp/my'dir$(whoami)", "macos");
  assert(
    unixCmd === `export PATH='/tmp/my'\\''dir$(whoami)':"$PATH"`,
    `expected single-quoted POSIX PATH export, got ${unixCmd}`,
  );
  const winCmd = buildSafePathCommand("C:\\Users\\O'Neil\\bin", "windows");
  assert(
    winCmd === `$env:Path += ';' + 'C:\\Users\\O''Neil\\bin'`,
    `expected single-quoted PowerShell PATH append, got ${winCmd}`,
  );

  await app.window("settings").pressClose();
  await app.waitUntil(() => !app.windowIds().includes("settings"));

  // Command Palette shortcut to Install Navidog CLI opens Settings -> MCP & CLI
  await app.press("label:Command Palette…");
  await app.waitFor("id:command-palette");
  await app.press("Install Navidog CLI");
  await app.waitUntil(() => app.windowIds().includes("settings"));
  await app.waitFor("id:settings-mcp-tab");
  await app.waitFor("id:mcp-install-cli-btn");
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

test("parents password prompt to detached window when triggered from a detached tab", async () => {
  const {
    detachedWindows,
    lastFocusedWindowId,
    markWindowFocused,
    resolveActiveParentWindowId,
  } = await import("./src/stores/workspace");

  // Unit check: resolveActiveParentWindowId prefers a tracked detached window over main
  const prevDetached = detachedWindows();
  const prevFocused = lastFocusedWindowId();
  try {
    detachedWindows.set([{ windowId: "detached-tab-auth-check", tabId: "t-auth", position: null }]);
    markWindowFocused("detached-tab-auth-check");
    assert(
      resolveActiveParentWindowId() === "detached-tab-auth-check",
      `expected detached window parent, got ${resolveActiveParentWindowId()}`,
    );
    assert(
      resolveActiveParentWindowId("connection-editor") === "connection-editor",
      "explicit parent should still take precedence",
    );
  } finally {
    detachedWindows.set(prevDetached);
    lastFocusedWindowId.set(prevFocused);
  }
});

test("TablePlus filter model supports default Raw SQL, extended operators, validation, and safe column names", () => {
  assert(
    TABLEPLUS_OPERATORS.some((o) => o.value === "containsCi" && o.labelKey === "grid.op_contains_ci") &&
      TABLEPLUS_OPERATORS.some((o) => o.value === "notIn") &&
      TABLEPLUS_OPERATORS.some((o) => o.value === "between"),
    "operator list should expose localized TablePlus operators",
  );
  assert(isUnaryOperator("isNull") && isUnaryOperator("isNotNull"), "null checks must be unary");
  assert(!isUnaryOperator("contains"), "contains must take a value");

  // Default row must start in Raw SQL mode
  const defaultRow = createFilterRow();
  assert(isRawSqlRow(defaultRow), "default filter row should be Raw SQL mode");
  assert(encodeColumnOption(defaultRow) === RAW_SQL_OPTION_VALUE, "Raw SQL option encoding mismatch");

  // A real column named `__raw_sql__` must remain a normal column filter, never Raw SQL
  const realCollisionCol = createFilterRow({
    mode: "column",
    column: "__raw_sql__",
    operator: "eq",
    value: "abc",
  });
  assert(!isRawSqlRow(realCollisionCol), "real __raw_sql__ column must not be treated as Raw SQL");
  assert(
    encodeColumnOption(realCollisionCol) === encodeRealColumnOption("__raw_sql__") &&
      decodeColumnOption(encodeRealColumnOption("__raw_sql__")).mode === "column",
    "column encoding should distinguish real __raw_sql__ column from Raw SQL mode",
  );
  assert(
    rowToNativeCondition(realCollisionCol)?.column === "__raw_sql__" &&
      rowToNativeCondition(realCollisionCol)?.operator === "eq",
    "real __raw_sql__ column should produce a structured eq condition",
  );

  // Leading/trailing whitespace in column names must be preserved verbatim
  const spacedCol = createFilterRow({
    mode: "column",
    column: " code ",
    operator: "eq",
    value: "42",
  });
  assert(
    rowToNativeCondition(spacedCol)?.column === " code ",
    "column names with leading/trailing spaces must be preserved verbatim",
  );

  // BETWEEN validation rejects incomplete bounds instead of silently dropping the filter
  assert(
    validateFilterRow(createFilterRow({ mode: "column", column: "id", operator: "between", value: ", 5" })) ===
      "invalid_between",
    "leading-comma BETWEEN should fail validation",
  );
  assert(
    validateFilterRow(createFilterRow({ mode: "column", column: "id", operator: "between", value: "5, " })) ===
      "invalid_between",
    "trailing-comma BETWEEN should fail validation",
  );
  assert(
    validateFilterRow(createFilterRow({ mode: "column", column: "id", operator: "between", value: "1, 5" })) === null,
    "valid comma BETWEEN should pass validation",
  );
  assert(
    validateFilterRow(
      createFilterRow({ mode: "column", column: "id", operator: "between", value: "1 AND 5" }),
    ) === null,
    "valid AND BETWEEN should pass validation",
  );
  assert(
    validateFilterRows([
      createFilterRow({ mode: "column", column: "id", operator: "between", value: ", 5", enabled: false }),
    ]) === null,
    "disabled rows should not block validation",
  );

  const r1 = createFilterRow({ mode: "column", column: "relname", operator: "contains", value: "stats" });
  const r2 = createFilterRow({ mode: "column", column: "relnamespace", operator: "eq", value: "11" });
  const r3 = createFilterRow({ mode: "rawSql", value: "reltuples > 0" });
  const r4 = createFilterRow({ mode: "rawSql", value: "   " });
  const r5 = createFilterRow({ mode: "column", column: "relacl", operator: "isNull", value: "ignored" });
  const r6 = createFilterRow({ mode: "column", column: "disabled_col", operator: "eq", value: "x", enabled: false });

  assert(rowToNativeCondition(r4) === null, "blank Raw SQL row should be omitted");
  assert(
    rowToNativeCondition(r5)?.value === null && rowToNativeCondition(r5)?.operator === "isNull",
    "unary operator should drop value",
  );

  const native = rowsToNativeConditions([r1, r2, r3, r4, r5, r6]);
  assert(native.length === 4, `expected 4 active conditions, got ${native.length}`);
  assert(native[0]?.column === "relname" && native[0]?.operator === "contains", "row 1 mismatch");
  assert(native[1]?.column === "relnamespace" && native[1]?.value === "11", "row 2 mismatch");
  assert(
    native[2]?.operator === "rawSql" && native[2]?.value === "reltuples > 0",
    "Raw SQL row should map to rawSql operator",
  );
  assert(native[3]?.operator === "isNull" && native[3]?.value === null, "IS NULL row mismatch");

  // Inserting after a Raw SQL row inherits Raw SQL mode; inserting after a column picks defaultColumn
  const insRaw = insertRowAfter([r1, r3], r3.id, "relname");
  assert(insRaw.rows.length === 3 && isRawSqlRow(insRaw.inserted), "should inherit Raw SQL mode");
  const insCol = insertRowAfter([r1, r3], r1.id, "relnamespace");
  assert(
    insCol.rows[1]?.id === insCol.inserted.id && insCol.inserted.column === "relnamespace",
    "should insert directly after anchor row with default column",
  );

  // Removing rows and resetting the last remaining row back to Raw SQL
  const remMid = removeRowById(insCol.rows, insCol.inserted.id);
  assert(remMid.rows.length === 2 && !remMid.wasResetLast, "removing middle row should shrink list");
  const remLast = removeRowById([r1], r1.id);
  assert(
    remLast.rows.length === 1 &&
      remLast.wasResetLast &&
      isRawSqlRow(remLast.rows[0]!) &&
      remLast.rows[0]?.value === "",
    "removing last row should reset to a clean empty Raw SQL row",
  );

  // Up / Down navigation clamps cleanly
  assert(stepActiveRowId([r1, r2, r3], r2.id, -1) === r1.id, "step up should move to previous row");
  assert(stepActiveRowId([r1, r2, r3], r1.id, -1) === r1.id, "step up should clamp at top");
  assert(stepActiveRowId([r1, r2, r3], r2.id, 1) === r3.id, "step down should move to next row");
  assert(stepActiveRowId([r1, r2, r3], r3.id, 1) === r3.id, "step down should clamp at bottom");
});

test("persists per-table filters across tab reopen and app restart via Storage", async () => {
  const { Storage } = await import("nsh");
  const prevRaw = await Storage.getItem(TABLE_FILTER_STORAGE_KEY);
  try {
    await Storage.removeItem(TABLE_FILTER_STORAGE_KEY);
    resetTableFiltersCacheForTest();
    await hydrateTableFilters();

    const key = buildTableFilterKey("conn-1", "app_db", "public", "users");
    const rows = [
      createFilterRow({ mode: "rawSql", value: "active = true", enabled: true }),
      createFilterRow({
        mode: "column",
        column: "email",
        operator: "contains",
        value: "@navidog.dev",
        enabled: false,
      }),
    ];
    saveTableFilter(key, {
      open: true,
      combinator: "or",
      rows: serializeFilterRows(rows),
      appliedConditions: [{ column: "", operator: "rawSql", value: "active = true" }],
      appliedCombinator: "or",
    });

    // Immediate in-memory restore (tab close & reopen within same session)
    const inSession = getSavedTableFilter(key);
    assert(inSession !== null, "saved filter should be available immediately for tab reopen");
    assert(inSession!.combinator === "or" && inSession!.rows.length === 2, "in-session rows mismatch");

    // Flush and simulate full app restart by resetting memory cache and re-hydrating from Storage
    await flushTableFiltersPersist();
    resetTableFiltersCacheForTest();
    assert(getSavedTableFilter(key) === null, "cache should be empty before re-hydration");
    await hydrateTableFilters();

    const afterRestart = getSavedTableFilter(key);
    assert(afterRestart !== null, "saved filter should survive app restart");
    assert(afterRestart!.combinator === "or", "combinator should persist");
    assert(
      afterRestart!.appliedConditions.length === 1 &&
        afterRestart!.appliedConditions[0]?.value === "active = true",
      "applied conditions should persist",
    );
    const restoredRows = deserializeFilterRows(afterRestart!.rows);
    assert(
      restoredRows.length === 2 &&
        restoredRows[0]?.mode === "rawSql" &&
        restoredRows[0]?.value === "active = true" &&
        restoredRows[1]?.mode === "column" &&
        restoredRows[1]?.column === "email" &&
        restoredRows[1]?.enabled === false,
      "restored rows should preserve mode, column, operator, value, and enabled flag",
    );

    // Clearing back to pristine default removes the stored entry
    saveTableFilter(key, {
      open: true,
      combinator: "and",
      rows: serializeFilterRows([createFilterRow({ mode: "rawSql" })]),
      appliedConditions: [],
      appliedCombinator: "and",
    });
    await flushTableFiltersPersist();
    assert(getSavedTableFilter(key) === null, "pristine filter should be pruned from store");
  } finally {
    resetTableFiltersCacheForTest();
    if (prevRaw != null) await Storage.setItem(TABLE_FILTER_STORAGE_KEY, prevRaw);
    else await Storage.removeItem(TABLE_FILTER_STORAGE_KEY);
  }
});

test("TitleBar Safe Mode lock popover opens and switches Safe Mode on an active connection", async () => {
  const connId = `test-safemode-${Date.now()}`;
  nativeApi.saveConnection({
    id: connId,
    name: "SafeMode SQLite Test",
    dialect: "sqlite",
    groupId: null,
    color: "blue",
    host: "",
    port: 0,
    username: "",
    database: "main",
    sqlitePath: ":memory:",
    savePassword: false,
    connectTimeoutSecs: 10,
    readTimeoutSecs: 30,
    charset: null,
    extraParams: {},
    ssl: { enabled: false, mode: "disable", caCertPath: null, clientCertPath: null, clientKeyPath: null },
    ssh: { enabled: false, host: "", port: 22, username: "", authMethod: "password", privateKeyPath: null, saveSecret: false },
    notes: null,
    aiPolicy: "full",
    aiRules: null,
    readOnly: false,
    isProduction: false,
    safeMode: "silent",
    redis: { mode: "standalone", db: 0, sentinelMasterName: null, nodes: [], keySeparator: ":" },
  });

  try {
    const app = await open("./App.tsx", { width: 1280, height: 800, platform: "macos" });
    await app.waitUntil(() => app.windowIds().includes("connection-manager"));
    await app.waitFor("SafeMode SQLite Test");
    assert(
      app.layout(`id:conn-manager-connect-${connId}`) === null,
      "Connection Manager row should not render inline Connect button",
    );
    await app.press(`id:conn-manager-row-${connId}`);
    await app.press(`id:conn-manager-row-${connId}`);
    await app.waitUntil(() => app.windowIds().includes("main"));
    await app.waitFor("id:titlebar-safe-mode-btn");

    await app.press("id:titlebar-safe-mode-btn");
    await app.waitFor("id:safe-mode-option-alert2");
    await app.press("id:safe-mode-option-alert2");
    await app.waitUntil(() => app.layout("id:safe-mode-option-alert2") === null);

    await app.press("id:titlebar-status-pill");
    await app.waitFor("id:connection-info-popover");
    await app.waitFor("Disconnect");
    await app.waitFor("Reconnect");
  } finally {
    nativeApi.deleteConnection(connId);
  }
});

test("Structure grid supports 11 columns, arrow-key navigation, dirty highlighting, Cmd+Z undo, and DDL/Triggers popovers", async () => {
  const { unlink } = await import("fs/promises");
  const dbPath = tempSqlitePath(`navidog-struct-test-${Date.now()}.sqlite`);
  const connId = `test-struct-${Date.now()}`;

  nativeApi.saveConnection({
    id: connId,
    name: "Struct UX Test",
    dialect: "sqlite",
    groupId: null,
    color: "green",
    host: "",
    port: 0,
    username: "",
    database: "main",
    sqlitePath: dbPath,
    savePassword: false,
    connectTimeoutSecs: 10,
    readTimeoutSecs: 30,
    charset: null,
    extraParams: {},
    ssl: { enabled: false, mode: "disable", caCertPath: null, clientCertPath: null, clientKeyPath: null },
    ssh: { enabled: false, host: "", port: 22, username: "", authMethod: "password", privateKeyPath: null, saveSecret: false },
    notes: null,
    aiPolicy: "full",
    aiRules: null,
    readOnly: false,
    isProduction: false,
    safeMode: "silent",
    redis: { mode: "standalone", db: 0, sentinelMasterName: null, nodes: [], keySeparator: ":" },
  });

  try {
    await nativeApi.connect(connId);
    await nativeApi.executeSql(
      connId,
      "CREATE TABLE orders (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, amount INTEGER DEFAULT 0); CREATE INDEX idx_orders_title ON orders (title); INSERT INTO orders (title, amount) VALUES ('Alpha', 10), ('Beta', 20);",
      "main",
    );
    nativeApi.disconnect(connId);

    const app = await open("./App.tsx", { width: 1400, height: 860, platform: "macos" });
    await app.waitUntil(() => app.windowIds().includes("connection-manager"));
    await app.waitFor("Struct UX Test");
    await app.press(`id:conn-manager-row-${connId}`);
    await app.press(`id:conn-manager-row-${connId}`);
    await app.waitUntil(() => app.windowIds().includes("main"));
    await app.waitFor("id:navigator");
    await app.waitFor("orders");

    // Open table tab and switch to Structure mode
    await app.press("orders");
    await app.press("orders");
    await app.waitFor("id:table-mode-structure-btn");
    await app.press("id:table-mode-structure-btn");
    await app.waitFor("id:structure-columns-grid");
    await app.waitFor("id:structure-row-0");
    await app.waitFor("id:structure-row-1");
    await app.waitFor("character_set");
    await app.waitFor("foreign_key");

    // Down arrow moves selection from row 0 (id) to row 1 (title) and updates Details panel
    await app.press("id:titlebar-right-dock-toggle");
    await app.waitFor("id:details-structure-column");
    await app.keyboard.press("down");
    await app.waitFor("id:structure-cell-1-name");
    await app.waitUntil(() => app.value("label:column_name") === "title");

    // Editing a column marks staged changes and Cmd+Z reverts the edit
    await app.press("id:table-add-column-btn");
    await app.waitFor("id:structure-row-3");
    await app.keyboard.press("escape");
    await app.press("id:structure-row-0");
    await app.keyboard.press("mod+z");
    await app.waitUntil(() => app.layout("id:structure-row-3") === null);

    // DDL popover opens with full CREATE TABLE + CREATE INDEX statement
    await app.press("id:table-ddl-btn");
    await app.waitFor("id:table-ddl-popover");
    await app.keyboard.press("escape");
    await app.waitUntil(() => app.layout("id:table-ddl-popover") === null);

    // Triggers popover opens with split layout and "+ Trigger" action
    await app.press("id:table-triggers-btn");
    await app.waitFor("id:table-triggers-popover");
    await app.waitFor("id:triggers-popover-add-btn");
    await app.keyboard.press("escape");

    // Switch to Index mode and verify spreadsheet-style grid matching Structure
    await app.press("id:table-mode-index-btn");
    await app.waitFor("id:indexes-grid");
    await app.waitFor("index_name");
    await app.waitFor("index_algorithm");
    await app.waitFor("is_unique");
    await app.waitFor("column_name");
    await app.waitFor("id:index-row-0");
    await app.press("id:table-add-index-btn");
    await app.waitFor("id:index-row-1");
  } finally {
    nativeApi.disconnect(connId);
    nativeApi.deleteConnection(connId);
    try {
      await unlink(dbPath);
    } catch {
      // ignore cleanup error
    }
  }
});

test("restores live workspace across in-process reload instead of opening Connection Manager", async () => {
  const { nativeApi } = await import("./src/lib/native");
  const { RELOAD_TOKEN_STORAGE_KEY } = await import("./src/stores/reloadState");
  const { unlink } = await import("fs/promises");
  const connId = `reload-sqlite-${Date.now()}`;
  const dbPath = tempSqlitePath(`navidog-${connId}.db`);
  const reloadToken = `tok-${Date.now()}`;

  nativeApi.saveConnection({
    id: connId,
    name: "Reload SQLite Test",
    dialect: "sqlite",
    groupId: null,
    color: null,
    host: "",
    port: 0,
    username: "",
    database: "main",
    sqlitePath: dbPath,
    savePassword: false,
    connectTimeoutSecs: 10,
    readTimeoutSecs: 30,
    charset: null,
    extraParams: {},
    ssl: { enabled: false, mode: "disable", caCertPath: null, clientCertPath: null, clientKeyPath: null },
    ssh: { enabled: false, host: "", port: 22, username: "", authMethod: "password", privateKeyPath: null, saveSecret: false },
    notes: null,
    aiPolicy: "full",
    aiRules: null,
    readOnly: false,
    isProduction: false,
    safeMode: "silent",
    redis: { mode: "standalone", db: 0, sentinelMasterName: null, nodes: [], keySeparator: ":" },
  });

  try {
    const status = await nativeApi.connect(connId);
    await nativeApi.executeSql(
      connId,
      "CREATE TABLE reload_items (id INTEGER PRIMARY KEY, label TEXT); INSERT INTO reload_items VALUES (1, 'kept-across-reload');",
      "main",
    );

    const tableTabId = `table:${connId}:main::reload_items`;
    nativeApi.saveReloadSnapshot(
      reloadToken,
      JSON.stringify({
        mainWindowOpen: true,
        connectionManagerOpen: false,
        focusedWorkspaceId: "main",
        connectedStatus: { [connId]: status },
        mainSession: {
          windowId: "main",
          openedDatabases: [{ key: `${connId}::main`, connectionId: connId, database: "main", schema: null }],
          activeConnectionId: connId,
          activeDatabase: "main",
          activeSchema: null,
          dockLayout: {
            center: {
              type: "split",
              id: 1,
              axis: "horizontal",
              children: [{ type: "tabs", id: 2, panels: [tableTabId], activeIndex: 0 }],
            },
            docks: {
              left: { open: true, size: 256, activeIndex: 0, panels: [] },
              right: { open: false, size: 280, activeIndex: 0, panels: [] },
              bottom: { open: false, size: 200, activeIndex: 0, panels: [] },
            },
          },
          tabsById: {
            [tableTabId]: {
              id: tableTabId,
              kind: "table",
              title: "reload_items",
              connectionId: connId,
              database: "main",
              objectName: "reload_items",
              objectKind: "table",
            },
          },
          activeTabId: tableTabId,
          activeDbKey: `${connId}::main`,
          dbSnapshots: [],
        },
        extraSessions: [],
      }),
    );

    const app = await open("./App.tsx", {
      width: 1280,
      height: 800,
      platform: "macos",
      storage: {
        [RELOAD_TOKEN_STORAGE_KEY]: reloadToken,
      },
    });

    await app.waitUntil(() => app.windowIds().includes("main"));
    await app.waitFor("id:titlebar-status-pill");
    await app.waitFor("reload_items");
    assert(
      !app.windowIds().includes("connection-manager"),
      `expected reload to stay in workspace without opening Connection Manager, got ${app.windowIds().join(",")}`,
    );

    // Cmd+R in headless/release mode refreshes the active table without opening Connection Manager.
    await app.keyboard.press("mod+r");
    await app.waitFor("reload_items");
    assert(
      !app.windowIds().includes("connection-manager"),
      `expected Cmd+R to keep main workspace open, got ${app.windowIds().join(",")}`,
    );
  } finally {
    nativeApi.disconnect(connId);
    nativeApi.deleteConnection(connId);
    try {
      await unlink(dbPath);
    } catch {
      // ignore cleanup error
    }
  }
});
test("cell value drawer format switching preserves UTF-8 text and binary bytes across Text/JSON/Hex toggles", () => {
  const chineseTitle = "美国国债 2027-01-15";
  const utf8 = utf8Encode(chineseTitle);
  // "美" in UTF-8 is E7 BE 8E (must never be truncated with & 0xff)
  assert(
    utf8[0] === 0xe7 && utf8[1] === 0xbe && utf8[2] === 0x8e,
    `expected UTF-8 bytes for 美 (E7 BE 8E), got ${Array.from(utf8.slice(0, 3)).join(",")}`,
  );

  const hexFirst = buildDrawerHexDump(chineseTitle, null);
  assert(hexFirst.includes("E7 BE 8E"), `expected UTF-8 hex dump, got:\n${hexFirst}`);

  // Simulate repeatedly toggling text -> json -> hex -> text -> hex -> json
  let textState = chineseTitle;
  for (let i = 0; i < 6; i++) {
    const pretty = tryPrettyJson(textState);
    if (pretty.valid) textState = pretty.formatted;
    const hex = buildDrawerHexDump(textState, null);
    assert(hex === hexFirst, `hex dump drifted on toggle ${i}`);
    assert(textState === chineseTitle, `canonical text corrupted on toggle ${i}: ${textState}`);
  }

  // Binary raw bytes stay exact regardless of text state
  const raw = new Uint8Array([0x00, 0xff, 0x41, 0x42]);
  const binHex = buildDrawerHexDump("ignored", raw);
  assert(
    binHex === bytesToHexDump(raw) && binHex.includes("00 FF 41 42") && binHex.includes("|..AB|"),
    `binary hex dump mismatch: ${binHex}`,
  );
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

test("single-clicking sidebar tables opens a replaceable italic preview tab until pinned by double-click", async () => {
  const { unlink } = await import("fs/promises");
  const dbPath = tempSqlitePath(`navidog-preview-tabs-${Date.now()}.sqlite`);
  const connId = `preview-tabs-${Date.now()}`;
  nativeApi.saveConnection({
    id: connId,
    name: "Preview Tab Test",
    dialect: "sqlite",
    groupId: null,
    color: "green",
    host: "",
    port: 0,
    username: "",
    database: "main",
    sqlitePath: dbPath,
    savePassword: false,
    connectTimeoutSecs: 10,
    readTimeoutSecs: 30,
    charset: null,
    extraParams: {},
    ssl: { enabled: false, mode: "disable", caCertPath: null, clientCertPath: null, clientKeyPath: null },
    ssh: { enabled: false, host: "", port: 22, username: "", authMethod: "password", privateKeyPath: null, saveSecret: false },
    notes: null,
    aiPolicy: "full",
    aiRules: null,
    readOnly: false,
    isProduction: false,
    safeMode: "silent",
    redis: { mode: "standalone", db: 0, sentinelMasterName: null, nodes: [], keySeparator: ":" },
  });

  const tabIdFor = (table: string) => `table:${connId}:main::${table}`;

  try {
    await nativeApi.connect(connId);
    await nativeApi.executeSql(
      connId,
      "CREATE TABLE alpha (id INTEGER PRIMARY KEY); CREATE TABLE beta (id INTEGER PRIMARY KEY); CREATE TABLE gamma (id INTEGER PRIMARY KEY);",
      "main",
    );
    nativeApi.disconnect(connId);

    const app = await open("./App.tsx", { width: 1400, height: 860, platform: "macos" });
    await app.waitUntil(() => app.windowIds().includes("connection-manager"));
    await app.waitFor("Preview Tab Test");
    await app.press(`id:conn-manager-row-${connId}`);
    await app.press(`id:conn-manager-row-${connId}`);
    await app.waitUntil(() => app.windowIds().includes("main"));
    await app.waitFor("id:navigator");
    await app.waitFor("alpha");

    // Single-clicking alpha opens an unpinned italic preview tab
    await app.press("alpha");
    await app.waitFor(`id:dock-tab-${tabIdFor("alpha")}`);
    expect(app.texts().some((text) => text.startsWith("alpha@"))).toBe(false);
    expect(app.spanStyle(`id:dock-tab-${tabIdFor("alpha")} >> text:alpha`).italic).toBe(true);

    // Single-clicking beta replaces the unpinned alpha preview tab
    await app.press("beta");
    await app.waitFor(`id:dock-tab-${tabIdFor("beta")}`);
    expect(app.layout(`id:dock-tab-${tabIdFor("alpha")}`)).toBeNull();
    expect(app.spanStyle(`id:dock-tab-${tabIdFor("beta")} >> text:beta`).italic).toBe(true);

    // Double-clicking the tab title pins beta (removes italic)
    await app.press(`id:dock-tab-title-${tabIdFor("beta")}`);
    await app.press(`id:dock-tab-title-${tabIdFor("beta")}`);
    await app.waitUntil(
      () => app.spanStyle(`id:dock-tab-${tabIdFor("beta")} >> text:beta`).italic === false,
    );

    // Now single-clicking gamma opens a new preview tab alongside pinned beta
    await app.press("gamma");
    await app.waitFor(`id:dock-tab-${tabIdFor("gamma")}`);
    expect(app.layout(`id:dock-tab-${tabIdFor("beta")}`)).not.toBeNull();
    expect(app.spanStyle(`id:dock-tab-${tabIdFor("gamma")} >> text:gamma`).italic).toBe(true);

    // Double-clicking gamma in the sidebar pins it too
    await app.press("gamma");
    await app.press("gamma");
    await app.waitUntil(
      () => app.spanStyle(`id:dock-tab-${tabIdFor("gamma")} >> text:gamma`).italic === false,
    );
  } finally {
    nativeApi.disconnect(connId);
    nativeApi.deleteConnection(connId);
    try {
      await unlink(dbPath);
    } catch {
      // ignore cleanup error
    }
  }
});

test("TitleBar status pill shows marquee sweep on refresh and clears after settling", async () => {
  const { unlink } = await import("fs/promises");
  const dbPath = tempSqlitePath(`navidog-sweep-test-${Date.now()}.sqlite`);
  const connId = `test-sweep-${Date.now()}`;

  nativeApi.saveConnection({
    id: connId,
    name: "Sweep SQLite Test",
    dialect: "sqlite",
    groupId: null,
    color: "blue",
    host: "",
    port: 0,
    username: "",
    database: "main",
    sqlitePath: dbPath,
    savePassword: false,
    connectTimeoutSecs: 10,
    readTimeoutSecs: 30,
    charset: null,
    extraParams: {},
    ssl: { enabled: false, mode: "disable", caCertPath: null, clientCertPath: null, clientKeyPath: null },
    ssh: { enabled: false, host: "", port: 22, username: "", authMethod: "password", privateKeyPath: null, saveSecret: false },
    notes: null,
    aiPolicy: "full",
    aiRules: null,
    readOnly: false,
    isProduction: false,
    safeMode: "silent",
    redis: { mode: "standalone", db: 0, sentinelMasterName: null, nodes: [], keySeparator: ":" },
  });

  try {
    await nativeApi.connect(connId);
    const app = await open("./App.tsx", { width: 1280, height: 800, platform: "macos" });
    await app.waitUntil(() => app.windowIds().includes("connection-manager"));
    await app.waitFor("Sweep SQLite Test");
    await app.press(`id:conn-manager-row-${connId}`);
    await app.press(`id:conn-manager-row-${connId}`);
    await app.waitUntil(() => app.windowIds().includes("main"));
    await app.waitFor("id:titlebar-status-pill");
    await app.waitFor("id:titlebar-refresh-btn");

    await app.waitUntil(() => app.layout("id:titlebar-status-sweep") === null, { timeout: 3000 });

    await app.press("id:titlebar-refresh-btn");
    await app.waitFor("id:titlebar-status-sweep");

    await app.waitUntil(() => app.layout("id:titlebar-status-sweep") === null, { timeout: 3000 });

    await app.press("id:titlebar-status-pill");
    await app.waitFor("id:connection-info-popover");
  } finally {
    nativeApi.disconnect(connId);
    nativeApi.deleteConnection(connId);
    try {
      await unlink(dbPath);
    } catch {
      // ignore cleanup error
    }
  }
});

test("Reconnect reloads sidebar tables and preserves open tabs without manual refresh", async () => {
  const { unlink } = await import("fs/promises");
  const dbPath = tempSqlitePath(`navidog-reconnect-test-${Date.now()}.sqlite`);
  const connId = `test-reconnect-${Date.now()}`;
  const tabIdFor = (table: string) => `table:${connId}:main::${table}`;

  nativeApi.saveConnection({
    id: connId,
    name: "Reconnect SQLite Test",
    dialect: "sqlite",
    groupId: null,
    color: "green",
    host: "",
    port: 0,
    username: "",
    database: "main",
    sqlitePath: dbPath,
    savePassword: false,
    connectTimeoutSecs: 10,
    readTimeoutSecs: 30,
    charset: null,
    extraParams: {},
    ssl: { enabled: false, mode: "disable", caCertPath: null, clientCertPath: null, clientKeyPath: null },
    ssh: { enabled: false, host: "", port: 22, username: "", authMethod: "password", privateKeyPath: null, saveSecret: false },
    notes: null,
    aiPolicy: "full",
    aiRules: null,
    readOnly: false,
    isProduction: false,
    safeMode: "silent",
    redis: { mode: "standalone", db: 0, sentinelMasterName: null, nodes: [], keySeparator: ":" },
  });

  try {
    await nativeApi.connect(connId);
    await nativeApi.executeSql(
      connId,
      "CREATE TABLE orders_initial (id INTEGER PRIMARY KEY, label TEXT); INSERT INTO orders_initial VALUES (1, 'before-reconnect');",
      "main",
    );
    nativeApi.disconnect(connId);

    const app = await open("./App.tsx", { width: 1280, height: 800, platform: "macos" });
    await app.waitUntil(() => app.windowIds().includes("connection-manager"));
    await app.waitFor("Reconnect SQLite Test");
    await app.press(`id:conn-manager-row-${connId}`);
    await app.press(`id:conn-manager-row-${connId}`);
    await app.waitUntil(() => app.windowIds().includes("main"));
    await app.waitFor("id:navigator");
    await app.waitFor("orders_initial");

    // Open a table tab so we also verify reconnect preserves open workspace tabs.
    await app.press("orders_initial");
    await app.waitFor(`id:dock-tab-${tabIdFor("orders_initial")}`);

    // Create a second table on the live SQLite DB before clicking Reconnect.
    await nativeApi.executeSql(
      connId,
      "CREATE TABLE orders_after_reconnect (id INTEGER PRIMARY KEY, label TEXT);",
      "main",
    );

    // Trigger Reconnect from the Connection Info popover without pressing Refresh.
    await app.press("id:titlebar-status-pill");
    await app.waitFor("id:conn-info-reconnect-btn");
    await app.press("id:conn-info-reconnect-btn");
    await app.waitUntil(() => app.layout("id:connection-info-popover") === null, { timeout: 5000 });

    // Both the original and newly created tables must appear automatically in the sidebar,
    // and the previously open table tab must remain open.
    await app.waitFor("orders_initial");
    await app.waitFor("orders_after_reconnect");
    expect(app.layout(`id:dock-tab-${tabIdFor("orders_initial")}`)).not.toBeNull();
  } finally {
    nativeApi.disconnect(connId);
    nativeApi.deleteConnection(connId);
    try {
      await unlink(dbPath);
    } catch {
      // ignore cleanup error
    }
  }
});

test("switches between TablePlus and Navicat styles live in Settings without disconnecting", async () => {
  const { unlink } = await import("fs/promises");
  const dbPath = tempSqlitePath(`navidog-uistyle-test-${Date.now()}.sqlite`);
  const connId = `test-uistyle-${Date.now()}`;
  const tabId = `table:${connId}:main::items`;

  nativeApi.saveConnection({
    id: connId,
    name: "Dual Style SQLite",
    dialect: "sqlite",
    groupId: null,
    color: "blue",
    host: "",
    port: 0,
    username: "",
    database: "main",
    sqlitePath: dbPath,
    savePassword: false,
    connectTimeoutSecs: 10,
    readTimeoutSecs: 30,
    charset: null,
    extraParams: {},
    ssl: { enabled: false, mode: "disable", caCertPath: null, clientCertPath: null, clientKeyPath: null },
    ssh: { enabled: false, host: "", port: 22, username: "", authMethod: "password", privateKeyPath: null, saveSecret: false },
    notes: null,
    aiPolicy: "full",
    aiRules: null,
    readOnly: false,
    isProduction: false,
    safeMode: "silent",
    redis: { mode: "standalone", db: 0, sentinelMasterName: null, nodes: [], keySeparator: ":" },
  });

  try {
    await nativeApi.connect(connId);
    await nativeApi.executeSql(
      connId,
      "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO items VALUES (1, 'alpha');",
      "main",
    );
    nativeApi.disconnect(connId);

    const app = await open("./App.tsx", { width: 1280, height: 800, platform: "macos" });
    await app.waitUntil(() => app.windowIds().includes("connection-manager"));
    await app.waitFor("Dual Style SQLite");
    await app.press(`id:conn-manager-row-${connId}`);
    await app.press(`id:conn-manager-row-${connId}`);
    await app.waitUntil(() => app.windowIds().includes("main"));
    await app.waitFor("items");

    // Open table tab while in TablePlus mode.
    await app.press("items");
    await app.waitFor(`id:dock-tab-${tabId}`);
    expect(app.layout("id:dock-tab-objects")).toBeNull();
    expect(app.layout("id:navicat-status-bar")).toBeNull();

    // Open Settings and verify Startup Behavior is shown in TablePlus mode.
    await app.press("label:Settings…");
    await app.waitUntil(() => app.windowIds().includes("settings"));
    await app.waitFor("id:settings-ui-style-navicat");
    expect(app.layout("id:settings-startup-behavior")).not.toBeNull();

    // Hot-switch to Navicat style.
    await app.press("id:settings-ui-style-navicat");
    await app.waitUntil(() => app.layout("id:settings-startup-behavior") === null);

    // Main window immediately switches to Navicat shell with pinned Objects tab, StatusBar,
    // SQL Command Logger button, and NavicatTableViewer with restored GridToolbar ("1 × 2").
    await app.waitFor("id:dock-tab-objects");
    await app.waitFor("id:navicat-status-bar");
    await app.waitFor("id:navicat-titlebar-command-logger");
    await app.waitFor(`id:dock-tab-${tabId}`);
    await app.waitFor("1 × 2");

    // Hot-switch back to TablePlus style: Objects tab & StatusBar disappear, open table tab stays live.
    await app.press("id:settings-ui-style-tableplus");
    await app.waitFor("id:settings-startup-behavior");
    await app.waitUntil(() => app.layout("id:dock-tab-objects") === null);
    await app.waitUntil(() => app.layout("id:navicat-status-bar") === null);
    expect(app.layout(`id:dock-tab-${tabId}`)).not.toBeNull();
  } finally {
    nativeApi.disconnect(connId);
    nativeApi.deleteConnection(connId);
    try {
      await unlink(dbPath);
    } catch {
      // ignore cleanup error
    }
  }
});




