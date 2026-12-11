import { effect, signal, Scroll, Text, View } from "nsh";
import { t } from "nsh/i18n";
import {
  Badge,
  Button,
  Checkbox,
  EmptyState,
  IconButton,
  Select,
  TextInput,
} from "../../components";
import type { Dialect, ForeignKeyInfo, IndexInfo, TableDraft } from "../../lib/native";

const FK_ACTIONS = [
  { value: "", label: "(Default)" },
  { value: "NO ACTION", label: "NO ACTION" },
  { value: "RESTRICT", label: "RESTRICT" },
  { value: "CASCADE", label: "CASCADE" },
  { value: "SET NULL", label: "SET NULL" },
  { value: "SET DEFAULT", label: "SET DEFAULT" },
];

const PG_INDEX_METHODS = [
  { value: "btree", label: "btree" },
  { value: "hash", label: "hash" },
  { value: "gin", label: "gin" },
  { value: "gist", label: "gist" },
  { value: "spgist", label: "spgist" },
  { value: "brin", label: "brin" },
];

function fkActionOptions(current: string | null | undefined) {
  const options = [...FK_ACTIONS];
  if (current && !FK_ACTIONS.some((o) => o.value === current)) {
    options.push({ value: current, label: current });
  }
  return options;
}

function parseCommaList(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

/** Comma-separated identifier list that keeps trailing commas/spaces while editing. */
function CommaListInput(props: {
  values: string[];
  onChange: (next: string[]) => void;
  placeholder: string;
  accessibilityLabel: string;
  class?: string;
}) {
  const text = signal(props.values.join(", "));

  effect(() => {
    const ext = props.values;
    if (!sameList(parseCommaList(text()), ext)) {
      text.set(ext.join(", "));
    }
  });

  return (
    <TextInput
      value={text()}
      onChange={(v) => {
        text.set(v);
        props.onChange(parseCommaList(v));
      }}
      placeholder={props.placeholder}
      accessibilityLabel={props.accessibilityLabel}
      monospace
      size="xs"
      class={props.class}
    />
  );
}

export interface DesignerRelationsTabsProps {
  activeSection: string;
  dialect: Dialect;
  draft: TableDraft;
  onPatchDraft: (patch: Partial<TableDraft>) => void;
}

/** Indexes and Foreign Keys editor tabs for TableDesigner. */
export function DesignerRelationsTabs(props: DesignerRelationsTabsProps) {
  const firstColumn = () => props.draft.columns[0]?.name ?? "id";

  const addIndex = () =>
    props.onPatchDraft({
      indexes: [
        ...props.draft.indexes,
        {
          name: `idx_${props.draft.name}_${props.draft.indexes.length + 1}`,
          columns: [firstColumn()],
          unique: false,
          primary: false,
          method: props.dialect === "postgres" ? "btree" : null,
          predicate: null,
          constraintName: null,
          includeColumns: [],
        },
      ],
    });
  const updateIndex = (idx: number, patch: Partial<IndexInfo>) =>
    props.onPatchDraft({
      indexes: props.draft.indexes.map((item, i) => (i === idx ? { ...item, ...patch } : item)),
    });
  const removeIndex = (idx: number) =>
    props.onPatchDraft({ indexes: props.draft.indexes.filter((_, i) => i !== idx) });

  const addFk = () =>
    props.onPatchDraft({
      foreignKeys: [
        ...props.draft.foreignKeys,
        {
          name: `fk_${props.draft.name}_${props.draft.foreignKeys.length + 1}`,
          columns: [firstColumn()],
          refSchema: props.draft.schema ?? null,
          refTable: "",
          refColumns: ["id"],
          onUpdate: "NO ACTION",
          onDelete: "NO ACTION",
        },
      ],
    });
  const updateFk = (idx: number, patch: Partial<ForeignKeyInfo>) =>
    props.onPatchDraft({
      foreignKeys: props.draft.foreignKeys.map((item, i) =>
        i === idx ? { ...item, ...patch } : item,
      ),
    });
  const removeFk = (idx: number) =>
    props.onPatchDraft({
      foreignKeys: props.draft.foreignKeys.filter((_, i) => i !== idx),
    });

  return (
    <>
      <If when={props.activeSection === "indexes"}>
        <View class="flex-1">
          <View class="flex-row items-center justify-end border-b border-hairline bg-surface-subtle/30 px-3 py-1.5">
            <Button
              size="xs"
              variant="outline"
              icon="plus"
              label={t("designer.add_index")}
              onPress={addIndex}
            />
          </View>
          <If when={props.draft.indexes.length === 0}>
            <EmptyState title={t("designer.empty_indexes")} />
          </If>
          <If when={props.draft.indexes.length > 0}>
            <Scroll class="flex-1 p-3">
              <View class="gap-2">
                <Each of={props.draft.indexes} key={(_, i) => String(i)}>
                  {(idxItem, i) => (
                    <View class="gap-2 rounded-md border border-border bg-surface-subtle/40 p-2">
                      <If when={idxItem().primary}>
                        <View class="flex-row items-center justify-between gap-2">
                          <View class="flex-row items-center gap-2">
                            <Badge label="PRIMARY" tone="pk" />
                            <Text class="font-mono text-xs font-medium text-foreground">
                              {idxItem().name}
                            </Text>
                            <Text class="font-mono text-xs text-muted-foreground">
                              ({idxItem().columns.join(", ")})
                            </Text>
                          </View>
                          <Text class="text-[11px] text-muted-foreground">
                            {t("designer.idx_primary_managed")}
                          </Text>
                        </View>
                      </If>

                      <If when={!idxItem().primary}>
                        <View class="flex-row flex-wrap items-center gap-2">
                          <TextInput
                            value={idxItem().name}
                            onChange={(v) => updateIndex(i(), { name: v })}
                            placeholder={t("designer.idx_name")}
                            accessibilityLabel={t("designer.idx_name")}
                            monospace
                            size="xs"
                            class="w-44"
                          />
                          <CommaListInput
                            values={idxItem().columns}
                            onChange={(cols) => updateIndex(i(), { columns: cols })}
                            placeholder="col1, col2"
                            accessibilityLabel={t("designer.idx_columns")}
                            class="min-w-36 flex-1"
                          />
                          <Checkbox
                            checked={idxItem().unique}
                            onChange={(v) => updateIndex(i(), { unique: v })}
                            label={t("designer.idx_unique")}
                          />
                          <If when={props.dialect === "postgres"}>
                            <Select
                              value={(idxItem().method ?? "btree").toLowerCase()}
                              options={PG_INDEX_METHODS}
                              onChange={(v) => updateIndex(i(), { method: v || "btree" })}
                              accessibilityLabel={t("designer.idx_method")}
                              size="xs"
                              class="w-24"
                            />
                          </If>
                          <If when={props.dialect !== "postgres"}>
                            <TextInput
                              value={idxItem().method ?? ""}
                              onChange={(v) => updateIndex(i(), { method: v || null })}
                              placeholder="BTREE"
                              accessibilityLabel={t("designer.idx_method")}
                              monospace
                              size="xs"
                              class="w-24"
                            />
                          </If>
                          <IconButton
                            icon="trash"
                            size="xs"
                            accessibilityLabel={t("common.delete")}
                            onPress={() => removeIndex(i())}
                          />
                        </View>
                        <If when={props.dialect === "postgres" && !idxItem().constraintName}>
                          <View class="flex-row items-center gap-2">
                            <Text class="text-[11px] text-muted-foreground">
                              {t("designer.idx_predicate")}
                            </Text>
                            <TextInput
                              value={idxItem().predicate ?? ""}
                              onChange={(v) => updateIndex(i(), { predicate: v || null })}
                              placeholder="active = true"
                              accessibilityLabel={t("designer.idx_predicate")}
                              monospace
                              size="xs"
                              class="flex-1"
                            />
                          </View>
                        </If>
                      </If>
                    </View>
                  )}
                </Each>
              </View>
            </Scroll>
          </If>
        </View>
      </If>

      <If when={props.activeSection === "fks"}>
        <View class="flex-1">
          <View class="flex-row items-center justify-end border-b border-hairline bg-surface-subtle/30 px-3 py-1.5">
            <Button
              size="xs"
              variant="outline"
              icon="plus"
              label={t("designer.add_fk")}
              onPress={addFk}
            />
          </View>
          <If when={props.draft.foreignKeys.length === 0}>
            <EmptyState title={t("designer.empty_fks")} />
          </If>
          <If when={props.draft.foreignKeys.length > 0}>
            <Scroll class="flex-1 p-3">
              <View class="gap-2">
                <Each of={props.draft.foreignKeys} key={(_, i) => String(i)}>
                  {(fk, i) => (
                    <View class="gap-2 rounded-md border border-border bg-surface-subtle/40 p-2.5">
                      <View class="flex-row flex-wrap items-center gap-2">
                        <TextInput
                          value={fk().name}
                          onChange={(v) => updateFk(i(), { name: v })}
                          placeholder={t("designer.fk_name")}
                          accessibilityLabel={t("designer.fk_name")}
                          monospace
                          size="xs"
                          class="w-40"
                        />
                        <CommaListInput
                          values={fk().columns}
                          onChange={(cols) => updateFk(i(), { columns: cols })}
                          placeholder={t("designer.fk_columns")}
                          accessibilityLabel={t("designer.fk_columns")}
                          class="w-36"
                        />
                        <Text class="text-xs text-muted-foreground">→</Text>
                        <If when={props.dialect !== "sqlite"}>
                          <TextInput
                            value={fk().refSchema ?? ""}
                            onChange={(v) => updateFk(i(), { refSchema: v.trim() || null })}
                            placeholder={t("designer.fk_ref_schema")}
                            accessibilityLabel={t("designer.fk_ref_schema")}
                            monospace
                            size="xs"
                            class="w-24"
                          />
                        </If>
                        <TextInput
                          value={fk().refTable}
                          onChange={(v) => updateFk(i(), { refTable: v })}
                          placeholder={t("designer.fk_ref_table")}
                          accessibilityLabel={t("designer.fk_ref_table")}
                          monospace
                          size="xs"
                          class="w-36"
                        />
                        <CommaListInput
                          values={fk().refColumns}
                          onChange={(cols) => updateFk(i(), { refColumns: cols })}
                          placeholder={t("designer.fk_ref_columns")}
                          accessibilityLabel={t("designer.fk_ref_columns")}
                          class="min-w-28 flex-1"
                        />
                        <IconButton
                          icon="trash"
                          size="xs"
                          accessibilityLabel={t("common.delete")}
                          onPress={() => removeFk(i())}
                        />
                      </View>
                      <View class="flex-row flex-wrap items-center gap-3">
                        <Text class="text-[11px] text-muted-foreground">
                          {t("designer.fk_on_update")}
                        </Text>
                        <Select
                          value={fk().onUpdate ?? ""}
                          options={fkActionOptions(fk().onUpdate)}
                          onChange={(v) => updateFk(i(), { onUpdate: v || null })}
                          accessibilityLabel={t("designer.fk_on_update")}
                          size="xs"
                          class="w-36"
                        />
                        <Text class="text-[11px] text-muted-foreground">
                          {t("designer.fk_on_delete")}
                        </Text>
                        <Select
                          value={fk().onDelete ?? ""}
                          options={fkActionOptions(fk().onDelete)}
                          onChange={(v) => updateFk(i(), { onDelete: v || null })}
                          accessibilityLabel={t("designer.fk_on_delete")}
                          size="xs"
                          class="w-36"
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
    </>
  );
}
