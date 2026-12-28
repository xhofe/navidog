# Phase 5 技术方案：数据导入 / 导出向导（Data Import / Export Wizard）

> 状态：方案设计（未实施代码）  
> 适用范围：Navidog Desktop（NSH + Rust Workspace），覆盖 SQLite / MySQL / MariaDB / PostgreSQL 关系型数据源（Redis 键导出不在本向导范围）。

---

## 1. 现状盘点与可行性评估

### 1.1 已有可复用能力

| 层级 | 现有模块 / 文件 | 现状与可复用点 | 局限性（为何不能直接满足向导需求） |
| --- | --- | --- | --- |
| **Rust 核心类型 & SQL 辅助** | `crates/navidog-db` (`types.rs`, `sql_helpers.rs`) | `CellValue`、`TableMetadata`、`ColumnInfo`、`TableReadRequest`、`FilterCondition`、`SortSpec`、`quote_ident` / `quote_table` / `format_cell_sql` / `build_where_clause` / `build_order_by` 已完备。 | 缺少面向大表导入的批量 `INSERT / UPSERT` SQL 构建器与类型强转规则。 |
| **Rust 内存数据集** | `crates/navidog-db/src/dataset.rs` | `GridDataset::format_selection` 已支持 `tsv` / `tsv_export` / `csv` / `json` / `insert`（SQL）与 `cell_lossless_text`、`parse_cell_from_input`。 | 设计目标是**分页可视网格（内存全量持有 `Vec<Vec<CellValue>>`）**；直接复用会导致百万行导入/导出 OOM，且不提供流式输出与 Excel 支持。 |
| **Schema / DDL 模型** | `crates/navidog-schema/src/lib.rs` | `TableDraft`、`ColumnDraft`、`build_create_table_sql` 可按方言生成带主键/约束/注释的建表语句。 | 导入向导的“自动建表”可直接构造 `TableDraft` 复用 `build_create_table_sql` + `Session::execute_sql`，无需重复写三方言 DDL 生成器。 |
| **SQL 词法拆分** | `crates/navidog-sql/src/lib.rs` | `split_statements(dialect, sql)` 可按方言准确切分注释、字符串、美元引号、存储过程分隔符。 | 当前仅支持内存 `&str`，导入超大 `.sql` 文件时需要按块增量切分或流式读取。 |
| **数据库驱动** | `navidog-sqlite` (`rusqlite`), `navidog-mysql` (`mysql_async`), `navidog-postgres` (`tokio-postgres`) | `Session` trait 已统一 `describe_table`、`execute_sql`、`begin_tx`/`commit_tx`/`rollback_tx`；`MySqlSession` 内部已使用 `query_iter`。 | `Session` 暂无**流式行游标（Row Stream）**和**批量写入（Batch Insert / Prepared）**方法；`read_page` / `execute_sql` 均一次性收集 `Vec<Vec<CellValue>>`；`PostgresSession::read_page` 使用 `simple_query` 一次拉取全部结果消息。 |
| **NSH Native Bridge** | `ext/navidog-native/src/lib.rs` | 已验证 `Callback<T>` (`on_event.post(ev)`) + `tokio::sync::mpsc::unbounded_channel` + `tokio_util::sync::CancellationToken` 流式推送与取消模式（见 `NavidogAi::run_turn`、`NavidogRedis::start_monitor`）；已依赖 `zip = "9.10.1"`。 | 尚无文件流式任务注册表与 `NavidogTransfer` native 模块。 |
| **桌面文件弹窗** | `nsh/desktop` (`FileDialog`) | 已在 `TableViewer.tsx` 使用 `FileDialog.saveFile`；`.nsh/types/nsh/desktop.d.ts` 已提供 `openFile`、`openFiles`、`openFolder`、`saveFile`、`revealPath`、`openPath`。 | 选择文件后目前由 JS `fs/promises::writeFile` 整块写盘，大文件必须下沉到 Rust 原生异步 I/O 读写。 |
| **前端导出入口与组件** | `src/features/table-viewer/TableViewer.tsx`, `src/features/connections/ConnectionDialog.tsx`, `src/components/` | `TableViewer` 已有“导出当前页”菜单；`ConnectionDialog` 已实现 `<Window kind="normal">`（非阻塞独立窗口）+ `<ModalDialog>` fallback 的多步向导范式；`DataGrid` / `CodeEditor` / `Select` / `Tabs` / `Switch` / `Spinner` 可直接复用。 | 缺 `ProgressBar` 封装（`nsh/base` 有 `Progress` 但 `src/components/` 未封装）、缺字段映射/步骤条组件、缺 `QueryResultEditor` 与 `NavigatorTree`/`ObjectListView` 的导入导出入口。 |

### 1.2 总体可行性结论

**高度可行，且与现有架构高度契合。**  
关键架构决策是：**将大文件解析、编码转换、类型校验、流式写库/写盘全部放在 Rust 后端新 crate（`crates/navidog-transfer`）中执行**，前端 TSX 只负责向导配置、预览渲染（50 行以内样本）、接收节流后的 `TransferProgressEvent` 进度回调以及触发取消/错误报告打开。这样可以彻底规避 NSH QuickJS 跨边界大量行数据序列化开销与内存膨胀。

---

## 2. 交互设计图（Mermaid 流程图）

图例约定：
- `[现有]`：直接复用或扩展现有组件/API。
- `[新增]`：本方案需要新建的组件/模块/Native 命令。

### 2.1 数据导出向导（Export Wizard）交互流程

