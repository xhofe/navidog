import { cleanup, effect, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import {
  Badge,
  Button,
  ErrorBanner,
  Icon,
  IconButton,
  RefreshButton,
  SearchInput,
  Tabs,
  TextInput,
} from "../../../components";
import {
  nativeApi,
  type ColumnDraft,
  type Dialect,
  type SchemaDiffPlan,
  type TableDraft,
  type TableMetadata,
} from "../../../lib/native";
import { registerTabActionHandlers } from "../../../lib/shortcuts";
import { clearTabStagedChanges, setTabStagedChanges } from "../../../stores/activeChanges";
import { beginConnectionActivity, connections, refreshAllObjects } from "../../../stores/connections";
import { guardWriteAction } from "../../../stores/safeMode";
import { updateWorkspaceTab, type WorkspaceTab } from "../../../stores/workspace";
import { getFocusedWorkspaceSession } from "../../../stores/workspaceSessions";
import { ColumnsGrid } from "./ColumnsGrid";
import { createEmptyDraft, defaultColumnType, metadataToDraft, tagNewColumn } from "./columnTypes";
import { DesignerSubTabs } from "./DesignerSubTabs";
import { ForeignKeysTab } from "./ForeignKeysTab";
import { IndexesTab } from "./IndexesTab";

export type DesignerSection =
  | "columns"
  | "indexes"
  | "fks"
  | "checks"
  | "triggers"
  | "options"
  | "sql";

export interface EmbeddedDesignerHandle {
  addColumn: () => void;
  addIndex: () => void;
  undo: () => void;
  apply: () => Promise<void>;
  getDraft: () => TableDraft;
  getMetadata: () => TableMetadata | null;
  hasChanges: () => boolean;
  setTriggers: (triggers: TableDraft["triggers"]) => void;
}

/**
 * Navicat-style Table Designer with tabs for Columns, Indexes, Foreign Keys, Checks,
 * Triggers, Options, and live dialect DDL Preview.
 */
export interface TableDesignerProps {
  tab: WorkspaceTab;
  /** When rendered inline inside TableViewer's Structure mode, keep the parent tab title intact. */
  embedded?: boolean;
  /** False while an embedded designer stays mounted behind Data mode to preserve its draft. */
  active?: boolean;
  /** Controlled section when embedded inside TableViewer (Structure / Index / Triggers / DDL / Checks). */
  section?: DesignerSection;
  /** Registers imperative actions (`+ Column`, `+ Index`) for the TablePlus bottom bar. */
  onRegisterHandle?: (handle: EmbeddedDesignerHandle | null) => void;
  /** Called after schema changes are applied successfully. */
  onStructureSaved?: () => void;
  /** Notifies parent when the live draft/metadata/dirty state changes (for bottom-bar popovers). */
  onStateChange?: (state: {
    draft: TableDraft;
    metadata: TableMetadata | null;
    hasChanges: boolean;
  }) => void;
}

const MAX_DRAFT_UNDO_STEPS = 80;

export function TableDesigner(props: TableDesignerProps) {
  const conn = () => connections().find((c) => c.id === props.tab.connectionId);
  const dialect = (): Dialect => conn()?.dialect ?? "sqlite";

  const beforeMeta = signal<TableMetadata | null>(null);
  const draft = signal<TableDraft>(
    createEmptyDraft(dialect(), props.tab.database ?? conn()?.database, props.tab.schema),
  );
  const undoStack: TableDraft[] = [];
  const activeSection = signal<DesignerSection>("columns");
  const currentSection = (): DesignerSection => props.section ?? activeSection();
  const searchText = signal("");
  const focusLastColumnNonce = signal(0);
  const focusLastIndexNonce = signal(0);
  const loading = signal(false);
  const saving = signal(false);
  const errorMsg = signal<string | null>(null);
  const successMsg = signal<string | null>(null);

  const baselineDraft = (): TableDraft | null => {
    const meta = beforeMeta();
    return meta ? metadataToDraft(meta) : null;
  };

  const mutateDraft = (updater: (prev: TableDraft) => TableDraft) => {
    const prev = draft();
    const next = updater(prev);
    if (next === prev) return;
    if (undoStack.length >= MAX_DRAFT_UNDO_STEPS) {
      undoStack.shift();
    }
    undoStack.push(prev);
    draft.set(next);
  };

  const undoDraft = () => {
    const prev = undoStack.pop();
    if (!prev) return;
    draft.set(prev);
    errorMsg.set(null);
    successMsg.set(null);
  };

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
      undoStack.length = 0;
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
    if (!props.embedded) {
      updateWorkspaceTab(props.tab.id, { dirty: hasChanges() });
    }
  });

  effect(() => {
    props.onStateChange?.({
      draft: draft(),
      metadata: beforeMeta(),
      hasChanges: hasChanges(),
    });
  });

  effect(() => {
    if (props.active === false) return;
    const plan = diffPlan();
    const c = conn();
    if (!c) return;
    setTabStagedChanges({
      tabId: props.tab.id,
      connectionId: c.id,
      database: props.tab.database ?? c.database ?? null,
      count: plan.statements.length,
      applying: saving(),
      getPreviewSql: () => diffPlan().statements,
      discard: discardChanges,
      undo: undoDraft,
      commit: () => applyDraft(),
    });
  });

  cleanup(() => {
    props.onRegisterHandle?.(null);
    if (!props.embedded) {
      clearTabStagedChanges(props.tab.id);
    }
  });

  const applyDraft = async () => {
    const c = conn();
    if (!c || !hasChanges()) return;
    // Capture the exact metadata & draft snapshots approved in Safe Mode so a concurrent
    // undo/edit while the prompt is open cannot execute a different DDL plan.
    const metaSnapshot = beforeMeta();
    const draftSnapshot = draft();
    const plan = nativeApi.diffTable(metaSnapshot, draftSnapshot);
    if (plan.statements.length === 0) return;
    const allowed = await guardWriteAction({
      connection: c,
      actionLabel: t("safe_mode.action_schema_change", { table: draftSnapshot.name }),
      sqlStatements: plan.statements,
      riskLevel: "ddl",
      onBlocked: (msg) => errorMsg.set(msg),
    });
    if (!allowed) return;
    saving.set(true);
    errorMsg.set(null);
    successMsg.set(null);
    const finishActivity = beginConnectionActivity(c.id);
    try {
      const applied = await nativeApi.applyTableDraft(
        c.id,
        metaSnapshot,
        draftSnapshot,
        props.tab.database ?? c.database ?? null,
      );
      successMsg.set(
        t("designer.applied_statements", { count: String(applied.statements.length) }),
      );
      const nextName = draftSnapshot.name;
      if (props.embedded) {
        updateWorkspaceTab(props.tab.id, { objectName: nextName, title: nextName });
      } else {
        updateWorkspaceTab(props.tab.id, {
          objectName: nextName,
          title: t("designer.table_title_edit", { name: nextName }),
          dirty: false,
        });
      }
      await loadExisting(nextName);
      await refreshAllObjects(
        c.id,
        props.tab.database ?? c.database ?? null,
        props.tab.schema ?? null,
      );
      props.onStructureSaved?.();
    } catch (err) {
      errorMsg.set(err instanceof Error ? err.message : String(err));
    } finally {
      finishActivity();
      saving.set(false);
    }
  };

  const discardChanges = () => {
    const meta = beforeMeta();
    if (!meta) return;
    undoStack.length = 0;
    draft.set(metadataToDraft(meta));
    errorMsg.set(null);
    successMsg.set(null);
  };

  effect(() => {
    if (props.embedded) return;
    return registerTabActionHandlers(props.tab.id, {
      onSaveOrApply: () => void applyDraft(),
      onUndo: () => undoDraft(),
      onRefresh: () => {
        const name = beforeMeta()?.name ?? props.tab.objectName;
        if (name) void loadExisting(name);
      },
    });
  });

  const updateColumn = (idx: number, patch: Partial<ColumnDraft>) => {
    mutateDraft((d) => {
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
    mutateDraft((d) => {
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
        characterSet: null,
        collation: null,
        extra: null,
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
    mutateDraft((d) => {
      const target = idx + delta;
      if (target < 0 || target >= d.columns.length) return d;
      const next = [...d.columns];
      const [item] = next.splice(idx, 1);
      next.splice(target, 0, item);
      return { ...d, columns: next };
    });
  };

  const removeColumn = (idx: number) => {
    mutateDraft((d) => {
      const col = d.columns[idx];
      if (!col || d.columns.length <= 1) return d;
      const columns = d.columns.filter((_, i) => i !== idx);
      const indexes = d.indexes.filter((ix) => !ix.columns.includes(col.name));
      const foreignKeys = d.foreignKeys.filter((fk) => !fk.columns.includes(col.name));
      return { ...d, columns, indexes, foreignKeys };
    });
  };

  const setColumnUnique = (columnName: string, unique: boolean) => {
    mutateDraft((d) => {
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

  const addIndex = () => {
    searchText.set("");
    mutateDraft((d) => {
      const firstCol = d.columns.find((col) => col.name.trim())?.name ?? "id";
      const nextIdx = d.indexes.length + 1;
      return {
        ...d,
        indexes: [
          ...d.indexes,
          {
            name: `idx_${d.name || "table"}_${nextIdx}`,
            columns: [firstCol],
            unique: false,
            primary: false,
            method: d.dialect === "postgres" ? "btree" : null,
            predicate: null,
            constraintName: null,
            includeColumns: [],
          },
        ],
      };
    });
    focusLastIndexNonce.update((v) => v + 1);
  };

  props.onRegisterHandle?.({
    addColumn: () => {
      searchText.set("");
      addColumn();
      focusLastColumnNonce.update((v) => v + 1);
    },
    addIndex,
    undo: undoDraft,
    apply: applyDraft,
    getDraft: () => draft(),
    getMetadata: () => beforeMeta(),
    hasChanges,
    setTriggers: (triggers) => mutateDraft((d) => ({ ...d, triggers })),
  });

  const primaryKeyColumns = () => draft().columns.filter((c) => c.primaryKey).map((c) => c.name);
  const tableNameDirty = () => {
    const meta = beforeMeta();
    return Boolean(meta && meta.name !== draft().name);
  };

  return (
    <View class="flex-1 bg-background" testID="table-designer">
      <If when={props.embedded}>
        <View class="flex-row items-center justify-between gap-3 border-b border-hairline bg-surface-subtle/60 px-3 py-1.5">
          <View class="min-w-0 flex-1 flex-row items-center gap-2">
            <Text class="text-xs text-muted-foreground">{t("designer.table_name_short")}</Text>
            <TextInput
              value={draft().name}
              onChange={(v) => mutateDraft((d) => ({ ...d, name: v }))}
              accessibilityLabel={t("designer.table_name_label")}
              monospace
              size="xs"
              class={`w-56 ${tableNameDirty() ? "border-warning/60 bg-dirty/80" : ""}`}
            />
            <If when={currentSection() === "columns" && primaryKeyColumns().length > 0}>
              <Text class="ml-1 text-xs text-muted-foreground">{t("designer.primary_short")}</Text>
              <View class="flex-row items-center gap-1">
                <Each of={primaryKeyColumns()} key={(pk) => pk}>
                  {(pk) => <Badge label={pk()} tone="pk" />}
                </Each>
              </View>
            </If>
          </View>
          <If when={currentSection() === "columns" || currentSection() === "indexes"}>
            <SearchInput
              value={searchText()}
              onChange={(v: string) => searchText.set(v)}
              placeholder={
                currentSection() === "indexes"
                  ? t("designer.search_index_placeholder")
                  : t("designer.search_column_placeholder")
              }
              class="w-52"
            />
          </If>
        </View>
      </If>
      <If when={!props.embedded}>
      <View class="flex-row items-center justify-between gap-2 border-b border-border bg-surface-subtle px-3 py-2">
        <View class="flex-row items-center gap-2">
          <Icon name="wrench" size={14} tone="primary" />
          <Text class="text-xs font-medium text-muted-foreground">
            {t("designer.table_name_label")}
          </Text>
          <TextInput
            value={draft().name}
            onChange={(v) => mutateDraft((d) => ({ ...d, name: v }))}
            accessibilityLabel={t("designer.table_name_label")}
            monospace
            size="xs"
            class={`w-48 ${tableNameDirty() ? "border-warning/60 bg-dirty/80" : ""}`}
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
      </If>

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

      <If when={!props.embedded}>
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
      </If>

      <If when={currentSection() === "columns"}>
        <ColumnsGrid
          tabId={props.tab.id}
          readOnly={Boolean(conn()?.readOnly)}
          dialect={dialect()}
          draft={draft()}
          baseline={baselineDraft()}
          searchText={props.embedded ? searchText() : ""}
          focusLastNonce={focusLastColumnNonce()}
          onUpdateColumn={updateColumn}
          onAddColumn={addColumn}
          onMoveColumn={moveColumn}
          onRemoveColumn={removeColumn}
          onSetColumnUnique={setColumnUnique}
        />
      </If>

      <If when={currentSection() === "indexes"}>
        <IndexesTab
          tabId={props.tab.id}
          readOnly={Boolean(conn()?.readOnly)}
          dialect={dialect()}
          draft={draft()}
          baseline={baselineDraft()}
          searchText={props.embedded ? searchText() : ""}
          focusLastNonce={focusLastIndexNonce()}
          onPatchDraft={(patch) => mutateDraft((d) => ({ ...d, ...patch }))}
        />
      </If>

      <If when={currentSection() === "fks"}>
        <ForeignKeysTab
          connectionId={props.tab.connectionId}
          database={props.tab.database ?? conn()?.database ?? null}
          dialect={dialect()}
          draft={draft()}
          onPatchDraft={(patch) => mutateDraft((d) => ({ ...d, ...patch }))}
        />
      </If>

      <DesignerSubTabs
        activeSection={currentSection()}
        dialect={dialect()}
        draft={draft()}
        diffPlan={diffPlan()}
        hasChanges={hasChanges()}
        onPatchDraft={(patch) => mutateDraft((d) => ({ ...d, ...patch }))}
      />
    </View>
  );
}
