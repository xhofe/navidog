import { signal, Storage, type Point } from "nsh";
import type { DockAreaLayout, DockNode, DockRegion } from "nsh/base";
import { Window, isAvailable as desktopAvailable } from "nsh/desktop";
import { t } from "nsh/i18n";
import { nativeApi } from "../lib/native";
import { hydrateTableFilters } from "../features/shared/table-viewer/filterStore";
import {
  hydrateDefaultQuerySqls,
  pushClosedQueryTab,
} from "../features/shared/query/queryDraftStore";
import { settings } from "./settings";
import { animatePanelLayout } from "../theme/motion";

/** Brings an already-open secondary window to the front and focuses it. */
function raiseOpenWindow(id: string): void {
  if (!desktopAvailable) return;
  const win = Window.get(id);
  if (!win) return;
  win.show();
  win.focus();
}

/** Brings the main workspace window to the front and focuses it. */
export function raiseMainWindow(): void {
  raiseOpenWindow("main");
}

export const mainWindowOpen = signal<boolean>(!desktopAvailable || nativeApi.hasReloadSnapshot());
export const connectionManagerOpen = signal<boolean>(false);

/** Opens (if closed) and focuses the main workspace window. */
export function openMainWindow(): void {
  mainWindowOpen.set(true);
  raiseMainWindow();
}

/** Opens (if closed) and focuses the standalone Connection Manager window. */
export function openConnectionManager(): void {
  connectionManagerOpen.set(true);
  raiseOpenWindow("connection-manager");
}

/** Hides/closes the standalone Connection Manager window. */
export function closeConnectionManager(): void {
  connectionManagerOpen.set(false);
}

export type WorkspaceTabKind =
  | "objects"
  | "table"
  | "query"
  | "table-designer"
  | "object-designer"
  | "maintenance"
  | "redis-browser"
  | "redis-console"
  | "redis-info"
  | "redis-pubsub"
  | "redis-monitor";

export type ObjectCategoryKind =
  | "table"
  | "view"
  | "function"
  | "procedure"
  | "trigger"
  | "event";

export interface WorkspaceTab {
  id: string;
  kind: WorkspaceTabKind;
  title: string;
  connectionId: string;
  database?: string;
  schema?: string;
  objectName?: string;
  objectKind?: ObjectCategoryKind;
  dirty?: boolean;
  /** Unpinned VS Code-style preview tab (italic title; replaced by next preview open). */
  preview?: boolean;
  /** Saved `.sql` file name under `profiles/<conn>/<db>[/<schema>]/<name>.sql` for query tabs. */
  savedQueryName?: string | null;
  /** SQL last written to that file. The draft in `initialSql` can diverge while the tab is dirty. */
  savedSql?: string;
  /** True for the primary scratchpad SQL tab that persists its SQL per connection/database. */
  isDefaultQuery?: boolean;
  /** Optional initial or draft SQL for query tabs or object designer tabs. */
  initialSql?: string;
  /** Transient flag: auto-run once on mount if the SQL is classified read-only. */
  autoRunReadOnly?: boolean;
}

export interface InspectorTarget {
  connectionId: string;
  dialect?: string;
  host?: string;
  serverVersion?: string;
  database?: string;
  schema?: string;
  objectName?: string;
  objectKind?: string;
  rowCount?: number;
  engine?: string;
  collation?: string;
  comment?: string;
  ddl?: string;
  columns?: Array<{
    name: string;
    dataType: string;
    nullable: boolean;
    primaryKey: boolean;
    defaultValue?: string | null;
    comment?: string | null;
  }>;
}

export interface StatusInfo {
  connectionId?: string;
  connectionLabel?: string;
  connected?: boolean;
  rowCount?: number;
  elapsedMs?: number;
  pendingChanges?: number;
  message?: string;
}

export const NAVIGATOR_PANEL_ID = "__navigator__";
export const INSPECTOR_PANEL_ID = "__inspector__";
export const AI_PANEL_ID = "__ai__";
/** Pinned Navicat-style Objects home tab in the center workspace. */
export const OBJECTS_HOME_TAB_ID = "__objects__";
/** Active category shown inside the Navicat Objects home tab and TitleBar switcher. */
export const activeObjectCategory = signal<ObjectCategoryKind>("table");

export const DOCK_UTILITY_PANEL_IDS = new Set<string>([
  NAVIGATOR_PANEL_ID,
  INSPECTOR_PANEL_ID,
  AI_PANEL_ID,
]);

export function isDockUtilityPanel(panelId: string): boolean {
  return DOCK_UTILITY_PANEL_IDS.has(panelId);
}

const WORKSPACE_STORAGE_KEY = "navidog.workspace.v2";

export function createDefaultDockLayout(): DockAreaLayout {
  return {
    left: {
      layout: { type: "tabs", id: 10, panels: [NAVIGATOR_PANEL_ID], activeIndex: 0 },
      size: 324,
      open: true,
      collapsible: true,
    },
    center: {
      type: "split",
      id: 1,
      axis: "horizontal",
      children: [{ type: "tabs", id: 2, panels: [], activeIndex: 0 }],
    },
    right: {
      layout: {
        type: "tabs",
        id: 20,
        panels: [INSPECTOR_PANEL_ID, AI_PANEL_ID],
        activeIndex: 0,
      },
      size: 320,
      open: false,
      collapsible: true,
    },
  };
}

export type SettingsTabId = "general" | "editor" | "ai" | "mcp" | "security" | "updates" | "about";

/** A workspace document tab popped out into its own native desktop window. */
export interface DetachedTabWindow {
  windowId: string;
  tabId: string;
  position?: Point | null;
}

/** Reserve window slots for main, connection-manager, settings, and connection-editor under `nsh.json` max=16. */
export const MAX_DETACHED_TAB_WINDOWS = 12;

export const dockLayout = signal<DockAreaLayout>(createDefaultDockLayout());
export const tabsById = signal<Record<string, WorkspaceTab>>({});
export const detachedWindows = signal<DetachedTabWindow[]>([]);
export const lastFocusedWindowId = signal<string>("main");
export const activeTabId = signal<string | null>(null);

/** Records the most recently focused non-modal app window for modal dialog parenting. */
export function markWindowFocused(windowId: string): void {
  if (lastFocusedWindowId() !== windowId) {
    lastFocusedWindowId.set(windowId);
  }
}

