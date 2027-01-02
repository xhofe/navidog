import { batch, signal, type Signal } from "nsh";
import type { DockAreaLayout, DockNode } from "nsh/base";
import { Window, isAvailable as desktopAvailable } from "nsh/desktop";
import type { Dialect } from "../lib/native";
import { animatePanelLayout } from "../theme/motion";
import { pushClosedQueryTab } from "../features/shared/query/queryDraftStore";
import { settings, updateSettings, type UiStyle } from "./settings";
import {
  activeTabId as globalActiveTabId,
  closeConnectionManager,
  createDefaultDockLayout,
  dockLayout as globalDockLayout,
  ensureObjectsHomeTabInMain,
  flushQueryDraftForTab,
  getQueryBridge,
  INSPECTOR_PANEL_ID,
  mainWindowOpen,
  markWindowFocused,
  openConnectionManager,
  openMainWindow,
  openWorkspaceTab as globalOpenWorkspaceTab,
  pinWorkspaceTab as globalPinWorkspaceTab,
  registerExtraSessionWorkspaceBridge,
  removeObjectsHomeTabFromMain,
  requestCloseWorkspaceTab as globalRequestCloseWorkspaceTab,
  requestGuardedDirtyAction,
  scheduleWorkspacePersist,
  setDockLayoutPersisted,
  tabsById as globalTabsById,
  toggleInspector as globalToggleInspector,
  toggleSidebar as globalToggleSidebar,
  type WorkspaceTab,
} from "./workspace";
export interface OpenedDatabaseEntry {
  key: string;
  connectionId: string;
  database: string;
  schema?: string | null;
}

export interface DatabaseTabSnapshot {
  center: DockNode;
  tabsById: Record<string, WorkspaceTab>;
  activeTabId: string | null;
}

export interface WorkspaceSession {
  windowId: string;
  isMain: boolean;
  openedDatabases: Signal<OpenedDatabaseEntry[]>;
  activeConnectionId: Signal<string | null>;
  activeDatabase: Signal<string | null>;
  activeSchema: Signal<string | null>;
  dockLayout: Signal<DockAreaLayout>;
  tabsById: Signal<Record<string, WorkspaceTab>>;
  activeTabId: Signal<string | null>;
  openConnectionPickerOpen: Signal<boolean>;
  openDatabasePickerOpen: Signal<boolean>;
  /** Per-DB center tab snapshots so switching DBs in the left rail isolates open tabs. */
  dbSnapshots: Map<string, DatabaseTabSnapshot>;
  /** Monotonic revision bumped whenever `dbSnapshots` changes so background tabs stay mounted. */
  backgroundTabsRev: Signal<number>;
  /** Tracks which DB key currently owns `dockLayout().center` and `tabsById()`. */
  activeDbKey: string | null;
}

export interface SessionConnectionBridge {
  disconnectIfConnected: (connectionId: string) => void;
  getDialect: (connectionId: string) => Dialect | undefined;
}

let sessionConnectionBridge: SessionConnectionBridge | null = null;

/** Registered once by `connections/session.ts` so TablePlus session cleanup can disconnect unused connections without circular imports. */
export function registerSessionConnectionBridge(bridge: SessionConnectionBridge): void {
  sessionConnectionBridge = bridge;
}

export function openedDbKey(
  connectionId: string,
  database: string,
  dialect?: Dialect | null,
): string {
  if (dialect === "redis") return `redis::${connectionId}`;
  return `${connectionId}::${database}`;
}

export function bumpBackgroundTabsRev(session: WorkspaceSession): void {
  session.backgroundTabsRev.update((v) => v + 1);
}

/** Returns all tabs currently parked in background DB snapshots of `session` (excluding active tabs). */
export function getBackgroundTabsInSession(session: WorkspaceSession): WorkspaceTab[] {
  session.backgroundTabsRev();
  const activeTabs = session.tabsById();
  const seen = new Set<string>(Object.keys(activeTabs));
  const out: WorkspaceTab[] = [];
  for (const [key, snap] of session.dbSnapshots.entries()) {
    if (key === session.activeDbKey) continue;
    for (const tab of Object.values(snap.tabsById)) {
      if (seen.has(tab.id)) continue;
      seen.add(tab.id);
      out.push(tab);
    }
  }
  return out;
}

/** Looks up a tab parked inside any background DB snapshot of `session`. */
export function findBackgroundTabInSession(
  session: WorkspaceSession,
  tabId: string,
): WorkspaceTab | undefined {
  for (const [key, snap] of session.dbSnapshots.entries()) {
    if (key === session.activeDbKey) continue;
    const found = snap.tabsById[tabId];
    if (found) return found;
  }
  return undefined;
}

function isConnectionUsedInAnySession(connectionId: string): boolean {
  const sessions = [mainWorkspaceSession, ...extraWorkspaceSessions()];
  return sessions.some(
    (s) =>
      s.activeConnectionId() === connectionId ||
      s.openedDatabases().some((entry) => entry.connectionId === connectionId),
  );
}

