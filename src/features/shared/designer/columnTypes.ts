import type {
  CheckConstraintInfo,
  ColumnDraft,
  Dialect,
  ForeignKeyInfo,
  IndexInfo,
  TableDraft,
  TableMetadata,
} from "../../../lib/native";

export type TypeFamily = "string" | "numeric" | "temporal" | "bit" | "other";

export interface TypePreset {
  base: string;
  family: TypeFamily;
  /** Whether the type takes a length/precision argument, e.g. `varchar(120)`. */
  length?: boolean;
  /** Whether the type takes a scale argument, e.g. `numeric(10,2)`. */
  scale?: boolean;
  defaultLength?: number;
  defaultScale?: number;
  /** Whether MySQL/MariaDB `unsigned` applies to this type. */
  unsigned?: boolean;
}

const PG_PRESETS: TypePreset[] = [
  { base: "int2", family: "numeric" },
  { base: "int4", family: "numeric" },
  { base: "int8", family: "numeric" },
  { base: "float4", family: "numeric" },
  { base: "float8", family: "numeric" },
  { base: "numeric", family: "numeric", length: true, scale: true, defaultLength: 10, defaultScale: 2 },
  { base: "money", family: "numeric" },
  { base: "bool", family: "other" },
  { base: "varchar", family: "string", length: true, defaultLength: 255 },
  { base: "char", family: "string", length: true, defaultLength: 1 },
  { base: "text", family: "string" },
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
  { base: "bigint", family: "numeric", unsigned: true },
  { base: "binary", family: "other", length: true, defaultLength: 16 },
  { base: "bit", family: "bit", length: true, defaultLength: 1 },
  { base: "blob", family: "other" },
  { base: "boolean", family: "other" },
  { base: "char", family: "string", length: true, defaultLength: 1 },
  { base: "date", family: "temporal" },
  { base: "datetime", family: "temporal", length: true, defaultLength: 0 },
  {
    base: "decimal",
    family: "numeric",
    length: true,
    scale: true,
    defaultLength: 10,
    defaultScale: 2,
    unsigned: true,
  },
  { base: "double", family: "numeric", unsigned: true },
  { base: "enum", family: "string" },
  { base: "float", family: "numeric", unsigned: true },
  { base: "geometry", family: "other" },
  { base: "geometrycollection", family: "other" },
  { base: "int", family: "numeric", unsigned: true },
  { base: "json", family: "other" },
  { base: "linestring", family: "other" },
  { base: "longblob", family: "other" },
  { base: "longtext", family: "string" },
  { base: "mediumblob", family: "other" },
  { base: "mediumint", family: "numeric", unsigned: true },
  { base: "mediumtext", family: "string" },
  { base: "multilinestring", family: "other" },
  { base: "multipoint", family: "other" },
  { base: "multipolygon", family: "other" },
  { base: "point", family: "other" },
  { base: "polygon", family: "other" },
  { base: "smallint", family: "numeric", unsigned: true },
  { base: "text", family: "string" },
  { base: "time", family: "temporal", length: true, defaultLength: 0 },
  { base: "timestamp", family: "temporal", length: true, defaultLength: 0 },
  { base: "tinyblob", family: "other" },
  { base: "tinyint", family: "numeric", length: true, defaultLength: 1, unsigned: true },
  { base: "tinytext", family: "string" },
  { base: "varbinary", family: "other", length: true, defaultLength: 255 },
  { base: "varchar", family: "string", length: true, defaultLength: 255 },
  { base: "year", family: "temporal" },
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

export function presetsForDialect(dialect: Dialect): TypePreset[] {
  if (dialect === "postgres") return PG_PRESETS;
  if (dialect === "sqlite") return SQLITE_PRESETS;
  return MYSQL_PRESETS;
}

/** Finds the preset matching a base type, stripping trailing MySQL modifiers. */
export function presetFor(dialect: Dialect, base: string): TypePreset | undefined {
  const normalized = base
    .trim()
    .toLowerCase()
    .replace(/(?:\s+(?:unsigned|zerofill))+$/g, "");
  return presetsForDialect(dialect).find((p) => p.base.toLowerCase() === normalized);
}

export function defaultColumnType(dialect: Dialect) {
  if (dialect === "sqlite") return { typeBase: "TEXT", typeLength: null, dataType: "TEXT" };
  return { typeBase: "varchar", typeLength: 255, dataType: "varchar(255)" };
}

export function defaultIdType(dialect: Dialect) {
  if (dialect === "sqlite") return { typeBase: "INTEGER", typeLength: null, dataType: "INTEGER" };
  if (dialect === "postgres") return { typeBase: "int8", typeLength: null, dataType: "int8" };
  return { typeBase: "bigint", typeLength: null, dataType: "bigint" };
}

let nextNewColumnKey = 0;

function clientKeyOf(col: ColumnDraft): string | undefined {
  const key = (col as { clientKey?: unknown }).clientKey;
  return typeof key === "string" && key ? key : undefined;
}

/** UI-only id for a column that has no originalName yet.
 * Spread copies it through reorder and rename. Rust serde drops the extra field.
 */
export function tagNewColumn<T extends ColumnDraft>(col: T): T {
  if (col.originalName || clientKeyOf(col)) return col;
  return Object.assign(col, { clientKey: `new:${++nextNewColumnKey}` });
}

/** Grid row keys. Saved names and client ids sit in different namespaces,
 * so a column named `new:2` cannot take a new column's key on reorder.
 */
export function columnRowKeys(columns: ColumnDraft[]): string[] {
  const seen = new Map<string, number>();
  return columns.map((col, index) => {
    const base = col.originalName
      ? `col:${col.originalName}`
      : (clientKeyOf(col) ?? `idx:${index}`);
    const occurrence = seen.get(base) ?? 0;
    seen.set(base, occurrence + 1);
    return `${base}#${occurrence}`;
  });
}

export function createEmptyDraft(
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
    owner: null,
    primaryKeyName: null,
    columns: [
      tagNewColumn({
        originalName: null,
        name: "id",
        ...defaultIdType(dialect),
        typeSchema: null,
        typeScale: null,
        typeSuffix: null,
        identityKind: dialect === "postgres" ? "by default" : null,
        characterSet: null,
        collation: null,
        extra: dialect === "sqlite" ? "AUTOINCREMENT" : "auto_increment",
        nullable: false,
        primaryKey: true,
        autoIncrement: true,
        defaultValue: null,
        comment: null,
      }),
    ],
    indexes: [],
    foreignKeys: [],
    checks: [],
    triggers: [],
  };
}

