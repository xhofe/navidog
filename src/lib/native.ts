import {
  NavidogAi,
  NavidogConfig,
  NavidogDataset,
  NavidogDb,
  NavidogMcp,
  NavidogRedis,
  NavidogSchema,
  NavidogSql,
} from "navidog-native";

export type * from "navidog-native";

import type {
  AiConversation,
  AiConversationSummary,
  AiProfile,
  AiSettingsConfig,
  AiStreamEvent,
  AiTestResult,
  AiTurnRequest,
  AppDataStore,
  CellValue,
  CliInstallResult,
  CliStatus,
  CommandLogEntry,
  CompletionItem,
  ConnectionConfig,
  ConnectionGroup,
  ConnectionStatusResult,
  DatabaseInfo,
  DatasetCellDetail,
  DatasetRowSnapshot,
  DatasetStats,
  Dialect,
  MaintenanceAction,
  MaintenanceOutput,
  McpHttpStatus,
  McpPolicy,
  McpToolDescriptor,
  ObjectKind,
  ObjectSummary,
  PageResult,
  ParsedUriResult,
  QueryExecution,
  QueryResultSet,
  RedisCommandResult,
  RedisCreateKeyRequest,
  RedisDbInfo,
  RedisHashPage,
  RedisKeyDetail,
  RedisListPage,
  RedisMonitorEvent,
  RedisPubSubEvent,
  RedisScanPage,
  RedisServerInfo,
  RedisSetPage,
  RedisSlowlogEntry,
  RedisStreamField,
  RedisStreamGroupInfo,
  RedisStreamPage,
  RedisZSetPage,
  RowChange,
  SafeMode,
  SavedQueryFile,
  SchemaDiffPlan,
  SchemaInfo,
  SqlHistoryEntry,
  SqlRiskClassification,
  SqlSnippet,
  SqlStatement,
  TableDraft,
  TableMetadata,
  TableReadRequest,
  VaultStatus,
} from "navidog-native";

export function formatCellDisplay(cell: CellValue): string {
  switch (cell.type) {
    case "null":
      return "NULL";
    case "bool":
      return cell.value ? "true" : "false";
    case "int":
    case "uint":
    case "float":
      return String(cell.value);
    case "text":
    case "json":
      return cell.value;
    case "bytes": {
      const hex = Array.from(cell.value.slice(0, 24), (b) =>
        b.toString(16).padStart(2, "0").toUpperCase(),
      ).join(" ");
      return cell.value.length > 24
        ? `0x${hex}… (${cell.value.length} B)`
        : `0x${hex}`;
    }
  }
}

export function parseCellFromInput(input: string, existing?: CellValue): CellValue {
  if (existing?.type === "int" || existing?.type === "uint") {
    const n = Number(input);
    if (Number.isInteger(n)) return { type: existing.type, value: n };
  }
  if (existing?.type === "float") {
    const n = Number(input);
    if (Number.isFinite(n)) return { type: "float", value: n };
  }
  if (existing?.type === "bool") {
    const lower = input.trim().toLowerCase();
    if (lower === "true" || lower === "1") return { type: "bool", value: true };
    if (lower === "false" || lower === "0") return { type: "bool", value: false };
  }
  return { type: "text", value: input };
}

