import { signal, Scroll, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Button, Checkbox, IconButton, Select, TextInput } from "../../components";
import type { ColumnDraft, Dialect, TableDraft } from "../../lib/native";
import {
  hasUnsignedModifier,
  isCustomTypeValidForDialect,
  parseCustomType,
  presetFor,
  presetsForDialect,
  renderTypeText,
} from "./columnTypes";
import { FieldPropertiesPane } from "./FieldPropertiesPane";

export interface ColumnsGridProps {
  dialect: Dialect;
  draft: TableDraft;
  onUpdateColumn: (idx: number, patch: Partial<ColumnDraft>) => void;
  onAddColumn: (insertAfterIdx?: number) => void;
  onMoveColumn: (idx: number, delta: -1 | 1) => void;
  onRemoveColumn: (idx: number) => void;
  onSetColumnUnique: (columnName: string, unique: boolean) => void;
}

const CUSTOM_TYPE_VALUE = "__custom__";
const HEADER_CELL = "text-[11px] font-medium text-muted-foreground";

/** Stable per-column keys so row-local state follows the column across moves/deletes. */
function withColumnKeys(columns: ColumnDraft[]): Array<{ key: string; col: ColumnDraft }> {
  const seen = new Map<string, number>();
  return columns.map((col) => {
    const base = col.originalName ?? col.name;
    const occurrence = seen.get(base) ?? 0;
    seen.set(base, occurrence + 1);
    return { key: `${base}#${occurrence}`, col };
  });
}

function parseOptionalInt(value: string): number | null | undefined {
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (!/^-?\d+$/.test(trimmed)) return undefined;
  return Number.parseInt(trimmed, 10);
}

