import { Clipboard, signal, Scroll, Text, View } from "nsh";
import { t } from "nsh/i18n";
import {
  Button,
  CodeEditor,
  EmptyState,
  Select,
  Separator,
  TextInput,
} from "../../../components";
import type {
  CheckConstraintInfo,
  Dialect,
  SchemaDiffPlan,
  TableDraft,
  TriggerInfo,
} from "../../../lib/native";
import { formatStatementsSql } from "./columnTypes";
import {
  clampSelection,
  DESIGNER_HEADER_CELL,
  DesignerDetailPane,
  DesignerListTab,
  designerRowClass,
  designerRowNumClass,
} from "./DesignerGrid";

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

export interface DesignerSubTabsProps {
  activeSection: string;
  dialect: Dialect;
  draft: TableDraft;
  diffPlan: SchemaDiffPlan;
  hasChanges: boolean;
  onPatchDraft: (patch: Partial<TableDraft>) => void;
}

/** Secondary tabs for TableDesigner: Checks, Triggers, Options, and SQL Preview. */
export function DesignerSubTabs(props: DesignerSubTabsProps) {
  const selectedCheckIdx = signal(0);
  const selectedTriggerIdx = signal(0);
  const copiedSql = signal(false);

  const clampedCheckIdx = () => clampSelection(selectedCheckIdx(), props.draft.checks.length);
  const selectedCheck = (): CheckConstraintInfo | null => {
    const idx = clampedCheckIdx();
    return idx >= 0 ? (props.draft.checks[idx] ?? null) : null;
  };

  const addCheck = () => {
    const nextIdx = props.draft.checks.length;
    props.onPatchDraft({
      checks: [
        ...props.draft.checks,
        { name: `chk_${props.draft.name}_${nextIdx + 1}`, expression: "" },
      ],
    });
    selectedCheckIdx.set(nextIdx);
  };

  const updateCheck = (idx: number, patch: Partial<CheckConstraintInfo>) =>
    props.onPatchDraft({
      checks: props.draft.checks.map((item, i) => (i === idx ? { ...item, ...patch } : item)),
    });

  const removeSelectedCheck = () => {
    const idx = clampedCheckIdx();
    if (idx < 0) return;
    props.onPatchDraft({ checks: props.draft.checks.filter((_, i) => i !== idx) });
    selectedCheckIdx.set(Math.min(idx, props.draft.checks.length - 2));
  };

  const clampedTriggerIdx = () =>
    clampSelection(selectedTriggerIdx(), props.draft.triggers.length);
  const selectedTrigger = (): TriggerInfo | null => {
    const idx = clampedTriggerIdx();
    return idx >= 0 ? (props.draft.triggers[idx] ?? null) : null;
  };

  const addTrigger = () => {
    const nextIdx = props.draft.triggers.length;
    props.onPatchDraft({
      triggers: [
        ...props.draft.triggers,
        {
          name: `trg_${props.draft.name}_${nextIdx + 1}`,
          timing: "AFTER",
          event: "INSERT",
          body:
            props.dialect === "postgres"
              ? "EXECUTE FUNCTION trigger_fn()"
              : "BEGIN\n  -- trigger body\nEND",
          created: null,
        },
      ],
    });
    selectedTriggerIdx.set(nextIdx);
  };

  const updateTrigger = (idx: number, patch: Partial<TriggerInfo>) =>
    props.onPatchDraft({
      triggers: props.draft.triggers.map((item, i) =>
        i === idx ? { ...item, ...patch } : item,
      ),
    });

  const removeSelectedTrigger = () => {
    const idx = clampedTriggerIdx();
    if (idx < 0) return;
    props.onPatchDraft({ triggers: props.draft.triggers.filter((_, i) => i !== idx) });
    selectedTriggerIdx.set(Math.min(idx, props.draft.triggers.length - 2));
  };

  const previewSql = () => formatStatementsSql(props.diffPlan.statements);

  const copyPreviewSql = () => {
    const sql = previewSql();
    if (!sql) return;
    Clipboard.writeText(sql);
    copiedSql.set(true);
    setTimeout(() => copiedSql.set(false), 1500);
  };

  return (
    <>
      {/* CHECK CONSTRAINTS TAB (Navicat master-detail) */}
      <If when={props.activeSection === "checks"}>
        <DesignerListTab
          count={props.draft.checks.length}
          countLabel={t("designer.checks_count", { count: String(props.draft.checks.length) })}
          addLabel={t("designer.add_check")}
          emptyTitle={t("designer.empty_checks")}
          minWidthClass="min-w-[520px]"
          deleteDisabled={!selectedCheck()}
          onAdd={addCheck}
          onDelete={removeSelectedCheck}
          header={
            <>
              <Text class={`${DESIGNER_HEADER_CELL} w-6 text-center`}>#</Text>
              <Text class={`${DESIGNER_HEADER_CELL} w-56`}>{t("designer.check_name")}</Text>
              <Text class={`${DESIGNER_HEADER_CELL} min-w-48 flex-1`}>{t("designer.check_expr")}</Text>
            </>
          }
          rows={
            <Each of={props.draft.checks} key={(_, i) => String(i)}>
              {(chk, i) => {
                const isSelected = () => clampedCheckIdx() === i();
                return (
                  <View
                    onPress={() => selectedCheckIdx.set(i())}
                    class={designerRowClass(isSelected())}
                  >
                    <Text
                      class={designerRowNumClass(isSelected())}
                      style={{ fontVariant: ["tabular-nums"] }}
                    >
                      {String(i() + 1)}
                    </Text>
                    <TextInput
                      value={chk().name}
                      onFocus={() => selectedCheckIdx.set(i())}
                      onChange={(v) => {
                        selectedCheckIdx.set(i());
                        updateCheck(i(), { name: v });
                      }}
                      placeholder={t("designer.check_name")}
                      accessibilityLabel={t("designer.check_name")}
                      monospace
                      size="xs"
                      class="w-56"
                    />
                    <TextInput
                      value={chk().expression}
                      onFocus={() => selectedCheckIdx.set(i())}
                      onChange={(v) => {
                        selectedCheckIdx.set(i());
                        updateCheck(i(), { expression: v });
                      }}
                      placeholder="price >= 0"
                      accessibilityLabel={t("designer.check_expr")}
                      monospace
                      size="xs"
                      class="min-w-48 flex-1"
                    />
                  </View>
                );
              }}
            </Each>
          }
          detail={
            <If when={selectedCheck()}>
              {(sel) => (
                <DesignerDetailPane
                  icon="shield"
                  title={t("designer.check_properties")}
                  itemName={sel().name || "—"}
                >
                  <View class="h-24 overflow-hidden rounded border border-border">
                    <CodeEditor
                      value={sel().expression}
                      language="sql"
                      onChange={({ value }) =>
                        updateCheck(clampedCheckIdx(), { expression: value })
                      }
                    />
                  </View>
                </DesignerDetailPane>
              )}
            </If>
          }
        />
      </If>

      {/* TRIGGERS TAB (Navicat master-detail) */}
      <If when={props.activeSection === "triggers"}>
        <DesignerListTab
          count={props.draft.triggers.length}
          countLabel={t("designer.triggers_count", { count: String(props.draft.triggers.length) })}
          addLabel={t("designer.add_trigger")}
          emptyTitle={t("designer.empty_triggers")}
          minWidthClass="min-w-[540px]"
          deleteDisabled={!selectedTrigger()}
          onAdd={addTrigger}
          onDelete={removeSelectedTrigger}
          header={
            <>
              <Text class={`${DESIGNER_HEADER_CELL} w-6 text-center`}>#</Text>
              <Text class={`${DESIGNER_HEADER_CELL} min-w-44 flex-1`}>{t("designer.trigger_name")}</Text>
              <Text class={`${DESIGNER_HEADER_CELL} w-32`}>{t("designer.trigger_timing")}</Text>
              <Text class={`${DESIGNER_HEADER_CELL} w-28`}>{t("designer.trigger_event")}</Text>
            </>
          }
          rows={
            <Each of={props.draft.triggers} key={(_, i) => String(i)}>
              {(tr, i) => {
                const isSelected = () => clampedTriggerIdx() === i();
                return (
                  <View
                    onPress={() => selectedTriggerIdx.set(i())}
                    class={designerRowClass(isSelected())}
                  >
                    <Text
                      class={designerRowNumClass(isSelected())}
                      style={{ fontVariant: ["tabular-nums"] }}
                    >
                      {String(i() + 1)}
                    </Text>
                    <TextInput
                      value={tr().name}
                      onFocus={() => selectedTriggerIdx.set(i())}
                      onChange={(v) => {
                        selectedTriggerIdx.set(i());
                        updateTrigger(i(), { name: v });
                      }}
                      placeholder={t("designer.trigger_name")}
                      accessibilityLabel={t("designer.trigger_name")}
                      monospace
                      size="xs"
                      class="min-w-44 flex-1"
                    />
                    <Select
                      value={tr().timing || "AFTER"}
                      options={TRIGGER_TIMINGS}
                      onChange={(v) => {
                        selectedTriggerIdx.set(i());
                        updateTrigger(i(), { timing: v ?? "AFTER" });
                      }}
                      accessibilityLabel={t("designer.trigger_timing")}
                      size="xs"
                      class="w-32"
                    />
                    <Select
                      value={tr().event || "INSERT"}
                      options={TRIGGER_EVENTS}
                      onChange={(v) => {
                        selectedTriggerIdx.set(i());
                        updateTrigger(i(), { event: v ?? "INSERT" });
                      }}
                      accessibilityLabel={t("designer.trigger_event")}
                      size="xs"
                      class="w-28"
                    />
                  </View>
                );
              }}
            </Each>
          }
          detail={
            <If when={selectedTrigger()}>
              {(sel) => (
                <DesignerDetailPane
                  icon="zap"
                  title={t("designer.trigger_properties")}
                  itemName={sel().name || "—"}
                  badge={[sel().timing, sel().event].filter(Boolean).join(" ") || undefined}
                >
                  <View class="h-40 overflow-hidden rounded border border-border">
                    <CodeEditor
                      value={sel().body}
                      language="sql"
                      onChange={({ value }) =>
                        updateTrigger(clampedTriggerIdx(), { body: value })
                      }
                    />
                  </View>
                </DesignerDetailPane>
              )}
            </If>
          }
        />
      </If>

      {/* OPTIONS TAB */}
      <If when={props.activeSection === "options"}>
        <Scroll class="flex-1 p-4">
          <View class="max-w-lg gap-3">
            <If when={props.dialect === "mysql" || props.dialect === "mariadb"}>
              <View class="gap-1">
                <Text class="text-xs font-medium text-foreground">
                  {t("designer.table_engine_label")}
                </Text>
                <TextInput
                  value={props.draft.engine ?? ""}
                  onChange={(v) => props.onPatchDraft({ engine: v || null })}
                  placeholder="InnoDB"
                />
              </View>
              <View class="gap-1">
                <Text class="text-xs font-medium text-foreground">
                  {t("designer.table_charset_label")}
                </Text>
                <TextInput
                  value={props.draft.charset ?? ""}
                  onChange={(v) => props.onPatchDraft({ charset: v || null })}
                  placeholder="utf8mb4"
                />
              </View>
              <View class="gap-1">
                <Text class="text-xs font-medium text-foreground">
                  {t("designer.table_collation_label")}
                </Text>
                <TextInput
                  value={props.draft.collation ?? ""}
                  onChange={(v) => props.onPatchDraft({ collation: v || null })}
                  placeholder="utf8mb4_0900_ai_ci"
                  monospace
                />
              </View>
            </If>
            <If when={props.dialect === "postgres"}>
              <View class="gap-1">
                <Text class="text-xs font-medium text-foreground">
                  {t("designer.table_owner_label")}
                </Text>
                <TextInput
                  value={props.draft.owner ?? ""}
                  onChange={(v) => props.onPatchDraft({ owner: v.trim() || null })}
                  placeholder="postgres"
                  monospace
                />
              </View>
            </If>
            <View class="gap-1">
              <Text class="text-xs font-medium text-foreground">
                {t("designer.table_comment_label")}
              </Text>
              <TextInput
                value={props.draft.comment ?? ""}
                onChange={(v) => props.onPatchDraft({ comment: v || null })}
                placeholder={t("common.comment")}
              />
            </View>
          </View>
        </Scroll>
      </If>

      {/* LIVE SQL PREVIEW TAB */}
      <If when={props.activeSection === "sql"}>
        <View class="flex-1">
          <If when={!props.hasChanges}>
            <EmptyState title={t("designer.no_ddl_changes")} />
          </If>
          <If when={props.hasChanges}>
            <View class="flex-1">
              <View class="flex-row items-center justify-between border-b border-hairline bg-surface-subtle/30 px-3 py-1.5">
                <Text
                  class="text-[11px] text-muted-foreground"
                  style={{ fontVariant: ["tabular-nums"] }}
                >
                  {String(props.diffPlan.statements.length)} SQL
                </Text>
                <Button
                  size="xs"
                  variant="ghost"
                  icon={copiedSql() ? "check" : "copy"}
                  label={copiedSql() ? t("common.copied") : t("designer.copy_sql")}
                  onPress={copyPreviewSql}
                />
              </View>
              <View class="flex-1 gap-2 p-3">
                <If when={props.diffPlan.warnings.length > 0}>
                  <View class="gap-1 rounded-md border border-warning/40 bg-warning/10 p-2">
                    <Each of={props.diffPlan.warnings} key={(w) => w}>
                      {(w) => <Text class="text-xs text-warning">• {w()}</Text>}
                    </Each>
                  </View>
                  <Separator />
                </If>
                <View class="flex-1 overflow-hidden rounded-md border border-border">
                  <CodeEditor value={previewSql()} language="sql" readOnly />
                </View>
              </View>
            </View>
          </If>
        </View>
      </If>
    </>
  );
}
