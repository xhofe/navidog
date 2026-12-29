import { signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Select, TextInput } from "../../../components";
import { nativeApi, type Dialect, type ForeignKeyInfo, type TableDraft } from "../../../lib/native";
import {
  completionTableKey,
  databasesByConn,
  ensureObjectsLoaded,
  ensureSchemasLoaded,
  getCachedTableColumns,
  objectsByScope,
  schemasByConnDb,
  scopeKey,
  setCachedTableColumns,
} from "../../../stores/connections";
import {
  clampSelection,
  ColumnPickerInput,
  DESIGNER_HEADER_CELL,
  DesignerDetailPane,
  DesignerListTab,
  designerRowClass,
  designerRowNumClass,
} from "./DesignerGrid";

const FK_ACTIONS = [
  { value: "", label: "(Default)" },
  { value: "NO ACTION", label: "NO ACTION" },
  { value: "RESTRICT", label: "RESTRICT" },
  { value: "CASCADE", label: "CASCADE" },
  { value: "SET NULL", label: "SET NULL" },
  { value: "SET DEFAULT", label: "SET DEFAULT" },
];

function fkActionOptions(current: string | null | undefined) {
  const options = [...FK_ACTIONS];
  if (current && !FK_ACTIONS.some((o) => o.value === current)) {
    options.push({ value: current, label: current });
  }
  return options;
}

export interface ForeignKeysTabProps {
  connectionId: string;
  database: string | null;
  dialect: Dialect;
  draft: TableDraft;
  onPatchDraft: (patch: Partial<TableDraft>) => void;
}

