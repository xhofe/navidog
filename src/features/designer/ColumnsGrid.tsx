import { Scroll, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Button, Checkbox, IconButton, Select, TextInput } from "../../components";
import type { ColumnDraft, Dialect, TableDraft } from "../../lib/native";

interface TypePreset {
  base: string;
  /** Whether the type takes a length/precision argument, e.g. `varchar(120)`. */
  length?: boolean;
  /** Whether the type takes a scale argument, e.g. `numeric(10,2)`. */
  scale?: boolean;
}

const PG_PRESETS: TypePreset[] = [
  { base: "int2" },
  { base: "int4" },
  { base: "int8" },
  { base: "float4" },
  { base: "float8" },
  { base: "bool" },
  { base: "text" },
  { base: "varchar", length: true },
  { base: "char", length: true },
  { base: "numeric", length: true, scale: true },
  { base: "money" },
  { base: "uuid" },
  { base: "json" },
  { base: "jsonb" },
  { base: "bytea" },
  { base: "date" },
  { base: "time", length: true },
  { base: "timetz", length: true },
  { base: "timestamp", length: true },
  { base: "timestamptz", length: true },
  { base: "interval" },
  { base: "bit", length: true },
  { base: "varbit", length: true },
];

const MYSQL_PRESETS: TypePreset[] = [
  { base: "tinyint", length: true },
  { base: "smallint" },
  { base: "mediumint" },
  { base: "int" },
  { base: "bigint" },
  { base: "float" },
  { base: "double" },
  { base: "decimal", length: true, scale: true },
  { base: "varchar", length: true },
  { base: "char", length: true },
  { base: "text" },
  { base: "mediumtext" },
  { base: "longtext" },
  { base: "blob" },
  { base: "date" },
  { base: "datetime", length: true },
  { base: "timestamp", length: true },
  { base: "time", length: true },
  { base: "year" },
  { base: "json" },
];

const SQLITE_PRESETS: TypePreset[] = [
  { base: "INTEGER" },
  { base: "TEXT" },
  { base: "REAL" },
  { base: "BLOB" },
  { base: "NUMERIC", length: true, scale: true },
  { base: "VARCHAR", length: true },
  { base: "BOOLEAN" },
  { base: "DATE" },
  { base: "DATETIME" },
];

function presetsForDialect(dialect: Dialect): TypePreset[] {
  if (dialect === "postgres") return PG_PRESETS;
  if (dialect === "sqlite") return SQLITE_PRESETS;
  return MYSQL_PRESETS;
}

/** Finds the preset for a stored base, ignoring a MySQL `unsigned` suffix. */
function presetFor(dialect: Dialect, base: string): TypePreset | undefined {
  const normalized = base
    .trim()
    .toLowerCase()
    .replace(/ unsigned$/, "")
    .replace(/ zerofill$/, "");
  return presetsForDialect(dialect).find((p) => p.base.toLowerCase() === normalized);
}

/** Renders the flat `dataType` spelling from structured parts (kept in sync for the Rust diff). */
function renderTypeText(col: ColumnDraft): string {
  const base = (col.typeBase ?? "").trim();
  if (!base) return col.dataType;
  if (base.includes("(") || base.includes("[")) return base;
  const head = col.typeSchema ? `${col.typeSchema}.${base}` : base;
  if (col.typeLength != null && col.typeScale != null) {
    return `${head}(${col.typeLength},${col.typeScale})`;
  }
  if (col.typeLength != null) return `${head}(${col.typeLength})`;
  return head;
}

function parseTypeArg(value: string): number | null | undefined {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isNaN(parsed) ? undefined : parsed;
}

export interface ColumnsGridProps {
  dialect: Dialect;
  draft: TableDraft;
  onUpdateColumn: (idx: number, patch: Partial<ColumnDraft>) => void;
  onAddColumn: () => void;
  onMoveColumn: (idx: number, delta: -1 | 1) => void;
  onRemoveColumn: (idx: number) => void;
  onSetColumnUnique: (columnName: string, unique: boolean) => void;
  onPatchDraft: (patch: Partial<TableDraft>) => void;
}

const CELL = "min-w-0";
const HEADER_CELL =
  "text-[11px] font-medium text-muted-foreground";