```mermaid
flowchart TD
    subgraph Entry["入口触发层"]
        E1["NavigatorTree 右键菜单\n库 / Schema / 表 / 视图\n[现有: navigatorContextMenu.ts]"]
        E2["ObjectListView 工具栏与右键菜单\n单表 / 多选表\n[现有: ObjectListView.tsx / objectContextMenu.ts]"]
        E3["TableViewer 导出按钮\n导出当前筛选结果 / 全表\n[现有: TableViewer.tsx]"]
        E4["QueryResultEditor 结果工具栏\n导出查询结果或当前 SQL\n[现有: QueryResultEditor.tsx]"]
        E5["CommandPalettes Cmd+K / 菜单栏\n[现有: CommandPalettes.tsx / shortcuts.ts]"]
    end

    Entry --> OpenWin["打开 ExportWizardWindow\n独立原生 Window 或 ModalDialog fallback\n[新增: TransferWizardWindow.tsx]\n[现有: workspace.ts / Dialog.tsx]"]

    OpenWin --> S1["Step 1: 数据源与范围\n- 单表 / 视图 / 多表批量 / 自定义 SQL\n- 若来自 TableViewer: 可勾选继承当前 WHERE 与 ORDER BY\n- 若来自 QueryResultEditor: 可选当前结果集快照或重跑 SQL 流式全量\n[新增: ExportSourceStep.tsx]\n[现有: CodeEditor.tsx / connections.ts]"]

    S1 --> S2["Step 2: 格式与目标路径\n- 格式选择: CSV / TSV / JSON / NDJSON / SQL / Excel .xlsx\n- 单目标文件: FileDialog.saveFile\n- 多表批量导出: FileDialog.openFolder\n[新增: ExportFormatTargetStep.tsx]\n[现有: nsh/desktop FileDialog]"]

    S2 --> S3["Step 3: 字段筛选与格式选项\n- 勾选导出列与调整顺序\n- CSV/TSV: 分隔符 / 引号 / 表头 / UTF-8 BOM / 换行符\n- JSON: 数组缩进 vs NDJSON\n- SQL: 含 CREATE TABLE / DROP IF EXISTS / 批量 VALUES 行数\n- Excel: Sheet 名 / 冻结首行 / 保留数字与布尔原生类型\n- 通用: NULL 显示文本 / 日期时间格式\n[新增: ExportOptionsStep.tsx]\n[现有: Select.tsx / Switch.tsx / Input.tsx]"]

    S3 --> S4["Step 4: 样本预览\n- 后端仅拉取前 50 行样本生成预览文本或表格\n- SQL / CSV / JSON 复用 CodeEditor 只读预览\n- Excel 预览列结构与前 50 行单元格\n[新增: ExportPreviewStep.tsx]\n[现有: CodeEditor.tsx / DataGrid.tsx / NavidogTransfer.previewExport]"]

    S4 -->|返回调整| S3
    S4 -->|开始导出| S5["Step 5: 流式进度执行\n- 调用 NavidogTransfer.startExport(taskId, spec, onEvent)\n- 独立进度块展示 ProgressBar + 已导出行数 / 速率 / 耗时\n- 多表模式显示当前表名与总进度\n- 点击取消触发 cancelTransfer(taskId)\n[新增: TransferProgressStep.tsx / ProgressBar.tsx]\n[现有: Spinner.tsx]"]

    S5 -->|用户取消| CancelState["已取消状态\n- 清理或保留已写出的不完整文件提示\n- 允许返回选项重设或关闭\n[新增: TransferResultStep.tsx]"]
    S5 -->|发生 I/O 或 SQL 错误| ErrState["导出失败结果页\n- ErrorBanner + CopyErrorButton\n- 展示已写入行数与错误原因\n- 支持重试或返回修改\n[新增: TransferResultStep.tsx]\n[现有: Badge.tsx ErrorBanner / CopyErrorButton]"]
    S5 -->|全部完成| DoneState["导出成功结果页\n- 总行数 / 文件大小 / 耗时摘要\n- 在 Finder 中显示 revealPath / 打开文件 openPath\n[新增: TransferResultStep.tsx]\n[现有: nsh/desktop revealPath / openPath]"]
```

### 2.2 数据导入向导（Import Wizard）交互流程