/** Navicat-style master-detail Foreign Keys editor with table/schema/column quick pickers. */
export function ForeignKeysTab(props: ForeignKeysTabProps) {
  const selectedIdx = signal(0);
  // Plain JS set prevents duplicate in-flight fetches without reactive effect cycles.
  const pendingColumnFetches = new Set<string>();
  const refColumnsByKey = signal<Record<string, string[]>>({});

  const localColumnNames = () => props.draft.columns.map((c) => c.name).filter(Boolean);
  const firstColumn = () => localColumnNames()[0] ?? "id";

  const effectiveDb = (refSchema?: string | null): string | null => {
    if (props.dialect === "mysql" || props.dialect === "mariadb") {
      return refSchema ?? props.database ?? props.draft.database ?? null;
    }
    return props.database ?? props.draft.database ?? null;
  };

  const effectiveSchema = (refSchema?: string | null): string | null => {
    if (props.dialect === "mysql" || props.dialect === "mariadb") return null;
    return refSchema ?? props.draft.schema ?? null;
  };

  const prefetchSchemaAndTables = (refSchema?: string | null) => {
    if (!props.connectionId) return;
    const db = effectiveDb(refSchema);
    const sc = effectiveSchema(refSchema);
    if (props.dialect === "postgres" && db) {
      void ensureSchemasLoaded(props.connectionId, db);
    }
    void ensureObjectsLoaded(props.connectionId, db, sc);
  };

  const refTableKey = (refSchema: string | null | undefined, refTable: string) =>
    completionTableKey(
      props.connectionId,
      effectiveDb(refSchema),
      effectiveSchema(refSchema),
      refTable,
    );

  const loadRefColumns = async (
    refSchema: string | null | undefined,
    refTable: string,
    autoFillFkIdx?: number,
  ) => {
    const trimmed = refTable.trim();
    if (!props.connectionId || !trimmed) return;
    const key = refTableKey(refSchema, trimmed);
    const cached = getCachedTableColumns(key);
    if (cached) {
      if (!refColumnsByKey()[key]) {
        refColumnsByKey.update((m) => ({ ...m, [key]: cached }));
      }
      if (autoFillFkIdx !== undefined) {
        maybeAutoFillRefCols(autoFillFkIdx, trimmed, cached);
      }
      return;
    }
    if (pendingColumnFetches.has(key)) return;
    pendingColumnFetches.add(key);
    try {
      const meta = await nativeApi.describeTable(
        props.connectionId,
        trimmed,
        effectiveDb(refSchema),
        effectiveSchema(refSchema),
      );
      const cols = meta.columns.map((c) => c.name);
      setCachedTableColumns(key, cols);
      refColumnsByKey.update((m) => ({ ...m, [key]: cols }));
      if (autoFillFkIdx !== undefined) {
        const pkCols = meta.columns.filter((c) => c.primaryKey).map((c) => c.name);
        maybeAutoFillRefCols(autoFillFkIdx, trimmed, pkCols.length > 0 ? pkCols : cols.slice(0, 1));
      }
    } catch {
      // Table may not exist yet (e.g. forward reference); user can still type columns manually.
    } finally {
      pendingColumnFetches.delete(key);
    }
  };

  const maybeAutoFillRefCols = (fkIdx: number, expectedTable: string, suggested: string[]) => {
    if (suggested.length === 0) return;
    const fk = props.draft.foreignKeys[fkIdx];
    if (!fk || fk.refTable !== expectedTable) return;
    const isDefaultOrEmpty =
      fk.refColumns.length === 0 ||
      (fk.refColumns.length === 1 && fk.refColumns[0] === "id" && !suggested.includes("id"));
    if (isDefaultOrEmpty) {
      updateFk(fkIdx, { refColumns: suggested.slice(0, Math.max(1, fk.columns.length)) });
    }
  };

  // Warm schema & table lists for the current scope on tab mount.
  prefetchSchemaAndTables(props.draft.schema);

  const schemaOptions = (current: string | null | undefined) => {
    const names: string[] = [];
    if (props.dialect === "postgres") {
      const db = props.database ?? props.draft.database ?? "";
      for (const s of schemasByConnDb()[`${props.connectionId}::${db}`] ?? []) {
        names.push(s.name);
      }
    } else if (props.dialect === "mysql" || props.dialect === "mariadb") {
      for (const d of databasesByConn()[props.connectionId] ?? []) {
        names.push(d.name);
      }
    }
    const seen = new Set(names);
    if (current && !seen.has(current)) names.unshift(current);
    return names.map((name) => ({ value: name, label: name }));
  };

  const tableOptions = (refSchema: string | null | undefined, current: string) => {
    const db = effectiveDb(refSchema);
    const sc = effectiveSchema(refSchema);
    const list = objectsByScope()[scopeKey(props.connectionId, db, sc, "table")] ?? [];
    const names = list.map((o) => o.name);
    const seen = new Set(names);
    const sameSchema = !refSchema || refSchema === props.draft.schema;
    if (sameSchema && props.draft.name && !seen.has(props.draft.name)) {
      names.push(props.draft.name);
      seen.add(props.draft.name);
    }
    if (current && !seen.has(current)) names.unshift(current);
    return names.map((name) => ({ value: name, label: name }));
  };

  const refColumnOptions = (refSchema: string | null | undefined, refTable: string): string[] => {
    const trimmed = refTable.trim();
    if (!trimmed) return [];
    const sameSchema = !refSchema || refSchema === props.draft.schema;
    if (sameSchema && trimmed === props.draft.name) return localColumnNames();
    const key = refTableKey(refSchema, trimmed);
    return refColumnsByKey()[key] ?? getCachedTableColumns(key) ?? [];
  };

  const clampedIdx = () => clampSelection(selectedIdx(), props.draft.foreignKeys.length);
  const selected = (): ForeignKeyInfo | null => {
    const idx = clampedIdx();
    return idx >= 0 ? (props.draft.foreignKeys[idx] ?? null) : null;
  };

  const addFk = () => {
    const nextIdx = props.draft.foreignKeys.length;
    props.onPatchDraft({
      foreignKeys: [
        ...props.draft.foreignKeys,
        {
          name: `fk_${props.draft.name}_${nextIdx + 1}`,
          columns: [firstColumn()],
          refSchema: props.dialect === "sqlite" ? null : (props.draft.schema ?? null),
          refTable: "",
          refColumns: [],
          onUpdate: "NO ACTION",
          onDelete: "NO ACTION",
        },
      ],
    });
    selectedIdx.set(nextIdx);
  };

  const updateFk = (idx: number, patch: Partial<ForeignKeyInfo>) =>
    props.onPatchDraft({
      foreignKeys: props.draft.foreignKeys.map((item, i) =>
        i === idx ? { ...item, ...patch } : item,
      ),
    });

  const removeSelected = () => {
    const idx = clampedIdx();
    if (idx < 0) return;
    props.onPatchDraft({
      foreignKeys: props.draft.foreignKeys.filter((_, i) => i !== idx),
    });
    selectedIdx.set(Math.min(idx, props.draft.foreignKeys.length - 2));
  };

  return (
    <DesignerListTab
      count={props.draft.foreignKeys.length}
      countLabel={t("designer.fks_count", { count: String(props.draft.foreignKeys.length) })}
      addLabel={t("designer.add_fk")}
      emptyTitle={t("designer.empty_fks")}
      minWidthClass="min-w-[660px]"
      deleteDisabled={!selected()}
      onAdd={addFk}
      onDelete={removeSelected}
      header={
        <>
          <Text class={`${DESIGNER_HEADER_CELL} w-6 text-center`}>#</Text>
          <Text class={`${DESIGNER_HEADER_CELL} min-w-36 flex-1`}>{t("designer.fk_name")}</Text>
          <Text class={`${DESIGNER_HEADER_CELL} min-w-36 flex-1`}>{t("designer.fk_columns")}</Text>
          <Text class={`${DESIGNER_HEADER_CELL} min-w-36 flex-1`}>{t("designer.fk_ref_table")}</Text>
          <Text class={`${DESIGNER_HEADER_CELL} min-w-36 flex-1`}>{t("designer.fk_ref_columns")}</Text>
        </>
      }
      rows={
        <Each of={props.draft.foreignKeys} key={(_, i) => String(i)}>
          {(fk, i) => {
            const isSelected = () => clampedIdx() === i();
            const tblOpts = () => tableOptions(fk().refSchema, fk().refTable);
            return (
              <View
                onPress={() => {
                  selectedIdx.set(i());
                  prefetchSchemaAndTables(fk().refSchema);
                  void loadRefColumns(fk().refSchema, fk().refTable);
                }}
                class={designerRowClass(isSelected())}
              >
                <Text
                  class={designerRowNumClass(isSelected())}
                  style={{ fontVariant: ["tabular-nums"] }}
                >
                  {String(i() + 1)}
                </Text>
                <TextInput
                  value={fk().name}
                  onFocus={() => selectedIdx.set(i())}
                  onChange={(v) => {
                    selectedIdx.set(i());
                    updateFk(i(), { name: v });
                  }}
                  placeholder={t("designer.fk_name")}
                  accessibilityLabel={t("designer.fk_name")}
                  monospace
                  size="xs"
                  class="min-w-36 flex-1"
                />
                <ColumnPickerInput
                  values={fk().columns}
                  options={localColumnNames()}
                  onFocus={() => selectedIdx.set(i())}
                  onChange={(cols) => {
                    selectedIdx.set(i());
                    updateFk(i(), { columns: cols });
                  }}
                  placeholder="user_id"
                  accessibilityLabel={t("designer.fk_columns")}
                  class="min-w-36 flex-1"
                />
                <If when={tblOpts().length > 0}>
                  <Select
                    value={fk().refTable || null}
                    options={tblOpts()}
                    onChange={(v) => {
                      selectedIdx.set(i());
                      const nextTable = v ?? "";
                      updateFk(i(), { refTable: nextTable });
                      void loadRefColumns(fk().refSchema, nextTable, i());
                    }}
                    placeholder={t("designer.select_table")}
                    accessibilityLabel={t("designer.fk_ref_table")}
                    searchable
                    size="xs"
                    class="min-w-36 flex-1"
                  />
                </If>
                <If when={tblOpts().length === 0}>
                  <TextInput
                    value={fk().refTable}
                    onFocus={() => {
                      selectedIdx.set(i());
                      prefetchSchemaAndTables(fk().refSchema);
                    }}
                    onChange={(v) => {
                      selectedIdx.set(i());
                      updateFk(i(), { refTable: v });
                    }}
                    placeholder={t("designer.fk_ref_table")}
                    accessibilityLabel={t("designer.fk_ref_table")}
                    monospace
                    size="xs"
                    class="min-w-36 flex-1"
                  />
                </If>
                <ColumnPickerInput
                  values={fk().refColumns}
                  options={refColumnOptions(fk().refSchema, fk().refTable)}
                  onFocus={() => selectedIdx.set(i())}
                  onOpenPicker={() => void loadRefColumns(fk().refSchema, fk().refTable)}
                  onChange={(cols) => {
                    selectedIdx.set(i());
                    updateFk(i(), { refColumns: cols });
                  }}
                  placeholder="id"
                  accessibilityLabel={t("designer.fk_ref_columns")}
                  class="min-w-36 flex-1"
                />
              </View>
            );
          }}
        </Each>
      }
      detail={
        <If when={selected()}>
          {(sel) => {
            const scOpts = () => schemaOptions(sel().refSchema);
            return (
              <DesignerDetailPane
                icon="link"
                title={t("designer.fk_properties")}
                itemName={sel().name || "—"}
              >
                <View class="flex-row flex-wrap items-center gap-x-4 gap-y-2">
                  <If when={props.dialect !== "sqlite"}>
                    <View class="flex-row items-center gap-2">
                      <Text class="shrink-0 text-[11px] font-medium text-muted-foreground">
                        {t("designer.fk_ref_schema")}
                      </Text>
                      <If when={scOpts().length > 0}>
                        <Select
                          value={sel().refSchema ?? null}
                          options={scOpts()}
                          onChange={(v) => {
                            const nextSchema = v || null;
                            updateFk(clampedIdx(), { refSchema: nextSchema });
                            prefetchSchemaAndTables(nextSchema);
                          }}
                          placeholder={t("designer.select_schema")}
                          accessibilityLabel={t("designer.fk_ref_schema")}
                          searchable
                          size="xs"
                          class="w-36"
                        />
                      </If>
                      <If when={scOpts().length === 0}>
                        <TextInput
                          value={sel().refSchema ?? ""}
                          onFocus={() => prefetchSchemaAndTables(sel().refSchema)}
                          onChange={(v) => {
                            const nextSchema = v.trim() || null;
                            updateFk(clampedIdx(), { refSchema: nextSchema });
                            prefetchSchemaAndTables(nextSchema);
                          }}
                          placeholder={props.draft.schema ?? "public"}
                          accessibilityLabel={t("designer.fk_ref_schema")}
                          monospace
                          size="xs"
                          class="w-32"
                        />
                      </If>
                    </View>
                  </If>

                  <View class="flex-row items-center gap-2">
                    <Text class="shrink-0 text-[11px] font-medium text-muted-foreground">
                      {t("designer.fk_on_update")}
                    </Text>
                    <Select
                      value={sel().onUpdate ?? ""}
                      options={fkActionOptions(sel().onUpdate)}
                      onChange={(v) => updateFk(clampedIdx(), { onUpdate: v || null })}
                      accessibilityLabel={t("designer.fk_on_update")}
                      size="xs"
                      class="w-40"
                    />
                  </View>

                  <View class="flex-row items-center gap-2">
                    <Text class="shrink-0 text-[11px] font-medium text-muted-foreground">
                      {t("designer.fk_on_delete")}
                    </Text>
                    <Select
                      value={sel().onDelete ?? ""}
                      options={fkActionOptions(sel().onDelete)}
                      onChange={(v) => updateFk(clampedIdx(), { onDelete: v || null })}
                      accessibilityLabel={t("designer.fk_on_delete")}
                      size="xs"
                      class="w-40"
                    />
                  </View>
                </View>
              </DesignerDetailPane>
            );
          }}
        </If>
      }
    />
  );
}
