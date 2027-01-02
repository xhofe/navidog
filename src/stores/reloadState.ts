import { batch, effect, signal, Storage } from "nsh";
import type { DockAreaLayout } from "nsh/base";
import { isAvailable as desktopAvailable, Window } from "nsh/desktop";
import { nativeApi, type ConnectionStatusResult } from "../lib/native";
import {
  connectedStatus,
  ensureSchemasLoaded,
  getConnectionById,
  refreshAllObjects,
  refreshDatabases,
  selectConnectionInspector,
} from "./connections";
import {
  closeConnectionManager,
  connectionManagerOpen,
  flushAllQueryDrafts,
  mainWindowOpen,
  openConnectionManager,
  openMainWindow,
  type WorkspaceTab,
} from "./workspace";
import {
  bumpBackgroundTabsRev,
  createRestoredExtraWorkspaceSession,
  extraWorkspaceSessions,
  focusedWorkspaceId,
  mainWorkspaceSession,
  markWorkspaceFocused,
  type DatabaseTabSnapshot,
  type OpenedDatabaseEntry,
  type WorkspaceSession,
} from "./workspaceSessions";

export const RELOAD_TOKEN_STORAGE_KEY = "navidog.reload_token.v1";

interface SerializedWorkspaceSession {
  windowId: string;
  openedDatabases: OpenedDatabaseEntry[];
  activeConnectionId: string | null;
  activeDatabase: string | null;
  activeSchema: string | null;
  dockLayout: DockAreaLayout;
  tabsById: Record<string, WorkspaceTab>;
  activeTabId: string | null;
  activeDbKey: string | null;
  dbSnapshots: Array<[string, DatabaseTabSnapshot]>;
}

interface LiveReloadSnapshot {
  mainWindowOpen: boolean;
  connectionManagerOpen: boolean;
  focusedWorkspaceId: string;
  connectedStatus: Record<string, ConnectionStatusResult>;
  mainSession: SerializedWorkspaceSession;
  extraSessions: SerializedWorkspaceSession[];
}

let activeReloadToken: string | null = null;
const reloadSyncReady = signal(false);

