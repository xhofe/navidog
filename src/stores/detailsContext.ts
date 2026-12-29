import { signal } from "nsh";
import type { DatasetMutationSummary } from "../components";
import type { ColumnDraft, Dialect, IndexInfo, ResultColumn } from "../lib/native";

export interface DataRowDetailsContext {
  kind: "data-row";
  tabId: string;
  connectionId: string;
  database?: string | null;
  schema?: string | null;
  tableName: string;
  datasetId: number;
  rowIndex: number;
  rev: number;
  editable: boolean;
  columns: ResultColumn[];
  onMutated: (stats: DatasetMutationSummary) => void;
}

export interface StructureColumnDetailsContext {
  kind: "structure-column";
  tabId: string;
  tableName: string;
  dialect: Dialect;
  columnIndex: number;
  column: ColumnDraft;
  originalColumn?: ColumnDraft | null;
  isUnique: boolean;
  originalIsUnique?: boolean;
  fkLabel?: string;
  originalFkLabel?: string;
  checkLabel?: string;
  originalCheckLabel?: string;
  readOnly: boolean;
  onPatch: (patch: Partial<ColumnDraft>) => void;
  onSetUnique: (unique: boolean) => void;
}

export interface IndexItemDetailsContext {
  kind: "index-item";
  tabId: string;
  tableName: string;
  dialect: Dialect;
  indexPos: number;
  index: IndexInfo;
  originalIndex?: IndexInfo | null;
  columnNames: string[];
  readOnly: boolean;
  onPatch: (patch: Partial<IndexInfo>) => void;
}

export type DetailsContext =
  | DataRowDetailsContext
  | StructureColumnDetailsContext
  | IndexItemDetailsContext;

/**
 * Per-workspace active context driving each window's right-hand TablePlus-style Details panel.
 * When `null`/`undefined` for a window, its Details panel displays `inspectorTarget`.
 */
const detailsContextByWindow = signal<Record<string, DetailsContext>>({});

export function getDetailsContext(windowId = "main"): DetailsContext | null {
  return detailsContextByWindow()[windowId] ?? null;
}

/** Backward-compatible accessor returning the main workspace window's Details context. */
export function detailsContext(): DetailsContext | null {
  return getDetailsContext("main");
}

export function setDetailsContext(next: DetailsContext | null, windowId = "main"): void {
  detailsContextByWindow.update((prev) => {
    if (!next) {
      if (!(windowId in prev)) return prev;
      const copy = { ...prev };
      delete copy[windowId];
      return copy;
    }
    return { ...prev, [windowId]: next };
  });
}

export function clearDetailsContextForTab(tabId: string, windowId?: string): void {
  detailsContextByWindow.update((prev) => {
    if (windowId !== undefined) {
      const cur = prev[windowId];
      if (!cur || cur.tabId !== tabId) return prev;
      const copy = { ...prev };
      delete copy[windowId];
      return copy;
    }
    let changed = false;
    const copy: Record<string, DetailsContext> = {};
    for (const [winId, ctx] of Object.entries(prev)) {
      if (ctx.tabId === tabId) {
        changed = true;
      } else {
        copy[winId] = ctx;
      }
    }
    return changed ? copy : prev;
  });
}
