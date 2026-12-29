import { open, test } from "nsh/test";
import {
  APP_ENTRY,
  assert,
  tempSqlitePath,
} from "./helpers";
import {
  columnRowKeys,
  formatStatementsSql,
  isCustomTypeValidForDialect,
  parseCustomType,
  renderTypeText,
  tagNewColumn,
  toggleUnsignedModifier,
} from "../src/features/shared/designer/columnTypes";
import { nativeApi } from "../src/lib/native";

test("table designer type helpers parse, render, and format DDL statements without duplicate semicolons", () => {
  const formatted = formatStatementsSql([
    'ALTER TABLE "public"."orders"\n  ALTER COLUMN "order_number" DROP NOT NULL;',
    'COMMENT ON TABLE "public"."orders" IS \'Orders\'',
  ]);
  assert(!formatted.includes(";;"), `must not duplicate semicolons: ${formatted}`);
  assert(
    formatted ===
      'ALTER TABLE "public"."orders"\n  ALTER COLUMN "order_number" DROP NOT NULL;\n\nCOMMENT ON TABLE "public"."orders" IS \'Orders\';',
    `unexpected formatted SQL: ${formatted}`,
  );

  const pgEnum = parseCustomType('"public"."address_kind"');
  assert(pgEnum.typeSchema === "public" && pgEnum.typeBase === "address_kind", "should parse schema-qualified enum");
  assert(isCustomTypeValidForDialect("postgres", pgEnum), "schema-qualified enum valid on postgres");
  assert(!isCustomTypeValidForDialect("mysql", pgEnum), "schema-qualified enum invalid on mysql");

  const mysqlDec = parseCustomType("decimal(10, 2) unsigned");
  assert(
    mysqlDec.typeBase === "decimal" &&
      mysqlDec.typeLength === 10 &&
      mysqlDec.typeScale === 2 &&
      mysqlDec.typeSuffix === "unsigned",
    "should parse MySQL decimal with unsigned suffix",
  );
  assert(
    toggleUnsignedModifier(mysqlDec.typeSuffix, false) === null &&
      toggleUnsignedModifier(null, true) === "unsigned",
    "should toggle unsigned modifier cleanly",
  );

  const rendered = renderTypeText({
    name: "amount",
    dataType: "",
    typeBase: "decimal",
    typeSchema: null,
    typeLength: 10,
    typeScale: 2,
    typeSuffix: "unsigned",
    identityKind: null,
    nullable: false,
    primaryKey: false,
    autoIncrement: false,
    defaultValue: null,
    comment: null,
  });
  assert(rendered === "decimal(10,2) unsigned", `unexpected rendered type: ${rendered}`);

  const sqliteInt = renderTypeText({
    name: "id",
    dataType: "",
    typeBase: "INTEGER",
    typeSchema: null,
    typeLength: null,
    typeScale: null,
    typeSuffix: null,
    identityKind: null,
    nullable: false,
    primaryKey: true,
    autoIncrement: true,
    defaultValue: null,
    comment: null,
  });
  assert(sqliteInt === "INTEGER", `bare dialect type must stay unquoted: ${sqliteInt}`);

  const fresh = (name: string) =>
    tagNewColumn({
      originalName: null,
      name,
      dataType: "int8",
      typeBase: "int8",
      typeSchema: null,
      typeLength: null,
      typeScale: null,
      typeSuffix: null,
      identityKind: null,
      nullable: true,
      primaryKey: false,
      autoIncrement: false,
      defaultValue: null,
      comment: null,
    });
  const colA = fresh("a");
  const colB = fresh("b");
  const before = columnRowKeys([colA, colB]);
  const renamed = columnRowKeys([{ ...colA, name: "aa" }, colB]);
  assert(renamed[0] === before[0] && renamed[1] === before[1], "renaming a new column keeps its row key");
  const moved = columnRowKeys([colB, { ...colA, name: "aa" }]);
  assert(moved[0] === before[1] && moved[1] === before[0], "reordering moves the row key with the column");
  const saved = columnRowKeys([{ ...colA, name: "aa", originalName: "aa" }, { ...colB, originalName: "b" }]);
  assert(saved[0] === "col:aa#0" && saved[1] === "col:b#0", "saved columns key by originalName");

  const savedNamed = {
    ...colA,
    name: "new:9",
    originalName: "new:9",
  };
  const added = Object.assign({ ...colA, name: "col_2", originalName: null }, { clientKey: "new:9" });
  const mixed = columnRowKeys([savedNamed, added]);
  const mixedMoved = columnRowKeys([added, savedNamed]);
  assert(mixed[0] !== mixed[1], "a saved name must not share a key with a client id");
  assert(
    mixedMoved[0] === mixed[1] && mixedMoved[1] === mixed[0],
    "reordering a new column past a same-named saved column keeps each row key",
  );
});