function generateReloadToken(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function serializeSession(session: WorkspaceSession): SerializedWorkspaceSession {
  return {
    windowId: session.windowId,
    openedDatabases: session.openedDatabases(),
    activeConnectionId: session.activeConnectionId(),
    activeDatabase: session.activeDatabase(),
    activeSchema: session.activeSchema(),
    dockLayout: session.dockLayout(),
    tabsById: session.tabsById(),
    activeTabId: session.activeTabId(),
    activeDbKey: session.activeDbKey,
    dbSnapshots: Array.from(session.dbSnapshots.entries()),
  };
}

function collectCenterPanels(node: DockAreaLayout["center"]): string[] {
  if (node.type === "tabs") return node.panels;
  return node.children.flatMap(collectCenterPanels);
}

function appendMissingPanels(node: DockAreaLayout["center"], missing: string[]): DockAreaLayout["center"] {
  if (missing.length === 0) return node;
  if (node.type === "tabs") {
    return { ...node, panels: [...node.panels, ...missing] };
  }
  if (node.children.length === 0) {
    return { ...node, children: [{ type: "tabs", id: 2, panels: missing, activeIndex: 0 }] };
  }
  return {
    ...node,
    children: [appendMissingPanels(node.children[0]!, missing), ...node.children.slice(1)],
  };
}

function applySerializedSession(
  session: WorkspaceSession,
  data: SerializedWorkspaceSession,
): void {
  session.dbSnapshots.clear();
  for (const [key, snap] of data.dbSnapshots ?? []) {
    if (typeof key === "string" && snap && typeof snap === "object") {
      session.dbSnapshots.set(key, snap);
    }
  }
  session.activeDbKey = data.activeDbKey ?? null;
  bumpBackgroundTabsRev(session);
  session.openedDatabases.set(Array.isArray(data.openedDatabases) ? data.openedDatabases : []);
  session.activeConnectionId.set(data.activeConnectionId ?? null);
  session.activeDatabase.set(data.activeDatabase ?? null);
  session.activeSchema.set(data.activeSchema ?? null);
  const restoredTabs =
    data.tabsById && typeof data.tabsById === "object" ? data.tabsById : {};
  if (data.dockLayout && typeof data.dockLayout === "object") {
    // Re-insert any previously detached tabs that exist in `tabsById` but are absent
    // from `center`, so they remain reachable after an in-process reload.
    const inCenter = new Set(collectCenterPanels(data.dockLayout.center));
    const missing = Object.keys(restoredTabs).filter((id) => !inCenter.has(id));
    session.dockLayout.set(
      missing.length > 0
        ? { ...data.dockLayout, center: appendMissingPanels(data.dockLayout.center, missing) }
        : data.dockLayout,
    );
  }
  session.tabsById.set(restoredTabs);
  session.activeTabId.set(data.activeTabId ?? null);
}

function captureLiveReloadSnapshot(): LiveReloadSnapshot {
  return {
    mainWindowOpen: mainWindowOpen(),
    connectionManagerOpen: connectionManagerOpen(),
    focusedWorkspaceId: focusedWorkspaceId(),
    connectedStatus: connectedStatus(),
    mainSession: serializeSession(mainWorkspaceSession),
    extraSessions: extraWorkspaceSessions().map(serializeSession),
  };
}

/** Persists the current in-process workspace snapshot for a matching reload token. */
export function saveCurrentReloadSnapshot(): void {
  if (!activeReloadToken) return;
  try {
    nativeApi.saveReloadSnapshot(activeReloadToken, JSON.stringify(captureLiveReloadSnapshot()));
  } catch {
    // Graceful no-op in isolated headless tests without native bridge support.
  }
}

/** Flushes open query drafts and writes the latest snapshot before JS teardown. */
export function flushReloadSnapshotOnTeardown(): void {
  if (!activeReloadToken) return;
  try {
    flushAllQueryDrafts();
  } catch {
    // Ignore draft flush failures during teardown.
  }
  saveCurrentReloadSnapshot();
}

/**
 * Must be called synchronously inside `Root()` so NSH owns and disposes the effect
 * on teardown. Stays idle until `restoreInProcessReloadState()` completes so an
 * existing reload snapshot is never overwritten before it is read.
 */
export function bindReloadSnapshotSync(): void {
  effect(() => {
    if (!reloadSyncReady()) return;
    // Reading the snapshot inside effect subscribes to window, connection, and session changes
    // without mutating any signals.
    const payload = JSON.stringify(captureLiveReloadSnapshot());
    if (!activeReloadToken) return;
    try {
      nativeApi.saveReloadSnapshot(activeReloadToken, payload);
    } catch {
      // Ignore if native bridge is unavailable.
    }
  });
}

async function refreshRestoredSessions(sessions: WorkspaceSession[]): Promise<void> {
  const connIds = new Set<string>();
  for (const session of sessions) {
    const activeConnId = session.activeConnectionId();
    if (activeConnId && connectedStatus()[activeConnId]) {
      connIds.add(activeConnId);
      const cfg = getConnectionById(activeConnId);
      if (cfg && session.isMain) {
        selectConnectionInspector(cfg);
      }
    }
    for (const entry of session.openedDatabases()) {
      if (connectedStatus()[entry.connectionId]) {
        connIds.add(entry.connectionId);
      }
    }
  }

  // Refresh database lists first without overwriting the restored database/schema selection.
  if (connIds.size > 0) {
    await Promise.allSettled(
      Array.from(connIds).map((connId) =>
        refreshDatabases(connId, { preserveSelection: true }),
      ),
    );
  }

  const refreshedScopes = new Set<string>();
  const tasks: Promise<void>[] = [];

  for (const session of sessions) {
    const activeConnId = session.activeConnectionId();
    const entries = session.openedDatabases();
    const activeDb = session.activeDatabase();
    const activeSchema = session.activeSchema();

    for (const entry of entries) {
      if (!connectedStatus()[entry.connectionId]) continue;
      const cfg = getConnectionById(entry.connectionId);
      if (!cfg) continue;
      if (cfg.dialect === "redis") continue;
      const isFocusedEntry =
        entry.connectionId === activeConnId && entry.database === activeDb;
      if (!isFocusedEntry) continue;

      const schema =
        cfg.dialect === "postgres" ? (activeSchema ?? entry.schema ?? "public") : null;
      const scopeKey = `${entry.connectionId}::${entry.database}::${schema ?? ""}`;
      if (refreshedScopes.has(scopeKey)) continue;
      refreshedScopes.add(scopeKey);

      tasks.push(
        (async () => {
          if (cfg.dialect === "postgres") {
            await ensureSchemasLoaded(entry.connectionId, entry.database);
          }
          await refreshAllObjects(entry.connectionId, entry.database, schema);
        })(),
      );
    }
  }

  if (tasks.length > 0) {
    await Promise.allSettled(tasks);
  }
}

/**
 * Restores the live workspace after an in-process JS reload (such as `Cmd+R` in `nsh run`),
 * keeping active database sessions, opened databases, and workspace windows intact instead of
 * falling back to the cold-startup Connection Manager flow.
 *
 * Returns `true` when an in-process reload snapshot was restored, `false` on a cold launch.
 */
export async function restoreInProcessReloadState(): Promise<boolean> {
  let storedToken: string | null = null;
  try {
    storedToken = await Storage.getItem(RELOAD_TOKEN_STORAGE_KEY);
  } catch {
    storedToken = null;
  }

  let rawSnapshot: string | null = null;
  if (storedToken) {
    try {
      rawSnapshot = nativeApi.takeReloadSnapshot(storedToken);
    } catch {
      rawSnapshot = null;
    }
  }

  if (!rawSnapshot) {
    activeReloadToken = generateReloadToken();
    try {
      await Storage.setItem(RELOAD_TOKEN_STORAGE_KEY, activeReloadToken);
    } catch {
      // Ignore storage write errors in restricted environments.
    }
    // `mainWindowOpen` starts true when a native snapshot exists so a matching
    // Cmd+R reload does not flash the Connection Manager. A leftover snapshot
    // without this engine's token is a cold launch and must close that window.
    if (desktopAvailable) {
      mainWindowOpen.set(false);
    }
    reloadSyncReady.set(true);
    return false;
  }

  activeReloadToken = storedToken;
  let parsed: LiveReloadSnapshot | null = null;
  try {
    parsed = JSON.parse(rawSnapshot) as LiveReloadSnapshot;
  } catch {
    parsed = null;
  }

  if (!parsed || typeof parsed !== "object" || !parsed.mainSession) {
    reloadSyncReady.set(true);
    return false;
  }

  const liveConnected: Record<string, ConnectionStatusResult> = {};
  for (const [connId, status] of Object.entries(parsed.connectedStatus ?? {})) {
    try {
      if (nativeApi.isConnected(connId)) {
        liveConnected[connId] = status;
      }
    } catch {
      // Ignore unavailable connection checks.
    }
  }

  const restoredExtras: WorkspaceSession[] = [];
  batch(() => {
    connectedStatus.set(liveConnected);
    applySerializedSession(mainWorkspaceSession, parsed!.mainSession);

    extraWorkspaceSessions.set([]);
    for (const extraData of parsed!.extraSessions ?? []) {
      if (!extraData?.windowId) continue;
      const session = createRestoredExtraWorkspaceSession(extraData.windowId);
      applySerializedSession(session, extraData);
      restoredExtras.push(session);
    }

    const shouldOpenMain = Boolean(parsed!.mainWindowOpen);
    const shouldOpenManager =
      Boolean(parsed!.connectionManagerOpen) || (!shouldOpenMain && restoredExtras.length === 0);

    if (shouldOpenMain) {
      openMainWindow();
    } else {
      mainWindowOpen.set(false);
    }
    if (shouldOpenManager) {
      openConnectionManager();
    } else {
      closeConnectionManager();
    }
    if (parsed!.focusedWorkspaceId) {
      markWorkspaceFocused(parsed!.focusedWorkspaceId);
    }
  });

  if (desktopAvailable && parsed.focusedWorkspaceId && parsed.focusedWorkspaceId !== "main") {
    queueMicrotask(() => {
      const win = Window.get(parsed!.focusedWorkspaceId);
      win?.show();
      win?.focus();
    });
  }

  reloadSyncReady.set(true);
  void refreshRestoredSessions([mainWorkspaceSession, ...restoredExtras]);
  return true;
}
