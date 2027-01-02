import { cleanup, Text, View } from "nsh";
import type { EditorCompletionItem, EditorPosition, EditorRef } from "nsh/base";
import { t } from "nsh/i18n";
import {
  Button,
  Checkbox,
  CodeEditor,
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuSeparator,
  IconButton,
  Select,
  TextInput,
  type CopyFormat,
  type SelectOption,
} from "../../../components";
import type { ResultColumn } from "../../../lib/native";
import { shortcutLabel } from "../../../lib/shortcuts";
import {
  decodeColumnOption,
  encodeColumnOption,
  encodeRealColumnOption,
  isRawSqlRow,
  isUnaryOperator,
  RAW_SQL_OPTION_VALUE,
  resolveSingleLineEdit,
  TABLEPLUS_OPERATORS,
  type ColumnFilterOperator,
  type FilterRowDraft,
} from "./filterModel";

const WHERE_KEYWORDS: ReadonlyArray<{
  label: string;
  insertText: string;
  kind: "keyword" | "function";
}> = [
  { label: "AND", insertText: "AND ", kind: "keyword" },
  { label: "OR", insertText: "OR ", kind: "keyword" },
  { label: "NOT", insertText: "NOT ", kind: "keyword" },
  { label: "IN", insertText: "IN ()", kind: "keyword" },
  { label: "IS NULL", insertText: "IS NULL", kind: "keyword" },
  { label: "IS NOT NULL", insertText: "IS NOT NULL", kind: "keyword" },
  { label: "LIKE", insertText: "LIKE ''", kind: "keyword" },
  { label: "ILIKE", insertText: "ILIKE ''", kind: "keyword" },
  { label: "BETWEEN", insertText: "BETWEEN ", kind: "keyword" },
  { label: "TRUE", insertText: "TRUE", kind: "keyword" },
  { label: "FALSE", insertText: "FALSE", kind: "keyword" },
  { label: "NULL", insertText: "NULL", kind: "keyword" },
  { label: "LOWER()", insertText: "LOWER()", kind: "function" },
  { label: "UPPER()", insertText: "UPPER()", kind: "function" },
  { label: "COALESCE()", insertText: "COALESCE()", kind: "function" },
];

function buildWhereCompletions(
  text: string,
  offset: number,
  columns: readonly ResultColumn[],
): EditorCompletionItem[] {
  const before = text.slice(0, offset);
  const match = /[A-Za-z0-9_]*$/.exec(before);
  const prefix = (match?.[0] ?? "").toLowerCase();

  const colItems: EditorCompletionItem[] = columns
    .filter((col) => !prefix || col.name.toLowerCase().includes(prefix))
    .map((col) => ({
      label: col.name,
      insertText: col.name,
      kind: "field",
      detail: col.dataType,
    }));

  const kwItems: EditorCompletionItem[] = WHERE_KEYWORDS.filter(
    (kw) => !prefix || kw.label.toLowerCase().startsWith(prefix),
  ).map((kw) => ({
    label: kw.label,
    insertText: kw.insertText,
    kind: kw.kind,
    detail: kw.kind === "function" ? "SQL fn" : "SQL",
  }));

  return [...colItems, ...kwItems];
}

function offsetToPosition(text: string, offset: number): EditorPosition {
  const lines = text.slice(0, offset).split(/\r\n|\r|\n/);
  return { line: lines.length - 1, column: lines[lines.length - 1]!.length };
}

export interface FocusHandle {
  focus(): void;
}

export interface ActiveFilterPopup {
  rowId: string;
  kind: "column" | "operator";
}

