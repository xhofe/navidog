import { expect, open, test } from "nsh/test";
import {
  APP_ENTRY,
  assert,
  openMainWorkspace,
  tempSqlitePath,
} from "./helpers";
import { nativeApi } from "../src/lib/native";

test("opens standalone Connection Manager on startup, supports Cmd+N and startup behavior setting", async () => {
  const app = await open(APP_ENTRY, { width: 1280, height: 800, platform: "macos" });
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

test("restores live workspace across in-process reload instead of opening Connection Manager", async () => {
  const { nativeApi } = await import("../src/lib/native");
  const { RELOAD_TOKEN_STORAGE_KEY } = await import("../src/stores/reloadState");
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

    const app = await open(APP_ENTRY, {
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
    const app = await open(APP_ENTRY, { width: 1280, height: 800, platform: "macos" });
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

    const app = await open(APP_ENTRY, { width: 1280, height: 800, platform: "macos" });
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

    const app = await open(APP_ENTRY, { width: 1280, height: 800, platform: "macos" });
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
