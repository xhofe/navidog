import { Text, View } from "nsh";
import { Button as BaseButton } from "nsh/base";
import { t } from "nsh/i18n";
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownSubmenu,
  Icon,
  IconButton,
  Spinner,
} from "../../../components";
import { shortcutLabel } from "../../../lib/shortcuts";
import type {
  QueryDefaultRunMode,
  SqlIndentType,
  SqlIndentWidth,
  SqlIndentWith,
} from "../../../stores/settings";
import { formatRowCountNumber, QUERY_ROW_LIMIT_OPTIONS } from "./querySqlHelpers";

export interface QueryEditorBarProps {
  cursorLine: number;
  cursorColumn: number;
  cursorLocation: number;
  running: boolean;
  hasSql: boolean;
  rowLimit: number | null;
  onChangeRowLimit: (limit: number | null) => void;
  indentWith: SqlIndentWith;
  indentWidth: SqlIndentWidth;
  indentType: SqlIndentType;
  onChangeIndentWith: (val: SqlIndentWith) => void;
  onChangeIndentWidth: (val: SqlIndentWidth) => void;
  onChangeIndentType: (val: SqlIndentType) => void;
  defaultRunMode: QueryDefaultRunMode;
  onChangeDefaultRunMode: (mode: QueryDefaultRunMode) => void;
  autoCommit: boolean;
  inTransaction: boolean;
  txBusy: boolean;
  onToggleAutoCommit: (checked: boolean) => void;
  onTxAction: (action: "begin" | "commit" | "rollback") => void;
  connectionOptions: Array<{ id: string; name: string }>;
  selectedConnectionId: string;
  onSelectConnection: (id: string) => void;
  databaseOptions: string[];
  selectedDatabase: string;
  onSelectDatabase: (db: string) => void;
  onBeautify: () => void;
  onUglify: () => void;
  onRunCurrent: () => void;
  onRunAll: () => void;
  onCancelRun: () => void;
  onExplain: () => void;
  onAddToQueries: () => void;
  onSaveSqlAs: () => void;
  onOpenShortcutsSettings: () => void;
  onOpenHistory: () => void;
  onOpenSnippets: () => void;
  onAiAction: (kind: "explain" | "optimize" | "fix") => void;
  onOpenAiPanel: () => void;
}

const PILL_WRAPPER_CLS =
  "h-[24px] shrink-0 flex-row items-center overflow-hidden rounded-[6px] bg-foreground/[0.06]";
const PILL_MAIN_BTN_CLS =
  "h-full flex-row items-center gap-1 px-2.5 transition-colors duration-120 hover:bg-foreground/[0.07] active:bg-foreground/[0.11] disabled:opacity-45";
const PILL_CHEVRON_BTN_CLS =
  "h-full items-center justify-center px-1.5 transition-colors duration-120 hover:bg-foreground/[0.07] active:bg-foreground/[0.11] disabled:opacity-45";
const PILL_DIVIDER_CLS = "h-3.5 w-px bg-border/80";

/**
 * TablePlus-aligned SQL editor action bar positioned directly between the SQL editor
 * and result area: options + caret position on the left; AI, Row Limit, Beautify split,
 * and Run Current/All split buttons aligned on the right.
 */