```mermaid
flowchart TD
    subgraph ImpEntry["入口触发层"]
        I1["NavigatorTree 右键菜单\n库 / Schema / 指定表\n[现有: navigatorContextMenu.ts]"]
        I2["ObjectListView 工具栏与右键菜单\n导入到新表或当前选中表\n[现有: ObjectListView.tsx / objectContextMenu.ts]"]
        I3["TableViewer 顶部栏快捷入口\n导入到当前表\n[现有: TableViewer.tsx]"]
        I4["CommandPalettes Cmd+K / 菜单栏\n[现有: CommandPalettes.tsx / shortcuts.ts]"]
    end

    ImpEntry --> OpenImp["打开 ImportWizardWindow\n独立原生 Window 或 ModalDialog fallback\n[新增: TransferWizardWindow.tsx]\n[现有: workspace.ts / Dialog.tsx]"]

    OpenImp --> IS1["Step 1: 选择源文件与格式识别\n- FileDialog.openFile 支持 csv / tsv / json / ndjson / sql / xlsx\n- 调用 NavidogTransfer.inspectImportFile 探测:\n  编码 UTF-8/GBK/UTF-16、分隔符、表头行、Excel Sheet 列表\n- 预览原始样本前 50 行\n[新增: ImportSourceStep.tsx / NavidogTransfer.inspectImportFile]\n[现有: nsh/desktop FileDialog / Select.tsx]"]

    IS1 --> IS2{"目标导入路径分支"}
    IS2 -->|SQL 脚本 .sql| SqlPath["SQL 导入模式\n- 选择目标连接与数据库\n- 事务包装 / 遇错继续或中止\n- 直接进入预览与流式执行\n[新增: ImportSqlOptionsStep.tsx]"]
    IS2 -->|结构化数据 CSV/JSON/Excel| IS2B["Step 2: 目标表选择与建表\n- 选择目标连接 / 库 / Schema\n- 模式 A: 导入到已有表 describeTable\n- 模式 B: 新建表 -> 由样本推断 ColumnDraft\n  并可编辑列名/类型/可空/主键\n[新增: ImportTargetStep.tsx]\n[现有: navidog-schema TableDraft / NavidogDb.describeTable]"]

    IS2B --> IS3["Step 3: 字段映射与类型转换\n- 源字段 <-> 目标列 自动匹配 按名称忽略大小写\n- 手动下拉调整映射 / 跳过列 / 常量或默认值\n- 指定逻辑主键用于 Upsert 冲突键\n- 配置空值串 / 日期解析格式 / 布尔真值表\n[新增: ImportMappingStep.tsx]\n[现有: Select.tsx / Switch.tsx]"]

    IS3 --> IS4["Step 4: 导入选项与冲突策略\n- 写入模式: Append / Upsert / InsertIgnore / Replace / 清空后导入\n- 事务策略: 单事务全量回滚 vs 分批提交 batchSize 500~2000\n- 错误行策略: 立即中止 / 跳过并导出错误报告 / 超过 N 行中止\n[新增: ImportOptionsStep.tsx]\n[现有: Select.tsx / Input.tsx]"]

    IS4 --> IS5["Step 5: 映射结果与类型校验预览\n- 后端对前 50 行执行干跑 Dry-Run 解析与类型强转\n- 高亮显示解析警告 截断/类型转换失败\n- 如为新建表同时展示 CREATE TABLE DDL 预览\n[新增: ImportPreviewStep.tsx / NavidogTransfer.previewImport]\n[现有: CodeEditor.tsx / Badge.tsx]"]

    SqlPath --> IS6
    IS5 -->|返回调整| IS3
    IS5 -->|开始导入| IS6["Step 6: 流式进度执行\n- 调用 NavidogTransfer.startImport(taskId, spec, onEvent)\n- 独立进度块展示 ProgressBar + 已处理/成功/跳过/错误行 + 速率\n- 点击取消触发 cancelTransfer(taskId) 并回滚当前未提交事务\n[新增: TransferProgressStep.tsx / ProgressBar.tsx]"]

    IS6 -->|全部成功或部分跳过完成| IS7Done["导入完成结果页\n- 总读取 / 成功写入 / 冲突更新 / 跳过错误行统计\n- 若存在错误行: 生成 .errors.csv 并提供打开/查看前 100 条错误明细\n- 刷新目标表元数据并支持一键打开 TableViewer\n[新增: TransferResultStep.tsx]\n[现有: connections.ts openTableTab / refreshAllObjects]"]
    IS6 -->|中止或严重失败| IS7Fail["导入失败/回滚结果页\n- 明确标注已提交批次数 vs 已回滚范围\n- 展示错误原因 ErrorBanner 与错误行明细\n- 支持下载错误报告或返回修改映射\n[新增: TransferResultStep.tsx]\n[现有: ErrorBanner / CopyErrorButton]"]
```

---

## 3. 技术架构与关键设计

### 3.1 模块划分：复用与新增清单

#### A. Rust 后端 Crates 分层（保持纯 Rust 无 UI 耦合）

1. **新增独立核心 crate：`crates/navidog-transfer`**
   - 职责：导入/导出任务的纯业务逻辑、格式流式编解码（CSV/TSV、JSON/NDJSON、SQL、Excel）、源数据探测与类型推断、字段映射与强转、分批写入调度、错误行收集与报告写出。
   - 依赖：`navidog-core`（`Dialect`）、`navidog-db`（`Session`、`CellValue`、`TableMetadata`、`sql_helpers`）、`navidog-schema`（`TableDraft`、`build_create_table_sql`）、`navidog-sql`（`split_statements`）、`csv`、`serde_json`、`tokio`、`tokio-util`。
   - **Excel 读写依赖选型**：
     - 读取 `.xlsx` / `.xls` / `.ods`：引入 `calamine`（纯 Rust，支持按 Sheet 读取，配合 `sheets` 列表枚举和流式行迭代器，零外部 C 依赖）。
     - 写入 `.xlsx`：优先引入 `rust_xlsxwriter`（支持 `Workbook::new` + `Worksheet::set_constant_memory(true)` 常量内存模式写大文件，避免整表驻留内存），或轻量级基于现有 `zip` crate 手写流式 OOXML `sheet1.xml` writer（若希望控制二进制体积与零新增 C/复杂依赖；综合开发效率与类型/样式/冻结首行/日期格式可靠性，推荐 `rust_xlsxwriter` 并开启最小 feature）。
   - **编码探测与转码**：引入 `encoding_rs`（支持 UTF-8 / UTF-16LE/BE / GB18030 / Shift_JIS 等常见编码，按流式 chunk 解码）。
   - `nsh` feature：遵循 `AGENTS.md` 约定，对暴露给前端的 DTO 派生 `#[cfg_attr(feature = "nsh", derive(nsh_core::prelude::JsObject / PropEnum))]`，保持 `navidog-transfer` 默认零 UI 耦合。

