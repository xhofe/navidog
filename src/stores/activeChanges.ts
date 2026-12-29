import { signal } from "nsh";

/**
 * Registration for the currently active tab's staged changes (Data edits or Structure/Index DDL),
 * powering the TablePlus-style TitleBar `[Discard | Preview SQL | Commit]` cluster.
 */
export interface ActiveStagedChanges {
  tabId: string;
  connectionId: string;
  database?: string | null;
  count: number;
  applying?: boolean;
  getPreviewSql: () => string[];
  discard: () => void;
  undo?: () => void;
  commit: () => Promise<void> | void;
}

const registry = signal<Record<string, ActiveStagedChanges>>({});
/** Optional staged changes owned by each workspace window's right-hand Object Details panel. */
const objectDetailsStagedByWindow = signal<Record<string, ActiveStagedChanges>>({});

/** Registers or updates a tab's staged changes controller. */
export function setTabStagedChanges(entry: ActiveStagedChanges): void {
  registry.update((prev) => ({ ...prev, [entry.tabId]: entry }));
}

/** Removes a tab's staged changes controller on unmount or close. */
export function clearTabStagedChanges(tabId: string): void {
  registry.update((prev) => {
    if (!(tabId in prev)) return prev;
    const next = { ...prev };
    delete next[tabId];
    return next;
  });
}

/** Registers or clears staged changes for a workspace window's Object Details panel. */
export function setObjectDetailsStagedChanges(
  entry: ActiveStagedChanges | null,
  windowId = "main",
): void {
  objectDetailsStagedByWindow.update((prev) => {
    if (!entry) {
      if (!(windowId in prev)) return prev;
      const next = { ...prev };
      delete next[windowId];
      return next;
    }
    return { ...prev, [windowId]: entry };
  });
}

export function getObjectDetailsStagedChanges(windowId = "main"): ActiveStagedChanges | null {
  return objectDetailsStagedByWindow()[windowId] ?? null;
}

/** Reads the staged changes controller for a given active tab ID within its workspace window. */
export function getTabStagedChanges(
  tabId: string | null | undefined,
  windowId = "main",
): ActiveStagedChanges | null {
  const objStaged = objectDetailsStagedByWindow()[windowId];
  if (objStaged && objStaged.count > 0) {
    return objStaged;
  }
  if (!tabId) return null;
  return registry()[tabId] ?? null;
}
