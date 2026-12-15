import { effect, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import {
  Badge,
  Button,
  ErrorBanner,
  Icon,
  IconButton,
  RefreshButton,
  Tabs,
  TextInput,
} from "../../components";
import {
  nativeApi,
  type ColumnDraft,
  type Dialect,
  type SchemaDiffPlan,
  type TableDraft,
  type TableMetadata,
} from "../../lib/native";
import { registerGlobalActionHandlers } from "../../lib/shortcuts";
import { connections, refreshAllObjects } from "../../stores/connections";
import { activeTabId, updateWorkspaceTab, type WorkspaceTab } from "../../stores/workspace";
import { ColumnsGrid } from "./ColumnsGrid";
import { createEmptyDraft, defaultColumnType, metadataToDraft, tagNewColumn } from "./columnTypes";
import { DesignerSubTabs } from "./DesignerSubTabs";
import { ForeignKeysTab } from "./ForeignKeysTab";
import { IndexesTab } from "./IndexesTab";

type DesignerSection = "columns" | "indexes" | "fks" | "checks" | "triggers" | "options" | "sql";

/**
 * Navicat-style Table Designer with tabs for Columns, Indexes, Foreign Keys, Checks,
 * Triggers, Options, and live dialect DDL Preview.
 */
export function TableDesigner(props: { tab: WorkspaceTab }) {
  const conn = () => connections().find((c) => c.id === props.tab.connectionId);
  const dialect = (): Dialect => conn()?.dialect ?? "sqlite";

  const beforeMeta = signal<TableMetadata | null>(null);
  const draft = signal<TableDraft>(
    createEmptyDraft(dialect(), props.tab.database ?? conn()?.database, props.tab.schema),
  );
  const activeSection = signal<DesignerSection>("columns");
  const loading = signal(false);
  const saving = signal(false);
  const errorMsg = signal<string | null>(null);
  const successMsg = signal<string | null>(null);

  const loadExisting = async (name: string) => {
    const c = conn();
    if (!c) return;
    loading.set(true);
    errorMsg.set(null);
    try {
      const meta = await nativeApi.describeTable(
        c.id,
        name,
        props.tab.database ?? c.database ?? null,
        props.tab.schema ?? null,
      );
      beforeMeta.set(meta);
      draft.set(metadataToDraft(meta));
    } catch (err) {
      errorMsg.set(err instanceof Error ? err.message : String(err));
    } finally {
      loading.set(false);
    }
  };

  if (props.tab.objectName) {
    void loadExisting(props.tab.objectName);
  }

  // Memoize native diffTable by `(beforeMeta, draft)` reference identity.
  let cachedBefore: TableMetadata | null | undefined = undefined;
  let cachedDraft: TableDraft | undefined = undefined;
  let cachedPlan: SchemaDiffPlan = { statements: [], requiresRebuild: false, warnings: [] };

  const diffPlan = (): SchemaDiffPlan => {
    const before = beforeMeta();
    const cur = draft();
    if (before === cachedBefore && cur === cachedDraft) return cachedPlan;
    cachedBefore = before;
    cachedDraft = cur;
    try {
      cachedPlan = nativeApi.diffTable(before, cur);
    } catch (err) {
      cachedPlan = {
        statements: [],
        requiresRebuild: false,
        warnings: [err instanceof Error ? err.message : String(err)],
      };
    }
    return cachedPlan;
  };

  const hasChanges = () => diffPlan().statements.length > 0;

  effect(() => {
    updateWorkspaceTab(props.tab.id, { dirty: hasChanges() });
  });

  const applyDraft = async () => {
    const c = conn();
    if (!c || !hasChanges()) return;
    saving.set(true);
    errorMsg.set(null);
    successMsg.set(null);
    try {
      const applied = await nativeApi.applyTableDraft(
        c.id,
        beforeMeta(),
        draft(),
        props.tab.database ?? c.database ?? null,
      );
      successMsg.set(
        t("designer.applied_statements", { count: String(applied.statements.length) }),
      );
      const nextName = draft().name;
      updateWorkspaceTab(props.tab.id, {
        objectName: nextName,
        title: t("designer.table_title_edit", { name: nextName }),
        dirty: false,
      });
      await loadExisting(nextName);
      await refreshAllObjects(
        c.id,
        props.tab.database ?? c.database ?? null,
        props.tab.schema ?? null,
      );
    } catch (err) {
      errorMsg.set(err instanceof Error ? err.message : String(err));
    } finally {
      saving.set(false);
    }
  };

  const discardChanges = () => {
    const meta = beforeMeta();
    if (!meta) return;
    draft.set(metadataToDraft(meta));
    errorMsg.set(null);
    successMsg.set(null);
  };

  effect(() => {
    if (activeTabId() !== props.tab.id) return;
    registerGlobalActionHandlers({
      onSaveOrApply: () => void applyDraft(),
    });
  });

  const updateColumn = (idx: number, patch: Partial<ColumnDraft>) => {
    draft.update((d) => {
      const col = d.columns[idx];
      if (!col) return d;
      const columns = d.columns.map((c, i) => (i === idx ? { ...c, ...patch } : c));
      let { indexes, foreignKeys } = d;
      const renamed = patch.name !== undefined && patch.name !== col.name;
      const collides =
        renamed && d.columns.some((c, ci) => ci !== idx && c.name === patch.name);
      if (renamed && !collides && col.name.trim()) {
        const oldName = col.name;
        const newName = patch.name!;
        indexes = indexes.map((ix) => ({
          ...ix,
          columns: ix.columns.map((cn) => (cn === oldName ? newName : cn)),
          includeColumns: (ix.includeColumns ?? []).map((cn) =>
            cn === oldName ? newName : cn,
          ),
        }));
        foreignKeys = foreignKeys.map((fk) => ({
          ...fk,
          columns: fk.columns.map((cn) => (cn === oldName ? newName : cn)),
        }));
      }
      return { ...d, columns, indexes, foreignKeys };
    });
  };

  const addColumn = (insertAfterIdx?: number) => {
    draft.update((d) => {
      let n = d.columns.length + 1;
      let colName = `col_${n}`;
      while (d.columns.some((c) => c.name === colName)) {
        colName = `col_${++n}`;
      }
      const nextCol = tagNewColumn({
        originalName: null,
        name: colName,
        ...defaultColumnType(d.dialect),
        typeSchema: null,
        typeScale: null,
        typeSuffix: null,
        identityKind: null,
        nullable: true,
        primaryKey: false,
        autoIncrement: false,
        defaultValue: null,
        comment: null,
      });
      const columns = [...d.columns];
      if (
        insertAfterIdx !== undefined &&
        insertAfterIdx >= 0 &&
        insertAfterIdx < columns.length
      ) {
        columns.splice(insertAfterIdx + 1, 0, nextCol);
      } else {
        columns.push(nextCol);
      }
      return { ...d, columns };
    });
  };

  const moveColumn = (idx: number, delta: -1 | 1) => {
    draft.update((d) => {
      const target = idx + delta;
      if (target < 0 || target >= d.columns.length) return d;
      const next = [...d.columns];
      const [item] = next.splice(idx, 1);
      next.splice(target, 0, item);
      return { ...d, columns: next };
    });
  };

  const removeColumn = (idx: number) => {
    draft.update((d) => {
      const col = d.columns[idx];
      if (!col || d.columns.length <= 1) return d;
      const columns = d.columns.filter((_, i) => i !== idx);
      const indexes = d.indexes.filter((ix) => !ix.columns.includes(col.name));
      const foreignKeys = d.foreignKeys.filter((fk) => !fk.columns.includes(col.name));
      return { ...d, columns, indexes, foreignKeys };
    });
  };

  const setColumnUnique = (columnName: string, unique: boolean) => {
    draft.update((d) => {
      const at = d.indexes.findIndex(
        (ix) =>
          ix.unique && !ix.primary && ix.columns.length === 1 && ix.columns[0] === columnName,
      );
      if (!unique) {
        return at < 0 ? d : { ...d, indexes: d.indexes.filter((_, i) => i !== at) };
      }
      if (at >= 0) return d;
      const base = `uq_${d.name}_${columnName}`;
      let name = base.slice(0, 64);
      let suffix = 2;
      while (d.indexes.some((ix) => ix.name === name)) {
        const tail = `_${suffix++}`;
        name = base.slice(0, 64 - tail.length) + tail;
      }
      return {
        ...d,
        indexes: [
          ...d.indexes,
          {
            name,
            columns: [columnName],
            unique: true,
            primary: false,
            method: d.dialect === "postgres" ? "btree" : null,
            predicate: null,
            constraintName: null,
            includeColumns: [],
          },
        ],
      };
    });
  };

  return (
    <View class="flex-1 bg-background" testID="table-designer">
      <View class="flex-row items-center justify-between gap-2 border-b border-border bg-surface-subtle px-3 py-2">
        <View class="flex-row items-center gap-2">
          <Icon name="wrench" size={14} tone="primary" />
          <Text class="text-xs font-medium text-muted-foreground">
            {t("designer.table_name_label")}
          </Text>
          <TextInput
            value={draft().name}
            onChange={(v) => draft.update((d) => ({ ...d, name: v }))}
            accessibilityLabel={t("designer.table_name_label")}
            monospace
            size="xs"
            class="w-48"
          />
          <Badge label={dialect().toUpperCase()} tone="neutral" />
          <If when={diffPlan().requiresRebuild}>
            <Badge label="SQLite Rebuild" tone="warning" />
          </If>
        </View>

        <View class="flex-row items-center gap-1.5">
          <If when={beforeMeta() != null}>
            <RefreshButton
              size="xs"
              loading={loading()}
              tooltip={t("common.refresh")}
              accessibilityLabel={t("common.refresh")}
              onPress={() => {
                const name = beforeMeta()?.name;
                if (name) void loadExisting(name);
              }}
            />
          </If>
          <If when={beforeMeta() != null && hasChanges()}>
            <Button
              size="xs"
              variant="ghost"
              label={t("common.discard")}
              onPress={discardChanges}
            />
          </If>
          <Button
            size="xs"
            variant="primary"
            icon="save"
            busy={saving()}
            disabled={!hasChanges() || loading()}
            label={
              hasChanges()
                ? `${t("common.save")} (${diffPlan().statements.length})`
                : t("common.save")
            }
            onPress={() => void applyDraft()}
          />
        </View>
      </View>

      <If when={diffPlan().requiresRebuild}>
        <View class="flex-row items-center gap-1.5 border-b border-warning/30 bg-warning/10 px-3 py-1.5">
          <Icon name="alert-triangle" size={13} tone="warning" />
          <Text class="text-xs text-warning">{t("designer.sqlite_rebuild_notice")}</Text>
        </View>
      </If>
      <If when={errorMsg()}>
        {(err) => <ErrorBanner message={err()} mono onDismiss={() => errorMsg.set(null)} />}
      </If>
      <If when={successMsg()}>
        {(msg) => (
          <View class="flex-row items-center justify-between border-b border-success/30 bg-success/10 px-3 py-1.5">
            <Text class="flex-1 text-xs text-success">{msg()}</Text>
            <IconButton
              icon="x"
              size="xs"
              accessibilityLabel={t("common.close")}
              onPress={() => successMsg.set(null)}
            />
          </View>
        )}
      </If>

      <View class="border-b border-border bg-surface-subtle/60 px-3">
        <Tabs
          variant="underline"
          value={activeSection()}
          items={[
            { id: "columns", label: t("designer.tab_columns"), badge: String(draft().columns.length) },
            { id: "indexes", label: t("designer.tab_indexes"), badge: String(draft().indexes.length) },
            { id: "fks", label: t("designer.tab_foreign_keys"), badge: String(draft().foreignKeys.length) },
            { id: "checks", label: t("designer.tab_checks"), badge: String(draft().checks.length) },
            { id: "triggers", label: t("designer.tab_triggers"), badge: String(draft().triggers.length) },
            { id: "options", label: t("designer.tab_options") },
            {
              id: "sql",
              label: t("designer.tab_sql_preview"),
              badge: hasChanges() ? String(diffPlan().statements.length) : undefined,
            },
          ]}
          onChange={(id) => activeSection.set(id as DesignerSection)}
        />
      </View>

      <If when={activeSection() === "columns"}>
        <ColumnsGrid
          dialect={dialect()}
          draft={draft()}
          onUpdateColumn={updateColumn}
          onAddColumn={addColumn}
          onMoveColumn={moveColumn}
          onRemoveColumn={removeColumn}
          onSetColumnUnique={setColumnUnique}
        />
      </If>

      <If when={activeSection() === "indexes"}>
        <IndexesTab
          dialect={dialect()}
          draft={draft()}
          onPatchDraft={(patch) => draft.update((d) => ({ ...d, ...patch }))}
        />
      </If>

      <If when={activeSection() === "fks"}>
        <ForeignKeysTab
          connectionId={props.tab.connectionId}
          database={props.tab.database ?? conn()?.database ?? null}
          dialect={dialect()}
          draft={draft()}
          onPatchDraft={(patch) => draft.update((d) => ({ ...d, ...patch }))}
        />
      </If>

      <DesignerSubTabs
        activeSection={activeSection()}
        dialect={dialect()}
        draft={draft()}
        diffPlan={diffPlan()}
        hasChanges={hasChanges()}
        onPatchDraft={(patch) => draft.update((d) => ({ ...d, ...patch }))}
      />
    </View>
  );
}