export function metadataToDraft(meta: TableMetadata): TableDraft {
  return {
    dialect: meta.dialect,
    database: meta.database ?? null,
    schema: meta.schema ?? null,
    name: meta.name,
    engine: meta.engine ?? null,
    charset: meta.charset ?? null,
    collation: meta.collation ?? null,
    comment: meta.comment ?? null,
    owner: meta.owner ?? null,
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
      characterSet: c.characterSet ?? null,
      collation: c.collation ?? null,
      extra: c.extra ?? (c.autoIncrement ? "auto_increment" : null),
      nullable: c.nullable,
      primaryKey: c.primaryKey,
      autoIncrement: c.autoIncrement,
      defaultValue: c.defaultValue ?? null,
      comment: c.comment ?? null,
    })),
    indexes: meta.indexes.map((i) => ({
      ...i,
      columns: [...i.columns],
      includeColumns: [...(i.includeColumns ?? [])],
    })),
    foreignKeys: meta.foreignKeys.map((fk) => ({
      ...fk,
      columns: [...fk.columns],
      refColumns: [...fk.refColumns],
    })),
    checks: meta.checks.map((c) => ({ ...c })),
    triggers: meta.triggers.map((tr) => ({ ...tr, created: tr.created ?? null })),
  };
}

export const MYSQL_CHARSET_OPTIONS = [
  "utf8mb4",
  "utf8mb3",
  "latin1",
  "ascii",
  "binary",
  "gbk",
  "gb18030",
];

export const MYSQL_COLLATION_OPTIONS: Record<string, string[]> = {
  utf8mb4: [
    "utf8mb4_0900_ai_ci",
    "utf8mb4_general_ci",
    "utf8mb4_unicode_ci",
    "utf8mb4_bin",
    "utf8mb4_0900_as_cs",
  ],
  utf8mb3: ["utf8mb3_general_ci", "utf8mb3_unicode_ci", "utf8mb3_bin"],
  latin1: ["latin1_swedish_ci", "latin1_general_ci", "latin1_bin"],
  ascii: ["ascii_general_ci", "ascii_bin"],
  binary: ["binary"],
  gbk: ["gbk_chinese_ci", "gbk_bin"],
  gb18030: ["gb18030_chinese_ci", "gb18030_bin"],
};