function disconnectUnusedConnectionsInTablePlus(connectionIds: Iterable<string>): void {
  if (settings().uiStyle !== "tableplus" || !sessionConnectionBridge) return;
  const checked = new Set<string>();
  for (const cid of connectionIds) {
    if (!cid || checked.has(cid)) continue;
    checked.add(cid);
    if (!isConnectionUsedInAnySession(cid)) {
      sessionConnectionBridge.disconnectIfConnected(cid);
    }
  }
}

function createDefaultCenterNode(): DockNode {
  return {
    type: "split",
    id: 1,
    axis: "horizontal",
    children: [{ type: "tabs", id: 2, panels: [], activeIndex: 0 }],
  };
}

function createDefaultSnapshot(): DatabaseTabSnapshot {
  return {
    center: createDefaultCenterNode(),
    tabsById: {},
    activeTabId: null,
  };
}

function captureCurrentSnapshot(session: WorkspaceSession): DatabaseTabSnapshot {
  const currentTabs = session.tabsById();
  const nextTabs: Record<string, WorkspaceTab> = {};
  for (const [id, tab] of Object.entries(currentTabs)) {
    if (tab.kind === "query") {
      flushQueryDraftForTab(id);
      const bridge = getQueryBridge(id);
      const liveSql = bridge?.getSql();
      const latest = session.tabsById()[id] ?? tab;
      nextTabs[id] =
        liveSql !== undefined && liveSql !== latest.initialSql
          ? { ...latest, initialSql: liveSql }
          : { ...latest };
    } else {
      nextTabs[id] = { ...tab };
    }
  }
  return {
    center: session.dockLayout().center,
    tabsById: nextTabs,
    activeTabId: session.activeTabId(),
  };
}

function recordRecoverableQueries(tabs: Iterable<WorkspaceTab>): void {
  for (const tab of tabs) {
    if (tab.kind === "query") {
      flushQueryDraftForTab(tab.id);
      const liveSql = getQueryBridge(tab.id)?.getSql() ?? tab.initialSql ?? "";
      if (!tab.savedQueryName && !tab.isDefaultQuery && liveSql.trim().length > 0) {
        pushClosedQueryTab({
          connectionId: tab.connectionId,
          database: tab.database,
          schema: tab.schema,
          sql: liveSql,
        });
      }
    }
  }
}

function collectDirtyTabs(tabs: Iterable<WorkspaceTab>): WorkspaceTab[] {
  const dirty: WorkspaceTab[] = [];
  for (const tab of tabs) {
    if (tab.kind === "query") {
      flushQueryDraftForTab(tab.id);
    }
    if (tab.dirty) dirty.push(tab);
  }
  return dirty;
}

function collectAllTabsForDbKey(session: WorkspaceSession, key: string): WorkspaceTab[] {
  if (session.activeDbKey === key) {
    return Object.values(session.tabsById());
  }
  const snap = session.dbSnapshots.get(key);
  return snap ? Object.values(snap.tabsById) : [];
}

function collectAllTabsInSession(session: WorkspaceSession): WorkspaceTab[] {
  const seen = new Map<string, WorkspaceTab>();
  for (const tab of Object.values(session.tabsById())) {
    seen.set(tab.id, tab);
  }
  for (const [key, snap] of session.dbSnapshots.entries()) {
    if (key === session.activeDbKey) continue;
    for (const tab of Object.values(snap.tabsById)) {
      if (!seen.has(tab.id)) seen.set(tab.id, tab);
    }
  }
  return Array.from(seen.values());
}

function isPanelActiveInCenterNode(node: DockNode, panelId: string): boolean {
  if (node.type === "tabs") {
    const idx = node.activeIndex ?? 0;
    return node.panels[idx] === panelId;
  }
  return node.children.some((child) => isPanelActiveInCenterNode(child, panelId));
}

function applySnapshotToSession(session: WorkspaceSession, snap: DatabaseTabSnapshot): void {
  batch(() => {
    session.tabsById.set({ ...snap.tabsById });
    session.activeTabId.set(snap.activeTabId);
    session.dockLayout.update((layout) => ({
      ...layout,
      center: snap.center,
    }));
  });
  if (session.isMain) {
    scheduleWorkspacePersist();
  }
}

function buildSnapshotFromTabs(tabs: WorkspaceTab[]): DatabaseTabSnapshot {
  const ids = tabs.map((t) => t.id);
  const tabsMap: Record<string, WorkspaceTab> = {};
  for (const t of tabs) tabsMap[t.id] = t;
  return {
    center: {
      type: "split",
      id: 1,
      axis: "horizontal",
      children: [{ type: "tabs", id: 2, panels: ids, activeIndex: Math.max(0, ids.length - 1) }],
    },
    tabsById: tabsMap,
    activeTabId: ids[ids.length - 1] ?? null,
  };
}

/**
 * Switches which opened database owns the center tab bar in `session`,
 * saving the previous DB's tabs and restoring the target DB's tabs.
 */