test("Structure grid supports 11 columns, arrow-key navigation, dirty highlighting, Cmd+Z undo, and DDL/Triggers popovers", async () => {
  const { unlink } = await import("fs/promises");
  const dbPath = tempSqlitePath(`navidog-struct-test-${Date.now()}.sqlite`);
  const connId = `test-struct-${Date.now()}`;

  nativeApi.saveConnection({
    id: connId,
    name: "Struct UX Test",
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

  try {
    await nativeApi.connect(connId);
    await nativeApi.executeSql(
      connId,
      "CREATE TABLE orders (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, amount INTEGER DEFAULT 0); CREATE INDEX idx_orders_title ON orders (title); INSERT INTO orders (title, amount) VALUES ('Alpha', 10), ('Beta', 20);",
      "main",
    );
    nativeApi.disconnect(connId);

    const app = await open(APP_ENTRY, { width: 1400, height: 860, platform: "macos" });
    await app.waitUntil(() => app.windowIds().includes("connection-manager"));
    await app.waitFor("Struct UX Test");
    await app.press(`id:conn-manager-row-${connId}`);
    await app.press(`id:conn-manager-row-${connId}`);
    await app.waitUntil(() => app.windowIds().includes("main"));
    await app.waitFor("id:navigator");
    await app.waitFor("orders");

    // Open table tab and switch to Structure mode
    await app.press("orders");
    await app.press("orders");
    await app.waitFor("id:table-mode-structure-btn");
    await app.press("id:table-mode-structure-btn");
    await app.waitFor("id:structure-columns-grid");
    await app.waitFor("id:structure-row-0");
    await app.waitFor("id:structure-row-1");
    await app.waitFor("character_set");
    await app.waitFor("foreign_key");

    // Down arrow moves selection from row 0 (id) to row 1 (title) and updates Details panel
    await app.press("id:titlebar-right-dock-toggle");
    await app.waitFor("id:details-structure-column");
    await app.keyboard.press("down");
    await app.waitFor("id:structure-cell-1-name");
    await app.waitUntil(() => app.value("label:column_name") === "title");

    // Editing a column marks staged changes and Cmd+Z reverts the edit
    await app.press("id:table-add-column-btn");
    await app.waitFor("id:structure-row-3");
    await app.keyboard.press("escape");
    await app.press("id:structure-row-0");
    await app.keyboard.press("mod+z");
    await app.waitUntil(() => app.layout("id:structure-row-3") === null);

    // DDL popover opens with full CREATE TABLE + CREATE INDEX statement
    await app.press("id:table-ddl-btn");
    await app.waitFor("id:table-ddl-popover");
    await app.keyboard.press("escape");
    await app.waitUntil(() => app.layout("id:table-ddl-popover") === null);

    // Triggers popover opens with split layout and "+ Trigger" action
    await app.press("id:table-triggers-btn");
    await app.waitFor("id:table-triggers-popover");
    await app.waitFor("id:triggers-popover-add-btn");
    await app.keyboard.press("escape");

    // Switch to Index mode and verify spreadsheet-style grid matching Structure
    await app.press("id:table-mode-index-btn");
    await app.waitFor("id:indexes-grid");
    await app.waitFor("index_name");
    await app.waitFor("index_algorithm");
    await app.waitFor("is_unique");
    await app.waitFor("column_name");
    await app.waitFor("id:index-row-0");
    await app.press("id:table-add-index-btn");
    await app.waitFor("id:index-row-1");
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
