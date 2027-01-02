import { expect, open, test } from "nsh/test";
import {
  APP_ENTRY,
  assert,
  tempSqlitePath,
} from "./helpers";
import { nativeApi } from "../src/lib/native";
import {
  createFilterRow,
  decodeColumnOption,
  encodeColumnOption,
  encodeRealColumnOption,
  insertRowAfter,
  isRawSqlRow,
  isUnaryOperator,
  RAW_SQL_OPTION_VALUE,
  removeRowById,
  resolveSingleLineEdit,
  rowsToNativeConditions,
  rowToNativeCondition,
  stepActiveRowId,
  TABLEPLUS_OPERATORS,
  validateFilterRow,
  validateFilterRows,
} from "../src/features/shared/table-viewer/filterModel";
import {
  buildTableFilterKey,
  deserializeFilterRows,
  flushTableFiltersPersist,
  getSavedTableFilter,
  hydrateTableFilters,
  resetTableFiltersCacheForTest,
  saveTableFilter,
  serializeFilterRows,
  TABLE_FILTER_STORAGE_KEY,
} from "../src/features/shared/table-viewer/filterStore";
import {
  buildDrawerHexDump,
  bytesToHexDump,
  tryPrettyJson,
  utf8Encode,
} from "../src/features/shared/table-viewer/cellDrawerFormat";