/** Navicat-style editable field grid: name / type / length / scale / flags / default / comment. */
export function ColumnsGrid(props: ColumnsGridProps) {
  const patchColumn = (idx: number, patch: Partial<ColumnDraft>) => {
    const col = props.draft.columns[idx];
    if (!col) return;
    const next = { ...col, ...patch };
    props.onUpdateColumn(idx, { ...patch, dataType: renderTypeText(next) });
  };

  const isUnique = (columnName: string) =>
    props.draft.indexes.some(
      (ix) =>
        ix.unique &&
        !ix.primary &&
        ix.columns.length === 1 &&
        ix.columns[0] === columnName,
    );

  const typeOptions = (col: ColumnDraft) => {
    const presets = presetsForDialect(props.dialect);
    const options = presets.map((p) => ({ value: p.base, label: p.base }));
    const currentBase = (col.typeBase ?? "").trim();
    const known =
      currentBase !== "" &&
      presets.some((p) => p.base.toLowerCase() === currentBase.toLowerCase());
    if (currentBase && !known) {
      const label = col.typeSchema ? `${col.typeSchema}.${currentBase}` : currentBase;
      options.push({ value: currentBase, label });
    }
    return options;
  };

  const changeTypeBase = (idx: number, col: ColumnDraft, base: string) => {
    const preset = presetFor(props.dialect, base);
    patchColumn(idx, {
      typeBase: base,
      typeSchema: null,
      typeLength: preset?.length ? col.typeLength ?? null : null,
      typeScale: preset?.scale ? col.typeScale ?? null : null,
    });
  };

  const changeTypeArg = (
    idx: number,
    col: ColumnDraft,
    field: "typeLength" | "typeScale",
    value: string,
  ) => {
    const parsed = parseTypeArg(value);
    if (parsed === undefined) return;
    patchColumn(idx, { [field]: parsed });
  };

  const header = (label: string, cls: string) => (
    <Text class={`${HEADER_CELL} ${cls}`}>{label}</Text>
  );

  return (
    <View class="flex-1">
      <View class="flex-row items-center justify-between border-b border-border/60 px-3 py-1.5">
        <Text class="text-xs text-muted-foreground">
          {t("designer.columns_count", { count: String(props.draft.columns.length) })}
        </Text>
        <Button
          size="xs"
          variant="outline"
          icon="plus"
          label={t("designer.add_column")}
          onPress={props.onAddColumn}
        />
      </View>

      <Scroll class="flex-1">
        <View class="min-w-[920px]">
          {/* Header */}
          <View class="flex-row items-center gap-1.5 border-b border-border bg-surface-subtle/60 px-3 py-1.5">
            {header(t("designer.col_name"), "min-w-28 flex-1")}
            {header(t("designer.col_type"), "w-40")}
            {header(t("designer.col_length"), "w-[4.5rem]")}
            {header(t("designer.col_scale"), "w-[4.5rem]")}
            {header(t("designer.col_nullable"), "w-16 text-center")}
            {header(t("designer.col_pk"), "w-14 text-center")}
            {header(t("designer.col_unique"), "w-14 text-center")}
            {header(t("designer.col_auto_inc"), "w-14 text-center")}
            {header(t("designer.col_default"), "w-36")}
            {header(t("designer.col_comment"), "min-w-24 flex-1")}
            <View class="w-[4.5rem]" />
          </View>

          {/* Rows */}
          <Each of={props.draft.columns} key={(_, i) => String(i)}>
            {(col, i) => {
              const c = col();
              const preset = presetFor(props.dialect, c.typeBase ?? "");
              const lengthDisabled = preset ? !preset.length : false;
              const scaleDisabled = preset ? !preset.scale : false;
              return (
                <View class="flex-row items-center gap-1.5 border-b border-border/40 px-3 py-1 hover:bg-accent/40">
                  <TextInput
                    value={c.name}
                    onChange={(v) => props.onUpdateColumn(i(), { name: v })}
                    placeholder={t("designer.col_name")}
                    accessibilityLabel={t("designer.col_name")}
                    monospace
                    size="xs"
                    class={`min-w-28 flex-1 ${CELL}`}
                  />
                  <Select
                    value={(c.typeBase ?? "").trim() || null}
                    options={typeOptions(c)}
                    onChange={(v) => {
                      if (v && v !== (c.typeBase ?? "").trim()) changeTypeBase(i(), c, v);
                    }}
                    placeholder={t("designer.col_type")}
                    accessibilityLabel={t("designer.col_type")}
                    searchable
                    size="xs"
                    class="w-40"
                  />
                  <TextInput
                    value={c.typeLength != null ? String(c.typeLength) : ""}
                    onChange={(v) => changeTypeArg(i(), c, "typeLength", v)}
                    placeholder="—"
                    accessibilityLabel={t("designer.col_length")}
                    monospace
                    size="xs"
                    disabled={lengthDisabled}
                    class={`w-[4.5rem] ${CELL}`}
                  />
                  <TextInput
                    value={c.typeScale != null ? String(c.typeScale) : ""}
                    onChange={(v) => changeTypeArg(i(), c, "typeScale", v)}
                    placeholder="—"
                    accessibilityLabel={t("designer.col_scale")}
                    monospace
                    size="xs"
                    disabled={scaleDisabled}
                    class={`w-[4.5rem] ${CELL}`}
                  />
                  <View class="w-16 items-center">
                    <Checkbox
                      checked={c.nullable}
                      disabled={c.primaryKey}
                      onChange={(v) => patchColumn(i(), { nullable: v })}
                      accessibilityLabel={t("designer.col_nullable")}
                    />
                  </View>
                  <View class="w-14 items-center">
                    <Checkbox
                      checked={c.primaryKey}
                      onChange={(v) =>
                        patchColumn(i(), { primaryKey: v, nullable: v ? false : c.nullable })
                      }
                      accessibilityLabel={t("designer.col_pk")}
                    />
                  </View>
                  <View class="w-14 items-center">
                    <Checkbox
                      checked={isUnique(c.name)}
                      onChange={(v) => props.onSetColumnUnique(c.name, v)}
                      accessibilityLabel={t("designer.col_unique")}
                    />
                  </View>
                  <View class="w-14 items-center">
                    <Checkbox
                      checked={c.autoIncrement}
                      onChange={(v) => patchColumn(i(), { autoIncrement: v })}
                      accessibilityLabel={t("designer.col_auto_inc")}
                    />
                  </View>
                  <TextInput
                    value={c.defaultValue ?? ""}
                    onChange={(v) => props.onUpdateColumn(i(), { defaultValue: v || null })}
                    placeholder={t("designer.col_default")}
                    accessibilityLabel={t("designer.col_default")}
                    monospace
                    size="xs"
                    class={`w-36 ${CELL}`}
                  />
                  <TextInput
                    value={c.comment ?? ""}
                    onChange={(v) => props.onUpdateColumn(i(), { comment: v || null })}
                    placeholder={t("designer.col_comment")}
                    accessibilityLabel={t("designer.col_comment")}
                    size="xs"
                    class={`min-w-24 flex-1 ${CELL}`}
                  />
                  <View class="flex-row items-center justify-end gap-0.5 w-[4.5rem]">
                    <IconButton
                      icon="arrow-up"
                      size="xs"
                      disabled={i() === 0}
                      accessibilityLabel={t("designer.move_up")}
                      onPress={() => props.onMoveColumn(i(), -1)}
                    />
                    <IconButton
                      icon="arrow-down"
                      size="xs"
                      disabled={i() === props.draft.columns.length - 1}
                      accessibilityLabel={t("designer.move_down")}
                      onPress={() => props.onMoveColumn(i(), 1)}
                    />
                    <IconButton
                      icon="trash"
                      size="xs"
                      disabled={props.draft.columns.length <= 1}
                      accessibilityLabel={t("common.delete")}
                      onPress={() => props.onRemoveColumn(i())}
                    />
                  </View>
                </View>
              );
            }}
          </Each>
        </View>
      </Scroll>

      {/* Bottom bar: table comment (+ MySQL collation), mirroring Navicat's field page footer */}
      <View class="flex-row items-center gap-2 border-t border-border bg-surface-subtle/60 px-3 py-1.5">
        <Text class="shrink-0 text-[11px] font-medium text-muted-foreground">
          {t("designer.table_comment_label")}
        </Text>
        <TextInput
          value={props.draft.comment ?? ""}
          onChange={(v) => props.onPatchDraft({ comment: v || null })}
          placeholder={t("common.comment")}
          accessibilityLabel={t("designer.table_comment_label")}
          size="xs"
          class="min-w-40 flex-1"
        />
        {(props.dialect === "mysql" || props.dialect === "mariadb") && (
          <>
            <Text class="shrink-0 text-[11px] font-medium text-muted-foreground">
              {t("designer.table_collation_label")}
            </Text>
            <TextInput
              value={props.draft.collation ?? ""}
              onChange={(v) => props.onPatchDraft({ collation: v || null })}
              placeholder="utf8mb4_0900_ai_ci"
              accessibilityLabel={t("designer.table_collation_label")}
              monospace
              size="xs"
              class="w-52"
            />
          </>
        )}
      </View>
    </View>
  );
}
