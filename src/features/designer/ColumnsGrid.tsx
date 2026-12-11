import { signal, Scroll, Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Button, Checkbox, IconButton, Select, TextInput } from "../../components";
import type { ColumnDraft, Dialect, TableDraft } from "../../lib/native";

type TypeFamily = "string" | "numeric" | "temporal" | "bit" | "other";

interface TypePreset {
  base: string;
  family: TypeFamily;
  /** Whether the type takes a length/precision argument, e.g. `varchar(120)`. */
  length?: boolean;
  /** Whether the type takes a scale argument, e.g. `numeric(10,2)`. */
  scale?: boolean;
  defaultLength?: number;
  defaultScale?: number;
}

const PG_PRESETS: TypePreset[] = [
  { base: "int2", family: "numeric" },
  { base: "int4", family: "numeric" },
  { base: "int8", family: "numeric" },
  { base: "float4", family: "numeric" },
  { base: "float8", family: "numeric" },
  { base: "bool", family: "other" },
  { base: "text", family: "string" },
  { base: "varchar", family: "string", length: true, defaultLength: 255 },
  { base: "char", family: "string", length: true, defaultLength: 1 },
  { base: "numeric", family: "numeric", length: true, scale: true, defaultLength: 10, defaultScale: 2 },
  { base: "money", family: "numeric" },
  { base: "uuid", family: "other" },
  { base: "json", family: "other" },
  { base: "jsonb", family: "other" },
  { base: "bytea", family: "other" },
  { base: "date", family: "temporal" },
  { base: "time", family: "temporal", length: true, defaultLength: 6 },
  { base: "timetz", family: "temporal", length: true, defaultLength: 6 },
  { base: "timestamp", family: "temporal", length: true, defaultLength: 6 },
  { base: "timestamptz", family: "temporal", length: true, defaultLength: 6 },
  { base: "interval", family: "temporal" },
  { base: "bit", family: "bit", length: true, defaultLength: 1 },
  { base: "varbit", family: "bit", length: true, defaultLength: 1 },
];

const MYSQL_PRESETS: TypePreset[] = [
  { base: "tinyint", family: "numeric", length: true, defaultLength: 1 },
  { base: "smallint", family: "numeric" },
  { base: "mediumint", family: "numeric" },
  { base: "int", family: "numeric" },
  { base: "bigint", family: "numeric" },
  { base: "float", family: "numeric" },
  { base: "double", family: "numeric" },
  { base: "decimal", family: "numeric", length: true, scale: true, defaultLength: 10, defaultScale: 2 },
  { base: "varchar", family: "string", length: true, defaultLength: 255 },
  { base: "char", family: "string", length: true, defaultLength: 1 },
  { base: "text", family: "string" },
  { base: "mediumtext", family: "string" },
  { base: "longtext", family: "string" },
  { base: "blob", family: "other" },
  { base: "date", family: "temporal" },
  { base: "datetime", family: "temporal", length: true, defaultLength: 0 },
  { base: "timestamp", family: "temporal", length: true, defaultLength: 0 },
  { base: "time", family: "temporal", length: true, defaultLength: 0 },
  { base: "year", family: "temporal" },
  { base: "json", family: "other" },
];

