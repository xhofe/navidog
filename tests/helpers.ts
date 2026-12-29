import { open } from "nsh/test";
import { join } from "path";
import process from "process";

/** App entry, relative to files in `tests/`. */
export const APP_ENTRY = "../App.tsx";

export function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
}

/** Native temp path for SQLite fixtures. Windows has no `/tmp`, and Git Bash may point TMPDIR there. */
export function tempSqlitePath(fileName: string): string {
  return join(process.cacheDir ?? process.dataDir ?? ".nsh", fileName);
}

/** Opens the app and enters the main workspace window from the startup Connection Manager. */
export async function openMainWorkspace(
  options: Parameters<typeof open>[1] = { width: 1280, height: 800, platform: "macos" },
) {
  const mergedOptions: Parameters<typeof open>[1] = {
    ...options,
    storage: {
      "navidog.settings.v1": JSON.stringify({ startupBehavior: "restore-last-connection" }),
      ...options?.storage,
    },
  };
  const app = await open(APP_ENTRY, mergedOptions);
  await app.waitUntil(() => app.windowIds().includes("connection-manager"));
  await app.window("connection-manager").pressClose();
  await app.waitUntil(() => !app.windowIds().includes("connection-manager"));
  await app.reopen();
  await app.waitUntil(() => app.windowIds().includes("main"));
  return app;
}
