import { Clipboard, effect, Scroll, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import {
  Badge,
  Button,
  CodeEditor,
  IconButton,
  Popover,
  Select,
  Spinner,
  TextInput,
} from "../../../components";
import {
  nativeApi,
  type Dialect,
  type TableDraft,
  type TableMetadata,
  type TriggerInfo,
} from "../../../lib/native";
import { openQueryTabForConnection } from "../../../stores/connections";
import { formatStatementsSql } from "./columnTypes";

export interface TableDdlPopoverProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  connectionId: string;
  database?: string | null;
  schema?: string | null;
  tableName: string;
  dialect: Dialect;
  draft: TableDraft | null;
  metadata: TableMetadata | null;
  hasPendingChanges: boolean;
  estimatedRows?: number | null;
}

/**
 * TablePlus-style floating DDL popover anchored above the bottom-bar `DDL` button.
 * Displays the full CREATE TABLE + INDEXES DDL of the current table (live draft when edited,
 * or native `SHOW CREATE TABLE` / database DDL when clean).
 */
export function TableDdlPopover(props: TableDdlPopoverProps) {
  const nativeDdl = signal("");
  const loading = signal(false);
  const error = signal<string | null>(null);
  const copied = signal(false);

  const fetchNativeDdl = async () => {
    if (!props.connectionId || !props.tableName) return;
    loading.set(true);
    error.set(null);
    try {
      const sql = await nativeApi.objectDdl(
        props.connectionId,
        "table",
        props.tableName,
        props.database ?? null,
        props.schema ?? null,
      );
      nativeDdl.set(sql);
    } catch (err) {
      error.set(err instanceof Error ? err.message : String(err));
    } finally {
      loading.set(false);
    }
  };

  effect(() => {
    if (!props.open) return;
    if (!props.hasPendingChanges) {
      void fetchNativeDdl();
    }
  });

  const displayDdl = () => {
    if (props.hasPendingChanges && props.draft) {
      try {
        const plan = nativeApi.diffTable(null, props.draft);
        if (plan.statements.length > 0) {
          return formatStatementsSql(plan.statements);
        }
      } catch {
        // Fall back to fetched native DDL if draft generation fails.
      }
    }
    const fetched = nativeDdl().trim();
    if (fetched) return fetched;
    if (props.draft) {
      try {
        const plan = nativeApi.diffTable(null, props.draft);
        if (plan.statements.length > 0) {
          return formatStatementsSql(plan.statements);
        }
      } catch {
        return "";
      }
    }
    return "";
  };

  const footerSummary = () => {
    const parts: string[] = [];
    const meta = props.metadata;
    if (meta?.engine) parts.push(meta.engine);
    if (props.estimatedRows != null) {
      parts.push(t("designer.ddl_estimated_rows", { count: String(props.estimatedRows) }));
    }
    if (meta?.collation) parts.push(meta.collation);
    if (meta?.indexes) {
      parts.push(t("designer.indexes_count", { count: String(meta.indexes.length) }));
    }
    return parts.join("  |  ");
  };

  const handleCopy = () => {
    const sql = displayDdl();
    if (!sql) return;
    void Clipboard.writeText(sql);
    copied.set(true);
    setTimeout(() => copied.set(false), 1400);
  };

  return (
    <Popover
      open={props.open}
      onOpenChange={props.onOpenChange}
      placement="top"
      align="start"
      class="w-[680px] p-0"
      trigger={
        <Button
          testID="table-ddl-btn"
          size="xs"
          variant={props.open ? "primary" : "soft"}
          label={t("grid.mode_ddl")}
          onPress={() => {}}
        />
      }
    >
      <View testID="table-ddl-popover" class="h-[460px] overflow-hidden rounded-lg bg-popover">
        <View class="min-h-0 flex-1">
          <If
            when={!loading() || Boolean(displayDdl())}
            else={
              <View class="flex-1 items-center justify-center gap-2">
                <Spinner size={16} tone="primary" />
                <Text class="text-xs text-muted-foreground">{t("app.loading")}</Text>
              </View>
            }
          >
            <CodeEditor
              value={error() ? `-- ${error()}` : displayDdl()}
              language="sql"
              readOnly
              softWrap
            />
          </If>
        </View>

        <View class="flex-row items-center justify-between gap-2 border-t border-hairline bg-surface-subtle/80 px-2.5 py-1.5">
          <View class="flex-row items-center gap-1">
            <IconButton
              icon={copied() ? "check" : "copy"}
              size="xs"
              iconSize={12}
              tooltip={copied() ? t("common.copied") : t("designer.copy_sql")}
              accessibilityLabel={t("designer.copy_sql")}
              onPress={handleCopy}
            />
            <IconButton
              icon="external-link"
              size="xs"
              iconSize={12}
              tooltip={t("command_logger.open_in_query")}
              accessibilityLabel={t("command_logger.open_in_query")}
              onPress={() => {
                const sql = displayDdl();
                if (!sql) return;
                openQueryTabForConnection(
                  props.connectionId,
                  props.database ?? undefined,
                  sql,
                );
                props.onOpenChange(false);
              }}
            />
            <If when={props.hasPendingChanges}>
              <Badge label={t("designer.ddl_draft_badge")} tone="warning" />
            </If>
          </View>
          <Text
            class="min-w-0 flex-1 truncate text-right font-mono text-[11px] text-muted-foreground"
            style={{ fontVariant: ["tabular-nums"] }}
          >
            {footerSummary()}
          </Text>
        </View>
      </View>
    </Popover>
  );
}