const SQLITE_PRESETS: TypePreset[] = [
  { base: "INTEGER", family: "numeric" },
  { base: "TEXT", family: "string" },
  { base: "REAL", family: "numeric" },
  { base: "BLOB", family: "other" },
  { base: "NUMERIC", family: "numeric", length: true, scale: true, defaultLength: 10, defaultScale: 2 },
  { base: "VARCHAR", family: "string", length: true, defaultLength: 255 },
  { base: "BOOLEAN", family: "other" },
  { base: "DATE", family: "temporal" },
  { base: "DATETIME", family: "temporal" },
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

/** Quotes an identifier only when it is not a plain lowercase name. */
function quoteIdentPart(name: string): string {
  return /^[a-z_][a-z0-9_$]*$/.test(name)
    ? name
    : `"${name.replace(/"/g, '""')}"`;
}

/** Schema-qualified type head with each identifier quoted as needed. */
function qualifiedHead(schema: string | null | undefined, base: string): string {
  const bracket = base.indexOf("[");
  const name = bracket >= 0 ? base.slice(0, bracket) : base;
  const arraySuffix = bracket >= 0 ? base.slice(bracket) : "";
  const quoted = quoteIdentPart(name);
  return schema
    ? `${quoteIdentPart(schema)}.${quoted}${arraySuffix}`
    : `${quoted}${arraySuffix}`;
}

/** Renders the flat `dataType` spelling from structured parts (kept in sync for the Rust diff). */
function renderTypeText(col: ColumnDraft): string {
  const base = (col.typeBase ?? "").trim();
  if (!base) return col.dataType;
  const suffix = col.typeSuffix ? ` ${col.typeSuffix}` : "";
  // Pre-rendered spellings with string literals (MySQL enum values) pass through.
  if (base.includes("(") && base.includes("'")) {
    const qualified = col.typeSchema
      ? `${quoteIdentPart(col.typeSchema)}.${base}`
      : base;
    return `${qualified}${suffix}`;
  }
  const head = qualifiedHead(col.typeSchema, base);
  if (base.includes("[") || base.includes("(")) return `${head}${suffix}`;
  if (col.typeLength != null && col.typeScale != null) {
    return `${head}(${col.typeLength},${col.typeScale})${suffix}`;
  }
  if (col.typeLength != null) return `${head}(${col.typeLength})${suffix}`;
  return `${head}${suffix}`;
}

function unquoteIdent(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/""/g, '"');
  }
  return trimmed;
}

/** Index of the last `.` outside quotes and parentheses, or -1. */
function lastTopLevelDot(text: string): number {
  let inSingle = false;
  let inDouble = false;
  let depth = 0;
  let last = -1;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inSingle) {
      if (c === "'") {
        if (text[i + 1] === "'") i++;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (c === '"') {
        if (text[i + 1] === '"') i++;
        else inDouble = false;
      }
      continue;
    }
    if (c === "'") inSingle = true;
    else if (c === '"') inDouble = true;
    else if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") depth = Math.max(0, depth - 1);
    else if (c === "." && depth === 0) last = i;
  }
  return last;
}

/** Parses free-form type text (`public.myenum`, `text[]`, `varchar(10)`, `decimal(10,2) unsigned`). */
function parseCustomType(text: string): Partial<ColumnDraft> {
  let rest = text.trim();
  const modifiers: string[] = [];
  let suffixMatch: RegExpMatchArray | null;
  while ((suffixMatch = rest.match(/\s+(unsigned|zerofill)$/i))) {
    modifiers.unshift(suffixMatch[1]);
    rest = rest.slice(0, suffixMatch.index).trim();
  }
  const typeSuffix = modifiers.length > 0 ? modifiers.join(" ") : null;
  let typeLength: number | null = null;
  let typeScale: number | null = null;
  const argsMatch = rest.match(/^(.*?)\((\d+)(?:\s*,\s*(\d+))?\)$/);
  if (argsMatch) {
    rest = argsMatch[1].trim();
    typeLength = Number.parseInt(argsMatch[2], 10);
    typeScale = argsMatch[3] != null ? Number.parseInt(argsMatch[3], 10) : null;
  }
  const dot = lastTopLevelDot(rest);
  if (dot > 0) {
    return {
      typeSchema: unquoteIdent(rest.slice(0, dot)),
      typeBase: unquoteIdent(rest.slice(dot + 1)),
      typeLength,
      typeScale,
      typeSuffix,
    };
  }
  return { typeSchema: null, typeBase: unquoteIdent(rest), typeLength, typeScale, typeSuffix };
}

/** True when an array bracket appears outside any quoted section. */
function hasArrayBracketOutsideQuotes(text: string): boolean {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inSingle) {
      if (c === "'") {
        if (text[i + 1] === "'") i++;
        else inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (c === '"') {
        if (text[i + 1] === '"') i++;
        else inDouble = false;
      }
      continue;
    }
    if (c === "'") inSingle = true;
    else if (c === '"') inDouble = true;
    else if (c === "[") return true;
  }
  return false;
}

/** Custom types must be expressible in the active dialect (no arrays/schema-qualified names outside PostgreSQL). */
function isCustomTypeValidForDialect(dialect: Dialect, parsed: Partial<ColumnDraft>): boolean {
  if (dialect === "postgres") return true;
  if (hasArrayBracketOutsideQuotes(parsed.typeBase ?? "")) return false;
  if (parsed.typeSchema) return false;
  return true;
}