/**
 * Resolves which open window should own transient modal dialogs (such as password
 * and master-key unlock prompts) so prompts stay attached to detached tab windows.
 */
export function resolveActiveParentWindowId(explicitParent?: string): string {
  if (explicitParent) return explicitParent;
  if (desktopAvailable) {
    for (const w of detachedWindows()) {
      if (Window.get(w.windowId)?.state()?.focused) return w.windowId;
    }
    if (connectionDialogState().open && Window.get("connection-editor")?.state()?.focused) {
      return "connection-editor";
    }
    if (connectionManagerOpen() && Window.get("connection-manager")?.state()?.focused) {
      return "connection-manager";
    }
    if (settingsOpen() && Window.get("settings")?.state()?.focused) {
      return "settings";
    }
    if (Window.get("main")?.state()?.focused) {
      return "main";
    }
  }
  const last = lastFocusedWindowId();
  if (last === "connection-editor" && connectionDialogState().open) return last;
  if (last === "connection-manager" && connectionManagerOpen()) return last;
  if (last === "settings" && settingsOpen()) return last;
  if (detachedWindows().some((w) => w.windowId === last)) return last;
  if (last === "main" && mainWindowOpen()) return "main";
  if (connectionDialogState().open) return "connection-editor";
  if (connectionManagerOpen()) return "connection-manager";
  if (settingsOpen()) return "settings";
  return "main";
}
export const inspectorTarget = signal<InspectorTarget | null>(null);
export const statusInfo = signal<StatusInfo>({});

// Global overlays & dialogs
export const settingsOpen = signal(false);
export const settingsInitialTab = signal<SettingsTabId>("general");
export const settingsRequestNonce = signal(0);
export const commandPaletteOpen = signal(false);
export const quickOpenOpen = signal(false);
export const commandLoggerOpen = signal(false);
export const connectionDialogState = signal<{
  open: boolean;
  editId?: string | null;
  /** Originating workspace window ID when launched from a workspace's Open Connection picker. */
  targetSessionId?: string | null;
}>({
  open: false,
  editId: null,
  targetSessionId: null,
});

/** Tabs a close command will drop once the user discards unsaved edits. */
export interface PendingTabClose {
  ids: string[];
  /** Optional display titles for tabs living in extra workspaces or background DB snapshots. */
  titles?: Record<string, string>;
  /** Panel to focus after the close, when the command asked for one. */
  focusId?: string;
  /** Optional custom confirm callback for extra-session tabs, windows, rail DB closes, or moves. */
  onConfirm?: () => void;
}

export const pendingTabClose = signal<PendingTabClose | null>(null);

export interface ExtraSessionWorkspaceBridge {
  updateTab: (tabId: string, patch: Partial<WorkspaceTab>) => boolean;
  isTabVisible: (tabId: string) => boolean;
  getFocusedActiveTabId: () => string | null;
}

let extraSessionBridge: ExtraSessionWorkspaceBridge | null = null;

/** Registered once by `workspaceSessions.ts` to avoid circular imports while keeping tab helpers multi-window aware. */
export function registerExtraSessionWorkspaceBridge(bridge: ExtraSessionWorkspaceBridge): void {
  extraSessionBridge = bridge;
}

/** Tabs closed by `closeWorkspaceTab` during this turn. Nested dock echoes must not prompt. */
let forcedTabCloses: Set<string> | null = null;

interface PersistedWorkspace {
  layout: DockAreaLayout;
  tabs: Record<string, WorkspaceTab>;
  detachedTabIds?: string[];
  activeTabId: string | null;
}

let persistTimer: ReturnType<typeof setTimeout> | null = null;
let workspaceHydrated = false;

/** Debounced persistence of open tabs, query drafts, active tab, and unified dock layout. */
export function scheduleWorkspacePersist(): void {
  if (persistTimer) clearTimeout(persistTimer);
  persistTimer = setTimeout(() => {
    persistTimer = null;
    const payload: PersistedWorkspace = {
      layout: dockLayout(),
      tabs: tabsById(),
      detachedTabIds: detachedWindows().map((w) => w.tabId),
      activeTabId: activeTabId(),
    };
    void Storage.setItem(WORKSPACE_STORAGE_KEY, JSON.stringify(payload));
  }, 200);
}

function collectPanelIds(node: DockNode): string[] {
  if (node.type === "tabs") return node.panels;
  return node.children.flatMap(collectPanelIds);
}

function sanitizeNode(node: DockNode, validIds: Set<string>, seen: Set<string>): DockNode {
  if (node.type === "tabs") {
    const panels: string[] = [];
    for (const id of node.panels) {
      if (seen.has(id)) continue;
      if (isDockUtilityPanel(id) || validIds.has(id)) {
        seen.add(id);
        panels.push(id);
      }
    }
    const activeIndex = Math.max(0, Math.min(node.activeIndex ?? 0, Math.max(0, panels.length - 1)));
    return { ...node, panels, activeIndex };
  }
  const children = node.children.map((c) => sanitizeNode(c, validIds, seen));
  return { ...node, children };
}

function insertPanelIntoNode(node: DockNode, panelId: string, activate = true): { node: DockNode; inserted: boolean } {
  if (node.type === "tabs") {
    const existing = node.panels.indexOf(panelId);
    if (existing >= 0) {
      return {
        node: activate ? { ...node, activeIndex: existing } : node,
        inserted: true,
      };
    }
    const nextPanels = [...node.panels, panelId];
    return {
      node: {
        ...node,
        panels: nextPanels,
        activeIndex: activate ? nextPanels.length - 1 : (node.activeIndex ?? 0),
      },
      inserted: true,
    };
  }
  let inserted = false;
  const children = node.children.map((child) => {
    if (inserted) return child;
    const res = insertPanelIntoNode(child, panelId, activate);
    if (res.inserted) inserted = true;
    return res.node;
  });
  if (!inserted) {
    children.push({ type: "tabs", panels: [panelId], activeIndex: 0 });
    inserted = true;
  }
  return { node: { ...node, children }, inserted };
}

function focusExistingPanel(node: DockNode, panelId: string): { node: DockNode; found: boolean } {
  if (node.type === "tabs") {
    const idx = node.panels.indexOf(panelId);
    if (idx >= 0) {
      return { node: { ...node, activeIndex: idx }, found: true };
    }
    return { node, found: false };
  }
  let found = false;
  const children = node.children.map((child) => {
    if (found) return child;
    const res = focusExistingPanel(child, panelId);
    if (res.found) found = true;
    return res.node;
  });
  return { node: { ...node, children }, found };
}

