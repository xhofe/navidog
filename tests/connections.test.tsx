import { open, test } from "nsh/test";
import {
  APP_ENTRY,
  assert,
  openMainWorkspace,
} from "./helpers";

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
  const { mainWindowOpen } = await import("../src/stores/workspace");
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
  } = await import("../src/stores/workspaceSessions");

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
  const app = await open(APP_ENTRY, { width: 1280, height: 800, platform: "macos" });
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

test("parents password prompt to detached window when triggered from a detached tab", async () => {
  const {
    detachedWindows,
    lastFocusedWindowId,
    markWindowFocused,
    resolveActiveParentWindowId,
  } = await import("../src/stores/workspace");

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
