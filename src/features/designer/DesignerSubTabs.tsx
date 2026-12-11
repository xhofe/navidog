import { Clipboard, signal, Scroll, Text, View } from "nsh";
import { t } from "nsh/i18n";
import {
  Button,
  CodeEditor,
  EmptyState,
  IconButton,
  Select,
  Separator,
  TextInput,
} from "../../components";
import type {
  CheckConstraintInfo,
  Dialect,
  SchemaDiffPlan,
  TableDraft,
  TriggerInfo,
} from "../../lib/native";
import { formatStatementsSql } from "./columnTypes";
import { DesignerRelationsTabs } from "./DesignerRelationsTabs";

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

/** Secondary editor tabs for TableDesigner: Indexes, Foreign Keys, Checks, Triggers, Options, SQL Preview. */
export function DesignerSubTabs(props: DesignerSubTabsProps) {
  const copiedSql = signal(false);

  const addCheck = () =>
    props.onPatchDraft({
      checks: [
        ...props.draft.checks,
        { name: `chk_${props.draft.name}_${props.draft.checks.length + 1}`, expression: "" },
      ],
    });
  const updateCheck = (idx: number, patch: Partial<CheckConstraintInfo>) =>
    props.onPatchDraft({
      checks: props.draft.checks.map((item, i) => (i === idx ? { ...item, ...patch } : item)),
    });
  const removeCheck = (idx: number) =>
    props.onPatchDraft({ checks: props.draft.checks.filter((_, i) => i !== idx) });

  const addTrigger = () =>
    props.onPatchDraft({
      triggers: [
        ...props.draft.triggers,
        {
          name: `trg_${props.draft.name}_${props.draft.triggers.length + 1}`,
          timing: "AFTER",
          event: "INSERT",
          body: "BEGIN\n  -- trigger body\nEND",
        },
      ],
    });
  const updateTrigger = (idx: number, patch: Partial<TriggerInfo>) =>
    props.onPatchDraft({
      triggers: props.draft.triggers.map((item, i) =>
        i === idx ? { ...item, ...patch } : item,
      ),
    });
  const removeTrigger = (idx: number) =>
    props.onPatchDraft({ triggers: props.draft.triggers.filter((_, i) => i !== idx) });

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
      <DesignerRelationsTabs
        activeSection={props.activeSection}
        dialect={props.dialect}
        draft={props.draft}
        onPatchDraft={props.onPatchDraft}
      />

      {/* CHECK CONSTRAINTS TAB */}
      <If when={props.activeSection === "checks"}>
        <View class="flex-1">
          <View class="flex-row items-center justify-end border-b border-hairline bg-surface-subtle/30 px-3 py-1.5">
            <Button
              size="xs"
              variant="outline"
              icon="plus"
              label={t("designer.add_check")}
              onPress={addCheck}
            />
          </View>
          <If when={props.draft.checks.length === 0}>
            <EmptyState title={t("designer.empty_checks")} />
          </If>
          <If when={props.draft.checks.length > 0}>
            <Scroll class="flex-1 p-3">
              <View class="gap-2">
                <Each of={props.draft.checks} key={(_, i) => String(i)}>
                  {(chk, i) => (
                    <View class="flex-row items-center gap-2 rounded-md border border-border bg-surface-subtle/40 p-2">
                      <TextInput
                        value={chk().name}
                        onChange={(v) => updateCheck(i(), { name: v })}
                        placeholder={t("designer.check_name")}
                        accessibilityLabel={t("designer.check_name")}
                        monospace
                        size="xs"
                        class="w-44"
                      />
                      <TextInput
                        value={chk().expression}
                        onChange={(v) => updateCheck(i(), { expression: v })}
                        placeholder="price >= 0"
                        accessibilityLabel={t("designer.check_expr")}
                        monospace
                        size="xs"
                        class="flex-1"
                      />
                      <IconButton
                        icon="trash"
                        size="xs"
                        accessibilityLabel={t("common.delete")}
                        onPress={() => removeCheck(i())}
                      />
                    </View>
                  )}
                </Each>
              </View>
            </Scroll>
          </If>
        </View>
      </If>

      {/* TRIGGERS TAB */}
      <If when={props.activeSection === "triggers"}>
        <View class="flex-1">
          <View class="flex-row items-center justify-end border-b border-hairline bg-surface-subtle/30 px-3 py-1.5">
            <Button
              size="xs"
              variant="outline"
              icon="plus"
              label={t("designer.add_trigger")}
              onPress={addTrigger}
            />
          </View>
          <If when={props.draft.triggers.length === 0}>
            <EmptyState title={t("designer.empty_triggers")} />
          </If>
          <If when={props.draft.triggers.length > 0}>
            <Scroll class="flex-1 p-3">
              <View class="gap-3">
                <Each of={props.draft.triggers} key={(_, i) => String(i)}>
                  {(tr, i) => (
                    <View class="gap-2 rounded-md border border-border bg-surface-subtle/40 p-2.5">
                      <View class="flex-row items-center gap-2">
                        <TextInput
                          value={tr().name}
                          onChange={(v) => updateTrigger(i(), { name: v })}
                          placeholder={t("designer.trigger_name")}
                          accessibilityLabel={t("designer.trigger_name")}
                          monospace
                          size="xs"
                          class="flex-1"
                        />
                        <Select
                          value={tr().timing || "AFTER"}
                          options={TRIGGER_TIMINGS}
                          onChange={(v) => updateTrigger(i(), { timing: v ?? "AFTER" })}
                          accessibilityLabel={t("designer.trigger_timing")}
                          size="xs"
                          class="w-28"
                        />
                        <Select
                          value={tr().event || "INSERT"}
                          options={TRIGGER_EVENTS}
                          onChange={(v) => updateTrigger(i(), { event: v ?? "INSERT" })}
                          accessibilityLabel={t("designer.trigger_event")}
                          size="xs"
                          class="w-24"
                        />
                        <IconButton
                          icon="trash"
                          size="xs"
                          accessibilityLabel={t("common.delete")}
                          onPress={() => removeTrigger(i())}
                        />
                      </View>
                      <View class="h-28 overflow-hidden rounded border border-border">
                        <CodeEditor
                          value={tr().body}
                          language="sql"
                          onChange={({ value }) => updateTrigger(i(), { body: value })}
                        />
                      </View>
                    </View>
                  )}
                </Each>
              </View>
            </Scroll>
          </If>
        </View>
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