function replacePanelInNode(
  node: DockNode,
  oldPanelId: string,
  newPanelId: string,
  activate = true,
): { node: DockNode; replaced: boolean } {
  if (node.type === "tabs") {
    const idx = node.panels.indexOf(oldPanelId);
    if (idx < 0) return { node, replaced: false };
    const panels = node.panels.map((id, i) => (i === idx ? newPanelId : id));
    return {
      node: { ...node, panels, activeIndex: activate ? idx : (node.activeIndex ?? 0) },
      replaced: true,
    };
  }
  let replaced = false;
  const children = node.children.map((child) => {
    if (replaced) return child;
    const res = replacePanelInNode(child, oldPanelId, newPanelId, activate);
    if (res.replaced) replaced = true;
    return res.node;
  });
  return { node: { ...node, children }, replaced };
}

function removePanelFromNode(node: DockNode, panelId: string): DockNode {
  if (node.type === "tabs") {
    const idx = node.panels.indexOf(panelId);
    if (idx < 0) return node;
    const panels = node.panels.filter((id) => id !== panelId);
    const activeIndex = Math.max(0, Math.min(node.activeIndex ?? 0, Math.max(0, panels.length - 1)));
    return { ...node, panels, activeIndex };
  }
  const updatedChildren = node.children.map((child) => removePanelFromNode(child, panelId));
  const nonEmpty = updatedChildren.filter(
    (child) => child.type !== "tabs" || child.panels.length > 0,
  );
  const children = nonEmpty.length > 0 ? nonEmpty : updatedChildren.slice(0, 1);
  if (children.length !== node.children.length) {
    const { sizes: _staleSizes, ...rest } = node;
    return { ...rest, children };
  }
  return { ...node, children };
}

function findTabsNodeContaining(node: DockNode, panelId: string): Extract<DockNode, { type: "tabs" }> | null {
  if (node.type === "tabs") {
    return node.panels.includes(panelId) ? node : null;
  }
  for (const child of node.children) {
    const found = findTabsNodeContaining(child, panelId);
    if (found) return found;
  }
  return null;
}

function isPanelActiveInNode(node: DockNode, panelId: string): boolean {
  if (node.type === "tabs") {
    if (node.panels.length === 0) return false;
    const idx = Math.max(0, Math.min(node.activeIndex ?? 0, node.panels.length - 1));
    return node.panels[idx] === panelId;
  }
  return node.children.some((child) => isPanelActiveInNode(child, panelId));
}

function getActivePanelInNode(node: DockNode): string | null {
  if (node.type === "tabs") {
    if (node.panels.length === 0) return null;
    const idx = Math.max(0, Math.min(node.activeIndex ?? 0, node.panels.length - 1));
    return node.panels[idx] ?? null;
  }
  for (const child of node.children) {
    const active = getActivePanelInNode(child);
    if (active) return active;
  }
  return null;
}

/** Syncs `activeTabId` back to the selected center dock tab when the main window regains focus. */
export function syncActiveTabToMainDock(): void {
  const cur = activeTabId();
  if (cur && !isTabDetached(cur)) return;
  const centerActive = getActivePanelInNode(dockLayout().center);
  if (centerActive && !isDockUtilityPanel(centerActive)) {
    activeTabId.set(centerActive);
  } else {
    activeTabId.set(null);
  }
}

function ensureDockRegionHasPanel(
  region: DockRegion | null | undefined,
  panelId: string,
  defaultSize: number,
  defaultId: number,
): DockRegion {
  if (!region || collectPanelIds(region.layout).length === 0) {
    return {
      layout: { type: "tabs", id: defaultId, panels: [panelId], activeIndex: 0 },
      size: region?.size ?? defaultSize,
      open: region?.open ?? true,
      collapsible: true,
    };
  }
  return {
    ...region,
    layout: insertPanelIntoNode(region.layout, panelId, false).node,
  };
}

/**
 * Returns true when `panelId` currently lives inside a side dock (`left`, `right`, or `bottom`)
 * whose tab group holds only a single panel — so its tab strip should collapse to 0px height.
 */
export function isSingleTabSideDockPanel(layout: DockAreaLayout, panelId: string): boolean {
  for (const region of [layout.left, layout.right, layout.bottom]) {
    if (!region) continue;
    const group = findTabsNodeContaining(region.layout, panelId);
    if (group) {
      return group.panels.length <= 1;
    }
  }
  return false;
}

/** Returns true when `panelId` currently resides in any side dock (`left`, `right`, `bottom`). */
export function isPanelInSideDock(layout: DockAreaLayout, panelId: string): boolean {
  for (const region of [layout.left, layout.right, layout.bottom]) {
    if (region && findTabsNodeContaining(region.layout, panelId)) {
      return true;
    }
  }
  return false;
}

function sanitizeLayout(raw: DockAreaLayout, validIds: Set<string>): DockAreaLayout {
  const seen = new Set<string>();
  const center = sanitizeNode(raw.center, validIds, seen);
  let left: DockRegion | null | undefined = raw.left
    ? { ...raw.left, layout: sanitizeNode(raw.left.layout, validIds, seen) }
    : null;
  let right: DockRegion | null | undefined = raw.right
    ? { ...raw.right, layout: sanitizeNode(raw.right.layout, validIds, seen) }
    : null;
  const bottom: DockRegion | null | undefined = raw.bottom
    ? { ...raw.bottom, layout: sanitizeNode(raw.bottom.layout, validIds, seen) }
    : null;

  const allPresent = new Set<string>([
    ...collectPanelIds(center),
    ...(left ? collectPanelIds(left.layout) : []),
    ...(right ? collectPanelIds(right.layout) : []),
    ...(bottom ? collectPanelIds(bottom.layout) : []),
  ]);

  if (!allPresent.has(NAVIGATOR_PANEL_ID)) {
    left = ensureDockRegionHasPanel(left, NAVIGATOR_PANEL_ID, 244, 10);
  }
  if (!allPresent.has(INSPECTOR_PANEL_ID)) {
    right = ensureDockRegionHasPanel(right, INSPECTOR_PANEL_ID, 320, 20);
  }
  if (!allPresent.has(AI_PANEL_ID)) {
    right = ensureDockRegionHasPanel(right, AI_PANEL_ID, 320, 20);
  }

  return {
    center,
    left: left && collectPanelIds(left.layout).length > 0 ? left : null,
    right: right && collectPanelIds(right.layout).length > 0 ? right : null,
    bottom: bottom && collectPanelIds(bottom.layout).length > 0 ? bottom : null,
  };
}

