import type { ColumnDraft, Dialect, TableDraft, TableMetadata } from "../../lib/native";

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
  { base: "tinyint", family: "numeric", length: true, defaultLength: 1, unsigned: true },
  { base: "smallint", family: "numeric", unsigned: true },
  { base: "mediumint", family: "numeric", unsigned: true },
  { base: "int", family: "numeric", unsigned: true },
  { base: "bigint", family: "numeric", unsigned: true },
  { base: "float", family: "numeric", unsigned: true },
  { base: "double", family: "numeric", unsigned: true },
  {
    base: "decimal",
    family: "numeric",
    length: true,
    scale: true,
    defaultLength: 10,
    defaultScale: 2,
    unsigned: true,
  },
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
    .replace(/\s+(unsigned|zerofill)$/g, "")
    .replace(/\s+(unsigned|zerofill)$/g, "");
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
      {
        originalName: null,
        name: "id",
        ...defaultIdType(dialect),
        typeSchema: null,
        typeScale: null,
        typeSuffix: null,
        identityKind: dialect === "postgres" ? "by default" : null,
        nullable: false,
        primaryKey: true,
        autoIncrement: true,
        defaultValue: null,
        comment: null,
      },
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
    triggers: meta.triggers.map((tr) => ({ ...tr })),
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
  if (base.includes("(") && base.includes("'")) {
    const qualified = col.typeSchema ? `${quoteIdentIfNeeded(col.typeSchema)}.${base}` : base;
    return `${qualified}${suffix}`;
  }
  const bracket = base.indexOf("[");
  const name = bracket >= 0 ? base.slice(0, bracket) : base;
  const arraySuffix = bracket >= 0 ? base.slice(bracket) : "";
  const head = col.typeSchema
    ? `${quoteIdentIfNeeded(col.typeSchema)}.${quoteIdentIfNeeded(name)}${arraySuffix}`
    : `${quoteIdentIfNeeded(name)}${arraySuffix}`;
  if (base.includes("[") || base.includes("(")) return `${head}${suffix}`;
  if (col.typeLength != null && col.typeScale != null) {
    return `${head}(${col.typeLength},${col.typeScale})${suffix}`;
  }
  if (col.typeLength != null) return `${head}(${col.typeLength})${suffix}`;
  return `${head}${suffix}`;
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

  let inSingle = false;
  let inDouble = false;
  let depth = 0;
  let dot = -1;
  for (let i = 0; i < rest.length; i++) {
    const c = rest[i];
    if (inSingle) {
      if (c === "'") rest[i + 1] === "'" ? i++ : (inSingle = false);
    } else if (inDouble) {
      if (c === '"') rest[i + 1] === '"' ? i++ : (inDouble = false);
    } else if (c === "'") inSingle = true;
    else if (c === '"') inDouble = true;
    else if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") depth = Math.max(0, depth - 1);
    else if (c === "." && depth === 0) dot = i;
  }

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
  const base = parsed.typeBase ?? "";
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < base.length; i++) {
    const c = base[i];
    if (inSingle) {
      if (c === "'") base[i + 1] === "'" ? i++ : (inSingle = false);
    } else if (inDouble) {
      if (c === '"') base[i + 1] === '"' ? i++ : (inDouble = false);
    } else if (c === "'") inSingle = true;
    else if (c === '"') inDouble = true;
    else if (c === "[") return false;
  }
  return true;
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
