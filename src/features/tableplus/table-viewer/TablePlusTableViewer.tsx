import { effect, Scroll, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import {
  AppTooltip,
  Button,
  Checkbox,
  DataGrid,
  ErrorBanner,
  Icon,
  Popover,
  SearchInput,
} from "../../../components";
import { nativeApi, type TableDraft, type TableMetadata } from "../../../lib/native";
import { clearTabStagedChanges, setTabStagedChanges } from "../../../stores/activeChanges";
import { clearDetailsContextForTab, setDetailsContext } from "../../../stores/detailsContext";
import { isWorkspaceTabVisible, type WorkspaceTab } from "../../../stores/workspace";
import {
  TableDesigner,
  type DesignerSection,
  type EmbeddedDesignerHandle,
} from "../../shared/designer/TableDesigner";
import { TableDdlPopover, TableTriggersPopover } from "../../shared/designer/TablePopovers";
import { TableDialogs } from "../../shared/table-viewer/TableDialogs";
import { TableFilterBar } from "../../shared/table-viewer/TableFilterBar";
import { useTableViewerController } from "../../shared/table-viewer/useTableViewerController";
import {
  TableBottomBar,
  type IndexSubMode,
  type TableViewMode,
} from "./TablePlusTableBottomBar";

/**
 * TablePlus-style table & view data browser powered by the shared TableViewer controller,
 * adding embedded Structure/Index designer modes and bottom-bar columns/DDL popovers.
 */
export function TableViewer(props: { tab: WorkspaceTab; windowId?: string }) {
  const windowId = props.windowId ?? "main";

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
  const columnSearch = signal("");

  const ctrl = useTableViewerController({
    tab: props.tab,
    persistHiddenColumns: true,
    extraDirty: () => designerState().hasChanges,
    onBeforeSaveOrApply: () => {
      if (viewMode() !== "data" && !ctrl.isView()) {
        void designerHandle?.apply();
        return true;
      }
      return false;
    },
    onBeforeUndo: () => {
      if (viewMode() !== "data" && !ctrl.isView()) {
        designerHandle?.undo();
        return true;
      }
      return false;
    },
    onCleanup: () => {
      clearTabStagedChanges(props.tab.id);
    },
    openSqlQueryTitle: () => t("query.tab_title"),
    openSqlQueryExtra: { isDefaultQuery: false, dirty: false },
  });

  const embeddedDesignerSection = (): DesignerSection => {
    if (viewMode() === "index") {
      return indexSubMode() === "checks" ? "checks" : "indexes";
    }
    return "columns";
  };

  const designerMounted = signal(false);
  effect(() => {
    if (viewMode() !== "data" && !ctrl.isView() && !designerMounted()) {
      designerMounted.set(true);
    }
  });

  effect(() => {
    const visible = isWorkspaceTabVisible(props.tab.id);
    if (!visible) {
      clearDetailsContextForTab(props.tab.id, windowId);
      return;
    }
    if (viewMode() !== "data" && !ctrl.isView()) return;
    const ds = ctrl.pageData();
    const rowIdx = activeRowIndex();
    if (!ds || rowIdx == null || rowIdx < 0 || rowIdx >= ctrl.currentRowCount()) return;
    setDetailsContext(
      {
        kind: "data-row",
        tabId: props.tab.id,
        connectionId: props.tab.connectionId,
        database: props.tab.database ?? ctrl.conn()?.database ?? null,
        schema: props.tab.schema ?? null,
        tableName: ctrl.tableName(),
        datasetId: ds.datasetId,
        rowIndex: rowIdx,
        rev: ctrl.datasetRev(),
        editable: ctrl.canEdit() && !ctrl.loading(),
        columns: ds.columns,
        onMutated: ctrl.applyMutationStats,
      },
      windowId,
    );
  });

  effect(() => {
    if (viewMode() !== "data" && !ctrl.isView()) return;
    const c = ctrl.conn();
    const dsId = ctrl.pageData()?.datasetId;
    const count = ctrl.pendingChangeCount();
    const isApplying = ctrl.applying();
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
            ctrl.tableName(),
          );
        } catch {
          return [];
        }
      },
      discard: ctrl.discardChanges,
      undo: ctrl.undoDataChange,
      commit: () => ctrl.applyStagedChanges(),
    });
  });

  const filteredPickerColumns = () => {
    const q = columnSearch().trim().toLowerCase();
    if (!q) return ctrl.allColumns();
    return ctrl
      .allColumns()
      .filter(
        (c) => c.name.toLowerCase().includes(q) || c.dataType.toLowerCase().includes(q),
      );
  };

  return (
    <View class="min-w-0 flex-1 bg-background" testID="table-viewer">
      <If when={designerMounted() && !ctrl.isView()}>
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
              if (ctrl.pendingChangeCount() === 0) {
                void ctrl.loadPage();
              } else {
                ctrl.markNeedsLoad();
              }
            }}
          />
        </View>
      </If>

      <If when={viewMode() === "data" || ctrl.isView()}>
        <TableFilterBar
          open={ctrl.filterOpen()}
          rows={ctrl.filterRows()}
          activeRowId={ctrl.activeFilterRowId()}
          openPopup={ctrl.openFilterPopup()}
          combinator={ctrl.filterCombinator()}
          columns={ctrl.pageData()?.columns ?? []}
          canExport={ctrl.pageData()?.datasetId != null && ctrl.currentRowCount() > 0}
          exportScopeHint={ctrl.exportScopeHint()}
          onActiveRowChange={(id) => ctrl.activeFilterRowId.set(id)}
          onOpenPopupChange={(popup) => ctrl.openFilterPopup.set(popup)}
          onRegisterInputRef={ctrl.registerFilterInputRef}
          onUpdateRow={ctrl.updateFilterRow}
          onInsertRowAfter={(afterId) => ctrl.handleInsertFilterRow(afterId)}
          onRemoveRow={(rowId) => ctrl.handleRemoveFilterRow(rowId)}
          onApplyRow={ctrl.applySingleFilterRow}
          onApplyAll={() => ctrl.applyAllFilters()}
          onClear={ctrl.clearFilters}
          onCombinatorChange={(next, applyNow) => {
            ctrl.filterCombinator.set(next);
            if (applyNow) ctrl.applyAllFilters(next);
          }}
          onSetAllEnabled={ctrl.setAllFiltersEnabled}
          onHide={() => ctrl.filterOpen.set(false)}
          onExport={(fmt) => void ctrl.exportFilteredRows(fmt)}
          onOpenSqlPreview={() => ctrl.sqlPreviewOpen.set(true)}
        />

        {/* Warnings / Errors */}
        <If when={!ctrl.isView() && ctrl.pageData() && !ctrl.hasPrimaryKey()}>
          <View class="flex-row items-center gap-1.5 border-b border-warning/30 bg-warning/10 px-3 py-1">
            <Icon name="alert-triangle" size={12} tone="warning" />
            <Text class="text-[11px] text-warning">{t("grid.no_primary_key_warning")}</Text>
          </View>
        </If>
        <If when={ctrl.errorMsg()}>
          {(err) => (
            <ErrorBanner message={err()} mono onDismiss={() => ctrl.errorMsg.set(null)} />
          )}
        </If>

        {/* Pure-Rust DataGrid backed directly by the in-process Rust GridDataset */}
        <DataGrid
          datasetId={ctrl.pageData()?.datasetId ?? null}
          datasetRev={ctrl.datasetRev()}
          rowCount={ctrl.currentRowCount()}
          columns={ctrl.pageData()?.columns ?? []}
          dialect={ctrl.conn()?.dialect}
          tableName={ctrl.tableName()}
          connectionName={ctrl.conn()?.name ?? null}
          database={props.tab.database ?? ctrl.conn()?.database ?? null}
          schema={props.tab.schema ?? null}
          sorts={ctrl.sorts()}
          onSortsChange={(next) => {
            ctrl.page.set(1);
            ctrl.sorts.set(next);
          }}
          hiddenColumns={ctrl.hiddenColumns()}
          onHiddenColumnsChange={(next) => ctrl.setHiddenColumns(next)}
          editable={ctrl.canEdit() && !ctrl.loading()}
          loading={false}
          onDatasetMutated={ctrl.applyMutationStats}
          onSelectionChange={(sel, multi) => {
            ctrl.selectedRows.set(multi);
            const picked =
              multi.length > 0
                ? multi[multi.length - 1]
                : sel && "row" in sel && typeof sel.row === "number"
                  ? sel.row
                  : null;
            activeRowIndex.set(picked);
          }}
          onInspectCell={ctrl.openValueDrawer}
          onInsertRow={ctrl.canEdit() ? ctrl.addNewRow : undefined}
          onDuplicateRow={ctrl.canEdit() ? ctrl.duplicateRowAt : undefined}
          onDeleteRows={ctrl.canEdit() ? ctrl.deleteRowsByIndex : undefined}
        />
      </If>

      <TableBottomBar
        isView={ctrl.isView()}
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
        readOnly={ctrl.isReadOnlyConn()}
        loading={ctrl.loading()}
        applying={ctrl.applying()}
        filterOpen={ctrl.filterOpen()}
        appliedFilterCount={ctrl.appliedFilters().length}
        onToggleFilter={ctrl.toggleFilterBar}
        triggersSlot={
          <TableTriggersPopover
            open={triggersPopoverOpen()}
            onOpenChange={(open) => {
              if (open) ddlPopoverOpen.set(false);
              triggersPopoverOpen.set(open);
            }}
            dialect={ctrl.conn()?.dialect ?? "sqlite"}
            tableName={designerState().draft?.name ?? ctrl.tableName()}
            triggers={designerState().draft?.triggers ?? []}
            readOnly={ctrl.isReadOnlyConn()}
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
            database={props.tab.database ?? ctrl.conn()?.database ?? null}
            schema={props.tab.schema ?? null}
            tableName={designerState().draft?.name ?? ctrl.tableName()}
            dialect={ctrl.conn()?.dialect ?? "sqlite"}
            draft={designerState().draft}
            metadata={designerState().metadata}
            hasPendingChanges={designerState().hasChanges}
            estimatedRows={ctrl.totalRows()}
          />
        }
        columnsPickerSlot={
          ctrl.allColumns().length > 0 ? (
            <Popover
              align="end"
              class="w-72 p-2"
              trigger={
                <Button
                  testID="table-columns-picker-btn"
                  size="xs"
                  variant={ctrl.hiddenColumns().size > 0 ? "primary" : "soft"}
                  icon="columns"
                  label={
                    ctrl.hiddenColumns().size > 0
                      ? `${t("grid.columns_short")} (${ctrl.visibleColumnCount()}/${ctrl.allColumns().length})`
                      : t("grid.columns_short")
                  }
                  onPress={() => {}}
                />
              }
            >
              <View class="gap-1.5">
                <View class="flex-row items-center justify-between border-b border-hairline pb-1.5">
                  <Text class="text-xs font-semibold text-foreground">
                    {t("grid.columns_picker")} ({ctrl.visibleColumnCount()}/{ctrl.allColumns().length})
                  </Text>
                  <View class="flex-row items-center gap-0.5">
                    <Button
                      size="xs"
                      variant="ghost"
                      label={t("grid.invert_columns")}
                      disabled={ctrl.allColumns().length <= 1}
                      onPress={ctrl.invertColumnVisibility}
                    />
                    <Button
                      size="xs"
                      variant="ghost"
                      label={t("grid.show_all_columns")}
                      disabled={ctrl.hiddenColumns().size === 0}
                      onPress={() => ctrl.setHiddenColumns(new Set())}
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
                        const visible = () => !ctrl.hiddenColumns().has(col().name);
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
                              disabled={visible() && ctrl.visibleColumnCount() <= 1}
                              label={col().name}
                              onChange={(checked) => ctrl.toggleColumnVisibility(col().name, checked)}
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
        page={ctrl.page()}
        pageSize={ctrl.pageSize()}
        fromRow={ctrl.fromRow()}
        toRow={ctrl.toRow()}
        totalRows={ctrl.totalRows()}
        hasNextPage={ctrl.hasNextPage()}
        onAddRow={ctrl.addNewRow}
        onAddColumn={() => designerHandle?.addColumn()}
        onAddIndex={() => designerHandle?.addIndex()}
        onPrevPage={() => ctrl.page.update((p) => Math.max(1, p - 1))}
        onNextPage={() => ctrl.page.update((p) => p + 1)}
        onPageSizeChange={(size) => {
          ctrl.page.set(1);
          ctrl.pageSize.set(size);
        }}
      />

      <TableDialogs
        previewOpen={ctrl.previewOpen()}
        onClosePreview={() => ctrl.previewOpen.set(false)}
        previewSqlLines={ctrl.previewSqlLines()}
        applying={ctrl.applying()}
        onApplyStaged={() => void ctrl.applyStagedChanges()}
        sqlPreviewOpen={ctrl.sqlPreviewOpen()}
        onCloseSqlPreview={() => ctrl.sqlPreviewOpen.set(false)}
        sqlPreviewText={ctrl.liveSqlPreview()}
        onCopySqlPreview={ctrl.copySqlPreview}
        onOpenSqlInQuery={ctrl.openSqlInQueryTab}
        drawerOpen={ctrl.drawerCell() !== null}
        onCloseDrawer={() => ctrl.drawerCell.set(null)}
        drawerTitle={ctrl.drawerTitle()}
        drawerFormat={ctrl.drawerFormat()}
        onChangeDrawerFormat={ctrl.changeDrawerFormat}
        drawerText={ctrl.drawerText()}
        drawerHexText={ctrl.drawerHexText()}
        onChangeDrawerText={ctrl.changeDrawerText}
        canEdit={ctrl.canEdit() && ctrl.drawerRawBytes() === null}
        onSetDrawerNull={ctrl.setDrawerNull}
        onSaveDrawer={ctrl.saveDrawerValue}
      />
    </View>
  );
}