/** Query drafts survive restart. Grid and designer edits do not, so only queries stay dirty. */
function restoredTab(tab: WorkspaceTab): WorkspaceTab {
  if (tab.kind !== "query") {
    if (tab.kind === "table" && tab.objectName) {
      return { ...tab, title: tab.objectName, dirty: false };
    }
    return { ...tab, dirty: false };
  }
  if (!tab.savedQueryName) {
    return { ...tab, dirty: false };
  }
  const draft = tab.initialSql ?? "";
  const dirty =
    typeof tab.savedSql === "string"
      ? draft !== tab.savedSql
      : Boolean(tab.dirty);
  return { ...tab, dirty };
}

/** Hydrates saved dock layout, open tabs, and active tab on app startup. */
export async function hydrateWorkspace(): Promise<void> {
  if (workspaceHydrated) return;
  workspaceHydrated = true;
  try {
    const [raw] = await Promise.all([
      Storage.getItem(WORKSPACE_STORAGE_KEY),
      hydrateTableFilters(),
      hydrateDefaultQuerySqls(),
    ]);
    if (!raw) return;
    const parsed = JSON.parse(raw) as Partial<PersistedWorkspace>;
    const restoredTabs: Record<string, WorkspaceTab> = {};
    if (parsed.tabs && typeof parsed.tabs === "object") {
      for (const [id, tab] of Object.entries(parsed.tabs)) {
        if (
          tab &&
          typeof tab === "object" &&
          typeof tab.id === "string" &&
          typeof tab.kind === "string" &&
          (tab.kind as string) !== "objects"
        ) {
          restoredTabs[id] = restoredTab(tab);
        }
      }
    }
    const validIds = new Set(Object.keys(restoredTabs));
    tabsById.set(restoredTabs);

    const restoredActiveId =
      parsed.activeTabId && validIds.has(parsed.activeTabId)
        ? parsed.activeTabId
        : (Object.keys(restoredTabs)[0] ?? null);

    if (parsed.layout && parsed.layout.center) {
      let sanitized = sanitizeLayout(parsed.layout, validIds);
      // Fold previously detached tabs back into the main dock on launch so no drafts are lost.
      if (Array.isArray(parsed.detachedTabIds)) {
        for (const id of parsed.detachedTabIds) {
          if (validIds.has(id) && !collectPanelIds(sanitized.center).includes(id)) {
            sanitized = {
              ...sanitized,
              center: insertPanelIntoNode(sanitized.center, id, id === restoredActiveId).node,
            };
          }
        }
      }
      // Keep the dock's activeIndex consistent with the restored activeTabId.
      if (restoredActiveId) {
        const focused = focusExistingPanel(sanitized.center, restoredActiveId);
        if (focused.found) {
          sanitized = { ...sanitized, center: focused.node };
        }
      }
      dockLayout.set(sanitized);
    }
    activeTabId.set(restoredActiveId);
  } catch {
    // Keep clean default layout if storage is empty or malformed.
  }
}

export function setDockLayoutPersisted(layout: DockAreaLayout): void {
  const dropped = dirtyPanelsDropped(dockLayout(), layout).filter((id) => !isTabCloseForced(id));
  if (dropped.length > 0) {
    // Keep the previous layout so the controlled dock snaps the tab back, and ask first.
    queueDirtyTabClose(dropped, undefined, "merge");
    return;
  }
  dockLayout.set(layout);
  scheduleWorkspacePersist();
}

/** Returns true if `tabId` is currently popped out into its own detached window. */
export function isTabDetached(tabId: string): boolean {
  return detachedWindows().some((w) => w.tabId === tabId);
}

/** Returns true if `tabId` is currently visible in any split tab group, extra workspace, detached window, or active. */
export function isWorkspaceTabVisible(tabId: string): boolean {
  if (activeTabId() === tabId) return true;
  if (isTabDetached(tabId)) return true;
  if (isPanelActiveInNode(dockLayout().center, tabId)) return true;
  return extraSessionBridge?.isTabVisible(tabId) ?? false;
}

function ensureObjectsTabInCenter(node: DockNode): DockNode {
  const existing = collectPanelIds(node);
  if (existing.includes(OBJECTS_HOME_TAB_ID)) return node;
  if (node.type === "tabs") {
    const hasPanels = node.panels.length > 0;
    const prevActive = node.activeIndex ?? 0;
    return {
      ...node,
      panels: [OBJECTS_HOME_TAB_ID, ...node.panels],
      activeIndex: hasPanels ? prevActive + 1 : 0,
    };
  }
  if (node.children.length === 0) {
    return {
      ...node,
      children: [{ type: "tabs", id: 2, panels: [OBJECTS_HOME_TAB_ID], activeIndex: 0 }],
    };
  }
  return {
    ...node,
    children: [ensureObjectsTabInCenter(node.children[0]), ...node.children.slice(1)],
  };
}

/** Ensures the pinned Navicat Objects home tab exists in the main workspace dock center. */
export function ensureObjectsHomeTabInMain(): void {
  dockLayout.update((layout) => ({
    ...layout,
    center: ensureObjectsTabInCenter(layout.center),
  }));
  if (!activeTabId()) {
    activeTabId.set(OBJECTS_HOME_TAB_ID);
  }
  scheduleWorkspacePersist();
}

/** Removes the Navicat Objects home tab from the main workspace dock center (used in TablePlus mode). */
export function removeObjectsHomeTabFromMain(): void {
  dockLayout.update((layout) => ({
    ...layout,
    center: removePanelFromNode(layout.center, OBJECTS_HOME_TAB_ID),
  }));
  if (activeTabId() === OBJECTS_HOME_TAB_ID) {
    const remaining = collectPanelIds(dockLayout().center).filter(
      (id) => id !== OBJECTS_HOME_TAB_ID && !isDockUtilityPanel(id),
    );
    activeTabId.set(remaining[remaining.length - 1] ?? null);
  }
  scheduleWorkspacePersist();
}

