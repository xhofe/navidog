import { open, test } from "nsh/test";
import {
  APP_ENTRY,
  assert,
  openMainWorkspace,
  tempSqlitePath,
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

  // Step 1: the five engines form one single-choice list.
  await app.waitFor("role:radio[PostgreSQL]");
  for (const engine of ["PostgreSQL", "MySQL", "MariaDB", "SQLite", "Redis"]) {
    const row = app.accessibility(`role:radio[${engine}]`);
    assert(row?.checked === (engine === "PostgreSQL" ? "true" : "false"), `initial ${engine} state`);
  }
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
  assert(app.accessibility("role:radio[SQLite]")?.checked === "true", "Back should keep SQLite selected");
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

test("chooses a database engine with the keyboard from Connection Manager", async () => {
  const app = await open(APP_ENTRY, { width: 1280, height: 800, platform: "macos" });
  await app.waitFor("id:conn-manager-new-conn");
  await app.press("id:conn-manager-new-conn");
  await app.waitFor("role:radio[PostgreSQL]");
  await app.keyboard.press("down");
  assert(app.accessibility("role:radio[MySQL]")?.checked === "true", "Down should select MySQL");
  await app.keyboard.press("enter");
  await app.waitFor("New Connection — MySQL");
  assert(app.value("label:Port") === "3306", "MySQL should use its advertised port");
  await app.clear("label:Port");
  await app.type("label:Port", "3307");
  await app.press("Back");
  await app.keyboard.press("down");
  await app.keyboard.press("up");
  await app.keyboard.press("enter");
  assert(app.value("label:Port") === "3307", "Browsing engines should not reset the custom port");
  await app.press("Back");
  await app.keyboard.press("up");
  await app.keyboard.press("enter");
  await app.waitFor("New Connection — PostgreSQL");
  assert(app.value("label:Port") === "5432", "PostgreSQL should use its advertised port");
  await app.press("Cancel");
});

test("leaves Enter to Cancel when focus moves out of the engine list", async () => {
  const app = await open(APP_ENTRY, { width: 1280, height: 800, platform: "macos" });
  await app.waitFor("id:conn-manager-new-conn");
  await app.press("id:conn-manager-new-conn");
  const engine = "role:radio[MariaDB]";
  await app.waitFor(engine);
  await app.press("role:radio[MySQL]");
  await app.keyboard.press("down");
  assert(app.accessibility(engine)?.checked === "true", "Down should start from the clicked engine");
  await app.keyboard.press("tab");
  await app.keyboard.press("enter");
  assert(!app.shows("New Connection — MariaDB"), "Return on Cancel must not open the form");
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

test("TablePlus disconnects connections when all their databases close and keeps Redis unified in the left rail", async () => {
  const { nativeApi } = await import("../src/lib/native");
  const {
    connectedStatus,
    connections,
    disconnectConnection,
    loadConnectionStore,
    openDatabaseInSession,
  } = await import("../src/stores/connections");
  const {
    addOpenedDatabaseToSession,
    closeExtraWorkspaceSession,
    closeOtherOpenedDatabasesInSession,
    mainWorkspaceSession,
    moveOpenedDatabaseToNewWindow,
    openedDbKey,
    removeOpenedDatabaseFromSession,
    switchActiveDatabaseInSession,
  } = await import("../src/stores/workspaceSessions");
  const { buildDbRailItemLabel } = await import(
    "../src/features/tableplus/navigator/TablePlusNavigatorTree"
  );
  const { settings, updateSettings } = await import("../src/stores/settings");

  const prevStyle = settings().uiStyle;
  const prevOpened = mainWorkspaceSession.openedDatabases();
  const prevConn = mainWorkspaceSession.activeConnectionId();
  const prevDb = mainWorkspaceSession.activeDatabase();
  const prevActiveDbKey = mainWorkspaceSession.activeDbKey;
  const connId = `tp-autoclose-${Date.now()}`;
  const redisId = `tp-redis-rail-${Date.now()}`;

  nativeApi.saveConnection({
    id: connId,
    name: "AutoClose SQLite",
    dialect: "sqlite",
    groupId: null,
    color: null,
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
  nativeApi.saveConnection({
    id: redisId,
    name: "Prod Redis",
    dialect: "redis",
    groupId: null,
    color: null,
    host: "127.0.0.1",
    port: 6379,
    username: "",
    database: "0",
    sqlitePath: null,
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
  loadConnectionStore();

  try {
    updateSettings({ uiStyle: "tableplus" });
    const status = await nativeApi.connect(connId);
    connectedStatus.update((m) => ({ ...m, [connId]: status }));
    assert(Boolean(connectedStatus()[connId]) && nativeApi.isConnected(connId), "conn should be live");

    const keyA = openedDbKey(connId, "db_a");
    const keyB = openedDbKey(connId, "db_b");
    addOpenedDatabaseToSession(mainWorkspaceSession, { connectionId: connId, database: "db_a" });
    addOpenedDatabaseToSession(mainWorkspaceSession, { connectionId: connId, database: "db_b" });
    switchActiveDatabaseInSession(mainWorkspaceSession, keyA);
    mainWorkspaceSession.activeConnectionId.set(connId);
    mainWorkspaceSession.activeDatabase.set("db_a");

    // Closing one of two DBs keeps the connection live
    removeOpenedDatabaseFromSession(mainWorkspaceSession, keyA);
    assert(
      Boolean(connectedStatus()[connId]) && nativeApi.isConnected(connId),
      "connection should stay connected while another DB remains open",
    );

    // Moving the last DB to a new window keeps the connection live until that window closes
    const extra = moveOpenedDatabaseToNewWindow(mainWorkspaceSession, keyB);
    assert(extra !== null, "moveOpenedDatabaseToNewWindow should succeed");
    assert(
      Boolean(connectedStatus()[connId]) && nativeApi.isConnected(connId),
      "moving DB to another window must not disconnect the connection",
    );

    // Closing the extra window removes the last opened DB for connId -> auto-disconnects
    closeExtraWorkspaceSession(extra!.windowId);
    assert(
      !connectedStatus()[connId] && !nativeApi.isConnected(connId),
      "closing the last opened DB across all TablePlus windows must disconnect the connection",
    );

    // Reconnect and verify Close Other Connections disconnects the removed connection
    const status2 = await nativeApi.connect(connId);
    connectedStatus.update((m) => ({ ...m, [connId]: status2 }));
    addOpenedDatabaseToSession(mainWorkspaceSession, { connectionId: connId, database: "db_a" });
    addOpenedDatabaseToSession(mainWorkspaceSession, {
      connectionId: redisId,
      database: "db0",
      dialect: "redis",
    });
    closeOtherOpenedDatabasesInSession(mainWorkspaceSession, openedDbKey(redisId, "db0", "redis"));
    assert(
      !connectedStatus()[connId] && !nativeApi.isConnected(connId),
      "Close Other Connections should disconnect connections with zero remaining opened DBs",
    );

    // Redis: switching db0 -> db1 -> db2 must NOT split the far-left rail into multiple entries
    await openDatabaseInSession(mainWorkspaceSession, redisId, "db0");
    await openDatabaseInSession(mainWorkspaceSession, redisId, "db1");
    await openDatabaseInSession(mainWorkspaceSession, redisId, "db2");
    const redisEntries = mainWorkspaceSession
      .openedDatabases()
      .filter((e) => e.connectionId === redisId);
    assert(
      redisEntries.length === 1 && redisEntries[0]!.key === `redis::${redisId}`,
      `Redis should keep a single left-rail entry, got ${JSON.stringify(redisEntries)}`,
    );
    assert(
      mainWorkspaceSession.activeDatabase() === "db2",
      `Redis activeDatabase should track db2, got ${mainWorkspaceSession.activeDatabase()}`,
    );
    assert(
      buildDbRailItemLabel("db2", "Prod Redis", true, false, true) === "Prod Redis" &&
        buildDbRailItemLabel("db2", "Prod Redis", false, false, true) === "",
      "Redis rail label should show connection name instead of dbN (or empty when both flags are off)",
    );
    assert(connections().some((c) => c.id === redisId), "redis connection loaded");
    removeOpenedDatabaseFromSession(mainWorkspaceSession, `redis::${redisId}`);
  } finally {
    disconnectConnection(connId);
    nativeApi.deleteConnection(connId);
    nativeApi.deleteConnection(redisId);
    loadConnectionStore();
    updateSettings({ uiStyle: prevStyle });
    mainWorkspaceSession.dbSnapshots.clear();
    mainWorkspaceSession.activeDbKey = prevActiveDbKey;
    mainWorkspaceSession.openedDatabases.set(prevOpened);
    mainWorkspaceSession.activeConnectionId.set(prevConn);
    mainWorkspaceSession.activeDatabase.set(prevDb);
  }
});

test("switching databases from the TablePlus left rail keeps open table tabs mounted without reloading", async () => {
  const { unlink } = await import("fs/promises");
  const { nativeApi } = await import("../src/lib/native");
  const dbPathA = tempSqlitePath(`navidog-switch-a-${Date.now()}.sqlite`);
  const dbPathB = tempSqlitePath(`navidog-switch-b-${Date.now()}.sqlite`);
  const connA = `tp-switch-a-${Date.now()}`;
  const connB = `tp-switch-b-${Date.now()}`;

  const makeConn = (id: string, name: string, database: string, sqlitePath: string) => ({
    id,
    name,
    dialect: "sqlite" as const,
    groupId: null,
    color: null,
    host: "",
    port: 0,
    username: "",
    database,
    sqlitePath,
    savePassword: false,
    connectTimeoutSecs: 10,
    readTimeoutSecs: 30,
    charset: null,
    extraParams: {},
    ssl: { enabled: false, mode: "disable" as const, caCertPath: null, clientCertPath: null, clientKeyPath: null },
    ssh: { enabled: false, host: "", port: 22, username: "", authMethod: "password" as const, privateKeyPath: null, saveSecret: false },
    notes: null,
    aiPolicy: "full" as const,
    aiRules: null,
    readOnly: false,
    isProduction: false,
    safeMode: "silent" as const,
    redis: { mode: "standalone" as const, db: 0, sentinelMasterName: null, nodes: [], keySeparator: ":" },
  });

  nativeApi.saveConnection(makeConn(connA, "Alpha DB", "main", dbPathA));
  nativeApi.saveConnection(makeConn(connB, "Beta DB", "main", dbPathB));

  const ordersReadCount = () =>
    nativeApi
      .listCommandLogs(100, connA)
      .filter((entry) => entry.sql.includes("orders")).length;

  try {
    await nativeApi.connect(connA);
    await nativeApi.executeSql(
      connA,
      "CREATE TABLE orders (id INTEGER PRIMARY KEY, note TEXT); INSERT INTO orders VALUES (1, 'first');",
      "main",
    );
    nativeApi.disconnect(connA);

    await nativeApi.connect(connB);
    await nativeApi.executeSql(
      connB,
      "CREATE TABLE invoices (id INTEGER PRIMARY KEY, total INT); INSERT INTO invoices VALUES (1, 99);",
      "main",
    );
    nativeApi.disconnect(connB);
    nativeApi.clearCommandLogs();

    const app = await open(APP_ENTRY, { width: 1400, height: 860, platform: "macos" });
    await app.waitUntil(() => app.windowIds().includes("connection-manager"));
    await app.waitFor("Alpha DB");

    // Open Alpha DB in main workspace
    await app.press(`id:conn-manager-row-${connA}`);
    await app.press(`id:conn-manager-row-${connA}`);
    await app.waitUntil(() => app.windowIds().includes("main"));
    await app.waitFor("orders");

    // Open orders table in Alpha DB -> loads once
    await app.press("orders");
    await app.waitFor("id:grid-header-cell-note");
    const countAfterFirstOpen = ordersReadCount();
    assert(
      countAfterFirstOpen >= 1,
      `expected orders to load on initial open, got ${countAfterFirstOpen}`,
    );

    // Open Beta DB into the SAME workspace via toolbar Open Connection picker
    await app.press("id:titlebar-open-connection-btn");
    await app.waitFor("id:open-connection-picker");
    await app.press(`id:open-conn-item-${connB}`);
    await app.press("id:open-connection-picker-confirm");
    await app.waitUntil(() => app.layout("id:open-connection-picker") === null);
    await app.waitFor("id:navigator-db-rail");
    await app.waitFor("invoices");

    // Switch back to Alpha DB from the left rail -> orders tab returns WITHOUT re-querying!
    await app.press(`id:navigator-db-rail-${connA}::main`);
    await app.waitFor("id:grid-header-cell-note");
    await app.wait(80);
    assert(
      ordersReadCount() === countAfterFirstOpen,
      `switching back via left rail should NOT re-query orders (expected ${countAfterFirstOpen}, got ${ordersReadCount()})`,
    );

    // Switch to Beta DB and back again -> still zero additional queries!
    await app.press(`id:navigator-db-rail-${connB}::main`);
    await app.waitFor("invoices");
    await app.press(`id:navigator-db-rail-${connA}::main`);
    await app.waitFor("id:grid-header-cell-note");
    await app.wait(80);
    assert(
      ordersReadCount() === countAfterFirstOpen,
      `repeated rail switches should keep orders warm (expected ${countAfterFirstOpen}, got ${ordersReadCount()})`,
    );
  } finally {
    nativeApi.disconnect(connA);
    nativeApi.disconnect(connB);
    nativeApi.deleteConnection(connA);
    nativeApi.deleteConnection(connB);
    for (const p of [dbPathA, dbPathB]) {
      try {
        await unlink(p);
      } catch {
        // ignore
      }
    }
  }
});

test("auth classification and connection prompts trigger password/unlock dialogs instead of dead-end errors", async () => {
  const {
    classifyAuthError,
    connectToConnection,
    isVaultLockedError,
    loadConnectionStore,
    passwordPrompt,
  } = await import("../src/stores/connections");
  const { nativeApi } = await import("../src/lib/native");

  assert(isVaultLockedError("VAULT_LOCKED: vault is locked"), "VAULT_LOCKED prefix should match");
  assert(
    isVaultLockedError(new Error("vault is locked: unlock with master password first")),
    "locked Error message should match",
  );
  assert(!isVaultLockedError("connection refused"), "network error must not match vault locked");

  const sshDisabled = {
    enabled: false,
    host: "",
    port: 22,
    username: "",
    authMethod: "password" as const,
    privateKeyPath: null,
    saveSecret: false,
  };
  const sshEnabled = { ...sshDisabled, enabled: true, host: "bastion.local", username: "ops" };

  // MySQL, Postgres, Redis password errors trigger DB password prompt
  assert(
    classifyAuthError("Access denied for user 'root'@'localhost' (using password: NO)", {
      dialect: "mysql",
      ssh: sshDisabled,
    })?.needsDbPassword === true,
    "MySQL Access denied should trigger DB password prompt",
  );
  assert(
    classifyAuthError("invalid configuration: password missing", {
      dialect: "postgres",
      ssh: sshDisabled,
    })?.needsDbPassword === true,
    "Postgres password missing should trigger DB password prompt",
  );
  assert(
    classifyAuthError("NOAUTH Authentication required.", {
      dialect: "redis",
      ssh: sshDisabled,
    })?.needsDbPassword === true,
    "Redis NOAUTH should trigger DB password prompt",
  );

  // SSH auth & encrypted private key errors trigger SSH secret prompt (without asking DB password)
  const sshAuth = classifyAuthError("SSH authentication rejected by bastion.local:22", {
    dialect: "postgres",
    ssh: sshEnabled,
  });
  assert(
    sshAuth !== null && !sshAuth.needsDbPassword && sshAuth.needsSshSecret,
    "SSH auth rejection should trigger SSH-only prompt",
  );
  const encKey = classifyAuthError("failed to load SSH key /id_ed25519: The key is encrypted", {
    dialect: "mysql",
    ssh: { ...sshEnabled, authMethod: "privateKey" },
  });
  assert(
    encKey !== null && !encKey.needsDbPassword && encKey.needsSshSecret,
    "Encrypted SSH key should trigger SSH-only prompt",
  );

  // Non-auth network/schema errors must NOT trigger password prompt
  assert(
    classifyAuthError("Connection refused (os error 61)", {
      dialect: "postgres",
      ssh: sshEnabled,
    }) === null,
    "Connection refused must not trigger password prompt",
  );
  assert(
    classifyAuthError("Unknown database 'missing_db'", {
      dialect: "mysql",
      ssh: sshDisabled,
    }) === null,
    "Unknown database must not trigger password prompt",
  );

  // Connection with saved DB password (or SQLite) + unsaved SSH password must open SSH-only password prompt upfront
  const sshOnlyConnId = `ssh-only-prompt-${Date.now()}`;
  nativeApi.saveConnection({
    id: sshOnlyConnId,
    name: "Bastion PG",
    dialect: "postgres",
    groupId: null,
    color: null,
    host: "127.0.0.1",
    port: 5432,
    username: "postgres",
    database: "postgres",
    sqlitePath: null,
    savePassword: true,
    connectTimeoutSecs: 5,
    readTimeoutSecs: 10,
    charset: null,
    extraParams: {},
    ssl: { enabled: false, mode: "disable", caCertPath: null, clientCertPath: null, clientKeyPath: null },
    ssh: {
      enabled: true,
      host: "127.0.0.1",
      port: 22,
      username: "ops",
      authMethod: "password",
      privateKeyPath: null,
      saveSecret: false,
    },
    notes: null,
    aiPolicy: "full",
    aiRules: null,
    readOnly: false,
    isProduction: false,
    safeMode: "silent",
    redis: { mode: "standalone", db: 0, sentinelMasterName: null, nodes: [], keySeparator: ":" },
  });
  loadConnectionStore();

  try {
    passwordPrompt.set(null);
    const ok = await connectToConnection(sshOnlyConnId);
    assert(!ok, "unsaved SSH password should pause and prompt instead of failing");
    const prompt = passwordPrompt();
    assert(
      prompt !== null &&
        prompt.connectionId === sshOnlyConnId &&
        prompt.needsDbPassword === false &&
        prompt.needsSshSecret === true,
      `expected SSH-only passwordPrompt, got ${JSON.stringify(prompt)}`,
    );
  } finally {
    passwordPrompt.set(null);
    nativeApi.deleteConnection(sshOnlyConnId);
    loadConnectionStore();
  }
});
