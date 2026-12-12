import { signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Badge, Checkbox, Select, TextInput } from "../../components";
import type { Dialect, IndexInfo, TableDraft } from "../../lib/native";
import {
  clampSelection,
  ColumnPickerInput,
  DESIGNER_HEADER_CELL,
  DesignerDetailPane,
  DesignerListTab,
  designerRowClass,
  designerRowNumClass,
} from "./DesignerGrid";

const PG_INDEX_METHODS = [
  { value: "btree", label: "btree" },
  { value: "hash", label: "hash" },
  { value: "gin", label: "gin" },
  { value: "gist", label: "gist" },
  { value: "spgist", label: "spgist" },
  { value: "brin", label: "brin" },
];

export interface IndexesTabProps {
  dialect: Dialect;
  draft: TableDraft;
  onPatchDraft: (patch: Partial<TableDraft>) => void;
}

/** Navicat-style master-detail Indexes editor tab. */
export function IndexesTab(props: IndexesTabProps) {
  const selectedIdx = signal(0);
  const columnNames = () => props.draft.columns.map((c) => c.name).filter(Boolean);
  const firstColumn = () => columnNames()[0] ?? "id";

  const clampedIdx = () => clampSelection(selectedIdx(), props.draft.indexes.length);
  const selected = (): IndexInfo | null => {
    const idx = clampedIdx();
    return idx >= 0 ? (props.draft.indexes[idx] ?? null) : null;
  };

  const addIndex = () => {
    const nextIdx = props.draft.indexes.length;
    props.onPatchDraft({
      indexes: [
        ...props.draft.indexes,
        {
          name: `idx_${props.draft.name}_${nextIdx + 1}`,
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
    selectedIdx.set(nextIdx);
  };

  const updateIndex = (idx: number, patch: Partial<IndexInfo>) =>
    props.onPatchDraft({
      indexes: props.draft.indexes.map((item, i) => (i === idx ? { ...item, ...patch } : item)),
    });

  const removeSelected = () => {
    const idx = clampedIdx();
    const cur = selected();
    if (idx < 0 || !cur || cur.primary) return;
    props.onPatchDraft({ indexes: props.draft.indexes.filter((_, i) => i !== idx) });
    selectedIdx.set(Math.min(idx, props.draft.indexes.length - 2));
  };

  return (
    <DesignerListTab
      count={props.draft.indexes.length}
      countLabel={t("designer.indexes_count", { count: String(props.draft.indexes.length) })}
      addLabel={t("designer.add_index")}
      emptyTitle={t("designer.empty_indexes")}
      minWidthClass="min-w-[600px]"
      deleteDisabled={!selected() || selected()?.primary === true}
      onAdd={addIndex}
      onDelete={removeSelected}
      header={
        <>
          <Text class={`${DESIGNER_HEADER_CELL} w-6 text-center`}>#</Text>
          <Text class={`${DESIGNER_HEADER_CELL} min-w-36 flex-1`}>{t("designer.idx_name")}</Text>
          <Text class={`${DESIGNER_HEADER_CELL} min-w-40 flex-1`}>{t("designer.idx_columns")}</Text>
          <Text class={`${DESIGNER_HEADER_CELL} w-14 text-center`}>{t("designer.idx_unique")}</Text>
          <Text class={`${DESIGNER_HEADER_CELL} w-28`}>{t("designer.idx_method")}</Text>
        </>
      }
      rows={
        <Each of={props.draft.indexes} key={(_, i) => String(i)}>
          {(idxItem, i) => {
            const isSelected = () => clampedIdx() === i();
            return (
              <View
                onPress={() => selectedIdx.set(i())}
                class={designerRowClass(isSelected())}
              >
                <Text
                  class={designerRowNumClass(isSelected())}
                  style={{ fontVariant: ["tabular-nums"] }}
                >
                  {String(i() + 1)}
                </Text>

                <If when={idxItem().primary}>
                  <View class="min-w-36 flex-1 flex-row items-center gap-1.5 py-0.5">
                    <Badge label="PRIMARY" tone="pk" />
                    <Text class="font-mono text-xs text-foreground">{idxItem().name}</Text>
                  </View>
                  <Text class="min-w-40 flex-1 font-mono text-xs text-muted-foreground">
                    {idxItem().columns.join(", ")}
                  </Text>
                </If>

                <If when={!idxItem().primary}>
                  <TextInput
                    value={idxItem().name}
                    onFocus={() => selectedIdx.set(i())}
                    onChange={(v) => {
                      selectedIdx.set(i());
                      updateIndex(i(), { name: v });
                    }}
                    placeholder={t("designer.idx_name")}
                    accessibilityLabel={t("designer.idx_name")}
                    monospace
                    size="xs"
                    class="min-w-36 flex-1"
                  />
                  <ColumnPickerInput
                    values={idxItem().columns}
                    options={columnNames()}
                    onFocus={() => selectedIdx.set(i())}
                    onChange={(cols) => {
                      selectedIdx.set(i());
                      updateIndex(i(), { columns: cols });
                    }}
                    placeholder="col1, col2"
                    accessibilityLabel={t("designer.idx_columns")}
                    class="min-w-40 flex-1"
                  />
                </If>

                <View class="w-14 items-center">
                  <Checkbox
                    checked={idxItem().unique}
                    disabled={idxItem().primary}
                    onChange={(v) => {
                      selectedIdx.set(i());
                      updateIndex(i(), { unique: v });
                    }}
                    accessibilityLabel={t("designer.idx_unique")}
                  />
                </View>

                <If when={props.dialect === "postgres"}>
                  <Select
                    value={(idxItem().method ?? "btree").toLowerCase()}
                    options={PG_INDEX_METHODS}
                    disabled={idxItem().primary}
                    onChange={(v) => {
                      selectedIdx.set(i());
                      updateIndex(i(), { method: v || "btree" });
                    }}
                    accessibilityLabel={t("designer.idx_method")}
                    size="xs"
                    class="w-28"
                  />
                </If>
                <If when={props.dialect !== "postgres"}>
                  <TextInput
                    value={idxItem().method ?? ""}
                    disabled={idxItem().primary}
                    onFocus={() => selectedIdx.set(i())}
                    onChange={(v) => {
                      selectedIdx.set(i());
                      updateIndex(i(), { method: v || null });
                    }}
                    placeholder="BTREE"
                    accessibilityLabel={t("designer.idx_method")}
                    monospace
                    size="xs"
                    class="w-28"
                  />
                </If>
              </View>
            );
          }}
        </Each>
      }
      detail={
        <If when={selected()}>
          {(sel) => (
            <If when={sel().primary || props.dialect === "postgres"}>
              <DesignerDetailPane
                icon="key"
                title={t("designer.idx_properties")}
                itemName={sel().name || "—"}
                badge={sel().primary ? "PRIMARY" : sel().constraintName ? "CONSTRAINT" : undefined}
                badgeTone={sel().primary ? "pk" : "neutral"}
              >
                <If when={sel().primary}>
                  <Text class="text-xs text-muted-foreground">
                    {t("designer.idx_primary_managed")}
                  </Text>
                </If>

                <If when={!sel().primary && props.dialect === "postgres"}>
                  <View class="flex-row flex-wrap items-center gap-x-4 gap-y-2">
                    <View class="min-w-52 flex-1 flex-row items-center gap-2">
                      <Text class="shrink-0 text-[11px] font-medium text-muted-foreground">
                        {t("designer.idx_include")}
                      </Text>
                      <ColumnPickerInput
                        values={sel().includeColumns ?? []}
                        options={columnNames()}
                        onChange={(cols) => updateIndex(clampedIdx(), { includeColumns: cols })}
                        placeholder="col1, col2"
                        accessibilityLabel={t("designer.idx_include")}
                        class="min-w-0 flex-1"
                      />
                    </View>

                    <If when={!sel().constraintName}>
                      <View class="min-w-56 flex-1 flex-row items-center gap-2">
                        <Text class="shrink-0 text-[11px] font-medium text-muted-foreground">
                          {t("designer.idx_predicate")}
                        </Text>
                        <TextInput
                          value={sel().predicate ?? ""}
                          onChange={(v) => updateIndex(clampedIdx(), { predicate: v || null })}
                          placeholder="active = true"
                          accessibilityLabel={t("designer.idx_predicate")}
                          monospace
                          size="xs"
                          class="min-w-0 flex-1"
                        />
                      </View>
                    </If>

                    <If when={Boolean(sel().constraintName)}>
                      <View class="flex-row items-center gap-1.5">
                        <Text class="text-[11px] font-medium text-muted-foreground">
                          {t("designer.idx_constraint")}
                        </Text>
                        <Text class="font-mono text-xs text-foreground">
                          {sel().constraintName}
                        </Text>
                      </View>
                    </If>
                  </View>
                </If>
              </DesignerDetailPane>
            </If>
          )}
        </If>
      }
    />
  );
}