test("TablePlus filter model supports default Raw SQL, extended operators, validation, and safe column names", () => {
  assert(
    TABLEPLUS_OPERATORS.some((o) => o.value === "containsCi" && o.labelKey === "grid.op_contains_ci") &&
      TABLEPLUS_OPERATORS.some((o) => o.value === "notIn") &&
      TABLEPLUS_OPERATORS.some((o) => o.value === "between"),
    "operator list should expose localized TablePlus operators",
  );
  assert(isUnaryOperator("isNull") && isUnaryOperator("isNotNull"), "null checks must be unary");
  assert(!isUnaryOperator("contains"), "contains must take a value");

  // Default row must start in Raw SQL mode
  const defaultRow = createFilterRow();
  assert(isRawSqlRow(defaultRow), "default filter row should be Raw SQL mode");
  assert(encodeColumnOption(defaultRow) === RAW_SQL_OPTION_VALUE, "Raw SQL option encoding mismatch");

  // A real column named `__raw_sql__` must remain a normal column filter, never Raw SQL
  const realCollisionCol = createFilterRow({
    mode: "column",
    column: "__raw_sql__",
    operator: "eq",
    value: "abc",
  });
  assert(!isRawSqlRow(realCollisionCol), "real __raw_sql__ column must not be treated as Raw SQL");
  assert(
    encodeColumnOption(realCollisionCol) === encodeRealColumnOption("__raw_sql__") &&
      decodeColumnOption(encodeRealColumnOption("__raw_sql__")).mode === "column",
    "column encoding should distinguish real __raw_sql__ column from Raw SQL mode",
  );
  assert(
    rowToNativeCondition(realCollisionCol)?.column === "__raw_sql__" &&
      rowToNativeCondition(realCollisionCol)?.operator === "eq",
    "real __raw_sql__ column should produce a structured eq condition",
  );

  // Leading/trailing whitespace in column names must be preserved verbatim
  const spacedCol = createFilterRow({
    mode: "column",
    column: " code ",
    operator: "eq",
    value: "42",
  });
  assert(
    rowToNativeCondition(spacedCol)?.column === " code ",
    "column names with leading/trailing spaces must be preserved verbatim",
  );

  // BETWEEN validation rejects incomplete bounds instead of silently dropping the filter
  assert(
    validateFilterRow(createFilterRow({ mode: "column", column: "id", operator: "between", value: ", 5" })) ===
      "invalid_between",
    "leading-comma BETWEEN should fail validation",
  );
  assert(
    validateFilterRow(createFilterRow({ mode: "column", column: "id", operator: "between", value: "5, " })) ===
      "invalid_between",
    "trailing-comma BETWEEN should fail validation",
  );
  assert(
    validateFilterRow(createFilterRow({ mode: "column", column: "id", operator: "between", value: "1, 5" })) === null,
    "valid comma BETWEEN should pass validation",
  );
  assert(
    validateFilterRow(
      createFilterRow({ mode: "column", column: "id", operator: "between", value: "1 AND 5" }),
    ) === null,
    "valid AND BETWEEN should pass validation",
  );
  assert(
    validateFilterRows([
      createFilterRow({ mode: "column", column: "id", operator: "between", value: ", 5", enabled: false }),
    ]) === null,
    "disabled rows should not block validation",
  );

  const r1 = createFilterRow({ mode: "column", column: "relname", operator: "contains", value: "stats" });
  const r2 = createFilterRow({ mode: "column", column: "relnamespace", operator: "eq", value: "11" });
  const r3 = createFilterRow({ mode: "rawSql", value: "reltuples > 0" });
  const r4 = createFilterRow({ mode: "rawSql", value: "   " });
  const r5 = createFilterRow({ mode: "column", column: "relacl", operator: "isNull", value: "ignored" });
  const r6 = createFilterRow({ mode: "column", column: "disabled_col", operator: "eq", value: "x", enabled: false });

  assert(rowToNativeCondition(r4) === null, "blank Raw SQL row should be omitted");
  assert(
    rowToNativeCondition(r5)?.value === null && rowToNativeCondition(r5)?.operator === "isNull",
    "unary operator should drop value",
  );

  const native = rowsToNativeConditions([r1, r2, r3, r4, r5, r6]);
  assert(native.length === 4, `expected 4 active conditions, got ${native.length}`);
  assert(native[0]?.column === "relname" && native[0]?.operator === "contains", "row 1 mismatch");
  assert(native[1]?.column === "relnamespace" && native[1]?.value === "11", "row 2 mismatch");
  assert(
    native[2]?.operator === "rawSql" && native[2]?.value === "reltuples > 0",
    "Raw SQL row should map to rawSql operator",
  );
  assert(native[3]?.operator === "isNull" && native[3]?.value === null, "IS NULL row mismatch");

  // Inserting after a Raw SQL row inherits Raw SQL mode; inserting after a column picks defaultColumn
  const insRaw = insertRowAfter([r1, r3], r3.id, "relname");
  assert(insRaw.rows.length === 3 && isRawSqlRow(insRaw.inserted), "should inherit Raw SQL mode");
  const insCol = insertRowAfter([r1, r3], r1.id, "relnamespace");
  assert(
    insCol.rows[1]?.id === insCol.inserted.id && insCol.inserted.column === "relnamespace",
    "should insert directly after anchor row with default column",
  );

  // Removing rows and resetting the last remaining row back to Raw SQL
  const remMid = removeRowById(insCol.rows, insCol.inserted.id);
  assert(remMid.rows.length === 2 && !remMid.wasResetLast, "removing middle row should shrink list");
  const remLast = removeRowById([r1], r1.id);
  assert(
    remLast.rows.length === 1 &&
      remLast.wasResetLast &&
      isRawSqlRow(remLast.rows[0]!) &&
      remLast.rows[0]?.value === "",
    "removing last row should reset to a clean empty Raw SQL row",
  );

  // Up / Down navigation clamps cleanly
  assert(stepActiveRowId([r1, r2, r3], r2.id, -1) === r1.id, "step up should move to previous row");
  assert(stepActiveRowId([r1, r2, r3], r1.id, -1) === r1.id, "step up should clamp at top");
  assert(stepActiveRowId([r1, r2, r3], r2.id, 1) === r3.id, "step down should move to next row");
  assert(stepActiveRowId([r1, r2, r3], r3.id, 1) === r3.id, "step down should clamp at bottom");

  // Pressing Enter in the middle of a string must NOT insert an extra space
  const midEnter = resolveSingleLineEdit("name = 'hello'", "name = 'he\nllo'");
  assert(
    midEnter !== null &&
      midEnter.value === "name = 'hello'" &&
      midEnter.start === 10 &&
      midEnter.end === 11 &&
      midEnter.replacement === "",
    `mid-string Enter should not insert space, got ${JSON.stringify(midEnter)}`,
  );
  // Pressing Enter with auto-indent whitespace must also restore exact original text
  const indentedEnter = resolveSingleLineEdit("  id = 123", "  id = 1\n  23");
  assert(
    indentedEnter !== null && indentedEnter.value === "  id = 123",
    `indented Enter should preserve text, got ${JSON.stringify(indentedEnter)}`,
  );
  // Pasting multi-line SQL collapses line breaks into single spaces and preserves boundary separators
  const pasted = resolveSingleLineEdit("a = 1", "a = 1 AND\n  b = 2");
  assert(
    pasted !== null && pasted.value === "a = 1 AND b = 2",
    `multi-line paste should collapse breaks to one space, got ${JSON.stringify(pasted)}`,
  );
  const pastedLeadingBreak = resolveSingleLineEdit("a = 1", "a = 1\nAND b = 2");
  assert(
    pastedLeadingBreak !== null && pastedLeadingBreak.value === "a = 1 AND b = 2",
    `paste starting with newline after non-space should keep a space separator, got ${JSON.stringify(pastedLeadingBreak)}`,
  );
  const pastedAtDocEdge = resolveSingleLineEdit("", "\nAND b = 2\n");
  assert(
    pastedAtDocEdge !== null && pastedAtDocEdge.value === "AND b = 2",
    `paste at document boundaries should not add leading/trailing padding, got ${JSON.stringify(pastedAtDocEdge)}`,
  );
  // Normal single-line edits return null
  assert(resolveSingleLineEdit("id = 1", "id = 12") === null, "single-line edit returns null");
});

