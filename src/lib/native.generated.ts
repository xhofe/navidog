// This file is auto-generated from Rust types via `ts-rs`. Do not edit manually.
// Regenerate with:
//   UPDATE_NATIVE_TS=1 cargo test -p navidog-native native_ts_bindings_are_up_to_date

export type Dialect = "mysql" | "mariadb" | "postgres" | "sqlite";

export type AiConnectionPolicy = "full" | "metadata-only" | "disabled";

export type SslMode = "disable" | "prefer" | "require" | "verify-ca" | "verify-full";

export type SshAuthMethod = "password" | "privateKey";

export type SslConfig = { enabled: boolean, mode: SslMode, caCertPath?: string | null, clientCertPath?: string | null, clientKeyPath?: string | null, };

export type SshConfig = { enabled: boolean, host: string, port: number, username: string, authMethod: SshAuthMethod, privateKeyPath?: string | null, saveSecret: boolean, };

export type ConnectionConfig = { id: string, name: string, dialect: Dialect, groupId?: string | null, color?: string | null, host: string, port: number, username: string, database?: string | null, sqlitePath?: string | null, savePassword: boolean, connectTimeoutSecs: number, readTimeoutSecs: number, charset?: string | null, extraParams: Record<string, string>, ssl: SslConfig, ssh: SshConfig, notes?: string | null, aiPolicy?: AiConnectionPolicy, aiRules?: string | null, };

export type ConnectionGroup = { id: string, name: string, parentId?: string | null, collapsed?: boolean, };

export type SqlSnippet = { id: string, title: string, dialect?: Dialect | null, tags: Array<string>, body: string, };

export type AppDataStore = { groups: Array<ConnectionGroup>, connections: Array<ConnectionConfig>, snippets: Array<SqlSnippet>, };

export type SqlHistoryEntry = { id: string, connectionId: string, connectionName: string, database?: string | null, dialect: Dialect, sql: string, executedAt: string, elapsedMs: number, rowsAffected: number | null, error?: string | null, };

export type VaultStatus = { 
/**
 * `"machine"` (single OS keychain key) or `"master"` (user master password).
 */
mode: "machine" | "master", 
/**
 * True when in `"master"` mode and the master password has not yet been entered this session.
 */
locked: boolean, 
/**
 * Number of encrypted secret entries currently stored.
 */
secretCount: number, };

export type ConnectionStatusResult = { ok: boolean, version: string, latencyMs: number, dialect: Dialect, };

export type ParsedUriResult = { config: ConnectionConfig, password?: string | null, };

export type SavedQueryFile = { name: string, size: number, modifiedAtMs: number | null, path: string, };

export type ObjectKind = "table" | "view" | "function" | "procedure" | "trigger" | "event";

export type MaintenanceAction = "analyze" | "optimize" | "check" | "repair" | "vacuum" | "reindex" | "integrityCheck";

export type CellValue = { "type": "null" } | { "type": "bool", "value": boolean } | { "type": "int", "value": number } | { "type": "uint", "value": number } | { "type": "float", "value": number } | { "type": "text", "value": string } | { "type": "bytes", "value": Array<number> } | { "type": "json", "value": string };

export type DatabaseInfo = { name: string, charset?: string | null, collation?: string | null, };

export type SchemaInfo = { name: string, owner?: string | null, };

export type ObjectSummary = { name: string, kind: ObjectKind, schema?: string | null, rowCount: number | null, dataLength: number | null, engine?: string | null, comment?: string | null, updatedAt?: string | null, 
/**
 * Argument list without parentheses (`integer, text`). Set for routines so
 * overloads can be told apart. Absent for tables and the other kinds.
 */
identityArgs?: string | null, };

export type ColumnInfo = { name: string, dataType: string, nullable: boolean, primaryKey: boolean, autoIncrement: boolean, defaultValue?: string | null, comment?: string | null, ordinal: number, };