export function switchActiveDatabaseInSession(
  session: WorkspaceSession,
  targetKey: string,
): void {
  const prevKey = session.activeDbKey;
  if (prevKey === targetKey) return;

  if (prevKey) {
    session.dbSnapshots.set(prevKey, captureCurrentSnapshot(session));
    const nextSnap = session.dbSnapshots.get(targetKey) ?? createDefaultSnapshot();
    session.activeDbKey = targetKey;
    batch(() => {
      applySnapshotToSession(session, nextSnap);
      bumpBackgroundTabsRev(session);
    });
    return;
  }

  // First database opened in this window: partition any restored tabs by their actual
  // `(connectionId, database)` scope so tabs belonging to another DB are never adopted into `targetKey`.
  session.activeDbKey = targetKey;
  const existingSnap = session.dbSnapshots.get(targetKey);
  if (existingSnap) {
    batch(() => {
      applySnapshotToSession(session, existingSnap);
      bumpBackgroundTabsRev(session);
    });
    return;
  }

  const currentTabs = Object.values(session.tabsById());
  if (currentTabs.length === 0) return;

  const grouped = new Map<string, WorkspaceTab[]>();
  const targetTabs: WorkspaceTab[] = [];
  let hasForeignTabs = false;

  for (const tab of currentTabs) {
    const isRedisTab = tab.kind.startsWith("redis-");
    if (!tab.connectionId || (!tab.database && !isRedisTab)) {
      targetTabs.push(tab);
      continue;
    }
    const key = openedDbKey(
      tab.connectionId,
      tab.database ?? "",
      isRedisTab ? "redis" : null,
    );
    if (key === targetKey) {
      targetTabs.push(tab);
    } else {
      hasForeignTabs = true;
      const bucket = grouped.get(key) ?? [];
      bucket.push(tab);
      grouped.set(key, bucket);
    }
  }

  if (!hasForeignTabs) return;

  for (const [scopeKey, scopeTabs] of grouped.entries()) {
    if (!session.dbSnapshots.has(scopeKey)) {
      session.dbSnapshots.set(scopeKey, buildSnapshotFromTabs(scopeTabs));
    }
  }
  const targetSnap =
    targetTabs.length > 0 ? buildSnapshotFromTabs(targetTabs) : createDefaultSnapshot();
  batch(() => {
    applySnapshotToSession(session, targetSnap);
    bumpBackgroundTabsRev(session);
  });
}

export const mainActiveConnectionId = signal<string | null>(null);
export const mainActiveDatabase = signal<string | null>(null);
export const mainActiveSchema = signal<string | null>(null);

export const mainWorkspaceSession: WorkspaceSession = {
  windowId: "main",
  isMain: true,
  openedDatabases: signal<OpenedDatabaseEntry[]>([]),
  activeConnectionId: mainActiveConnectionId,
  activeDatabase: mainActiveDatabase,
  activeSchema: mainActiveSchema,
  dockLayout: globalDockLayout,
  tabsById: globalTabsById,
  activeTabId: globalActiveTabId,
  openConnectionPickerOpen: signal(false),
  openDatabasePickerOpen: signal(false),
  dbSnapshots: new Map(),
  backgroundTabsRev: signal(0),
  activeDbKey: null,
};

export const extraWorkspaceSessions = signal<WorkspaceSession[]>([]);
export const focusedWorkspaceId = signal<string>("main");

let nextWorkspaceCounter = 2;

export function getWorkspaceSession(windowId: string): WorkspaceSession {
  if (windowId === "main") return mainWorkspaceSession;
  return extraWorkspaceSessions().find((s) => s.windowId === windowId) ?? mainWorkspaceSession;
}

export function getFocusedWorkspaceSession(): WorkspaceSession {
  return getWorkspaceSession(focusedWorkspaceId());
}

export function markWorkspaceFocused(windowId: string): void {
  focusedWorkspaceId.set(windowId);
  markWindowFocused(windowId);
}

export function hasAnyOpenWorkspaceWindow(): boolean {
  return mainWindowOpen() || extraWorkspaceSessions().length > 0;
}

export function createExtraWorkspaceSession(): WorkspaceSession {
  const windowId = `workspace-${nextWorkspaceCounter++}`;
  return attachExtraWorkspaceSession(windowId, true);
}

export function createRestoredExtraWorkspaceSession(windowId: string): WorkspaceSession {
  const match = /^workspace-(\d+)$/.exec(windowId);
  if (match) {
    const parsed = Number(match[1]);
    if (Number.isFinite(parsed) && parsed >= nextWorkspaceCounter) {
      nextWorkspaceCounter = parsed + 1;
    }
  }
  return attachExtraWorkspaceSession(windowId, false);
}