/** Focuses the pinned Navicat-style Objects home tab and optionally switches its category. */
export function focusObjectsTab(category?: ObjectCategoryKind): void {
  if (category) activeObjectCategory.set(category);
  dockLayout.update((layout) => {
    const withObjects = ensureObjectsTabInCenter(layout.center);
    const focused = focusExistingPanel(withObjects, OBJECTS_HOME_TAB_ID);
    return { ...layout, center: focused.node };
  });
  activeTabId.set(OBJECTS_HOME_TAB_ID);
  scheduleWorkspacePersist();
}

/** Promotes an unpinned preview tab to a fixed tab. */
export function pinWorkspaceTab(tabId: string): void {
  const existing = tabsById()[tabId];
  if (!existing || !existing.preview) return;
  updateWorkspaceTab(tabId, { preview: false });
}

function findCleanPreviewPanelId(
  center: DockNode,
  tabs: Record<string, WorkspaceTab>,
  excludeId?: string,
): string | null {
  for (const id of collectPanelIds(center)) {
    if (
      id === excludeId ||
      id === OBJECTS_HOME_TAB_ID ||
      isDockUtilityPanel(id) ||
      isTabDetached(id)
    ) {
      continue;
    }
    const existing = tabs[id];
    if (existing?.preview && !existing.dirty) return id;
  }
  return null;
}

/** Opens a workspace tab (focuses its dock tab or detached window if it already exists). */
export function openWorkspaceTab(tab: WorkspaceTab): void {
  const existing = tabsById()[tab.id];
  const nextTab: WorkspaceTab = existing
    ? { ...existing, ...tab, preview: existing.preview ? Boolean(tab.preview) : false }
    : { ...tab, preview: Boolean(tab.preview) };

  const detached = detachedWindows().find((w) => w.tabId === tab.id);
  if (detached) {
    tabsById.update((map) => ({ ...map, [tab.id]: { ...nextTab, preview: false } }));
    activeTabId.set(tab.id);
    raiseOpenWindow(detached.windowId);
    scheduleWorkspacePersist();
    return;
  }

  const previewToReplace =
    !existing && nextTab.preview
      ? findCleanPreviewPanelId(dockLayout().center, tabsById(), tab.id)
      : null;

  if (previewToReplace) {
    withForcedTabClose(previewToReplace, () => {
      tabsById.update((map) => {
        const next = { ...map, [tab.id]: nextTab };
        delete next[previewToReplace];
        return next;
      });
      dockLayout.update((layout) => {
        const replaced = replacePanelInNode(layout.center, previewToReplace, tab.id, true);
        if (replaced.replaced) return { ...layout, center: replaced.node };
        return { ...layout, center: insertPanelIntoNode(layout.center, tab.id, true).node };
      });
    });
    activeTabId.set(tab.id);
    scheduleWorkspacePersist();
    return;
  }

  tabsById.update((map) => ({ ...map, [tab.id]: nextTab }));
  dockLayout.update((layout) => {
    const focused = focusExistingPanel(layout.center, tab.id);
    if (focused.found) {
      return { ...layout, center: focused.node };
    }
    const inserted = insertPanelIntoNode(layout.center, tab.id, true);
    return { ...layout, center: inserted.node };
  });
  activeTabId.set(tab.id);
  scheduleWorkspacePersist();
}

let detachedWindowSeq = 0;

function makeDetachedWindowId(tabId: string): string {
  detachedWindowSeq += 1;
  const safe = tabId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 48);
  return `detached-tab-${safe}-${detachedWindowSeq}`;
}

/** Checks whether `tabId` can currently be detached into a new window. */
export function canDetachTab(tabId: string): { ok: boolean; reason?: "limit" | "dirty" } {
  if (tabId === OBJECTS_HOME_TAB_ID || isDockUtilityPanel(tabId)) {
    return { ok: false };
  }
  const tab = tabsById()[tabId];
  if (!tab) return { ok: false };
  if (detachedWindows().some((w) => w.tabId === tabId)) {
    return { ok: true };
  }
  // Query tabs flush their SQL draft into `tabsById`; table/designer edits live in component state.
  if (tab.dirty && tab.kind !== "query") {
    return { ok: false, reason: "dirty" };
  }
  if (detachedWindows().length >= MAX_DETACHED_TAB_WINDOWS) {
    return { ok: false, reason: "limit" };
  }
  return { ok: true };
}

/** Moves a document tab out of the main DockArea into its own native desktop window. */
export function detachWorkspaceTab(tabId: string, screenPoint?: Point | null): boolean {
  const check = canDetachTab(tabId);
  if (!check.ok) {
    if (check.reason === "limit") {
      statusInfo.update((s) => ({
        ...s,
        message: t("shell.detached_window_limit", { max: MAX_DETACHED_TAB_WINDOWS }),
      }));
    } else if (check.reason === "dirty") {
      statusInfo.update((s) => ({
        ...s,
        message: t("shell.detach_dirty_blocked"),
      }));
    }
    return false;
  }

  const existing = detachedWindows().find((w) => w.tabId === tabId);
  if (existing) {
    activeTabId.set(tabId);
    raiseOpenWindow(existing.windowId);
    return true;
  }

  flushQueryDraftForTab(tabId);
  pinWorkspaceTab(tabId);

  const windowId = makeDetachedWindowId(tabId);
  // Register as detached BEFORE updating dockLayout so any synchronous onPanelRemove ignores it.
  detachedWindows.update((list) => [
    ...list,
    { windowId, tabId, position: screenPoint ?? null },
  ]);
  markWindowFocused(windowId);

  withForcedTabClose(tabId, () => {
    dockLayout.update((layout) => ({
      ...layout,
      center: removePanelFromNode(layout.center, tabId),
      left: layout.left ? { ...layout.left, layout: removePanelFromNode(layout.left.layout, tabId) } : null,
      right: layout.right ? { ...layout.right, layout: removePanelFromNode(layout.right.layout, tabId) } : null,
      bottom: layout.bottom ? { ...layout.bottom, layout: removePanelFromNode(layout.bottom.layout, tabId) } : null,
    }));
  });

  activeTabId.set(tabId);
  scheduleWorkspacePersist();
  return true;
}

