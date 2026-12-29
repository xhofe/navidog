import { nativeApi, type Dialect } from "../../../lib/native";
import type { SqlIndentType, SqlIndentWidth, SqlIndentWith } from "../../../stores/settings";

export const QUERY_ROW_LIMIT_OPTIONS = [
  100,
  500,
  1000,
  5000,
  10000,
  50000,
  100000,
  500000,
] as const;

export interface SqlFormatOptions {
  indentWith: SqlIndentWith;
  indentWidth: SqlIndentWidth;
  indentType: SqlIndentType;
}

export type ResultSearchMode = "contains" | "equals" | "startsWith" | "endsWith";

/** Formats an integer with US thousands commas (e.g. 1000 -> "1,000"). */
export function formatRowCountNumber(value: number): string {
  return String(Math.trunc(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** Computes 1-based line, 1-based column, and 0-based character location offset from editor text. */
export function computeCursorLocation(
  text: string,
  lineZeroBased: number,
  columnZeroBased: number,
): { line: number; column: number; location: number } {
  const safeLine = Math.max(0, lineZeroBased);
  const safeCol = Math.max(0, columnZeroBased);
  let currentLine = 0;
  let index = 0;
  while (currentLine < safeLine && index < text.length) {
    const nl = text.indexOf("\n", index);
    if (nl === -1) {
      index = text.length;
      break;
    }
    index = nl + 1;
    currentLine++;
  }
  const lineEnd = text.indexOf("\n", index);
  const maxCol = (lineEnd === -1 ? text.length : lineEnd) - index;
  const clampedCol = Math.min(safeCol, Math.max(0, maxCol));
  return {
    line: safeLine + 1,
    column: clampedCol + 1,
    location: index + clampedCol,
  };
}

/** Extracts selected text from an editor buffer using 0-based anchor/head line & column positions. */
export function extractSelectionText(
  text: string,
  anchorLine: number,
  anchorColumn: number,
  headLine: number,
  headColumn: number,
): string {
  const startLoc = computeCursorLocation(text, anchorLine, anchorColumn).location;
  const endLoc = computeCursorLocation(text, headLine, headColumn).location;
  if (startLoc === endLoc) return "";
  return startLoc < endLoc ? text.slice(startLoc, endLoc) : text.slice(endLoc, startLoc);
}

interface SimpleToken {
  kind: "word" | "string" | "comment" | "symbol" | "ws";
  text: string;
  start: number;
  end: number;
}

const COMPOUND_OPERATORS = [
  "->>",
  "#>>",
  "!~*",
  "<=>",
  "<>",
  "!=",
  "<=",
  ">=",
  "||",
  "::",
  "->",
  "#>",
  "@>",
  "<@",
  "?&",
  "?|",
  ":=",
  "&&",
  "<<",
  ">>",
  "^@",
  "~*",
  "!~",
] as const;

function matchDollarQuoteTag(sql: string, idx: number): string | null {
  if (sql[idx] !== "$") return null;
  let end = idx + 1;
  while (end < sql.length && /[A-Za-z0-9_]/.test(sql[end]!)) end++;
  if (end < sql.length && sql[end] === "$") {
    return sql.slice(idx, end + 1);
  }
  return null;
}

function scanSqlTokens(sql: string, dialect: Dialect = "postgres"): SimpleToken[] {
  const isMysqlFamily = dialect === "mysql" || dialect === "mariadb";
  const isPostgres = dialect === "postgres";
  const tokens: SimpleToken[] = [];
  let idx = 0;
  const len = sql.length;

  while (idx < len) {
    const ch = sql[idx]!;
    const next = sql[idx + 1] ?? "";

    if (/\s/.test(ch)) {
      const start = idx;
      while (idx < len && /\s/.test(sql[idx]!)) idx++;
      tokens.push({ kind: "ws", text: sql.slice(start, idx), start, end: idx });
      continue;
    }

    // Line comments: `--` in all SQL dialects; `#` only in MySQL/MariaDB.
    if ((ch === "-" && next === "-") || (isMysqlFamily && ch === "#")) {
      const start = idx;
      const nl = sql.indexOf("\n", idx);
      idx = nl === -1 ? len : nl + 1;
      tokens.push({ kind: "comment", text: sql.slice(start, idx), start, end: idx });
      continue;
    }

    // Block comments (supporting nesting in PostgreSQL).
    if (ch === "/" && next === "*") {
      const start = idx;
      idx += 2;
      let depth = 1;
      while (idx < len && depth > 0) {
        if (isPostgres && sql[idx] === "/" && sql[idx + 1] === "*") {
          depth++;
          idx += 2;
          continue;
        }
        if (sql[idx] === "*" && sql[idx + 1] === "/") {
          depth--;
          idx += 2;
          continue;
        }
        idx++;
      }
      tokens.push({ kind: "comment", text: sql.slice(start, idx), start, end: idx });
      continue;
    }

    // PostgreSQL dollar-quoted strings (`$$...$$`, `$tag$...$tag$`).
    if (isPostgres && ch === "$") {
      const tag = matchDollarQuoteTag(sql, idx);
      if (tag) {
        const start = idx;
        const closeIdx = sql.indexOf(tag, idx + tag.length);
        idx = closeIdx === -1 ? len : closeIdx + tag.length;
        tokens.push({ kind: "string", text: sql.slice(start, idx), start, end: idx });
        continue;
      }
    }

    // PostgreSQL escape string `E'...'` / `e'...'`.
    if (isPostgres && (ch === "E" || ch === "e") && next === "'") {
      const start = idx;
      idx += 2;
      while (idx < len) {
        if (sql[idx] === "\\" && idx + 1 < len) {
          idx += 2;
          continue;
        }
        if (sql[idx] === "'") {
          idx++;
          if (sql[idx] === "'") {
            idx++;
            continue;
          }
          break;
        }
        idx++;
      }
      tokens.push({ kind: "string", text: sql.slice(start, idx), start, end: idx });
      continue;
    }

    if (ch === "'" || ch === '"' || (isMysqlFamily && ch === "`")) {
      const quote = ch;
      const start = idx;
      const allowBackslashEscape = isMysqlFamily && quote === "'";
      idx++;
      while (idx < len) {
        if (allowBackslashEscape && sql[idx] === "\\" && idx + 1 < len) {
          idx += 2;
          continue;
        }
        if (sql[idx] === quote) {
          idx++;
          if (sql[idx] === quote) {
            idx++;
            continue;
          }
          break;
        }
        idx++;
      }
      tokens.push({ kind: "string", text: sql.slice(start, idx), start, end: idx });
      continue;
    }

    if (/[A-Za-z0-9_$]/.test(ch)) {
      const start = idx;
      while (idx < len && /[A-Za-z0-9_$]/.test(sql[idx]!)) idx++;
      tokens.push({ kind: "word", text: sql.slice(start, idx), start, end: idx });
      continue;
    }

    let matchedOp: string | null = null;
    for (const op of COMPOUND_OPERATORS) {
      if (sql.startsWith(op, idx)) {
        matchedOp = op;
        break;
      }
    }
    if (matchedOp) {
      tokens.push({
        kind: "symbol",
        text: matchedOp,
        start: idx,
        end: idx + matchedOp.length,
      });
      idx += matchedOp.length;
      continue;
    }

    tokens.push({ kind: "symbol", text: ch, start: idx, end: idx + 1 });
    idx++;
  }
  return tokens;
}

/** Resolves the outer statement verb after a leading `WITH ...` CTE block (returns null if unparseable). */
function resolveWithOuterCommand(significant: SimpleToken[]): string | null {
  let depth = 0;
  let sawCteBody = false;
  for (let i = 1; i < significant.length; i++) {
    const tok = significant[i]!;
    if (tok.kind === "symbol") {
      if (tok.text === "(") {
        depth++;
      } else if (tok.text === ")") {
        depth = Math.max(0, depth - 1);
        if (depth === 0) sawCteBody = true;
      } else if (tok.text === "," && depth === 0) {
        sawCteBody = false;
      }
      continue;
    }
    if (depth === 0 && sawCteBody && tok.kind === "word") {
      const upper = tok.text.toUpperCase();
      // Skip optional PostgreSQL SEARCH / CYCLE clauses between CTE body and outer command.
      if (
        upper === "SEARCH" ||
        upper === "CYCLE" ||
        upper === "BREADTH" ||
        upper === "DEPTH" ||
        upper === "FIRST" ||
        upper === "BY" ||
        upper === "SET" ||
        upper === "TO" ||
        upper === "DEFAULT" ||
        upper === "USING"
      ) {
        continue;
      }
      return upper;
    }
  }
  return null;
}

function applyLimitToSingleStatement(
  statement: string,
  limit: number,
  dialect: Dialect = "postgres",
): string {
  const tokens = scanSqlTokens(statement, dialect);
  const significant = tokens.filter((tok) => tok.kind !== "ws" && tok.kind !== "comment");
  if (significant.length === 0) return statement;

  const first = significant[0]!;
  if (first.kind !== "word") return statement;
  const lead = first.text.toUpperCase();
  if (lead === "WITH") {
    const outerVerb = resolveWithOuterCommand(significant);
    if (outerVerb !== "SELECT" && outerVerb !== "TABLE" && outerVerb !== "VALUES") {
      return statement;
    }
  } else if (lead !== "SELECT") {
    return statement;
  }

  let depth = 0;
  let hasTopLimit = false;
  let hasInto = false;
  let lockClauseStart: number | null = null;

  for (let i = 0; i < significant.length; i++) {
    const tok = significant[i]!;
    if (tok.kind === "symbol") {
      if (tok.text === "(") depth++;
      else if (tok.text === ")") depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth !== 0 || tok.kind !== "word") continue;
    const upper = tok.text.toUpperCase();
    if (upper === "LIMIT" || upper === "FETCH") {
      hasTopLimit = true;
      break;
    }
    if (upper === "INTO" && lead === "SELECT") {
      hasInto = true;
      break;
    }
    if (upper === "FOR" && lockClauseStart === null) {
      const nextWord = significant[i + 1];
      if (
        nextWord?.kind === "word" &&
        ["UPDATE", "SHARE", "NO", "KEY"].includes(nextWord.text.toUpperCase())
      ) {
        lockClauseStart = tok.start;
      }
    }
    if (upper === "LOCK" && lockClauseStart === null) {
      const nextWord = significant[i + 1];
      if (nextWord?.kind === "word" && nextWord.text.toUpperCase() === "IN") {
        lockClauseStart = tok.start;
      }
    }
  }

  if (hasTopLimit || hasInto) return statement;

  if (lockClauseStart !== null) {
    const before = statement.slice(0, lockClauseStart).trimEnd();
    const after = statement.slice(lockClauseStart);
    return `${before} LIMIT ${limit} ${after}`;
  }

  // Insert LIMIT right after the last significant non-semicolon token so trailing
  // `--` line comments never swallow the injected LIMIT clause.
  let lastCodeIdx = significant.length - 1;
  while (
    lastCodeIdx >= 0 &&
    significant[lastCodeIdx]!.kind === "symbol" &&
    significant[lastCodeIdx]!.text === ";"
  ) {
    lastCodeIdx--;
  }
  if (lastCodeIdx < 0) return statement;
  const insertAt = significant[lastCodeIdx]!.end;
  return `${statement.slice(0, insertAt)} LIMIT ${limit}${statement.slice(insertAt)}`;
}

/**
 * Injects a row limit (`LIMIT N`) into top-level SELECT/WITH...SELECT statements that do not
 * already specify an explicit LIMIT/FETCH clause, leaving non-SELECT statements untouched.
 */
export function applyQueryRowLimit(
  dialect: Dialect,
  sql: string,
  limit: number | null,
): string {
  if (limit == null || limit <= 0 || !sql.trim()) return sql;
  const statements = nativeApi.splitStatements(dialect, sql);
  if (statements.length === 0) return sql;
  const trailingSemi = sql.trimEnd().endsWith(";");
  const joined = statements
    .map((stmt) => applyLimitToSingleStatement(stmt.text, limit, dialect))
    .join(";\n");
  return trailingSemi && !joined.endsWith(";") ? `${joined};` : joined;
}

const TABULAR_CLAUSES = [
  "LEFT OUTER JOIN",
  "RIGHT OUTER JOIN",
  "FULL OUTER JOIN",
  "INNER JOIN",
  "LEFT JOIN",
  "RIGHT JOIN",
  "FULL JOIN",
  "CROSS JOIN",
  "GROUP BY",
  "ORDER BY",
  "INSERT INTO",
  "DELETE FROM",
  "SELECT",
  "FROM",
  "WHERE",
  "HAVING",
  "LIMIT",
  "OFFSET",
  "UNION ALL",
  "UNION",
  "VALUES",
  "UPDATE",
  "SET",
  "JOIN",
  "AND",
  "OR",
  "ON",
] as const;

function splitLeadingClause(line: string): { clause: string; rest: string } | null {
  const trimmed = line.trim();
  const upper = trimmed.toUpperCase();
  for (const clause of TABULAR_CLAUSES) {
    if (upper === clause) {
      return { clause, rest: "" };
    }
    if (upper.startsWith(`${clause} `)) {
      return { clause, rest: trimmed.slice(clause.length + 1).trimStart() };
    }
  }
  return null;
}

/** Returns a set of 0-based line indices whose start falls inside a string literal or block comment. */
function protectedLineStarts(sql: string, dialect: Dialect): Set<number> {
  const protectedLines = new Set<number>();
  const tokens = scanSqlTokens(sql, dialect);
  const lineStarts: number[] = [0];
  for (let i = 0; i < sql.length; i++) {
    if (sql[i] === "\n") lineStarts.push(i + 1);
  }
  for (const tok of tokens) {
    if (tok.kind !== "string" && tok.kind !== "comment") continue;
    for (let lineIdx = 0; lineIdx < lineStarts.length; lineIdx++) {
      const pos = lineStarts[lineIdx]!;
      if (pos > tok.start && pos < tok.end) {
        protectedLines.add(lineIdx);
      }
    }
  }
  return protectedLines;
}

/**
 * Beautifies SQL using the dialect-aware Rust formatter, then applies TablePlus-style
 * indentation preferences (`indentWith`, `indentWidth`, `indentType`) outside string literals.
 */
export function beautifySql(
  dialect: Dialect,
  sql: string,
  options: SqlFormatOptions,
): string {
  if (!sql.trim()) return sql;
  const base = nativeApi.formatSql(dialect, sql);
  const indentUnit = options.indentWith === "tab" ? "\t" : " ".repeat(options.indentWidth);
  const protectedLines = protectedLineStarts(base, dialect);

  if (options.indentType === "standard") {
    return base
      .split("\n")
      .map((line, lineIdx) => {
        if (protectedLines.has(lineIdx)) return line;
        if (line.startsWith("  ")) {
          return `${indentUnit}${line.slice(2)}`;
        }
        return line;
      })
      .join("\n");
  }

  const allLines = base.split("\n");
  const outLines: string[] = [];
  let blockStart = 0;

  const flushBlock = (endExclusive: number) => {
    const slice = allLines.slice(blockStart, endExclusive);
    const parsed = slice.map((line, offset) => {
      const globalLine = blockStart + offset;
      return {
        raw: line,
        protectedLine: protectedLines.has(globalLine),
        split: protectedLines.has(globalLine) ? null : splitLeadingClause(line),
      };
    });
    const maxClauseLen = parsed.reduce(
      (max, item) => (item.split ? Math.max(max, item.split.clause.length) : max),
      0,
    );
    if (maxClauseLen === 0) {
      outLines.push(...slice);
      return;
    }
    const padWidth = Math.min(maxClauseLen, 12);
    for (const item of parsed) {
      if (item.protectedLine || !item.split) {
        outLines.push(item.raw);
      } else {
        const keyword =
          options.indentType === "tabular-right"
            ? item.split.clause.padStart(padWidth, " ")
            : item.split.clause.padEnd(padWidth, " ");
        outLines.push(item.split.rest ? `${keyword} ${item.split.rest}` : keyword.trimEnd());
      }
    }
  };

  for (let i = 0; i < allLines.length; i++) {
    if (allLines[i] === "" && !protectedLines.has(i)) {
      flushBlock(i);
      outLines.push("");
      blockStart = i + 1;
    }
  }
  flushBlock(allLines.length);
  return outLines.join("\n");
}

/** Minifies SQL into a single compact line while preserving string literals, identifiers, and compound operators. */
export function uglifySql(sql: string, dialect: Dialect = "postgres"): string {
  const tokens = scanSqlTokens(sql, dialect);
  const out: string[] = [];
  let prevKind: SimpleToken["kind"] | null = null;
  let prevText = "";

  for (const tok of tokens) {
    if (tok.kind === "ws") continue;
    if (tok.kind === "comment") {
      if (tok.text.startsWith("/*")) {
        if (out.length > 0 && prevText !== "(") out.push(" ");
        out.push(tok.text.replace(/\s+/g, " ").trim());
        prevKind = "comment";
        prevText = tok.text;
      }
      continue;
    }
    if (tok.kind === "symbol") {
      const sym = tok.text;
      if (sym === "," || sym === ";" || sym === ")" || sym === "." || sym === "::") {
        out.push(sym);
      } else if (sym === "(") {
        if (
          prevKind === "word" &&
          /^(FROM|JOIN|IN|VALUES|WHERE|AND|OR|ON|AS|USING|SET)$/i.test(prevText)
        ) {
          out.push(" ");
        }
        out.push("(");
      } else {
        if (out.length > 0 && prevText !== "(" && prevText !== "." && prevText !== "::") {
          out.push(" ");
        }
        out.push(sym);
      }
      prevKind = "symbol";
      prevText = sym;
      continue;
    }
    if (
      out.length > 0 &&
      prevText !== "(" &&
      prevText !== "." &&
      prevText !== "::" &&
      !(prevKind === "symbol" && prevText === "-")
    ) {
      out.push(" ");
    }
    out.push(tok.text);
    prevKind = tok.kind;
    prevText = tok.text;
  }

  return out.join("").trim();
}

/** Evaluates whether a cell text matches the TablePlus result search filter. */
export function matchesResultSearch(
  value: string,
  query: string,
  mode: ResultSearchMode,
  matchCase: boolean,
): boolean {
  if (!query) return false;
  const haystack = matchCase ? value : value.toLowerCase();
  const needle = matchCase ? query : query.toLowerCase();
  switch (mode) {
    case "equals":
      return haystack === needle;
    case "startsWith":
      return haystack.startsWith(needle);
    case "endsWith":
      return haystack.endsWith(needle);
    default:
      return haystack.includes(needle);
  }
}

/** Replaces matched text inside a result cell according to the search mode and case flag. */
export function replaceResultSearchValue(
  value: string,
  query: string,
  replacement: string,
  mode: ResultSearchMode,
  matchCase: boolean,
): string {
  if (!query || !matchesResultSearch(value, query, mode, matchCase)) return value;
  if (mode === "equals") return replacement;
  if (mode === "startsWith") return replacement + value.slice(query.length);
  if (mode === "endsWith") return value.slice(0, value.length - query.length) + replacement;
  if (matchCase) {
    return value.split(query).join(replacement);
  }
  const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return value.replace(new RegExp(escaped, "gi"), () => replacement);
}
