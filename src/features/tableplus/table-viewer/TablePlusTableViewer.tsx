import { writeFile } from "fs/promises";
import { cleanup, Clipboard, effect, keymap, Scroll, signal, Text, View } from "nsh";
import { FileDialog, isAvailable as desktopAvailable } from "nsh/desktop";
import { t } from "nsh/i18n";
import {
  AppTooltip,
  Badge,
  Button,
  Checkbox,
  DataGrid,
  ErrorBanner,
  Icon,
  LoadingIndicator,
  Popover,
  SearchInput,
  type CopyFormat,
  type DatasetMutationSummary,
} from "../../../components";
import {
  nativeApi,
  type FilterCondition,
  type PageResult,
  type SortSpec,
  type TableDraft,
  type TableMetadata,
} from "../../../lib/native";
import { registerTabActionHandlers } from "../../../lib/shortcuts";
import { clearTabStagedChanges, setTabStagedChanges } from "../../../stores/activeChanges";
import {
  activeConnectionId,
  beginConnectionActivity,
  connectedStatus,
  connections,
} from "../../../stores/connections";
import { clearDetailsContextForTab, setDetailsContext } from "../../../stores/detailsContext";
import { guardWriteAction } from "../../../stores/safeMode";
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
} from "../../shared/table-viewer/filterModel";
import {
  buildTableFilterKey,
  deserializeFilterRows,
  flushTableFiltersPersist,
  getSavedTableFilter,
  hydrateTableFilters,
  isTableFiltersHydrated,
  saveTableFilter,
  serializeFilterRows,
} from "../../shared/table-viewer/filterStore";
import {
  TableDesigner,
  type DesignerSection,
  type EmbeddedDesignerHandle,
} from "../../shared/designer/TableDesigner";
import { TableDdlPopover, TableTriggersPopover } from "../../shared/designer/TablePopovers";
import {
  TableBottomBar,
  type IndexSubMode,
  type TableViewMode,
} from "./TablePlusTableBottomBar";
import { TableDialogs } from "../../shared/table-viewer/TableDialogs";
import { TableFilterBar, type ActiveFilterPopup, type FocusHandle } from "../../shared/table-viewer/TableFilterBar";
import {
  buildDrawerHexDump,
  tryPrettyJson,
  type CellDrawerFormat,
} from "../../shared/table-viewer/cellDrawerFormat";

/** In-memory hidden-columns preferences keyed by table filter key so reopening keeps column state. */
const hiddenColumnsCache = new Map<string, Set<string>>();

/**
 * Bounded LRU registry of mounted TableViewer native datasets.
 * Caps resident clean background datasets to `MAX_LIVE_TABLE_DATASETS` so opening many
 * table tabs does not accumulate gigabytes in Rust memory. Tabs with pending edits are
 * never evicted; evicted clean tabs seamlessly reload their exact page/sorts/filters on focus.
 */
const MAX_LIVE_TABLE_DATASETS = 4;
interface LiveTableEntry {
  tabId: string;
  canEvict: () => boolean;
  evict: () => void;
}
const liveTableDatasets = new Map<string, LiveTableEntry>();

function touchLiveTableDataset(entry: LiveTableEntry): void {
  liveTableDatasets.delete(entry.tabId);
  liveTableDatasets.set(entry.tabId, entry);
  if (liveTableDatasets.size <= MAX_LIVE_TABLE_DATASETS) return;
  for (const [id, candidate] of liveTableDatasets) {
    if (liveTableDatasets.size <= MAX_LIVE_TABLE_DATASETS) break;
    if (id === entry.tabId) continue;
    if (candidate.canEvict()) {
      liveTableDatasets.delete(id);
      candidate.evict();
    }
  }
}

function unregisterLiveTableDataset(tabId: string): void {
  liveTableDatasets.delete(tabId);
}

/**
 * Full database table viewer backed by an in-process Rust `GridDataset` with pagination,
 * multi-column sorting, hybrid raw WHERE + visual filter wizard, staged transactional
 * editing with SQL preview, and on-demand JSON/Hex value drawer.
 */
