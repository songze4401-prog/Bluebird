# Bluebird 6C3 · 内置 Excel 只读阅读器

阶段 6C3 在 6C1 引擎与 6C2 服务端 `preview` / `sheet-window` 之上接入 V9 前端的
Excel 制作格式与内置只读网格阅读器。**首版只读，不执行任何公式，不编辑单元格，
不做筛选/排序/搜索，不接入 LibreOffice、Word 分页链路或第三方在线查看器；未改
`desktop-win/` 与服务端，不进入 PDF 阶段。**

## 1. 启动开关

| 能力 | 环境变量 / 条件 | 说明 |
| --- | --- | --- |
| 聊天「制作文件」出现 Excel | 服务端 `BLUEBIRD_OFFICE_TOOLS=1` 且 `BLUEBIRD_OFFICE_XLSX=1`（默认关） | `capabilities.officeTools` 开且客户端支持的 `officeFormats` 交集含 `xlsx` 时，`OfficeComposeSheet` 才展示「Excel」。Word 仍可用时默认选择保持 Word + Markdown，不改变旧默认。 |
| 生成 xlsx 任务 | 同上 | 只给文件名、格式 `xlsx` 与制作需求，复用既有 `office.file.generate`、`outputPlan`、幂等键机制；不提交 `workbook`、原始字节、公式、模板或内部参数。 |
| 读取已交付 XLSX | 服务端 `capabilities.workbookPreview.available === true` 且 `formats` 交集含 `xlsx` | **与生成开关独立**：关闭 `BLUEBIRD_OFFICE_TOOLS` / `BLUEBIRD_OFFICE_XLSX` 后，历史/已交付 XLSX 仍可在聊天交付卡与任务中心读取、下载、另存。旧服务缺 `workbookPreview` 字段时不发任何窗口请求，只保留下载/另存并提示暂不支持内置表格阅读。 |

`GET /` 的示例能力（与 `docs/samples/office-xlsx-service/capabilities.json` 对齐）：

```json
{
  "officeTools": true,
  "officeFormats": ["txt", "md", "csv", "xlsx"],
  "workbookPreview": {
    "available": true,
    "formats": ["xlsx"],
    "maxRows": 100,
    "maxColumns": 32,
    "maxCells": 2000
  }
}
```

## 2. 代码布局

| 文件 | 职责 |
| --- | --- |
| `lib/api/endpoints.ts` | 新增 `API_PATHS.agentTaskOfficeFileSheetWindow`，查询参数逐项编码，`version` 保持不透明。 |
| `lib/api/office-files.ts` | `parseWorkbookPreviewCapabilities`（缺失字段返回 null，格式/上限与本地取交集、较小值）、`fetchTaskOfficeFileSheetWindow`、`ServerCapabilities.workbookPreview`、预览/窗口 DTO。 |
| `lib/adapters/office-files.ts` | `toOfficePreviewView` 支持 `kind:'workbook'`（不残留 text/columns/rows）、`workbookPreviewCapabilities()` / `fetchSheetWindow()` 接入 `V9OfficeSource`，旧文本/表格/Word 适配保持不变。 |
| `app/v9/backend/types.ts` | `V9OfficeFileFormat` 扩展 `xlsx`；新增工作簿摘要/单元格/合计/窗口/能力类型与 `V9OfficeSource` 可选方法；`V9OfficeReaderOpenOptions` 增加 `workbookCapability` / `readerKind`。 |
| `app/v9/components/chat/OfficeComposeSheet.tsx` | Excel 选项与默认文件名 `工作簿.xlsx`、MIME 映射；`officeTools` 门控；Word→Excel 清除模板和残留字段；非 docx 提交不带 `template`。 |
| `app/v9/components/chat/OfficeDeliveryCard.tsx` | 显式点「预览」才 `GET /preview`；xlsx 单独读 `workbookPreviewCapabilities`；摘要弹层列出工作表并只在能力可用时显示「阅读表格」；旧服务/能力关闭显示降级说明与下载/另存；不把 xlsx 送进文本/CSV/Word 预览或分页能力探测。 |
| `app/v9/components/office/workbook-preview-utils.ts` | `isOfficeWorkbookPreviewUsable` 纯判定，只依赖 `workbookPreview.available/formats/上限`。 |
| `app/v9/components/office/workbook-reader-controller.ts` | 与 UI 解耦的只读网格控制器（详见 §3）。 |
| `app/v9/components/office/OfficeWorkbookReader.tsx` | 唯一内置只读网格界面（顶栏/只读标记、底部工作表标签、双向虚拟化网格、单元格详情、错误/刷新态、键盘/Esc、主题/安全区）。 |
| `app/v9/V9Provider.tsx` | 统一阅读器宿主：按 `readerKind`（缺省由 `summary.kind` / `file.format` 推导）渲染 Word 分页阅读器或 Excel 网格；打开时保存触发点焦点与页面滚动位置，关闭时恢复；切视图关闭阅读器。 |
| `app/v9/screens/ChatScreen.tsx` | 制作提交类型扩展 `xlsx`，向 `OfficeComposeSheet` 传 `officeTools={officeEnabled}`；既有会话代次/幂等保护不变。 |
| `scripts/api-capability-registry.json` | `office-files` 族 `sheet-window` 从 api-only 转为 `ui:true`，消费者为 `lib/api/office-files.ts`、`lib/adapters/office-files.ts`；AGENTS 仅 API 能力表由脚本刷新。 |