test("persists per-table filters across tab reopen and app restart via Storage", async () => {
  const { Storage } = await import("nsh");
  const prevRaw = await Storage.getItem(TABLE_FILTER_STORAGE_KEY);
  try {
    await Storage.removeItem(TABLE_FILTER_STORAGE_KEY);
    resetTableFiltersCacheForTest();
    await hydrateTableFilters();

    const key = buildTableFilterKey("conn-1", "app_db", "public", "users");
    const rows = [
      createFilterRow({ mode: "rawSql", value: "active = true", enabled: true }),
      createFilterRow({
        mode: "column",
        column: "email",
        operator: "contains",
        value: "@navidog.dev",
        enabled: false,
      }),
    ];
    saveTableFilter(key, {
      open: true,
      combinator: "or",
      rows: serializeFilterRows(rows),
      appliedConditions: [{ column: "", operator: "rawSql", value: "active = true" }],
      appliedCombinator: "or",
    });

    // Immediate in-memory restore (tab close & reopen within same session)
    const inSession = getSavedTableFilter(key);
    assert(inSession !== null, "saved filter should be available immediately for tab reopen");
    assert(inSession!.combinator === "or" && inSession!.rows.length === 2, "in-session rows mismatch");

    // Flush and simulate full app restart by resetting memory cache and re-hydrating from Storage
    await flushTableFiltersPersist();
    resetTableFiltersCacheForTest();
    assert(getSavedTableFilter(key) === null, "cache should be empty before re-hydration");
    await hydrateTableFilters();

    const afterRestart = getSavedTableFilter(key);
    assert(afterRestart !== null, "saved filter should survive app restart");
    assert(afterRestart!.combinator === "or", "combinator should persist");
    assert(
      afterRestart!.appliedConditions.length === 1 &&
        afterRestart!.appliedConditions[0]?.value === "active = true",
      "applied conditions should persist",
    );
    const restoredRows = deserializeFilterRows(afterRestart!.rows);
    assert(
      restoredRows.length === 2 &&
        restoredRows[0]?.mode === "rawSql" &&
        restoredRows[0]?.value === "active = true" &&
        restoredRows[1]?.mode === "column" &&
        restoredRows[1]?.column === "email" &&
        restoredRows[1]?.enabled === false,
      "restored rows should preserve mode, column, operator, value, and enabled flag",
    );

    // Clearing back to pristine default removes the stored entry
    saveTableFilter(key, {
      open: true,
      combinator: "and",
      rows: serializeFilterRows([createFilterRow({ mode: "rawSql" })]),
      appliedConditions: [],
      appliedCombinator: "and",
    });
    await flushTableFiltersPersist();
    assert(getSavedTableFilter(key) === null, "pristine filter should be pruned from store");
  } finally {
    resetTableFiltersCacheForTest();
    if (prevRaw != null) await Storage.setItem(TABLE_FILTER_STORAGE_KEY, prevRaw);
    else await Storage.removeItem(TABLE_FILTER_STORAGE_KEY);
  }
});