/** Navicat-style Master-Detail Fields editor: compact grid on top + properties pane below. */
export function ColumnsGrid(props: ColumnsGridProps) {
  const selectedIdx = signal(0);

  const clampedIdx = () => {
    const len = props.draft.columns.length;
    if (len === 0) return -1;
    const cur = selectedIdx();
    return cur < 0 ? 0 : cur >= len ? len - 1 : cur;
  };

  const selectedCol = (): ColumnDraft | null => {
    const idx = clampedIdx();
    return idx >= 0 ? (props.draft.columns[idx] ?? null) : null;
  };

  const patchColumn = (idx: number, patch: Partial<ColumnDraft>) => {
    const col = props.draft.columns[idx];
    if (!col) return;
    const next = { ...col, ...patch };
    props.onUpdateColumn(idx, { ...patch, dataType: renderTypeText(next) });
  };

  const isUnique = (columnName: string) =>
    props.draft.indexes.some(
      (ix) =>
        ix.unique && !ix.primary && ix.columns.length === 1 && ix.columns[0] === columnName,
    );

  const canonicalBase = (col: ColumnDraft): string => {
    const raw = (col.typeBase ?? "").trim();
    return presetFor(props.dialect, raw)?.base ?? raw;
  };

  const typeOptions = (col: ColumnDraft) => {
    const options = presetsForDialect(props.dialect).map((p) => ({
      value: p.base,
      label: p.base,
    }));
    const raw = (col.typeBase ?? "").trim();
    if (raw && !presetFor(props.dialect, raw)) {
      const label = col.typeSchema ? `${col.typeSchema}.${raw}` : raw;
      options.push({ value: raw, label });
    }
    options.push({ value: CUSTOM_TYPE_VALUE, label: t("designer.col_type_custom") });
    return options;
  };

  const changeTypeBase = (idx: number, col: ColumnDraft, base: string) => {
    const preset = presetFor(props.dialect, base);
    const oldPreset = presetFor(props.dialect, col.typeBase ?? "");
    const sameFamily =
      preset != null && oldPreset != null && preset.family === oldPreset.family;
    const keepSuffix =
      preset?.unsigned && hasUnsignedModifier(col.typeSuffix)
        ? col.typeSuffix ?? null
        : null;
    patchColumn(idx, {
      typeBase: preset?.base ?? base,
      typeSchema: null,
      typeSuffix: keepSuffix,
      typeLength: !preset?.length
        ? null
        : sameFamily && col.typeLength != null
          ? col.typeLength
          : (preset.defaultLength ?? null),
      typeScale: !preset?.scale
        ? null
        : sameFamily && col.typeScale != null
          ? col.typeScale
          : (preset.defaultScale ?? null),
    });
  };

  const changeTypeArg = (idx: number, field: "typeLength" | "typeScale", value: string) => {
    const parsed = parseOptionalInt(value);
    if (parsed === undefined) return;
    patchColumn(idx, { [field]: parsed });
  };

  const handleAdd = () => {
    props.onAddColumn();
    selectedIdx.set(props.draft.columns.length - 1);
  };

  const handleInsert = () => {
    const idx = clampedIdx();
    if (idx < 0) {
      handleAdd();
      return;
    }
    props.onAddColumn(idx);
    selectedIdx.set(idx + 1);
  };

  const handleMove = (delta: -1 | 1) => {
    const idx = clampedIdx();
    const next = idx + delta;
    if (idx < 0 || next < 0 || next >= props.draft.columns.length) return;
    props.onMoveColumn(idx, delta);
    selectedIdx.set(next);
  };

  const handleRemove = () => {
    const idx = clampedIdx();
    if (idx < 0 || props.draft.columns.length <= 1) return;
    props.onRemoveColumn(idx);
    selectedIdx.set(Math.min(idx, props.draft.columns.length - 1));
  };

  return (
    <View class="flex-1">
      <View class="flex-row items-center justify-between border-b border-hairline bg-surface-subtle/30 px-3 py-1.5">
        <View class="flex-row items-center gap-1">
          <Button
            size="xs"
            variant="outline"
            icon="plus"
            label={t("designer.add_column")}
            onPress={handleAdd}
          />
          <Button
            size="xs"
            variant="ghost"
            label={t("designer.insert_column")}
            onPress={handleInsert}
          />
          <IconButton
            icon="arrow-up"
            size="xs"
            disabled={clampedIdx() <= 0}
            tooltip={t("designer.move_up")}
            accessibilityLabel={t("designer.move_up")}
            onPress={() => handleMove(-1)}
          />
          <IconButton
            icon="arrow-down"
            size="xs"
            disabled={clampedIdx() < 0 || clampedIdx() >= props.draft.columns.length - 1}
            tooltip={t("designer.move_down")}
            accessibilityLabel={t("designer.move_down")}
            onPress={() => handleMove(1)}
          />
          <IconButton
            icon="trash"
            size="xs"
            disabled={props.draft.columns.length <= 1}
            tooltip={t("designer.delete_column")}
            accessibilityLabel={t("designer.delete_column")}
            onPress={handleRemove}
          />
        </View>
        <Text
          class="text-[11px] text-muted-foreground"
          style={{ fontVariant: ["tabular-nums"] }}
        >
          {t("designer.columns_count", { count: String(props.draft.columns.length) })}
        </Text>
      </View>

      <Scroll class="flex-1">
        <View class="min-w-[680px]">
          <View class="flex-row items-center gap-1.5 border-b border-hairline bg-surface-subtle/60 px-3 py-1.5">
            <Text class={`${HEADER_CELL} w-6 text-center`}>#</Text>
            <Text class={`${HEADER_CELL} min-w-32 flex-1`}>{t("designer.col_name")}</Text>
            <Text class={`${HEADER_CELL} w-36`}>{t("designer.col_type")}</Text>
            <Text class={`${HEADER_CELL} w-16`}>{t("designer.col_length")}</Text>
            <Text class={`${HEADER_CELL} w-14`}>{t("designer.col_scale")}</Text>
            <Text class={`${HEADER_CELL} w-14 text-center`}>{t("designer.col_not_null")}</Text>
            <Text class={`${HEADER_CELL} w-10 text-center`}>{t("designer.col_key")}</Text>
            <Text class={`${HEADER_CELL} min-w-28 flex-1`}>{t("designer.col_comment")}</Text>
          </View>

          <Each of={withColumnKeys(props.draft.columns)} key={(entry) => entry.key}>
            {(entry, i) => {
              const col = () => entry().col;
              const isSelected = () => clampedIdx() === i();
              const customType = signal(false);
              const customText = signal("");
              const customError = signal(false);

              const commitCustomType = () => {
                const text = customText().trim();
                if (!text) {
                  customType.set(false);
                  customError.set(false);
                  return;
                }
                const parsed = parseCustomType(text);
                if (!isCustomTypeValidForDialect(props.dialect, parsed)) {
                  customError.set(true);
                  return;
                }
                const cur = col();
                const merged: Partial<ColumnDraft> = { ...parsed };
                const sameBase =
                  (parsed.typeBase ?? "").toLowerCase() ===
                    (cur.typeBase ?? "").toLowerCase() && !text.includes("(");
                if (sameBase) {
                  merged.typeLength = cur.typeLength ?? null;
                  merged.typeScale = cur.typeScale ?? null;
                  merged.typeSuffix = cur.typeSuffix ?? null;
                  if (!parsed.typeSchema) merged.typeSchema = cur.typeSchema ?? null;
                }
                patchColumn(i(), merged);
                customType.set(false);
                customError.set(false);
              };

              const preset = () => presetFor(props.dialect, col().typeBase ?? "");

              return (
                <View
                  onPress={() => selectedIdx.set(i())}
                  class={`flex-row items-center gap-1.5 border-b border-hairline/70 px-3 py-1 transition-colors duration-120 ${
                    isSelected() ? "bg-primary/10" : "hover:bg-accent/40"
                  }`}
                >
                  <Text
                    class={`w-6 text-center text-[11px] ${
                      isSelected() ? "font-semibold text-primary" : "text-muted-foreground"
                    }`}
                    style={{ fontVariant: ["tabular-nums"] }}
                  >
                    {String(i() + 1)}
                  </Text>

                  <TextInput
                    value={col().name}
                    onFocus={() => selectedIdx.set(i())}
                    onChange={(v) => {
                      selectedIdx.set(i());
                      props.onUpdateColumn(i(), { name: v });
                    }}
                    placeholder={t("designer.col_name")}
                    accessibilityLabel={t("designer.col_name")}
                    monospace
                    size="xs"
                    class="min-w-32 flex-1"
                  />

                  <If when={!customType()}>
                    <Select
                      value={canonicalBase(col()) || null}
                      options={typeOptions(col())}
                      onChange={(v) => {
                        selectedIdx.set(i());
                        if (v === CUSTOM_TYPE_VALUE) {
                          customText.set(renderTypeText(col()));
                          customError.set(false);
                          customType.set(true);
                        } else if (v && v !== canonicalBase(col())) {
                          changeTypeBase(i(), col(), v);
                        }
                      }}
                      placeholder={t("designer.col_type")}
                      accessibilityLabel={t("designer.col_type")}
                      searchable
                      size="xs"
                      class="w-36"
                    />
                  </If>

                  <If when={customType()}>
                    <View class="w-36">
                      <View class="flex-row items-center gap-1">
                        <TextInput
                          value={customText()}
                          onFocus={() => selectedIdx.set(i())}
                          onChange={(v) => {
                            customText.set(v);
                            customError.set(false);
                          }}
                          onSubmit={commitCustomType}
                          placeholder={t("designer.col_type")}
                          accessibilityLabel={t("designer.col_type")}
                          invalid={customError()}
                          monospace
                          size="xs"
                          class="min-w-0 flex-1"
                        />
                        <IconButton
                          icon="check"
                          size="xs"
                          accessibilityLabel={t("designer.col_type_done")}
                          onPress={commitCustomType}
                        />
                        <IconButton
                          icon="x"
                          size="xs"
                          accessibilityLabel={t("common.cancel")}
                          onPress={() => {
                            customType.set(false);
                            customError.set(false);
                          }}
                        />
                      </View>
                      <If when={customError()}>
                        <Text class="text-[10px] text-destructive">
                          {t("designer.col_type_invalid")}
                        </Text>
                      </If>
                    </View>
                  </If>

                  <TextInput
                    value={col().typeLength != null ? String(col().typeLength) : ""}
                    onFocus={() => selectedIdx.set(i())}
                    onChange={(v) => changeTypeArg(i(), "typeLength", v)}
                    placeholder="—"
                    accessibilityLabel={t("designer.col_length")}
                    monospace
                    size="xs"
                    disabled={preset() != null && !preset()?.length}
                    class="w-16"
                  />

                  <TextInput
                    value={col().typeScale != null ? String(col().typeScale) : ""}
                    onFocus={() => selectedIdx.set(i())}
                    onChange={(v) => changeTypeArg(i(), "typeScale", v)}
                    placeholder="—"
                    accessibilityLabel={t("designer.col_scale")}
                    monospace
                    size="xs"
                    disabled={preset() != null && !preset()?.scale}
                    class="w-14"
                  />

                  <View class="w-14 items-center">
                    <Checkbox
                      checked={!col().nullable}
                      disabled={col().primaryKey}
                      onChange={(notNull) => {
                        selectedIdx.set(i());
                        patchColumn(i(), { nullable: !notNull });
                      }}
                      accessibilityLabel={t("designer.col_not_null")}
                    />
                  </View>

                  <View class="w-10 items-center">
                    <IconButton
                      icon="key"
                      size="xs"
                      iconSize={13}
                      active={col().primaryKey}
                      tone={col().primaryKey ? "warning" : "muted-foreground"}
                      tooltip={t("designer.col_pk")}
                      accessibilityLabel={t("designer.col_pk")}
                      onPress={() => {
                        selectedIdx.set(i());
                        const nextPk = !col().primaryKey;
                        patchColumn(i(), {
                          primaryKey: nextPk,
                          nullable: nextPk ? false : col().nullable,
                        });
                      }}
                    />
                  </View>

                  <TextInput
                    value={col().comment ?? ""}
                    onFocus={() => selectedIdx.set(i())}
                    onChange={(v) => {
                      selectedIdx.set(i());
                      props.onUpdateColumn(i(), { comment: v || null });
                    }}
                    placeholder={t("designer.col_comment")}
                    accessibilityLabel={t("designer.col_comment")}
                    size="xs"
                    class="min-w-28 flex-1"
                  />
                </View>
              );
            }}
          </Each>
        </View>
      </Scroll>

      <If when={selectedCol()}>
        {(col) => (
          <FieldPropertiesPane
            dialect={props.dialect}
            column={col()}
            isUnique={isUnique(col().name)}
            onPatchColumn={(patch) => patchColumn(clampedIdx(), patch)}
            onSetUnique={(unique) => props.onSetColumnUnique(col().name, unique)}
          />
        )}
      </If>
    </View>
  );
}