2. **扩展 `crates/navidog-db`（`Session` trait 与 `sql_helpers`）**
   - 在 `traits.rs` 中为 `Session` 增加默认可覆盖方法（不破坏已有 mock/其他实现）：
     - `async fn stream_query(&self, database: Option<&str>, sql: &str, batch_size: usize, tx: mpsc::Sender<Result<QueryStreamChunk>>) -> Result<()>`
       - `QueryStreamHeader { columns: Vec<ResultColumn> }` + `QueryStreamChunk::Rows(Vec<Vec<CellValue>>)`。
       - 通过有界 `mpsc::Sender`（容量建议 `4..8` 个 chunk，每个 chunk `500..1000` 行）实现天然背压（backpressure）：如果磁盘写入慢，数据库读流自动暂停，内存封顶在 `O(batch_size * 8)`。
     - `async fn execute_batch_statements(&self, database: Option<&str>, statements: &[String], transactional: bool) -> Result<u64>` 或参数化批量写入 `async fn insert_batch(&self, req: &BatchWriteRequest) -> Result<BatchWriteOutcome>`（含方言级 `INSERT` / `UPSERT` / `INSERT IGNORE` / `REPLACE` 支持）。
   - **各驱动实现流式读与批量写策略**：
     - **`navidog-sqlite` (`rusqlite`)**：在 `spawn_blocking` 中通过 `stmt.query([])` 迭代 `rows.next()`，每满 `batch_size` 行 `blocking_send` 到 Tokio channel；写入使用 `conn.transaction()` + `prepare_cached` 参数化绑定循环执行，吞吐量比逐条 `execute_batch` 高 10x+。
     - **`navidog-mysql` (`mysql_async`)**：`guard.conn_mut().query_iter(&sql)` 返回 `QueryResult` 后通过 `.stream::<mysql_async::Row>()` 逐行流式消费（而非现有的 `.collect().await` 全量拉取），凑满一个 chunk 即发出；写入使用多行 `VALUES (...), (...), ...`（控制单包大小 < `max_allowed_packet` 的安全阈值如 4 MiB 或每批 500 行）+ `INSERT IGNORE` / `ON DUPLICATE KEY UPDATE` / `REPLACE INTO`。
     - **`navidog-postgres` (`tokio-postgres`)**：现行 `read_page` 用 `simple_query` 一次拉取全部消息，流式导出时改用 `client.query_raw(&sql, empty_params)` 获取 `RowStream`（`futures_util::StreamExt`），按 chunk 转发（注意类型解析与 `PgRow` 映射到 `CellValue`）；写入优先使用多行参数化 `INSERT ... VALUES ($1, $2), ... ON CONFLICT (...) DO UPDATE/NOTHING`，当为纯 Append 且无复杂冲突策略时，预留 `COPY ... FROM STDIN` 加速通道（后续优化项）。
     - **连接池与长事务保护**：导出期间建议显式 `READ ONLY`（PG/MySQL 可选）或从池中借用独立连接，避免阻塞交互式 `TableViewer` 查询；导入单事务模式需保护连接不被 LRU 逐出（复用现有 `PgClientPool` 的 `protected_dbs` / `MySqlSession::pinned_tx_conn` 机制）。

3. **扩展 `ext/navidog-native`**
   - 新增模块 `ext/navidog-native/src/transfer_bridge.rs` 暴露 `NavidogTransfer` NSH module（注册在 `native()` 中）。
   - 接口设计（完全对齐 `NavidogAi` 的 `run_turn` / `cancel_turn` 模式）：
     - `inspect_import_file(path: String, sample_rows: u32) -> Promise<ImportFileInspection>`：探测编码、格式、分隔符、Sheet 列表、列名与前 N 行样本及推断类型。
     - `preview_export(connection_id: String, spec: ExportSpec) -> Promise<ExportPreviewResult>`：拉取前 50 行生成预览文本或预览网格，不写目标文件。
     - `preview_import(connection_id: String, spec: ImportSpec) -> Promise<ImportPreviewResult>`：读取前 50 行执行字段映射与类型强转校验，返回校验警告与可选 `CREATE TABLE` DDL。
     - `start_export(task_id: String, spec: ExportSpec, #[args(event)] on_event: Callback<TransferEvent>) -> Promise<TransferSummary>`：在 `background(...)` 启动流式导出并注册 `CancellationToken`。
     - `start_import(task_id: String, spec: ImportSpec, #[args(event)] on_event: Callback<TransferEvent>) -> Promise<TransferSummary>`：在 `background(...)` 启动流式导入并注册 `CancellationToken`。
     - `cancel_transfer(task_id: String) -> bool`：触发对应 `CancellationToken::cancel()`。

#### B. 前端架构（NSH / TSX）

1. **`src/lib/native.ts`**：导出 `NavidogTransfer` 的类型与 `nativeApi` 包装方法（由 `cargo test -p navidog-native` 自动生成 `.nsh/types/navidog-native.d.ts`）。
2. **`src/components/`**：
   - 新增 `ProgressBar.tsx`（封装 `nsh/base` 的 `Progress`，严格遵守 `docs/DESIGN.md` 第 6 条：**不将水平进度条与单行内联文本混排**，仅在向导进度步骤卡中作为独立块级元素使用，配合 `tabular-nums` 统计指标与 `Spinner`）。
   - 新增 `StepIndicator.tsx`（多步向导顶部紧凑步骤导航条）。