export function collationsForCharset(charset: string | null | undefined): string[] {
  const key = (charset ?? "").trim().toLowerCase();
  if (key && MYSQL_COLLATION_OPTIONS[key]) {
    return MYSQL_COLLATION_OPTIONS[key];
  }
  return [
    "utf8mb4_0900_ai_ci",
    "utf8mb4_general_ci",
    "utf8mb4_unicode_ci",
    "utf8mb4_bin",
    "latin1_swedish_ci",
    "binary",
  ];
}

/** Formats the effective display value for a column's `extra` attribute. */
export function displayColumnExtra(col: ColumnDraft): string {
  const raw = (col.extra ?? "").trim();
  if (raw) return raw;
  if (col.autoIncrement) return "auto_increment";
  return "";
}

/** Formats the foreign-key summary targeting a specific column (if any). */
export function columnForeignKeyLabel(
  columnName: string,
  foreignKeys: ForeignKeyInfo[],
): string {
  for (const fk of foreignKeys) {
    const pos = fk.columns.indexOf(columnName);
    if (pos >= 0 && fk.refTable) {
      const refCol = fk.refColumns[pos] ?? fk.refColumns[0] ?? "";
      return refCol ? `${fk.refTable}(${refCol})` : fk.refTable;
    }
  }
  return "";
}

/** Finds the first CHECK expression referencing a column name. */
export function columnCheckLabel(
  columnName: string,
  checks: CheckConstraintInfo[],
): string {
  if (!columnName.trim()) return "";
  const escaped = columnName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`(?:^|[^a-zA-Z0-9_])${escaped}(?:$|[^a-zA-Z0-9_])`, "i");
  for (const chk of checks) {
    if (pattern.test(chk.expression)) return chk.expression;
  }
  return "";
}

export interface ColumnFieldDiff {
  isNew: boolean;
  name: boolean;
  dataType: boolean;
  characterSet: boolean;
  collation: boolean;
  nullable: boolean;
  check: boolean;
  defaultValue: boolean;
  extra: boolean;
  foreignKey: boolean;
  comment: boolean;
  primaryKey: boolean;
  isUnique: boolean;
}

function normStr(val: string | null | undefined): string {
  return (val ?? "").trim();
}

/** Computes per-field dirty flags comparing a draft column against its persisted baseline. */
export function diffColumnFields(
  col: ColumnDraft,
  orig: ColumnDraft | null | undefined,
  opts?: {
    isUnique?: boolean;
    origIsUnique?: boolean;
    fkLabel?: string;
    origFkLabel?: string;
    checkLabel?: string;
    origCheckLabel?: string;
  },
): ColumnFieldDiff {
  if (!orig || col.originalName === null) {
    return {
      isNew: true,
      name: false,
      dataType: false,
      characterSet: false,
      collation: false,
      nullable: false,
      check: false,
      defaultValue: false,
      extra: false,
      foreignKey: false,
      comment: false,
      primaryKey: false,
      isUnique: false,
    };
  }
  return {
    isNew: false,
    name: col.name !== orig.name,
    dataType: normStr(renderTypeText(col)) !== normStr(renderTypeText(orig)),
    characterSet: normStr(col.characterSet) !== normStr(orig.characterSet),
    collation: normStr(col.collation) !== normStr(orig.collation),
    nullable: col.nullable !== orig.nullable,
    check: normStr(opts?.checkLabel) !== normStr(opts?.origCheckLabel),
    defaultValue: (col.defaultValue ?? null) !== (orig.defaultValue ?? null),
    extra:
      col.autoIncrement !== orig.autoIncrement ||
      normStr(displayColumnExtra(col)).toLowerCase() !==
        normStr(displayColumnExtra(orig)).toLowerCase(),
    foreignKey: normStr(opts?.fkLabel) !== normStr(opts?.origFkLabel),
    comment: normStr(col.comment) !== normStr(orig.comment),
    primaryKey: col.primaryKey !== orig.primaryKey,
    isUnique:
      opts?.isUnique !== undefined &&
      opts?.origIsUnique !== undefined &&
      opts.isUnique !== opts.origIsUnique,
  };
}

export interface IndexFieldDiff {
  isNew: boolean;
  name: boolean;
  columns: boolean;
  unique: boolean;
  method: boolean;
  includeColumns: boolean;
  predicate: boolean;
}

export function diffIndexFields(
  ix: IndexInfo,
  orig: IndexInfo | null | undefined,
): IndexFieldDiff {
  if (!orig) {
    return {
      isNew: true,
      name: false,
      columns: false,
      unique: false,
      method: false,
      includeColumns: false,
      predicate: false,
    };
  }
  return {
    isNew: false,
    name: ix.name !== orig.name,
    columns: ix.columns.join(",") !== orig.columns.join(","),
    unique: ix.unique !== orig.unique,
    method: normStr(ix.method).toLowerCase() !== normStr(orig.method).toLowerCase(),
    includeColumns:
      (ix.includeColumns ?? []).join(",") !== (orig.includeColumns ?? []).join(","),
    predicate: normStr(ix.predicate) !== normStr(orig.predicate),
  };
}