function attachExtraWorkspaceSession(windowId: string, focusNow: boolean): WorkspaceSession {
  const session: WorkspaceSession = {
    windowId,
    isMain: false,
    openedDatabases: signal<OpenedDatabaseEntry[]>([]),
    activeConnectionId: signal<string | null>(null),
    activeDatabase: signal<string | null>(null),
    activeSchema: signal<string | null>(null),
    dockLayout: signal<DockAreaLayout>(createDefaultDockLayout()),
    tabsById: signal<Record<string, WorkspaceTab>>({}),
    activeTabId: signal<string | null>(null),
    openConnectionPickerOpen: signal(false),
    openDatabasePickerOpen: signal(false),
    dbSnapshots: new Map(),
    backgroundTabsRev: signal(0),
    activeDbKey: null,
  };
  extraWorkspaceSessions.update((list) => [...list, session]);
  if (focusNow) {
    focusedWorkspaceId.set(windowId);
    if (desktopAvailable) {
      queueMicrotask(() => {
        const win = Window.get(windowId);
        win?.show();
        win?.focus();
      });
    }
  }
  return session;
}

export function closeExtraWorkspaceSession(windowId: string): void {
  if (windowId === "main") {
    mainWindowOpen.set(false);
    return;
  }
  const closing = extraWorkspaceSessions().find((s) => s.windowId === windowId);
  const candidateConnIds: string[] = [];
  if (closing) {
    recordRecoverableQueries(collectAllTabsInSession(closing));
    for (const entry of closing.openedDatabases()) {
      candidateConnIds.push(entry.connectionId);
    }
    const activeCid = closing.activeConnectionId();
    if (activeCid) candidateConnIds.push(activeCid);
  }
  extraWorkspaceSessions.update((list) => list.filter((s) => s.windowId !== windowId));
  if (focusedWorkspaceId() === windowId) {
    const remaining = extraWorkspaceSessions();
    focusedWorkspaceId.set(
      mainWindowOpen() ? "main" : (remaining[remaining.length - 1]?.windowId ?? "main"),
    );
  }
  disconnectUnusedConnectionsInTablePlus(candidateConnIds);
}

/**
 * Guarded close for an extra workspace window: inspects both active tabs and background
 * database snapshots for unsaved edits before removing the session.
 */
export function requestCloseExtraWorkspaceSession(windowId: string): void {
  if (windowId === "main") {
    mainWindowOpen.set(false);
    return;
  }
  const session = extraWorkspaceSessions().find((s) => s.windowId === windowId);
  if (!session) return;
  const dirtyTabs = collectDirtyTabs(collectAllTabsInSession(session));
  if (dirtyTabs.length === 0) {
    closeExtraWorkspaceSession(windowId);
    return;
  }
  if (desktopAvailable) {
    Window.get(windowId)?.show();
  }
  requestGuardedDirtyAction(dirtyTabs, () => {
    closeExtraWorkspaceSession(windowId);
  });
}

/**
 * Allocates a workspace window for launching a connection from the Connection Manager (`Cmd+N`):
 * - Reuses `main` if `main` is closed or has no active connection yet.
 * - Otherwise opens a brand-new independent workspace window.
 */
export function allocateWorkspaceForConnectionManagerWithMeta(
  allowExtraWindows = desktopAvailable,
): { session: WorkspaceSession; createdExtra: boolean } {
  const mainHasActive =
    mainWindowOpen() &&
    (mainWorkspaceSession.openedDatabases().length > 0 ||
      Boolean(mainWorkspaceSession.activeConnectionId()));
  if (!mainHasActive) {
    openMainWindow();
    focusedWorkspaceId.set("main");
    return { session: mainWorkspaceSession, createdExtra: false };
  }
  if (!allowExtraWindows) {
    openMainWindow();
    focusedWorkspaceId.set("main");
    return { session: mainWorkspaceSession, createdExtra: false };
  }
  return { session: createExtraWorkspaceSession(), createdExtra: true };
}

export function allocateWorkspaceForConnectionManager(
  allowExtraWindows = desktopAvailable,
): WorkspaceSession {
  return allocateWorkspaceForConnectionManagerWithMeta(allowExtraWindows).session;
}

export function addOpenedDatabaseToSession(
  session: WorkspaceSession,
  entry: { connectionId: string; database: string; schema?: string | null; dialect?: Dialect | null },
): void {
  const key = openedDbKey(entry.connectionId, entry.database, entry.dialect);
  session.openedDatabases.update((list) => {
    const existingIdx = list.findIndex((item) => item.key === key);
    if (existingIdx >= 0) {
      const existing = list[existingIdx];
      const nextDb =
        entry.dialect === "redis" && entry.database ? entry.database : existing.database;
      const nextSchema = entry.schema !== undefined ? entry.schema : existing.schema;
      if (nextDb !== existing.database || nextSchema !== existing.schema) {
        const next = [...list];
        next[existingIdx] = { ...existing, database: nextDb, schema: nextSchema };
        return next;
      }
      return list;
    }
    return [
      ...list,
      {
        key,
        connectionId: entry.connectionId,
        database: entry.database,
        schema: entry.schema,
      },
    ];
  });
}