## 3. 数据与窗口策略

- **显式进入 + 每次重新授权取摘要**：交付卡挂载、SSE、列表刷新均不预取预览或窗口。
  点击「阅读表格」后控制器 `start()` 重新 `GET /preview`（与卡片点击预览时的摘要
  不共享私有内容），校验 `kind=workbook`、不透明 `version`、`sheets[]` 结构后进入
  网格。旧版本、无权限、撤销等由服务端现算。
- **查询与默认值**：`GET /agent-tasks/:taskId/office-files/:fileId/sheet-window`，
  `version` 必填且原样透传；`sheetIndex`、`rowOffset`、`colOffset` 从 0 起；
  默认 `rowLimit=50`、`colLimit=12`，取 `capabilities.workbookPreview` 与本地上限
  （行≤100、列≤32、乘积≤2000）的较小值。使用既有 `apiFetch`、`AbortSignal` 与超时。
- **真实矩形与独立列块**：响应必须核对 `version`、`sheetIndex`、请求的
  `rowOffset/colOffset`、实际 `windowRows/windowColumns`、`rowCount/columnCount`、
  `columns`、`rows` 矩形长度、`nextRowOffset/nextColOffset` 与可选 `totals`。
  每格按真实返回矩形写入，每个列块分别追踪覆盖区间；请求 50 行只返回 7 行时下一次
  从 7 开始，相邻列块返回 50 行互不影响。数据行偏移不含表头（第 1 行）与合计行；
  0 行/游标不前进/越界/重复/畸形响应被拒绝并进入局部错误态，不自动循环重试。
  `rowOffset=rowCount` 只用于合计不可得时读取整表合计缓存（0 行 + totals）。
- **隔离**：控制器以 `taskId/fileId`、打开实例、`version`、工作表代次、请求矩形与
  序号隔离；切表取消旧表在途请求（旧响应迟到丢弃），`A→B→A` 不污染新状态。
- **并发**：窗口内同键合并、优先视口；普通模式最多 2 个在途窗口，并在视口完全覆盖
  且缓存有余量时至多预取紧随视口末端的一块；低内存模式（`deviceMemory<=2` 或菜单
  开关）最多 1 个在途且不预取。被取消的传输必须在 Promise 真正 settle 后才归还
  并发槽，期间新表/新窗口请求排队等待。
- **有界内存缓存**：仅内存、不落持久存储。普通最多 6 块 / 3 MiB，低内存最多 2 块 /
  1 MiB，字节按存储条目序列化后 UTF-8 字节数估算（**不是设备 RSS**）。LRU 淘汰
  非视口块；当前视口覆盖的块受保护，大视口需要超过条数上限时允许工作集临时超出，
  但跳过额外预取，离开视口后淘汰旧块，避免缓存互相驱逐导致请求风暴。
- **错误/版本/权限**：
  - `409 office_workbook_version_stale`：立即清空网格/合计/缓存，重新取摘要后自动
    重试当前视口一次；自动重试仍失败进入明确错误态并提供「刷新」按钮，刷新重置
    计数后重新加载。仅覆盖原过期位置的窗口成功才重置重试次数，相邻列块成功不重置。
  - `401/403/404`、`office_files_unavailable/empty/confirming`、原件撤销或交付失效：
    立即清屏进入 fatal，不展示下载/另存，只能返回。
  - 网络错误/超时/畸形响应：保留已有合法内容，对应区域显示局部错误（`…` 与真实
    空白/空串不同），支持单元格/合计局部重试与「全部重试」。
  - 日志不输出单元格、正文、查询原文、token 或本地路径。

