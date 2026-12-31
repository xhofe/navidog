import { writeFile } from "fs/promises";
import { cleanup, Clipboard, computed, effect, keymap, signal } from "nsh";
import { FileDialog, isAvailable as desktopAvailable } from "nsh/desktop";
import { t } from "nsh/i18n";
import type { CopyFormat, DatasetMutationSummary } from "../../../components";
import {
  nativeApi,
  type FilterCondition,
  type PageResult,
  type SortSpec,
} from "../../../lib/native";
import { registerTabActionHandlers } from "../../../lib/shortcuts";
import {
  activeConnectionId,
  beginConnectionActivity,
  connectedStatus,
  connections,
} from "../../../stores/connections";
import { clearDetailsContextForTab } from "../../../stores/detailsContext";
import { guardWriteAction, isConnectionReadOnly } from "../../../stores/safeMode";
import { settings } from "../../../stores/settings";
import {
  activeTabId,
  isWorkspaceTabVisible,
  openWorkspaceTab,
  statusInfo,
  updateWorkspaceTab,
  type WorkspaceTab,
} from "../../../stores/workspace";
import { getFocusedWorkspaceSession } from "../../../stores/workspaceSessions";
import {
  buildDrawerHexDump,
  tryPrettyJson,
  type CellDrawerFormat,
} from "./cellDrawerFormat";
import {
  createFilterRow,
  insertRowAfter,
  isRawSqlRow,
  removeRowById,
  rowsToNativeConditions,
  rowToNativeCondition,
  stepActiveRowId,
  validateFilterRow,
  validateFilterRows,
  type FilterRowDraft,
} from "./filterModel";
import {
  buildTableFilterKey,
  deserializeFilterRows,
  flushTableFiltersPersist,
  getSavedTableFilter,
  hydrateTableFilters,
  isTableFiltersHydrated,
  saveTableFilter,
  serializeFilterRows,
} from "./filterStore";
import type { ActiveFilterPopup, FocusHandle } from "./TableFilterBar";

/** In-memory hidden-columns preferences keyed by table filter key so reopening keeps column state. */
const hiddenColumnsCache = new Map<string, Set<string>>();

/**
 * Bounded LRU registry of mounted TableViewer native datasets.
 * Hidden background tabs with no pending edits are evicted once the cache exceeds
 * `MAX_LIVE_TABLE_DATASETS`, and reload transparently the next time they become visible.
 */
const MAX_LIVE_TABLE_DATASETS = 6;
interface LiveTableDatasetEntry {
  tabId: string;
  canEvict: () => boolean;
  evict: () => void;
}
const liveTableDatasets = new Map<string, LiveTableDatasetEntry>();

function touchLiveTableDataset(entry: LiveTableDatasetEntry): void {
  liveTableDatasets.delete(entry.tabId);
  liveTableDatasets.set(entry.tabId, entry);
  if (liveTableDatasets.size <= MAX_LIVE_TABLE_DATASETS) return;
  for (const [key, candidate] of liveTableDatasets) {
    if (liveTableDatasets.size <= MAX_LIVE_TABLE_DATASETS) break;
    if (key === entry.tabId) continue;
    if (!candidate.canEvict()) continue;
    liveTableDatasets.delete(key);
    candidate.evict();
  }
}

function unregisterLiveTableDataset(tabId: string): void {
  liveTableDatasets.delete(tabId);
}

export interface TableViewerControllerOptions {
  tab: WorkspaceTab;
  /** Persist hidden column selections in memory across tab reopens. */
  persistHiddenColumns?: boolean;
  /** Optional extra dirty predicate (e.g. embedded Structure/Index designer edits). */
  extraDirty?: () => boolean;
  /** Optional interceptor for Cmd+S before data apply; return true when handled. */
  onBeforeSaveOrApply?: () => boolean;
  /** Optional interceptor for Cmd+Z before data undo; return true when handled. */
  onBeforeUndo?: () => boolean;
  /** Optional extra cleanup invoked when the viewer unmounts. */
  onCleanup?: () => void;
  /** Optional title factory for "Open SQL in Query Tab". */
  openSqlQueryTitle?: () => string;
  /** Optional extra flags passed to openWorkspaceTab when opening SQL in a Query tab. */
  openSqlQueryExtra?: { isDefaultQuery?: boolean; dirty?: boolean };
}

/**
 * Shared stateful controller for both Navicat and TablePlus table viewers.
 * Owns pagination, sorting, hybrid visual/raw-SQL filtering, bounded native dataset
 * lifecycle, staged transactional editing, export, and the on-demand value drawer.
 */