export function removeOpenedDatabaseFromSession(
  session: WorkspaceSession,
  key: string,
  options?: { skipDisconnectCheck?: boolean },
): void {
  const prev = session.openedDatabases();
  const removed = prev.find((item) => item.key === key);
  if (!removed) return;
  const next = prev.filter((item) => item.key !== key);
  session.openedDatabases.set(next);
  const hadSnap = session.dbSnapshots.delete(key);

  const activeCid = session.activeConnectionId();
  const activeDb = session.activeDatabase();
  const activeDialect = activeCid ? sessionConnectionBridge?.getDialect(activeCid) : undefined;
  const isActive =
    session.activeDbKey === key ||
    Boolean(
      activeCid &&
        (activeDb || activeDialect === "redis") &&
        openedDbKey(activeCid, activeDb ?? "", activeDialect) === key,
    );

  if (isActive) {
    const fallback = next[0] ?? null;
    if (fallback) {
      const fallbackSnap = session.dbSnapshots.get(fallback.key) ?? createDefaultSnapshot();
      session.activeDbKey = fallback.key;
      batch(() => {
        session.activeConnectionId.set(fallback.connectionId);
        session.activeDatabase.set(fallback.database);
        session.activeSchema.set(fallback.schema ?? null);
        applySnapshotToSession(session, fallbackSnap);
        bumpBackgroundTabsRev(session);
      });
    } else {
      session.activeDbKey = null;
      batch(() => {
        session.activeConnectionId.set(null);
        session.activeDatabase.set(null);
        session.activeSchema.set(null);
        applySnapshotToSession(session, createDefaultSnapshot());
        bumpBackgroundTabsRev(session);
      });
    }
  } else if (hadSnap) {
    bumpBackgroundTabsRev(session);
  }

  if (!options?.skipDisconnectCheck) {
    disconnectUnusedConnectionsInTablePlus([removed.connectionId]);
  }
}

/** Closes every opened database in `session` except `keepKey`. */
export function closeOtherOpenedDatabasesInSession(
  session: WorkspaceSession,
  keepKey: string,
): void {
  const prev = session.openedDatabases();
  const kept = prev.find((item) => item.key === keepKey);
  if (!kept) return;
  const removedConnIds = prev
    .filter((item) => item.key !== keepKey)
    .map((item) => item.connectionId);

  if (session.activeDbKey !== keepKey) {
    switchActiveDatabaseInSession(session, keepKey);
    batch(() => {
      session.activeConnectionId.set(kept.connectionId);
      session.activeDatabase.set(kept.database);
      session.activeSchema.set(kept.schema ?? null);
    });
  }

  let deletedAny = false;
  for (const existingKey of Array.from(session.dbSnapshots.keys())) {
    if (existingKey !== keepKey) {
      session.dbSnapshots.delete(existingKey);
      deletedAny = true;
    }
  }
  session.openedDatabases.set([kept]);
  if (deletedAny) bumpBackgroundTabsRev(session);

  disconnectUnusedConnectionsInTablePlus(removedConnIds);
}

/** Guarded removal of an opened database from a rail menu: confirms dirty tabs before discarding. */
export function requestRemoveOpenedDatabaseFromSession(
  session: WorkspaceSession,
  key: string,
): void {
  const tabs = collectAllTabsForDbKey(session, key);
  const dirtyTabs = collectDirtyTabs(tabs);
  const doRemove = () => {
    recordRecoverableQueries(tabs);
    removeOpenedDatabaseFromSession(session, key);
  };
  if (dirtyTabs.length === 0) {
    doRemove();
    return;
  }
  requestGuardedDirtyAction(dirtyTabs, doRemove);
}

/** Guarded close-others from a rail menu: confirms dirty tabs in any closing database before discarding. */
export function requestCloseOtherOpenedDatabasesInSession(
  session: WorkspaceSession,
  keepKey: string,
): void {
  const closingTabs: WorkspaceTab[] = [];
  for (const item of session.openedDatabases()) {
    if (item.key === keepKey) continue;
    closingTabs.push(...collectAllTabsForDbKey(session, item.key));
  }
  const dirtyTabs = collectDirtyTabs(closingTabs);
  const doCloseOthers = () => {
    recordRecoverableQueries(closingTabs);
    closeOtherOpenedDatabasesInSession(session, keepKey);
  };
  if (dirtyTabs.length === 0) {
    doCloseOthers();
    return;
  }
  requestGuardedDirtyAction(dirtyTabs, doCloseOthers);
}

/**
 * Detaches an opened database (along with all of its open center tabs) from `sourceSession`
 * into a brand-new independent workspace window.
 */
export function moveOpenedDatabaseToNewWindow(
  sourceSession: WorkspaceSession,
  entryKey: string,
  clearNonTransferableDirty = false,
): WorkspaceSession | null {
  const entry = sourceSession.openedDatabases().find((item) => item.key === entryKey);
  if (!entry) return null;

  const isActiveInSource = sourceSession.activeDbKey === entryKey;
  const rawSnap = isActiveInSource
    ? captureCurrentSnapshot(sourceSession)
    : (sourceSession.dbSnapshots.get(entryKey) ?? createDefaultSnapshot());

  const snap: DatabaseTabSnapshot = clearNonTransferableDirty
    ? {
        ...rawSnap,
        tabsById: Object.fromEntries(
          Object.entries(rawSnap.tabsById).map(([id, tab]) => [
            id,
            tab.dirty && (tab.kind === "table" || tab.kind === "table-designer")
              ? { ...tab, dirty: false }
              : tab,
          ]),
        ),
      }
    : rawSnap;

  const targetSession = createExtraWorkspaceSession();
  targetSession.openedDatabases.set([entry]);
  targetSession.activeDbKey = entry.key;
  targetSession.dbSnapshots.set(entry.key, snap);
  batch(() => {
    targetSession.activeConnectionId.set(entry.connectionId);
    targetSession.activeDatabase.set(entry.database);
    targetSession.activeSchema.set(entry.schema ?? null);
  });
  applySnapshotToSession(targetSession, snap);

  removeOpenedDatabaseFromSession(sourceSession, entryKey);
  return targetSession;
}