export function QueryEditorBar(props: QueryEditorBarProps) {
  const beautifyShortcut = () => shortcutLabel("mod+i");
  const uglifyShortcut = () => shortcutLabel("mod+shift+i");
  const runCurrentShortcut = () =>
    props.defaultRunMode === "all" ? shortcutLabel("mod+shift+enter") : shortcutLabel("mod+enter");
  const runAllShortcut = () =>
    props.defaultRunMode === "all" ? shortcutLabel("mod+enter") : shortcutLabel("mod+shift+enter");
  const saveAsShortcut = () => shortcutLabel("mod+shift+s");

  const rowLimitLabel = () =>
    props.rowLimit == null
      ? t("query.no_limit")
      : t("query.limit_rows", { count: formatRowCountNumber(props.rowLimit) });

  const defaultRunLabel = () =>
    props.defaultRunMode === "all" ? t("query.run_all") : t("query.run_current");
  const defaultRunShortcut = () =>
    props.defaultRunMode === "all" ? runAllShortcut() : runCurrentShortcut();

  return (
    <View
      testID="query-editor-bar"
      class="h-9 shrink-0 flex-row items-center justify-between gap-2 bg-background px-2.5"
    >
      {/* Left: options sliders menu + active TX indicator + live caret coordinates */}
      <View class="min-w-0 flex-1 flex-row items-center gap-2 overflow-hidden">
        <DropdownMenu
          align="start"
          trigger={
            <IconButton
              testID="query-options-btn"
              icon="sliders"
              size="xs"
              accessibilityLabel={t("query.editor_options")}
              tooltip={t("query.editor_options")}
            />
          }
        >
          <DropdownMenuItem
            label={t("query.tx_autocommit")}
            checked={props.autoCommit}
            onSelect={() => props.onToggleAutoCommit(!props.autoCommit)}
          />
          <If when={!props.autoCommit && !props.inTransaction}>
            <DropdownMenuItem
              label={t("query.tx_begin")}
              disabled={props.txBusy}
              onSelect={() => props.onTxAction("begin")}
            />
          </If>
          <If when={!props.autoCommit && props.inTransaction}>
            <DropdownMenuItem
              label={t("query.tx_commit")}
              disabled={props.txBusy}
              onSelect={() => props.onTxAction("commit")}
            />
            <DropdownMenuItem
              label={t("query.tx_rollback")}
              destructive
              disabled={props.txBusy}
              onSelect={() => props.onTxAction("rollback")}
            />
          </If>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            icon="zap"
            label={t("query.explain")}
            disabled={props.running || !props.hasSql}
            onSelect={props.onExplain}
          />
          <DropdownMenuItem
            icon="clock"
            label={t("query.tab_history")}
            onSelect={props.onOpenHistory}
          />
          <DropdownMenuItem
            icon="code"
            label={t("query.tab_snippets")}
            onSelect={props.onOpenSnippets}
          />
          <If when={props.connectionOptions.length > 0}>
            <DropdownMenuSeparator />
            <DropdownSubmenu label={t("connection.name")}>
              {props.connectionOptions.map((conn) => (
                <DropdownMenuItem
                  label={conn.name}
                  checked={conn.id === props.selectedConnectionId}
                  onSelect={() => props.onSelectConnection(conn.id)}
                />
              ))}
            </DropdownSubmenu>
          </If>
          <If when={props.databaseOptions.length > 0}>
            <DropdownSubmenu label={t("connection.database")}>
              {props.databaseOptions.map((db) => (
                <DropdownMenuItem
                  label={db}
                  checked={db === props.selectedDatabase}
                  onSelect={() => props.onSelectDatabase(db)}
                />
              ))}
            </DropdownSubmenu>
          </If>
        </DropdownMenu>

        <If when={!props.autoCommit && props.inTransaction}>
          <View class="shrink-0 flex-row items-center gap-1">
            <Badge label="TX" tone="warning" />
            <Button
              size="xs"
              variant="soft"
              busy={props.txBusy}
              label={t("query.tx_commit")}
              onPress={() => props.onTxAction("commit")}
            />
            <Button
              size="xs"
              variant="ghost"
              busy={props.txBusy}
              label={t("query.tx_rollback")}
              onPress={() => props.onTxAction("rollback")}
            />
          </View>
        </If>

        <Text
          testID="query-cursor-status"
          class="min-w-0 truncate text-[11px] text-muted-foreground"
          style={{ fontVariant: ["tabular-nums"] }}
        >
          {t("query.cursor_status", {
            line: props.cursorLine,
            column: props.cursorColumn,
            location: props.cursorLocation,
          })}
        </Text>
      </View>

      {/* Right: aligned TablePlus-style pill/split controls + retained AI button */}
      <View class="shrink-0 flex-row items-center gap-2">
        {/* AI button */}
        <DropdownMenu
          align="end"
          trigger={
            <BaseButton
              testID="query-ai-menu"
              class="h-[24px] shrink-0 flex-row items-center gap-1 rounded-[6px] bg-foreground/[0.06] px-2.5 transition-colors duration-120 hover:bg-foreground/[0.11] active:bg-foreground/[0.14]"
              style={{ borderCurve: "continuous" }}
            >
              <Icon name="sparkles" size={12} tone="foreground" />
              <Text class="text-xs font-medium text-foreground">{t("ai.tab_label")}</Text>
              <Icon name="chevron-down" size={11} tone="muted-foreground" />
            </BaseButton>
          }
        >
          <DropdownMenuItem
            icon="sparkles"
            label={t("ai.explain_sql")}
            disabled={!props.hasSql}
            onSelect={() => props.onAiAction("explain")}
          />
          <DropdownMenuItem
            icon="zap"
            label={t("ai.optimize_sql")}
            disabled={!props.hasSql}
            onSelect={() => props.onAiAction("optimize")}
          />
          <DropdownMenuItem
            icon="alert-triangle"
            label={t("ai.fix_with_ai")}
            disabled={!props.hasSql}
            onSelect={() => props.onAiAction("fix")}
          />
          <DropdownMenuSeparator />
          <DropdownMenuItem
            icon="sidebar-right"
            label={t("command.cmd_toggle_ai")}
            onSelect={props.onOpenAiPanel}
          />
        </DropdownMenu>

        {/* Row Limit dropdown (Image #6) */}
        <DropdownMenu
          align="end"
          trigger={
            <BaseButton
              testID="query-limit-menu"
              class={PILL_WRAPPER_CLS}
              style={{ borderCurve: "continuous" }}
            >
              <View class="h-full flex-row items-center px-2.5">
                <Text
                  class="text-xs font-medium text-foreground"
                  style={{ fontVariant: ["tabular-nums"] }}
                >
                  {rowLimitLabel()}
                </Text>
              </View>
              <View class={PILL_DIVIDER_CLS} />
              <View class="h-full items-center justify-center px-1.5">
                <Icon name="chevron-down" size={11} tone="muted-foreground" />
              </View>
            </BaseButton>
          }
        >
          <DropdownMenuItem
            label={t("query.no_limit")}
            checked={props.rowLimit === null}
            onSelect={() => props.onChangeRowLimit(null)}
          />
          <DropdownMenuSeparator />
          {QUERY_ROW_LIMIT_OPTIONS.map((count) => (
            <DropdownMenuItem
              label={t("query.limit_rows", { count: formatRowCountNumber(count) })}
              checked={props.rowLimit === count}
              onSelect={() => props.onChangeRowLimit(count)}
            />
          ))}
        </DropdownMenu>

        {/* Beautify split button (Image #7) */}
        <View class={PILL_WRAPPER_CLS} style={{ borderCurve: "continuous" }}>
          <BaseButton
            testID="query-beautify-btn"
            class={PILL_MAIN_BTN_CLS}
            onPress={props.onBeautify}
          >
            <Text class="text-xs font-medium text-foreground">{t("query.beautify")}</Text>
            <Text class="text-[11px] text-muted-foreground">{beautifyShortcut()}</Text>
          </BaseButton>
          <View class={PILL_DIVIDER_CLS} />
          <DropdownMenu
            align="end"
            trigger={
              <BaseButton
                testID="query-beautify-menu"
                accessibilityLabel={t("query.beautify")}
                class={PILL_CHEVRON_BTN_CLS}
              >
                <Icon name="chevron-down" size={11} tone="muted-foreground" />
              </BaseButton>
            }
          >
            <DropdownMenuItem
              label={t("query.uglify")}
              shortcut={uglifyShortcut()}
              onSelect={props.onUglify}
            />
            <DropdownMenuSeparator />
            <DropdownSubmenu label={t("query.indent_with")}>
              <DropdownMenuItem
                label={t("query.indent_tab")}
                checked={props.indentWith === "tab"}
                onSelect={() => props.onChangeIndentWith("tab")}
              />
              <DropdownMenuItem
                label={t("query.indent_spaces")}
                checked={props.indentWith === "spaces"}
                onSelect={() => props.onChangeIndentWith("spaces")}
              />
            </DropdownSubmenu>
            <DropdownSubmenu label={t("query.indent_width")}>
              {([2, 4, 8] as const).map((width) => (
                <DropdownMenuItem
                  label={String(width)}
                  checked={props.indentWidth === width}
                  onSelect={() => props.onChangeIndentWidth(width)}
                />
              ))}
            </DropdownSubmenu>
            <DropdownSubmenu label={t("query.indent_type")}>
              <DropdownMenuItem
                label={t("query.indent_standard")}
                checked={props.indentType === "standard"}
                onSelect={() => props.onChangeIndentType("standard")}
              />
              <DropdownMenuItem
                label={t("query.indent_tabular_left")}
                checked={props.indentType === "tabular-left"}
                onSelect={() => props.onChangeIndentType("tabular-left")}
              />
              <DropdownMenuItem
                label={t("query.indent_tabular_right")}
                checked={props.indentType === "tabular-right"}
                onSelect={() => props.onChangeIndentType("tabular-right")}
              />
            </DropdownSubmenu>
          </DropdownMenu>
        </View>

        {/* Run Current / Run All split button (Image #8) */}
        <If when={!props.running}>
          <View class={PILL_WRAPPER_CLS} style={{ borderCurve: "continuous" }}>
            <BaseButton
              testID="query-run-btn"
              class={PILL_MAIN_BTN_CLS}
              onPress={() => {
                if (props.defaultRunMode === "all") props.onRunAll();
                else props.onRunCurrent();
              }}
            >
              <Text class="text-xs font-medium text-foreground">{defaultRunLabel()}</Text>
              <Text class="text-[11px] text-muted-foreground">{defaultRunShortcut()}</Text>
            </BaseButton>
            <View class={PILL_DIVIDER_CLS} />
            <DropdownMenu
              align="end"
              trigger={
                <BaseButton
                  testID="query-run-menu"
                  accessibilityLabel={defaultRunLabel()}
                  class={PILL_CHEVRON_BTN_CLS}
                >
                  <Icon name="chevron-down" size={11} tone="muted-foreground" />
                </BaseButton>
              }
            >
              <DropdownMenuItem
                label={t("query.run_all")}
                shortcut={runAllShortcut()}
                onSelect={props.onRunAll}
              />
              <DropdownMenuItem
                label={t("query.run_current")}
                shortcut={runCurrentShortcut()}
                onSelect={props.onRunCurrent}
              />
              <DropdownMenuItem
                label={t("query.explain")}
                onSelect={props.onExplain}
              />
              <DropdownMenuSeparator />
              <DropdownMenuItem
                label={t("query.add_to_queries")}
                onSelect={props.onAddToQueries}
              />
              <DropdownMenuItem
                label={t("query.save_sql_as")}
                shortcut={saveAsShortcut()}
                onSelect={props.onSaveSqlAs}
              />
              <DropdownMenuSeparator />
              <DropdownSubmenu label={t("query.default_run")}>
                <DropdownMenuItem
                  label={t("query.run_all")}
                  checked={props.defaultRunMode === "all"}
                  onSelect={() => props.onChangeDefaultRunMode("all")}
                />
                <DropdownMenuItem
                  label={t("query.run_current")}
                  checked={props.defaultRunMode === "current"}
                  onSelect={() => props.onChangeDefaultRunMode("current")}
                />
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  label={t("query.change_shortcuts")}
                  onSelect={props.onOpenShortcutsSettings}
                />
              </DropdownSubmenu>
            </DropdownMenu>
          </View>
        </If>

        <If when={props.running}>
          <BaseButton
            testID="query-cancel-btn"
            class="h-[24px] shrink-0 flex-row items-center gap-1.5 rounded-[6px] bg-destructive px-2.5 transition-opacity duration-120 hover:opacity-90"
            style={{ borderCurve: "continuous" }}
            onPress={props.onCancelRun}
          >
            <Spinner size={11} tone="destructive-foreground" />
            <Text class="text-xs font-medium text-destructive-foreground">{t("query.cancel")}</Text>
          </BaseButton>
        </If>
      </View>
    </View>
  );
}