export type IndexInfo = { name: string, columns: Array<string>, unique: boolean, primary: boolean, method?: string | null, };

export type ForeignKeyInfo = { name: string, columns: Array<string>, refSchema?: string | null, refTable: string, refColumns: Array<string>, onUpdate?: string | null, onDelete?: string | null, };

export type CheckConstraintInfo = { name: string, expression: string, };

export type TriggerInfo = { name: string, timing: string, event: string, body: string, };

export type TableMetadata = { dialect: Dialect, database?: string | null, schema?: string | null, name: string, engine?: string | null, charset?: string | null, collation?: string | null, comment?: string | null, columns: Array<ColumnInfo>, indexes: Array<IndexInfo>, foreignKeys: Array<ForeignKeyInfo>, checks: Array<CheckConstraintInfo>, triggers: Array<TriggerInfo>, };

export type SortDirection = "asc" | "desc";

export type SortSpec = { column: string, direction: SortDirection, };

export type FilterOperator = "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "contains" | "startsWith" | "endsWith" | "isNull" | "isNotNull" | "in";

export type FilterCondition = { column: string, operator: FilterOperator, value?: string | null, };

export type FilterCombinator = "and" | "or";

export type TableReadRequest = { database?: string | null, schema?: string | null, table: string, page: number, pageSize: number, rawWhere?: string | null, filters: Array<FilterCondition>, filterCombinator: FilterCombinator, sorts: Array<SortSpec>, };

export type ResultColumn = { name: string, dataType: string, primaryKey: boolean, foreignKey: boolean, nullable: boolean, comment?: string | null, };

export type PageResult = { datasetId: number, columns: Array<ResultColumn>, rowCount: number, totalRows: number | null, elapsedMs: number, executedSql: string, };

export type DatasetStats = { rev: number, rowCount: number, baseRowCount: number, pendingChanges: number, deletedCount: number, insertedCount: number, dirtyCellCount: number, };

export type DatasetCellDetail = { kind: "null" | "bool" | "int" | "uint" | "float" | "text" | "json" | "bytes", text: string, bytes?: Array<number>, };

export type DatasetRowSnapshot = { rowIndex: number, values: Array<CellValue>, 
/**
 * Exact edit text for each cell. Integers stay decimal strings so the
 * inspector does not round them through JavaScript numbers.
 */
texts: Array<string>, originalValues?: Array<CellValue> | null, dirtyColumns: Array<number>, deleted: boolean, };

export type RowChange = { "kind": "insert", values: Record<string, CellValue>, } | { "kind": "update", key: Record<string, CellValue>, changes: Record<string, CellValue>, } | { "kind": "delete", key: Record<string, CellValue>, };

export type QueryResultSet = { datasetId: number | null, statement: string, columns: Array<ResultColumn>, rowCount: number, affectedRows: number, elapsedMs: number, message: string, editableTable?: string | null, editableSchema?: string | null, };

export type QueryExecution = { results: Array<QueryResultSet>, totalElapsedMs: number, };

export type MaintenanceOutput = { action: MaintenanceAction, sql: string, succeeded: boolean, lines: Array<string>, elapsedMs: number, };

export type SqlStatement = { text: string, start: number, end: number, };

export type CompletionKind = "table" | "column" | "keyword" | "function";

export type CompletionItem = { label: string, insertText: string, kind: CompletionKind, detail?: string | null, };

export type SqlRiskLevel = "read-only" | "dml-write" | "ddl" | "destructive";

export type SqlRiskClassification = { level: SqlRiskLevel, statementCount: number, reason: string, };

export type ColumnDraft = { 
/**
 * Original column name when modifying an existing table (tracks renames).
 */
originalName?: string | null, name: string, dataType: string, nullable: boolean, primaryKey: boolean, autoIncrement: boolean, defaultValue?: string | null, comment?: string | null, };