/**
 * Guarded move-to-new-window: table data edits live in native datasets and structure edits live
 * in local designer drafts that cannot transfer via tab metadata alone, so confirm before moving.
 */
export function requestMoveOpenedDatabaseToNewWindow(
  sourceSession: WorkspaceSession,
  entryKey: string,
): void {
  const tabs = collectAllTabsForDbKey(sourceSession, entryKey);
  const nonTransferableDirty = tabs.filter(
    (tab) => tab.dirty && (tab.kind === "table" || tab.kind === "table-designer"),
  );
  if (nonTransferableDirty.length === 0) {
    moveOpenedDatabaseToNewWindow(sourceSession, entryKey, false);
    return;
  }
  requestGuardedDirtyAction(nonTransferableDirty, () => {
    moveOpenedDatabaseToNewWindow(sourceSession, entryKey, true);
  });
}

export function removeConnectionFromAllSessions(connectionId: string): void {
  const sessions = [mainWorkspaceSession, ...extraWorkspaceSessions()];
  for (const session of sessions) {
    const keysToRemove = session
      .openedDatabases()
      .filter((e) => e.connectionId === connectionId)
      .map((e) => e.key);
    for (const key of keysToRemove) {
      removeOpenedDatabaseFromSession(session, key, { skipDisconnectCheck: true });
    }
  }
}

// ---- Per-session dock / tab helpers ----

function collectPanels(node: DockNode): string[] {
  if (node.type === "tabs") return node.panels;
  return node.children.flatMap(collectPanels);
}

function focusPanel(node: DockNode, panelId: string): { node: DockNode; found: boolean } {
  if (node.type === "tabs") {
    const idx = node.panels.indexOf(panelId);
    if (idx >= 0) return { node: { ...node, activeIndex: idx }, found: true };
    return { node, found: false };
  }
  let found = false;
  const children = node.children.map((child) => {
    if (found) return child;
    const res = focusPanel(child, panelId);
    if (res.found) found = true;
    return res.node;
  });
  return { node: { ...node, children }, found };
}

function insertPanel(node: DockNode, panelId: string): { node: DockNode; inserted: boolean } {
  if (node.type === "tabs") {
    const existing = node.panels.indexOf(panelId);
    if (existing >= 0) return { node: { ...node, activeIndex: existing }, inserted: true };
    const panels = [...node.panels, panelId];
    return { node: { ...node, panels, activeIndex: panels.length - 1 }, inserted: true };
  }
  let inserted = false;
  const children = node.children.map((child) => {
    if (inserted) return child;
    const res = insertPanel(child, panelId);
    if (res.inserted) inserted = true;
    return res.node;
  });
  if (!inserted) {
    children.push({ type: "tabs", panels: [panelId], activeIndex: 0 });
  }
  return { node: { ...node, children }, inserted: true };
}

function replacePanel(
  node: DockNode,
  oldPanelId: string,
  newPanelId: string,
): { node: DockNode; replaced: boolean } {
  if (node.type === "tabs") {
    const idx = node.panels.indexOf(oldPanelId);
    if (idx < 0) return { node, replaced: false };
    const panels = node.panels.map((id, i) => (i === idx ? newPanelId : id));
    return { node: { ...node, panels, activeIndex: idx }, replaced: true };
  }
  let replaced = false;
  const children = node.children.map((child) => {
    if (replaced) return child;
    const res = replacePanel(child, oldPanelId, newPanelId);
    if (res.replaced) replaced = true;
    return res.node;
  });
  return { node: { ...node, children }, replaced };
}

function removePanel(node: DockNode, panelId: string): DockNode {
  if (node.type === "tabs") {
    const idx = node.panels.indexOf(panelId);
    if (idx < 0) return node;
    const panels = node.panels.filter((id) => id !== panelId);
    const activeIndex = Math.max(0, Math.min(node.activeIndex ?? 0, Math.max(0, panels.length - 1)));
    return { ...node, panels, activeIndex };
  }
  const updated = node.children.map((c) => removePanel(c, panelId));
  const nonEmpty = updated.filter((c) => c.type !== "tabs" || c.panels.length > 0);
  const children = nonEmpty.length > 0 ? nonEmpty : updated.slice(0, 1);
  if (children.length !== node.children.length) {
    const { sizes: _stale, ...rest } = node;
    return { ...rest, children };
  }
  return { ...node, children };
}