3. **`src/stores/transfer.ts`**：管理向导打开状态（mode: `"export" | "import"`、预填的 `connectionId` / `database` / `schema` / `tables` / `sourceSql` / `whereClause` / `sorts` / `initialFormat`）、当前任务 ID、进行中任务保护状态（关闭窗口前提示是否取消正在进行的传输任务）。
4. **`src/features/transfer/`**（保持单文件 < 450 行，按步骤拆分）：
   - `TransferWizardWindow.tsx`：桌面端使用独立原生 `<Window id="transfer-wizard" kind="normal" ...>`（non-blocking，用户可在导入/导出期间继续浏览主窗口或对比表结构），非桌面环境降级 `<ModalDialog size="xl">`（与 `ConnectionDialog.tsx` 一致）。
   - **Window 槽位预算核查**：`nsh.json` 中 `windows.max = 16`；当前 `MAX_DETACHED_TAB_WINDOWS = 12`（`main` + `settings` + `connection-editor` + `12` 个 detached = `15`），因此新增单例 `transfer-wizard` 窗口恰好为 `16` 个（建议将 `MAX_DETACHED_TAB_WINDOWS` 调整为 `11` 留出安全余量）。
   - `ExportSourceStep.tsx` / `ExportFormatTargetStep.tsx` / `ExportOptionsStep.tsx` / `ExportPreviewStep.tsx`
   - `ImportSourceStep.tsx` / `ImportTargetStep.tsx` / `ImportMappingStep.tsx` / `ImportOptionsStep.tsx` / `ImportPreviewStep.tsx`
   - `TransferProgressStep.tsx` / `TransferResultStep.tsx`
5. **现有入口集成（小改动点）**：
   - `navigatorContextMenu.ts` & `objectContextMenu.ts`：库/Schema/表节点新增「导出数据向导…」「导入数据向导…」。
   - `TableViewer.tsx`：保留「导出当前页」快速动作的同时，新增「导出向导（全表 / 当前筛选）…」与「导入向导…」。
   - `QueryResultEditor.tsx` / `QueryBottomPane.tsx`：新增「导出结果…」入口（支持导出当前结果集或流式重跑当前 SQL 导出全量）。
   - `CommandPalettes.tsx` & `shortcuts.ts`：新增命令面板入口（`导出数据` / `导入数据`）。
   - `locales/en.yml` & `locales/zh-CN.yml`：补全全部多语言词条。

---

### 3.2 关键技术设计细节

#### 1. 大文件流式读写与内存占用控制
- **导出侧**：
  - 放弃 `GridDataset::format_selection` 的全量 `String` 拼接方式。
  - 采用 **Bounded Pipeline（生产-消费有界流水线）**：
    `DB RowStream (batch=500~1000)` -> `tokio::sync::mpsc::channel(4)` -> `FormatEncoder` -> `BufWriter<File> (64 KiB buffer)`。
  - JSON 数组模式逐行写入（首行 `[`，每行逗号分隔 + `serde_json::to_writer`），避免构造 `Vec<serde_json::Map>`。
  - SQL 模式按 `batch_insert_size`（如 100 或 500 行）合并为多值 `INSERT INTO ... VALUES (...), (...);`，边格式化边刷入 `BufWriter`（超过安全 SQL 语句长度如 1 MiB 自动切分语句）。
  - Excel 模式使用 `rust_xlsxwriter` 常量内存模式（`set_constant_memory(true)`，仅缓存当前行写临时 XML 压缩流），内存稳定在几十 MB 以内。
  - **大表读库游标注意事项**：
    - SQLite 在读大表期间会持有读锁（WAL 模式下不阻塞读写，非 WAL 模式可能阻塞写入），因此需要支持取消后立即 drop `Statement`。
    - PostgreSQL `query_raw` 默认按客户端网络流拉取；若表极大数据量（千万级），可选使用服务端 `DECLARE navidog_export_cursor CURSOR FOR ...` + `FETCH 1000` 循环（放在只读事务中），确保单次内存和 TCP 缓冲区可控。
- **导入侧**：
  - **CSV/TSV**：`BufReader<File>` + `encoding_rs_io::DecodeReaderBytes` + `csv::ReaderBuilder` 流式迭代 `StringRecord`，按 `batch_size`（如 500~1000 行）装桶转换后立即消费并释放内存。
  - **NDJSON / JSON 数组**：
    - NDJSON 按行流式读取；
    - 标准 JSON 顶层数组 `[ {...}, {...} ]` 使用基于 `serde_json::Deserializer` 的增量流式数组解析器（跳过 `[` 后逐个 `serde_json::Map` 反序列化），避免 `serde_json::from_reader` 将整个 1GB JSON 一次性加载成 DOM `Value`。
  - **SQL 脚本**：按块流式扫描文件，维护简易状态机（引号/注释/分隔符）切出完整语句送入执行，避免整文件 `fs::read_to_string`。
  - **Excel `.xlsx`**：`calamine` 读取工作簿后按 `Range` 逐行迭代转 `CellValue` 并分批送入写入器（Excel 文件本身通常受限于单 Sheet 1,048,576 行上限）。