export type TableDraft = { dialect: Dialect, database?: string | null, schema?: string | null, name: string, engine?: string | null, charset?: string | null, collation?: string | null, comment?: string | null, columns: Array<ColumnDraft>, indexes: Array<IndexInfo>, foreignKeys: Array<ForeignKeyInfo>, checks: Array<CheckConstraintInfo>, triggers: Array<TriggerInfo>, };

export type SchemaDiffPlan = { statements: Array<string>, requiresRebuild: boolean, warnings: Array<string>, };

export type AiProviderKind = "openai" | "anthropic" | "gemini" | "deepseek" | "openrouter" | "ollama" | "openai-compatible";

export type AiMode = "ask" | "agent";

export type AiApprovalMode = "approve-all" | "read-auto" | "auto-approve" | "full-access";

export type AiProfile = { id: string, name: string, provider: AiProviderKind, baseUrl?: string | null, 
/**
 * One or more configured models available under this provider profile.
 */
models: Array<string>, hasApiKey: boolean, };

export type AiSettingsConfig = { activeProfileId?: string | null, activeModel?: string | null, defaultMode: AiMode, approvalMode: AiApprovalMode, maxSchemaTables: number, maxAgentSteps: number, };

export type AiChatRole = "user" | "assistant";

export type AiToolCallRecord = { id: string, name: string, arguments: Record<string, unknown>, output?: string | null, error?: string | null, riskLevel?: string | null, approved?: boolean | null, };

export type AiReasoningStep = { "type": "reasoning", text: string, } | { "type": "toolCall", call: AiToolCallRecord, } | { "type": "text", text: string, };

export type AiUsage = { promptTokens?: number | null, completionTokens?: number | null, totalTokens?: number | null, };

export type AiChatMessage = { id: string, role: AiChatRole, content: string, 
/**
 * Ordered reasoning segments interleaved with tool invocations produced during this turn.
 */
steps: Array<AiReasoningStep>, mentions: Array<string>, usage?: AiUsage | null, createdAt: string, };

export type AiConversation = { id: string, title: string, connectionId: string, database?: string | null, schema?: string | null, mode: AiMode, createdAt: string, updatedAt: string, messages: Array<AiChatMessage>, };

export type AiConversationSummary = { id: string, title: string, connectionId: string, database?: string | null, schema?: string | null, mode: AiMode, messageCount: number, updatedAt: string, };

export type AiMentionInput = { 
/**
 * `"table"`, `"view"`, or `"query"`.
 */
kind: "table" | "view" | "query", label: string, schema?: string | null, sql?: string | null, };

export type AiTurnRequest = { conversationId?: string | null, profileId?: string | null, modelOverride?: string | null, mode: AiMode, approvalMode: AiApprovalMode, prompt: string, mentions: Array<AiMentionInput>, connectionId?: string | null, database?: string | null, schema?: string | null, activeSql?: string | null, lastError?: string | null, 
/**
 * True when continuing after a `StepLimitReached` pause without adding a new user message.
 */
continueTurn?: boolean, };

export type AiTestResult = { ok: boolean, message: string, latencyMs: number, };

export type AiStreamEvent = { "type": "conversationStarted", conversationId: string, title: string, } | { "type": "textDelta", delta: string, } | { "type": "reasoningDelta", delta: string, } | { "type": "toolStart", callId: string, name: string, arguments: Record<string, unknown>, riskLevel?: SqlRiskLevel | null, } | { "type": "approvalRequired", approvalId: string, callId: string, toolName: string, sql: string, riskLevel: SqlRiskLevel, riskReason: string, connectionId: string, database?: string | null, } | { "type": "toolResult", callId: string, name: string, output?: string | null, error?: string | null, approved?: boolean | null, } | { "type": "stepLimitReached", conversationId: string, stepsUsed: number, } | { "type": "usage", usage: AiUsage, } | { "type": "done", conversationId: string, cancelled: boolean, } | { "type": "error", code: string, message: string, };
