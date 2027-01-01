import { Scroll, Text, View } from "nsh";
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
} from "../../../components";
import { clearDetailsContextForTab, setDetailsContext } from "../../../stores/detailsContext";
import { openWorkspaceTab, type WorkspaceTab } from "../../../stores/workspace";
import { TableDialogs } from "../../shared/table-viewer/TableDialogs";
import { TableFilterBar } from "../../shared/table-viewer/TableFilterBar";
import { useTableViewerController } from "../../shared/table-viewer/useTableViewerController";
import { GridToolbar } from "./GridToolbar";
import { NavicatTableBottomBar } from "./NavicatTableBottomBar";

/**
 * Navicat-style table & view data browser powered by the shared TableViewer controller.
 */
export function NavicatTableViewer(props: { tab: WorkspaceTab }) {
  const ctrl = useTableViewerController({
    tab: props.tab,
  });

  return (
    <View class="min-w-0 flex-1 bg-background" testID="table-viewer">
      {/* Compact top bar: table identity, columns picker, filter toggle, design table, loading state */}
      <View class="flex-row items-center justify-between gap-2 border-b border-hairline bg-surface-subtle px-3 py-1.5">
        <View class="flex-row items-center gap-1.5">
          <Icon name={ctrl.isView() ? "eye" : "table"} size={14} tone="primary" />
          <Text class="text-xs font-semibold text-foreground">{ctrl.tableName()}</Text>
          <If when={props.tab.schema}>
            {(s) => <Badge label={s()} tone="neutral" />}
          </If>
          <If when={ctrl.applying()}>
            <LoadingIndicator label={t("app.saving")} class="ml-1" />
          </If>
        </View>

        <View class="flex-row items-center gap-1.5">
          <If when={ctrl.allColumns().length > 0}>
            <Popover
              align="end"
              class="w-60 p-2"
              trigger={
                <Button
                  size="xs"
                  variant={ctrl.hiddenColumns().size > 0 ? "secondary" : "ghost"}
                  icon="columns"
                  label={
                    ctrl.hiddenColumns().size > 0
                      ? `${t("grid.columns_picker")} (${ctrl.visibleColumnCount()}/${ctrl.allColumns().length})`
                      : t("grid.columns_picker")
                  }
                  onPress={() => {}}
                />
              }
            >
              <View class="gap-1.5">
                <View class="flex-row items-center justify-between border-b border-hairline pb-1.5">
                  <Text class="text-xs font-semibold text-foreground">
                    {t("grid.columns_picker")}
                  </Text>
                  <Button
                    size="xs"
                    variant="ghost"
                    label={t("grid.show_all_columns")}
                    disabled={ctrl.hiddenColumns().size === 0}
                    onPress={() => ctrl.setHiddenColumns(new Set())}
                  />
                </View>
                <Scroll class="max-h-64">
                  <View class="gap-1 py-0.5">
                    <Each of={ctrl.allColumns()} key={(c) => c.name}>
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
          </If>
          <Button
            testID="table-filter-toggle-btn"
            size="xs"
            variant={ctrl.filterOpen() || ctrl.appliedFilters().length > 0 ? "secondary" : "ghost"}
            icon="filter"
            label={
              ctrl.appliedFilters().length > 0
                ? `${t("grid.filter")} (${ctrl.appliedFilters().length})`
                : t("grid.filter")
            }
            onPress={ctrl.toggleFilterBar}
          />
          <If when={!ctrl.isView()}>
            <Button
              size="xs"
              variant="outline"
              icon="wrench"
              label={t("navigator.action_design_table")}
              onPress={() =>
                openWorkspaceTab({
                  id: `designer:${props.tab.connectionId}:${props.tab.database ?? ""}:${props.tab.schema ?? ""}:${ctrl.tableName()}`,
                  kind: "table-designer",
                  title: t("designer.table_title_edit", { name: ctrl.tableName() }),
                  connectionId: props.tab.connectionId,
                  database: props.tab.database,
                  schema: props.tab.schema,
                  objectName: ctrl.tableName(),
                  objectKind: "table",
                })
              }
            />
          </If>
        </View>
      </View>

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
          const dsId = ctrl.pageData()?.datasetId;
          const row = sel?.row ?? (multi.length === 1 ? multi[0] : null);
          if (dsId != null && row != null && ctrl.pageData()) {
            setDetailsContext({
              kind: "data-row",
              tabId: props.tab.id,
              connectionId: props.tab.connectionId,
              database: props.tab.database ?? ctrl.conn()?.database ?? null,
              schema: props.tab.schema ?? null,
              tableName: ctrl.tableName(),
              datasetId: dsId,
              rev: ctrl.datasetRev(),
              rowIndex: row,
              columns: ctrl.pageData()!.columns,
              editable: ctrl.canEdit() && !ctrl.loading(),
              onMutated: ctrl.applyMutationStats,
            });
          } else {
            clearDetailsContextForTab(props.tab.id);
          }
        }}
        onInspectCell={ctrl.openValueDrawer}
        onInsertRow={ctrl.canEdit() ? ctrl.addNewRow : undefined}
        onDuplicateRow={ctrl.canEdit() ? ctrl.duplicateRowAt : undefined}
        onDeleteRows={ctrl.canEdit() ? ctrl.deleteRowsByIndex : undefined}
        renderToolbar={(ctx) => <GridToolbar {...ctx} />}
      />

      <NavicatTableBottomBar
        isView={ctrl.isView()}
        selectedRowCount={ctrl.selectedRows().length}
        pendingChangeCount={ctrl.pendingChangeCount()}
        loading={ctrl.loading()}
        applying={ctrl.applying()}
        liveSqlPreview={ctrl.liveSqlPreview()}
        page={ctrl.page()}
        pageSize={ctrl.pageSize()}
        fromRow={ctrl.fromRow()}
        toRow={ctrl.toRow()}
        totalRows={ctrl.totalRows()}
        hasNextPage={ctrl.hasNextPage()}
        elapsedMs={ctrl.pageData()?.elapsedMs ?? null}
        onAddRow={ctrl.addNewRow}
        onDeleteSelected={ctrl.deleteSelectedRows}
        onApplyChanges={() => void ctrl.applyStagedChanges()}
        onDiscardChanges={ctrl.discardChanges}
        onPreviewSql={ctrl.openSqlPreview}
        onRefresh={() => void ctrl.loadPage()}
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