test("TitleBar Safe Mode lock popover opens and switches Safe Mode on an active connection", async () => {
  const connId = `test-safemode-${Date.now()}`;
  nativeApi.saveConnection({
    id: connId,
    name: "SafeMode SQLite Test",
    dialect: "sqlite",
    groupId: null,
    color: "blue",
    host: "",
    port: 0,
    username: "",
    database: "main",
    sqlitePath: ":memory:",
    savePassword: false,
    connectTimeoutSecs: 10,
    readTimeoutSecs: 30,
    charset: null,
    extraParams: {},
    ssl: { enabled: false, mode: "disable", caCertPath: null, clientCertPath: null, clientKeyPath: null },
    ssh: { enabled: false, host: "", port: 22, username: "", authMethod: "password", privateKeyPath: null, saveSecret: false },
    notes: null,
    aiPolicy: "full",
    aiRules: null,
    readOnly: false,
    isProduction: false,
    safeMode: "silent",
    redis: { mode: "standalone", db: 0, sentinelMasterName: null, nodes: [], keySeparator: ":" },
  });

  try {
    const app = await open(APP_ENTRY, { width: 1280, height: 800, platform: "macos" });
    await app.waitUntil(() => app.windowIds().includes("connection-manager"));
    await app.waitFor("SafeMode SQLite Test");
    assert(
      app.layout(`id:conn-manager-connect-${connId}`) === null,
      "Connection Manager row should not render inline Connect button",
    );
    await app.press(`id:conn-manager-row-${connId}`);
    await app.press(`id:conn-manager-row-${connId}`);
    await app.waitUntil(() => app.windowIds().includes("main"));
    await app.waitFor("id:titlebar-safe-mode-btn");

    await app.press("id:titlebar-safe-mode-btn");
    await app.waitFor("id:safe-mode-option-alert2");
    await app.press("id:safe-mode-option-alert2");
    await app.waitUntil(() => app.layout("id:safe-mode-option-alert2") === null);

    await app.press("id:titlebar-status-pill");
    await app.waitFor("id:connection-info-popover");
    await app.waitFor("Disconnect");
    await app.waitFor("Reconnect");
  } finally {
    nativeApi.deleteConnection(connId);
  }
});

test("cell value drawer format switching preserves UTF-8 text and binary bytes across Text/JSON/Hex toggles", () => {
  const chineseTitle = "美国国债 2027-01-15";
  const utf8 = utf8Encode(chineseTitle);
  // "美" in UTF-8 is E7 BE 8E (must never be truncated with & 0xff)
  assert(
    utf8[0] === 0xe7 && utf8[1] === 0xbe && utf8[2] === 0x8e,
    `expected UTF-8 bytes for 美 (E7 BE 8E), got ${Array.from(utf8.slice(0, 3)).join(",")}`,
  );

  const hexFirst = buildDrawerHexDump(chineseTitle, null);
  assert(hexFirst.includes("E7 BE 8E"), `expected UTF-8 hex dump, got:\n${hexFirst}`);

  // Simulate repeatedly toggling text -> json -> hex -> text -> hex -> json
  let textState = chineseTitle;
  for (let i = 0; i < 6; i++) {
    const pretty = tryPrettyJson(textState);
    if (pretty.valid) textState = pretty.formatted;
    const hex = buildDrawerHexDump(textState, null);
    assert(hex === hexFirst, `hex dump drifted on toggle ${i}`);
    assert(textState === chineseTitle, `canonical text corrupted on toggle ${i}: ${textState}`);
  }

  // Binary raw bytes stay exact regardless of text state
  const raw = new Uint8Array([0x00, 0xff, 0x41, 0x42]);
  const binHex = buildDrawerHexDump("ignored", raw);
  assert(
    binHex === bytesToHexDump(raw) && binHex.includes("00 FF 41 42") && binHex.includes("|..AB|"),
    `binary hex dump mismatch: ${binHex}`,
  );
});