#### 2. 进度上报、节流与取消机制
- **进度事件模型 (`TransferProgressEvent`)**：
  - 字段：`taskId`, `phase` (`"preparing" | "running" | "finalizing" | "completed" | "cancelled" | "failed"`), `currentItem`（多表导出时为当前表名）, `itemIndex`, `itemTotal`, `rowsProcessed`, `rowsSucceeded`, `rowsSkipped`, `rowsFailed`, `bytesProcessed`, `totalRowsEstimate?`, `totalBytes?`, `rowsPerSec`, `elapsedMs`, `recentErrors`（仅保留前几条摘要用于实时展示）。
- **节流（Throttling）**：
  - 后端任务线程每累计 `>= 500` 行或距离上次发送 `>= 100 ms` 才向 `mpsc` 推送一条进度事件，避免高频 `on_event.post` 压垮 QuickJS 主线程。
- **取消（Cancellation）**：
  - `NavidogTransfer` 维护全局 `Mutex<HashMap<String, CancellationToken>>`。
  - 读流、解析循环、批量写库 `tokio::select!` 均监听 `cancel.cancelled()`。
  - **取消后清理语义**：
    - 导出取消：停止拉取，关闭 `BufWriter`；默认保留或由用户选择删除已生成的部分文件（在结果页给出路径提示与「删除未完成文件」快捷按钮，避免静默删用户可能想保留的调试文件）。
    - 导入取消：停止解析新行，对当前正在执行且未提交的事务/批次执行 `ROLLBACK`；若为“单事务全量提交”模式，此前全部写入一起回滚；若为“分批提交”模式，明确报告已提交的前 K 批行数与已回滚的当前批。

#### 3. 类型转换、空值与日期处理
- 复用并扩展 `navidog_db::dataset::parse_cell_from_input` 的类型解析逻辑，抽离为独立可配置的 `CoercionRule`：
  - **NULL 识别**：可配置 `nullTokens`（默认 `["", "NULL", "\\N"]`，在 CSV 中区分“空字符串 `""`”与“显式 NULL”）。
  - **布尔解析**：`true/false/1/0/yes/no`（可配）。
  - **日期时间**：支持常见格式（ISO-8601、`YYYY-MM-DD HH:MM:SS`、`YYYY/MM/DD`、Excel 序列日期数字自动转日期字符串）。
  - **严格度**：目标列类型为 `INT/NUMERIC/BOOLEAN/DATE/JSON` 时，若开启严格类型检查则转换失败记为错误行；若未开启可尝试宽容转换或交给数据库驱动报错。
  - **SQL 导出时类型保真**：直接从数据库 `CellValue`（`Int/Uint/Float/Bool/Text/Json/Bytes/Null`）经 `format_cell_sql(dialect, cell)` 输出，保留 `X'...'` / `'\x...'::bytea` 二进制字面量与布尔方言差异。

#### 4. 错误行处理（Error Row Handling）
- 三种策略：
  1. **AbortOnFirstError（遇错即停）**：适合严格数据入库，搭配单事务实现全有或全无。
  2. **SkipAndLog（跳过错误行并记录）**：默认适合脏数据清洗导入；若一个 batch（如 500 行）写入失败：
     - 先判断是否为可恢复的行级错误（约束冲突、类型错误、长度溢出）；连接断开/权限不足等致命错误直接中止。
     - **批量降级定位（Binary/Row-level Fallback）**：当 `batchSize > 1` 的批量 `INSERT` 整批报错时，在 `SAVEPOINT`（或逐行重试）下将本批拆小/逐行执行，精确定位失败的具体行号、原始行内容与数据库错误信息，其余合法行仍正常写入。
  3. **MaxErrors(limit)**：达到错误上限（如 100 条）后自动中止并触发当前未提交事务回滚。
- **错误报告产出**：
  - 内存仅保留最近/前 200 条 `TransferRowError { rowNumber, rawLineOrJson, columnName?, message }` 用于结果页直接查看；
  - 超过或全部错误行流式写入同目录旁路文件 `<target_stem>.errors.<timestamp>.csv`（包含 `row_number, error_message, raw_data`），结果页提供「查看错误文件 / Reveal in Finder」按钮，防止百万行错误撑爆内存。

#### 5. 导入冲突策略与事务设计
- **冲突模式（按方言精准映射）**：
  - `Append`：普通 `INSERT INTO tbl (...) VALUES (...)`（冲突即报错）。
  - `InsertIgnore`：
    - MySQL / MariaDB：`INSERT IGNORE INTO ...`
    - PostgreSQL：`INSERT INTO ... ON CONFLICT (pk_or_conflict_cols) DO NOTHING`（若未指定冲突列可用 `ON CONFLICT DO NOTHING`）
    - SQLite：`INSERT OR IGNORE INTO ...`
  - `Upsert`（需用户指定或自动读取表主键/唯一键作为冲突匹配列）：
    - MySQL / MariaDB：`INSERT INTO ... VALUES (...) ON DUPLICATE KEY UPDATE col = VALUES(col), ...`（MySQL 8.0.20+ 兼容别名 `AS new` 或兼容写法需按版本/稳妥方式处理）
    - PostgreSQL / SQLite：`INSERT INTO ... VALUES (...) ON CONFLICT (conflict_cols) DO UPDATE SET col = EXCLUDED.col, ...`
  - `Replace`：
    - MySQL / MariaDB / SQLite：`REPLACE INTO ...`
    - PostgreSQL：等价于全非键列覆盖的 `ON CONFLICT (pk) DO UPDATE SET ...`（提示 PG 无原生 `REPLACE INTO`，由向导自动等价映射）。
  - **前置清空选项**：可选 `TruncateBeforeImport`（执行前二次确认提示，支持 `TRUNCATE TABLE` 或 SQLite `DELETE FROM`）。
