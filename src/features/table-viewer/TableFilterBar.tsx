import { Text, View, type InputRef } from "nsh";
import { t } from "nsh/i18n";
import {
  Button,
  Checkbox,
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuSeparator,
  IconButton,
  Select,
  TextInput,
  type CopyFormat,
  type SelectOption,
} from "../../components";
import type { ResultColumn } from "../../lib/native";
import { shortcutLabel } from "../../lib/shortcuts";
import {
  isRawSqlRow,
  isUnaryOperator,
  RAW_SQL_COLUMN,
  TABLEPLUS_OPERATORS,
  type ColumnFilterOperator,
  type FilterRowDraft,
} from "./filterModel";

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
  onRegisterInputRef: (rowId: string, ref: InputRef | null) => void;
  onUpdateRow: (rowId: string, patch: Partial<FilterRowDraft>) => void;
  onInsertRowAfter: (afterId: string) => void;
  onRemoveRow: (rowId: string) => void;
  onApplyRow: (rowId: string) => void;
  onApplyAll: () => void;
  onClear: () => void;
  onCombinatorChange: (combinator: "and" | "or", applyNow: boolean) => void;
  onSetAllEnabled: (enabled: boolean) => void;
  onHide: () => void;
  onExport: (format: CopyFormat) => void;
  onOpenSqlPreview: () => void;
}

/**
 * TablePlus-aligned multi-row table filter panel with row-level Raw SQL mode,
 * per-row enable/apply/remove/insert controls, keyboard shortcut legend,
 * Export / SQL actions, and Apply All (AND/OR) split button.
 */
export function TableFilterBar(props: TableFilterBarProps) {
  const columnOptions = (): SelectOption[] => [
    { value: RAW_SQL_COLUMN, label: t("grid.filter_raw_sql") },
    ...props.columns.map((col) => ({ value: col.name, label: col.name })),
  ];

  const operatorOptions = (): SelectOption[] =>
    TABLEPLUS_OPERATORS.map((op) => ({ value: op.value, label: op.label }));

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
              const showValueInput = () => rawMode() || !isUnaryOperator(row().operator);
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
                      value={row().column || null}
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
                      onChange={(col) => {
                        props.onActiveRowChange(row().id);
                        props.onOpenPopupChange(null);
                        if (col != null) {
                          props.onUpdateRow(row().id, { column: col });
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

                  <If when={showValueInput()}>
                    <View class={`min-w-0 flex-1 ${row().enabled ? "" : "opacity-55"}`}>
                      <TextInput
                        testID={`filter-row-value-${idx()}`}
                        ref={(node) => props.onRegisterInputRef(row().id, node)}
                        size="xs"
                        value={row().value}
                        onFocus={() => props.onActiveRowChange(row().id)}
                        onChange={(val) => {
                          props.onActiveRowChange(row().id);
                          props.onUpdateRow(row().id, { value: val });
                        }}
                        onSubmit={() => props.onApplyRow(row().id)}
                        placeholder={valuePlaceholder(row())}
                        monospace={rawMode()}
                        accessibilityLabel={valuePlaceholder(row())}
                        class="w-full"
                      />
                    </View>
                  </If>

                  <If when={!showValueInput()}>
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