test("single-clicking sidebar tables opens a replaceable italic preview tab until pinned by double-click", async () => {
  const { unlink } = await import("fs/promises");
  const dbPath = tempSqlitePath(`navidog-preview-tabs-${Date.now()}.sqlite`);
  const connId = `preview-tabs-${Date.now()}`;
  nativeApi.saveConnection({
    id: connId,
    name: "Preview Tab Test",
    dialect: "sqlite",
    groupId: null,
    color: "green",
    host: "",
    port: 0,
    username: "",
    database: "main",
    sqlitePath: dbPath,
    savePassword: false,
    connectTimeoutSecs: 10,
    readTimeoutSecs: 30,
    charset: null,
    extraParams: {},
    ssl: { enabled: false, mode: "disable", caCertPath: null, clientCertPath: null, clientKeyPath: null },
    ssh: { enabled: false, host: "", port: 22, username: "", authMethod: "password", privateKeyPath: null, saveSecret: false },
    notes: null,
    aiPolicy: "full",
    aiRules: null,
    readOnly: false,
    isProduction: false,
    safeMode: "silent",
    redis: { mode: "standalone", db: 0, sentinelMasterName: null, nodes: [], keySeparator: ":" },
  });

  const tabIdFor = (table: string) => `table:${connId}:main::${table}`;

  try {
    await nativeApi.connect(connId);
    await nativeApi.executeSql(
      connId,
      "CREATE TABLE alpha (id INTEGER PRIMARY KEY); CREATE TABLE beta (id INTEGER PRIMARY KEY); CREATE TABLE gamma (id INTEGER PRIMARY KEY);",
      "main",
    );
    nativeApi.disconnect(connId);

    const app = await open(APP_ENTRY, { width: 1400, height: 860, platform: "macos" });
    await app.waitUntil(() => app.windowIds().includes("connection-manager"));
    await app.waitFor("Preview Tab Test");
    await app.press(`id:conn-manager-row-${connId}`);
    await app.press(`id:conn-manager-row-${connId}`);
    await app.waitUntil(() => app.windowIds().includes("main"));
    await app.waitFor("id:navigator");
    await app.waitFor("alpha");

    // Single-clicking alpha opens an unpinned italic preview tab
    await app.press("alpha");
    await app.waitFor(`id:dock-tab-${tabIdFor("alpha")}`);
    expect(app.texts().some((text) => text.startsWith("alpha@"))).toBe(false);
    expect(app.spanStyle(`id:dock-tab-${tabIdFor("alpha")} >> text:alpha`).italic).toBe(true);

    // Single-clicking beta replaces the unpinned alpha preview tab
    await app.press("beta");
    await app.waitFor(`id:dock-tab-${tabIdFor("beta")}`);
    expect(app.layout(`id:dock-tab-${tabIdFor("alpha")}`)).toBeNull();
    expect(app.spanStyle(`id:dock-tab-${tabIdFor("beta")} >> text:beta`).italic).toBe(true);

    // Double-clicking the tab title pins beta (removes italic)
    await app.press(`id:dock-tab-title-${tabIdFor("beta")}`);
    await app.press(`id:dock-tab-title-${tabIdFor("beta")}`);
    await app.waitUntil(
      () => app.spanStyle(`id:dock-tab-${tabIdFor("beta")} >> text:beta`).italic === false,
    );

    // Now single-clicking gamma opens a new preview tab alongside pinned beta
    await app.press("gamma");
    await app.waitFor(`id:dock-tab-${tabIdFor("gamma")}`);
    expect(app.layout(`id:dock-tab-${tabIdFor("beta")}`)).not.toBeNull();
    expect(app.spanStyle(`id:dock-tab-${tabIdFor("gamma")} >> text:gamma`).italic).toBe(true);

    // Double-clicking gamma in the sidebar pins it too
    await app.press("gamma");
    await app.press("gamma");
    await app.waitUntil(
      () => app.spanStyle(`id:dock-tab-${tabIdFor("gamma")} >> text:gamma`).italic === false,
    );

    // Toggling Show Field Type via column header context menu hides and restores the type subtitle
    await app.waitFor("id:grid-header-cell-id");
    await app.waitFor("id:grid-header-type-id");
    await app.rightClick("id:grid-header-cell-id");
    await app.chooseMenuItem("Show Field Type");
    await app.waitUntil(() => app.layout("id:grid-header-type-id") === null);
    assert(
      app.layout("id:grid-header-comment-id") === null,
      "hiding field type on a comment-less column must not leave type text in the comment fallback",
    );

    // Toggling Show Field Type back on restores the type subtitle
    await app.rightClick("id:grid-header-cell-id");
    await app.chooseMenuItem("Show Field Type");
    await app.waitFor("id:grid-header-type-id");
  } finally {
    nativeApi.disconnect(connId);
    nativeApi.deleteConnection(connId);
    try {
      await unlink(dbPath);
    } catch {
      // ignore cleanup error
    }
  }
});