/** Moves a detached tab back into the main window's center DockArea. */
export function reattachWorkspaceTab(tabId: string): boolean {
  const existing = detachedWindows().find((w) => w.tabId === tabId);
  if (!existing) return false;
  if (!tabsById()[tabId]) {
    detachedWindows.update((list) => list.filter((w) => w.tabId !== tabId));
    return false;
  }

  flushQueryDraftForTab(tabId);
  detachedWindows.update((list) => list.filter((w) => w.tabId !== tabId));
  if (lastFocusedWindowId() === existing.windowId) {
    markWindowFocused("main");
  }

  dockLayout.update((layout) => {
    const focused = focusExistingPanel(layout.center, tabId);
    if (focused.found) {
      return { ...layout, center: focused.node };
    }
    const inserted = insertPanelIntoNode(layout.center, tabId, true);
    return { ...layout, center: inserted.node };
  });
  activeTabId.set(tabId);
  raiseMainWindow();
  scheduleWorkspacePersist();
  return true;
}

/** Updates fields of an existing workspace tab across main or extra workspace sessions (no-op guarded). */
export function updateWorkspaceTab(tabId: string, patch: Partial<WorkspaceTab>): void {
  let foundInMain = false;
  let changed = false;
  tabsById.update((map) => {
    const existing = map[tabId];
    if (!existing) return map;
    foundInMain = true;
    const effectivePatch = patch.dirty && existing.preview ? { ...patch, preview: false } : patch;
    for (const key of Object.keys(effectivePatch) as Array<keyof WorkspaceTab>) {
      if (existing[key] !== effectivePatch[key]) {
        changed = true;
        break;
      }
    }
    if (!changed) return map;
    return { ...map, [tabId]: { ...existing, ...effectivePatch } };
  });
  if (foundInMain) {
    if (changed) scheduleWorkspacePersist();
    return;
  }
  extraSessionBridge?.updateTab(tabId, patch);
}

function isTabCloseForced(tabId: string): boolean {
  return forcedTabCloses?.has(tabId) ?? false;
}

function withForcedTabClose(tabId: string, run: () => void): void {
  const root = forcedTabCloses === null;
  const closing = forcedTabCloses ?? new Set<string>();
  if (root) forcedTabCloses = closing;
  closing.add(tabId);
  try {
    run();
  } finally {
    if (root) forcedTabCloses = null;
  }
}

function layoutPanelIds(layout: DockAreaLayout): Set<string> {
  const ids = new Set(collectPanelIds(layout.center));
  if (layout.left) for (const id of collectPanelIds(layout.left.layout)) ids.add(id);
  if (layout.right) for (const id of collectPanelIds(layout.right.layout)) ids.add(id);
  if (layout.bottom) for (const id of collectPanelIds(layout.bottom.layout)) ids.add(id);
  return ids;
}

function dirtyPanelsDropped(previous: DockAreaLayout, next: DockAreaLayout): string[] {
  const nextIds = layoutPanelIds(next);
  const tabs = tabsById();
  const dropped: string[] = [];
  for (const id of layoutPanelIds(previous)) {
    if (!nextIds.has(id) && !isTabDetached(id) && tabs[id]?.dirty) dropped.push(id);
  }
  return dropped;
}

function sameIdSet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((id) => set.has(id));
}

function queueDirtyTabClose(
  ids: string[],
  focusId: string | undefined,
  mode: "replace" | "merge",
): void {
  const current = pendingTabClose();
  const base = mode === "merge" && current ? current.ids : [];
  const tabs = tabsById();
  const merged = [...new Set([...base, ...ids])].filter((id) => tabs[id]?.dirty);
  const nextFocus = focusId ?? (mode === "merge" ? current?.focusId : undefined);
  if (merged.length === 0) {
    if (mode === "replace" && current) pendingTabClose.set(null);
    return;
  }
  if (current && sameIdSet(current.ids, merged) && current.focusId === nextFocus) return;
  if (merged.some((id) => isTabDetached(id))) {
    raiseMainWindow();
  }
  pendingTabClose.set({ ids: merged, focusId: nextFocus });
}

function focusWorkspacePanel(focusId: string): void {
  const focused = focusExistingPanel(dockLayout().center, focusId);
  if (!focused.found) return;
  dockLayout.update((layout) => ({
    ...layout,
    center: focusExistingPanel(layout.center, focusId).node,
  }));
  activeTabId.set(focusId);
  scheduleWorkspacePersist();
}

function documentTabIds(): string[] {
  return collectPanelIds(dockLayout().center).filter(
    (id) => id !== OBJECTS_HOME_TAB_ID && !isDockUtilityPanel(id),
  );
}

/** Closes clean tabs now. Dirty ones stay open until `confirmPendingTabClose`. */
function promptOrClose(ids: string[], focusId?: string): void {
  const tabs = tabsById();
  const requested = ids.filter((id, index) => ids.indexOf(id) === index);
  const dirty = requested.filter((id) => tabs[id]?.dirty);
  for (const id of requested) {
    if (!tabs[id]?.dirty) closeWorkspaceTab(id);
  }
  if (dirty.length === 0) {
    if (focusId) focusWorkspacePanel(focusId);
    return;
  }
  if (focusId) focusWorkspacePanel(focusId);
  queueDirtyTabClose(dirty, focusId, "replace");
}

/** User close. A dirty tab stays open until the discard prompt is confirmed. */
export function requestCloseWorkspaceTab(tabId: string): void {
  if (tabId === OBJECTS_HOME_TAB_ID || isDockUtilityPanel(tabId)) return;
  if (!tabsById()[tabId]) {
    closeWorkspaceTab(tabId);
    return;
  }
  promptOrClose([tabId]);
}

/**
 * Runs `onProceed` immediately when `dirtyTabs` is empty; otherwise opens the
 * shared unsaved-changes confirmation dialog and runs `onProceed` only if confirmed.
 */
export function requestGuardedDirtyAction(
  dirtyTabs: WorkspaceTab[],
  onProceed: () => void,
): void {
  if (dirtyTabs.length === 0) {
    onProceed();
    return;
  }
  const ids: string[] = [];
  const titles: Record<string, string> = {};
  for (const tab of dirtyTabs) {
    if (!ids.includes(tab.id)) {
      ids.push(tab.id);
      titles[tab.id] = tab.title;
    }
  }
  openMainWindow();
  pendingTabClose.set({ ids, titles, onConfirm: onProceed });
}

export function confirmPendingTabClose(): void {
  const pending = pendingTabClose();
  if (!pending) return;
  pendingTabClose.set(null);
  if (pending.onConfirm) {
    pending.onConfirm();
    return;
  }
  for (const id of pending.ids) closeWorkspaceTab(id);
  if (pending.focusId) focusWorkspacePanel(pending.focusId);
}

