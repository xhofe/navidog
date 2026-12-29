import { effect, keymap, signal, Scroll, Text, View, type ScrollRef } from "nsh";
import { t } from "nsh/i18n";
import { Icon, TextInput } from "../../../components";
import { showContextMenu } from "../../../lib/contextMenu";
import type { ColumnDraft, Dialect, TableDraft } from "../../../lib/native";
import { setDetailsContext } from "../../../stores/detailsContext";
import { activeTabId, isWorkspaceTabVisible } from "../../../stores/workspace";
import {
  openCharsetMenu,
  openCollationMenu,
  openDataTypeMenu,
  openDefaultValueMenu,
  openExtraMenu,
  openNullableMenu,
} from "./columnMenus";
import {
  columnCheckLabel,
  columnForeignKeyLabel,
  columnRowKeys,
  diffColumnFields,
  displayColumnExtra,
  parseCustomType,
  renderTypeText,
} from "./columnTypes";
import { clampSelection } from "./DesignerGrid";

export interface ColumnsGridProps {
  tabId?: string;
  readOnly?: boolean;
  dialect: Dialect;
  draft: TableDraft;
  /** Persisted baseline table draft used to highlight modified cells and added columns. */
  baseline?: TableDraft | null;
  /** Optional column filter string (filters display while preserving real column indices). */
  searchText?: string;
  /** Incremented by parent when a column is appended externally (e.g. bottom bar `+ Column`). */
  focusLastNonce?: number;
  onUpdateColumn: (idx: number, patch: Partial<ColumnDraft>) => void;
  onAddColumn: (insertAfterIdx?: number) => void;
  onMoveColumn: (idx: number, delta: -1 | 1) => void;
  onRemoveColumn: (idx: number) => void;
  onSetColumnUnique: (columnName: string, unique: boolean) => void;
  /** Optional callback to switch to foreign keys view when clicking a column's foreign_key arrow. */
  onInspectForeignKeys?: () => void;
}

type EditableColField =
  | "name"
  | "dataType"
  | "characterSet"
  | "collation"
  | "defaultValue"
  | "extra"
  | "comment";

interface VisibleColumnRow {
  key: string;
  col: ColumnDraft;
  realIdx: number;
}

const ROW_HEIGHT = 28;

/**
 * TablePlus-style Structure grid:
 * - Full 11-column schema layout (`#`, `column_name`, `data_type`, `character_set`, `collation`,
 *   `is_nullable`, `check`, `column_default`, `extra`, `foreign_key`, `comment`)
 * - Native dropdown menus for enum/preset fields + inline manual input
 * - Unified DataGrid selection fill (`bg-primary/14`) and dirty/inserted cell highlights
 * - Up/Down arrow keyboard navigation synced to the right-hand Details panel.
 */