const TRIGGER_TIMINGS = [
  { value: "BEFORE", label: "BEFORE" },
  { value: "AFTER", label: "AFTER" },
  { value: "INSTEAD OF", label: "INSTEAD OF" },
];

const TRIGGER_EVENTS = [
  { value: "INSERT", label: "INSERT" },
  { value: "UPDATE", label: "UPDATE" },
  { value: "DELETE", label: "DELETE" },
];

export interface TableTriggersPopoverProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  dialect: Dialect;
  tableName: string;
  triggers: TriggerInfo[];
  readOnly?: boolean;
  onChangeTriggers: (next: TriggerInfo[]) => void;
}

/**
 * TablePlus-style split Triggers popover anchored above the bottom-bar `Triggers` button:
 * - Left pane: tabular list (`name | event | timing | status | created`) + `+ Trigger` footer
 * - Right pane: live SQL body editor (or centered `No row selected` empty state).
 */
export function TableTriggersPopover(props: TableTriggersPopoverProps) {
  const selectedIdx = signal<number | null>(null);

  const activeIdx = () => {
    const idx = selectedIdx();
    if (idx == null || idx < 0 || idx >= props.triggers.length) return null;
    return idx;
  };

  const selectedTrigger = (): TriggerInfo | null => {
    const idx = activeIdx();
    return idx != null ? (props.triggers[idx] ?? null) : null;
  };

  const handleAdd = () => {
    if (props.readOnly) return;
    const nextIdx = props.triggers.length;
    const next: TriggerInfo = {
      name: `trg_${props.tableName || "table"}_${nextIdx + 1}`,
      timing: "AFTER",
      event: "INSERT",
      body:
        props.dialect === "postgres"
          ? "EXECUTE FUNCTION trigger_fn()"
          : "BEGIN\n  -- trigger body\nEND",
      created: null,
    };
    props.onChangeTriggers([...props.triggers, next]);
    selectedIdx.set(nextIdx);
  };

  const handleUpdate = (idx: number, patch: Partial<TriggerInfo>) => {
    if (props.readOnly) return;
    props.onChangeTriggers(
      props.triggers.map((item, i) => (i === idx ? { ...item, ...patch } : item)),
    );
  };

  const handleRemove = () => {
    const idx = activeIdx();
    if (props.readOnly || idx == null) return;
    const next = props.triggers.filter((_, i) => i !== idx);
    props.onChangeTriggers(next);
    selectedIdx.set(next.length > 0 ? Math.min(idx, next.length - 1) : null);
  };

  const fillerRows = () => {
    const count = Math.max(0, 14 - props.triggers.length);
    return Array.from({ length: count }, (_, idx) => idx);
  };

  return (
    <Popover
      open={props.open}
      onOpenChange={props.onOpenChange}
      placement="top"
      align="start"
      class="w-[680px] p-0"
      trigger={
        <Button
          testID="table-triggers-btn"
          size="xs"
          variant={props.open ? "primary" : "soft"}
          label={
            props.triggers.length > 0
              ? `${t("grid.mode_triggers")} (${props.triggers.length})`
              : t("grid.mode_triggers")
          }
          onPress={() => {}}
        />
      }
    >
      <View testID="table-triggers-popover" class="h-[440px] overflow-hidden rounded-lg bg-popover">
        <View class="min-h-0 flex-1 flex-row">
          {/* Left: Triggers table */}
          <View class="w-[310px] shrink-0 border-r border-hairline">
            <View class="flex-row items-center border-b border-border bg-surface-subtle px-2 py-1.5">
              <Text class="w-24 shrink-0 truncate font-mono text-[11px] font-semibold text-foreground/85">
                {t("designer.trigger_col_name")}
              </Text>
              <Text class="w-14 shrink-0 truncate font-mono text-[11px] font-semibold text-foreground/85">
                {t("designer.trigger_col_event")}
              </Text>
              <Text class="w-14 shrink-0 truncate font-mono text-[11px] font-semibold text-foreground/85">
                {t("designer.trigger_col_timing")}
              </Text>
              <Text class="min-w-0 flex-1 truncate font-mono text-[11px] font-semibold text-foreground/85">
                {t("designer.trigger_col_created")}
              </Text>
            </View>

            <Scroll class="min-h-0 flex-1">
              <View>
                <Each of={props.triggers} key={(_, i) => String(i)}>
                  {(tr, i) => {
                    const isSelected = () => activeIdx() === i();
                    const rowBg = () =>
                      isSelected()
                        ? "bg-primary/14"
                        : i() % 2 === 1
                          ? "bg-surface-subtle/50 hover:bg-accent/50"
                          : "bg-background hover:bg-accent/50";
                    return (
                      <View
                        class={`h-6 flex-row items-center border-b border-hairline/50 px-2 ${rowBg()}`}
                        onPress={() => selectedIdx.set(i())}
                      >
                        <Text class="w-24 shrink-0 truncate font-mono text-[11px] text-foreground">
                          {tr().name}
                        </Text>
                        <Text class="w-14 shrink-0 truncate font-mono text-[10.5px] text-muted-foreground">
                          {tr().event || "—"}
                        </Text>
                        <Text class="w-14 shrink-0 truncate font-mono text-[10.5px] text-muted-foreground">
                          {tr().timing || "—"}
                        </Text>
                        <Text
                          class="min-w-0 flex-1 truncate font-mono text-[10.5px] text-muted-foreground"
                          style={{ fontVariant: ["tabular-nums"] }}
                        >
                          {tr().created ?? "—"}
                        </Text>
                      </View>
                    );
                  }}
                </Each>

                {/* Subtle zebra-striped empty filler rows matching TablePlus visual */}
                <Each of={fillerRows()} key={(n) => `fill-${n}`}>
                  {(n) => (
                    <View
                      class={`h-6 border-b border-hairline/40 ${
                        (props.triggers.length + n()) % 2 === 1
                          ? "bg-surface-subtle/45"
                          : "bg-background"
                      }`}
                    />
                  )}
                </Each>
              </View>
            </Scroll>
          </View>

          {/* Right: Selected trigger SQL definition editor */}
          <View class="min-w-0 flex-1 bg-background">
            <If
              when={selectedTrigger()}
              else={
                <View class="flex-1 items-center justify-center p-4">
                  <Text class="text-xs text-muted-foreground">
                    {t("designer.no_row_selected")}
                  </Text>
                </View>
              }
            >
              {(sel) => (
                <View class="flex-1">
                  <View class="flex-row items-center gap-1.5 border-b border-hairline bg-surface-subtle/60 px-2 py-1.5">
                    <TextInput
                      size="xs"
                      monospace
                      readonly={props.readOnly}
                      value={sel().name}
                      accessibilityLabel={t("designer.trigger_name")}
                      onChange={(v) => {
                        const idx = activeIdx();
                        if (idx != null) handleUpdate(idx, { name: v });
                      }}
                      class="min-w-0 flex-1"
                    />
                    <Select
                      size="xs"
                      disabled={props.readOnly}
                      value={sel().timing || "AFTER"}
                      options={TRIGGER_TIMINGS}
                      accessibilityLabel={t("designer.trigger_timing")}
                      onChange={(v) => {
                        const idx = activeIdx();
                        if (idx != null && v) handleUpdate(idx, { timing: v });
                      }}
                      class="w-24"
                    />
                    <Select
                      size="xs"
                      disabled={props.readOnly}
                      value={sel().event || "INSERT"}
                      options={TRIGGER_EVENTS}
                      accessibilityLabel={t("designer.trigger_event")}
                      onChange={(v) => {
                        const idx = activeIdx();
                        if (idx != null && v) handleUpdate(idx, { event: v });
                      }}
                      class="w-20"
                    />
                  </View>
                  <View class="min-h-0 flex-1">
                    <CodeEditor
                      value={sel().body}
                      language="sql"
                      readOnly={props.readOnly}
                      onChange={({ value }) => {
                        const idx = activeIdx();
                        if (idx != null) handleUpdate(idx, { body: value });
                      }}
                    />
                  </View>
                </View>
              )}
            </If>
          </View>
        </View>

        {/* Footer bar with + Trigger & Delete */}
        <View class="flex-row items-center justify-between border-t border-hairline bg-surface-subtle/80 px-2.5 py-1.5">
          <View class="flex-row items-center gap-1.5">
            <If when={!props.readOnly}>
              <Button
                testID="triggers-popover-add-btn"
                size="xs"
                variant="secondary"
                icon="plus"
                label={t("designer.add_trigger_short")}
                onPress={handleAdd}
              />
              <If when={activeIdx() != null}>
                <IconButton
                  icon="trash"
                  size="xs"
                  iconSize={12}
                  tooltip={t("common.delete")}
                  accessibilityLabel={t("common.delete")}
                  onPress={handleRemove}
                />
              </If>
            </If>
          </View>
          <Text class="font-mono text-[11px] text-muted-foreground">
            {t("designer.triggers_count", { count: String(props.triggers.length) })}
          </Text>
        </View>
      </View>
    </Popover>
  );
}
