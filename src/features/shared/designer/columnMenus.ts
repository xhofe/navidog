import type { Point } from "nsh";
import type { MenuItem } from "nsh/desktop";
import { t } from "nsh/i18n";
import { showContextMenu } from "../../../lib/contextMenu";
import type { ColumnDraft, Dialect, IndexInfo } from "../../../lib/native";
import {
  collationsForCharset,
  displayColumnExtra,
  MYSQL_CHARSET_OPTIONS,
  presetsForDialect,
  renderTypeText,
} from "./columnTypes";

export function openDataTypeMenu(
  col: ColumnDraft,
  dialect: Dialect,
  pos: Point,
  onPatch: (patch: Partial<ColumnDraft>) => void,
  onManualEdit: () => void,
): void {
  const currentBase = (col.typeBase || col.dataType || "")
    .trim()
    .toLowerCase()
    .replace(/\(.*$/, "")
    .replace(/\s+(?:unsigned|zerofill).*$/, "");
  const presets = presetsForDialect(dialect);
  const items: (MenuItem | null)[] = presets.map((preset) => {
    const isCurrent = preset.base.toLowerCase() === currentBase;
    return {
      label: preset.base,
      checked: isCurrent,
      onSelect: () => {
        if (preset.base.toLowerCase() === "enum") {
          const existingEnum = /^enum\s*\(/i.test(col.dataType?.trim() ?? "")
            ? col.dataType.trim()
            : "enum('value1','value2')";
          onPatch({
            typeSchema: null,
            typeBase: existingEnum,
            typeLength: null,
            typeScale: null,
            typeSuffix: null,
            dataType: existingEnum,
          });
          onManualEdit();
          return;
        }
        const nextLength = preset.length ? (preset.defaultLength ?? null) : null;
        const nextScale = preset.scale ? (preset.defaultScale ?? null) : null;
        const nextSuffix = preset.unsigned ? (col.typeSuffix ?? null) : null;
        const nextDraft: ColumnDraft = {
          ...col,
          typeSchema: null,
          typeBase: preset.base,
          typeLength: nextLength,
          typeScale: nextScale,
          typeSuffix: nextSuffix,
        };
        onPatch({
          typeSchema: null,
          typeBase: preset.base,
          typeLength: nextLength,
          typeScale: nextScale,
          typeSuffix: nextSuffix,
          dataType: renderTypeText(nextDraft),
        });
      },
    };
  });
  items.push({ type: "separator" });
  items.push({
    label: t("designer.manual_input"),
    onSelect: onManualEdit,
  });
  showContextMenu(items, pos);
}

export function openCharsetMenu(
  col: ColumnDraft,
  pos: Point,
  onPatch: (patch: Partial<ColumnDraft>) => void,
  onManualEdit: () => void,
): void {
  const cur = (col.characterSet ?? "").trim().toLowerCase();
  const items: (MenuItem | null)[] = [
    {
      label: "NULL",
      checked: !cur,
      onSelect: () => onPatch({ characterSet: null, collation: null }),
    },
    { type: "separator" },
    ...MYSQL_CHARSET_OPTIONS.map((cs) => ({
      label: cs,
      checked: cur === cs.toLowerCase(),
      onSelect: () => {
        const compatible = collationsForCharset(cs);
        const curColl = col.collation?.trim() ?? "";
        const nextColl =
          curColl && compatible.some((c) => c.toLowerCase() === curColl.toLowerCase())
            ? col.collation
            : null;
        onPatch({ characterSet: cs, collation: nextColl });
      },
    })),
    { type: "separator" },
    {
      label: t("designer.manual_input"),
      onSelect: onManualEdit,
    },
  ];
  showContextMenu(items, pos);
}

export function openCollationMenu(
  col: ColumnDraft,
  pos: Point,
  onPatch: (patch: Partial<ColumnDraft>) => void,
  onManualEdit: () => void,
): void {
  const cur = (col.collation ?? "").trim().toLowerCase();
  const options = collationsForCharset(col.characterSet);
  const items: (MenuItem | null)[] = [
    {
      label: "NULL",
      checked: !cur,
      onSelect: () => onPatch({ collation: null }),
    },
    { type: "separator" },
    ...options.map((coll) => ({
      label: coll,
      checked: cur === coll.toLowerCase(),
      onSelect: () => onPatch({ collation: coll }),
    })),
    { type: "separator" },
    {
      label: t("designer.manual_input"),
      onSelect: onManualEdit,
    },
  ];
  showContextMenu(items, pos);
}

export function openNullableMenu(
  col: ColumnDraft,
  pos: Point,
  onPatch: (patch: Partial<ColumnDraft>) => void,
): void {
  if (col.primaryKey) return;
  showContextMenu(
    [
      {
        label: "YES",
        checked: col.nullable,
        onSelect: () => onPatch({ nullable: true }),
      },
      {
        label: "NO",
        checked: !col.nullable,
        onSelect: () => onPatch({ nullable: false }),
      },
    ],
    pos,
  );
}

export function openDefaultValueMenu(
  col: ColumnDraft,
  pos: Point,
  onPatch: (patch: Partial<ColumnDraft>) => void,
  onAdvancedInput: () => void,
): void {
  const cur = col.defaultValue;
  const curUpper = (cur ?? "").trim().toUpperCase();
  showContextMenu(
    [
      {
        label: "EMPTY",
        checked: cur === "''" || cur === "",
        onSelect: () => onPatch({ defaultValue: "''" }),
      },
      {
        label: "NULL",
        checked: cur === null || cur === undefined,
        onSelect: () => onPatch({ defaultValue: null }),
      },
      { type: "separator" },
      {
        label: "AUTO_INCREMENT",
        checked: col.autoIncrement && !cur,
        onSelect: () =>
          onPatch({
            defaultValue: null,
            autoIncrement: true,
            extra: "auto_increment",
          }),
      },
      {
        label: "CURRENT_TIMESTAMP",
        checked: curUpper === "CURRENT_TIMESTAMP",
        onSelect: () => onPatch({ defaultValue: "CURRENT_TIMESTAMP" }),
      },
      {
        label: "NOW()",
        checked: curUpper === "NOW()",
        onSelect: () => onPatch({ defaultValue: "NOW()" }),
      },
      { type: "separator" },
      {
        label: t("designer.advanced_input"),
        onSelect: onAdvancedInput,
      },
    ],
    pos,
  );
}

export function openExtraMenu(
  col: ColumnDraft,
  pos: Point,
  onPatch: (patch: Partial<ColumnDraft>) => void,
  onManualInput: () => void,
): void {
  const cur = displayColumnExtra(col);
  const curUpper = cur.toUpperCase();
  showContextMenu(
    [
      {
        label: "NONE",
        checked: !cur,
        onSelect: () => onPatch({ autoIncrement: false, extra: null }),
      },
      { type: "separator" },
      {
        label: "AUTO_INCREMENT",
        checked: curUpper === "AUTO_INCREMENT",
        onSelect: () => onPatch({ autoIncrement: true, extra: "auto_increment" }),
      },
      {
        label: "SERIAL DEFAULT VALUE",
        checked: curUpper === "SERIAL DEFAULT VALUE",
        onSelect: () =>
          onPatch({ autoIncrement: true, extra: "SERIAL DEFAULT VALUE" }),
      },
      {
        label: "ON UPDATE CURRENT_TIMESTAMP",
        checked: curUpper === "ON UPDATE CURRENT_TIMESTAMP",
        onSelect: () =>
          onPatch({ autoIncrement: false, extra: "ON UPDATE CURRENT_TIMESTAMP" }),
      },
      { type: "separator" },
      {
        label: t("designer.manual_input"),
        onSelect: onManualInput,
      },
    ],
    pos,
  );
}

const PG_INDEX_ALGORITHMS = ["btree", "hash", "gin", "gist", "spgist", "brin"];
const MYSQL_INDEX_ALGORITHMS = ["BTREE", "HASH", "FULLTEXT", "SPATIAL"];

export function openIndexAlgorithmMenu(
  ix: IndexInfo,
  dialect: Dialect,
  pos: Point,
  onPatch: (patch: Partial<IndexInfo>) => void,
  onManualEdit: () => void,
): void {
  if (ix.primary || dialect === "sqlite") return;
  const cur = (ix.method ?? (dialect === "postgres" ? "btree" : "BTREE")).trim();
  const options = dialect === "postgres" ? PG_INDEX_ALGORITHMS : MYSQL_INDEX_ALGORITHMS;
  showContextMenu(
    [
      ...options.map((alg) => ({
        label: alg,
        checked: cur.toLowerCase() === alg.toLowerCase(),
        onSelect: () => onPatch({ method: alg }),
      })),
      { type: "separator" },
      {
        label: t("designer.manual_input"),
        onSelect: onManualEdit,
      },
    ],
    pos,
  );
}

export function openIndexUniqueMenu(
  ix: IndexInfo,
  pos: Point,
  onPatch: (patch: Partial<IndexInfo>) => void,
): void {
  if (ix.primary) return;
  showContextMenu(
    [
      {
        label: "TRUE",
        checked: ix.unique,
        onSelect: () => onPatch({ unique: true }),
      },
      {
        label: "FALSE",
        checked: !ix.unique,
        onSelect: () => onPatch({ unique: false }),
      },
    ],
    pos,
  );
}

export function openIndexColumnsMenu(
  selectedColumns: string[],
  allColumns: string[],
  pos: Point,
  onChange: (next: string[]) => void,
  onManualEdit: () => void,
  allowEmpty = false,
): void {
  const uniqueCols: string[] = [];
  const seen = new Set<string>();
  for (const col of [...allColumns, ...selectedColumns]) {
    const trimmed = col.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      uniqueCols.push(trimmed);
    }
  }
  const items: (MenuItem | null)[] = uniqueCols.map((col) => {
    const idx = selectedColumns.indexOf(col);
    const checked = idx >= 0;
    const orderSuffix = checked && selectedColumns.length > 1 ? ` (${idx + 1})` : "";
    return {
      label: `${col}${orderSuffix}`,
      checked,
      onSelect: () => {
        if (checked) {
          const next = selectedColumns.filter((c) => c !== col);
          if (next.length > 0 || allowEmpty) {
            onChange(next);
          }
        } else {
          onChange([...selectedColumns, col]);
        }
      },
    };
  });
  if (items.length > 0) {
    items.push({ type: "separator" });
  }
  items.push({
    label: t("designer.manual_input"),
    onSelect: onManualEdit,
  });
  showContextMenu(items, pos);
}