export function cancelPendingTabClose(): void {
  pendingTabClose.set(null);
}

/** Dock removed a panel. A dirty tab the user did not confirm is kept and prompted. */
export function handleWorkspacePanelRemoved(panelId: string): void {
  if (panelId === OBJECTS_HOME_TAB_ID || isDockUtilityPanel(panelId)) return;
  if (isTabDetached(panelId)) return;
  const tab = tabsById()[panelId];
  if (tab?.dirty && !isTabCloseForced(panelId)) {
    queueDirtyTabClose([panelId], undefined, "merge");
    return;
  }
  closeWorkspaceTab(panelId);
}

export function closeWorkspaceTab(tabId: string): void {
  if (tabId === OBJECTS_HOME_TAB_ID || isDockUtilityPanel(tabId)) return;
  flushQueryDraftForTab(tabId);
  const closingTab = tabsById()[tabId];
  if (
    closingTab &&
    closingTab.kind === "query" &&
    !closingTab.savedQueryName &&
    !closingTab.isDefaultQuery &&
    (closingTab.initialSql ?? "").trim().length > 0
  ) {
    pushClosedQueryTab({
      connectionId: closingTab.connectionId,
      database: closingTab.database,
      schema: closingTab.schema,
      sql: closingTab.initialSql ?? "",
    });
  }
  withForcedTabClose(tabId, () => {
    const closingWindow = detachedWindows().find((w) => w.tabId === tabId);
    detachedWindows.update((list) =>
      list.some((w) => w.tabId === tabId) ? list.filter((w) => w.tabId !== tabId) : list,
    );
    if (closingWindow && lastFocusedWindowId() === closingWindow.windowId) {
      markWindowFocused("main");
    }
    dockLayout.update((layout) => ({
      ...layout,
      center: removePanelFromNode(layout.center, tabId),
      left: layout.left ? { ...layout.left, layout: removePanelFromNode(layout.left.layout, tabId) } : null,
      right: layout.right ? { ...layout.right, layout: removePanelFromNode(layout.right.layout, tabId) } : null,
      bottom: layout.bottom ? { ...layout.bottom, layout: removePanelFromNode(layout.bottom.layout, tabId) } : null,
    }));
    tabsById.update((map) => {
      if (!(tabId in map)) return map;
      const next = { ...map };
      delete next[tabId];
      return next;
    });
    const remaining = collectPanelIds(dockLayout().center).filter((id) => !isDockUtilityPanel(id));
    if (activeTabId() === tabId) {
      activeTabId.set(remaining.length > 0 ? remaining[remaining.length - 1] : null);
    }
    scheduleWorkspacePersist();
  });
}

export function closeOtherWorkspaceTabs(keepId: string): void {
  promptOrClose(
    documentTabIds().filter((id) => id !== keepId),
    keepId,
  );
}

export function closeAllWorkspaceTabs(): void {
  promptOrClose(documentTabIds(), undefined);
}

export function duplicateWorkspaceTab(tabId: string): void {
  const src = tabsById()[tabId];
  if (!src) return;
  flushQueryDraftForTab(tabId);
  const latest = tabsById()[tabId] ?? src;
  openWorkspaceTab({
    ...latest,
    id: `${latest.kind}:${Date.now()}`,
    preview: false,
    isDefaultQuery: false,
    // Table and designer dirtiness lives in the view, which the copy does not share.
    dirty: latest.kind === "query" && Boolean(latest.savedQueryName) ? latest.dirty : false,
  });
}

export function cycleWorkspaceTab(delta: 1 | -1): void {
  const ids = collectPanelIds(dockLayout().center).filter((id) => !isDockUtilityPanel(id));
  if (ids.length <= 1) return;
  const current = activeTabId();
  const idx = current ? ids.indexOf(current) : -1;
  const baseIdx = idx >= 0 ? idx : 0;
  const nextIdx = (baseIdx + delta + ids.length) % ids.length;
  const nextId = ids[nextIdx];
  dockLayout.update((layout) => ({
    ...layout,
    center: focusExistingPanel(layout.center, nextId).node,
  }));
  activeTabId.set(nextId);
  if (lastFocusedWindowId() !== "main") {
    raiseMainWindow();
  }
  scheduleWorkspacePersist();
}

function findRegionOfPanel(layout: DockAreaLayout, panelId: string): "left" | "right" | "bottom" | "center" | null {
  if (layout.left && findTabsNodeContaining(layout.left.layout, panelId)) return "left";
  if (layout.right && findTabsNodeContaining(layout.right.layout, panelId)) return "right";
  if (layout.bottom && findTabsNodeContaining(layout.bottom.layout, panelId)) return "bottom";
  if (findTabsNodeContaining(layout.center, panelId)) return "center";
  return null;
}

function focusUtilityPanel(panelId: string): void {
  animatePanelLayout();
  dockLayout.update((layout) => {
    const loc = findRegionOfPanel(layout, panelId);
    if (loc === "left" && layout.left) {
      return {
        ...layout,
        left: { ...layout.left, open: true, layout: focusExistingPanel(layout.left.layout, panelId).node },
      };
    }
    if (loc === "right" && layout.right) {
      return {
        ...layout,
        right: { ...layout.right, open: true, layout: focusExistingPanel(layout.right.layout, panelId).node },
      };
    }
    if (loc === "bottom" && layout.bottom) {
      return {
        ...layout,
        bottom: { ...layout.bottom, open: true, layout: focusExistingPanel(layout.bottom.layout, panelId).node },
      };
    }
    if (loc === "center") {
      return { ...layout, center: focusExistingPanel(layout.center, panelId).node };
    }
    const defaultSize = panelId === NAVIGATOR_PANEL_ID ? 244 : 320;
    const key = panelId === NAVIGATOR_PANEL_ID ? "left" : "right";
    const region = ensureDockRegionHasPanel(layout[key], panelId, defaultSize, key === "left" ? 10 : 20);
    return {
      ...layout,
      [key]: { ...region, open: true, layout: focusExistingPanel(region.layout, panelId).node },
    };
  });
  scheduleWorkspacePersist();
}

/** Returns true when the left dock has panels and is currently open. */
export function isSidebarOpen(): boolean {
  const left = dockLayout().left;
  return Boolean(left && left.open !== false && collectPanelIds(left.layout).length > 0);
}