## 4. 界面体验

- **统一宿主与关闭**：聊天交付卡、任务中心均经 `V9Provider.openOfficeReader` 打开
  同一阅读器；切换文件、切换会话、离开详情、`setView`、系统返回/`Esc` 与卸载都会
  关闭并释放；关闭后恢复触发点焦点与原页面滚动位置。Word 及其他格式旧入口不变。
- **顶栏/标签**：返回、文件名、**只读**标记、更多操作（下载原件、另存到工作区、
  低内存模式开关）。多张工作表时底部为可横滑标签，当前表高亮；单表不渲染多余控制。
  只加载当前表，按表记住横向/纵向滚动位置。
- **双向虚拟化网格**：行高/列宽固定，按滚动偏移只渲染可视范围 + 少量 overscan；大表
  不创建全量单元格组件。表头为原件第 1 行（列字母 + 标题，字母支持
  `Z→AA→BL`），数据行号从第 2 行起；`freezeHeader` 时表头固定在顶部，表头与数据
  共享同一横向滚动容器，横向滚动不漂移。空表保留表头并显示「该工作表暂无数据行」。
- **合计**：按整表 `totals` 在末尾渲染**一次**（位于 `rowCount+2` 行），显示服务端
  缓存文本与 `op`（`SUM/AVERAGE/COUNT`）；非合计列留空，不重复追加每个窗口的合计，
  不在客户端执行公式。`autoFilter` 仅显示「原件含自动筛选（只读，不提供筛选操作）」，
  不伪装成可用筛选控件。
- **单元格详情**：显式选中后显示地址（如 `D2`）、类型（`text/number/money/percent/
  date/boolean/error/blank`）、服务端 `text`（可长按选择复制，Web/可用环境提供
  「复制」按钮写系统剪贴板）与 `原值`（保留 `1.005`、`false`、`0`、`""` 等原值）。
  `null` 空白与空串、`0`、`false`、前导零、`_x0041_`、公式样文本（仅文本、不执行）、
  缓存错误 `#DIV/0!` 分别展示。长文详情区域可滚动；所有文本用 `Text` 渲染，不解析为
  HTML，避免注入。合计格同样可选中查看 `op` 与缓存值。
- **截断提示**：`truncated` 单元格显示 `…` 并在详情明确「内容已截断，仅显示前部分」，
  `titleTruncated` 列在表头/状态栏标注并在详情提示；均提供「下载原件」按钮，绝不
  宣称显示全文。
- **键盘/移动端/主题**：Web 支持方向键、`PageUp/PageDown`、`Home/End` 移动选中并
  自动滚入视口，`Esc` 按「详情 → 菜单 → 退出」分层，输入框/可编辑元素内不抢键；
  移动端使用嵌套 ScrollView 支持双向触摸滚动，旋转/窗口尺寸变化重新计算视口，窄屏
  收缩详情高度，顶栏与底部安全区使用 `SafeAreaInsetsContext`。浅色/深色主题使用
  V9 语义色，单元格/详情/标签均带读屏标签。
- **原件动作**：下载与另存始终复用卡片传入的原 XLSX 动作（`download` / `saveToWorkspace`），
  文件名/MIME 与交付清单一致；另存关闭阅读器并回到卡片另存面板。

## 5. 本地测试与可复用步骤

1. 安装依赖（若尚未安装）：`npm ci`。
2. 新增专项（Jest，mock 提供方 + 确定性 Promise；不启动服务端/LibreOffice）：

   ```bash
   npx jest tests/unit/office-workbook-reader-api.test.ts \
     tests/unit/office-workbook-reader-controller.test.ts \
     tests/unit/office-workbook-reader-ui.test.tsx --runInBand
   ```

   当前新增 **3 套 / 68 项**：API/适配 11 项、控制器 35 项、UI/两入口 22 项。