export interface TableFilterBarProps {
  open: boolean;
  rows: FilterRowDraft[];
  activeRowId: string | null;
  openPopup: ActiveFilterPopup | null;
  combinator: "and" | "or";
  columns: ResultColumn[];
  canExport: boolean;
  exportScopeHint?: string | null;
  onActiveRowChange: (rowId: string) => void;
  onOpenPopupChange: (popup: ActiveFilterPopup | null) => void;
  onRegisterInputRef: (rowId: string, ref: FocusHandle | null) => void;
  onUpdateRow: (rowId: string, patch: Partial<FilterRowDraft>) => void;
  onInsertRowAfter: (afterId: string) => void;
  onRemoveRow: (rowId: string) => void;
  onApplyRow: (rowId: string, overrideValue?: string) => void;
  onApplyAll: () => void;
  onClear: () => void;
  onCombinatorChange: (combinator: "and" | "or", applyNow: boolean) => void;
  onSetAllEnabled: (enabled: boolean) => void;
  onHide: () => void;
  onExport: (format: CopyFormat) => void;
  onOpenSqlPreview: () => void;
}

/**
 * TablePlus-aligned multi-row table filter panel with syntax-highlighted Raw SQL
 * autocomplete rows, per-row enable/apply/remove/insert controls, keyboard shortcut
 * legend, Export / SQL actions, and Apply All (AND/OR) split button.
 */
