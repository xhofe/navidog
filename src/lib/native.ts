import {
  NavidogAi,
  NavidogConfig,
  NavidogDataset,
  NavidogDb,
  NavidogSchema,
  NavidogSql,
} from "navidog-native";

export * from "./native.generated";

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
  ObjectKind,
  ObjectSummary,
  PageResult,
  ParsedUriResult,
  QueryExecution,
  QueryResultSet,
  RowChange,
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
} from "./native.generated";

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
      const hex = cell.value
        .slice(0, 24)
        .map((b) => b.toString(16).padStart(2, "0").toUpperCase())
        .join(" ");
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
    return JSON.parse(NavidogConfig.loadStore()) as AppDataStore;
  },
  saveConnection(
    config: ConnectionConfig,
    dbPassword?: string | null,
    sshSecret?: string | null,
  ): ConnectionConfig {
    return JSON.parse(
      NavidogConfig.saveConnection(
        JSON.stringify(config),
        dbPassword ?? null,
        sshSecret ?? null,
      ),
    ) as ConnectionConfig;
  },
  deleteConnection(id: string): boolean {
    return NavidogConfig.deleteConnection(id);
  },
  saveGroup(group: ConnectionGroup): ConnectionGroup {
    return JSON.parse(NavidogConfig.saveGroup(JSON.stringify(group))) as ConnectionGroup;
  },
  deleteGroup(id: string): boolean {
    return NavidogConfig.deleteGroup(id);
  },
  parseUri(uri: string): ParsedUriResult {
    return JSON.parse(NavidogConfig.parseUri(uri)) as ParsedUriResult;
  },
  hasSavedPassword(connectionId: string): boolean {
    return NavidogConfig.hasSavedPassword(connectionId);
  },
  vaultStatus(): VaultStatus {
    return JSON.parse(NavidogConfig.vaultStatus()) as VaultStatus;
  },
  unlockVault(password: string): VaultStatus {
    return JSON.parse(NavidogConfig.unlockVault(password)) as VaultStatus;
  },
  lockVault(): VaultStatus {
    return JSON.parse(NavidogConfig.lockVault()) as VaultStatus;
  },
  setMasterPassword(newPassword: string, currentPassword?: string | null): VaultStatus {
    return JSON.parse(
      NavidogConfig.setMasterPassword(newPassword, currentPassword ?? null),
    ) as VaultStatus;
  },
  clearMasterPassword(currentPassword?: string | null): VaultStatus {
    return JSON.parse(
      NavidogConfig.clearMasterPassword(currentPassword ?? null),
    ) as VaultStatus;
  },
  listHistory(limit = 100): SqlHistoryEntry[] {
    return JSON.parse(NavidogConfig.listHistory(limit)) as SqlHistoryEntry[];
  },
  clearHistory(): void {
    NavidogConfig.clearHistory();
  },
  saveSnippet(snippet: SqlSnippet): SqlSnippet {
    return JSON.parse(NavidogConfig.saveSnippet(JSON.stringify(snippet))) as SqlSnippet;
  },
  deleteSnippet(id: string): boolean {
    return NavidogConfig.deleteSnippet(id);
  },
  listSavedQueries(
    connectionId: string,
    database: string,
    schema?: string | null,
  ): SavedQueryFile[] {
    return JSON.parse(
      NavidogConfig.listSavedQueries(connectionId, database, schema ?? null),
    ) as SavedQueryFile[];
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
    return JSON.parse(
      NavidogConfig.saveSavedQuery(connectionId, database, schema ?? null, name, sql),
    ) as SavedQueryFile;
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
    return JSON.parse(
      NavidogConfig.renameSavedQuery(connectionId, database, schema ?? null, oldName, newName),
    ) as SavedQueryFile;
  },
  duplicateSavedQuery(
    connectionId: string,
    database: string,
    name: string,
    schema?: string | null,
  ): SavedQueryFile {
    return JSON.parse(
      NavidogConfig.duplicateSavedQuery(connectionId, database, schema ?? null, name),
    ) as SavedQueryFile;
  },

  async testConnection(
    config: ConnectionConfig,
    dbPassword?: string | null,
    sshSecret?: string | null,
  ): Promise<ConnectionStatusResult> {
    const raw = await NavidogDb.testConnection(
      JSON.stringify(config),
      dbPassword ?? null,
      sshSecret ?? null,
    );
    return JSON.parse(raw) as ConnectionStatusResult;
  },
  async connect(
    connectionId: string,
    dbPassword?: string | null,
    sshSecret?: string | null,
  ): Promise<ConnectionStatusResult> {
    const raw = await NavidogDb.connect(
      connectionId,
      dbPassword ?? null,
      sshSecret ?? null,
    );
    return JSON.parse(raw) as ConnectionStatusResult;
  },
  disconnect(connectionId: string): boolean {
    return NavidogDb.disconnect(connectionId);
  },
  isConnected(connectionId: string): boolean {
    return NavidogDb.isConnected(connectionId);
  },
  async listDatabases(connectionId: string): Promise<DatabaseInfo[]> {
    return JSON.parse(await NavidogDb.listDatabases(connectionId)) as DatabaseInfo[];
  },
  async listSchemas(connectionId: string, database?: string | null): Promise<SchemaInfo[]> {
    return JSON.parse(
      await NavidogDb.listSchemas(connectionId, database ?? null),
    ) as SchemaInfo[];
  },
  async listObjects(
    connectionId: string,
    kind: ObjectKind,
    database?: string | null,
    schema?: string | null,
  ): Promise<ObjectSummary[]> {
    return JSON.parse(
      await NavidogDb.listObjects(connectionId, database ?? null, schema ?? null, kind),
    ) as ObjectSummary[];
  },
  async describeTable(
    connectionId: string,
    table: string,
    database?: string | null,
    schema?: string | null,
  ): Promise<TableMetadata> {
    return JSON.parse(
      await NavidogDb.describeTable(connectionId, database ?? null, schema ?? null, table),
    ) as TableMetadata;
  },
  async objectDdl(
    connectionId: string,
    kind: ObjectKind,
    name: string,
    database?: string | null,
    schema?: string | null,
  ): Promise<string> {
    return NavidogDb.objectDdl(
      connectionId,
      database ?? null,
      schema ?? null,
      kind,
      name,
    );
  },
  async readPage(connectionId: string, request: TableReadRequest): Promise<PageResult> {
    return JSON.parse(
      await NavidogDb.readPage(connectionId, JSON.stringify(request)),
    ) as PageResult;
  },
  previewChanges(
    dialect: Dialect,
    schema: string | null | undefined,
    table: string,
    changes: RowChange[],
  ): string[] {
    return JSON.parse(
      NavidogDb.previewChanges(dialect, schema ?? null, table, JSON.stringify(changes)),
    ) as string[];
  },
  previewDatasetChanges(
    datasetId: number,
    dialect: Dialect,
    schema: string | null | undefined,
    table: string,
  ): string[] {
    return JSON.parse(
      NavidogDb.previewDatasetChanges(datasetId, dialect, schema ?? null, table),
    ) as string[];
  },
  async applyChanges(
    connectionId: string,
    table: string,
    changes: RowChange[],
    database?: string | null,
    schema?: string | null,
  ): Promise<string[]> {
    return JSON.parse(
      await NavidogDb.applyChanges(
        connectionId,
        database ?? null,
        schema ?? null,
        table,
        JSON.stringify(changes),
      ),
    ) as string[];
  },
  async applyDatasetChanges(
    connectionId: string,
    datasetId: number,
    table: string,
    database?: string | null,
    schema?: string | null,
  ): Promise<string[]> {
    return JSON.parse(
      await NavidogDb.applyDatasetChanges(
        connectionId,
        datasetId,
        database ?? null,
        schema ?? null,
        table,
      ),
    ) as string[];
  },
  disposeDataset(datasetId: number): boolean {
    return NavidogDataset.dispose(datasetId);
  },
  datasetStats(datasetId: number): DatasetStats {
    return JSON.parse(NavidogDataset.stats(datasetId)) as DatasetStats;
  },
  getDatasetCell(datasetId: number, row: number, col: number): CellValue | null {
    return JSON.parse(NavidogDataset.getCell(datasetId, row, col)) as CellValue | null;
  },
  getDatasetCellDetail(datasetId: number, row: number, col: number): DatasetCellDetail | null {
    return JSON.parse(
      NavidogDataset.getCellDetail(datasetId, row, col),
    ) as DatasetCellDetail | null;
  },
  getDatasetRowSnapshot(datasetId: number, row: number): DatasetRowSnapshot | null {
    return JSON.parse(
      NavidogDataset.getRowSnapshot(datasetId, row),
    ) as DatasetRowSnapshot | null;
  },
  setDatasetCell(datasetId: number, row: number, col: number, value: CellValue): DatasetStats {
    return JSON.parse(
      NavidogDataset.setCell(datasetId, row, col, JSON.stringify(value)),
    ) as DatasetStats;
  },
  setDatasetCellInput(datasetId: number, row: number, col: number, text: string): DatasetStats {
    return JSON.parse(NavidogDataset.setCellInput(datasetId, row, col, text)) as DatasetStats;
  },
  addDatasetRow(datasetId: number): DatasetStats {
    return JSON.parse(NavidogDataset.addRow(datasetId)) as DatasetStats;
  },
  duplicateDatasetRow(datasetId: number, row: number): DatasetStats {
    return JSON.parse(NavidogDataset.duplicateRow(datasetId, row)) as DatasetStats;
  },
  deleteDatasetRows(datasetId: number, rows: number[], toggle = false): DatasetStats {
    return JSON.parse(NavidogDataset.deleteRows(datasetId, rows, toggle)) as DatasetStats;
  },
  discardDatasetChanges(datasetId: number): DatasetStats {
    return JSON.parse(NavidogDataset.discardChanges(datasetId)) as DatasetStats;
  },
  pasteDatasetTsv(
    datasetId: number,
    text: string,
    anchorRow: number,
    anchorCol: number,
    displayToOrig: number[],
    treatNullLiteral = true,
  ): DatasetStats {
    return JSON.parse(
      NavidogDataset.pasteTsv(
        datasetId,
        text,
        anchorRow,
        anchorCol,
        displayToOrig,
        treatNullLiteral,
      ),
    ) as DatasetStats;
  },
  formatDatasetSelection(
    datasetId: number,
    format: "tsv" | "csv" | "json" | "insert",
    rows: number[],
    cols: number[],
    dialect: Dialect,
    table: string,
  ): string {
    return NavidogDataset.formatSelection(datasetId, format, rows, cols, dialect, table);
  },
  async executeSql(
    connectionId: string,
    sql: string,
    database?: string | null,
  ): Promise<QueryExecution> {
    return JSON.parse(
      await NavidogDb.executeSql(connectionId, database ?? null, sql),
    ) as QueryExecution;
  },
  async explainSql(
    connectionId: string,
    sql: string,
    database?: string | null,
  ): Promise<QueryResultSet> {
    return JSON.parse(
      await NavidogDb.explainSql(connectionId, database ?? null, sql),
    ) as QueryResultSet;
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
  async maintainTable(
    connectionId: string,
    table: string,
    action: MaintenanceAction,
    database?: string | null,
    schema?: string | null,
  ): Promise<MaintenanceOutput> {
    return JSON.parse(
      await NavidogDb.maintainTable(
        connectionId,
        database ?? null,
        schema ?? null,
        table,
        action,
      ),
    ) as MaintenanceOutput;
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
    return NavidogDb.dropObject(
      connectionId,
      database ?? null,
      schema ?? null,
      kind,
      name,
    );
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
    return NavidogDb.truncateTable(
      connectionId,
      database ?? null,
      schema ?? null,
      table,
    );
  },
  emptyTable(
    connectionId: string,
    table: string,
    database?: string | null,
    schema?: string | null,
  ): Promise<void> {
    return NavidogDb.emptyTable(
      connectionId,
      database ?? null,
      schema ?? null,
      table,
    );
  },

  splitStatements(dialect: Dialect, sql: string): SqlStatement[] {
    return JSON.parse(NavidogSql.splitStatements(dialect, sql)) as SqlStatement[];
  },
  statementAtOffset(dialect: Dialect, sql: string, offset: number): SqlStatement | null {
    return JSON.parse(
      NavidogSql.statementAtOffset(dialect, sql, offset),
    ) as SqlStatement | null;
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
    return JSON.parse(
      NavidogSql.complete(dialect, sql, offset, JSON.stringify({ tables })),
    ) as CompletionItem[];
  },
  classifySqlRisk(dialect: Dialect, sql: string): SqlRiskClassification {
    return JSON.parse(NavidogSql.classifyRisk(dialect, sql)) as SqlRiskClassification;
  },

  // --- AI Assistant ---
  listAiProfiles(): AiProfile[] {
    return JSON.parse(NavidogAi.listProfiles()) as AiProfile[];
  },
  saveAiProfile(
    profile: AiProfile,
    apiKey?: string | null,
    clearApiKey = false,
  ): AiProfile[] {
    return JSON.parse(
      NavidogAi.saveProfile(JSON.stringify(profile), apiKey ?? null, clearApiKey),
    ) as AiProfile[];
  },
  deleteAiProfile(id: string): AiProfile[] {
    return JSON.parse(NavidogAi.deleteProfile(id)) as AiProfile[];
  },
  getAiSettings(): AiSettingsConfig {
    return JSON.parse(NavidogAi.getSettings()) as AiSettingsConfig;
  },
  saveAiSettings(settings: AiSettingsConfig): void {
    NavidogAi.saveSettings(JSON.stringify(settings));
  },
  async testAiProfile(
    profile: AiProfile,
    apiKeyOverride?: string | null,
  ): Promise<AiTestResult> {
    const raw = await NavidogAi.testProfile(
      JSON.stringify(profile),
      apiKeyOverride ?? null,
    );
    return JSON.parse(raw) as AiTestResult;
  },
  async fetchAiModels(
    profile: AiProfile,
    apiKeyOverride?: string | null,
  ): Promise<string[]> {
    const raw = await NavidogAi.fetchModels(
      JSON.stringify(profile),
      apiKeyOverride ?? null,
    );
    return JSON.parse(raw) as string[];
  },
  listAiConversations(connectionId: string): AiConversationSummary[] {
    return JSON.parse(NavidogAi.listConversations(connectionId)) as AiConversationSummary[];
  },
  loadAiConversation(id: string): AiConversation | null {
    return JSON.parse(NavidogAi.loadConversation(id)) as AiConversation | null;
  },
  deleteAiConversation(id: string): void {
    NavidogAi.deleteConversation(id);
  },
  clearAiConversations(connectionId: string): void {
    NavidogAi.clearConversations(connectionId);
  },
  async runAiTurn(
    runId: string,
    request: AiTurnRequest,
    onEvent: (event: AiStreamEvent) => void,
  ): Promise<void> {
    await NavidogAi.runTurn(runId, JSON.stringify(request), (eventJson: string) => {
      try {
        onEvent(JSON.parse(eventJson) as AiStreamEvent);
      } catch {
        // Ignore malformed event payloads.
      }
    });
  },
  cancelAiTurn(runId: string): void {
    NavidogAi.cancelTurn(runId);
  },
  resolveAiApproval(approvalId: string, approved: boolean): void {
    NavidogAi.resolveApproval(approvalId, approved);
  },

  diffTable(before: TableMetadata | null, after: TableDraft): SchemaDiffPlan {
    return JSON.parse(
      NavidogSchema.diffTable(
        before ? JSON.stringify(before) : null,
        JSON.stringify(after),
      ),
    ) as SchemaDiffPlan;
  },
  async applyTableDraft(
    connectionId: string,
    before: TableMetadata | null,
    after: TableDraft,
    database?: string | null,
  ): Promise<SchemaDiffPlan> {
    const raw = await NavidogSchema.applyTableDraft(
      connectionId,
      database ?? null,
      before ? JSON.stringify(before) : null,
      JSON.stringify(after),
    );
    return JSON.parse(raw) as SchemaDiffPlan;
  },
};