export function useTableViewerController(options: TableViewerControllerOptions) {
  const { tab } = options;
  const conn = () => connections().find((c) => c.id === tab.connectionId);
  const tableName = () => tab.objectName ?? tab.title;

  const tableFilterKey = () =>
    buildTableFilterKey({
      connectionId: tab.connectionId,
      database: tab.database ?? conn()?.database ?? null,
      schema: tab.schema ?? null,
      table: tableName(),
    });
  const initialFilterKey = tableFilterKey();
  const savedFilter = getSavedTableFilter(initialFilterKey);
  const initialFilterRows = savedFilter
    ? deserializeFilterRows(savedFilter.rows)
    : [createFilterRow({ mode: "rawSql" })];

  const page = signal(1);
  const pageSize = signal(settings().pageSize || 1000);
  const sorts = signal<SortSpec[]>([]);
  const filterOpen = signal(savedFilter?.open ?? true);
  const filterRows = signal<FilterRowDraft[]>(initialFilterRows);
  const activeFilterRowId = signal<string | null>(initialFilterRows[0]?.id ?? null);
  const openFilterPopup = signal<ActiveFilterPopup | null>(null);
  const filterCombinator = signal<"and" | "or">(savedFilter?.combinator ?? "and");
  const appliedCombinator = signal<"and" | "or">(
    savedFilter?.appliedCombinator ?? savedFilter?.combinator ?? "and",
  );
  const appliedFilters = signal<FilterCondition[]>(savedFilter?.appliedConditions ?? []);
  const filterApplyNonce = signal(0);
  const filterInputRefs = new Map<string, FocusHandle>();
  let userTouchedFilter = false;
  let filterPersistInitialized = false;
  let lastFilterKey = initialFilterKey;

  const pageData = signal<PageResult | null>(null);
  const datasetRev = signal(0);
  const currentRowCount = signal(0);
  const pendingChangeCount = signal(0);
  const loading = signal(false);
  const errorMsg = signal<string | null>(null);

  // Track latest dataset ID and closure state in plain variables so reload/unmount
  // always disposes prior or late-arriving native memory.
  let activeDatasetId: number | null = null;
  let loadedDatabase: string | null = null;
  let lastPageMeta: PageResult | null = null;
  let loadSeq = 0;
  let closed = false;
  let needsLoad = true;
  let lastQuerySig = "";

  const updateActiveStatus = (rowCount: number, elapsedMs: number, pending: number) => {
    if (activeTabId() !== tab.id) return;
    if (activeConnectionId() !== tab.connectionId) return;
    statusInfo.update((prev) =>
      prev.rowCount === rowCount &&
      prev.elapsedMs === elapsedMs &&
      prev.pendingChanges === pending
        ? prev
        : { ...prev, rowCount, elapsedMs, pendingChanges: pending },
    );
  };

  const disposeActiveDataset = () => {
    unregisterLiveTableDataset(tab.id);
    if (activeDatasetId !== null) {
      nativeApi.disposeDataset(activeDatasetId);
      activeDatasetId = null;
      loadedDatabase = null;
    }
  };

  const evictBackgroundDataset = () => {
    if (closed || activeDatasetId === null) return;
    loadSeq++;
    const prevId = activeDatasetId;
    activeDatasetId = null;
    loadedDatabase = null;
    lastPageMeta = null;
    needsLoad = true;
    pageData.set(null);
    currentRowCount.set(0);
    datasetRev.update((v) => v + 1);
    nativeApi.disposeDataset(prevId);
  };

  cleanup(() => {
    closed = true;
    loadSeq++;
    flushTableFiltersPersist();
    options.onCleanup?.();
    clearDetailsContextForTab(tab.id);
    filterInputRefs.clear();
    disposeActiveDataset();
  });

  // Fallback hydration if this tab mounted before startup filter hydration settled.
  if (!isTableFiltersHydrated()) {
    void hydrateTableFilters().then(() => {
      if (closed || userTouchedFilter) return;
      const late = getSavedTableFilter(tableFilterKey());
      if (!late) return;
      const restored = deserializeFilterRows(late.rows);
      filterPersistInitialized = false;
      filterOpen.set(late.open);
      filterRows.set(restored);
      activeFilterRowId.set(restored[0]?.id ?? null);
      filterCombinator.set(late.combinator);
      appliedCombinator.set(late.appliedCombinator);
      appliedFilters.set(late.appliedConditions);
    });
  }

  // Persist per-table filter rows, visibility, combinator, and applied conditions across tab/app restarts.
  effect(() => {
    const key = tableFilterKey();
    if (key !== lastFilterKey) {
      lastFilterKey = key;
      if (!userTouchedFilter) {
        const restored = getSavedTableFilter(key);
        if (restored) {
          const rows = deserializeFilterRows(restored.rows);
          filterPersistInitialized = false;
          filterOpen.set(restored.open);
          filterRows.set(rows);
          activeFilterRowId.set(rows[0]?.id ?? null);
          filterCombinator.set(restored.combinator);
          appliedCombinator.set(restored.appliedCombinator);
          appliedFilters.set(restored.appliedConditions);
          return;
        }
      }
    }
    const snapshot = {
      open: filterOpen(),
      combinator: filterCombinator(),
      rows: serializeFilterRows(filterRows()),
      appliedConditions: appliedFilters(),
      appliedCombinator: appliedCombinator(),
    };
    if (!filterPersistInitialized) {
      filterPersistInitialized = true;
      return;
    }
    userTouchedFilter = true;
    saveTableFilter(key, snapshot, false);
  });

  // Selection, column visibility, and dialogs
  const selectedRows = signal<number[]>([]);
  const hiddenColumns = signal<Set<string>>(
    options.persistHiddenColumns
      ? new Set(hiddenColumnsCache.get(initialFilterKey) ?? [])
      : new Set(),
  );
  const previewOpen = signal(false);
  const previewSqlLines = signal<string[]>([]);
  const sqlPreviewOpen = signal(false);
  const applying = signal(false);

  // Side Value Drawer (reads 1 cell on demand from Rust)
  const drawerCell = signal<{ row: number; col: number } | null>(null);
  const drawerFormat = signal<CellDrawerFormat>("text");
  const drawerText = signal("");
  const drawerRawBytes = signal<Uint8Array | readonly number[] | null>(null);
  const drawerHexText = computed(() => buildDrawerHexDump(drawerText(), drawerRawBytes()));

  const hasPrimaryKey = () => pageData()?.columns.some((c) => c.primaryKey) ?? false;
  const isView = () => tab.objectKind === "view";
  const isReadOnlyConn = () => isConnectionReadOnly(conn());
  const canEdit = () =>
    !isView() &&
    !isReadOnlyConn() &&
    (hasPrimaryKey() || (pageData()?.columns.length ?? 0) > 0);

  const isConnected = () => {
    const c = conn();
    return Boolean(c && connectedStatus()[c.id]);
  };

  const applyMutationStats = (stats: DatasetMutationSummary) => {
    datasetRev.set(stats.rev);
    currentRowCount.set(stats.rowCount);
    pendingChangeCount.set(stats.pendingChanges);
  };

  const markNeedsLoad = () => {
    needsLoad = true;
  };

  const loadPage = async () => {
    const c = conn();
    if (closed || !c || !connectedStatus()[c.id]) return;
    const reqSeq = ++loadSeq;
    loading.set(true);
    errorMsg.set(null);
    const finishActivity = beginConnectionActivity(c.id);
    try {
      const targetDb = tab.database ?? c.database ?? null;
      const res = await nativeApi.readPage(c.id, {
        database: targetDb,
        schema: tab.schema ?? null,
        table: tableName(),
        page: Math.max(0, page() - 1),
        pageSize: pageSize(),
        rawWhere: null,
        filters: appliedFilters(),
        filterCombinator: appliedCombinator(),
        sorts: sorts(),
      });
      if (closed || reqSeq !== loadSeq) {
        nativeApi.disposeDataset(res.datasetId);
        return;
      }
      const prevId = activeDatasetId;
      activeDatasetId = res.datasetId;
      loadedDatabase = targetDb;
      lastPageMeta = res;
      needsLoad = false;
      pageData.set(res);
      datasetRev.set(1);
      currentRowCount.set(res.rowCount);
      pendingChangeCount.set(0);
      if (prevId !== null && prevId !== res.datasetId) {
        nativeApi.disposeDataset(prevId);
      }
      touchLiveTableDataset({
        tabId: tab.id,
        canEvict: () =>
          !isWorkspaceTabVisible(tab.id) &&
          pendingChangeCount() === 0 &&
          !loading(),
        evict: evictBackgroundDataset,
      });
      updateActiveStatus(res.totalRows ?? res.rowCount, res.elapsedMs, 0);
    } catch (err) {
      if (reqSeq === loadSeq) {
        errorMsg.set(err instanceof Error ? err.message : String(err));
      }
    } finally {
      finishActivity();
      if (reqSeq === loadSeq) loading.set(false);
    }
  };

  // Trigger initial load and reload only while this tab is visible; hidden background tabs
  // mark themselves stale on reconnect/param changes and load immediately upon becoming visible.
  effect(() => {
    const connected = isConnected();
    const visible = isWorkspaceTabVisible(tab.id);
    const resolvedDb = tab.database ?? conn()?.database ?? null;
    const p = page();
    const ps = pageSize();
    const s = sorts();
    const af = appliedFilters();
    const fc = appliedCombinator();
    const nonce = filterApplyNonce();
    if (!connected) {
      loadSeq++;
      loading.set(false);
      needsLoad = true;
      return;
    }
    const sig = `${resolvedDb ?? ""}:${p}:${ps}:${fc}:${nonce}:${JSON.stringify(s)}:${JSON.stringify(af)}`;
    const dbDivergedWithPending =
      activeDatasetId !== null && pendingChangeCount() > 0 && loadedDatabase !== resolvedDb;
    if (sig !== lastQuerySig) {
      lastQuerySig = sig;
      needsLoad = true;
      // Invalidate any in-flight request for the previous signature so a late response
      // cannot overwrite a hidden or pending-edit tab with stale rows or clear `needsLoad`.
      if (!visible || dbDivergedWithPending) {
        loadSeq++;
        loading.set(false);
      }
    }
    if (!visible) return;
    if (dbDivergedWithPending) return;
    if (needsLoad || activeDatasetId === null) {
      void loadPage();
    } else if (lastPageMeta) {
      // Tab switched back with a warm dataset: refresh LRU order and status bar.
      touchLiveTableDataset({
        tabId: tab.id,
        canEvict: () =>
          !isWorkspaceTabVisible(tab.id) &&
          pendingChangeCount() === 0 &&
          !loading(),
        evict: evictBackgroundDataset,
      });
      updateActiveStatus(
        lastPageMeta.totalRows ?? lastPageMeta.rowCount,
        lastPageMeta.elapsedMs,
        pendingChangeCount(),
      );
    }
  });

  // Republish a warm table's metrics when its connection is selected again.
  // Kept out of the load effect so that selection does not restart an in-flight read.
  effect(() => {
    if (activeConnectionId() !== tab.connectionId) return;
    if (!isWorkspaceTabVisible(tab.id)) return;
    const meta = lastPageMeta;
    if (!meta) return;
    updateActiveStatus(meta.totalRows ?? meta.rowCount, meta.elapsedMs, pendingChangeCount());
  });

  // Keep workspace tab dirty flag and status bar synchronized (no-op guarded)
  effect(() => {
    const count = pendingChangeCount();
    const extraDirty = options.extraDirty?.() ?? false;
    updateWorkspaceTab(tab.id, { dirty: count > 0 || extraDirty });
    if (activeTabId() === tab.id && activeConnectionId() === tab.connectionId) {
      statusInfo.update((prev) =>
        prev.pendingChanges === count ? prev : { ...prev, pendingChanges: count },
      );
    }
  });

  const addNewRow = () => {
    const dsId = pageData()?.datasetId;
    if (dsId == null) return;
    applyMutationStats(nativeApi.addDatasetRow(dsId));
  };

  const duplicateRowAt = (rowIdx: number) => {
    const dsId = pageData()?.datasetId;
    if (dsId == null) return;
    applyMutationStats(nativeApi.duplicateDatasetRow(dsId, rowIdx));
  };

  const deleteRowsByIndex = (indices: number[]) => {
    const dsId = pageData()?.datasetId;
    if (dsId == null || indices.length === 0) return;
    applyMutationStats(nativeApi.deleteDatasetRows(dsId, indices, false));
  };

  const deleteSelectedRows = () => {
    const dsId = pageData()?.datasetId;
    const rowsToDelete = selectedRows();
    if (dsId == null || rowsToDelete.length === 0) return;
    applyMutationStats(nativeApi.deleteDatasetRows(dsId, rowsToDelete, true));
  };

  const discardChanges = () => {
    const dsId = pageData()?.datasetId;
    if (dsId == null) return;
    applyMutationStats(nativeApi.discardDatasetChanges(dsId));
  };

  const undoDataChange = () => {
    const dsId = pageData()?.datasetId;
    if (dsId == null) return;
    applyMutationStats(nativeApi.undoDatasetChange(dsId));
  };

  const openSqlPreview = () => {
    const c = conn();
    const dsId = pageData()?.datasetId;
    if (!c || dsId == null || pendingChangeCount() === 0) return;
    try {
      const stmts = nativeApi.previewDatasetChanges(
        dsId,
        c.dialect,
        tab.schema ?? null,
        tableName(),
      );
      if (stmts.length === 0) return;
      previewSqlLines.set(stmts);
      previewOpen.set(true);
    } catch (err) {
      errorMsg.set(err instanceof Error ? err.message : String(err));
    }
  };

  const applyStagedChanges = async () => {
    const c = conn();
    const dsId = pageData()?.datasetId;
    if (!c || dsId == null || pendingChangeCount() === 0) return;
    const currentDb = tab.database ?? c.database ?? null;
    if (loadedDatabase !== currentDb) {
      errorMsg.set(
        `Connection default database changed (${loadedDatabase ?? "default"} -> ${currentDb ?? "default"}); discard or reconcile pending changes before applying.`,
      );
      return;
    }
    let previewStmts: string[] = [];
    try {
      previewStmts = nativeApi.previewDatasetChanges(
        dsId,
        c.dialect,
        tab.schema ?? null,
        tableName(),
      );
    } catch {
      // Fall back to empty preview if statement generation fails before apply.
    }
    const approved = await guardWriteAction({
      connection: c,
      actionLabel: t("safe_mode.action_table_edits", {
        count: pendingChangeCount(),
        table: tableName(),
      }),
      sqlStatements: previewStmts,
      riskLevel: "dml-write",
      onBlocked: (msg) => errorMsg.set(msg),
    });
    if (!approved || closed) return;

    applying.set(true);
    errorMsg.set(null);
    try {
      await nativeApi.applyDatasetChanges(
        c.id,
        dsId,
        tableName(),
        loadedDatabase,
        tab.schema ?? null,
      );
      if (closed) return;
      // Sync cleared pending state immediately so a refresh failure cannot replay committed changes.
      if (activeDatasetId === dsId) {
        applyMutationStats(nativeApi.datasetStats(dsId));
      }
      previewOpen.set(false);
      await loadPage();
    } catch (err) {
      if (!closed) {
        errorMsg.set(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (!closed) applying.set(false);
    }
  };

  const defaultFilterColumn = () => pageData()?.columns[0]?.name ?? "";

  const registerFilterInputRef = (rowId: string, ref: FocusHandle | null) => {
    if (ref) filterInputRefs.set(rowId, ref);
    else filterInputRefs.delete(rowId);
  };

  const focusFilterRow = (rowId: string | null) => {
    if (!rowId) return;
    activeFilterRowId.set(rowId);
    queueMicrotask(() => {
      filterInputRefs.get(rowId)?.focus();
    });
  };

  const toggleFilterBar = () => {
    openFilterPopup.set(null);
    const nextOpen = !filterOpen();
    filterOpen.set(nextOpen);
    if (nextOpen) {
      const targetId = activeFilterRowId() ?? filterRows()[0]?.id ?? null;
      focusFilterRow(targetId);
    }
  };

  const updateFilterRow = (rowId: string, patch: Partial<FilterRowDraft>) => {
    filterRows.update((list) =>
      list.map((row) => (row.id === rowId ? { ...row, ...patch } : row)),
    );
  };

  const handleInsertFilterRow = (afterId: string | null) => {
    const { rows, inserted } = insertRowAfter(
      filterRows(),
      afterId ?? activeFilterRowId(),
      defaultFilterColumn(),
    );
    openFilterPopup.set(null);
    filterRows.set(rows);
    focusFilterRow(inserted.id);
  };

  const handleRemoveFilterRow = (rowId: string | null) => {
    const targetId = rowId ?? activeFilterRowId() ?? filterRows()[0]?.id;
    if (!targetId) return;
    filterInputRefs.delete(targetId);
    const { rows, nextActiveId, wasResetLast } = removeRowById(filterRows(), targetId);
    openFilterPopup.set(null);
    filterRows.set(rows);
    focusFilterRow(nextActiveId);
    if (wasResetLast && appliedFilters().length > 0) {
      page.set(1);
      appliedFilters.set([]);
      filterApplyNonce.update((v) => v + 1);
    }
  };

  const applySingleFilterRow = (rowId: string, overrideValue?: string) => {
    const found = filterRows().find((r) => r.id === rowId);
    if (!found) return;
    const target: FilterRowDraft =
      overrideValue !== undefined ? { ...found, value: overrideValue } : found;
    const validationErr = validateFilterRow(target);
    if (validationErr === "invalid_between") {
      errorMsg.set(t("grid.filter_invalid_between"));
      return;
    }
    if (!target.enabled) {
      updateFilterRow(rowId, { enabled: true });
    }
    const cond = rowToNativeCondition(target);
    openFilterPopup.set(null);
    errorMsg.set(null);
    page.set(1);
    appliedCombinator.set(filterCombinator());
    appliedFilters.set(cond ? [cond] : []);
    filterApplyNonce.update((v) => v + 1);
    queueMicrotask(flushTableFiltersPersist);
  };

  const applyAllFilters = (nextCombinator?: "and" | "or") => {
    const validationErr = validateFilterRows(filterRows());
    if (validationErr === "invalid_between") {
      errorMsg.set(t("grid.filter_invalid_between"));
      return;
    }
    const comb = nextCombinator ?? filterCombinator();
    if (nextCombinator) filterCombinator.set(nextCombinator);
    openFilterPopup.set(null);
    errorMsg.set(null);
    page.set(1);
    appliedCombinator.set(comb);
    appliedFilters.set(rowsToNativeConditions(filterRows()));
    filterApplyNonce.update((v) => v + 1);
    queueMicrotask(flushTableFiltersPersist);
  };

  const clearFilters = () => {
    const fresh = createFilterRow({ mode: "rawSql" });
    filterInputRefs.clear();
    openFilterPopup.set(null);
    errorMsg.set(null);
    filterRows.set([fresh]);
    activeFilterRowId.set(fresh.id);
    page.set(1);
    appliedFilters.set([]);
    filterApplyNonce.update((v) => v + 1);
    queueMicrotask(flushTableFiltersPersist);
    focusFilterRow(fresh.id);
  };

  const setAllFiltersEnabled = (enabled: boolean) => {
    filterRows.update((list) => list.map((row) => ({ ...row, enabled })));
  };

  // Register Cmd+S / Cmd+Z / Cmd+R / Cmd+Enter scoped strictly to this tab
  effect(() =>
    registerTabActionHandlers(tab.id, {
      onSaveOrApply: () => {
        if (options.onBeforeSaveOrApply?.()) return;
        if (pendingChangeCount() > 0) void applyStagedChanges();
      },
      onUndo: () => {
        if (options.onBeforeUndo?.()) return;
        undoDataChange();
      },
      onRefresh: () => void loadPage(),
      onApplyFilters: () => {
        if (filterOpen()) applyAllFilters();
      },
    }),
  );

  // Table-tab Cmd+F toggles/focuses the filter panel without hijacking SQL editors.
  effect(() => {
    if (
      getFocusedWorkspaceSession().activeTabId() !== tab.id ||
      !isWorkspaceTabVisible(tab.id)
    ) {
      return;
    }
    return keymap.bind("mod+f", () => toggleFilterBar(), { when: "always", overFocused: true });
  });

  // Filter panel keyboard navigation & row shortcuts while the panel is open.
  effect(() => {
    if (
      getFocusedWorkspaceSession().activeTabId() !== tab.id ||
      !isWorkspaceTabVisible(tab.id) ||
      !filterOpen()
    ) {
      return;
    }
    const resolveActiveRow = () => {
      const rows = filterRows();
      const id = activeFilterRowId();
      return rows.find((r) => r.id === id) ?? rows[0] ?? null;
    };
    const unbindPrimary = keymap.bind(
      {
        "mod+i": () => handleInsertFilterRow(activeFilterRowId()),
        "mod+shift+i": () => handleRemoveFilterRow(activeFilterRowId()),
        "mod+enter": () => applyAllFilters(),
        "mod+up": () => {
          openFilterPopup.set(null);
          focusFilterRow(stepActiveRowId(filterRows(), activeFilterRowId(), -1));
        },
        "mod+down": () => {
          openFilterPopup.set(null);
          focusFilterRow(stepActiveRowId(filterRows(), activeFilterRowId(), 1));
        },
        "mod+left": () => {
          const row = resolveActiveRow();
          if (!row) return;
          activeFilterRowId.set(row.id);
          openFilterPopup.set({ rowId: row.id, kind: "column" });
        },
        "mod+right": () => {
          const row = resolveActiveRow();
          if (!row || isRawSqlRow(row)) return;
          activeFilterRowId.set(row.id);
          openFilterPopup.set({ rowId: row.id, kind: "operator" });
        },
        "mod+b": () => {
          const row = resolveActiveRow();
          if (!row) return;
          updateFilterRow(row.id, { enabled: !row.enabled });
        },
      },
      { when: "always", overFocused: true },
    );
    // Bind Escape without `overFocused` so open modals, select popups, and grid inline editors keep first dibs.
    const unbindEsc = keymap.bind(
      "escape",
      () => {
        if (openFilterPopup()) {
          openFilterPopup.set(null);
          return;
        }
        if (previewOpen() || sqlPreviewOpen() || drawerCell() !== null) return;
        filterOpen.set(false);
      },
      { when: "always" },
    );
    return () => {
      unbindPrimary();
      unbindEsc();
    };
  });

  const openValueDrawer = (row: number, col: number) => {
    const dsId = pageData()?.datasetId;
    if (dsId == null) return;
    const detail = nativeApi.getDatasetCellDetail(dsId, row, col);
    drawerCell.set({ row, col });
    if (!detail || detail.kind === "null") {
      drawerRawBytes.set(null);
      drawerFormat.set("text");
      drawerText.set("");
      return;
    }
    if (detail.kind === "bytes") {
      drawerRawBytes.set(detail.bytes ?? []);
      drawerFormat.set("hex");
      drawerText.set(detail.text ?? "");
      return;
    }
    drawerRawBytes.set(null);
    const str = detail.text;
    const trimmed = str.trim();
    if (
      detail.kind === "json" ||
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"))
    ) {
      const pretty = tryPrettyJson(str);
      drawerFormat.set(pretty.valid ? "json" : "text");
      drawerText.set(pretty.formatted);
    } else {
      drawerFormat.set("text");
      drawerText.set(str);
    }
  };

  const saveDrawerValue = () => {
    const target = drawerCell();
    const dsId = pageData()?.datasetId;
    if (!target || dsId == null || !canEdit()) return;
    // Submit lossless text directly to Rust so exact 64-bit integers and decimals are never rounded.
    const stats = nativeApi.setDatasetCellInput(dsId, target.row, target.col, drawerText());
    applyMutationStats(stats);
    drawerCell.set(null);
  };

  const setDrawerNull = () => {
    const target = drawerCell();
    const dsId = pageData()?.datasetId;
    if (target && dsId != null) {
      applyMutationStats(
        nativeApi.setDatasetCell(dsId, target.row, target.col, { type: "null" }),
      );
    }
    drawerCell.set(null);
  };

  const changeDrawerFormat = (nextFmt: CellDrawerFormat) => {
    drawerFormat.set(nextFmt);
    if (nextFmt === "json" && drawerRawBytes() === null) {
      const pretty = tryPrettyJson(drawerText());
      if (pretty.valid) {
        drawerText.set(pretty.formatted);
      }
    }
  };

  const changeDrawerText = (value: string) => {
    if (drawerRawBytes() !== null) drawerRawBytes.set(null);
    drawerText.set(value);
  };

  const drawerTitle = () => {
    const cell = drawerCell();
    return cell
      ? `${t("grid.value_drawer_title")}: ${
          pageData()?.columns[cell.col]?.name ?? ""
        } (Row ${cell.row + 1})`
      : t("grid.value_drawer_title");
  };

  const totalRows = () => pageData()?.totalRows ?? null;
  const fromRow = () => (currentRowCount() === 0 ? 0 : (page() - 1) * pageSize() + 1);
  const toRow = () => (page() - 1) * pageSize() + (pageData()?.rowCount ?? 0);
  const hasNextPage = () => {
    const total = totalRows();
    if (total != null) return toRow() < total;
    return (pageData()?.rowCount ?? 0) >= pageSize();
  };

  const liveSqlPreview = () => {
    const executed = pageData()?.executedSql?.trim();
    if (executed) return executed;
    const scope = tab.schema || tab.database;
    const qualified = scope ? `"${scope}"."${tableName()}"` : `"${tableName()}"`;
    const offset = Math.max(0, (page() - 1) * pageSize());
    return `SELECT * FROM ${qualified} LIMIT ${pageSize()} OFFSET ${offset}`;
  };

  const copySqlPreview = () => {
    void Clipboard.writeText(liveSqlPreview());
  };

  const openSqlInQueryTab = () => {
    const sql = liveSqlPreview();
    sqlPreviewOpen.set(false);
    openWorkspaceTab({
      id: `query:table-filter:${Date.now()}`,
      kind: "query",
      title: options.openSqlQueryTitle ? options.openSqlQueryTitle() : `${tableName()}.sql`,
      connectionId: tab.connectionId,
      database: tab.database ?? conn()?.database ?? undefined,
      schema: tab.schema,
      initialSql: sql,
      ...options.openSqlQueryExtra,
    });
  };

  const exportFilteredRows = async (format: CopyFormat) => {
    const dsId = pageData()?.datasetId;
    const rowsLen = currentRowCount();
    const cols = allColumns();
    if (dsId == null || rowsLen === 0 || cols.length === 0) return;
    const hidden = hiddenColumns();
    const colIndices: number[] = [];
    for (let i = 0; i < cols.length; i++) {
      if (!hidden.has(cols[i]!.name)) colIndices.push(i);
    }
    if (colIndices.length === 0) return;
    const rowIndices: number[] = [];
    for (let r = 0; r < rowsLen; r++) rowIndices.push(r);

    // Use lossless reversible TSV escaping for file export so tabs/newlines inside cells survive.
    const exportFormat = format === "tsv" ? "tsv_export" : format;
    const content = nativeApi.formatDatasetSelection(
      dsId,
      exportFormat,
      rowIndices,
      colIndices,
      conn()?.dialect ?? "sqlite",
      tableName(),
    );

    if (!desktopAvailable) {
      await Clipboard.writeText(content);
      return;
    }

    const meta: Record<CopyFormat, { ext: string; name: string }> = {
      csv: { ext: "csv", name: "CSV" },
      json: { ext: "json", name: "JSON" },
      insert: { ext: "sql", name: "SQL" },
      tsv: { ext: "tsv", name: "TSV" },
    };
    const { ext, name } = meta[format];
    try {
      const targetPath = await FileDialog.saveFile({
        fileName: `${tableName()}.${ext}`,
        filters: [{ name, extensions: [ext] }],
        title: t("grid.export"),
        buttonLabel: t("grid.export"),
      });
      if (!targetPath) return;
      await writeFile(targetPath, content);
    } catch (err) {
      errorMsg.set(err instanceof Error ? err.message : String(err));
    }
  };

  const exportScopeHint = () => {
    const total = totalRows();
    const current = currentRowCount();
    if (total != null && total > current) {
      return t("grid.export_current_page_hint", { current, total });
    }
    return null;
  };

  const allColumns = () => pageData()?.columns ?? [];
  const visibleColumnCount = () => {
    const cols = allColumns();
    const hidden = hiddenColumns();
    return cols.filter((c) => !hidden.has(c.name)).length;
  };

  const setHiddenColumns = (next: Set<string>) => {
    hiddenColumns.set(next);
    if (!options.persistHiddenColumns) return;
    if (next.size === 0) {
      hiddenColumnsCache.delete(tableFilterKey());
    } else {
      hiddenColumnsCache.set(tableFilterKey(), new Set(next));
    }
  };

  const toggleColumnVisibility = (colName: string, show: boolean) => {
    const next = new Set(hiddenColumns());
    if (show) {
      next.delete(colName);
    } else {
      // Keep at least one column visible.
      if (visibleColumnCount() <= 1) return;
      next.add(colName);
    }
    setHiddenColumns(next);
  };

  const invertColumnVisibility = () => {
    const cols = allColumns();
    if (cols.length <= 1) return;
    const cur = hiddenColumns();
    const next = new Set<string>();
    for (const col of cols) {
      if (!cur.has(col.name)) next.add(col.name);
    }
    if (next.size >= cols.length) {
      next.delete(cols[0]!.name);
    }
    setHiddenColumns(next);
  };

  return {
    conn,
    tableName,
    isView,
    isReadOnlyConn,
    hasPrimaryKey,
    canEdit,
    isConnected,
    page,
    pageSize,
    sorts,
    pageData,
    datasetRev,
    currentRowCount,
    pendingChangeCount,
    loading,
    errorMsg,
    applying,
    loadPage,
    markNeedsLoad,
    applyMutationStats,
    filterOpen,
    filterRows,
    activeFilterRowId,
    openFilterPopup,
    filterCombinator,
    appliedFilters,
    registerFilterInputRef,
    toggleFilterBar,
    updateFilterRow,
    handleInsertFilterRow,
    handleRemoveFilterRow,
    applySingleFilterRow,
    applyAllFilters,
    clearFilters,
    setAllFiltersEnabled,
    selectedRows,
    addNewRow,
    duplicateRowAt,
    deleteRowsByIndex,
    deleteSelectedRows,
    discardChanges,
    undoDataChange,
    openSqlPreview,
    applyStagedChanges,
    previewOpen,
    previewSqlLines,
    sqlPreviewOpen,
    liveSqlPreview,
    copySqlPreview,
    openSqlInQueryTab,
    exportFilteredRows,
    exportScopeHint,
    drawerCell,
    drawerFormat,
    drawerText,
    drawerRawBytes,
    drawerHexText,
    openValueDrawer,
    saveDrawerValue,
    setDrawerNull,
    changeDrawerFormat,
    changeDrawerText,
    drawerTitle,
    totalRows,
    fromRow,
    toRow,
    hasNextPage,
    allColumns,
    hiddenColumns,
    visibleColumnCount,
    setHiddenColumns,
    toggleColumnVisibility,
    invertColumnVisibility,
  };
}
