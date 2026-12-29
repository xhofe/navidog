import { test } from "nsh/test";
import { assert, openMainWorkspace } from "./helpers";
import { nativeApi } from "../src/lib/native";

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

  const { buildSafePathCommand, parentDirectory } = await import("../src/features/shared/settings/McpCliSection");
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