/** Typed wrapper around the Rust `navidog-native` module. */
export const nativeApi = {
  loadStore(): AppDataStore {
    return NavidogConfig.loadStore();
  },
  saveConnection(
    config: ConnectionConfig,
    dbPassword?: string | null,
    sshSecret?: string | null,
  ): ConnectionConfig {
    return NavidogConfig.saveConnection(config, dbPassword ?? null, sshSecret ?? null);
  },
  deleteConnection(id: string): boolean {
    return NavidogConfig.deleteConnection(id);
  },
  saveGroup(group: ConnectionGroup): ConnectionGroup {
    return NavidogConfig.saveGroup(group);
  },
  deleteGroup(id: string): boolean {
    return NavidogConfig.deleteGroup(id);
  },
  parseUri(uri: string): ParsedUriResult {
    return NavidogConfig.parseUri(uri);
  },
  hasSavedPassword(connectionId: string): boolean {
    return NavidogConfig.hasSavedPassword(connectionId);
  },
  hasSavedSshSecret(connectionId: string): boolean {
    return NavidogConfig.hasSavedSshSecret(connectionId);
  },
  vaultStatus(): VaultStatus {
    return NavidogConfig.vaultStatus();
  },
  unlockVault(password: string): VaultStatus {
    return NavidogConfig.unlockVault(password);
  },
  lockVault(): VaultStatus {
    return NavidogConfig.lockVault();
  },
  setMasterPassword(newPassword: string, currentPassword?: string | null): VaultStatus {
    return NavidogConfig.setMasterPassword(newPassword, currentPassword ?? null);
  },
  clearMasterPassword(currentPassword?: string | null): VaultStatus {
    return NavidogConfig.clearMasterPassword(currentPassword ?? null);
  },
  listHistory(limit = 100): SqlHistoryEntry[] {
    return NavidogConfig.listHistory(limit);
  },
  clearHistory(): void {
    NavidogConfig.clearHistory();
  },
  listCommandLogs(limit = 300, connectionId?: string | null): CommandLogEntry[] {
    return NavidogConfig.listCommandLogs(limit, connectionId ?? null);
  },
  clearCommandLogs(): void {
    NavidogConfig.clearCommandLogs();
  },
  saveSnippet(snippet: SqlSnippet): SqlSnippet {
    return NavidogConfig.saveSnippet(snippet);
  },
  deleteSnippet(id: string): boolean {
    return NavidogConfig.deleteSnippet(id);
  },
  listSavedQueries(
    connectionId: string,
    database: string,
    schema?: string | null,
  ): SavedQueryFile[] {
    return NavidogConfig.listSavedQueries(connectionId, database, schema ?? null);
  },
  readSavedQuery(
    connectionId: string,
    database: string,
    name: string,
    schema?: string | null,
  ): string {
    return NavidogConfig.readSavedQuery(connectionId, database, schema ?? null, name);
  },
  saveSavedQuery(
    connectionId: string,
    database: string,
    name: string,
    sql: string,
    schema?: string | null,
  ): SavedQueryFile {
    return NavidogConfig.saveSavedQuery(connectionId, database, schema ?? null, name, sql);
  },
  deleteSavedQuery(
    connectionId: string,
    database: string,
    name: string,
    schema?: string | null,
  ): void {
    NavidogConfig.deleteSavedQuery(connectionId, database, schema ?? null, name);
  },
  renameSavedQuery(
    connectionId: string,
    database: string,
    oldName: string,
    newName: string,
    schema?: string | null,
  ): SavedQueryFile {
    return NavidogConfig.renameSavedQuery(
      connectionId,
      database,
      schema ?? null,
      oldName,
      newName,
    );
  },
  duplicateSavedQuery(
    connectionId: string,
    database: string,
    name: string,
    schema?: string | null,
  ): SavedQueryFile {
    return NavidogConfig.duplicateSavedQuery(connectionId, database, schema ?? null, name);
  },
  setDebugLogging(enabled: boolean): boolean {
    return NavidogConfig.setDebugLogging(enabled);
  },
  isDebugLogging(): boolean {
    return NavidogConfig.isDebugLogging();
  },
  getLogDir(): string {
    return NavidogConfig.getLogDir();
  },
  openLogDir(): string {
    return NavidogConfig.openLogDir();
  },
  saveReloadSnapshot(token: string, payload: string): void {
    NavidogConfig.saveReloadSnapshot(token, payload);
  },
  takeReloadSnapshot(token: string): string | null {
    return NavidogConfig.takeReloadSnapshot(token) ?? null;
  },
  hasReloadSnapshot(): boolean {
    try {
      return NavidogConfig.hasReloadSnapshot();
    } catch {
      return false;
    }
  },

  testConnection(
    config: ConnectionConfig,
    dbPassword?: string | null,
    sshSecret?: string | null,
  ): Promise<ConnectionStatusResult> {
    return NavidogDb.testConnection(config, dbPassword ?? null, sshSecret ?? null);
  },
  connect(
    connectionId: string,
    dbPassword?: string | null,
    sshSecret?: string | null,
  ): Promise<ConnectionStatusResult> {
    return NavidogDb.connect(connectionId, dbPassword ?? null, sshSecret ?? null);
  },
  disconnect(connectionId: string): boolean {
    return NavidogDb.disconnect(connectionId);
  },
  isConnected(connectionId: string): boolean {
    return NavidogDb.isConnected(connectionId);
  },
  listDatabases(connectionId: string): Promise<DatabaseInfo[]> {
    return NavidogDb.listDatabases(connectionId);
  },
  listSchemas(connectionId: string, database?: string | null): Promise<SchemaInfo[]> {
    return NavidogDb.listSchemas(connectionId, database ?? null);
  },
  listObjects(
    connectionId: string,
    kind: ObjectKind,
    database?: string | null,
    schema?: string | null,
  ): Promise<ObjectSummary[]> {
    return NavidogDb.listObjects(connectionId, database ?? null, schema ?? null, kind);
  },
  describeTable(
    connectionId: string,
    table: string,
    database?: string | null,
    schema?: string | null,
  ): Promise<TableMetadata> {
    return NavidogDb.describeTable(connectionId, database ?? null, schema ?? null, table);
  },
  objectDdl(
    connectionId: string,
    kind: ObjectKind,
    name: string,
    database?: string | null,
    schema?: string | null,
  ): Promise<string> {
    return NavidogDb.objectDdl(connectionId, database ?? null, schema ?? null, kind, name);
  },
  readPage(connectionId: string, request: TableReadRequest): Promise<PageResult> {
    return NavidogDb.readPage(connectionId, request);
  },
  previewChanges(
    dialect: Dialect,
    schema: string | null | undefined,
    table: string,
    changes: RowChange[],
  ): string[] {
    return NavidogDb.previewChanges(dialect, schema ?? null, table, changes);
  },
  previewDatasetChanges(
    datasetId: number,
    dialect: Dialect,
    schema: string | null | undefined,
    table: string,
  ): string[] {
    return NavidogDb.previewDatasetChanges(datasetId, dialect, schema ?? null, table);
  },
  applyChanges(
    connectionId: string,
    table: string,
    changes: RowChange[],
    database?: string | null,
    schema?: string | null,
  ): Promise<string[]> {
    return NavidogDb.applyChanges(
      connectionId,
      database ?? null,
      schema ?? null,
      table,
      changes,
    );
  },
  applyDatasetChanges(
    connectionId: string,
    datasetId: number,
    table: string,
    database?: string | null,
    schema?: string | null,
  ): Promise<string[]> {
    return NavidogDb.applyDatasetChanges(
      connectionId,
      datasetId,
      database ?? null,
      schema ?? null,
      table,
    );
  },
  disposeDataset(datasetId: number): boolean {
    return NavidogDataset.dispose(datasetId);
  },
  datasetStats(datasetId: number): DatasetStats {
    return NavidogDataset.stats(datasetId);
  },
  getDatasetCell(datasetId: number, row: number, col: number): CellValue | null {
    return NavidogDataset.getCell(datasetId, row, col);
  },
  getDatasetCellDetail(datasetId: number, row: number, col: number): DatasetCellDetail | null {
    return NavidogDataset.getCellDetail(datasetId, row, col);
  },
  getDatasetRowSnapshot(datasetId: number, row: number): DatasetRowSnapshot | null {
    return NavidogDataset.getRowSnapshot(datasetId, row);
  },
  setDatasetCell(datasetId: number, row: number, col: number, value: CellValue): DatasetStats {
    return NavidogDataset.setCell(datasetId, row, col, value);
  },
  setDatasetCellInput(datasetId: number, row: number, col: number, text: string): DatasetStats {
    return NavidogDataset.setCellInput(datasetId, row, col, text);
  },
  setDatasetCellsInput(
    datasetId: number,
    edits: Array<{ row: number; col: number; text: string }>,
  ): DatasetStats {
    return NavidogDataset.setCellsInput(datasetId, edits);
  },
  addDatasetRow(datasetId: number): DatasetStats {
    return NavidogDataset.addRow(datasetId);
  },
  duplicateDatasetRow(datasetId: number, row: number): DatasetStats {
    return NavidogDataset.duplicateRow(datasetId, row);
  },
  deleteDatasetRows(datasetId: number, rows: number[], toggle = false): DatasetStats {
    return NavidogDataset.deleteRows(datasetId, rows, toggle);
  },
  discardDatasetChanges(datasetId: number): DatasetStats {
    return NavidogDataset.discardChanges(datasetId);
  },
  undoDatasetChange(datasetId: number): DatasetStats {
    return NavidogDataset.undoChange(datasetId);
  },
  pasteDatasetTsv(
    datasetId: number,
    text: string,
    anchorRow: number,
    anchorCol: number,
    displayToOrig: number[],
    treatNullLiteral = true,
  ): DatasetStats {
    return NavidogDataset.pasteTsv(
      datasetId,
      text,
      anchorRow,
      anchorCol,
      displayToOrig,
      treatNullLiteral,
    );
  },
  formatDatasetSelection(
    datasetId: number,
    format: "tsv" | "tsv_export" | "csv" | "json" | "insert",
    rows: number[],
    cols: number[],
    dialect: Dialect,
    table: string,
  ): string {
    return NavidogDataset.formatSelection(datasetId, format, rows, cols, dialect, table);
  },
  executeSql(
    connectionId: string,
    sql: string,
    database?: string | null,
  ): Promise<QueryExecution> {
    return NavidogDb.executeSql(connectionId, database ?? null, sql);
  },
  explainSql(
    connectionId: string,
    sql: string,
    database?: string | null,
  ): Promise<QueryResultSet> {
    return NavidogDb.explainSql(connectionId, database ?? null, sql);
  },
  beginTx(connectionId: string): Promise<void> {
    return NavidogDb.beginTx(connectionId);
  },
  commitTx(connectionId: string): Promise<void> {
    return NavidogDb.commitTx(connectionId);
  },
  rollbackTx(connectionId: string): Promise<void> {
    return NavidogDb.rollbackTx(connectionId);
  },
  maintainTable(
    connectionId: string,
    table: string,
    action: MaintenanceAction,
    database?: string | null,
    schema?: string | null,
  ): Promise<MaintenanceOutput> {
    return NavidogDb.maintainTable(
      connectionId,
      database ?? null,
      schema ?? null,
      table,
      action,
    );
  },
  createDatabase(
    connectionId: string,
    name: string,
    charset?: string | null,
    collation?: string | null,
  ): Promise<void> {
    return NavidogDb.createDatabase(
      connectionId,
      name,
      charset ?? null,
      collation ?? null,
    );
  },
  createSchema(
    connectionId: string,
    name: string,
    database?: string | null,
    owner?: string | null,
  ): Promise<void> {
    return NavidogDb.createSchema(
      connectionId,
      database ?? null,
      name,
      owner ?? null,
    );
  },
  dropObject(
    connectionId: string,
    kind: ObjectKind,
    name: string,
    database?: string | null,
    schema?: string | null,
  ): Promise<void> {
    return NavidogDb.dropObject(connectionId, database ?? null, schema ?? null, kind, name);
  },
  renameObject(
    connectionId: string,
    kind: ObjectKind,
    oldName: string,
    newName: string,
    database?: string | null,
    schema?: string | null,
  ): Promise<void> {
    return NavidogDb.renameObject(
      connectionId,
      database ?? null,
      schema ?? null,
      kind,
      oldName,
      newName,
    );
  },
  duplicateTable(
    connectionId: string,
    source: string,
    target: string,
    withData: boolean,
    database?: string | null,
    schema?: string | null,
  ): Promise<void> {
    return NavidogDb.duplicateTable(
      connectionId,
      database ?? null,
      schema ?? null,
      source,
      target,
      withData,
    );
  },
  truncateTable(
    connectionId: string,
    table: string,
    database?: string | null,
    schema?: string | null,
  ): Promise<void> {
    return NavidogDb.truncateTable(connectionId, database ?? null, schema ?? null, table);
  },
  emptyTable(
    connectionId: string,
    table: string,
    database?: string | null,
    schema?: string | null,
  ): Promise<void> {
    return NavidogDb.emptyTable(connectionId, database ?? null, schema ?? null, table);
  },

  splitStatements(dialect: Dialect, sql: string): SqlStatement[] {
    return NavidogSql.splitStatements(dialect, sql);
  },
  statementAtOffset(dialect: Dialect, sql: string, offset: number): SqlStatement | null {
    return NavidogSql.statementAtOffset(dialect, sql, offset);
  },
  formatSql(dialect: Dialect, sql: string): string {
    return NavidogSql.format(dialect, sql);
  },
  completeSql(
    dialect: Dialect,
    sql: string,
    offset: number,
    tables: Record<string, string[]>,
  ): CompletionItem[] {
    return NavidogSql.complete(dialect, sql, offset, { tables });
  },
  classifySqlRisk(dialect: Dialect, sql: string): SqlRiskClassification {
    return NavidogSql.classifyRisk(dialect, sql);
  },

  // --- AI Assistant ---
  listAiProfiles(): AiProfile[] {
    return NavidogAi.listProfiles();
  },
  saveAiProfile(
    profile: AiProfile,
    apiKey?: string | null,
    clearApiKey = false,
  ): AiProfile[] {
    return NavidogAi.saveProfile(profile, apiKey ?? null, clearApiKey);
  },
  deleteAiProfile(id: string): AiProfile[] {
    return NavidogAi.deleteProfile(id);
  },
  getAiSettings(): AiSettingsConfig {
    return NavidogAi.getSettings();
  },
  saveAiSettings(settings: AiSettingsConfig): void {
    NavidogAi.saveSettings(settings);
  },
  testAiProfile(
    profile: AiProfile,
    apiKeyOverride?: string | null,
  ): Promise<AiTestResult> {
    return NavidogAi.testProfile(profile, apiKeyOverride ?? null);
  },
  fetchAiModels(
    profile: AiProfile,
    apiKeyOverride?: string | null,
  ): Promise<string[]> {
    return NavidogAi.fetchModels(profile, apiKeyOverride ?? null);
  },
  listAiConversations(connectionId: string): AiConversationSummary[] {
    return NavidogAi.listConversations(connectionId);
  },
  loadAiConversation(id: string): AiConversation | null {
    return NavidogAi.loadConversation(id);
  },
  deleteAiConversation(id: string): void {
    NavidogAi.deleteConversation(id);
  },
  clearAiConversations(connectionId: string): void {
    NavidogAi.clearConversations(connectionId);
  },
  runAiTurn(
    runId: string,
    request: AiTurnRequest,
    onEvent: (event: AiStreamEvent) => void,
  ): Promise<void> {
    return NavidogAi.runTurn(runId, request, onEvent);
  },
  cancelAiTurn(runId: string): void {
    NavidogAi.cancelTurn(runId);
  },
  resolveAiApproval(approvalId: string, approved: boolean): void {
    NavidogAi.resolveApproval(approvalId, approved);
  },

  diffTable(before: TableMetadata | null, after: TableDraft): SchemaDiffPlan {
    return NavidogSchema.diffTable(before, after);
  },
  applyTableDraft(
    connectionId: string,
    before: TableMetadata | null,
    after: TableDraft,
    database?: string | null,
  ): Promise<SchemaDiffPlan> {
    return NavidogSchema.applyTableDraft(connectionId, database ?? null, before, after);
  },

  // --- MCP & CLI Central Policy ---
  getMcpPolicy(): McpPolicy {
    return NavidogMcp.getPolicy();
  },
  saveMcpPolicy(policy: McpPolicy): Promise<McpHttpStatus> {
    return NavidogMcp.savePolicy(policy);
  },
  getMcpHttpStatus(): Promise<McpHttpStatus> {
    return NavidogMcp.httpStatus();
  },
  startMcpHttp(): Promise<McpHttpStatus> {
    return NavidogMcp.startHttp();
  },
  stopMcpHttp(): Promise<McpHttpStatus> {
    return NavidogMcp.stopHttp();
  },
  rotateMcpHttpToken(): Promise<McpHttpStatus> {
    return NavidogMcp.rotateHttpToken();
  },
  listMcpToolCatalog(): McpToolDescriptor[] {
    return NavidogMcp.listToolCatalog();
  },
  detectCliPath(): string | null {
    return NavidogMcp.detectCliPath();
  },
  getCliStatus(): Promise<CliStatus> {
    return NavidogMcp.getCliStatus();
  },
  installCli(appVersion: string): Promise<CliInstallResult> {
    return NavidogMcp.installCli(appVersion);
  },

  // --- Redis Workbench ---
  redisListDbs(connectionId: string): Promise<RedisDbInfo[]> {
    return NavidogRedis.listDbs(connectionId);
  },
  redisScanKeys(
    connectionId: string,
    db: number,
    cursor = "0",
    pattern = "*",
    keyType?: string | null,
    count = 200,
  ): Promise<RedisScanPage> {
    return NavidogRedis.scanKeys(connectionId, db, cursor, pattern, keyType ?? null, count);
  },
  redisGetKeyDetail(connectionId: string, db: number, key: string): Promise<RedisKeyDetail> {
    return NavidogRedis.getKeyDetail(connectionId, db, key);
  },
  redisCreateKey(connectionId: string, request: RedisCreateKeyRequest): Promise<void> {
    return NavidogRedis.createKey(connectionId, request);
  },
  redisSetString(
    connectionId: string,
    db: number,
    key: string,
    value: string,
    ttlSecs?: number | null,
  ): Promise<void> {
    return NavidogRedis.setString(connectionId, db, key, value, ttlSecs ?? null);
  },
  redisDeleteKeys(connectionId: string, db: number, keys: string[]): Promise<number> {
    return NavidogRedis.deleteKeys(connectionId, db, keys);
  },
  redisRenameKey(
    connectionId: string,
    db: number,
    oldKey: string,
    newKey: string,
  ): Promise<void> {
    return NavidogRedis.renameKey(connectionId, db, oldKey, newKey);
  },
  redisSetTtl(connectionId: string, db: number, key: string, ttlSecs: number): Promise<void> {
    return NavidogRedis.setTtl(connectionId, db, key, ttlSecs);
  },
  redisFlushDb(connectionId: string, db: number): Promise<void> {
    return NavidogRedis.flushDb(connectionId, db);
  },
  redisHashScan(
    connectionId: string,
    db: number,
    key: string,
    cursor = "0",
    pattern = "*",
    count = 100,
  ): Promise<RedisHashPage> {
    return NavidogRedis.hashScan(connectionId, db, key, cursor, pattern, count);
  },
  redisHashSet(
    connectionId: string,
    db: number,
    key: string,
    field: string,
    value: string,
  ): Promise<void> {
    return NavidogRedis.hashSet(connectionId, db, key, field, value);
  },
  redisHashDel(
    connectionId: string,
    db: number,
    key: string,
    fields: string[],
  ): Promise<number> {
    return NavidogRedis.hashDel(connectionId, db, key, fields);
  },
  redisListRange(
    connectionId: string,
    db: number,
    key: string,
    start = 0,
    count = 100,
  ): Promise<RedisListPage> {
    return NavidogRedis.listRange(connectionId, db, key, start, count);
  },
  redisListPush(
    connectionId: string,
    db: number,
    key: string,
    value: string,
    head = false,
  ): Promise<void> {
    return NavidogRedis.listPush(connectionId, db, key, value, head);
  },
  redisListSet(
    connectionId: string,
    db: number,
    key: string,
    index: number,
    value: string,
  ): Promise<void> {
    return NavidogRedis.listSet(connectionId, db, key, index, value);
  },
  redisListRem(
    connectionId: string,
    db: number,
    key: string,
    value: string,
    count = 1,
  ): Promise<number> {
    return NavidogRedis.listRem(connectionId, db, key, value, count);
  },
  redisSetScan(
    connectionId: string,
    db: number,
    key: string,
    cursor = "0",
    pattern = "*",
    count = 100,
  ): Promise<RedisSetPage> {
    return NavidogRedis.setScan(connectionId, db, key, cursor, pattern, count);
  },
  redisSetAdd(
    connectionId: string,
    db: number,
    key: string,
    members: string[],
  ): Promise<number> {
    return NavidogRedis.setAdd(connectionId, db, key, members);
  },
  redisSetRem(
    connectionId: string,
    db: number,
    key: string,
    members: string[],
  ): Promise<number> {
    return NavidogRedis.setRem(connectionId, db, key, members);
  },
  redisZSetRange(
    connectionId: string,
    db: number,
    key: string,
    offset = 0,
    count = 100,
    descending = false,
  ): Promise<RedisZSetPage> {
    return NavidogRedis.zsetRange(connectionId, db, key, offset, count, descending);
  },
  redisZSetAdd(
    connectionId: string,
    db: number,
    key: string,
    member: string,
    score: number,
  ): Promise<void> {
    return NavidogRedis.zsetAdd(connectionId, db, key, member, score);
  },
  redisZSetRem(
    connectionId: string,
    db: number,
    key: string,
    members: string[],
  ): Promise<number> {
    return NavidogRedis.zsetRem(connectionId, db, key, members);
  },
  redisStreamRange(
    connectionId: string,
    db: number,
    key: string,
    cursor?: string | null,
    count = 100,
    reverse = true,
  ): Promise<RedisStreamPage> {
    return NavidogRedis.streamRange(connectionId, db, key, cursor ?? null, count, reverse);
  },
  redisStreamAdd(
    connectionId: string,
    db: number,
    key: string,
    fields: RedisStreamField[],
    id?: string | null,
  ): Promise<string> {
    return NavidogRedis.streamAdd(connectionId, db, key, id ?? null, fields);
  },
  redisStreamDel(
    connectionId: string,
    db: number,
    key: string,
    ids: string[],
  ): Promise<number> {
    return NavidogRedis.streamDel(connectionId, db, key, ids);
  },
  redisStreamGroups(
    connectionId: string,
    db: number,
    key: string,
  ): Promise<RedisStreamGroupInfo[]> {
    return NavidogRedis.streamGroups(connectionId, db, key);
  },
  redisExecuteCommands(
    connectionId: string,
    db: number,
    script: string,
  ): Promise<RedisCommandResult[]> {
    return NavidogRedis.executeCommands(connectionId, db, script);
  },
  redisServerInfo(connectionId: string): Promise<RedisServerInfo> {
    return NavidogRedis.serverInfo(connectionId);
  },
  redisSlowlogGet(connectionId: string, count = 64): Promise<RedisSlowlogEntry[]> {
    return NavidogRedis.slowlogGet(connectionId, count);
  },
  redisSlowlogReset(connectionId: string): Promise<void> {
    return NavidogRedis.slowlogReset(connectionId);
  },
  redisPublish(connectionId: string, channel: string, message: string): Promise<number> {
    return NavidogRedis.publish(connectionId, channel, message);
  },
  redisStartPubSub(
    streamId: string,
    connectionId: string,
    channels: string[],
    patterns: string[],
    onEvent: (event: RedisPubSubEvent) => void,
  ): Promise<void> {
    return NavidogRedis.startPubsub(streamId, connectionId, channels, patterns, onEvent);
  },
  redisStopPubSub(streamId: string): void {
    NavidogRedis.stopPubsub(streamId);
  },
  redisStartMonitor(
    streamId: string,
    connectionId: string,
    onEvent: (event: RedisMonitorEvent) => void,
  ): Promise<void> {
    return NavidogRedis.startMonitor(streamId, connectionId, onEvent);
  },
  redisStopMonitor(streamId: string): void {
    NavidogRedis.stopMonitor(streamId);
  },
};
