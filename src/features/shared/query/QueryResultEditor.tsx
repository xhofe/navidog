import { cleanup, effect, Scroll, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import {
  Button,
  DataGrid,
  ErrorBanner,
  ModalDialog,
  type DatasetMutationSummary,
} from "../../../components";
import {
  nativeApi,
  type Dialect,
  type QueryResultSet,
} from "../../../lib/native";
import { beginConnectionActivity, getConnectionById } from "../../../stores/connections";
import { guardWriteAction } from "../../../stores/safeMode";
import { QueryResultSearchBar } from "./QueryResultSearchBar";
import {
  matchesResultSearch,
  replaceResultSearchValue,
  type ResultSearchMode,
} from "./querySqlHelpers";

export interface QueryResultEditBridge {
  canEdit: boolean;
  rowCount: number;
  pendingChangeCount: number;
  selectedRowCount: number;
  applying: boolean;
  addNewRow: () => void;
  deleteSelectedRows: () => void;
  applyChanges: () => void;
  discardChanges: () => void;
  openSqlPreview: () => void;
}

export interface QueryResultEditorProps {
  result: QueryResultSet;
  connectionId: string;
  database: string | null;
  schema: string | null;
  dialect: Dialect;
  searchOpen: boolean;
  onCloseSearch: () => void;
  onApplied: (statement: string) => Promise<void>;
  onEditBridgeChange?: (bridge: QueryResultEditBridge | null) => void;
}

/**
 * Editable DataGrid for single-table SELECT query results backed directly by the
 * in-process Rust `GridDataset` (transactional staged edits, inline search/replace, SQL preview).
 */
export function QueryResultEditor(props: QueryResultEditorProps) {
  const datasetRev = signal(1);
  const rowCount = signal(props.result.rowCount);
  const pendingChangeCount = signal(0);
  const selectedRows = signal<number[]>([]);
  const applying = signal(false);
  const errorMsg = signal<string | null>(null);
  const previewOpen = signal(false);
  const previewSqlLines = signal<string[]>([]);

  // Inline result search / replace state
  const searchColumn = signal<string | null>(null);
  const searchMode = signal<ResultSearchMode>("contains");
  const searchQuery = signal("");
  const searchMatchCase = signal(false);
  const replaceText = signal("");
  const activeMatchIdx = signal(0);
  const focusCell = signal<{ row: number; col: number; seq: number } | null>(null);
  let focusSeq = 0;

  // Sync local summary signals from the native Rust dataset (preserving staged edits across tab switches)
  effect(() => {
    const res = props.result;
    const dsId = res.datasetId;
    if (dsId != null) {
      try {
        const stats = nativeApi.datasetStats(dsId);
        datasetRev.set(stats.rev);
        rowCount.set(stats.rowCount);
        pendingChangeCount.set(stats.pendingChanges);
      } catch {
        datasetRev.set(1);
        rowCount.set(res.rowCount);
        pendingChangeCount.set(0);
      }
    } else {
      datasetRev.set(1);
      rowCount.set(res.rowCount);
      pendingChangeCount.set(0);
    }
    selectedRows.set([]);
    errorMsg.set(null);
    searchColumn.set(null);
    activeMatchIdx.set(0);
  });

  const editableTable = () => props.result.editableTable ?? null;
  const effectiveSchema = () =>
    props.result.editableSchema ?? (props.dialect === "postgres" ? props.schema : null) ?? null;
  const previewSchema = () =>
    effectiveSchema() ?? (props.dialect === "postgres" ? null : props.database) ?? null;
  const canEdit = () =>
    Boolean(editableTable() && props.connectionId && props.result.datasetId != null);

  const searchMatches = (): Array<{ row: number; col: number }> => {
    if (!props.searchOpen) return [];
    const q = searchQuery();
    const dsId = props.result.datasetId;
    if (!q || dsId == null) return [];
    void datasetRev();
    const cols = props.result.columns;
    const total = rowCount();
    const targetColName = searchColumn();
    const mode = searchMode();
    const matchCase = searchMatchCase();
    const colIndices: number[] = [];
    for (let c = 0; c < cols.length; c++) {
      if (targetColName === null || cols[c]?.name === targetColName) {
        colIndices.push(c);
      }
    }
    if (colIndices.length === 0) return [];
    const found: Array<{ row: number; col: number }> = [];
    for (let r = 0; r < total; r++) {
      const snap = nativeApi.getDatasetRowSnapshot(dsId, r);
      if (!snap || snap.deleted) continue;
      for (const c of colIndices) {
        const cellText = snap.texts[c] ?? "";
        if (matchesResultSearch(cellText, q, mode, matchCase)) {
          found.push({ row: r, col: c });
        }
      }
    }
    return found;
  };

  const jumpToMatch = (index: number) => {
    const list = searchMatches();
    if (list.length === 0) {
      activeMatchIdx.set(0);
      return;
    }
    const wrapped = ((index % list.length) + list.length) % list.length;
    activeMatchIdx.set(wrapped);
    const hit = list[wrapped]!;
    focusCell.set({ row: hit.row, col: hit.col, seq: ++focusSeq });
  };

  const replaceCurrentMatch = () => {
    const dsId = props.result.datasetId;
    if (!canEdit() || dsId == null) return;
    const list = searchMatches();
    if (list.length === 0) return;
    const idx = Math.min(activeMatchIdx(), list.length - 1);
    const hit = list[idx]!;
    const detail = nativeApi.getDatasetCellDetail(dsId, hit.row, hit.col);
    if (!detail) return;
    const nextVal = replaceResultSearchValue(
      detail.text,
      searchQuery(),
      replaceText(),
      searchMode(),
      searchMatchCase(),
    );
    if (nextVal !== detail.text) {
      applyMutationStats(nativeApi.setDatasetCellInput(dsId, hit.row, hit.col, nextVal));
    }
  };

  const replaceAllMatches = () => {
    const dsId = props.result.datasetId;
    if (!canEdit() || dsId == null) return;
    const list = searchMatches();
    if (list.length === 0) return;
    const edits: Array<{ row: number; col: number; text: string }> = [];
    for (const hit of list) {
      const detail = nativeApi.getDatasetCellDetail(dsId, hit.row, hit.col);
      if (!detail) continue;
      const nextVal = replaceResultSearchValue(
        detail.text,
        searchQuery(),
        replaceText(),
        searchMode(),
        searchMatchCase(),
      );
      if (nextVal !== detail.text) {
        edits.push({ row: hit.row, col: hit.col, text: nextVal });
      }
    }
    if (edits.length > 0) {
      applyMutationStats(nativeApi.setDatasetCellsInput(dsId, edits));
    }
  };

  const applyMutationStats = (stats: DatasetMutationSummary) => {
    datasetRev.set(stats.rev);
    rowCount.set(stats.rowCount);
    pendingChangeCount.set(stats.pendingChanges);
  };

  const addNewRow = () => {
    const dsId = props.result.datasetId;
    if (dsId == null) return;
    applyMutationStats(nativeApi.addDatasetRow(dsId));
  };

  const duplicateRowAt = (rowIdx: number) => {
    const dsId = props.result.datasetId;
    if (dsId == null) return;
    applyMutationStats(nativeApi.duplicateDatasetRow(dsId, rowIdx));
  };

  const deleteRowsByIndex = (indices: number[]) => {
    const dsId = props.result.datasetId;
    if (dsId == null || indices.length === 0) return;
    applyMutationStats(nativeApi.deleteDatasetRows(dsId, indices, false));
  };

  const deleteSelectedRows = () => {
    const rowsToDelete = selectedRows();
    if (rowsToDelete.length === 0) return;
    deleteRowsByIndex(rowsToDelete);
  };

  const discardChanges = () => {
    const dsId = props.result.datasetId;
    if (dsId == null) return;
    applyMutationStats(nativeApi.discardDatasetChanges(dsId));
    errorMsg.set(null);
  };

  const openSqlPreview = () => {
    const table = editableTable();
    const dsId = props.result.datasetId;
    if (!table || dsId == null || pendingChangeCount() === 0) return;
    try {
      const stmts = nativeApi.previewDatasetChanges(dsId, props.dialect, previewSchema(), table);
      if (stmts.length === 0) return;
      previewSqlLines.set(stmts);
      previewOpen.set(true);
    } catch (err) {
      errorMsg.set(err instanceof Error ? err.message : String(err));
    }
  };

  const applyChanges = async () => {
    const table = editableTable();
    const dsId = props.result.datasetId;
    if (!table || !props.connectionId || dsId == null || pendingChangeCount() === 0) return;
    let previewStmts: string[] = [];
    try {
      previewStmts = nativeApi.previewDatasetChanges(dsId, props.dialect, previewSchema(), table);
    } catch {
      // Proceed to Safe Mode with empty preview if preview generation fails.
    }
    const allowed = await guardWriteAction({
      connection: getConnectionById(props.connectionId),
      actionLabel: t("safe_mode.action_table_edits", {
        count: pendingChangeCount(),
        table,
      }),
      sqlStatements: previewStmts,
      riskLevel: "dml-write",
      onBlocked: (msg) => errorMsg.set(msg),
    });
    if (!allowed) return;

    applying.set(true);
    errorMsg.set(null);
    const finishActivity = beginConnectionActivity(props.connectionId);
    try {
      await nativeApi.applyDatasetChanges(
        props.connectionId,
        dsId,
        table,
        props.database,
        effectiveSchema(),
      );
      // Sync cleared pending state immediately so a refresh failure cannot replay committed inserts.
      if (props.result.datasetId === dsId) {
        applyMutationStats(nativeApi.datasetStats(dsId));
      }
      previewOpen.set(false);
      await props.onApplied(props.result.statement);
    } catch (err) {
      errorMsg.set(err instanceof Error ? err.message : String(err));
    } finally {
      finishActivity();
      applying.set(false);
    }
  };

  effect(() => {
    props.onEditBridgeChange?.({
      canEdit: canEdit(),
      rowCount: rowCount(),
      pendingChangeCount: pendingChangeCount(),
      selectedRowCount: selectedRows().length,
      applying: applying(),
      addNewRow,
      deleteSelectedRows,
      applyChanges: () => void applyChanges(),
      discardChanges,
      openSqlPreview,
    });
  });

  cleanup(() => {
    props.onEditBridgeChange?.(null);
  });

  return (
    <View class="flex-1 bg-background">
      <If when={props.searchOpen}>
        <QueryResultSearchBar
          columns={props.result.columns}
          selectedColumn={searchColumn()}
          onChangeColumn={(col) => {
            searchColumn.set(col);
            jumpToMatch(0);
          }}
          mode={searchMode()}
          onChangeMode={(mode) => {
            searchMode.set(mode);
            jumpToMatch(0);
          }}
          query={searchQuery()}
          onChangeQuery={(val) => {
            searchQuery.set(val);
            jumpToMatch(0);
          }}
          matchCase={searchMatchCase()}
          onToggleMatchCase={() => {
            searchMatchCase.update((v) => !v);
            jumpToMatch(0);
          }}
          replaceText={replaceText()}
          onChangeReplaceText={(val) => replaceText.set(val)}
          matchCount={searchMatches().length}
          activeMatchIndex={Math.min(activeMatchIdx(), Math.max(0, searchMatches().length - 1))}
          canReplace={canEdit() && !applying()}
          onPrevMatch={() => jumpToMatch(activeMatchIdx() - 1)}
          onNextMatch={() => jumpToMatch(activeMatchIdx() + 1)}
          onReplaceCurrent={replaceCurrentMatch}
          onReplaceAll={replaceAllMatches}
          onDone={props.onCloseSearch}
        />
      </If>

      <If when={errorMsg()}>
        {(err) => (
          <ErrorBanner
            message={err()}
            mono
            class="py-1"
            onDismiss={() => errorMsg.set(null)}
          />
        )}
      </If>

      <DataGrid
        datasetId={props.result.datasetId ?? null}
        datasetRev={datasetRev()}
        rowCount={rowCount()}
        columns={props.result.columns}
        dialect={props.dialect}
        tableName={editableTable() ?? "query_result"}
        connectionName={getConnectionById(props.connectionId)?.name ?? null}
        database={props.database}
        schema={effectiveSchema()}
        editable={canEdit() && !applying()}
        onDatasetMutated={canEdit() ? applyMutationStats : undefined}
        onSelectionChange={(_, multi) => selectedRows.set(multi)}
        onInsertRow={canEdit() ? addNewRow : undefined}
        onDuplicateRow={canEdit() ? duplicateRowAt : undefined}
        onDeleteRows={canEdit() ? deleteRowsByIndex : undefined}
        focusCell={focusCell()}
      />

      <ModalDialog
        open={previewOpen()}
        onClose={() => previewOpen.set(false)}
        title={t("common.preview_sql")}
        size="lg"
        footer={
          <View class="flex-row items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              label={t("common.cancel")}
              onPress={() => previewOpen.set(false)}
            />
            <Button
              variant="primary"
              size="sm"
              busy={applying()}
              label={t("grid.apply_changes")}
              onPress={() => void applyChanges()}
            />
          </View>
        }
      >
        <Scroll class="max-h-72 rounded-md border border-border bg-surface-subtle p-3">
          <Text class="font-mono text-xs text-foreground">
            {previewSqlLines().join("\n")}
          </Text>
        </Scroll>
      </ModalDialog>
    </View>
  );
}
