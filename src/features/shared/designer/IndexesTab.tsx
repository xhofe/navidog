import { effect, keymap, Scroll, signal, Text, View, type ScrollRef } from "nsh";
import { t } from "nsh/i18n";
import { Button, EmptyState, Icon, TextInput } from "../../../components";
import { showContextMenu } from "../../../lib/contextMenu";
import type { Dialect, IndexInfo, TableDraft } from "../../../lib/native";
import { setDetailsContext } from "../../../stores/detailsContext";
import { activeTabId, isWorkspaceTabVisible } from "../../../stores/workspace";
import {
  openIndexAlgorithmMenu,
  openIndexColumnsMenu,
  openIndexUniqueMenu,
} from "./columnMenus";
import { diffIndexFields } from "./columnTypes";
import { clampSelection } from "./DesignerGrid";

type EditableIndexField = "name" | "method" | "columns" | "includeColumns" | "predicate";

interface VisibleIndexRow {
  key: string;
  index: IndexInfo;
  realIdx: number;
}

const ROW_HEIGHT = 28;

function parseCommaColumns(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export interface IndexesTabProps {
  tabId?: string;
  readOnly?: boolean;
  dialect: Dialect;
  draft: TableDraft;
  /** Persisted baseline draft used to highlight modified/new indexes. */
  baseline?: TableDraft | null;
  /** Optional filter string (filters display while preserving real index positions). */
  searchText?: string;
  /** Incremented by parent when an index is appended externally (e.g. bottom bar `+ Index`). */
  focusLastNonce?: number;
  onPatchDraft: (patch: Partial<TableDraft>) => void;
}

/**
 * TablePlus-style Indexes grid matching ColumnsGrid (Structure):
 * - Clean spreadsheet rows (`#`, `index_name`, `index_algorithm`, `is_unique`, `column_name`,
 *   plus Postgres `include_columns` & `predicate`)
 * - Native dropdown menus + inline click/double-click editing
 * - Unified selection fill (`bg-primary/14`) and dirty/inserted cell highlights
 * - Up/Down keyboard navigation synced to the right-hand Inspector panel.
 */
export function IndexesTab(props: IndexesTabProps) {
  const selectedIdx = signal(0);
  const editingCell = signal<{ idx: number; field: EditableIndexField } | null>(null);
  let scrollRef: ScrollRef | null = null;
  let lastHandledFocusNonce = props.focusLastNonce ?? 0;

  const columnNames = () => props.draft.columns.map((c) => c.name).filter(Boolean);
  const firstColumn = () => columnNames()[0] ?? "id";
  const isPostgres = () => props.dialect === "postgres";

  const visibleRows = (): VisibleIndexRow[] => {
    const list = props.draft.indexes;
    const q = (props.searchText ?? "").trim().toLowerCase();
    const out: VisibleIndexRow[] = [];
    for (let i = 0; i < list.length; i++) {
      const ix = list[i]!;
      if (
        !q ||
        ix.name.toLowerCase().includes(q) ||
        (ix.method ?? "").toLowerCase().includes(q) ||
        ix.columns.some((col) => col.toLowerCase().includes(q))
      ) {
        out.push({ key: `idx:${i}`, index: ix, realIdx: i });
      }
    }
    return out;
  };

  const clampedIdx = () => clampSelection(selectedIdx(), visibleRows().length);
  const selectedRow = (): VisibleIndexRow | null => {
    const idx = clampedIdx();
    const rows = visibleRows();
    return idx >= 0 ? (rows[idx] ?? null) : null;
  };

  const findOriginalIndex = (ix: IndexInfo, idxPos: number): IndexInfo | null => {
    const base = props.baseline?.indexes;
    if (!base) return null;
    const byName = base.find((b) => b.name === ix.name);
    if (byName) return byName;
    return base[idxPos] ?? null;
  };

  const scrollRowIntoView = (visIdx: number) => {
    if (!scrollRef || visIdx < 0) return;
    const targetY = Math.max(0, visIdx * ROW_HEIGHT - ROW_HEIGHT * 4);
    scrollRef.scrollTo({ y: targetY, animated: false });
  };

  const scrollToEnd = () => {
    setTimeout(() => {
      scrollRef?.scrollTo({ y: 999999, animated: true });
    }, 16);
  };

  effect(() => {
    const nonce = props.focusLastNonce ?? 0;
    if (nonce === lastHandledFocusNonce) return;
    lastHandledFocusNonce = nonce;
    const rows = visibleRows();
    const lastVisIdx = Math.max(0, rows.length - 1);
    const lastRealIdx = rows[lastVisIdx]?.realIdx ?? Math.max(0, props.draft.indexes.length - 1);
    selectedIdx.set(lastVisIdx);
    const lastItem = props.draft.indexes[lastRealIdx];
    if (lastItem && !lastItem.primary && !props.readOnly) {
      editingCell.set({ idx: lastRealIdx, field: "name" });
    }
    scrollToEnd();
  });

  effect(() => {
    if (props.tabId && (activeTabId() !== props.tabId || !isWorkspaceTabVisible(props.tabId))) {
      return;
    }
    return keymap.bind(
      {
        up: () => {
          if (editingCell() !== null) return;
          const len = visibleRows().length;
          if (len <= 0) return;
          const next = Math.max(0, clampedIdx() - 1);
          if (next !== clampedIdx()) {
            selectedIdx.set(next);
            scrollRowIntoView(next);
          }
        },
        down: () => {
          if (editingCell() !== null) return;
          const len = visibleRows().length;
          if (len <= 0) return;
          const next = Math.min(len - 1, clampedIdx() + 1);
          if (next !== clampedIdx()) {
            selectedIdx.set(next);
            scrollRowIntoView(next);
          }
        },
      },
      { when: "notEditing", repeat: true },
    );
  });

  effect(() => {
    const row = selectedRow();
    if (!row || !props.tabId) return;
    const ix = row.index;
    const idx = row.realIdx;
    setDetailsContext({
      kind: "index-item",
      tabId: props.tabId,
      tableName: props.draft.name,
      dialect: props.dialect,
      indexPos: idx,
      index: ix,
      originalIndex: findOriginalIndex(ix, idx),
      columnNames: columnNames(),
      readOnly: Boolean(props.readOnly),
      onPatch: (patch) => {
        const next = props.draft.indexes.map((item, i) =>
          i === idx ? { ...item, ...patch } : item,
        );
        props.onPatchDraft({ indexes: next });
      },
    });
  });

  const addIndex = () => {
    if (props.readOnly) return;
    const nextIdx = props.draft.indexes.length;
    props.onPatchDraft({
      indexes: [
        ...props.draft.indexes,
        {
          name: `idx_${props.draft.name || "table"}_${nextIdx + 1}`,
          columns: [firstColumn()],
          unique: false,
          primary: false,
          method: props.dialect === "postgres" ? "btree" : "BTREE",
          predicate: null,
          constraintName: null,
          includeColumns: [],
        },
      ],
    });
    const rowsLen = visibleRows().length;
    selectedIdx.set(Math.max(0, rowsLen - 1));
    editingCell.set({ idx: nextIdx, field: "name" });
    scrollToEnd();
  };

  const updateIndex = (idx: number, patch: Partial<IndexInfo>) =>
    props.onPatchDraft({
      indexes: props.draft.indexes.map((item, i) => (i === idx ? { ...item, ...patch } : item)),
    });

  const removeIndexAt = (realIdx: number, visIdx: number) => {
    const cur = props.draft.indexes[realIdx];
    if (!cur || cur.primary || props.readOnly) return;
    editingCell.set(null);
    props.onPatchDraft({ indexes: props.draft.indexes.filter((_, i) => i !== realIdx) });
    selectedIdx.set(Math.max(0, Math.min(visIdx, visibleRows().length - 2)));
  };

  const isEditing = (realIdx: number, field: EditableIndexField) => {
    const cur = editingCell();
    return Boolean(cur && cur.idx === realIdx && cur.field === field);
  };

  const startEdit = (visIdx: number, realIdx: number, field: EditableIndexField) => {
    if (props.readOnly) return;
    const cur = props.draft.indexes[realIdx];
    if (!cur || cur.primary) return;
    selectedIdx.set(visIdx);
    editingCell.set({ idx: realIdx, field });
  };

  const stopEdit = () => editingCell.set(null);

  const openRowMenu = (
    visIdx: number,
    realIdx: number,
    ix: IndexInfo,
    pos: { x: number; y: number },
  ) => {
    selectedIdx.set(visIdx);
    if (props.readOnly) return;
    showContextMenu(
      [
        {
          label: t("designer.add_index"),
          onSelect: addIndex,
        },
        {
          label: ix.unique ? "is_unique = FALSE" : "is_unique = TRUE",
          disabled: ix.primary,
          onSelect: () => updateIndex(realIdx, { unique: !ix.unique }),
        },
        { type: "separator" },
        {
          label: t("common.delete"),
          disabled: ix.primary,
          onSelect: () => removeIndexAt(realIdx, visIdx),
        },
      ],
      pos,
    );
  };

  const headerCellCls =
    "shrink-0 border-r border-hairline px-2 py-1.5 font-mono text-[11px] font-semibold text-foreground/85";

  return (
    <View class="min-h-0 flex-1 bg-background" testID="indexes-grid">
      <Scroll horizontal class="min-h-0 flex-1">
        <View class={isPostgres() ? "min-w-[1160px] flex-1" : "min-w-[780px] flex-1"}>
          {/* TablePlus-style spreadsheet header matching Structure grid */}
          <View class="flex-row items-center border-b border-border bg-surface-subtle">
            <Text class={`${headerCellCls} w-10 text-right`}>#</Text>
            <Text class={`${headerCellCls} w-64`}>index_name</Text>
            <Text class={`${headerCellCls} w-36`}>index_algorithm</Text>
            <Text class={`${headerCellCls} w-24 text-center`}>is_unique</Text>
            <Text
              class={
                isPostgres()
                  ? `${headerCellCls} min-w-60 flex-1`
                  : "min-w-64 flex-1 px-2 py-1.5 font-mono text-[11px] font-semibold text-foreground/85"
              }
            >
              column_name
            </Text>
            <If when={isPostgres()}>
              <Text class={`${headerCellCls} w-44`}>include_columns</Text>
              <Text class="w-52 shrink-0 px-2 py-1.5 font-mono text-[11px] font-semibold text-foreground/85">
                predicate
              </Text>
            </If>
          </View>

          <If
            when={visibleRows().length > 0}
            else={
              <EmptyState
                title={t("designer.empty_indexes")}
                action={
                  !props.readOnly && !(props.searchText ?? "").trim() ? (
                    <Button
                      size="xs"
                      variant="secondary"
                      icon="plus"
                      label={t("designer.add_index")}
                      onPress={addIndex}
                    />
                  ) : undefined
                }
              />
            }
          >
            <Scroll
              ref={(el) => {
                scrollRef = el;
              }}
              class="min-h-0 flex-1"
            >
              <View>
                <Each of={visibleRows()} key={(item) => item.key}>
                  {(item, i) => {
                    const ix = () => item().index;
                    const realIdx = () => item().realIdx;
                    const isSelected = () => clampedIdx() === i();
                    const isStriped = () => i() % 2 === 1;
                    const diff = () =>
                      diffIndexFields(ix(), findOriginalIndex(ix(), realIdx()));
                    const canEditRow = () => !props.readOnly && !ix().primary;

                    const rowBg = () =>
                      diff().isNew
                        ? isSelected()
                          ? "bg-inserted/90"
                          : "bg-inserted/70 hover:bg-inserted/85"
                        : isSelected()
                          ? "bg-primary/14"
                          : isStriped()
                            ? "bg-surface-subtle/50 hover:bg-accent/50"
                            : "bg-background hover:bg-accent/50";

                    const cellDirtyCls = (dirty: boolean) =>
                      dirty ? "bg-dirty/80 font-medium" : "";

                    const algorithmLabel = () => {
                      const raw = ix().method?.trim();
                      if (raw) return isPostgres() ? raw.toLowerCase() : raw.toUpperCase();
                      return isPostgres() ? "btree" : "BTREE";
                    };

                    return (
                      <View
                        testID={`index-row-${i()}`}
                        class={`h-7 flex-row items-center border-b border-hairline/70 ${rowBg()}`}
                        onPress={() => {
                          if (editingCell()?.idx !== realIdx()) stopEdit();
                          selectedIdx.set(i());
                        }}
                        onContextMenu={(e) => openRowMenu(i(), realIdx(), ix(), e.pagePosition)}
                      >
                        {/* # ordinal */}
                        <Text
                          class={`w-10 shrink-0 border-r border-hairline/60 px-2 text-right font-mono text-[11.5px] ${
                            isSelected()
                              ? "font-semibold text-primary"
                              : "text-muted-foreground/75"
                          }`}
                          style={{ fontVariant: ["tabular-nums"] }}
                        >
                          {realIdx() + 1}
                        </Text>

                        {/* index_name */}
                        <View
                          testID={`index-cell-${i()}-name`}
                          class={`h-full w-64 shrink-0 justify-center border-r border-hairline/60 px-2 ${cellDirtyCls(diff().name)}`}
                          onPress={(e) => {
                            if (
                              canEditRow() &&
                              (e.clickCount >= 2 || isSelected()) &&
                              !isEditing(realIdx(), "name")
                            ) {
                              startEdit(i(), realIdx(), "name");
                            } else {
                              stopEdit();
                              selectedIdx.set(i());
                            }
                          }}
                        >
                          <If
                            when={isEditing(realIdx(), "name")}
                            else={
                              <Text
                                class={`truncate font-mono text-[12px] text-foreground ${
                                  ix().primary ? "font-semibold" : ""
                                }`}
                              >
                                {ix().name}
                              </Text>
                            }
                          >
                            <TextInput
                              size="xs"
                              monospace
                              autoFocus
                              value={ix().name}
                              onChange={(v) => updateIndex(realIdx(), { name: v })}
                              onSubmit={stopEdit}
                              onBlur={stopEdit}
                              accessibilityLabel="index_name"
                              class="h-5"
                            />
                          </If>
                        </View>

                        {/* index_algorithm */}
                        <View
                          testID={`index-cell-${i()}-method`}
                          class={`h-full w-36 shrink-0 flex-row items-center justify-between gap-1 border-r border-hairline/60 px-2 ${cellDirtyCls(diff().method)}`}
                          onPress={(e) => {
                            selectedIdx.set(i());
                            if (!canEditRow() || props.dialect === "sqlite") return;
                            if (e.clickCount >= 2) {
                              startEdit(i(), realIdx(), "method");
                              return;
                            }
                            if (!isEditing(realIdx(), "method")) {
                              stopEdit();
                              openIndexAlgorithmMenu(
                                ix(),
                                props.dialect,
                                e.pagePosition,
                                (patch) => updateIndex(realIdx(), patch),
                                () => startEdit(i(), realIdx(), "method"),
                              );
                            }
                          }}
                        >
                          <If
                            when={isEditing(realIdx(), "method")}
                            else={
                              <>
                                <Text class="min-w-0 flex-1 truncate font-mono text-[12px] text-foreground">
                                  {algorithmLabel()}
                                </Text>
                                <If when={canEditRow() && props.dialect !== "sqlite"}>
                                  <Icon
                                    name="chevrons-up-down"
                                    size={11}
                                    tone="muted-foreground"
                                  />
                                </If>
                              </>
                            }
                          >
                            <TextInput
                              size="xs"
                              monospace
                              autoFocus
                              value={ix().method ?? ""}
                              placeholder={isPostgres() ? "btree" : "BTREE"}
                              onChange={(v) =>
                                updateIndex(realIdx(), { method: v.trim() || null })
                              }
                              onSubmit={stopEdit}
                              onBlur={stopEdit}
                              accessibilityLabel="index_algorithm"
                              class="h-5 flex-1"
                            />
                          </If>
                        </View>

                        {/* is_unique */}
                        <View
                          testID={`index-cell-${i()}-unique`}
                          class={`h-full w-24 shrink-0 flex-row items-center justify-between gap-1 border-r border-hairline/60 px-2 ${cellDirtyCls(diff().unique)}`}
                          onPress={(e) => {
                            selectedIdx.set(i());
                            stopEdit();
                            if (!canEditRow()) return;
                            openIndexUniqueMenu(ix(), e.pagePosition, (patch) =>
                              updateIndex(realIdx(), patch),
                            );
                          }}
                        >
                          <Text
                            class={`min-w-0 flex-1 text-center font-mono text-[11.5px] ${
                              ix().unique ? "text-foreground" : "text-muted-foreground"
                            }`}
                          >
                            {ix().unique ? "TRUE" : "FALSE"}
                          </Text>
                          <If when={canEditRow()}>
                            <Icon name="chevrons-up-down" size={11} tone="muted-foreground" />
                          </If>
                        </View>

                        {/* column_name */}
                        <View
                          testID={`index-cell-${i()}-columns`}
                          class={`h-full flex-row items-center justify-between gap-1 px-2 ${
                            isPostgres()
                              ? "min-w-60 flex-1 border-r border-hairline/60"
                              : "min-w-64 flex-1"
                          } ${cellDirtyCls(diff().columns)}`}
                          onPress={(e) => {
                            selectedIdx.set(i());
                            if (!canEditRow()) return;
                            if (e.clickCount >= 2) {
                              startEdit(i(), realIdx(), "columns");
                              return;
                            }
                            if (!isEditing(realIdx(), "columns")) {
                              stopEdit();
                              openIndexColumnsMenu(
                                ix().columns,
                                columnNames(),
                                e.pagePosition,
                                (cols) => updateIndex(realIdx(), { columns: cols }),
                                () => startEdit(i(), realIdx(), "columns"),
                              );
                            }
                          }}
                        >
                          <If
                            when={isEditing(realIdx(), "columns")}
                            else={
                              <>
                                <Text class="min-w-0 flex-1 truncate font-mono text-[12px] text-foreground">
                                  {ix().columns.join(", ")}
                                </Text>
                                <If when={canEditRow()}>
                                  <Icon
                                    name="chevrons-up-down"
                                    size={11}
                                    tone="muted-foreground"
                                  />
                                </If>
                              </>
                            }
                          >
                            <TextInput
                              size="xs"
                              monospace
                              autoFocus
                              value={ix().columns.join(", ")}
                              placeholder="col1, col2"
                              onChange={(v) =>
                                updateIndex(realIdx(), { columns: parseCommaColumns(v) })
                              }
                              onSubmit={stopEdit}
                              onBlur={stopEdit}
                              accessibilityLabel="column_name"
                              class="h-5 flex-1"
                            />
                          </If>
                        </View>

                        {/* Postgres include_columns & predicate */}
                        <If when={isPostgres()}>
                          <View
                            class={`h-full w-44 shrink-0 flex-row items-center justify-between gap-1 border-r border-hairline/60 px-2 ${cellDirtyCls(diff().includeColumns)}`}
                            onPress={(e) => {
                              selectedIdx.set(i());
                              if (!canEditRow()) return;
                              if (e.clickCount >= 2) {
                                startEdit(i(), realIdx(), "includeColumns");
                                return;
                              }
                              if (!isEditing(realIdx(), "includeColumns")) {
                                stopEdit();
                                openIndexColumnsMenu(
                                  ix().includeColumns ?? [],
                                  columnNames(),
                                  e.pagePosition,
                                  (cols) => updateIndex(realIdx(), { includeColumns: cols }),
                                  () => startEdit(i(), realIdx(), "includeColumns"),
                                  true,
                                );
                              }
                            }}
                          >
                            <If
                              when={isEditing(realIdx(), "includeColumns")}
                              else={
                                <>
                                  <Text
                                    class={`min-w-0 flex-1 truncate font-mono text-[11.5px] ${
                                      (ix().includeColumns ?? []).length > 0
                                        ? "text-foreground"
                                        : "text-null-text"
                                    }`}
                                  >
                                    {(ix().includeColumns ?? []).length > 0
                                      ? (ix().includeColumns ?? []).join(", ")
                                      : "NULL"}
                                  </Text>
                                  <If when={canEditRow()}>
                                    <Icon
                                      name="chevrons-up-down"
                                      size={11}
                                      tone="muted-foreground"
                                    />
                                  </If>
                                </>
                              }
                            >
                              <TextInput
                                size="xs"
                                monospace
                                autoFocus
                                value={(ix().includeColumns ?? []).join(", ")}
                                placeholder="col1, col2"
                                onChange={(v) =>
                                  updateIndex(realIdx(), {
                                    includeColumns: parseCommaColumns(v),
                                  })
                                }
                                onSubmit={stopEdit}
                                onBlur={stopEdit}
                                accessibilityLabel="include_columns"
                                class="h-5 flex-1"
                              />
                            </If>
                          </View>

                          <View
                            class={`h-full w-52 shrink-0 justify-center px-2 ${cellDirtyCls(diff().predicate)}`}
                            onPress={(e) => {
                              if (
                                canEditRow() &&
                                !ix().constraintName &&
                                (e.clickCount >= 2 || isSelected()) &&
                                !isEditing(realIdx(), "predicate")
                              ) {
                                startEdit(i(), realIdx(), "predicate");
                              } else {
                                stopEdit();
                                selectedIdx.set(i());
                              }
                            }}
                          >
                            <If
                              when={isEditing(realIdx(), "predicate")}
                              else={
                                <Text
                                  class={`truncate font-mono text-[11.5px] ${
                                    ix().predicate ? "text-foreground" : "text-null-text"
                                  }`}
                                >
                                  {ix().predicate ?? "NULL"}
                                </Text>
                              }
                            >
                              <TextInput
                                size="xs"
                                monospace
                                autoFocus
                                value={ix().predicate ?? ""}
                                placeholder="active = true"
                                onChange={(v) =>
                                  updateIndex(realIdx(), { predicate: v || null })
                                }
                                onSubmit={stopEdit}
                                onBlur={stopEdit}
                                accessibilityLabel="predicate"
                                class="h-5"
                              />
                            </If>
                          </View>
                        </If>
                      </View>
                    );
                  }}
                </Each>
              </View>
            </Scroll>
          </If>
        </View>
      </Scroll>
    </View>
  );
}