/** Returns true when the right dock has panels and is currently open. */
export function isInspectorOpen(): boolean {
  const right = dockLayout().right;
  return Boolean(right && right.open !== false && collectPanelIds(right.layout).length > 0);
}

/** Returns true when the AI Assistant panel is currently active and visible in its dock or center group. */
export function isAiPanelVisible(): boolean {
  const layout = dockLayout();
  const loc = findRegionOfPanel(layout, AI_PANEL_ID);
  if (loc === "left") return Boolean(layout.left && layout.left.open !== false && isPanelActiveInNode(layout.left.layout, AI_PANEL_ID));
  if (loc === "right") return Boolean(layout.right && layout.right.open !== false && isPanelActiveInNode(layout.right.layout, AI_PANEL_ID));
  if (loc === "bottom") return Boolean(layout.bottom && layout.bottom.open !== false && isPanelActiveInNode(layout.bottom.layout, AI_PANEL_ID));
  if (loc === "center") return isPanelActiveInNode(layout.center, AI_PANEL_ID);
  return false;
}

export function toggleSidebar(): void {
  animatePanelLayout();
  dockLayout.update((layout) => {
    if (!layout.left || collectPanelIds(layout.left.layout).length === 0) return layout;
    return { ...layout, left: { ...layout.left, open: layout.left.open === false } };
  });
  scheduleWorkspacePersist();
}

/** Toggles the right dock open/closed cleanly without fighting tab selection. */
export function toggleInspector(): void {
  const layout = dockLayout();
  if (!layout.right || collectPanelIds(layout.right.layout).length === 0) {
    focusUtilityPanel(INSPECTOR_PANEL_ID);
    return;
  }
  animatePanelLayout();
  dockLayout.update((cur) => {
    if (!cur.right) return cur;
    return { ...cur, right: { ...cur.right, open: cur.right.open === false } };
  });
  scheduleWorkspacePersist();
}

export function openInspector(): void {
  focusUtilityPanel(INSPECTOR_PANEL_ID);
}

export function openAiPanel(): void {
  focusUtilityPanel(AI_PANEL_ID);
}

/**
 * Toggles the AI panel predictably:
 * - If AI is already visible & active in a side dock, closes that dock (or switches back if user wants it hidden).
 * - Otherwise opens the dock containing AI and selects the AI tab.
 */
export function toggleAiPanel(): void {
  if (isAiPanelVisible()) {
    const layout = dockLayout();
    const loc = findRegionOfPanel(layout, AI_PANEL_ID);
    if (loc === "left" || loc === "right" || loc === "bottom") {
      animatePanelLayout();
      dockLayout.update((cur) => {
        const region = cur[loc];
        if (!region) return cur;
        return { ...cur, [loc]: { ...region, open: false } };
      });
      scheduleWorkspacePersist();
      return;
    }
  }
  focusUtilityPanel(AI_PANEL_ID);
}

export function openSettings(tab: SettingsTabId = "general"): void {
  settingsInitialTab.set(tab);
  settingsRequestNonce.update((n) => n + 1);
  settingsOpen.set(true);
  raiseOpenWindow("settings");
}

/**
 * Restores left (Connections) and right (Inspector + AI) docks to their default positions
 * while preserving all open center document tabs and the active tab selection.
 */
export function resetDockLayout(): void {
  animatePanelLayout();
  const detachedIds = new Set(detachedWindows().map((w) => w.tabId));
  const openTabIds = Object.keys(tabsById()).filter((id) => !detachedIds.has(id));
  const isNavicat = settings().uiStyle === "navicat";
  const centerPanels = isNavicat ? [OBJECTS_HOME_TAB_ID, ...openTabIds] : [...openTabIds];
  const curActive = activeTabId();
  const activeIdx = curActive ? Math.max(0, centerPanels.indexOf(curActive)) : 0;

  dockLayout.set({
    left: {
      layout: { type: "tabs", id: 10, panels: [NAVIGATOR_PANEL_ID], activeIndex: 0 },
      size: isNavicat ? 244 : 324,
      open: true,
      collapsible: true,
    },
    center: {
      type: "split",
      id: 1,
      axis: "horizontal",
      children: [{ type: "tabs", id: 2, panels: centerPanels, activeIndex: activeIdx }],
    },
    right: {
      layout: {
        type: "tabs",
        id: 20,
        panels: [INSPECTOR_PANEL_ID, AI_PANEL_ID],
        activeIndex: 0,
      },
      size: 320,
      open: true,
      collapsible: true,
    },
    bottom: null,
  });
  scheduleWorkspacePersist();
}

/** Non-reactive bridge registry for active QueryWorkbench tabs (avoids reactive effect cycles). */
export interface ActiveQueryBridge {
  tabId: string;
  getSql: () => string;
  getSelectedSql: () => string;
  getLastError: () => string | null;
  getConnectionScope: () => { connectionId: string; database?: string; schema?: string };
  applySql: (sql: string) => void;
  flushDraft?: () => void;
}

const queryBridges = new Map<string, ActiveQueryBridge>();

export function registerQueryBridge(bridge: ActiveQueryBridge): void {
  queryBridges.set(bridge.tabId, bridge);
}

export function unregisterQueryBridge(tabId: string): void {
  queryBridges.delete(tabId);
}

export function flushQueryDraftForTab(tabId: string): void {
  queryBridges.get(tabId)?.flushDraft?.();
}

export function flushAllQueryDrafts(): void {
  for (const bridge of queryBridges.values()) {
    bridge.flushDraft?.();
  }
}

export function getQueryBridge(tabId: string): ActiveQueryBridge | null {
  return queryBridges.get(tabId) ?? null;
}

export function getActiveQueryBridge(): ActiveQueryBridge | null {
  const curId = extraSessionBridge?.getFocusedActiveTabId() ?? activeTabId();
  if (curId && queryBridges.has(curId)) {
    return queryBridges.get(curId)!;
  }
  return null;
}

export function openNewConnectionDialog(targetSessionId?: string | null): void {
  connectionDialogState.set({
    open: true,
    editId: null,
    targetSessionId: targetSessionId ?? null,
  });
  raiseOpenWindow("connection-editor");
}

export function openEditConnectionDialog(id: string): void {
  connectionDialogState.set({ open: true, editId: id, targetSessionId: null });
  raiseOpenWindow("connection-editor");
}

export function closeConnectionDialog(): void {
  connectionDialogState.set({ open: false, editId: null, targetSessionId: null });
}
