import { effect, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import {
  Badge,
  Button,
  ErrorBanner,
  Icon,
  IconButton,
  LoadingIndicator,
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
import { DesignerSubTabs } from "./DesignerSubTabs";

interface StructuredTypeDefault {
  typeBase: string;
  typeLength: number | null;
  dataType: string;
}

function defaultColumnType(dialect: Dialect): StructuredTypeDefault {
  if (dialect === "sqlite") return { typeBase: "TEXT", typeLength: null, dataType: "TEXT" };
  if (dialect === "postgres") {
    return { typeBase: "varchar", typeLength: 255, dataType: "varchar(255)" };
  }
  return { typeBase: "varchar", typeLength: 255, dataType: "varchar(255)" };
}

function defaultIdType(dialect: Dialect): StructuredTypeDefault {
  if (dialect === "sqlite") return { typeBase: "INTEGER", typeLength: null, dataType: "INTEGER" };
  if (dialect === "postgres") return { typeBase: "int8", typeLength: null, dataType: "int8" };
  return { typeBase: "bigint", typeLength: null, dataType: "bigint" };
}

function createEmptyDraft(
  dialect: Dialect,
  database?: string | null,
  schema?: string | null,
): TableDraft {
  return {
    dialect,
    database: database ?? null,
    schema: schema ?? null,
    name: "new_table",
    engine: dialect === "mysql" || dialect === "mariadb" ? "InnoDB" : null,
    charset: dialect === "mysql" || dialect === "mariadb" ? "utf8mb4" : null,
    collation: null,
    comment: null,
    primaryKeyName: null,
    columns: [
      {
        originalName: null,
        name: "id",
        ...defaultIdType(dialect),
        typeSchema: null,
        typeScale: null,
        typeSuffix: null,
        identityKind: null,
        nullable: false,
        primaryKey: true,
        autoIncrement: true,
        defaultValue: null,
        comment: null,
      },
    ],
    indexes: [],
    foreignKeys: [],
    checks: [],
    triggers: [],
  };
}

function metadataToDraft(meta: TableMetadata): TableDraft {
  return {
    dialect: meta.dialect,
    database: meta.database ?? null,
    schema: meta.schema ?? null,
    name: meta.name,
    engine: meta.engine ?? null,
    charset: meta.charset ?? null,
    collation: meta.collation ?? null,
    comment: meta.comment ?? null,
    primaryKeyName: meta.primaryKeyName ?? null,
    columns: meta.columns.map((c) => ({
      originalName: c.name,
      name: c.name,
      dataType: c.dataType,
      typeBase: c.typeBase,
      typeSchema: c.typeSchema ?? null,
      typeLength: c.typeLength ?? null,
      typeScale: c.typeScale ?? null,
      typeSuffix: c.typeSuffix ?? null,
      identityKind: c.identityKind ?? null,
      nullable: c.nullable,
      primaryKey: c.primaryKey,
      autoIncrement: c.autoIncrement,
      defaultValue: c.defaultValue ?? null,
      comment: c.comment ?? null,
    })),
    indexes: meta.indexes.map((i) => ({ ...i, columns: [...i.columns] })),
    foreignKeys: meta.foreignKeys.map((fk) => ({
      ...fk,
      columns: [...fk.columns],
      refColumns: [...fk.refColumns],
    })),
    checks: meta.checks.map((c) => ({ ...c })),
    triggers: meta.triggers.map((tr) => ({ ...tr })),
  };
}

/**
 * Structured Table Designer with tabs for Columns, Indexes, Foreign Keys, Checks, Triggers,
 * Options, and live dialect DDL Preview (including transactional SQLite table rebuilds).
 */
export function TableDesigner(props: { tab: WorkspaceTab }) {
  const conn = () => connections().find((c) => c.id === props.tab.connectionId);
  const dialect = (): Dialect => conn()?.dialect ?? "sqlite";

  const beforeMeta = signal<TableMetadata | null>(null);
  const draft = signal<TableDraft>(
    createEmptyDraft(dialect(), props.tab.database ?? conn()?.database, props.tab.schema),
  );
  const activeSection = signal<
    "columns" | "indexes" | "fks" | "checks" | "triggers" | "options" | "sql"
  >("columns");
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

  // Memoize native diffTable by `(beforeMeta, draft)` reference identity so multiple UI readers
  // in a single render share one native diff call instead of repeating ~6x per edit.
  let cachedBefore: TableMetadata | null | undefined = undefined;
  let cachedDraft: TableDraft | undefined = undefined;
  let cachedPlan: SchemaDiffPlan = { statements: [], requiresRebuild: false, warnings: [] };

  const diffPlan = (): SchemaDiffPlan => {
    const before = beforeMeta();
    const cur = draft();
    if (before === cachedBefore && cur === cachedDraft) {
      return cachedPlan;
    }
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
      successMsg.set(`Applied ${applied.statements.length} DDL statement(s).`);
      const nextName = draft().name;
      updateWorkspaceTab(props.tab.id, {
        objectName: nextName,
        title: t("designer.table_title_edit", { name: nextName }),
        dirty: false,
      });
      await loadExisting(nextName);
      await refreshAllObjects(c.id, props.tab.database ?? c.database ?? null, props.tab.schema ?? null);
    } catch (err) {
      errorMsg.set(err instanceof Error ? err.message : String(err));
    } finally {
      saving.set(false);
    }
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
      // Reject a rename onto another column's name: while typing, a transient
      // duplicate would make name-based reference rewriting hit the wrong column.
      if (
        patch.name !== undefined &&
        patch.name !== col.name &&
        d.columns.some((c, ci) => ci !== idx && c.name === patch.name)
      ) {
        return d;
      }
      const columns = d.columns.map((c, i) => (i === idx ? { ...c, ...patch } : c));
      // Keep index/FK references attached to a renamed column (even through
      // an empty intermediate name while the field is being edited).
      let { indexes, foreignKeys } = d;
      if (patch.name !== undefined && patch.name !== col.name) {
        const oldName = col.name;
        const newName = patch.name;
        indexes = indexes.map((ix) => ({
          ...ix,
          columns: ix.columns.map((cn) => (cn === oldName ? newName : cn)),
        }));
        foreignKeys = foreignKeys.map((fk) => ({
          ...fk,
          columns: fk.columns.map((cn) => (cn === oldName ? newName : cn)),
        }));
      }
      return { ...d, columns, indexes, foreignKeys };
    });
  };

  const addColumn = () => {
    draft.update((d) => ({
      ...d,
      columns: [
        ...d.columns,
        {
          originalName: null,
          name: `col_${d.columns.length + 1}`,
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
        },
      ],
    }));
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
      // Drop indexes/FKs that referenced the removed column. A composite FK
      // reduced to a subset would mismatch refColumns arity, so drop it whole.
      const indexes = d.indexes.filter((ix) => !ix.columns.includes(col.name));
      const foreignKeys = d.foreignKeys.filter((fk) => !fk.columns.includes(col.name));
      return { ...d, columns, indexes, foreignKeys };
    });
  };

  // Column-level Unique maps to a single-column unique index (no extra protocol).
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
      // MySQL caps index names at 64 chars; truncate before de-duplicating.
      const base = `uq_${d.name}_${columnName}`;
      let name = base.slice(0, 64);
      let suffix = 2;
      while (d.indexes.some((ix) => ix.name === name)) {
        const tail = `_${suffix++}`;
        name = base.slice(0, 64 - tail.length) + tail;
      }
      return {
        ...d,
        indexes: [...d.indexes, { name, columns: [columnName], unique: true, primary: false, method: null }],
      };
    });
  };

  return (
    <View class="flex-1 bg-background" testID="table-designer">
      {/* Header toolbar */}
      <View class="flex-row items-center justify-between gap-2 border-b border-border bg-surface-subtle px-3 py-2">
        <View class="flex-row items-center gap-2">
          <Icon name="wrench" size={14} tone="primary" />
          <Text class="text-xs font-medium text-muted-foreground">{t("designer.table_name_label")}</Text>
          <TextInput
            value={draft().name}
            onChange={(v) => draft.update((d) => ({ ...d, name: v }))}
            monospace
            class="w-48"
          />
          <Badge label={dialect().toUpperCase()} tone="neutral" />
          <If when={diffPlan().requiresRebuild}>
            <Badge label="SQLite Rebuild" tone="warning" />
          </If>
          <If when={loading()}>
            <LoadingIndicator label={t("app.loading")} />
          </If>
          <If when={saving()}>
            <LoadingIndicator label={t("app.saving")} />
          </If>
        </View>

        <View class="flex-row items-center gap-1.5">
          <Button
            size="xs"
            variant="ghost"
            label={t("designer.tab_sql_preview")}
            onPress={() => activeSection.set("sql")}
          />
          <Button
            size="xs"
            variant="primary"
            busy={saving()}
            disabled={!hasChanges() || loading()}
            label={t("common.apply")}
            onPress={() => void applyDraft()}
          />
        </View>
      </View>

      {/* Banners */}
      <If when={diffPlan().requiresRebuild}>
        <View class="flex-row items-center gap-1.5 border-b border-warning/30 bg-warning/10 px-3 py-1.5">
          <Icon name="alert-triangle" size={13} tone="warning" />
          <Text class="text-xs text-warning">{t("designer.sqlite_rebuild_notice")}</Text>
        </View>
      </If>
      <If when={errorMsg()}>
        {(err) => (
          <ErrorBanner message={err()} mono onDismiss={() => errorMsg.set(null)} />
        )}
      </If>
      <If when={successMsg()}>
        {(msg) => (
          <View class="flex-row items-center justify-between border-b border-success/30 bg-success/10 px-3 py-1.5">
            <Text class="flex-1 text-xs text-success">{msg()}</Text>
            <IconButton icon="x" size="xs" accessibilityLabel={t("common.close")} onPress={() => successMsg.set(null)} />
          </View>
        )}
      </If>

      {/* Section tabs */}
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
          onChange={(id) =>
            activeSection.set(
              id as "columns" | "indexes" | "fks" | "checks" | "triggers" | "options" | "sql",
            )
          }
        />
      </View>

      {/* COLUMNS TAB */}
      <If when={activeSection() === "columns"}>
        <ColumnsGrid
          dialect={dialect()}
          draft={draft()}
          onUpdateColumn={updateColumn}
          onAddColumn={addColumn}
          onMoveColumn={moveColumn}
          onRemoveColumn={removeColumn}
          onSetColumnUnique={setColumnUnique}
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