export function TableFilterBar(props: TableFilterBarProps) {
  // Plain JS map (not a signal) to avoid reactive effect cycles on ref registration.
  const editorRefs = new Map<string, EditorRef>();
  cleanup(() => editorRefs.clear());

  const columnOptions = (): SelectOption[] => [
    { value: RAW_SQL_OPTION_VALUE, label: t("grid.filter_raw_sql") },
    ...props.columns.map((col) => ({
      value: encodeRealColumnOption(col.name),
      label: col.name,
    })),
  ];

  const operatorOptions = (): SelectOption[] =>
    TABLEPLUS_OPERATORS.map((op) => ({
      value: op.value,
      label: op.labelKey ? t(op.labelKey) : op.label,
    }));

  const valuePlaceholder = (row: FilterRowDraft): string => {
    if (isRawSqlRow(row)) return t("grid.filter_pattern_placeholder");
    if (row.operator === "in" || row.operator === "notIn") {
      return t("grid.filter_in_placeholder");
    }
    if (row.operator === "between") {
      return t("grid.filter_between_placeholder");
    }
    return t("grid.filter_value_placeholder");
  };

  const shortcutHintLine = () =>
    [
      `${t("grid.filter_hint_show")}: ${shortcutLabel("mod+f")}`,
      `${t("grid.filter_hint_insert")}: ${shortcutLabel("mod+i")}`,
      `${t("grid.filter_hint_remove")}: ${shortcutLabel("mod+shift+i")}`,
      `${t("grid.filter_hint_apply_all")}: ${shortcutLabel("mod+enter")}`,
      `${t("grid.filter_hint_up")}: ${shortcutLabel("mod+up")}`,
      `${t("grid.filter_hint_down")}: ${shortcutLabel("mod+down")}`,
      `${t("grid.filter_hint_columns")}: ${shortcutLabel("mod+left")}`,
      `${t("grid.filter_hint_operators")}: ${shortcutLabel("mod+right")}`,
      `${t("grid.filter_hint_toggle")}: ${shortcutLabel("mod+b")}`,
      `${t("grid.filter_hint_exit")}: ${shortcutLabel("escape")}`,
    ].join("   ");

  const allEnabled = () => props.rows.length > 0 && props.rows.every((r) => r.enabled);

  return (
    <If when={props.open}>
      <View
        testID="table-filter-bar"
        class="gap-1.5 border-b border-hairline bg-surface-subtle/70 px-2.5 py-2"
      >
        {/* Stacked filter condition rows */}
        <View class="gap-1.5">
          <Each of={props.rows} key={(row) => row.id}>
            {(row, idx) => {
              const rawMode = () => isRawSqlRow(row());
              const showColumnValueInput = () => !rawMode() && !isUnaryOperator(row().operator);
              const colPopupOpen = () =>
                props.openPopup?.rowId === row().id && props.openPopup?.kind === "column";
              const opPopupOpen = () =>
                props.openPopup?.rowId === row().id && props.openPopup?.kind === "operator";

              return (
                <View
                  testID={`filter-row-${idx()}`}
                  class="flex-row items-center gap-1.5"
                >
                  <Checkbox
                    testID={`filter-row-toggle-${idx()}`}
                    checked={row().enabled}
                    accessibilityLabel={t("grid.filter_toggle_row")}
                    onChange={(checked) => {
                      props.onActiveRowChange(row().id);
                      props.onUpdateRow(row().id, { enabled: checked });
                    }}
                    class="shrink-0"
                  />

                  <View class={`w-40 shrink-0 ${row().enabled ? "" : "opacity-55"}`}>
                    <Select
                      testID={`filter-row-column-${idx()}`}
                      size="xs"
                      searchable
                      triggerIcon="chevrons-up-down"
                      value={encodeColumnOption(row())}
                      placeholder={t("grid.filter_column_placeholder")}
                      options={columnOptions()}
                      open={colPopupOpen()}
                      onOpenChange={(isOpen) => {
                        if (isOpen) {
                          props.onActiveRowChange(row().id);
                          props.onOpenPopupChange({ rowId: row().id, kind: "column" });
                        } else if (colPopupOpen()) {
                          props.onOpenPopupChange(null);
                        }
                      }}
                      onChange={(encoded) => {
                        props.onActiveRowChange(row().id);
                        props.onOpenPopupChange(null);
                        if (encoded != null) {
                          const decoded = decodeColumnOption(encoded);
                          if (decoded.mode === "rawSql") {
                            props.onUpdateRow(row().id, { mode: "rawSql" });
                          } else {
                            props.onUpdateRow(row().id, {
                              mode: "column",
                              column: decoded.column,
                            });
                          }
                        }
                      }}
                      accessibilityLabel={t("grid.filter_column_placeholder")}
                    />
                  </View>

                  <If when={!rawMode()}>
                    <View class={`w-36 shrink-0 ${row().enabled ? "" : "opacity-55"}`}>
                      <Select
                        testID={`filter-row-operator-${idx()}`}
                        size="xs"
                        triggerIcon="chevrons-up-down"
                        value={row().operator}
                        options={operatorOptions()}
                        open={opPopupOpen()}
                        onOpenChange={(isOpen) => {
                          if (isOpen) {
                            props.onActiveRowChange(row().id);
                            props.onOpenPopupChange({ rowId: row().id, kind: "operator" });
                          } else if (opPopupOpen()) {
                            props.onOpenPopupChange(null);
                          }
                        }}
                        onChange={(op) => {
                          props.onActiveRowChange(row().id);
                          props.onOpenPopupChange(null);
                          if (op) {
                            props.onUpdateRow(row().id, {
                              operator: op as ColumnFilterOperator,
                            });
                          }
                        }}
                        accessibilityLabel={t("grid.filter_operator_placeholder")}
                      />
                    </View>
                  </If>

                  {/* Raw SQL row: single-line SQL CodeEditor with syntax highlighting & autocomplete */}
                  <If when={rawMode()}>
                    <View
                      class={`h-6 min-w-0 flex-1 justify-center overflow-hidden rounded-[7px] border border-border bg-card transition-colors duration-120 focus-within:border-primary ${
                        row().enabled ? "" : "opacity-55"
                      }`}
                      style={{ borderCurve: "continuous" }}
                    >
                      <CodeEditor
                        testID={`filter-row-value-${idx()}`}
                        ref={(node) => {
                          if (node) editorRefs.set(row().id, node);
                          else editorRefs.delete(row().id);
                          props.onRegisterInputRef(row().id, node);
                        }}
                        value={row().value}
                        language="sql"
                        placeholder={t("grid.filter_pattern_placeholder")}
                        lineNumbers={false}
                        folding={false}
                        autoIndent={false}
                        activeLine={false}
                        indentGuides={false}
                        scrollBeyondLastLine={false}
                        minRows={1}
                        maxRows={1}
                        fontSize={12}
                        lineHeight={22}
                        completion
                        completionTriggerCharacters={["."]}
                        accessibilityLabel={t("grid.filter_pattern_placeholder")}
                        class="h-[22px] flex-1 bg-transparent"
                        classes={{ content: "px-2 py-0" }}
                        onFocus={() => props.onActiveRowChange(row().id)}
                        onChange={({ value }) => {
                          props.onActiveRowChange(row().id);
                          // Return with completion closed inserts a line break: take it back, then apply.
                          // `edit` (unlike `setValue`) keeps the caret where it was.
                          const resolved = resolveSingleLineEdit(row().value, value);
                          if (resolved) {
                            editorRefs.get(row().id)?.edit([
                              {
                                range: {
                                  start: offsetToPosition(value, resolved.start),
                                  end: offsetToPosition(value, resolved.end),
                                },
                                text: resolved.replacement,
                              },
                            ]);
                            props.onUpdateRow(row().id, { value: resolved.value });
                            props.onApplyRow(row().id, resolved.value);
                            return;
                          }
                          props.onUpdateRow(row().id, { value });
                        }}
                        onCompletionRequest={(req) => {
                          const ed = editorRefs.get(row().id);
                          if (!ed) return;
                          const items = buildWhereCompletions(
                            row().value,
                            req.offset,
                            props.columns,
                          );
                          ed.presentCompletions(req.id, items, false);
                        }}
                      />
                    </View>
                  </If>

                  {/* Structured column row: TextInput with submitBehavior="submit" to keep focus on Return */}
                  <If when={showColumnValueInput()}>
                    <View class={`min-w-0 flex-1 ${row().enabled ? "" : "opacity-55"}`}>
                      <TextInput
                        testID={`filter-row-value-${idx()}`}
                        ref={(node) => props.onRegisterInputRef(row().id, node)}
                        size="xs"
                        submitBehavior="submit"
                        value={row().value}
                        onFocus={() => props.onActiveRowChange(row().id)}
                        onChange={(val) => {
                          props.onActiveRowChange(row().id);
                          props.onUpdateRow(row().id, { value: val });
                        }}
                        onSubmit={() => props.onApplyRow(row().id)}
                        placeholder={valuePlaceholder(row())}
                        accessibilityLabel={valuePlaceholder(row())}
                        class="w-full"
                      />
                    </View>
                  </If>

                  <If when={!rawMode() && !showColumnValueInput()}>
                    <View class="min-w-0 flex-1" />
                  </If>

                  <View class="shrink-0 flex-row items-center gap-1">
                    <Button
                      testID={`filter-row-apply-${idx()}`}
                      size="xs"
                      variant="secondary"
                      label={t("grid.apply_filter")}
                      onPress={() => {
                        props.onActiveRowChange(row().id);
                        props.onApplyRow(row().id);
                      }}
                    />
                    <IconButton
                      testID={`filter-row-remove-${idx()}`}
                      size="xs"
                      variant="secondary"
                      icon="minus"
                      accessibilityLabel={t("grid.filter_remove_row")}
                      tooltip={t("grid.filter_remove_row")}
                      onPress={() => props.onRemoveRow(row().id)}
                    />
                    <IconButton
                      testID={`filter-row-add-${idx()}`}
                      size="xs"
                      variant="secondary"
                      icon="plus"
                      accessibilityLabel={t("grid.filter_insert_row")}
                      tooltip={t("grid.filter_insert_row")}
                      onPress={() => props.onInsertRowAfter(row().id)}
                    />
                  </View>
                </View>
              );
            }}
          </Each>
        </View>

        {/* Bottom action strip: options, Export, SQL | keyboard hints | Clear, Apply All split */}
        <View class="flex-row items-center justify-between gap-2 pt-0.5">
          <View class="shrink-0 flex-row items-center gap-1.5">
            <DropdownMenu
              align="start"
              trigger={
                <IconButton
                  testID="filter-options-btn"
                  icon="sliders"
                  size="xs"
                  variant="ghost"
                  accessibilityLabel={t("grid.filter_options")}
                  tooltip={t("grid.filter_options")}
                  onPress={() => {}}
                />
              }
            >
              <DropdownMenuItem
                label={t("grid.match_all_and")}
                checked={props.combinator === "and"}
                onSelect={() => props.onCombinatorChange("and", true)}
              />
              <DropdownMenuItem
                label={t("grid.match_any_or")}
                checked={props.combinator === "or"}
                onSelect={() => props.onCombinatorChange("or", true)}
              />
              <DropdownMenuSeparator />
              <DropdownMenuItem
                label={allEnabled() ? t("grid.disable_all_filters") : t("grid.enable_all_filters")}
                onSelect={() => props.onSetAllEnabled(!allEnabled())}
              />
              <DropdownMenuItem
                label={t("grid.hide_filter_bar")}
                shortcut={shortcutLabel("mod+f")}
                onSelect={props.onHide}
              />
            </DropdownMenu>

            <DropdownMenu
              align="start"
              trigger={
                <Button
                  testID="filter-export-btn"
                  size="xs"
                  variant="secondary"
                  disabled={!props.canExport}
                  label={t("grid.export")}
                  onPress={() => {}}
                />
              }
            >
              <If when={Boolean(props.exportScopeHint)}>
                <DropdownMenuItem
                  label={props.exportScopeHint ?? ""}
                  disabled
                  onSelect={() => {}}
                />
                <DropdownMenuSeparator />
              </If>
              <DropdownMenuItem
                label={t("grid.export_csv")}
                onSelect={() => props.onExport("csv")}
              />
              <DropdownMenuItem
                label={t("grid.export_json")}
                onSelect={() => props.onExport("json")}
              />
              <DropdownMenuItem
                label={t("grid.export_sql")}
                onSelect={() => props.onExport("insert")}
              />
              <DropdownMenuItem
                label={t("grid.export_tsv")}
                onSelect={() => props.onExport("tsv")}
              />
            </DropdownMenu>

            <Button
              testID="filter-sql-btn"
              size="xs"
              variant="secondary"
              label={t("grid.filter_sql_button")}
              onPress={props.onOpenSqlPreview}
            />
          </View>

          <Text class="min-w-0 flex-1 truncate px-1 text-center text-[11px] text-muted-foreground">
            {shortcutHintLine()}
          </Text>

          <View class="shrink-0 flex-row items-center gap-1.5">
            <Button
              testID="filter-clear-btn"
              size="xs"
              variant="secondary"
              label={t("grid.clear_filter")}
              onPress={props.onClear}
            />

            <View
              class="h-6 flex-row items-center overflow-hidden rounded-[6px] border border-border/80 bg-card shadow-xs"
              style={{ borderCurve: "continuous" }}
            >
              <Button
                testID="filter-apply-all-btn"
                size="xs"
                variant="ghost"
                label={
                  props.combinator === "or"
                    ? `${t("grid.apply_all")} (OR)`
                    : t("grid.apply_all")
                }
                onPress={props.onApplyAll}
                class="h-6 rounded-none px-2.5"
              />
              <View class="h-3.5 w-px bg-border/80" />
              <DropdownMenu
                align="end"
                trigger={
                  <IconButton
                    testID="filter-combinator-btn"
                    icon="chevron-down"
                    size="xs"
                    variant="ghost"
                    accessibilityLabel={t("grid.filter_combinator")}
                    class="h-6 w-5 rounded-none"
                    onPress={() => {}}
                  />
                }
              >
                <DropdownMenuItem
                  label={t("grid.match_all_and")}
                  checked={props.combinator === "and"}
                  onSelect={() => props.onCombinatorChange("and", true)}
                />
                <DropdownMenuItem
                  label={t("grid.match_any_or")}
                  checked={props.combinator === "or"}
                  onSelect={() => props.onCombinatorChange("or", true)}
                />
              </DropdownMenu>
            </View>
          </View>
        </View>
      </View>
    </If>
  );
}