3. 受影响的旧回归（仍应全绿）：

   ```bash
   npx jest tests/unit/office-compose-chat.test.tsx \
     tests/unit/office-compose-idempotency.test.tsx \
     tests/unit/office-compose-session.test.tsx \
     tests/unit/office-delivery-ui.test.tsx \
     tests/unit/office-delivery-feed.test.ts \
     tests/unit/office-page-reader-api.test.ts \
     tests/unit/office-page-reader-controller.test.ts \
     tests/unit/office-page-reader-ui.test.tsx --runInBand
   ```

4. 门禁：

   ```bash
   npx tsc --noEmit
   npm run lint
   node scripts/sync-doc-counts.js --check
   node scripts/verify-api-capabilities.js
   ```

   全量后端与前端回归交给 GitHub Actions；本机不反复跑全量。
5. 手工联调（Codex/架构复核）：

   ```bash
   # 生成开启（制作 Excel）；只想读取已交付 XLSX 时可省略这两个开关
   BLUEBIRD_OFFICE_TOOLS=1 BLUEBIRD_OFFICE_XLSX=1 npm start
   ```

   在隔离数据目录使用真实提交的 `expense-ledger.xlsx` / `project-tracker.xlsx`，
   从聊天交付卡或任务中心打开，检查切表、滚动、合计、详情、窄屏深色与能力关闭；
   下载/另存原件 SHA-256 应与清单一致。本轮未由本代理进行真实浏览器/真机截图验证。

## 6. 数据样例

- `docs/samples/office-xlsx/expense-ledger.xlsx`（2 表：`费用明细` 8 行 × 6 列、
  `部门汇总` 4 行 × 6 列；含日期/文本/金额/百分比/布尔、冻结表头、自动筛选、
  `SUM`/`AVERAGE` 合计；含 `1.005` 金额与 `#DIV/0!` 空均值等边界）。
- `docs/samples/office-xlsx/project-tracker.xlsx`（项目跟踪：前导零、真/假值、空白、
  公式样文本等文本保真样例）。
- `docs/samples/office-xlsx/README.md`：逐单元格预期值；重建/只读核验：
  `node scripts/office-xlsx-samples.js` / `node scripts/office-xlsx-samples.js --check`。
- `docs/samples/office-xlsx-service/`：`capabilities.json`、`preview-response.json`、
  `sheet-window-response.json`、`sheet-window-stale-response.json`、
  `sheet-window-invalid-response.json` 与 README（客户端实际消费的响应字段）。
- 客户端专项使用**内存模拟表格服务**覆盖 10000×10 与 1000×64 两种规模（不构造超过
  服务端 100000 单元格上限的真实文件）；模拟条件为 Jest 假数据源与可控 Promise，
  用于验证虚拟化组件数量、请求矩形、并发峰值与缓存/释放，不等同真机性能。

## 7. 已知限制与未验项

- **未验项**：本代理只运行了类型检查、lint、新增/受影响 Jest 专项与文档/能力门禁；
  未进行真实浏览器联调、截图、视觉排版、真机触摸/旋转/真实剪贴板与屏幕阅读器检查，
  全量回归交由 GitHub Actions，真实浏览器联调与架构复核由 Codex 负责。
- 首版只读：不支持编辑、保存回 XLSX、筛选、排序、公式栏、搜索、合并单元格展示、
  图表/图片/批注/隐藏行列/多选复制；不解析任意上传文件或工作区文件（只读取任务
  交付路由已确认的 XLSX 产物）。
- 单次 `sheet-window` 响应受服务端 512 KiB 限制，长文本会按完整码点截断到 4096
  UTF-8 字节并标 `truncated`，长标题 256 字节标 `titleTruncated`；网格与详情只展示
  服务端返回内容，完整内容需下载原件。视口大于单块时按列块/真实返回行数连续读取，
  但极端长行可能增加分页次数。
- 客户端缓存是**单标签页/单阅读器会话内存**，不写持久存储、不跨实例共享；估算字节
  不是设备 RSS；低内存模式仅依据 `navigator.deviceMemory<=2` 或手动开关，无
  `deviceMemory` 的环境默认普通模式。阅读器关闭/卸载即释放缓存、定时器与请求。
- 兼容性：依赖既有 `GET /preview` 的 `kind:'workbook'` / `version` / `sheets` 与
  `GET /sheet-window` 契约；老服务缺 `workbookPreview` 能力时自动退回下载/另存。
  未知/无法推断类型的列显示为 `unknown`，客户端不猜测列类型或执行文本公式。