export function ColumnsGrid(props: ColumnsGridProps) {
  const selectedIdx = signal(0);
  const editingCell = signal<{ idx: number; field: EditableColField } | null>(null);
  let scrollRef: ScrollRef | null = null;
  let lastHandledFocusNonce = props.focusLastNonce ?? 0;

  const visibleRows = (): VisibleColumnRow[] => {
    const cols = props.draft.columns;
    const keys = columnRowKeys(cols);
    const q = (props.searchText ?? "").trim().toLowerCase();
    const out: VisibleColumnRow[] = [];
    for (let i = 0; i < cols.length; i++) {
      const col = cols[i]!;
      if (
        !q ||
        col.name.toLowerCase().includes(q) ||
        col.dataType.toLowerCase().includes(q) ||
        (col.comment ?? "").toLowerCase().includes(q)
      ) {
        out.push({ key: keys[i] ?? `idx:${i}`, col, realIdx: i });
      }
    }
    return out;
  };

  const clampedIdx = () => clampSelection(selectedIdx(), visibleRows().length);

  const selectedRow = (): VisibleColumnRow | null => {
    const idx = clampedIdx();
    const rows = visibleRows();
    return idx >= 0 ? (rows[idx] ?? null) : null;
  };

  const findOriginalColumn = (col: ColumnDraft): ColumnDraft | null => {
    if (!props.baseline || !col.originalName) return null;
    return props.baseline.columns.find((c) => c.name === col.originalName) ?? null;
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
    const lastRealIdx = rows[lastVisIdx]?.realIdx ?? Math.max(0, props.draft.columns.length - 1);
    selectedIdx.set(lastVisIdx);
    editingCell.set({ idx: lastRealIdx, field: "name" });
    scrollToEnd();
  });

  // Up / Down arrow key navigation across structure rows when not actively typing.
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

  const patchColumn = (idx: number, patch: Partial<ColumnDraft>) => {
    const col = props.draft.columns[idx];
    if (!col) return;
    const next = { ...col, ...patch };
    props.onUpdateColumn(idx, {
      ...patch,
      dataType: patch.dataType !== undefined ? patch.dataType : renderTypeText(next),
    });
  };

  const isUniqueIn = (draft: TableDraft | null | undefined, columnName: string) =>
    (draft?.indexes ?? []).some(
      (ix) =>
        ix.unique && !ix.primary && ix.columns.length === 1 && ix.columns[0] === columnName,
    );

  effect(() => {
    const row = selectedRow();
    if (!row || !props.tabId) return;
    const col = row.col;
    const idx = row.realIdx;
    const orig = findOriginalColumn(col);
    const origName = orig?.name ?? col.name;
    setDetailsContext({
      kind: "structure-column",
      tabId: props.tabId,
      tableName: props.draft.name,
      dialect: props.dialect,
      columnIndex: idx,
      column: col,
      originalColumn: orig,
      isUnique: isUniqueIn(props.draft, col.name),
      originalIsUnique: orig ? isUniqueIn(props.baseline, origName) : false,
      fkLabel: columnForeignKeyLabel(col.name, props.draft.foreignKeys),
      originalFkLabel: orig
        ? columnForeignKeyLabel(origName, props.baseline?.foreignKeys ?? [])
        : "",
      checkLabel: columnCheckLabel(col.name, props.draft.checks),
      originalCheckLabel: orig
        ? columnCheckLabel(origName, props.baseline?.checks ?? [])
        : "",
      readOnly: Boolean(props.readOnly),
      onPatch: (patch) => patchColumn(idx, patch),
      onSetUnique: (unique) => props.onSetColumnUnique(col.name, unique),
    });
  });

  const isEditing = (realIdx: number, field: EditableColField) => {
    const cur = editingCell();
    return Boolean(cur && cur.idx === realIdx && cur.field === field);
  };

  const startEdit = (visIdx: number, realIdx: number, field: EditableColField) => {
    if (props.readOnly) return;
    selectedIdx.set(visIdx);
    editingCell.set({ idx: realIdx, field });
  };

  const stopEdit = () => editingCell.set(null);

  const openRowMenu = (
    visIdx: number,
    realIdx: number,
    col: ColumnDraft,
    pos: { x: number; y: number },
  ) => {
    selectedIdx.set(visIdx);
    if (props.readOnly) return;
    showContextMenu(
      [
        {
          label: t("designer.insert_column"),
          onSelect: () => {
            props.onAddColumn(realIdx);
            selectedIdx.set(visIdx + 1);
            editingCell.set({ idx: realIdx + 1, field: "name" });
          },
        },
        {
          label: col.primaryKey ? t("designer.unset_pk") : t("designer.set_pk"),
          onSelect: () => {
            const nextPk = !col.primaryKey;
            patchColumn(realIdx, {
              primaryKey: nextPk,
              nullable: nextPk ? false : col.nullable,
            });
          },
        },
        {
          label: col.nullable ? "is_nullable = NO" : "is_nullable = YES",
          disabled: col.primaryKey,
          onSelect: () => patchColumn(realIdx, { nullable: !col.nullable }),
        },
        { type: "separator" },
        {
          label: t("designer.move_up"),
          disabled: realIdx <= 0,
          onSelect: () => {
            props.onMoveColumn(realIdx, -1);
            selectedIdx.set(Math.max(0, visIdx - 1));
          },
        },
        {
          label: t("designer.move_down"),
          disabled: realIdx >= props.draft.columns.length - 1,
          onSelect: () => {
            props.onMoveColumn(realIdx, 1);
            selectedIdx.set(visIdx + 1);
          },
        },
        { type: "separator" },
        {
          label: t("common.delete"),
          disabled: props.draft.columns.length <= 1,
          onSelect: () => {
            props.onRemoveColumn(realIdx);
            selectedIdx.set(Math.max(0, Math.min(visIdx, visibleRows().length - 2)));
          },
        },
      ],
      pos,
    );
  };

  const headerCellCls =
    "shrink-0 border-r border-hairline px-2 py-1.5 font-mono text-[11px] font-semibold text-foreground/85";

  return (
    <View class="min-h-0 flex-1 bg-background" testID="structure-columns-grid">
      <Scroll horizontal class="min-h-0 flex-1">
        <View class="min-w-[1460px] flex-1">
          {/* TablePlus-style 11-column header */}
          <View class="flex-row items-center border-b border-border bg-surface-subtle">
            <Text class={`${headerCellCls} w-10 text-right`}>#</Text>
            <Text class={`${headerCellCls} w-44`}>column_name</Text>
            <Text class={`${headerCellCls} w-36`}>data_type</Text>
            <Text class={`${headerCellCls} w-28`}>character_set</Text>
            <Text class={`${headerCellCls} w-36`}>collation</Text>
            <Text class={`${headerCellCls} w-24 text-center`}>is_nullable</Text>
            <Text class={`${headerCellCls} w-28`}>check</Text>
            <Text class={`${headerCellCls} w-36`}>column_default</Text>
            <Text class={`${headerCellCls} w-36`}>extra</Text>
            <Text class={`${headerCellCls} w-32`}>foreign_key</Text>
            <Text class="min-w-52 flex-1 px-2 py-1.5 font-mono text-[11px] font-semibold text-foreground/85">
              comment
            </Text>
          </View>

          <Scroll
            ref={(el) => {
              scrollRef = el;
            }}
            class="min-h-0 flex-1"
          >
            <View>
              <Each of={visibleRows()} key={(item) => item.key}>
                {(item, i) => {
                  const col = () => item().col;
                  const realIdx = () => item().realIdx;
                  const isSelected = () => clampedIdx() === i();
                  const isStriped = () => i() % 2 === 1;
                  const fkText = () =>
                    columnForeignKeyLabel(col().name, props.draft.foreignKeys);
                  const checkText = () =>
                    columnCheckLabel(col().name, props.draft.checks);
                  const diff = () => {
                    const orig = findOriginalColumn(col());
                    const origName = orig?.name ?? col().name;
                    return diffColumnFields(col(), orig, {
                      fkLabel: fkText(),
                      origFkLabel: orig
                        ? columnForeignKeyLabel(origName, props.baseline?.foreignKeys ?? [])
                        : "",
                      checkLabel: checkText(),
                      origCheckLabel: orig
                        ? columnCheckLabel(origName, props.baseline?.checks ?? [])
                        : "",
                    });
                  };

                  // Unified with DataGrid: selectionFill = bg-primary/14, inserted = bg-inserted/70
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

                  const extraDisplay = () => displayColumnExtra(col());

                  return (
                    <View
                      testID={`structure-row-${i()}`}
                      class={`h-7 flex-row items-center border-b border-hairline/70 ${rowBg()}`}
                      onPress={() => {
                        if (editingCell()?.idx !== realIdx()) stopEdit();
                        selectedIdx.set(i());
                      }}
                      onContextMenu={(e) => openRowMenu(i(), realIdx(), col(), e.pagePosition)}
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

                      {/* column_name */}
                      <View
                        testID={`structure-cell-${i()}-name`}
                        class={`h-full w-44 shrink-0 justify-center border-r border-hairline/60 px-2 ${cellDirtyCls(diff().name)}`}
                        onPress={(e) => {
                          if ((e.clickCount >= 2 || isSelected()) && !isEditing(realIdx(), "name")) {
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
                                col().primaryKey ? "font-semibold" : ""
                              }`}
                            >
                              {col().name}
                            </Text>
                          }
                        >
                          <TextInput
                            size="xs"
                            monospace
                            autoFocus
                            value={col().name}
                            onChange={(v) => patchColumn(realIdx(), { name: v })}
                            onSubmit={stopEdit}
                            onBlur={stopEdit}
                            accessibilityLabel="column_name"
                            class="h-5"
                          />
                        </If>
                      </View>

                      {/* data_type (dropdown + manual input) */}
                      <View
                        testID={`structure-cell-${i()}-dataType`}
                        class={`h-full w-36 shrink-0 flex-row items-center justify-between gap-1 border-r border-hairline/60 px-2 ${cellDirtyCls(diff().dataType)}`}
                        onPress={(e) => {
                          selectedIdx.set(i());
                          if (props.readOnly) return;
                          if (e.clickCount >= 2) {
                            startEdit(i(), realIdx(), "dataType");
                            return;
                          }
                          if (!isEditing(realIdx(), "dataType")) {
                            stopEdit();
                            openDataTypeMenu(
                              col(),
                              props.dialect,
                              e.pagePosition,
                              (patch) => patchColumn(realIdx(), patch),
                              () => startEdit(i(), realIdx(), "dataType"),
                            );
                          }
                        }}
                      >
                        <If
                          when={isEditing(realIdx(), "dataType")}
                          else={
                            <>
                              <Text class="min-w-0 flex-1 truncate font-mono text-[12px] text-foreground">
                                {col().dataType}
                              </Text>
                              <If when={!props.readOnly}>
                                <Icon name="chevrons-up-down" size={11} tone="muted-foreground" />
                              </If>
                            </>
                          }
                        >
                          <TextInput
                            size="xs"
                            monospace
                            autoFocus
                            value={col().dataType}
                            onChange={(v) => {
                              const parsed = parseCustomType(v);
                              patchColumn(realIdx(), { ...parsed, dataType: v });
                            }}
                            onSubmit={stopEdit}
                            onBlur={stopEdit}
                            accessibilityLabel="data_type"
                            class="h-5 flex-1"
                          />
                        </If>
                      </View>

                      {/* character_set */}
                      <View
                        testID={`structure-cell-${i()}-characterSet`}
                        class={`h-full w-28 shrink-0 flex-row items-center justify-between gap-1 border-r border-hairline/60 px-2 ${cellDirtyCls(diff().characterSet)}`}
                        onPress={(e) => {
                          selectedIdx.set(i());
                          if (props.readOnly || props.dialect === "sqlite") return;
                          if (e.clickCount >= 2) {
                            startEdit(i(), realIdx(), "characterSet");
                            return;
                          }
                          if (!isEditing(realIdx(), "characterSet")) {
                            stopEdit();
                            openCharsetMenu(
                              col(),
                              e.pagePosition,
                              (patch) => patchColumn(realIdx(), patch),
                              () => startEdit(i(), realIdx(), "characterSet"),
                            );
                          }
                        }}
                      >
                        <If
                          when={isEditing(realIdx(), "characterSet")}
                          else={
                            <>
                              <Text
                                class={`min-w-0 flex-1 truncate font-mono text-[11.5px] ${
                                  col().characterSet ? "text-foreground" : "text-null-text"
                                }`}
                              >
                                {col().characterSet ?? "NULL"}
                              </Text>
                              <If when={!props.readOnly && props.dialect !== "sqlite"}>
                                <Icon name="chevrons-up-down" size={11} tone="muted-foreground" />
                              </If>
                            </>
                          }
                        >
                          <TextInput
                            size="xs"
                            monospace
                            autoFocus
                            value={col().characterSet ?? ""}
                            placeholder="NULL"
                            onChange={(v) => patchColumn(realIdx(), { characterSet: v.trim() || null })}
                            onSubmit={stopEdit}
                            onBlur={stopEdit}
                            accessibilityLabel="character_set"
                            class="h-5 flex-1"
                          />
                        </If>
                      </View>

                      {/* collation */}
                      <View
                        testID={`structure-cell-${i()}-collation`}
                        class={`h-full w-36 shrink-0 flex-row items-center justify-between gap-1 border-r border-hairline/60 px-2 ${cellDirtyCls(diff().collation)}`}
                        onPress={(e) => {
                          selectedIdx.set(i());
                          if (props.readOnly || props.dialect === "sqlite") return;
                          if (e.clickCount >= 2) {
                            startEdit(i(), realIdx(), "collation");
                            return;
                          }
                          if (!isEditing(realIdx(), "collation")) {
                            stopEdit();
                            openCollationMenu(
                              col(),
                              e.pagePosition,
                              (patch) => patchColumn(realIdx(), patch),
                              () => startEdit(i(), realIdx(), "collation"),
                            );
                          }
                        }}
                      >
                        <If
                          when={isEditing(realIdx(), "collation")}
                          else={
                            <>
                              <Text
                                class={`min-w-0 flex-1 truncate font-mono text-[11.5px] ${
                                  col().collation ? "text-foreground" : "text-null-text"
                                }`}
                              >
                                {col().collation ?? "NULL"}
                              </Text>
                              <If when={!props.readOnly && props.dialect !== "sqlite"}>
                                <Icon name="chevrons-up-down" size={11} tone="muted-foreground" />
                              </If>
                            </>
                          }
                        >
                          <TextInput
                            size="xs"
                            monospace
                            autoFocus
                            value={col().collation ?? ""}
                            placeholder="NULL"
                            onChange={(v) => patchColumn(realIdx(), { collation: v.trim() || null })}
                            onSubmit={stopEdit}
                            onBlur={stopEdit}
                            accessibilityLabel="collation"
                            class="h-5 flex-1"
                          />
                        </If>
                      </View>

                      {/* is_nullable (YES/NO dropdown) */}
                      <View
                        testID={`structure-cell-${i()}-nullable`}
                        class={`h-full w-24 shrink-0 flex-row items-center justify-between gap-1 border-r border-hairline/60 px-2 ${cellDirtyCls(diff().nullable)}`}
                        onPress={(e) => {
                          stopEdit();
                          selectedIdx.set(i());
                          if (!props.readOnly && !col().primaryKey) {
                            openNullableMenu(col(), e.pagePosition, (patch) =>
                              patchColumn(realIdx(), patch),
                            );
                          }
                        }}
                      >
                        <Text class="min-w-0 flex-1 text-center font-mono text-[11.5px] text-foreground">
                          {col().nullable ? "YES" : "NO"}
                        </Text>
                        <If when={!props.readOnly && !col().primaryKey}>
                          <Icon name="chevrons-up-down" size={11} tone="muted-foreground" />
                        </If>
                      </View>

                      {/* check */}
                      <View
                        testID={`structure-cell-${i()}-check`}
                        class={`h-full w-28 shrink-0 justify-center border-r border-hairline/60 px-2 ${cellDirtyCls(diff().check)}`}
                      >
                        <Text
                          class={`truncate font-mono text-[11.5px] ${
                            checkText() ? "text-foreground" : "text-null-text"
                          }`}
                        >
                          {checkText() || "NULL"}
                        </Text>
                      </View>

                      {/* column_default (dropdown + Advanced manual input) */}
                      <View
                        testID={`structure-cell-${i()}-defaultValue`}
                        class={`h-full w-36 shrink-0 flex-row items-center justify-between gap-1 border-r border-hairline/60 px-2 ${cellDirtyCls(diff().defaultValue)}`}
                        onPress={(e) => {
                          selectedIdx.set(i());
                          if (props.readOnly) return;
                          if (e.clickCount >= 2) {
                            startEdit(i(), realIdx(), "defaultValue");
                            return;
                          }
                          if (!isEditing(realIdx(), "defaultValue")) {
                            stopEdit();
                            openDefaultValueMenu(
                              col(),
                              e.pagePosition,
                              (patch) => patchColumn(realIdx(), patch),
                              () => startEdit(i(), realIdx(), "defaultValue"),
                            );
                          }
                        }}
                      >
                        <If
                          when={isEditing(realIdx(), "defaultValue")}
                          else={
                            <>
                              <Text
                                class={`min-w-0 flex-1 truncate font-mono text-[11.5px] ${
                                  col().defaultValue != null && col().defaultValue !== ""
                                    ? "text-foreground"
                                    : "text-null-text"
                                }`}
                              >
                                {col().defaultValue === "" || col().defaultValue === "''"
                                  ? "EMPTY"
                                  : (col().defaultValue ?? "NULL")}
                              </Text>
                              <If when={!props.readOnly}>
                                <Icon name="chevrons-up-down" size={11} tone="muted-foreground" />
                              </If>
                            </>
                          }
                        >
                          <TextInput
                            size="xs"
                            monospace
                            autoFocus
                            value={col().defaultValue ?? ""}
                            placeholder="NULL"
                            onChange={(v) => patchColumn(realIdx(), { defaultValue: v || null })}
                            onSubmit={stopEdit}
                            onBlur={stopEdit}
                            accessibilityLabel="column_default"
                            class="h-5 flex-1"
                          />
                        </If>
                      </View>

                      {/* extra (dropdown + Manual input) */}
                      <View
                        testID={`structure-cell-${i()}-extra`}
                        class={`h-full w-36 shrink-0 flex-row items-center justify-between gap-1 border-r border-hairline/60 px-2 ${cellDirtyCls(diff().extra)}`}
                        onPress={(e) => {
                          selectedIdx.set(i());
                          if (props.readOnly) return;
                          if (e.clickCount >= 2) {
                            startEdit(i(), realIdx(), "extra");
                            return;
                          }
                          if (!isEditing(realIdx(), "extra")) {
                            stopEdit();
                            openExtraMenu(
                              col(),
                              e.pagePosition,
                              (patch) => patchColumn(realIdx(), patch),
                              () => startEdit(i(), realIdx(), "extra"),
                            );
                          }
                        }}
                      >
                        <If
                          when={isEditing(realIdx(), "extra")}
                          else={
                            <>
                              <Text
                                class={`min-w-0 flex-1 truncate font-mono text-[11.5px] ${
                                  extraDisplay() ? "text-foreground" : "text-null-text"
                                }`}
                              >
                                {extraDisplay() || "EMPTY"}
                              </Text>
                              <If when={!props.readOnly}>
                                <Icon name="chevrons-up-down" size={11} tone="muted-foreground" />
                              </If>
                            </>
                          }
                        >
                          <TextInput
                            size="xs"
                            monospace
                            autoFocus
                            value={extraDisplay()}
                            placeholder="EMPTY"
                            onChange={(v) => {
                              const trimmed = v.trim();
                              patchColumn(realIdx(), {
                                extra: trimmed || null,
                                autoIncrement: /\bauto_?increment\b/i.test(trimmed),
                              });
                            }}
                            onSubmit={stopEdit}
                            onBlur={stopEdit}
                            accessibilityLabel="extra"
                            class="h-5 flex-1"
                          />
                        </If>
                      </View>

                      {/* foreign_key */}
                      <View
                        testID={`structure-cell-${i()}-foreignKey`}
                        class={`h-full w-32 shrink-0 flex-row items-center justify-between gap-1 border-r border-hairline/60 px-2 ${cellDirtyCls(diff().foreignKey)}`}
                        onPress={() => {
                          stopEdit();
                          selectedIdx.set(i());
                          if (props.onInspectForeignKeys && fkText()) {
                            props.onInspectForeignKeys();
                          }
                        }}
                      >
                        <Text
                          class={`min-w-0 flex-1 truncate font-mono text-[11.5px] ${
                            fkText() ? "text-fk-badge" : "text-null-text"
                          }`}
                        >
                          {fkText() || "EMPTY"}
                        </Text>
                        <Icon name="arrow-right" size={11} tone="muted-foreground" />
                      </View>

                      {/* comment */}
                      <View
                        testID={`structure-cell-${i()}-comment`}
                        class={`h-full min-w-52 flex-1 justify-center px-2 ${cellDirtyCls(diff().comment)}`}
                        onPress={(e) => {
                          if ((e.clickCount >= 2 || isSelected()) && !isEditing(realIdx(), "comment")) {
                            startEdit(i(), realIdx(), "comment");
                          } else {
                            stopEdit();
                            selectedIdx.set(i());
                          }
                        }}
                      >
                        <If
                          when={isEditing(realIdx(), "comment")}
                          else={
                            <Text
                              class={`truncate text-[11.5px] ${
                                col().comment ? "text-foreground" : "text-null-text"
                              }`}
                            >
                              {col().comment ?? "EMPTY"}
                            </Text>
                          }
                        >
                          <TextInput
                            size="xs"
                            autoFocus
                            value={col().comment ?? ""}
                            placeholder="EMPTY"
                            onChange={(v) => patchColumn(realIdx(), { comment: v || null })}
                            onSubmit={stopEdit}
                            onBlur={stopEdit}
                            accessibilityLabel="comment"
                            class="h-5"
                          />
                        </If>
                      </View>
                    </View>
                  );
                }}
              </Each>
            </View>
          </Scroll>
        </View>
      </Scroll>
    </View>
  );
}