export function pinTabInSession(session: WorkspaceSession, tabId: string): void {
  if (session.isMain) {
    globalPinWorkspaceTab(tabId);
    return;
  }
  session.tabsById.update((m) => {
    const existing = m[tabId];
    if (!existing || !existing.preview) return m;
    return { ...m, [tabId]: { ...existing, preview: false } };
  });
}

export function focusTabInSession(session: WorkspaceSession, tabId: string): void {
  session.dockLayout.update((layout) => {
    const focused = focusPanel(layout.center, tabId);
    return focused.found ? { ...layout, center: focused.node } : layout;
  });
  session.activeTabId.set(tabId);
  if (session.isMain) {
    scheduleWorkspacePersist();
  }
}

export function cycleTabInSession(session: WorkspaceSession, delta: 1 | -1): void {
  const ids = collectPanels(session.dockLayout().center).filter(
    (id) => id !== "__navigator__" && id !== "__inspector__" && id !== "__ai__",
  );
  if (ids.length <= 1) return;
  const current = session.activeTabId();
  const idx = current ? ids.indexOf(current) : -1;
  const baseIdx = idx >= 0 ? idx : 0;
  const nextIdx = (baseIdx + delta + ids.length) % ids.length;
  focusTabInSession(session, ids[nextIdx]!);
}

export function openTabInSession(session: WorkspaceSession, tab: WorkspaceTab): void {
  if (session.isMain) {
    globalOpenWorkspaceTab(tab);
    return;
  }
  const existing = session.tabsById()[tab.id];
  const nextTab: WorkspaceTab = existing
    ? { ...existing, ...tab, preview: existing.preview ? Boolean(tab.preview) : false }
    : { ...tab, preview: Boolean(tab.preview) };

  const previewToReplace =
    !existing && nextTab.preview
      ? (collectPanels(session.dockLayout().center).find((id) => {
          const candidate = session.tabsById()[id];
          return Boolean(candidate?.preview && !candidate.dirty && id !== tab.id);
        }) ?? null)
      : null;

  if (previewToReplace) {
    session.tabsById.update((m) => {
      const copy = { ...m, [tab.id]: nextTab };
      delete copy[previewToReplace];
      return copy;
    });
    session.dockLayout.update((layout) => {
      const replaced = replacePanel(layout.center, previewToReplace, tab.id);
      if (replaced.replaced) return { ...layout, center: replaced.node };
      return { ...layout, center: insertPanel(layout.center, tab.id).node };
    });
    session.activeTabId.set(tab.id);
    return;
  }

  session.tabsById.update((m) => ({ ...m, [tab.id]: nextTab }));
  session.dockLayout.update((layout) => {
    const focused = focusPanel(layout.center, tab.id);
    if (focused.found) return { ...layout, center: focused.node };
    return { ...layout, center: insertPanel(layout.center, tab.id).node };
  });
  session.activeTabId.set(tab.id);
}

function forceCloseTabInSession(session: WorkspaceSession, tabId: string): void {
  flushQueryDraftForTab(tabId);
  const closingTab = session.tabsById()[tabId];
  if (closingTab) {
    recordRecoverableQueries([closingTab]);
  }
  session.tabsById.update((m) => {
    if (!(tabId in m)) return m;
    const copy = { ...m };
    delete copy[tabId];
    return copy;
  });
  session.dockLayout.update((layout) => ({
    ...layout,
    center: removePanel(layout.center, tabId),
  }));
  if (session.activeTabId() === tabId) {
    const remaining = Object.keys(session.tabsById());
    session.activeTabId.set(remaining[remaining.length - 1] ?? null);
  }
}

export function closeTabInSession(session: WorkspaceSession, tabId: string): void {
  if (session.isMain) {
    globalRequestCloseWorkspaceTab(tabId);
    return;
  }
  flushQueryDraftForTab(tabId);
  const closingTab = session.tabsById()[tabId];
  if (closingTab?.dirty) {
    requestGuardedDirtyAction([closingTab], () => {
      forceCloseTabInSession(session, tabId);
    });
    return;
  }
  forceCloseTabInSession(session, tabId);
}

export function isSidebarOpenInSession(session: WorkspaceSession): boolean {
  const left = session.dockLayout().left;
  return Boolean(left && left.open !== false && collectPanels(left.layout).length > 0);
}

export function isInspectorOpenInSession(session: WorkspaceSession): boolean {
  const right = session.dockLayout().right;
  return Boolean(right && right.open !== false && collectPanels(right.layout).length > 0);
}

export function toggleSidebarInSession(session: WorkspaceSession): void {
  if (session.isMain) {
    globalToggleSidebar();
    return;
  }
  animatePanelLayout();
  session.dockLayout.update((layout) => {
    if (!layout.left || collectPanels(layout.left.layout).length === 0) return layout;
    return { ...layout, left: { ...layout.left, open: layout.left.open === false } };
  });
}

