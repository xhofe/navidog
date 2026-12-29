import { Scroll, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import {
  AutoScrollView,
  Badge,
  Button,
  CopyErrorButton,
  DataGrid,
  DropdownMenu,
  DropdownMenuItem,
  ErrorBanner,
  Icon,
  IconButton,
  LoadingOverlay,
  ModalDialog,
  Separator,
  TextInput,
  type CopyFormat,
} from "../../../components";
import type {
  Dialect,
  QueryResultSet,
  SqlHistoryEntry,
  SqlSnippet,
} from "../../../lib/native";
import { QueryResultEditor, type QueryResultEditBridge } from "./QueryResultEditor";
import { aiStreaming } from "../../../stores/ai";

export interface QueryMessage {
  id: number;
  kind: "info" | "success" | "error";
  text: string;
  failedSql?: string;
  failedConnId?: string | null;
  failedDb?: string | null;
  failedSchema?: string | null;
}

/** Query result set bound to the connection/database context that produced it. */
export interface BoundQueryResult {
  result: QueryResultSet;
  connectionId: string;
  database: string | null;
  schema: string | null;
  dialect: Dialect;
}

export interface QueryBottomPaneProps {
  bottomTab: string;
  onSelectBottomTab: (id: string) => void;
  running: boolean;
  activeResultIndex: number | null;
  results: BoundQueryResult[];
  dialect: Dialect;
  onRefreshResultStatement: (entry: BoundQueryResult, resultIndex: number) => Promise<void>;
  messages: QueryMessage[];
  explainResult: QueryResultSet | null;
  lastElapsedMs: number | null;
  pinnedResult: boolean;
  onTogglePinResult: () => void;
  searchOpen: boolean;
  onToggleSearch: () => void;
  onCloseSearch: () => void;
  onExportResult: (format: CopyFormat) => void;
  history: SqlHistoryEntry[];
  onClearHistory: () => void;
  snippets: SqlSnippet[];
  onInsertSql: (sql: string) => void;
  onRemoveSnippet: (id: string) => void;
  onOpenNewSnippet: () => void;
  snippetDialogOpen: boolean;
  onCloseSnippetDialog: () => void;
  snippetTitle: string;
  onSnippetTitleChange: (v: string) => void;
  snippetTags: string;
  onSnippetTagsChange: (v: string) => void;
  canSaveSnippet: boolean;
  onSaveSnippet: () => void;
  onFixErrorWithAi?: (message: QueryMessage) => void;
}

/**
 * TablePlus-aligned bottom pane for QueryWorkbench:
 * - Clean content surface (Data grid, Message log, Explain plan, History, Snippets)
 * - Single bottom bar: [Data | Message | Explain] + elapsed ms | row count | [Pin] [Search] [Export...]
 */
export function QueryBottomPane(props: QueryBottomPaneProps) {
  const editBridge = signal<QueryResultEditBridge | null>(null);

  const gridResults = () =>
    props.results
      .map((entry, idx) => ({ entry, idx }))
      .filter(({ entry }) => entry.result.columns.length > 0);

  const activeGridEntry = () => {
    if (props.activeResultIndex !== null) {
      const found = props.results[props.activeResultIndex];
      if (found && found.result.columns.length > 0) return found;
    }
    return gridResults()[0]?.entry ?? null;
  };

  const isDataMode = () => props.bottomTab.startsWith("result-") || props.bottomTab === "data";
  const isMessageMode = () => props.bottomTab === "messages";
  const isExplainMode = () => props.bottomTab === "explain";

  const activeElapsedMs = (): number | null => {
    if (isDataMode() && activeGridEntry()) return activeGridEntry()!.result.elapsedMs;
    if (isExplainMode() && props.explainResult) return props.explainResult.elapsedMs;
    return props.lastElapsedMs;
  };

  const activeRowCount = (): number | null => {
    if (isDataMode()) {
      const bridge = editBridge();
      if (bridge && activeGridEntry()) return bridge.rowCount;
      return activeGridEntry()?.result.rowCount ?? null;
    }
    if (isExplainMode() && props.explainResult) return props.explainResult.rowCount;
    return null;
  };

  const canExport = () => {
    if (isExplainMode()) {
      return Boolean(props.explainResult?.datasetId != null && props.explainResult.rowCount > 0);
    }
    const entry = activeGridEntry();
    return Boolean(entry?.result.datasetId != null && entry.result.rowCount > 0);
  };

  const selectDataMode = () => {
    const firstGrid = gridResults()[0];
    if (firstGrid) {
      props.onSelectBottomTab(`result-${firstGrid.idx}`);
    } else {
      props.onSelectBottomTab("data");
    }
  };

  return (
    <View class="flex-1 bg-background">
      {/* Multi-result switcher strip (shown only when >1 result grid exists in Data mode) */}
      <If when={!props.running && isDataMode() && gridResults().length > 1}>
        <View class="h-7 shrink-0 flex-row items-center gap-1 border-b border-hairline bg-surface-subtle/60 px-2.5">
          <Each of={gridResults()} key={(item) => `res-${item.idx}`}>
            {(item) => {
              const tabId = () => `result-${item().idx}`;
              const active = () => props.bottomTab === tabId();
              return (
                <Button
                  size="xs"
                  variant={active() ? "secondary" : "ghost"}
                  label={`${t("query.tab_results", { index: item().idx + 1 })} (${item().entry.result.rowCount})`}
                  class="h-5 px-2"
                  onPress={() => props.onSelectBottomTab(tabId())}
                />
              );
            }}
          </Each>
        </View>
      </If>

      {/* Contextual sub-header when viewing History or Snippets from the options menu */}
      <If when={props.bottomTab === "history" || props.bottomTab === "snippets"}>
        <View class="h-8 shrink-0 flex-row items-center justify-between border-b border-hairline bg-surface-subtle/60 px-2.5">
          <Text class="text-xs font-medium text-foreground">
            {props.bottomTab === "history" ? t("query.tab_history") : t("query.tab_snippets")}
          </Text>
          <View class="flex-row items-center gap-1">
            <If when={props.bottomTab === "history" && props.history.length > 0}>
              <Button
                size="xs"
                variant="ghost"
                label={t("common.clear")}
                onPress={props.onClearHistory}
              />
            </If>
            <If when={props.bottomTab === "snippets"}>
              <Button
                size="xs"
                variant="outline"
                icon="plus"
                label={t("query.new_snippet")}
                onPress={props.onOpenNewSnippet}
              />
            </If>
          </View>
        </View>
      </If>

      {/* Running overlay */}
      <If when={props.running}>
        <LoadingOverlay label={t("app.running")} />
      </If>

      {/* Result Set Grid (editable when single-table SELECT) */}
      <If when={!props.running && isDataMode()}>
        {() => {
          const idx = () => props.activeResultIndex ?? gridResults()[0]?.idx ?? -1;
          const entry = () => (idx() >= 0 ? props.results[idx()] : undefined);
          return (
            <View class="flex-1 bg-background">
              <If
                when={Boolean(entry() && entry()!.result.columns.length > 0)}
                else={
                  <View class="flex-1 items-center justify-center p-6">
                    <Text class="text-xs text-muted-foreground">{t("common.no_results")}</Text>
                  </View>
                }
              >
                <QueryResultEditor
                  result={entry()!.result}
                  connectionId={entry()!.connectionId}
                  database={entry()!.database}
                  schema={entry()!.schema}
                  dialect={entry()!.dialect}
                  searchOpen={props.searchOpen}
                  onCloseSearch={props.onCloseSearch}
                  onApplied={() => props.onRefreshResultStatement(entry()!, idx())}
                  onEditBridgeChange={(bridge) => editBridge.set(bridge)}
                />
              </If>
            </View>
          );
        }}
      </If>

      {/* Messages tab */}
      <If when={!props.running && props.bottomTab === "messages"}>
        <AutoScrollView
          testID="query-messages-scroll"
          class="flex-1"
          contentClass="p-3"
        >
          <If when={props.messages.length === 0}>
            <Text class="text-xs text-muted-foreground">{t("app.ready")}</Text>
          </If>
          <View class="gap-1.5">
            <Each of={props.messages} key={(m) => String(m.id)}>
              {(m) => (
                <View class="flex-row items-start gap-2 rounded border border-border/60 bg-surface-subtle/60 px-2.5 py-1.5">
                  <Icon
                    name={
                      m().kind === "error"
                        ? "alert-triangle"
                        : m().kind === "success"
                          ? "check-circle"
                          : "info"
                    }
                    size={13}
                    tone={
                      m().kind === "error"
                        ? "destructive"
                        : m().kind === "success"
                          ? "success"
                          : "muted-foreground"
                    }
                  />
                  <Text
                    class={`flex-1 font-mono text-xs ${
                      m().kind === "error" ? "text-destructive" : "text-foreground"
                    }`}
                  >
                    {m().text}
                  </Text>
                  <If when={m().kind === "error"}>
                    <View class="flex-row items-center gap-1">
                      <If when={Boolean(props.onFixErrorWithAi && m().failedSql && m().failedConnId)}>
                        <Button
                          testID="query-fix-with-ai"
                          size="xs"
                          variant="outline"
                          icon="sparkles"
                          disabled={aiStreaming()}
                          label={t("ai.fix_with_ai")}
                          onPress={() => props.onFixErrorWithAi?.(m())}
                        />
                      </If>
                      <CopyErrorButton text={m().text} />
                    </View>
                  </If>
                </View>
              )}
            </Each>
          </View>
        </AutoScrollView>
      </If>

      {/* EXPLAIN tab */}
      <If when={!props.running && props.bottomTab === "explain"}>
        <If when={props.explainResult}>
          {(exp) => (
            <DataGrid
              datasetId={exp().datasetId ?? null}
              rowCount={exp().rowCount}
              columns={exp().columns}
              dialect={props.dialect}
              tableName="explain_plan"
            />
          )}
        </If>
        <If when={!props.explainResult}>
          <View class="flex-1 items-center justify-center p-6">
            <Text class="text-xs text-muted-foreground">
              Run {t("query.explain")} to inspect the query execution plan.
            </Text>
          </View>
        </If>
      </If>

      {/* SQL History tab */}
      <If when={props.bottomTab === "history"}>
        <Scroll class="flex-1 p-2">
          <If when={props.history.length === 0}>
            <View class="items-center justify-center p-6">
              <Text class="text-xs text-muted-foreground">{t("query.no_history")}</Text>
            </View>
          </If>
          <View class="gap-1.5">
            <Each of={props.history} key={(h) => h.id}>
              {(entry) => (
                <View class="rounded-md border border-border bg-surface-subtle/50 p-2.5">
                  <View class="mb-1 flex-row items-center justify-between">
                    <View class="flex-row items-center gap-2">
                      <Badge label={entry().dialect.toUpperCase()} tone="neutral" />
                      <Text class="text-[11px] font-medium text-foreground">
                        {entry().connectionName}
                      </Text>
                      <Text class="font-mono text-[11px] text-muted-foreground">
                        {entry().elapsedMs} ms
                      </Text>
                      <If when={entry().error}>
                        <Badge label="ERR" tone="danger" />
                      </If>
                    </View>
                    <Button
                      size="xs"
                      variant="ghost"
                      label={t("query.insert_snippet")}
                      onPress={() => props.onInsertSql(entry().sql)}
                    />
                  </View>
                  <Text class="font-mono text-xs text-foreground">{entry().sql}</Text>
                  <If when={entry().error}>
                    {(err) => (
                      <ErrorBanner message={err()} variant="inline" mono class="mt-1" />
                    )}
                  </If>
                </View>
              )}
            </Each>
          </View>
        </Scroll>
      </If>

      {/* Snippets tab */}
      <If when={props.bottomTab === "snippets"}>
        <Scroll class="flex-1 p-2">
          <If when={props.snippets.length === 0}>
            <View class="items-center justify-center p-6">
              <Text class="text-xs text-muted-foreground">{t("common.no_results")}</Text>
            </View>
          </If>
          <View class="gap-1.5">
            <Each of={props.snippets} key={(s: SqlSnippet) => s.id}>
              {(sn) => (
                <View class="rounded-md border border-border bg-surface-subtle/50 p-2.5">
                  <View class="mb-1 flex-row items-center justify-between">
                    <View class="flex-row items-center gap-1.5">
                      <Text class="text-xs font-semibold text-foreground">{sn().title}</Text>
                      <If when={sn().dialect}>
                        {(d) => <Badge label={d().toUpperCase()} tone="primary" />}
                      </If>
                    </View>
                    <View class="flex-row items-center gap-1">
                      <Button
                        size="xs"
                        variant="outline"
                        label={t("query.insert_snippet")}
                        onPress={() => props.onInsertSql(sn().body)}
                      />
                      <IconButton
                        icon="trash"
                        size="xs"
                        accessibilityLabel={t("common.delete")}
                        onPress={() => props.onRemoveSnippet(sn().id)}
                      />
                    </View>
                  </View>
                  <Text class="font-mono text-xs text-muted-foreground">{sn().body}</Text>
                </View>
              )}
            </Each>
          </View>
        </Scroll>
      </If>

      {/* TablePlus-aligned bottom bar (Image #5): [Data | Message | Explain] + ms | row count | [Pin] [Search] [Export...] */}
      <View
        testID="query-bottom-bar"
        class="h-9 shrink-0 flex-row items-center justify-between gap-2 border-t border-hairline bg-background px-2.5"
      >
        {/* Left: segmented switch + elapsed ms + contextual inline edit actions */}
        <View class="shrink-0 flex-row items-center gap-2">
          <View
            testID="query-view-mode-switch"
            class="flex-row items-center rounded-[6px] bg-foreground/[0.06] p-0.5"
            style={{ borderCurve: "continuous" }}
          >
            <Button
              testID="query-mode-data-btn"
              size="xs"
              variant={isDataMode() ? "primary" : "ghost"}
              label={t("query.tab_data")}
              class="h-[22px] rounded-[5px] px-2.5"
              onPress={selectDataMode}
            />
            <View
              class={`h-3 w-px ${!isDataMode() && !isMessageMode() ? "bg-border/70" : "bg-transparent"}`}
            />
            <Button
              testID="query-mode-message-btn"
              size="xs"
              variant={isMessageMode() ? "primary" : "ghost"}
              label={t("query.tab_message")}
              class="h-[22px] rounded-[5px] px-2.5"
              onPress={() => props.onSelectBottomTab("messages")}
            />
            <View
              class={`h-3 w-px ${!isMessageMode() && !isExplainMode() ? "bg-border/70" : "bg-transparent"}`}
            />
            <Button
              testID="query-mode-explain-btn"
              size="xs"
              variant={isExplainMode() ? "primary" : "ghost"}
              label={t("query.tab_explain")}
              class="h-[22px] rounded-[5px] px-2.5"
              onPress={() => props.onSelectBottomTab("explain")}
            />
          </View>

          <If when={activeElapsedMs() !== null}>
            <Text
              class="font-mono text-[11px] text-muted-foreground"
              style={{ fontVariant: ["tabular-nums"] }}
            >
              {activeElapsedMs()} ms
            </Text>
          </If>

          {/* Compact inline edit actions for single-table editable SELECT results */}
          <If when={isDataMode() && Boolean(editBridge()?.canEdit && activeGridEntry())}>
            {() => {
              const bridge = () => editBridge()!;
              return (
                <View class="flex-row items-center gap-0.5">
                  <Separator vertical class="mx-1 h-3.5" />
                  <IconButton
                    icon="plus"
                    size="xs"
                    accessibilityLabel={t("grid.add_row")}
                    tooltip={t("grid.add_row")}
                    onPress={() => bridge().addNewRow()}
                  />
                  <If when={bridge().selectedRowCount > 0}>
                    <IconButton
                      icon="trash"
                      size="xs"
                      accessibilityLabel={t("grid.delete_rows")}
                      tooltip={t("grid.delete_rows")}
                      onPress={() => bridge().deleteSelectedRows()}
                    />
                  </If>
                  <If when={bridge().pendingChangeCount > 0}>
                    <IconButton
                      icon="check"
                      size="xs"
                      disabled={bridge().applying}
                      accessibilityLabel={t("grid.apply_changes")}
                      tooltip={t("grid.apply_changes")}
                      onPress={() => bridge().applyChanges()}
                    />
                    <IconButton
                      icon="x"
                      size="xs"
                      disabled={bridge().applying}
                      accessibilityLabel={t("grid.discard_changes")}
                      tooltip={t("grid.discard_changes")}
                      onPress={() => bridge().discardChanges()}
                    />
                    <Button
                      size="xs"
                      variant="ghost"
                      label={`${t("common.preview_sql")} (${bridge().pendingChangeCount})`}
                      onPress={() => bridge().openSqlPreview()}
                    />
                  </If>
                </View>
              );
            }}
          </If>
        </View>

        {/* Center: row count */}
        <Text
          testID="query-bottom-row-count"
          class="min-w-0 flex-1 truncate text-center font-mono text-[11px] text-muted-foreground"
          style={{ fontVariant: ["tabular-nums"] }}
        >
          {activeRowCount() !== null
            ? t("query.rows_count", { count: activeRowCount()! })
            : ""}
        </Text>

        {/* Right: Pin, Search toggle, Export... */}
        <View class="shrink-0 flex-row items-center gap-1.5">
          <IconButton
            testID="query-pin-result-btn"
            icon="pin"
            size="xs"
            active={props.pinnedResult}
            accessibilityLabel={t("query.pin_result")}
            tooltip={t("query.pin_result")}
            onPress={props.onTogglePinResult}
          />
          <IconButton
            testID="query-search-toggle-btn"
            icon="search"
            size="xs"
            variant={props.searchOpen ? "primary" : "ghost"}
            active={props.searchOpen}
            accessibilityLabel={t("query.search_results")}
            tooltip={t("query.search_results")}
            onPress={props.onToggleSearch}
          />
          <DropdownMenu
            placement="top"
            align="end"
            trigger={
              <Button
                testID="query-export-btn"
                size="xs"
                variant="soft"
                disabled={!canExport()}
                label={t("query.export_ellipsis")}
              />
            }
          >
            <DropdownMenuItem
              label={t("grid.export_csv")}
              onSelect={() => props.onExportResult("csv")}
            />
            <DropdownMenuItem
              label={t("grid.export_json")}
              onSelect={() => props.onExportResult("json")}
            />
            <DropdownMenuItem
              label={t("grid.export_sql")}
              onSelect={() => props.onExportResult("insert")}
            />
            <DropdownMenuItem
              label={t("grid.export_tsv")}
              onSelect={() => props.onExportResult("tsv")}
            />
          </DropdownMenu>
        </View>
      </View>

      {/* Save Snippet Modal */}
      <ModalDialog
        open={props.snippetDialogOpen}
        onClose={props.onCloseSnippetDialog}
        title={t("query.new_snippet")}
        size="sm"
        footer={
          <View class="flex-row justify-end gap-2">
            <Button variant="ghost" label={t("common.cancel")} onPress={props.onCloseSnippetDialog} />
            <Button
              variant="primary"
              label={t("common.save")}
              disabled={!props.canSaveSnippet}
              onPress={props.onSaveSnippet}
            />
          </View>
        }
      >
        <View class="gap-3">
          <View class="gap-1">
            <Text class="text-xs font-medium text-foreground">{t("common.name")}</Text>
            <TextInput
              value={props.snippetTitle}
              onChange={props.onSnippetTitleChange}
              placeholder="e.g. Active Users Count"
              autoFocus
            />
          </View>
          <View class="gap-1">
            <Text class="text-xs font-medium text-foreground">Tags (comma separated)</Text>
            <TextInput
              value={props.snippetTags}
              onChange={props.onSnippetTagsChange}
              placeholder="analytics, users"
            />
          </View>
        </View>
      </ModalDialog>
    </View>
  );
}