- **事务策略**：
  - **SingleTransaction（单事务全量提交）**：默认用于中小型数据或强一致性场景；任意中止/取消均整库回滚；仅在 `AbortOnFirstError` 下推荐。
  - **BatchTransaction（分批事务提交，默认每批 1000 行）**：默认用于大文件；避免 PG/MySQL 长事务产生巨大 Undo/WAL 膨胀；配合 `SkipAndLog` 时单批失败回滚 `SAVEPOINT` 后降级定位错误行，不会影响前面已提交的批次。

---

### 3.3 与现有架构的契合度评估

| 评估维度 | 契合度 | 说明与注意事项 |
| --- | --- | --- |
| **Rust Crates 分层** | **高** | 新建 `crates/navidog-transfer` 遵守了项目纯 Rust 无 UI 耦合的原则；可复用 `navidog-db`、`navidog-schema`、`navidog-sql`，未来 `navidog-cli` 和 `navidog-mcp` 也可直接调用同一套引擎（例如 `navidog export` / `navidog import` CLI 命令）。 |
| **NSH Native 桥接** | **高** | `NavidogAi` 与 `NavidogRedis` 已跑通 `Callback<T>` 异步推送 + `CancellationToken` + `tokio::sync::mpsc` 模式，`NavidogTransfer` 可 1:1 复刻此模式，无技术盲区。 |
| **NSH 前端与渲染性能** | **高** | 全流程仅传递配置 DTO、50 行预览样本、节流进度事件；百万行数据绝不进入 QuickJS。窗口采用独立 `<Window>` + `<ModalDialog>` 降级，遵循 `nsh.json` 窗口配额与 `DESIGN.md` macOS vibrancy 规范（透明根视图 + `bg-background` 内容区）。 |
| **NSH Gotchas 合规性** | **需注意** | 1) 向导多步表单内所有输入框必须放在 `<If>` 中（禁止 `&&` 或三元表达式），列表使用稳定 key，避免打字失焦（`nsh-gotchas.md` #10）；2) `<ProgressBar>` 不得与内联文本放在同一横排（`DESIGN.md` #6）；3) 对话框/窗口 `open` 使用布尔 `computed`，避免表单字段更新重绘整窗；4) 仅通过 `src/components/` 封装控件，不直接在 `features/` 引入 `nsh/base`。 |
| **数据库驱动适配** | **中-高** | `SqliteSession` 与 `MySqlSession` 可直接流式读取；`PostgresSession` 需从 `simple_query` 补充基于 `query_raw`（或服务端 `CURSOR`）的流式路径，以及处理参数化写入时多类型（JSONB/UUID/Timestamp/Bytea）的参数绑定或方言字面量安全拼接。 |
| **macOS 测试边界** | **需注意** | 遵循 `AGENTS.md`，`--target macos` 端到端测试不能直接 import `navidog-native`，需通过向导 UI + 测试用 SQLite 临时数据库驱动全流程验证。 |

---

## 4. 实施拆分（PR 级小步落地）、风险点与 MVP 范围

### 4.1 PR 级小步落地顺序

建议拆分为 **6 个独立可测试、可评审的 PR**，先后端能力、再桥接与基础组件、最后分步组装向导界面：

1. **PR 1：`navidog-db` 流式读/写基础抽象与三方言实现**
   - 在 `navidog-db::Session` 增加 `stream_query` 与批量执行基础接口（含默认实现/回退）。
   - 为 `navidog-sqlite`、`navidog-mysql`、`navidog-postgres` 实现真正的流式 RowStream 分块拉取与单元测试。
   - 范围小且向后兼容，不影响现有 `TableViewer` 和 `QueryWorkbench`。

2. **PR 2：`crates/navidog-transfer` 导出引擎（CSV / TSV / JSON / NDJSON / SQL）**
   - 实现 `ExportSpec`、样本预览 `preview_export`、有界通道流式编码器与写盘、取消支持、进度统计。
   - 补充纯 Rust 单元测试（含大数据集边界、特殊字符转义、二进制 `Bytes`、取消中断）。

3. **PR 3：`crates/navidog-transfer` 导入引擎（CSV / TSV / JSON / NDJSON / SQL + 冲突与错误行处理）**
   - 实现 `inspect_import_file`（编码/分隔符/表头探测）、`preview_import`（映射与强转校验）、`start_import`（分批事务、`SAVEPOINT` 降级定位错误行、Upsert/Ignore/Replace 方言生成、`.errors.csv` 生成、可选基于 `navidog-schema` 自动建表）。
   - 补充针对 SQLite（内存/临时库）及 SQL 构建器的完整单测。

4. **PR 4：Excel (`.xlsx`) 读写支持 + `ext/navidog-native` `NavidogTransfer` 桥接与 TS 类型生成**
   - 在 `navidog-transfer` 接入 `calamine`（读）与 `rust_xlsxwriter`（常量内存流式写）。
   - 新增 `ext/navidog-native/src/transfer_bridge.rs`，导出 `NavidogTransfer` 模块与 `Callback<TransferEvent>`，更新 `src/lib/native.ts` 并通过 `cargo test -p navidog-native` 生成 `.nsh/types/navidog-native.d.ts`。