export function toggleInspectorInSession(session: WorkspaceSession): void {
  if (session.isMain) {
    globalToggleInspector();
    return;
  }
  animatePanelLayout();
  session.dockLayout.update((layout) => {
    if (!layout.right || collectPanels(layout.right.layout).length === 0) {
      return {
        ...layout,
        right: {
          layout: { type: "tabs", id: 20, panels: [INSPECTOR_PANEL_ID], activeIndex: 0 },
          size: 320,
          open: true,
          collapsible: true,
        },
      };
    }
    return { ...layout, right: { ...layout.right, open: layout.right.open === false } };
  });
}

export function setDockLayoutInSession(session: WorkspaceSession, layout: DockAreaLayout): void {
  if (session.isMain) {
    setDockLayoutPersisted(layout);
    return;
  }
  session.dockLayout.set(layout);
}

export function setActiveTabInSession(session: WorkspaceSession, panelId: string): void {
  session.activeTabId.set(panelId);
  if (session.isMain) {
    scheduleWorkspacePersist();
  }
}

/**
 * Instant hot-switch between `"tableplus"` and `"navicat"` workspace styles without
 * disconnecting any active database sessions:
 * - Switching to Navicat closes the Connection Manager, opens/focuses the main window,
 *   restores the pinned Objects home tab, and closes clean extra workspace windows
 *   (keeping any extra window that still holds unsaved edits).
 * - Switching to TablePlus removes the Objects home tab, registers the current active
 *   database in the TablePlus DB rail if present, and opens Connection Manager on desktop
 *   only when no workspace connection or tab is open.
 */
export function switchUiStyle(next: UiStyle): void {
  updateSettings({ uiStyle: next });
  if (next === "navicat") {
    closeConnectionManager();
    openMainWindow();
    markWorkspaceFocused("main");
    ensureObjectsHomeTabInMain();
    for (const session of [...extraWorkspaceSessions()]) {
      const dirtyTabs = collectDirtyTabs(collectAllTabsInSession(session));
      if (dirtyTabs.length === 0) {
        closeExtraWorkspaceSession(session.windowId);
      }
    }
    return;
  }

  removeObjectsHomeTabFromMain();
  const cid = mainWorkspaceSession.activeConnectionId();
  const db = mainWorkspaceSession.activeDatabase();
  if (cid && db) {
    const dialect = sessionConnectionBridge?.getDialect(cid);
    const key = openedDbKey(cid, db, dialect);
    addOpenedDatabaseToSession(mainWorkspaceSession, {
      connectionId: cid,
      database: db,
      schema: mainWorkspaceSession.activeSchema(),
      dialect,
    });
    mainWorkspaceSession.activeDbKey = key;
  }
  const hasWork =
    Boolean(cid) ||
    Object.keys(mainWorkspaceSession.tabsById()).length > 0 ||
    extraWorkspaceSessions().length > 0;
  if (!hasWork && desktopAvailable) {
    openConnectionManager();
  }
}

function patchTabInMap(
  map: Record<string, WorkspaceTab>,
  tabId: string,
  patch: Partial<WorkspaceTab>,
): { next: Record<string, WorkspaceTab>; found: boolean; changed: boolean } {
  const existing = map[tabId];
  if (!existing) return { next: map, found: false, changed: false };
  const effectivePatch = patch.dirty && existing.preview ? { ...patch, preview: false } : patch;
  let changed = false;
  for (const key of Object.keys(effectivePatch) as Array<keyof WorkspaceTab>) {
    if (existing[key] !== effectivePatch[key]) {
      changed = true;
      break;
    }
  }
  if (!changed) return { next: map, found: true, changed: false };
  return { next: { ...map, [tabId]: { ...existing, ...effectivePatch } }, found: true, changed: true };
}

registerExtraSessionWorkspaceBridge({
  updateTab(tabId, patch) {
    for (const session of extraWorkspaceSessions()) {
      let matched = false;
      session.tabsById.update((map) => {
        const res = patchTabInMap(map, tabId, patch);
        matched = res.found;
        return res.changed ? res.next : map;
      });
      if (matched) return true;
      for (const [key, snap] of session.dbSnapshots.entries()) {
        const res = patchTabInMap(snap.tabsById, tabId, patch);
        if (res.found) {
          if (res.changed) {
            session.dbSnapshots.set(key, { ...snap, tabsById: res.next });
          }
          return true;
        }
      }
    }
    // Also update any matching tab stored in main's background DB snapshots.
    for (const [key, snap] of mainWorkspaceSession.dbSnapshots.entries()) {
      const res = patchTabInMap(snap.tabsById, tabId, patch);
      if (res.found) {
        if (res.changed) {
          mainWorkspaceSession.dbSnapshots.set(key, { ...snap, tabsById: res.next });
        }
        return true;
      }
    }
    return false;
  },
  isTabVisible(tabId) {
    for (const session of extraWorkspaceSessions()) {
      if (session.activeTabId() === tabId) return true;
      if (isPanelActiveInCenterNode(session.dockLayout().center, tabId)) return true;
    }
    return false;
  },
  getFocusedActiveTabId() {
    return getFocusedWorkspaceSession().activeTabId();
  },
});