/**
 * Stable per-column row keys: existing columns key by original name (survives
 * renames/patches), new columns by current name, disambiguated by occurrence.
 * Retained row state (custom-type editor, identity memory) follows the column
 * across moves/deletes instead of sticking to a row position.
 */
function withColumnKeys(
  columns: ColumnDraft[],
): Array<{ key: string; col: ColumnDraft }> {
  const seen = new Map<string, number>();
  return columns.map((col) => {
    const base = col.originalName ?? col.name;
    const occurrence = seen.get(base) ?? 0;
    seen.set(base, occurrence + 1);
    return { key: `${base}#${occurrence}`, col };
  });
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
const HEADER_CELL = "text-[11px] font-medium text-muted-foreground";
const CUSTOM_TYPE_VALUE = "__custom__";

/** Navicat-style editable field grid: name / type / length / scale / flags / default / comment. */
export function ColumnsGrid(props: ColumnsGridProps) {
  const patchColumn = (idx: number, patch: Partial<ColumnDraft>) => {
    const col = props.draft.columns[idx];
    if (!col) return;
    const next = { ...col, ...patch };
    const extra: Partial<ColumnDraft> = {};
    // Unchecking Auto Increment on a PostgreSQL identity column drops identity.
    if (patch.autoIncrement === false) extra.identityKind = null;
    props.onUpdateColumn(idx, {
      ...patch,
      ...extra,
      dataType: renderTypeText({ ...next, ...extra }),
    });
  };

  const isUnique = (columnName: string) =>
    props.draft.indexes.some(
      (ix) =>
        ix.unique &&
        !ix.primary &&
        ix.columns.length === 1 &&
        ix.columns[0] === columnName,
    );

  /** Canonical preset spelling for selection, or the stored base when not a preset. */
  const canonicalBase = (col: ColumnDraft): string => {
    const raw = (col.typeBase ?? "").trim();
    return presetFor(props.dialect, raw)?.base ?? raw;
  };

  const typeOptions = (col: ColumnDraft) => {
    const presets = presetsForDialect(props.dialect);
    const options = presets.map((p) => ({ value: p.base, label: p.base }));
    const raw = (col.typeBase ?? "").trim();
    if (raw && !presetFor(props.dialect, raw)) {
      const label = col.typeSchema ? `${col.typeSchema}.${raw}` : raw;
      options.push({ value: raw, label });
    }
    options.push({ value: CUSTOM_TYPE_VALUE, label: t("designer.col_type_custom") });
    return options;
  };

  const changeTypeBase = (idx: number, getCol: () => ColumnDraft, base: string) => {
    const col = getCol();
    const preset = presetFor(props.dialect, base);
    const oldPreset = presetFor(props.dialect, col.typeBase ?? "");
    const sameFamily = preset != null && oldPreset != null && preset.family === oldPreset.family;
    const normalizedOld = (col.typeBase ?? "")
      .trim()
      .toLowerCase()
      .replace(/ unsigned$/, "")
      .replace(/ zerofill$/, "");
    const normalizedNew = base.trim().toLowerCase();
    patchColumn(idx, {
      typeBase: preset?.base ?? base,
      typeSchema: null,
      typeSuffix: normalizedOld === normalizedNew ? col.typeSuffix ?? null : null,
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

  const changeTypeArg = (
    idx: number,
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

          {/* Rows: always read col() inside bindings/handlers — Each never
              reruns its row body, but item/index signals stay current. */}
          <Each of={withColumnKeys(props.draft.columns)} key={(entry) => entry.key}>
            {(entry, i) => {
              const col = () => entry().col;
              const customType = signal(false);
              const customText = signal("");
              const customError = signal(false);
              const rememberedIdentity = signal<string | null>(null);
              const commitCustomType = () => {
                const text = customText();
                const parsed = parseCustomType(text);
                if (!isCustomTypeValidForDialect(props.dialect, parsed)) {
                  customError.set(true);
                  return;
                }
                const cur = col();
                const merged: Partial<ColumnDraft> = { ...parsed };
                // Same base retyped without dimensions: keep the stored ones.
                const sameBase =
                  (parsed.typeBase ?? "").toLowerCase() ===
                    (cur.typeBase ?? "").toLowerCase() &&
                  !text.includes("(");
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
              return (
                <View class="flex-row items-center gap-1.5 border-b border-border/40 px-3 py-1 hover:bg-accent/40">
                  <TextInput
                    value={col().name}
                    onChange={(v) => props.onUpdateColumn(i(), { name: v })}
                    placeholder={t("designer.col_name")}
                    accessibilityLabel={t("designer.col_name")}
                    monospace
                    size="xs"
                    class={`min-w-28 flex-1 ${CELL}`}
                  />
                  <If when={!customType()}>
                    <Select
                      value={canonicalBase(col()) || null}
                      options={typeOptions(col())}
                      onChange={(v) => {
                        if (v === CUSTOM_TYPE_VALUE) {
                          customText.set(renderTypeText(col()));
                          customError.set(false);
                          customType.set(true);
                        } else if (v && v !== canonicalBase(col())) {
                          changeTypeBase(i(), col, v);
                        }
                      }}
                      placeholder={t("designer.col_type")}
                      accessibilityLabel={t("designer.col_type")}
                      searchable
                      size="xs"
                      class="w-40"
                    />
                  </If>
                  <If when={customType()}>
                    <View class="w-40">
                      <View class="flex-row items-center gap-1">
                        <TextInput
                          value={customText()}
                          onChange={(v) => {
                            customText.set(v);
                            customError.set(false);
                          }}
                          placeholder={t("designer.col_type")}
                          accessibilityLabel={t("designer.col_type")}
                          invalid={customError()}
                          monospace
                          size="xs"
                          class={`flex-1 ${CELL}`}
                        />
                        <IconButton
                          icon="check"
                          size="xs"
                          accessibilityLabel={t("designer.col_type_done")}
                          onPress={commitCustomType}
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
                    onChange={(v) => changeTypeArg(i(), "typeLength", v)}
                    placeholder="—"
                    accessibilityLabel={t("designer.col_length")}
                    monospace
                    size="xs"
                    disabled={
                      presetFor(props.dialect, col().typeBase ?? "") != null &&
                      !presetFor(props.dialect, col().typeBase ?? "")?.length
                    }
                    class={`w-[4.5rem] ${CELL}`}
                  />
                  <TextInput
                    value={col().typeScale != null ? String(col().typeScale) : ""}
                    onChange={(v) => changeTypeArg(i(), "typeScale", v)}
                    placeholder="—"
                    accessibilityLabel={t("designer.col_scale")}
                    monospace
                    size="xs"
                    disabled={
                      presetFor(props.dialect, col().typeBase ?? "") != null &&
                      !presetFor(props.dialect, col().typeBase ?? "")?.scale
                    }
                    class={`w-[4.5rem] ${CELL}`}
                  />
                  <View class="w-16 items-center">
                    <Checkbox
                      checked={col().nullable}
                      disabled={col().primaryKey}
                      onChange={(v) => patchColumn(i(), { nullable: v })}
                      accessibilityLabel={t("designer.col_nullable")}
                    />
                  </View>
                  <View class="w-14 items-center">
                    <Checkbox
                      checked={col().primaryKey}
                      onChange={(v) =>
                        patchColumn(i(), { primaryKey: v, nullable: v ? false : col().nullable })
                      }
                      accessibilityLabel={t("designer.col_pk")}
                    />
                  </View>
                  <View class="w-14 items-center">
                    <Checkbox
                      checked={isUnique(col().name)}
                      onChange={(v) => props.onSetColumnUnique(col().name, v)}
                      accessibilityLabel={t("designer.col_unique")}
                    />
                  </View>
                  <View class="w-14 items-center">
                    <Checkbox
                      checked={col().autoIncrement}
                      onChange={(v) => {
                        // Remember identity kind so re-checking Auto Increment
                        // restores it instead of silently dropping IDENTITY.
                        if (!v && col().identityKind) {
                          rememberedIdentity.set(col().identityKind ?? null);
                        }
                        patchColumn(i(), {
                          autoIncrement: v,
                          identityKind: v
                            ? (rememberedIdentity() ?? col().identityKind ?? null)
                            : null,
                        });
                      }}
                      accessibilityLabel={t("designer.col_auto_inc")}
                    />
                  </View>
                  <TextInput
                    value={col().defaultValue ?? ""}
                    onChange={(v) => props.onUpdateColumn(i(), { defaultValue: v || null })}
                    placeholder={t("designer.col_default")}
                    accessibilityLabel={t("designer.col_default")}
                    monospace
                    size="xs"
                    class={`w-36 ${CELL}`}
                  />
                  <TextInput
                    value={col().comment ?? ""}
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