export function TableViewer(props: { tab: WorkspaceTab; windowId?: string }) {
  const windowId = props.windowId ?? "main";
  const conn = () => connections().find((c) => c.id === props.tab.connectionId);
  const tableName = () => props.tab.objectName ?? props.tab.title;

  const tableFilterKey = () =>
    buildTableFilterKey(
      props.tab.connectionId,
      props.tab.database ?? conn()?.database ?? null,
      props.tab.schema ?? null,
      tableName(),
    );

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
    if (activeTabId() !== props.tab.id) return;
    if (activeConnectionId() !== props.tab.connectionId) return;
    statusInfo.update((prev) =>
      prev.rowCount === rowCount &&
      prev.elapsedMs === elapsedMs &&
      prev.pendingChanges === pending
        ? prev
        : { ...prev, rowCount, elapsedMs, pendingChanges: pending },
    );
  };

  const disposeActiveDataset = () => {
    unregisterLiveTableDataset(props.tab.id);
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
    clearTabStagedChanges(props.tab.id);
    clearDetailsContextForTab(props.tab.id);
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

  // Selection & dialogs
  const selectedRows = signal<number[]>([]);
  const activeRowIndex = signal<number | null>(null);
  const viewMode = signal<TableViewMode>("data");
  const indexSubMode = signal<IndexSubMode>("indexes");
  const triggersPopoverOpen = signal(false);
  const ddlPopoverOpen = signal(false);
  const designerState = signal<{
    draft: TableDraft | null;
    metadata: TableMetadata | null;
    hasChanges: boolean;
  }>({ draft: null, metadata: null, hasChanges: false });
  let designerHandle: EmbeddedDesignerHandle | null = null;
  const hiddenColumns = signal<Set<string>>(
    new Set(hiddenColumnsCache.get(initialFilterKey) ?? []),
  );
  const columnSearch = signal("");
  const previewOpen = signal(false);
  const previewSqlLines = signal<string[]>([]);
  const sqlPreviewOpen = signal(false);
  const applying = signal(false);

  // Side Value Drawer (reads 1 cell on demand from Rust)
  const drawerCell = signal<{ row: number; col: number } | null>(null);
  const drawerFormat = signal<CellDrawerFormat>("text");
  const drawerText = signal("");
  const drawerRawBytes = signal<Uint8Array | number[] | null>(null);
  const drawerHexText = () => buildDrawerHexDump(drawerText(), drawerRawBytes());

  const hasPrimaryKey = () => pageData()?.columns.some((c) => c.primaryKey) ?? false;
  const isView = () => props.tab.objectKind === "view";
  const isReadOnlyConn = () => Boolean(conn()?.readOnly);
  const canEdit = () =>
    !isView() && !isReadOnlyConn() && (hasPrimaryKey() || (pageData()?.columns.length ?? 0) > 0);

  const embeddedDesignerSection = (): DesignerSection => {
    if (viewMode() === "index") {
      return indexSubMode() === "checks" ? "checks" : "indexes";
    }
    return "columns";
  };

  const designerMounted = signal(false);
  effect(() => {
    if (viewMode() !== "data" && !isView() && !designerMounted()) {
      designerMounted.set(true);
    }
  });

  effect(() => {
    const visible = isWorkspaceTabVisible(props.tab.id);
    if (!visible) {
      clearDetailsContextForTab(props.tab.id, windowId);
      return;
    }
    if (viewMode() !== "data" && !isView()) return;
    const ds = pageData();
    const rowIdx = activeRowIndex();
    if (!ds || rowIdx == null || rowIdx < 0 || rowIdx >= currentRowCount()) return;
    setDetailsContext(
      {
        kind: "data-row",
        tabId: props.tab.id,
        connectionId: props.tab.connectionId,
        database: props.tab.database ?? conn()?.database ?? null,
        schema: props.tab.schema ?? null,
        tableName: tableName(),
        datasetId: ds.datasetId,
        rowIndex: rowIdx,
        rev: datasetRev(),
        editable: canEdit() && !loading(),
        columns: ds.columns,
        onMutated: applyMutationStats,
      },
      windowId,
    );
  });

  effect(() => {
    if (viewMode() !== "data" && !isView()) return;
    const c = conn();
    const dsId = pageData()?.datasetId;
    const count = pendingChangeCount();
    const isApplying = applying();
    if (!c) return;
    setTabStagedChanges({
      tabId: props.tab.id,
      connectionId: c.id,
      database: props.tab.database ?? c.database ?? null,
      count,
      applying: isApplying,
      getPreviewSql: () => {
        if (dsId == null) return [];
        try {
          return nativeApi.previewDatasetChanges(
            dsId,
            c.dialect,
            props.tab.schema ?? null,
            tableName(),
          );
        } catch {
          return [];
        }
      },
      discard: discardChanges,
      undo: undoDataChange,
      commit: () => applyStagedChanges(),
    });
  });

  const isConnected = () => {
    const c = conn();
    return Boolean(c && connectedStatus()[c.id]);
  };

  const applyMutationStats = (stats: DatasetMutationSummary) => {
    datasetRev.set(stats.rev);
    currentRowCount.set(stats.rowCount);
    pendingChangeCount.set(stats.pendingChanges);
  };

  const loadPage = async () => {
    const c = conn();
    if (closed || !c || !connectedStatus()[c.id]) return;
    const reqSeq = ++loadSeq;
    loading.set(true);
    errorMsg.set(null);
    const finishActivity = beginConnectionActivity(c.id);
    try {
      const targetDb = props.tab.database ?? c.database ?? null;
      const res = await nativeApi.readPage(c.id, {
        database: targetDb,
        schema: props.tab.schema ?? null,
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
        tabId: props.tab.id,
        canEvict: () =>
          !isWorkspaceTabVisible(props.tab.id) &&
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
    const visible = isWorkspaceTabVisible(props.tab.id);
    const resolvedDb = props.tab.database ?? conn()?.database ?? null;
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
        tabId: props.tab.id,
        canEvict: () =>
          !isWorkspaceTabVisible(props.tab.id) &&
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
    if (activeConnectionId() !== props.tab.connectionId) return;
    if (!isWorkspaceTabVisible(props.tab.id)) return;
    const meta = lastPageMeta;
    if (!meta) return;
    updateActiveStatus(meta.totalRows ?? meta.rowCount, meta.elapsedMs, pendingChangeCount());
  });

  // Keep workspace tab dirty flag (including embedded Structure/Index edits) and status bar synchronized
  effect(() => {
    const count = pendingChangeCount();
    const schemaDirty = designerState().hasChanges;
    updateWorkspaceTab(props.tab.id, { dirty: count > 0 || schemaDirty });
    if (activeTabId() === props.tab.id && activeConnectionId() === props.tab.connectionId) {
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
        props.tab.schema ?? null,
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
    const currentDb = props.tab.database ?? c.database ?? null;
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
        props.tab.schema ?? null,
        tableName(),
      );
    } catch {
      previewStmts = [];
    }
    const allowed = await guardWriteAction({
      connection: c,
      actionLabel: t("safe_mode.action_table_edits", {
        table: tableName(),
        count: pendingChangeCount(),
      }),
      sqlStatements: previewStmts,
      riskLevel: "dml-write",
      onBlocked: (msg) => errorMsg.set(msg),
    });
    if (!allowed || closed) return;
    applying.set(true);
    errorMsg.set(null);
    try {
      await nativeApi.applyDatasetChanges(
        c.id,
        dsId,
        tableName(),
        loadedDatabase,
        props.tab.schema ?? null,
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

  // Register Cmd+S / Cmd+Z / Cmd+R / Cmd+Enter scoped strictly to this table tab
  effect(() => {
    const mode = viewMode();
    return registerTabActionHandlers(props.tab.id, {
      onSaveOrApply: () => {
        if (mode !== "data" && !isView()) {
          void designerHandle?.apply();
          return;
        }
        if (pendingChangeCount() > 0) void applyStagedChanges();
      },
      onUndo: () => {
        if (mode !== "data" && !isView()) {
          designerHandle?.undo();
          return;
        }
        undoDataChange();
      },
      onRefresh: () => void loadPage(),
      onApplyFilters: () => {
        if (filterOpen()) applyAllFilters();
      },
    });
  });

  // Table-tab Cmd+F toggles/focuses the TablePlus filter panel without hijacking SQL editors.
  effect(() => {
    if (
      getFocusedWorkspaceSession().activeTabId() !== props.tab.id ||
      !isWorkspaceTabVisible(props.tab.id)
    ) {
      return;
    }
    return keymap.bind("mod+f", () => toggleFilterBar(), { when: "always", overFocused: true });
  });

  // TablePlus filter panel keyboard navigation & row shortcuts while the panel is open.
  effect(() => {
    if (
      getFocusedWorkspaceSession().activeTabId() !== props.tab.id ||
      !isWorkspaceTabVisible(props.tab.id) ||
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
    const scope = props.tab.schema || props.tab.database;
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
      title: t("query.tab_title"),
      connectionId: props.tab.connectionId,
      database: props.tab.database ?? conn()?.database ?? undefined,
      schema: props.tab.schema,
      initialSql: sql,
      isDefaultQuery: false,
      dirty: false,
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
  const filteredPickerColumns = () => {
    const q = columnSearch().trim().toLowerCase();
    if (!q) return allColumns();
    return allColumns().filter(
      (c) => c.name.toLowerCase().includes(q) || c.dataType.toLowerCase().includes(q),
    );
  };
  const visibleColumnCount = () => {
    const cols = allColumns();
    const hidden = hiddenColumns();
    return cols.filter((c) => !hidden.has(c.name)).length;
  };
  const setHiddenColumnsAndPersist = (next: Set<string>) => {
    hiddenColumns.set(next);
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
    setHiddenColumnsAndPersist(next);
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
      next.delete(cols[0].name);
    }
    setHiddenColumnsAndPersist(next);
  };

  return (
    <View class="min-w-0 flex-1 bg-background" testID="table-viewer">
      <If when={designerMounted() && !isView()}>
        <View class={viewMode() === "data" ? "hidden" : "min-h-0 flex-1"}>
          <TableDesigner
            tab={props.tab}
            embedded
            active={viewMode() !== "data"}
            section={embeddedDesignerSection()}
            onRegisterHandle={(h) => {
              designerHandle = h;
            }}
            onStateChange={(st) => designerState.set(st)}
            onStructureSaved={() => {
              if (pendingChangeCount() === 0) {
                void loadPage();
              } else {
                needsLoad = true;
              }
            }}
          />
        </View>
      </If>
      <If when={viewMode() === "data" || isView()}>
      <TableFilterBar
        open={filterOpen()}
        rows={filterRows()}
        activeRowId={activeFilterRowId()}
        openPopup={openFilterPopup()}
        combinator={filterCombinator()}
        columns={pageData()?.columns ?? []}
        canExport={pageData()?.datasetId != null && currentRowCount() > 0}
        exportScopeHint={exportScopeHint()}
        onActiveRowChange={(id) => activeFilterRowId.set(id)}
        onOpenPopupChange={(popup) => openFilterPopup.set(popup)}
        onRegisterInputRef={(rowId, ref) => {
          if (ref) filterInputRefs.set(rowId, ref);
          else filterInputRefs.delete(rowId);
        }}
        onUpdateRow={updateFilterRow}
        onInsertRowAfter={(afterId) => handleInsertFilterRow(afterId)}
        onRemoveRow={(rowId) => handleRemoveFilterRow(rowId)}
        onApplyRow={applySingleFilterRow}
        onApplyAll={() => applyAllFilters()}
        onClear={clearFilters}
        onCombinatorChange={(next, applyNow) => {
          filterCombinator.set(next);
          if (applyNow) applyAllFilters(next);
        }}
        onSetAllEnabled={setAllFiltersEnabled}
        onHide={() => filterOpen.set(false)}
        onExport={(fmt) => void exportFilteredRows(fmt)}
        onOpenSqlPreview={() => sqlPreviewOpen.set(true)}
      />

      {/* Warnings / Errors */}
      <If when={!isView() && pageData() && !hasPrimaryKey()}>
        <View class="flex-row items-center gap-1.5 border-b border-warning/30 bg-warning/10 px-3 py-1">
          <Icon name="alert-triangle" size={12} tone="warning" />
          <Text class="text-[11px] text-warning">{t("grid.no_primary_key_warning")}</Text>
        </View>
      </If>
      <If when={errorMsg()}>
        {(err) => (
          <ErrorBanner message={err()} mono onDismiss={() => errorMsg.set(null)} />
        )}
      </If>

      {/* Pure-Rust DataGrid backed directly by the in-process Rust GridDataset */}
      <DataGrid
        datasetId={pageData()?.datasetId ?? null}
        datasetRev={datasetRev()}
        rowCount={currentRowCount()}
        columns={pageData()?.columns ?? []}
        dialect={conn()?.dialect}
        tableName={tableName()}
        connectionName={conn()?.name ?? null}
        database={props.tab.database ?? conn()?.database ?? null}
        schema={props.tab.schema ?? null}
        sorts={sorts()}
        onSortsChange={(next) => {
          page.set(1);
          sorts.set(next);
        }}
        hiddenColumns={hiddenColumns()}
        onHiddenColumnsChange={(next) => setHiddenColumnsAndPersist(next)}
        editable={canEdit() && !loading()}
        loading={false}
        onDatasetMutated={applyMutationStats}
        onSelectionChange={(sel, multi) => {
          selectedRows.set(multi);
          const picked =
            multi.length > 0
              ? multi[multi.length - 1]
              : sel && "row" in sel && typeof sel.row === "number"
                ? sel.row
                : null;
          activeRowIndex.set(picked);
        }}
        onInspectCell={openValueDrawer}
        onInsertRow={canEdit() ? addNewRow : undefined}
        onDuplicateRow={canEdit() ? duplicateRowAt : undefined}
        onDeleteRows={canEdit() ? deleteRowsByIndex : undefined}
      />
      </If>

      <TableBottomBar
        isView={isView()}
        viewMode={viewMode()}
        onViewModeChange={(mode) => {
          viewMode.set(mode);
          if (mode === "index") indexSubMode.set("indexes");
          if (mode !== "structure") {
            triggersPopoverOpen.set(false);
            ddlPopoverOpen.set(false);
          }
        }}
        indexSubMode={indexSubMode()}
        onIndexSubModeChange={(sub) => indexSubMode.set(sub)}
        readOnly={isReadOnlyConn()}
        loading={loading()}
        applying={applying()}
        filterOpen={filterOpen()}
        appliedFilterCount={appliedFilters().length}
        onToggleFilter={toggleFilterBar}
        triggersSlot={
          <TableTriggersPopover
            open={triggersPopoverOpen()}
            onOpenChange={(open) => {
              if (open) ddlPopoverOpen.set(false);
              triggersPopoverOpen.set(open);
            }}
            dialect={conn()?.dialect ?? "sqlite"}
            tableName={designerState().draft?.name ?? tableName()}
            triggers={designerState().draft?.triggers ?? []}
            readOnly={isReadOnlyConn()}
            onChangeTriggers={(next) => designerHandle?.setTriggers(next)}
          />
        }
        ddlSlot={
          <TableDdlPopover
            open={ddlPopoverOpen()}
            onOpenChange={(open) => {
              if (open) triggersPopoverOpen.set(false);
              ddlPopoverOpen.set(open);
            }}
            connectionId={props.tab.connectionId}
            database={props.tab.database ?? conn()?.database ?? null}
            schema={props.tab.schema ?? null}
            tableName={designerState().draft?.name ?? tableName()}
            dialect={conn()?.dialect ?? "sqlite"}
            draft={designerState().draft}
            metadata={designerState().metadata}
            hasPendingChanges={designerState().hasChanges}
            estimatedRows={totalRows()}
          />
        }
        columnsPickerSlot={
          allColumns().length > 0 ? (
            <Popover
              align="end"
              class="w-72 p-2"
              trigger={
                <Button
                  testID="table-columns-picker-btn"
                  size="xs"
                  variant={hiddenColumns().size > 0 ? "primary" : "soft"}
                  icon="columns"
                  label={
                    hiddenColumns().size > 0
                      ? `${t("grid.columns_short")} (${visibleColumnCount()}/${allColumns().length})`
                      : t("grid.columns_short")
                  }
                  onPress={() => {}}
                />
              }
            >
              <View class="gap-1.5">
                <View class="flex-row items-center justify-between border-b border-hairline pb-1.5">
                  <Text class="text-xs font-semibold text-foreground">
                    {t("grid.columns_picker")} ({visibleColumnCount()}/{allColumns().length})
                  </Text>
                  <View class="flex-row items-center gap-0.5">
                    <Button
                      size="xs"
                      variant="ghost"
                      label={t("grid.invert_columns")}
                      disabled={allColumns().length <= 1}
                      onPress={invertColumnVisibility}
                    />
                    <Button
                      size="xs"
                      variant="ghost"
                      label={t("grid.show_all_columns")}
                      disabled={hiddenColumns().size === 0}
                      onPress={() => setHiddenColumnsAndPersist(new Set())}
                    />
                  </View>
                </View>
                <SearchInput
                  value={columnSearch()}
                  onChange={(v: string) => columnSearch.set(v)}
                  placeholder={t("grid.search_columns")}
                  class="w-full"
                />
                <Scroll class="max-h-64">
                  <View class="gap-1 py-0.5">
                    <Each of={filteredPickerColumns()} key={(c) => c.name}>
                      {(col) => {
                        const visible = () => !hiddenColumns().has(col().name);
                        return (
                          <View
                            class="flex-row items-center justify-between gap-2 rounded px-1 py-0.5 hover:bg-accent/50"
                            tooltip={
                              <AppTooltip
                                text={
                                  col().dataType
                                    ? `${col().name} — ${col().dataType}`
                                    : col().name
                                }
                                mono
                              />
                            }
                          >
                            <Checkbox
                              checked={visible()}
                              disabled={visible() && visibleColumnCount() <= 1}
                              label={col().name}
                              onChange={(checked) => toggleColumnVisibility(col().name, checked)}
                              class="min-w-0 flex-1"
                            />
                            <Text class="max-w-28 shrink-0 truncate font-mono text-[10px] text-muted-foreground">
                              {col().dataType}
                            </Text>
                          </View>
                        );
                      }}
                    </Each>
                  </View>
                </Scroll>
              </View>
            </Popover>
          ) : undefined
        }
        page={page()}
        pageSize={pageSize()}
        fromRow={fromRow()}
        toRow={toRow()}
        totalRows={totalRows()}
        hasNextPage={hasNextPage()}
        onAddRow={addNewRow}
        onAddColumn={() => designerHandle?.addColumn()}
        onAddIndex={() => designerHandle?.addIndex()}
        onPrevPage={() => page.update((p) => Math.max(1, p - 1))}
        onNextPage={() => page.update((p) => p + 1)}
        onPageSizeChange={(size) => {
          page.set(1);
          pageSize.set(size);
        }}
      />

      <TableDialogs
        previewOpen={previewOpen()}
        onClosePreview={() => previewOpen.set(false)}
        previewSqlLines={previewSqlLines()}
        applying={applying()}
        onApplyStaged={() => void applyStagedChanges()}
        sqlPreviewOpen={sqlPreviewOpen()}
        onCloseSqlPreview={() => sqlPreviewOpen.set(false)}
        sqlPreviewText={liveSqlPreview()}
        onCopySqlPreview={copySqlPreview}
        onOpenSqlInQuery={openSqlInQueryTab}
        drawerOpen={drawerCell() !== null}
        onCloseDrawer={() => drawerCell.set(null)}
        drawerTitle={
          drawerCell()
            ? `${t("grid.value_drawer_title")}: ${
                pageData()?.columns[drawerCell()!.col]?.name ?? ""
              } (Row ${drawerCell()!.row + 1})`
            : t("grid.value_drawer_title")
        }
        drawerFormat={drawerFormat()}
        onChangeDrawerFormat={(nextFmt) => {
          drawerFormat.set(nextFmt);
          if (nextFmt === "json" && drawerRawBytes() === null) {
            const pretty = tryPrettyJson(drawerText());
            if (pretty.valid) {
              drawerText.set(pretty.formatted);
            }
          }
        }}
        drawerText={drawerText()}
        drawerHexText={drawerHexText()}
        onChangeDrawerText={(v) => {
          if (drawerRawBytes() !== null) drawerRawBytes.set(null);
          drawerText.set(v);
        }}
        canEdit={canEdit() && drawerRawBytes() === null}
        onSetDrawerNull={() => {
          const target = drawerCell();
          const dsId = pageData()?.datasetId;
          if (target && dsId != null) {
            applyMutationStats(
              nativeApi.setDatasetCell(dsId, target.row, target.col, { type: "null" }),
            );
          }
          drawerCell.set(null);
        }}
        onSaveDrawer={saveDrawerValue}
      />
    </View>
  );
}