5. **PR 5：前端基础组件与导出向导 UI（`ProgressBar`、`TransferWizardWindow`、Export 全步骤 + 各入口接入）**
   - 封装 `src/components/ProgressBar.tsx`、`StepIndicator.tsx`。
   - 实现导出向导 5 步 UI 与 `src/stores/transfer.ts`。
   - 接入 `NavigatorTree`、`ObjectListView`、`TableViewer`、`QueryResultEditor`、`CommandPalettes` 入口及 `en.yml` / `zh-CN.yml` i18n。

6. **PR 6：导入向导 UI + 端到端测试与视觉验收**
   - 实现导入向导 6 步 UI（文件探测、目标表/新建表、字段映射、冲突与事务选项、Dry-Run 预览、流式进度与错误报告）。
   - 补充 `App.test.tsx` / 向导交互测试，并在 macOS 上运行 `nsh test --target macos` 验证亮/暗色 Liquid Glass 外观及大文件流式取消场景。

---

### 4.2 关键风险点与应对措施

| 风险点 | 影响 | 缓解策略 |
| --- | --- | --- |
| **PostgreSQL 大表批量写入类型绑定复杂性**（如 `uuid`, `jsonb`, `timestamptz`, `bytea`, 自定义 enum） | 若用二进制扩展协议 `query_raw/execute` 传纯文本参数给强类型列（如 `$1::int4`），PG 可能报 `cannot cast text to integer/uuid`。 | 1) 结合 `describe_table` 拿到的 `ColumnInfo.type_base` 生成带显式强转的参数占位符（如 `$1::int8`, `$2::uuid`, `$3::jsonb`）；或 2) 使用 `sql_helpers::format_cell_sql` / 方言字面量拼接（需严格防注入与大小分片），并在 Dry-Run 预览阶段先验证类型解析。 |
| **MySQL `max_allowed_packet` 与长文本溢出** | 单批多行 `INSERT` 拼接过大导致 MySQL 断开连接。 | 同时按 **行数上限（如 500 行）** 和 **估算字节上限（如 2 MiB）** 双阈值切分 batch；单行本身超大时自动退化为单行提交。 |
| **非 UTF-8 大 CSV 文件与损坏字节** | GBK/GB18030 或含非法字节的 CSV 导致解析中断或乱码。 | Step 1 探测提供常见编码下拉（UTF-8 / UTF-8 BOM / GB18030 / UTF-16LE / Shift_JIS）及预览确认；底层通过 `encoding_rs` 替换无效序列并标记警告。 |
| **导入过程中取消或异常中断造成半成品数据** | 用户误以为取消后数据库保持原样，实际已提交部分批次。 | 在 Step 4（选项）明确说明“单事务全回滚” vs “分批提交不可回滚已提交批次”；在结果页明确展示 `已提交批次 / 已写入行数 / 已回滚批次`。 |
| **NSH 窗口配额 (`max: 16`) 与多向导冲突** | 若同时打开多个 detached tab 窗口再开向导可能触及窗口上限。 | 向导采用全局单例 `<Window id="transfer-wizard">`（同时只运行或展示一个向导窗口，多任务场景后续可演进为任务队列抽屉），并将 `MAX_DETACHED_TAB_WINDOWS` 从 `12` 下调为 `11`。 |
| **Excel 单元格隐式类型与内存峰值** | Excel 数字日期序列、科学计数法长 ID（如雪花 ID 被 Excel 存成 float 丢精度）以及超大 `.xlsx` 读取耗时。 | 写入 `.xlsx` 时对超过 15 位的整数/长字符串显式按文本写出避免精度丢失；`rust_xlsxwriter` 开启常量内存模式；读取 `.xlsx` 前提醒大文件建议转为 CSV 并显示解析耗时进度。 |

---

### 4.3 建议的 MVP 范围 vs 后续迭代

为了最快交付高可靠、高频刚需的导入/导出能力，建议 **MVP（对应上述 PR 1 ~ PR 6 的精简核心集）** 聚焦如下边界：

- **MVP 必选范围**：
  1. **支持数据源**：SQLite、MySQL / MariaDB、PostgreSQL 单表/视图与自定义 SQL（含继承 `TableViewer` 当前筛选与排序）。
  2. **支持格式**：
     - 导出：CSV、TSV、JSON（数组 & NDJSON）、SQL（`CREATE TABLE` 可选 + 批量 `INSERT`）、Excel（`.xlsx`）。
     - 导入：CSV、TSV、JSON（数组 & NDJSON）、Excel（`.xlsx`）、SQL 脚本（`.sql`）。
  3. **导入核心能力**：导入到已有表 + 基于样本的简单自动建表；按列名自动映射 + 手动下拉调整；`Append` / `InsertIgnore` / `Upsert` 模式；分批事务（默认 1000 行）+ `Abort` / `SkipAndLog`（含 `.errors.csv` 报告）。
  4. **流式与交互**：独立非阻塞向导窗口、50 行预览、实时进度与即时取消、`revealPath` 打开产出文件。

- **延后至 Post-MVP（Phase 5 后续或优化 PR）**：
  1. **多表批量导出到多 Sheet Excel / 目录多文件**（MVP 先支持单表/单结果集向导，多表批量导出与全库逻辑备份可与 Phase 5 的「SQL Dump / Restore」协同设计）。
  2. **导入/导出模板（Profile）保存与复用**（保存字段映射与格式配置供定时或重复导入复用）。
  3. **PostgreSQL `COPY FROM STDIN` / MySQL `LOAD DATA LOCAL INFILE` 极速通道**（千万级数据导入专项优化）。
  4. **列级值变换表达式**（如导入时正则替换、时间偏移、表达式映射）。