function quoteIdentIfNeeded(name: string): string {
  return /^[a-z_][a-z0-9_$]*$/.test(name) ? name : `"${name.replace(/"/g, '""')}"`;
}

function unquoteIdent(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/""/g, '"');
  }
  return trimmed;
}

/** Renders the display `dataType` spelling from structured column fields. */
export function renderTypeText(col: ColumnDraft): string {
  const base = (col.typeBase ?? "").trim();
  if (!base) return col.dataType;
  const suffix = col.typeSuffix?.trim() ? ` ${col.typeSuffix.trim()}` : "";
  const withArgs = (head: string) => {
    if (col.typeLength != null && col.typeScale != null) {
      return `${head}(${col.typeLength},${col.typeScale})`;
    }
    return col.typeLength != null ? `${head}(${col.typeLength})` : head;
  };
  // Only quote identifiers when schema-qualified (matches Rust `format_type_ref`),
  // so bare dialect types like SQLite `INTEGER` or `double precision` stay unquoted.
  if (col.typeSchema) {
    const bracket = base.indexOf("[");
    const name = bracket >= 0 ? base.slice(0, bracket) : base;
    const arraySuffix = bracket >= 0 ? base.slice(bracket) : "";
    const head = `${quoteIdentIfNeeded(col.typeSchema)}.${quoteIdentIfNeeded(name)}`;
    return `${withArgs(head)}${arraySuffix}${suffix}`;
  }
  if (base.includes("(") || base.includes("[")) return `${base}${suffix}`;
  return `${withArgs(base)}${suffix}`;
}

/** Finds the last index of `target` outside single/double quotes (optionally at paren/bracket depth 0). */
function findOutsideQuotes(text: string, target: string, topLevelOnly: boolean): number {
  let inSingle = false;
  let inDouble = false;
  let depth = 0;
  let found = -1;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inSingle) {
      if (c === "'") text[i + 1] === "'" ? i++ : (inSingle = false);
    } else if (inDouble) {
      if (c === '"') text[i + 1] === '"' ? i++ : (inDouble = false);
    } else if (c === "'") inSingle = true;
    else if (c === '"') inDouble = true;
    else if (c === "(" || c === "[") {
      if (c === target && (!topLevelOnly || depth === 0)) found = i;
      depth++;
    } else if (c === ")" || c === "]") depth = Math.max(0, depth - 1);
    else if (c === target && (!topLevelOnly || depth === 0)) found = i;
  }
  return found;
}

/** Parses free-form type input like `public.address_kind`, `varchar(120)`, `decimal(10,2) unsigned`. */
export function parseCustomType(text: string): Partial<ColumnDraft> {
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

  const dot = findOutsideQuotes(rest, ".", true);
  if (dot > 0) {
    return {
      typeSchema: unquoteIdent(rest.slice(0, dot)),
      typeBase: unquoteIdent(rest.slice(dot + 1)),
      typeLength,
      typeScale,
      typeSuffix,
    };
  }
  return {
    typeSchema: null,
    typeBase: unquoteIdent(rest),
    typeLength,
    typeScale,
    typeSuffix,
  };
}

export function isCustomTypeValidForDialect(
  dialect: Dialect,
  parsed: Partial<ColumnDraft>,
): boolean {
  if (dialect === "postgres") return true;
  if (parsed.typeSchema) return false;
  return findOutsideQuotes(parsed.typeBase ?? "", "[", false) < 0;
}

export function hasUnsignedModifier(suffix: string | null | undefined): boolean {
  return /\bunsigned\b/i.test(suffix ?? "");
}

export function toggleUnsignedModifier(
  suffix: string | null | undefined,
  enabled: boolean,
): string | null {
  const parts = (suffix ?? "")
    .trim()
    .split(/\s+/)
    .filter((p) => p && p.toLowerCase() !== "unsigned");
  if (enabled) parts.unshift("unsigned");
  return parts.length > 0 ? parts.join(" ") : null;
}

/** Joins DDL statements for SQL Preview without duplicating trailing semicolons. */
export function formatStatementsSql(statements: string[]): string {
  return statements
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => (s.endsWith(";") ? s : `${s};`))
    .join("\n\n");
}
