# 阶段 5A：办公文件生成与交付底座

> 范围：**只做底座**。规格校验、三种渲染器、文件存储、清单 schema、备份恢复。
> 工具注册（`office_generate`）、聊天派发、任务提交与恢复、HTTP 查询/下载/另存
> 接口属 **5B**；Web/原生适配与交互属 **5C**。本文只描述已经落地的部分。

## 1. 这一层解决什么

任务书 §1 的「完成的定义」是：用户在会话 A 说「整理成会议纪要，再给我一份行动项表」，
系统返回一个可追踪任务；切到会话 B 后任务仍能完成；任务页能领取 `.md` 与 `.csv`；
断线/刷新/重启后仍能找到、预览、下载、另存；**文件缺失时明确报错，绝不以模型
声称「已生成」作为成功依据**。

5A 把这条链最底下、最容易出错的一段做扎实：

```
规格（白名单/限额/文件名） → 渲染器（txt/md/csv） → 私有存储（整组原子发布） → 清单（office.bundle.v1）
                                                                                  ↓
                                                                    备份/恢复（清单+二进制一起校验）
```

上面那层（任务、工具、路由）在 5B 接入时只需要调用 `service.prepareBundle()`，
把返回的清单交给既有的产物提交协议；它不需要知道文件是怎么写下去的。

## 2. 模块与依赖方向

| 模块 | 职责 |
| --- | --- |
| `server/office/spec.js` | 格式白名单、字段校验、字节预算、文件名规则、`requestHash` |
| `server/office/renderers/text.js` | txt / md 渲染（UTF-8、LF、去 BOM、分块 + 取消） |
| `server/office/renderers/csv.js` | CSV 渲染（BOM、CRLF、RFC 4180 转义、公式前缀、数值保真） |
| `server/office/renderers/index.js` | 格式 → 渲染器注册表 + 计数 sink（渲染前测量） |
| `server/office/blob-store.js` | 同盘临时写、哈希、原子发布、按内部键读取、只读审计 |
| `server/office/manifest.js` | 清单 schema、校验、对外 DTO |
| `server/office/service.js` | 准备整组、复用/冲突、可读性复核、按 fileId 取字节 |
| `server/office/errors.js` | `OfficeError`（字段形状与 `AgentError` 一致） |

依赖方向：`service` → `renderers` / `blob-store` / `manifest` → `spec` / `errors`。
**`server/office/` 不 require 任何 `server/agents/` 模块**（不认任务、不认 Runtime、
不写任务状态）。5B 由上层装配：工具与路由 → service，清单再由
`server/agents/artifact-commit.js` 的 `persistTaskArtifacts` 提交。

`OfficeError` 的字段（`code` / `message` / `status` / `details`）与 `AgentError`
一致，因此 5B 的 HTTP 错误映射可以直接沿用 `{ error, code }` 既有契约，不需要翻译层。

## 3. 数据契约

### 3.1 工具请求（5B 由模型填充）

```json
{
  "files": [
    {"format": "md", "name": "会议纪要.md", "text": "# 会议纪要\n确认周五交付。"},
    {"format": "csv", "name": "行动项.csv", "columns": ["事项", "负责人"], "rows": [["交付", "小王"]]}
  ]
}
```

模型只能给**内容、名称、格式**。任务、会话、用户范围、调用标识、来源引用与预期版本
全部由服务端上下文注入；工具不接受磁盘路径、可执行代码或远程下载地址。

### 3.2 清单（`office.bundle.v1`）

```json
{
  "schemaVersion": 1,
  "requestHash": "<sha256-of-normalized-spec>",
  "rendererVersion": "1",
  "createdAt": "2026-12-14T04:00:00.000Z",
  "files": [
    {
      "fileId": "of_<24 hex>",
      "name": "行动项.csv",
      "format": "csv",
      "mime": "text/csv; charset=utf-8",
      "sizeBytes": 128,
      "sha256": "<hex>",
      "blobKey": "grp_<32 hex>/of_<24 hex>.bin"
    }
  ]
}
```

- 清单**每次任务只有一份**，包含全部文件。产物协议按 kind 去重（同一任务同一 kind
  只保留最后一次），逐文件提交同一 kind 会把前面的文件挤掉——所以整组一份清单。
- 清单通过既有引用 `{kind, id, version}` 存进 `result.artifacts`（5B）。
- 清单正文是 JSON，供交付服务读取，**不是**可检索的知识正文。
- `blobKey` 是内部键（相对 `agents/office-files/`），读之前必须过白名单正则，
  防止清单被篡改成路径穿越。

### 3.3 对外 DTO

```json
{"schemaVersion": 1, "files": [{"fileId": "...", "name": "行动项.csv", "format": "csv",
  "mime": "text/csv; charset=utf-8", "sizeBytes": 128, "previewable": true}]}
```

`blobKey`、`sha256`、磁盘路径、内容与长期下载令牌**一律不出现**。文件 ID 本身不授予
访问权：5B 的路由必须先用任务的已提交清单确认归属。

## 4. 限额与文件名

| 项 | 首版值 |
| --- | --- |
| 每任务文件数 | 1–5 |
| 单文件 | 5 MiB |
| 整组合计 | 10 MiB |
| CSV 行 / 列 | 10,000 行 / 100 列 |
| 文件名长度 | 120 字符 / 255 字节 |

检查点有两处，缺一不可：**渲染前**用计数 sink 精确测量（不是估算——CSV 的转义、
引号、公式前缀都会改变字节数），**写入中**由 sink 逐块强制。只做前者会漏掉渲染期
放大，只做后者会在写完半组之后才发现超限。

文件名拒绝：路径片段（`/` `\`）、Windows 非法字符（`< > : " | ? *`）、控制字符、
系统保留名（`CON`/`PRN`/`AUX`/`NUL`/`COM1-9`/`LPT1-9`）、点开头、点结尾、
扩展名与格式不符、**组内重名（大小写不敏感**，因为 Windows/macOS 文件系统本身
不区分大小写）。首尾空格会被 trim——那不算非法，规范化后的名字就是用户看到的名字。

## 5. 渲染规则

| 格式 | 编码 | 行尾 | 备注 |
| --- | --- | --- | --- |
| `txt` | UTF-8，无 BOM | LF | 去 BOM、CRLF/CR 统一成 LF |
| `md` | 同上 | LF | 首版与纯文本同字节语义（预览按纯文本展示） |
| `csv` | UTF-8，**带 BOM** | **CRLF** | RFC 4180 转义；数值不加引号 |

CSV 细节：

- 含逗号、双引号、CR/LF 的单元格整格加引号，内部 `"` 翻倍。
- 数值（number）原样输出、不加引号，保住数值类型；布尔输出 `true`/`false`；空值输出为空。
- **公式前缀**（`=` `+` `-` `@` 以及制表符/回车开头）前加单引号，按纯文本输出。
  这是 OWASP 建议的 CSV 注入缓解；代价是 LibreOffice 等会保留这个单引号，
  首版接受（阶段 6 若引入真正的 xlsx 渲染，可在那里改用单元格类型）。
- 渲染按行分块、每行之间检查取消信号；文本按 64 KiB 分块。

## 6. 存储布局与一致性

```
<DATA_DIR>/agents/office-files/
  .staging.tmp-<pid>-<ts>-<rand>/     ← 写入中，备份显式跳过
  <groupKey>/
    prepared.json                     ← 准备记录（重试/恢复用，不授权下载）
    <fileId>.bin                      ← 原始字节，一文件一个
```

`groupKey = grp_<sha256(taskId) 前 32 位>`（由服务层派生，存储层不解析任务）。
`fileId = of_<sha256(groupKey|name|contentSha256) 前 24 位>`：同一任务重试产出同样内容时
拿到同一个 fileId，重复准备不会产生第二份文件。

发布顺序：**写 staging → 逐文件 fsync + 关闭 → 重新读盘核对长度与 SHA-256 →
写 `prepared.json` → `rename` 整个目录**。目录 rename 在同一文件系统上原子，
外面永远看不到半组文件。任何一步失败都先关闭句柄（Windows 上删除仍被打开的
句柄会 EBUSY/EPERM）再删 staging，目标目录不会出现。

并发发布：另一个写入器拿到 `EEXIST`/`ENOTEMPTY`/`EPERM` 时读取已有 `prepared.json`
比较哈希——完全相同则复用（幂等重试），不同则抛 `office_request_conflict`（409），
绝不覆盖。

## 7. 幂等与冲突

- 幂等键 = 任务存储标识（由 taskId 派生）+ 固定输出槽（整组一份清单）；
  不用每次重试都会变化的 `runId`。
- 同键 + 同 `requestHash` → 复用已准备好的文件组（不重新渲染），并**复核可读性**。
- 同键 + 不同 `requestHash` → 409 `office_request_conflict`。要重做就建新任务，原件保留。

## 8. 备份与恢复

`server/backup.js` 是唯一实现，新增两件事：

1. **跳过 staging**：`agents/office-files/.staging.tmp-*` 不进快照，并在
   `skipped` 里报告。半组文件永远不构成可交付结果，恢复它没有意义；同时避免
   一个随时消失的目录把一致性复核拖成 `source_changed_during_copy`。
2. **交付文件组校验（fail-closed）**：`verifyOfficeBundles(baseDir)` 校验三层，任何一层对不上就让本次备份失败：

   | 层 | 校验内容 |
   | --- | --- |
   | 产物索引 `agents/agent-artifacts.json` | 存在但**无法解析或结构无效**（`artifacts` 不是普通对象）→ 直接失败，**绝不按空索引处理**（否则一份索引损坏的备份会「验证通过」） |
   | 清单正文 `agents/artifact-contents/<id>.json` | 与索引记录逐项对齐 **id / kind / artifactVersion / contentHash**；并用正文实际内容重算 SHA-256，与索引记录和正文自述的 `contentHash` 双向比对（哈希口径与 `server/agents/artifact-store.js` 的 `normalizeContent` 完全一致） |
   | 二进制 `agents/office-files/<blobKey>` | 清单点名的每个文件必须存在，长度与 SHA-256 与清单一致 |

   错配（把 A 的正文放到 B 的 id 下）在第二层就暴露：正文记录里的 `id` 与索引键不一致。内容被改但索引哈希没更新，在重算哈希时暴露。

   校验**只读传入的目录**（备份时是快照目录，恢复复核时是恢复目标目录），不会回落到当前生产数据目录；因此也不会为了复用 `artifact-store` 而反向依赖产物库（那会把校验指向生产数据）。

   任何一处不符 → 本次备份失败（`office_bundle_incomplete`，`error.reason` 给出细分码：`office_store_invalid` / `office_content_mismatch` / `office_blob_missing` 等），快照目录改名 `.incomplete`；`verifySnapshot()` / `restoreSnapshot()` 的恢复后复核走同一段逻辑，所以「恢复出来打不开」会在当场被拦住，而不是等到用户下载时才发现。

`MANIFEST.json` 里新增 `officeBundles: {checked, files, bytes}`，记录这次备份核对了
几个清单、几个文件、多少字节。旧快照没有这些字段照常可读（checked=0）。

## 9. 只读审计

`service.audit({ referencedBlobKeys })` 返回：文件组数/文件数/占用字节、未被任何清单
引用的文件组、残留 staging 目录及其占用、损坏的准备记录。

**首版只审计，不自动删除**：已提交的原件永不自动清理（任务书 §5.6）。删不删由人决定。

## 10. 阶段 5B：工具、提交与领取

### 10.1 开关与可见性

| 项 | 值 |
| --- | --- |
| 注册开关 | `BLUEBIRD_OFFICE_TOOLS=1`，**默认关闭**（5B 只交付服务端能力，用户入口留到 5C） |
| 可见性 | 工具登记为 `callOnly: true`：只有任务策略显式列出时才出现在模型工具清单里 |
| 主控直聊 | 策略 `allowedTools=null`，看不到该工具；即便模型知道名字，handler 也会因缺 `taskId` 拒绝 |
| 任务侧 | `executor`（Action Bot）的 manifest 白名单包含 `office_generate`；任务 `allowedTools` 需包含它 |

工具只在**已绑定任务的执行上下文**里工作：`context.taskId` 由运行层注入（`runTask → execute → runAgentTurn → handler`），模型无法伪造。工具参数只有内容、文件名、格式；不接受路径、代码或远程地址。

### 10.2 提交路径（未改变既有协议）

```
office_generate → service.prepareBundle → 文件组发布
        ↓
runtime.collectArtifacts 读回清单（不取工具返回值，模型消息里没有内部键）
        ↓
提交前复核：清单点名的字节必须还在（office_bundle_unavailable 则不得 completed）
        ↓
artifactCommit.persistTaskArtifacts → 一份 office.bundle.v1（kind 去重）
        ↓
transitionTask(completed) + confirmRefs（既有五步协议，未改）
```

- 工具返回值只有 `prepared`、`fileCount`、文件名/格式/大小——**不返回下载地址**。
- 「文件准备完成」不等于「任务完成」：任务失败/取消时清单不会进入 `result.artifacts`，文件组成为无引用组（审计可见，不自动删除）。
- 同任务同规格复用同一组文件；同任务不同规格 → `office_request_conflict`（409，要重做请新建任务）。

### 10.3 HTTP 接口（`server/routes/office-files.js`）

路径沿用仓库既有前缀 `/agent-tasks`（任务书建议的 `/tasks` 与主线不一致，按主线落地）：

| 方法与路径 | 行为 |
| --- | --- |
| `GET /agent-tasks/:taskId/office-files` | 交付状态 + 文件摘要；旧任务返回 `deliveryState: "empty"` |
| `GET /agent-tasks/:taskId/office-files/:fileId/preview` | txt/md 纯文本、csv 结构化表格；显式 `truncated` |
| `GET /agent-tasks/:taskId/office-files/:fileId/download` | 校验后输出原件（文件名/类型/长度正确） |
| `POST /agent-tasks/:taskId/office-files/:fileId/save-to-workspace` | 用户显式另存，返回副本标识 |

交付状态（每次请求现算，不存第二份状态）：

| 状态 | 条件 | 行为 |
| --- | --- | --- |
| `empty` | 任务结果里没有 office 产物 | 200 + 空列表 |
| `confirming` | 引用存在但产物尚未 `committed` | 200 + 「文件确认中」；下载 409 |
| `unavailable` | 产物不可用 / 正文读不回来 / 字节缺失或哈希不符 | 200 + 「不可用」；下载 409 且不返回内容 |
| `ready` | 上述都通过 | 200 + 文件摘要，可预览/下载/另存 |

访问范围：所有接口 `requireAuth`；文件 ID 不授予访问权——每次请求都从**该任务已提交的清单**取归属，A 任务的 `fileId` 在 B 任务下必然 404。清单正文按 `{id,version}` 从产物库复读（contentHash 校验），不信任客户端传入的清单。

另存工作区复用 `server/routes/workspace-files.js` 的写入路径：原子落盘、配额、同名 409；**同名且字节一致**视为同一次请求的重试，幂等返回同一副本；同名但内容不同 → 409 `office_save_conflict`，绝不覆盖。副本被编辑不影响原件。

预览预算：64 KiB / CSV 100 行、30 列；按完整字符与单元格截断，不劈开多字节字符。

### 10.5 交付契约：防止「只说不生成」（架构验收 P1 修复）

仅凭 `allowedTools` 包含 `office_generate` **不能**推断任务必须交文件——那会误伤普通任务。
任务在**派发时显式声明**交付要求，比如：

```json
{
  "botId": "executor",
  "taskType": "action.execute",
  "goal": "整理成会议纪要，再给我一份行动项表",
  "allowedTools": ["office_generate"],
  "expectedDeliverables": ["office.bundle.v1"]
}
```

- `delegate_to_bot` 校验后经 Router → `tasks.createTask` 持久化到任务记录（`publicTask` 可见）；重试与启动恢复直接读同一个任务记录，契约不会丢失。
- 完成提交前有两道闸：
  1. `runTask` 检查 `result.artifacts` 的**产物候选**是否覆盖每个声明的 kind；缺任何一个抛 `office_delivery_missing`；办公清单还要通过 `verifyBundle`（文件存在、长度、哈希）。
  2. `tasks.transitionTask(..., to:'completed')` 再核对最终 `result.artifacts` 引用（带 version）覆盖所有必需 kind；缺则同样拒绝。
- 两道闸都**不读模型回复文本**：「已生成」这类措辞没有任何证明力。
- `expectedDeliverables` 为 `null`/空数组的任务完全走原来的完成路径，普通任务不受影响。
- 开关关闭时，`delegate_to_bot` 的提示词与参数说明不出现办公工具，并拒绝声明办公交付契约（不能创建一个注定失败的任务）。

失败沿用现有失败/重试/恢复机制（`errorCode = office_delivery_missing`，`result.errorCode` 同步），不新增任务状态、不改变 Artifact Commit 协议。

**二次验收（P1 第二轮）：专用任务类型 `office.file.generate`**

仅靠模型自觉声明 `expectedDeliverables` 仍会漏（真实 `/chat` 复现：模型派发 `action.execute` 且不带契约，执行模型跳过工具只说「已生成」→ `completed` 且 0 个交付产物）。因此新增**专用任务类型**：

- `executor` 受理 `office.file.generate`；`REQUIRED_DELIVERABLES['office.file.generate'] = ['office.bundle.v1']` 由服务端持有。
- `tasks.createTask` 按任务类型强制注入契约：模型**遗漏** → 服务端补齐（契约依然存在，不静默降级）；模型**填了别的 kind** → `invalid_task` 显式拒绝，不悄悄改写。
- 判定只认结构化任务类型，不做自然语言匹配，也不看 `allowedTools`。
- `BLUEBIRD_OFFICE_TOOLS` 关闭时：派发工具与 Router 都拒绝 `office.file.generate`（否则任务注定无法完成）。

**能力边界（如实说明）**：通用聊天入口依赖模型选择 `office.file.generate`；若模型派发的是 `action.execute` 且自己不声明契约，服务端不做正则/关键词推断（那是被明确禁止的做法），这类任务不会交付文件。因此 5C 的「生成文件」入口必须是**确定性**的：直接以 `taskType: 'office.file.generate'` 创建任务（`POST /agent-tasks` 已支持），不经过「让模型猜」的环节。

**异步落盘修复（P2）**：`server/agents/state-cache.js` 使用了 `path.dirname` 却没有引入 `path`，导致 agent-throttle / circuit-breaker 等异步状态**从未真正落盘**（每次 save 都抛 `ReferenceError` 被吞掉，只留 `state_async_write_failed` 日志）。已修复；同时测试退出顺序改为「断开连接 → 服务关闭 → 等异步落盘落定 → 清理临时目录 → 退出」，消除 Windows 上 `UV_HANDLE_CLOSING` 崩溃。

### 10.6 验证矩阵补充

- **真实聊天入口**：`tests/office-chat-dispatch.test.js` 从 `POST /chat` 起，经主控模型调用 `delegate_to_bot`、executor 调用 `office_generate`、清单提交、任务完成，最后 HTTP 下载；同时断言 `parentSessionId` / `parentMessageId` 绑定到原会话与用户消息。
- **真实进程恢复**：`tests/office-recovery.test.js` 用两个隔离子进程分别停在「文件已准备、未提交」与「结果已写入、产物未确认」的窗口后硬退出；父进程只调用现有 `runtime.initializeTaskQueue()` 恢复，验证未确认产物恢复前不可下载、恢复后可下载且哈希一致、重复恢复不产生重复产物/文件组。

### 10.4 取消、重试与恢复

- **取消**：运行期取消会中止模型调用与工具（`signal`），`prepareBundle` 抛 `office_cancelled` 并丢弃 staging；任务不进入 completed，因此不交付。
- **并发/重试**：同任务同规格的第二次调用复用已发布文件组（`requestHash`），不会出现两组文件；运行层 side-effect ledger 在崩溃重试时先复用上次结果。
- **崩溃**：产物提交沿用既有 pending-commit → 确认流程，`scanPendingCommits` 按引用补确认；提交后字节缺失由交付接口判为 `unavailable`，保留任务历史。

## 10.7 阶段 5C：客户端适配

| 项 | 落点 |
| --- | --- |
| API 层 | `lib/api/office-files.ts`（列表/预览/下载/另存/能力开关）+ `lib/api/endpoints.ts` 路径 |
| 数据源 | `lib/adapters/office-files.ts`（六态归一、载荷构造、`createOfficeTaskSource`），经 `LiveSources` 注入页面 |
| 制作入口 | 聊天附件面板「制作文件」→ `OfficeComposeSheet`：需求输入 + 文件行（md/csv/txt，最多 5 个）+ 幂等键；直接 `POST /agent-tasks`（`agentId=executor`、`taskType=office.file.generate`），契约由服务端注入，不传 `expectedDeliverables` |
| 会话卡片 | `OfficeDeliveryCard`：六态、真实文件名/格式/大小、预览/下载/另存；按 `parentSessionId` 查询渲染，刷新/重启/分页后可恢复 |
| 任务中心 | 已完成的 `office.file.generate` 任务可点开交付详情领取文件；**不显示停止任务按钮**；SSE 结果事件与查询结果按 `taskId` 合并（见 §10.8） |
| 预览 | `OfficePreviewSheet`：txt/md 纯文本、csv 结构化表格（横向滚动），截断提示，下载完整原件 |
| 能力开关 | `GET /` 新增 `capabilities.officeTools`（服务端最小扩展）；客户端据此显隐「制作文件」入口，不读服务端环境变量；开关关闭时已交付文件仍可查看与下载 |
| 下载/另存 | Web 复用鉴权 Blob 下载；原生复用文件缓存 + 系统预览/分享；另存面板允许选择工作区目录与文件名（目录留空表示根目录，服务端按工作区沙箱规则创建目录）；同名同内容幂等，异内容返回 `office_save_conflict` 并把 `existingPath` 带到 UI 给出改名建议，绝不静默覆盖；副本与原件独立 |

数据纪律（与 5B 一致）：查询接口是权威数据源；SSE（既有 `/agent-results/stream`）只触发刷新；任务与会话的关联来自服务端持久化的 `parentSessionId`，**不做模型回复文本匹配**；客户端不接触服务端文件路径；完整文件正文不写入聊天历史。

能力边界（沿用 5B 说明）：通用聊天自然语言派发保留（`delegate_to_bot` 仍可用）；聊天入口能否触发文件制作取决于模型是否选择 `office.file.generate` 任务类型——确定性的制作走「制作文件」入口。

### 10.8 架构验收修复（5C P1/P2）

**P1-1 任务页乱序（查询 / SSE）**

- 两路数据各有所长：查询接口是元数据权威来源（`taskType`、标题、执行者），结果 SSE 是终态与结果摘要的权威来源。两者到达顺序不确定，因此**按 `taskId` 合并**，不再「谁先到谁占坑、后来者按 ID 去重丢弃」。
- SSE 先到：先建占位行展示结果，`listActive` / `listDone` 返回后补齐元数据；SSE 先于所有查询到达时，任务类型在查询返回后补上，「领取文件」入口不会消失。
- 查询先到 / 重复事件：SSE 只覆盖状态与结果，同一 `taskId` 始终只有一行；重复事件幂等。
- 状态不倒退：SSE 已写入的终态记在 `liveResults`，迟到的查询响应只补元数据，不得把状态/结果回退。
- 规则落在 `app/v9/data/task-merge.ts`（纯函数），任务页只负责放进 state。

**P1-2 聊天交付跨会话竞态**

- `refreshOfficeDeliveries` 的每次请求携带三元组（会话 id、`generation` 代次、请求序号）；响应落地前逐项校验，任一项过期即丢弃。
- 切换会话时 `beginSession` **同步清空**旧交付列表并推进代次：A→B 不会短暂显示 A 的卡片；A→B→A 时第一次 A 的迟到响应也进不来。
- 同一会话内多次刷新（SSE 密集事件、用户点重试）由请求序号裁决：后发请求胜出，旧响应不得覆盖新响应。
- 查询失败保持现状（卡片自带重试），后续成功刷新仍能落地；SSE 断线重连后的 snapshot 刷新走同一条路径，重复快照不会产生重复卡片。
- 状态机落在 `app/v9/data/office-delivery-feed.ts`（`useOfficeDeliveryFeed`），聊天页只消费状态与动作。

**P2-1 原消息关联（parentMessageId 不再固定为 null）**

- 制作入口没有现成消息：客户端把 `clientMessageId`（幂等键）作为消息 id 的派生根，`POST /agent-tasks` 在派发前把「制作文件：…」用户消息**幂等落盘**到 `parentSessionId` 对应的会话，并把 `parentMessageId` 写进任务记录。
- 重试复用同一个幂等键：消息 id 相同 → 不重复追加；任务 idempotencyKey 相同 → 返回同一个任务。
- 显式传入的 `parentMessageId` 必须指向该会话里已存在的**用户**消息；否则 400（`invalid_parent_message`），且不创建任务。缺少 `parentSessionId` → 400（`parent_session_missing`）。派发失败且没有留下任务时，本次新追加的消息会被撤回，不留「只有消息没有任务」的假记录。
- 响应体在 `{ task }` 之外新增 `parentMessage`（`{ id, content, createdAt }`）：客户端即时渲染，刷新后从历史读到同一条（id 相同）。交付卡片带 `parentMessageId`，聊天页提供「查看原消息」定位；消息不在已加载的历史页时如实提示先加载更早消息。

**P2-2 历史交付的服务端筛选与分页**

- `GET /agent-tasks` 新增 `taskType`（服务端精确过滤）与 `cursor`（`createdAt|taskId` 复合游标，与倒序排序严格一致，同毫秒创建也不重不漏）；响应新增 `nextCursor`，`null` 表示已到末尾。非法游标显式 400（`invalid_cursor`），不静默从头开始。
- 客户端 `listSessionDeliveries(sessionId, { cursor, limit })` 每页 20 条（上限 50），不再「取最近 50 条再在客户端过滤」；聊天页在还有下一页时显示「加载更早的交付文件」，逐页向更早翻。
- 既有调用方不受影响：不带 `taskType` / `cursor` 时行为与改造前一致（多出的 `nextCursor` 可忽略）。

**P1（二次验收）：幂等键不能跨请求复用**

- 办公制作任务增加**业务请求指纹**：任务类型、会话归属（`parentSessionId`）、制作需求（`goal`）、文件规格（`context` / `parentUserText` 里的文件名、格式、数量）一起做 SHA-256，随任务持久化为 `requestFingerprint`。
- `POST /agent-tasks` 的判定顺序：先按幂等键查已有任务并比对指纹，**再**决定是否追加原消息——
  - 同键同请求：返回 202 + 原任务与原消息，不新增任何记录（网络重试走这条）；
  - 同键不同请求（改需求 / 改文件规格 / 换会话 / 换任务类型）：409 `office_idempotency_conflict`，带原任务 id，且**不产生孤立消息**；
  - 冲突检查先于消息落盘，派发失败时仍沿用上一轮的回滚逻辑。
- 普通 Agent 任务的幂等语义不变：`findByIdempotencyKey` 仍按 Agent + 键复用原任务，不比对指纹、不返回 409；`requestFingerprint` 对它们恒为 `null`。
- 客户端幂等键与**业务签名**绑定（`officeComposeSignature`：需求 + 每个文件的名称/格式/数量）：原样网络重试复用原键；用户改了需求、文件名、格式或文件数量，下一次提交自动换新键，避免把修改后的请求判成同键冲突。
- `submitOfficeCompose` 在 `await createTask()` 前固化「会话 id + `generation` 代次」，返回后逐项校验：创建期间切过会话（A→B、A→B→A）或页面卸载时，任务仍由服务端正常执行，但不写入当前会话的消息、交付列表与滚动位置。

## 11. 明确不做 / 已知取舍

- 不做 DOCX/XLSX/PDF（阶段 6）、PPTX（阶段 7）、在线编辑、外链、自动外发、
  跨任务版本树、历史上传迁移、独立文件中心。
- 5C 客户端入口随 `BLUEBIRD_OFFICE_TOOLS` 显隐，默认关闭；关闭后新建入口隐藏，但历史已交付文件仍可查看下载；`/agent-tasks/*/office-files` 四个接口已登记为 ui。
- 不做在线编辑交付原件；另存得到的是独立副本。
- 沿用**单实例写入假设**（与 `server/data/` 的既有约束一致）；没有跨进程文件锁。
- 首版不承诺模型能单次生成上限大小的内容；限额只是闸门，不是目标。
- CSV 的公式前缀用单引号；不同表格软件对它的呈现不完全一致。
- `md` 首版与 txt 同字节语义，没有 Markdown 规范化。

## 12. 阶段 6A：二进制生成底座与输出计划

本轮只做底座：不新增可见格式入口，也不实现 Word/Excel/PDF 渲染器（属 6B/6C/6D）。
旧的 txt/md/csv 入口保持可用，二进制链路用测试专用格式验证。

### 12.1 格式描述表与渲染器契约

`server/office/spec.js` 的 `FORMATS` 现在同时声明四件事，调用方不再各自硬编码格式清单：

| 字段 | 含义 |
| --- | --- |
| `persistent` | 字节可回读校验（下载/备份/恢复按它判断） |
| `generatable` | 当前能否新建；关闭的格式只保留历史下载 |
| `preview` | `text` / `table` / `none`；`none` 一律不回落成文本预览 |
| `binary` | 二进制容器；校验走格式实现，不做 UTF-8 解码 |

`server/office/renderers/index.js` 给每个格式挂实现，统一提供 `validate`、`render`（同步）、
`renderAsync`（异步）与 `verify`（回读校验）。`availableFormats()` = 声明可生成 ∩ 有实现，
并排除测试格式；`GET /` 的 `capabilities.officeFormats` 与工具参数枚举都取自它。
老服务没有该字段时，客户端只允许 5C 的三种格式（`officeFormatOptions` 做交集，不硬编码放行）。

**测试格式隔离**：`testbin` 只在 `BLUEBIRD_OFFICE_TEST_FORMATS=1` 且 `NODE_ENV != production`
时注册；`capabilityFormats()` 永远排除它，因此它不会出现在能力声明、工具枚举或用户选项里。

### 12.2 异步准备、单次渲染与预算

`service.prepareBundleAsync` 复用同步版的规格、已有组查找、写入器、清单构造与发布，
只改三点：

1. **单次渲染**：不再 `measure + render` 两遍，写入时按实际字节计量；单文件上限由
   writer 的 sink 逐块检查，整组上限由 `createTotalBudgetSink` 累计检查。
2. **异步渲染器**：块/行之间让出事件循环，取消与超时能在中途生效。
3. **并发闸门**：每实例最多 2 个转换（`conversion-queue`），排队时间计入本次转换预算；
   排队期间取消/超时立刻退出，不会留下「排队后突然开始写盘」的后台工作。

提交前依次完成：长度核对 → SHA-256 核对 → **格式容器校验**（`verifyPart`）→ 写准备记录 →
目录 rename。任一步失败都删掉 staging，目标目录从未出现；已发布组永不被失败路径删除。
限额：每组 5 个文件、单文件 5 MiB、合计 10 MiB，另加输入字符数、表格总单元格、文档块数
与每实例并发上限（`LIMITS`）。

### 12.3 结构化 outputPlan

制作入口可提交 `outputPlan: [{ name, format, sourceId? }]`：

- 服务端按与交付完全相同的文件名规则规范化，拒绝重名、未知格式、不可生成格式与空计划
  （`office_output_plan_invalid` / `office_format_unsupported` / `office_format_unavailable`）。
- 计划随任务持久化（`task.outputPlan`），并在任务指令里下发给执行者；
  执行者只拿到当前任务的计划，不能跨任务读取，也不能改目标名称/格式/数量。
- 两道闸：工具准备前与任务提交前，都按「规范化名称 + 格式 + 数量」与提交内容一一匹配；
  实际数量必须与计划数量一致，同一个计划项只能匹配一次（`report.md` 与 `REPORT.md`
  同时出现视为重复交付，不是顺序不同），漏项、多项、错格式、大小写重复一律
  `office_output_mismatch`，不生成/不提交任何文件；文件顺序不影响匹配结果。
- 没有计划的历史任务沿用 5B 规则（模型提交什么就交付什么），行为不变。

**指纹兼容**：任务级请求指纹只在 `outputPlan` 存在时把它加入哈希；没有计划的旧请求
算出的哈希与 5C 逐字节一致，历史任务同键重试不会被误判成「不同请求」。
客户端仍按「需求 + 文件名/格式/数量」轮换幂等键，改规格即换键。

### 12.4 兼容、恢复与回滚

- 旧任务没有 `outputPlan`、旧文件组仍是 `prepared.json` schema v1、旧清单仍是
  `office.bundle.v1`，读取路径不变；备份/恢复继续用同一套清单与字节校验。
- **渲染器版本升级**：清单继续单独记录 `rendererVersion`；同内容请求在版本升级后
  按已发布组记录的旧版本重算一次哈希，相同则复用旧字节，不强制重生成。
- 回滚：先关闭生成入口（`BLUEBIRD_OFFICE_TOOLS`），保留能识别新清单的读取版本；
  不能直接降级到拒绝新格式的旧程序。

### 12.5 本轮明确不做

- 不实现 DOCX / XLSX / PDF 渲染器，不提供 `sources` 的结构化渲染（6B/6C/6D）。
- 不做任意已有 Office 文件的无损修改，不做二进制格式的在线预览（`previewable=false`）。
- 不改任务状态机、文件存储结构与产物提交协议。

## 13. 阶段 6B：可编辑 Word（DOCX）

本轮新增一条用户可操作的路径：选择 Word、模板和文件名，输入会议记录或报告要求，得到可编辑的 `.docx`；
可从原会话和任务中心预览摘要、下载、另存。仅新增文档制作，不做任意 Word 原件编辑、PDF、XLSX、PPTX 或图片嵌入。

### 13.1 DocumentSpec v1（与 Word 库无关）

`server/office/document-spec.js` 定义 `{ version: 1, title?, blocks[] }`，块类型：

| 块 | 字段 | 说明 |
| --- | --- | --- |
| `heading` | `level` 1–3、`text` | 原生 Word 标题样式，`keepNext` 避免标题与正文分离 |
| `paragraph` | `runs[{text,bold,italic}]` 或 `text` | 简写 `text` 归一为单 run |
| `bulletList` / `numberedList` | `items[{text,level?}]` | 项目符号用原生 bullet；编号列表每个列表独立重启 |
| `table` | `columns[]`、`rows[][]` | 表头重复、行不跨页；单元格支持字符串/数字/布尔/空值 |
| `pageBreak` | — | 显式分页 |

上限：10 万字符、1000 块、表格合计 1 万单元格、单表 12 列；错误带字段路径（如 `document.blocks[2].level`）。
校验 fail-closed，不做"尽力修补"。

### 13.2 模板与排版

`server/office/docx/templates.js` 提供 `minutes`（会议纪要）与 `report`（工作报告）两种模板，只决定版式，
不编造日期、负责人或决定。模板随任务持久化（`outputPlan[].template`）、参与业务指纹、传给执行者。

模板解析以**用户计划为权威来源**（按规范化文件名匹配，与模型返回顺序无关）：

- 模型省略 `template` → 自动继承计划里同名文件的模板；
- 模型显式给出与计划冲突的模板 → `office_template_mismatch`（不生成任何文件）；
- 只有用户计划与模型都没给模板时，才用默认 `minutes`；
- 归一化会保留「是否显式提供」标记（`templateExplicit`），避免预校验把「省略」误判成「显式 minutes」；
- 最终生效模板参与生成请求指纹：同一内容、同一模板，无论模型省略还是显式填写，都命中同一组。

排版基线：A4 纵向、页边距 25 mm；正文 11–12 pt；中文宋体/黑体、西文 Times New Roman/Arial 分别声明；
标题 `keepNext`；表格表头 `tblHeader` 重复、行 `cantSplit`；页脚「第 X 页 / 共 Y 页」使用真实 `PAGE` 域。

### 13.3 Worker 与资源约束

- `server/office/docx/render.js` 是唯一 import `docx` 的文件，只在 Worker 线程加载；主线程通过
  `worker-client.js` 拿字节，生成库不会进入客户端包。
- Worker 只接收已校验的 DocumentSpec 与模板名，不读磁盘、不写文件；**父线程独占发布权**。
- 取消、超时、Worker 崩溃都会 `terminate()` 并等待线程退出，再释放 6A 转换队列的槽位；
  迟到消息一律忽略，不会触发提交。内存上限 192 MB（`resourceLimits`）。
- 统一预算：工具超时（20 s）与任务截止时间取较小值，覆盖排队、Worker 启动、渲染与验证，
  父线程保留 800 ms 清理余量。验证与预览都是轻量 ZIP/文本处理，不引入第二套队列。
- 模型输出预算：DOCX 内容随 `office_generate` 参数一次性提交，部署时应把 executor 的
  `maxTokens` 提高到 ≥8000（默认 1200 只适合短文本）；服务端上限仍是 10 万字符 / 1000 块。

### 13.4 容器校验与摘要预览

- 提交前：长度、SHA-256、DOCX 容器（`[Content_Types].xml`、`_rels/.rels`、`word/document.xml`、
  wordprocessingml 主文档类型、`<w:document>`/`<w:body>`、正文非空）。只看 ZIP 头不算通过。
- 下载/备份/恢复共用同一套校验；历史 DOCX 的读取不依赖生成开关。
- 预览用 mammoth 从已确认原件提取限长纯文本（64 KiB 截断），返回 `note: 内容摘要，排版以下载文件为准`；
  提取失败返回 `office_preview_unavailable`，下载与另存仍可用。未知二进制不回落文本预览。

### 13.5 能力开关与兼容

- `capabilities.officeFormats` 仅在 `BLUEBIRD_OFFICE_DOCX=1` 时包含 `docx`；默认关闭。
- 老服务没有 `officeFormats` 时客户端仍只允许 txt/md/csv；关闭生成后历史 DOCX 仍可预览、下载、备份。
- 旧任务没有 `outputPlan` 时按 6A 规则放行；改模板会改变请求指纹（同键不同模板 → 409，客户端换新键）。
- 测试同步点 `BLUEBIRD_OFFICE_WORKER_TEST_HOOKS=1` 只用于复现取消/超时/崩溃，生产进程不会启用。

### 13.6 样例与未完成项

- 样例：`docs/samples/office-6b/minutes.docx`、`report.docx`（虚构数据，生产渲染器生成，可重新生成）。
- 当前环境无 Word/LibreOffice，视觉验收（打开截图、跨页表格与页码目视检查）保留待办；
  自动验证已覆盖容器、结构、中文/列表/表格回读与完整 HTTP 链路。
- 不做 DOCX 原件修改、PDF/XLSX/PPTX、图片嵌入与模板导入。

## 14. 阶段 6B+1：分页预览底座（原型）

6B+1 只交付内部命令与测试，不开放生产入口。分页预览的技术路线、离线引擎包与字体、
隔离与资源约束、实测数据与排版核对结论见 **`docs/office-preview-engine.md`**；
全页截图与缩略总览见 `docs/samples/office-preview/`。
既有 `GET /preview` 文本摘要接口与 `server/office/preview.js` 保持不变；
6B+2 再接入服务契约、缓存、开关与鉴权。

## 15. 阶段 6B+2：文档分页预览服务

6B+2 在 6B+1 底座之上开放服务端接口（开关 `BLUEBIRD_OFFICE_PAGE_PREVIEW=1`，默认关闭）：
`POST/GET /page-preview`、`GET /page-preview/pages/:page`、`GET /page-preview/search`，
逐次复用 `requireReadyFile` 鉴权，私有磁盘缓存（256 MiB / 24h / LRU / 原子发布 / 损坏单条失效）、
同键并发合并与同页去重、短期阅读租约、按页并发与像素预算、重启隔离标记、搜索限制与日志脱敏。
契约、客户端续租约定、降级表、实测与未验证项见 **`docs/office-preview-service.md`**；
6B+3 可直接使用的请求/响应样例见 `docs/samples/office-preview/service/`。
旧 `GET /preview` 摘要与下载/另存保持不变；私有 PDF 不暴露为下载接口，缓存目录不进入备份。

## 16. 阶段 6C1：可编辑 Excel 工作簿生成引擎（服务端独立模块）

6C1 交付服务端独立引擎、内部渲染适配、离线样例与专项测试；当时未改 UI、HTTP、
任务接口或旧 `unknown-format` 行为。**6C2（§17）已在此引擎之上注册生产格式、接入
任务交付与只读窗口接口**；6C3 已在 V9 接入内置只读网格（见 `docs/office-workbook-reader.md`）。旧 `requestHash`、`outputPlan`
与文本/CSV/DOCX 链路保持原样。

### 16.1 选型与依赖结论

| 方案 | 许可证 / 体积 | 小样验证结论 |
| --- | --- | --- |
| 沿用 `xlsx@0.18.5`（仓库已有） | Apache-2.0，约 7.5 MB 未压缩 | 能写多表与 `autoFilter`；社区版写入**不保留**字体/填充/边框（`styles.xml` 只有 1 个默认字体、2 个默认填充、无边框，仅数字格式可用）；`!views` 冻结不落到 `<pane>`；写在 `aoa_to_sheet` 后的公式对象不会产出 `<f>`/缓存。能力不足，不能沿用。 |
| `ExcelJS@4.4.0`（临时隔离目录评估，未写入本仓依赖） | MIT，`node >=8.3.0`，未压缩约 21.8 MB | 具备多表、冻结、筛选、样式、原生公式与 result 缓存；但会新增 1 个直接运行时依赖并带入 **193 个包 / 约 46 MB** `node_modules`（`archiver`、`unzipper`、`tmp`、`uuid` 等），且 ZIP 条目时间戳为生成时刻（实测为当前系统时间），字节确定性仍需后处理。对 6C1 的窄 OOXML 子集过重。 |
| **采用：零新增依赖的固定 OOXML 写入器** | 仅 Node 内置 `zlib` + 仓库现有代码；`package.json`/`package-lock.json` 零改动 | 只生成 8 个公共部件 + 每表 1 个工作表部件（`[Content_Types].xml`、`_rels/.rels`、`docProps/{core,app}.xml`、`workbook.xml`、`workbook.xml.rels`、`styles.xml`、`sharedStrings.xml`、`worksheets/sheetN.xml`）；固定 12 个 `cellXfs`、白名单字段、固定 ZIP 时间戳。Node `>=22`（与仓库 `engines` 一致），生成器只在服务端 Worker 加载，不向客户端打包。 |

现有 `xlsx` 依赖继续留给 `server/doc-parse.js` 与独立回读（测试/样例脚本），**生成路径完全不使用它**，因此不会出现「只用生成库自己验证自己」的循环。

### 16.2 代码布局与调用边界

| 文件 | 职责 |
| --- | --- |
| `server/office/workbook-spec.js` | 纯规格：白名单、计数/限额、字段路径报错、规范化、稳定指纹；不读盘、不渲染、不 require 表格库 |
| `server/office/xlsx/zip-writer.js` | 确定性 ZIP 写入（store/deflate、固定 1980-01-01 时间戳、无 ZIP64） |
| `server/office/xlsx/render.js` | **唯一组装 OOXML 的文件，只在 Worker 加载**；原生类型、公式+缓存、样式/列宽/行高、超 5 MiB 拒绝 |
| `server/office/xlsx/container.js` | 独立于生成器的容器/XML 核验：部件白名单、内容类型、关系、sheet 映射、样式与共享字符串计数、公式范围与缓存逐格重算 |
| `server/office/xlsx/worker.js`、`worker-client.js` | 可终止 Worker 与父线程客户端：取消/超时/崩溃先 `terminate()` 并等退出，再 reject；迟到消息忽略 |
| `server/office/renderers/xlsx.js` | 内部适配 `validate` / `renderAsync` / `verify`，形状对齐 DOCX 渲染器；6C2 起已注册进 `renderers/index.js`（见 §17） |
| `scripts/office-xlsx-samples.js` | 用正式渲染器离线生成并用两套独立实现回读两份样例；`--check` 只读核验 |
| `tests/office-xlsx-6c1.test.js` | 227 项专项验收：规格/反例/边界/ST_Xstring/公式缓存/时间预算/Worker/容器攻击/样例/旧兼容/性能 |

**并发槽边界**：`renderAsync` 不申请 `conversion-queue`。调用方（6C2 的
`prepareBundleAsync` 或测试）在整次转换外层 `queue.acquire()` 一次，与 DOCX 的调用方式
一致；专项测试在 `max=1` 且父线程已持槽时仍能完成渲染，证明不会重复占槽。
Worker 测试同步点仅在 `BLUEBIRD_OFFICE_WORKER_TEST_HOOKS=1` 生效：
`test.delayMs`、`test.crash='exit'`、`test.readyBarrier`（SharedArrayBuffer，进入任务后写 1
唤醒父线程，用于确定性取消时机，不依赖机器速度）。

### 16.3 WorkbookSpec v1

```json
{
  "version": 1,
  "sheets": [{
    "name": "费用明细",
    "freezeHeader": true,
    "autoFilter": true,
    "columns": [
      {"key": "date", "title": "日期", "type": "date"},
      {"key": "dept", "title": "部门", "type": "text"},
      {"key": "amount", "title": "金额", "type": "money"}
    ],
    "rows": [["2026-12-01", "研发", 1250.5], ["2026-12-02", "设计", -50]],
    "totals": [{"column": "amount", "op": "SUM"}]
  }]
}
```

- 顶层只允许 `version`（必须 `1`）、`sheets`；工作表只允许 `name`、`freezeHeader`、
  `autoFilter`、`columns`、`rows`、`totals`；列只允许 `key`、`title`、`type`；合计只允许
  `column`、`op`。任何 `formula`/`hyperlink`/`path`/`macro` 等未知字段都按字段路径
  （如 `sheets[0].columns[0].formula`）以 `office_workbook_invalid`(400) 拒绝，不静默忽略。
- `freezeHeader`、`autoFilter` 省略时默认 `true`；显式必须是布尔值。`rows`、`totals`
  省略时归一为 `[]`；`columns` 必须是非空数组。列标题去除首尾空白后必须非空；列 `key`
  原样保留（不裁剪），同一表内唯一。
- 表名：非空（纯空白视为空）、最多 31 个 UTF-16 单元；拒绝 Excel 禁用字符
  `\ / ? * [ ] :`、C0/C1 控制符、非法 XML 字符、孤立代理项、首尾单引号；忽略大小写重名拒绝。
- 单元格只接受与列类型严格匹配的 JS 值或 `null`：`text` 字符串、`number`/`money`/`percent`
  有限数字（整数必须为安全整数，拒绝 `NaN`/`Infinity`/`±Infinity`/超出 `±(2^53-1)` 的整数）、
  `date` 合法 `YYYY-MM-DD`、`boolean` 布尔值。**`undefined`、稀疏数组空洞不当作空白**，
  只有 `null` 是空白；`""`、`0`、`false` 各自保留。

| 限额 | 值 | 检查时机 |
| --- | --- | --- |
| 工作表 | 1–8 张 | 展开前按 `sheets.length` |
| 列 | 每表 1–64 列 | 展开列对象前 |
| 数据行 | 每表 0–10000 行 | 展开行/单元格前 |
| 单元格 | 整本 ≤100000，含表头、合计行与空值，按矩形 `列数 × (1 + 数据行数 + 是否有合计)` 计 | 每表展开前累计，超限即拒绝 |
| 单文本 | ≤4096 个 UTF-16 单元（emoji 计 2） | 单元格文本、列标题、列 key |
| 规格大小 | 原始与规范化序列化后均 ≤4 MiB UTF-8 | 最外层入口先于字段白名单 |
| 合计条目 | 每表 ≤64 项 | 展开前 |

超限统一 `office_workbook_limit_exceeded`(413) 并带 `details.path`，不做静默裁切。错误不回显
整行/单元格内容（details 只放路径、期望类型、长度/计数等元数据）。

**规范化与指纹**：`normalizeWorkbookSpec` 输出只含白名单字段的对象，可再次输入且幂等；
`totals` 按列顺序归一。`workbookFingerprint` =
`SHA-256(UTF-8(stableStringify(规范化规格)))`：对象键顺序无关；表顺序、列顺序、行顺序、
标题/key/类型、值、冻结/筛选、合计均参与；不包含 ZIP 时间戳或渲染器版本。6C1 不改变旧
`spec.requestHash` / `RENDERER_VERSION`。

### 16.4 原生类型、公式与样式

| type | 写入方式 | 显示 / 语义 |
| --- | --- | --- |
| `text` | `sharedStrings` + `t="s"` | 字符串原样保存（前导零、手机号、超长整数、空串；以 `=`/`+`/`-`/`@` 开头也只是文本，不加前缀、不写 `<f>`） |
| `number` | 数值 `<v>`（无 `t`） | `General`，右对齐，`-0` 归一为 `0` |
| `money` | 数值 `<v>` | `"¥"#,##0.00;[Red]-"¥"#,##0.00`，两位小数，右对齐 |
| `percent` | 数值 `<v>` | `0.0#%`，`0.125` 显示 `12.5%`，右对齐 |
| `date` | 数字序列 `<v>` | `yyyy-mm-dd`；Excel **1900 日期系统**（`date1904="false"`），范围 `1900-01-01..9999-12-31`，只接受真实公历日期 |
| `boolean` | `t="b"` + `1/0` | 原生 TRUE/FALSE，居中 |
| `null` | 仅样式 `<c r s/>` | 表格内带边框的空白单元格，无 `<v>`；与 `0`/`false`/`""` 严格区分 |

日期序列号用纯 UTC 算术（`Date.UTC`），不经过本地时区：`1900-01-01=1`、`1900-02-28=59`、
`1900-03-01=61`（保留 Excel 不存在的 1900-02-29 序列 60 空档但不生成它）、`2026-12-01=46357`、
`9999-12-31=2958465`；`1900-02-29`/`2100-02-29` 等被拒绝。1900-01-01 至 1900-02-28 用
1899-12-31 起算，之后用 1899-12-30 起算；跨时区子进程实测序列一致。

**SpreadsheetML `ST_Xstring` 语义（架构复核 P1）**：SpreadsheetML 字符串里 `_xHHHH_` 是特殊转义
序列（解码为 UTF-16 码元 HHHH），因此字面量出现该形状时，必须把它的前导下划线保护成
`_x005F_`，且只处理**原始输入**一次：

| 位置 | 类型 / 处理 |
| --- | --- |
| 共享字符串 `<t>`（单元格文本、列标题/表头） | `ST_Xstring`：先 `encodeXstring`（`_x0041_ → _x005F_x0041_`、`ID_x000A_99 → ID_x005F_x000A_99`、`_x005F_ → _x005F_x005F_`），再做 XML 实体转义；回车写 `&#13;`，换行/制表原样 + `xml:space="preserve"` |
| `xl/workbook.xml` 的 `<sheet name>` | `ST_Xstring`：同样先保护 `_xHHHH_` 字面量再做 XML 属性转义 |
| `docProps/app.xml` 的 `TitlesOfParts`（`vt:lpstr`） | 扩展属性普通字符串，**不是** SpreadsheetML `ST_Xstring`：只做 XML 转义，不写 `_x005F_`；不承载内容回读 |
| 公式 `<f>`、数字格式/样式常量 | 公式语法 / 样式常量，不是 `ST_Xstring`：只做 XML 转义；6C1 公式仅服务端生成的 `SUM/AVERAGE/COUNT`，不写用户文本 |

编码器按字符位置扫描（正则 `^_[xX][0-9a-fA-F]{4}_$`），游标落在结尾下划线上继续判断，因此
相邻/共享下划线的字面量（如 `_x0041_x0042_`）两个前导下划线都会被保护，而生成的 `_x005F_`
不会被再次处理；原始规格值与规范化结果始终是用户原文。独立核验器在 XML 实体解码后按同一
语义**单次**解码 `_x[0-9A-Fa-f]{4}_`（左到右消费 7 个字符、不回头重扫）：`_x005F_x0041_`
解为 `_x0041_` 而不是 `A`，`_x005F_x005F_` 解为 `_x005F_`；`SheetJS` 与独立容器核验均回读
`_x0041_`、`ID_x000A_99`、`_x005F_`、相邻/共享下划线、大小写十六进制、`_X0041_`、中文、
真实 CR/LF、空格与公式样文本的原文。

**totals**：只允许 `{column, op}`，`op ∈ SUM|AVERAGE|COUNT`；`column` 必须引用当前表列且类型为
`number|money|percent`；同一列不能重复；不允许空数据表定义合计；不跨表、不跳过数据行。
合计只占表格最后一行，公式形如 `SUM(C2:C5)`（XML `<f>` 不带 `=`），同时写缓存 `<v>`。

- `null` 不参与 SUM/AVERAGE/COUNT；`0` 参与 COUNT 与 SUM/AVERAGE；`COUNT` 始终写整数。
- 全空列：`SUM` 缓存 `0`；`COUNT` 缓存 `0`（整数）；`AVERAGE` 写 `t="e"` 且缓存 `#DIV/0!`。
- **缓存写同一公式的未舍入数值（架构复核 P1）**：所有数值列（含 `money`）的 SUM/AVERAGE 缓存
  与 `<f>` 在 IEEE-754 双精度下重算的结果一致，`-0` 归一为 `0`；金额的两位小数只由 `numFmt`
  `"¥"#,##0.00;[Red]-"¥"#,##0.00` 控制，**不对缓存单独舍入、不把公式改成 `ROUND`**。
  例：`money` 列 `1.005` 与 `0` 的合计缓存写 `1.005`（Excel/Calc 重算后内部值也是 `1.005`，
  显示为 `1.01`）；`-1.005` 缓存 `-1.005`；`0.1+0.2` 缓存 `0.30000000000000004`；平均值
  `(1.005+0)/2` 缓存 `0.5025`。容器核验按同一行序用 `===` 严格比较（仅归一 `-0`），
  **无容差、无舍入**；`1.01` 或 `0.3` 篡改缓存都会被拒绝。

**版式**：表头深蓝底（`1F4E78`）白字加粗、居中换行、行高 28；数据区细边框；文本左对齐
并开启 `wrapText`，日期/数值/金额/百分比右对齐，布尔居中；合计行浅蓝底（`DDEBF7`）加粗、
顶部双线、行高 24，其余列为同款空白。固定 12 个 `cellXfs`，不逐格创建样式。列宽按中英文
显示宽度（CJK/全角/emoji 记 2）估算并限制在 9–44 字符；长文本在 44 封顶换行并按行数估算
行高（`6 + 16×行数`，上限 180）。默认冻结首行（`ySplit=1`、`topLeftCell=A2`）与
`autoFilter`（`A1:最后列(表头+数据行)`，不含合计行）；关闭对应布尔值则不写 `<pane>`/
`<autoFilter>`。不合并单元格，不生成超链接、外部关系、宏或图片。

### 16.5 确定性、Worker 与资源边界

- 同一规范化规格在同一 Node/zlib 环境下两次渲染逐字节一致：部件顺序固定、ZIP 时间戳固定
  为 1980-01-01 00:00:00、`docProps` 时间固定；指纹与字节都不依赖 ZIP 时间戳。跨 Node/zlib
  版本 deflate 流可能有差异，但工作簿语义与指纹不变。
- 父线程 `validate` 做有界的纯规格校验（输入 ≤4 MiB、≤100k 单元格）；规范化会再次在 Worker
  内执行后才组装，防止绕过。**重生成与压缩全部在 Worker**：资源上限 `maxOldGenerationSizeMb=192`、
  `maxYoungGenerationSizeMb=32`；超时 `office_timeout`(504)，取消 `office_cancelled`(409)，
  崩溃 `office_worker_failed`(500，退出码在 details)，Worker OOM `office_worker_oom`(413)。
- **绝对截止时间预算（架构复核 P1）**：`renderAsync` 只在 `ctx.remainingMs` 省略（`undefined`）
  时使用 `20000ms` 默认值；显式 `0`、负数、`NaN`、`Infinity`、`null`、字符串、非数字等非法/
  非正值在启动 Worker 前直接 `office_timeout`(504)。入口把相对预算换算成
  `performance.now()` 时基的绝对 `deadlineAt` 并传给 Worker：启动、等待结果、`terminate()`
  清理与 sink 写入共用它，**不再把 1ms 等短预算放大到 500ms 下限**。客户端固定保留
  `CLEANUP_MARGIN_MS=800` 清理余量：剩余预算 ≤800ms 时启动前提前失败；工作窗口截止为
  `deadlineAt - 800ms`，结果必须在此之前到达，`terminate()` 等线程退出后若已超过绝对截止时间
  仍按超时拒绝；取消/崩溃错误语义保持不变。Worker 已在 deadline-800ms 之前返回后，渲染器在
  写任何字节前复核绝对截止时间，随后按 64 KiB 分块**同步**写入 sink（不 `await` 让出，分块前
  与全部写完后都检查同一 deadline 与 `AbortSignal`），预算不足不会写出成功结果；失败路径
  由 service 中止 staging，不发布半成品。整组 10 MiB / 5 文件预算仍由 6C2 的 service 层控制
  （本轮不放宽、也不新增）。
- 缓冲阶段内存边界：Worker 内同时存在规范化规格、共享字符串/XML 部件字符串、deflate 临时
  缓冲与最终 Buffer；规格 4 MiB / 单元格 100k 的硬上限把它们限制在 Worker 堆内；Worker 内
  先检查最终字节 ≤ 现有单文件 5 MiB（`spec.LIMITS.maxFileBytes`），超限抛
  `office_limit_exceeded`(413)，不返回半成品。父线程拿到的是单个 ≤5 MiB 的转移 ArrayBuffer，
  再核对一次长度后写 sink，返回值按实际写入字节数计。
- `finish()` 先 `worker.terminate()` 并等待线程退出，之后才 reject/resolve；调用方在
  finally 释放队列槽，因此取消/超时/崩溃不会带着半成品或 detach 的 Worker 回到队列。
  测试覆盖：父线程持 `max=1` 槽渲染不重复占槽；确定性屏障取消、超时（Worker 已启动后延迟
  回调越过工作窗口）、`process.exit(7)` 崩溃均无字节写出，队列归零，随后正常渲染成功；
  显式预算 `0` 连续两次、负数、`1ms`、`800ms`、`NaN`、`Infinity`、字符串、`null` 及
  worker-client 直接 `timeoutMs=0/-1/NaN/Infinity/字符串/1/800`、过期 `deadlineAt` 都在启动
  Worker 前失败（readyBarrier 保持 0、sink 0 字节）；省略预算/显式 `undefined` 走默认预算并
  成功；关闭 `BLUEBIRD_OFFICE_WORKER_TEST_HOOKS` 后 crash/delay 钩子被忽略。

### 16.6 独立容器核验（`verify` / `inspectXlsx`）

`server/office/xlsx/container.js` 不依赖生成器：用已有只读 ZIP 读取器解包后，先按固定白名单
拒绝一切额外部件（宏、外部链接、嵌入对象、未知部件），再核验：

1. 所有 XML/关系部件良构：单根、标签配对、属性双引号、实体合法；拒绝 DOCTYPE/ENTITY/
   注释/CDATA/未知实体。
2. `[Content_Types].xml` 的默认类型与每个部件 Override 类型精确匹配，拒绝 macroEnabled/
   `vnd.ms-excel` 等内容类型；包级关系只允许 officeDocument + core/app 属性且目标固定；
   workbook 关系只允许 worksheets/styles/sharedStrings，全部为包内相对目标。
3. `workbook.xml`：`workbookPr` 非 1904（只支持 1900 日期系统）、`calcPr.fullCalcOnLoad="1"`；
   工作表 `name` 属性按 `ST_Xstring` 单次解码（`_x005F_...` 只消费一次）后再查重/回传；名称不重复、
   数量与关系和工作表部件一一对应（拒绝未被引用的 worksheet 关系/缺部件）。
4. `styles.xml` 的 `cellXfs count` 与实际 `<xf>` 数一致，单元格 `s` 索引不越界；
   `sharedStrings.xml` 的每项先 XML 实体解码再 `ST_Xstring` 单次解码，`uniqueCount`、`count`
   与实际条目及跨表引用数一致；`inspectXlsx(buf, {includeStrings:true})` 仅供测试核对解码值。
5. 每个工作表：`dimension` 与实际最大行列一致；行号严格递增、单元格列严格递增且不重复；
   `t` 只允许缺省/`s`/`b`/`e`；字符串索引、布尔 0/1、有限数值、公式错误值 `#DIV/0!` 合法。
6. 公式只允许 `SUM`/`AVERAGE`/`COUNT` 加同列范围（正则 `^(SUM|AVERAGE|COUNT)\(([A-Z]{1,2})(\d+):([A-Z]{1,2})(\d+)\)$`，
   且起止列字母必须相同、支持 Z/AA/BL，最多 BL 列），必须同时有缓存值；公式只能在最后一行，范围从第 2 行到合计上一行，跳过表头
   与合计行、不跨表；独立重算 SUM/COUNT/AVERAGE，按同一行序严格比较缓存（仅归一 `-0`），
   核对 `#DIV/0!`、COUNT 整数与未舍入 IEEE 原值；**无容差、无金额舍入**。
7. `autoFilter` 必须从 A1 起、覆盖全部列且范围恰好到数据末行（有合计时不含合计行）；
   `<pane>` 只允许首行冻结 `ySplit=1/topLeftCell=A2/state=frozen`。

反例测试覆盖：随机/截断字节、追加 `vbaProject.bin`/未知部件、`TargetMode=External`/绝对
URL 关系、宏内容类型、篡改缓存/跨列公式/加运算符/数据区公式/缺缓存、全空 AVERAGE 错误缓存
被改 0、金额半分缓存 `1.005/-1.005` 被改为显示值 `1.01/-1.01`、浮点缓存
`0.30000000000000004` 被改为 `0.3`（验证无容差）、删除工作表或其关系、XML 截断/DOCTYPE/
非法实体、共享字符串计数篡改。

### 16.7 样例、测试与性能实测

- 样例：`docs/samples/office-xlsx/expense-ledger.xlsx`（2 表，费用台账）与
  `project-tracker.xlsx`（项目跟踪，前导零/真假值/空白/公式样文本），预期单元格/公式/值见
  `docs/samples/office-xlsx/README.md`。重建：`node scripts/office-xlsx-samples.js`；
  只读核验：`node scripts/office-xlsx-samples.js --check`。
- 专项：`node tests/office-xlsx-6c1.test.js`（227 项，自定义 runner，已登记
  `scripts/test-coverage-baseline.json`）。回归：`office-binary-6a`、`office-docx-6b`、
  `office-docx-e2e`、`office-files`，以及文档同步/依赖/类型检查；远端 CI 全量。
- 性能（Windows 本机、Node v22.23.4、串行一次 1000 行 × 10 列 = 10020 单元格 / 5 公式）：
  专项日志输出 `[xlsx-perf]`，一次实测 `renderMs=279.8`、`verifyMs=120.8`、
  `sheetJsReadMs=131.8`、输出 `51596` 字节、进程 RSS 基线 `112.2 MB` / 峰值 `132.1 MB`
  （增量 `19.8 MB`）、事件循环最大延迟 `16.58 ms`；渲染后队列 `active=0, queued=0`、
  Worker 已退出、临时目录已清理。时间/RSS 与机器负载相关，测试只设宽松回归阈值，不设硬性
  SLO。

**未验证项 / 已知限制**：本轮修复环境未再次由本代理打开桌面 Excel 或 LibreOffice，**未重复做
视觉截图、字体渲染、列宽/换行目视检查与手动重算**；三个 P1 的 LibreOffice 复现由架构复核提供，
本代理用 SheetJS、独立容器/XML 核验与确定性 Worker 屏障回读验证。6C2 的任务接入、
预算/计划/交付与 HTTP 分页接口见 §17；6C3 的 V9 制作面板与虚拟化只读网格见 `docs/office-workbook-reader.md`。


## 17. 阶段 6C2：Excel 任务生成、交付与只读数据接口

6C2 在 6C1 引擎之上只动服务端：注册 `xlsx` 格式、接入既有任务/工具/交付/备份链路，
并新增 XLSX 摘要与工作表窗口 HTTP 接口。**未改 `desktop-win/`、V9 前端、Word 分页
引擎、PDF、旧客户端或旧格式协议**；不新增依赖，不安装 Office/LibreOffice，不解析
任意上传文件（只处理交付路由已确认的任务产物）；6C3 只读网格见 `docs/office-workbook-reader.md`。

### 17.1 注册、能力、开关与工具输入

- `spec.FORMATS.xlsx`：`.xlsx`、MIME `application/vnd.openxmlformats-officedocument.spreadsheetml.sheet`、
  `binary:true`、`persistent:true`、`preview:"workbook"`、`flag:"xlsx"`；`renderers/index.js`
  始终挂载 `xlsx` 实现（历史读取/校验/备份不依赖生成开关）。
- 开关：新生成同时要求 `BLUEBIRD_OFFICE_TOOLS=1` 与 `BLUEBIRD_OFFICE_XLSX=1`（默认关），
  与 DOCX、分页预览开关独立。关闭时 `officeFormats`/工具枚举/提示不含 xlsx，新建返回
  `office_format_unavailable`；已交付文件仍可列表、摘要、窗口、下载、另存、备份与恢复。
  `GET /` 新增独立能力（始终声明，不受生成开关影响）：

  ```json
  "workbookPreview": {"available": true, "formats": ["xlsx"], "maxRows": 100, "maxColumns": 32, "maxCells": 2000}
  ```

  老服务缺该字段时，6C3 客户端退回下载/另存，不发送窗口请求。
- 工具 `office_generate` 的 schema/描述按加载时能力动态生成：仅当 xlsx 可生成时暴露
  `workbook` 字段并提示 WorkbookSpec v1；`EXECUTOR_BOT_PROMPT` 同样按开关追加 workbook
  约束。`server/office/spec.js` 对 `format:"xlsx"` 只接受 `{format,name,workbook}` 三个
  文件字段（未知字段/正文伪装/DOCX 模板/workerTest/预算/路径/开关全部入口拒绝），
  `tool-office-generate.validate` 同时拒绝 `files` 以外的顶层参数；归一化结果不含内部键，
  可再次输入（工具 validate → handler 二次规范化）。工具结果仍只返回名称/格式/大小，
  不含字节、整行数据、路径或 blobKey。
- `outputPlan` 仍只表达文件级意图（名称/格式/数量/sourceId 原语义），按规范化名称、
  数量、格式一一匹配；重复/漏项/多项错格式在两道路由闸拒绝。旧（无 xlsx）请求指纹与
  历史 `prepared.json` 逐字节不变；xlsx 文件指纹 = 稳定序列化
  `{format,name,workbook,xlsxRendererVersion}`，`rendererVersion` 清单字段仍为 `"1"`。

### 17.2 交付、预算、备份与缓存核验

- 生成继续走 `office.file.generate → executor → office_generate → office.bundle.v1 →
  prepareBundleAsync`：一次调用一组文件、一份清单；单次渲染、现有 conversion-queue
  外层占槽一次（渲染器不二次占槽），排队/Worker/清理/写入计入绝对预算；单文件 5 MiB、
  整组 10 MiB、最多 5 文件按实际写盘字节生效。取消、超时、Worker 崩溃或组内任一文件
  （含最后一份）失败都 abort staging，整组不可见。已实测混合组 XLSX+CSV 与
  XLSX+DOCX 成功交付；模型跳过工具、提交非法 workbook、计划名称不匹配、混合组第二份
  非法时任务 `failed`、`errorCode=office_delivery_missing`、无 office 产物；重复同键
  POST 返回同一任务且清单仍 1 份。
- 交付路由保留 `requireAuth`、任务归属、提交清单和逐文件长度/SHA-256 校验；任何缓存、
  版本或窗口请求都先验证本次访问资格。xlsx 不再走主线程 `verifyBundle → renderers.verify`
  的同步解压：`office.resolveVerifiedFile(..., {skipFormats:['xlsx']})` 仍一次读回全部文件
  并核对长度/哈希、同步校验非 xlsx 容器；xlsx 容器校验由可终止 Worker 首次提解析完成。
  实测主任务摘要/首窗/连续 10 窗/三次并发的 `renderers.verify('xlsx')` 主线程调用为
  **0 次**；冷摘要 Worker 解析 1 次，缓存命中窗口解析 0 次，三次同键并发冷缓存解析 1 次。
- 解析缓存（`server/office/xlsx/workbook-service.js` + `workbook-worker*.js`）：
  - 仅内存、不落盘、不进备份；键 = `xlsx-extract-v1:<实际字节 SHA-256>`，值 = 已校验摘要
    + 紧凑工作表结构（不含原始 XML/ZIP 字节）。首次解析前由 `container.extractWorkbook`
    完整执行原容器/关系/公式缓存/`ST_Xstring` 校验；版本号 `wb1_<sha256>`。
  - 上限 32 MiB、空闲 5 分钟、LRU；单条超过 8 MiB（或容量）直接绕过缓存；占用口径为
    `v8.serialize({summary,sheets}).byteLength`（测试中可用注入 `measureEntry` 验证 LRU/
    过期/绕过）。`stats()` 暴露 hits/misses/parses/parseErrors/bypassed/evictions/expired/
    abandoned/lateIgnored/cacheEntries/cacheBytes/active/inFlight。
  - 全服务在途解析最多 1 个；同键并发共享一个 job（不重复启动 Worker）；等待者可独立
    取消/超时，最后一个离开时 abort 在途 Worker 并等待 terminate 退出；迟到结果按
    job 状态丢弃，不写缓存、不返回；失败清空 inFlight 且下一次请求可重新解析。
  - 大条目绕过缓存时仍只在 Worker 内解析/校验，主线程只在缓存结构上切片窗口（缓存命中
    不重建整本 JS 对象），不把整本工作簿发给客户端。
- 备份/恢复：`backup.verifyOfficeBundles` 在长度与 SHA-256 之后对 xlsx 追加受限 OOXML
  容器校验（`office_blob_container_invalid`，失败关闭）；只读指定快照/恢复目录；新内存
  索引不写生产目录、不进快照；旧快照无新索引仍可恢复。下载、另存、备份恢复、重启新进程
  下载四份字节 SHA-256 与清单一致（实测 `c1cb1628…` 见测试日志）。

### 17.3 HTTP 接口契约（只读）

接口均基于 `/agent-tasks/:taskId/office-files/:fileId`，响应 `Cache-Control: private, no-store`；
错误继续走 `{ error, code, ...白名单字段 }`，日志不记录单元格、查询原文、token 或路径。
可复制请求/响应 JSON 见 `docs/samples/office-xlsx-service/`（由 `expense-ledger.xlsx` 实际解析生成）。

- `GET /preview`：旧字段（`fileId/name/format/mime/sizeBytes`）保留；XLSX 返回
  `kind:"workbook"` + 不透明 `version` + `sheets[]`：`{sheetIndex(0起), name, rowCount(仅数据行),
  columnCount, columns:[{title,type[,titleTruncated]}], freezeHeader, autoFilter, hasTotals}`。
  类型仅从 XML 样式/值确认（`date/text/number/money/percent/boolean`），无法可靠恢复标
  `unknown`；不读取/猜测任务输入列 key；不返回任何行数据/整本正文。标题 UTF-8 上限
  256 字节、完整码点截断。
- `GET /sheet-window?version=…&sheetIndex=0&rowOffset=0&rowLimit=50&colOffset=0&colLimit=12`：
  `version` 必填；其余默认如上；偏移从 0 起且表头/合计不计入数据行；整数只接受单个规范
  十进制（`0|[1-9][0-9]*`），拒绝重复参数/数组、负数、浮点、前导零、未知参数；行≤100、
  列≤32、`rowLimit*colLimit`≤2000，超限在解析工作簿前 400。工作表越界 400；旧版本 409
  `office_workbook_version_stale` 带 `currentVersion`/`version`；非 XLSX **415**
  `office_workbook_unsupported`；权限/任务/交付状态沿用 401/404/409 原语义。
  成功响应字段：`version,sheetIndex,rowOffset,colOffset,windowRows,windowColumns,
  rowCount,columnCount,columns,rows,totals?,nextRowOffset,nextColOffset`。`rows` 每格
  `{type,value,text,truncated?}` 或整格 `null`（空白）；空文本 `""` 与 `0`/`false` 区分；
  日期 `value/text` 为 UTC 1900 系统换算的 `YYYY-MM-DD`；金额/百分比 `value` 为未舍入
  原生数、`text` 按工作簿格式（1.005 → value `1.005` / text `¥1.01`；0.125 → value
  `0.125` / text `12.5%`）；文本 `_x0041_`/`ID_x000A_99` 不二次解码；公式样文本仍是文本。
  `totals` 只覆盖窗口列（与列对齐，非合计列 `null`；窗口内无合计则省略），项为
  `{op,type,value,text}`，只含服务端已校验缓存与 op（无公式串/客户端不执行），全空列
  AVERAGE 为 `{op:"AVERAGE",type:"error",value:"#DIV/0!",text:"#DIV/0!"}`。
  响应预算 512 KiB UTF-8：单元格文本最多 4096 字节完整码点截断并标 `truncated:true`，
  必要时二分减少实际行数且至少返回 1 行，游标 `nextRowOffset` 精确推进；`nextColOffset`
  指向下一列块；原件永不截断。空表返回 `rows:[]`、`rowCount:0`、游标 `null`。
- `scripts/api-capability-registry.json` 的 `office-files` 族 `sheet-window` 已于 6C3
  转为 `ui:true`（消费者：`lib/api/office-files.ts`、`lib/adapters/office-files.ts`），
  `verify-api-capabilities` 通过；AGENTS 登记块由脚本刷新。

### 17.4 验收、样例、性能与限制

- 样例：`docs/samples/office-xlsx/expense-ledger.xlsx`、`project-tracker.xlsx`（6C1 引擎生成，
  `node scripts/office-xlsx-samples.js --check` 通过）；接口 JSON：
  `docs/samples/office-xlsx-service/{capabilities,preview-response,sheet-window-response,
  sheet-window-stale-response,sheet-window-invalid-response}.json` 与 README。
- 专项：`node tests/office-xlsx-service-6c2.test.js`（自定义 runner，已登记基线）。覆盖独立
  开关组合/工具 schema 提示、严格输入、服务缓存单并发/LRU/TTL/超时/取消/崩溃/迟到隔离、
  真实 HTTP 模型 stub 成功/失败/重复/混合组、摘要与窗口契约/越界/旧版本/预算截断/权限/
  跨任务/原件篡改恢复/撤销、备份恢复、重启后关闭生成仍可读、1000×10 性能。
- 本地回归：`office-xlsx-6c1`(227)、`office-binary-6a`(97)、`office-docx-6b`(93)、
  `office-docx-e2e`(26)、`office-files`、`office-delivery`、`office-task-links`(52)、
  `office-chat-dispatch`(24)、`office-recovery` 全通过；文档计数/能力/依赖/类型/lint 通过，
  远端 CI 运行全量。旧测试仅按「xlsx 从未知变为已知默认关闭」更新断言并保留真实未知
  格式反例（pdf/pptx）。
- 性能（Windows 本机、Node v22.23.4、真实 HTTP、1000 行×10 列、单次串行，任务生成不计入
  下列窗口耗时）：最终一次实测 `coldPreviewMs=216.6`、`firstWindowMs=7.4`、连续 10 窗总
  `68.9 ms`（均 `6.9 ms`）、清缓存后三次同键并发 `250.6 ms`；`coldParses=1`、
  窗口缓存命中解析 `0`、并发解析 `1`；主线程同步 xlsx verify `0`；缓存条目
  `261525` 字节；RSS 基线 `119.3 MB` / 峰值 `138.5 MB`（增量 `19.2 MB`）；事件循环最大
  延迟 `24.84 ms`（均值 `14.44 ms`）；结束后 `active=0/inFlight=0/queued=0`。
- **未验证项 / 限制**：本轮环境未由本代理再次打开桌面 Excel 或 LibreOffice，未做视觉
  排版/手工重算验证（6C1 复核已用 LibreOffice 验证生成与公式；本轮窗口/摘要是服务端
  只读派生，结果通过容器核验与 HTTP 断言）；6C3 V9 网格/UI 见 `docs/office-workbook-reader.md`；缓存是单进程内存，
  不跨多实例共享，进程重启后首次解析重新计费；任务提交/备份仍各执行既有同步 xlsx 容器
  校验（不在窗口路径重复）；超过 8 MiB 的大条目绕过缓存、每次按窗口解析。

## 18. 阶段 6D1：标准 PDF 内部生成引擎（不开放格式）

6D1 只交付内部能力：**同一份合法 DocumentSpec v1** 离线生成可搜索、可复制中文的真实 PDF；
底层可接收本次生成且已校验的 DOCX 字节，供 6D2 双格式同源复用。没有 HTTP 路由、没有生产
格式注册、没有新的客户端入口，不宣称已支持 PDF 制作或符合 PDF/A。

- `server/office/pdf/service.js`：内部生成入口。只接受 `{document,template}` 或
  `{docxBytes}`；拒绝路径、URL、外部命令、上传和"模型脚本"。从入口建立单一绝对截止时间，
  `deadlineAt` / `timeoutMs` 的 0、负数、非法值在启动前拒绝，不回落到 DOCX 默认预算。
  显式取消在每步前后检查；取消后等待会话释放，清理失败单独报 `office_pdf_cleanup_failed`，
  不吞掉主错误。错误沿用 `OfficeError`，区分 `office_pdf_invalid_argument`、
  `office_pdf_document_invalid`、`office_pdf_engine_missing`、`office_pdf_timeout`、
  `office_pdf_cancelled`、`office_pdf_corrupt`、`office_pdf_limit_exceeded`、
  `office_pdf_layout_failed`、`office_pdf_write_failed`、`office_pdf_cleanup_failed`。
- DOCX 字节来自既有可终止 Worker（`docx/worker-client.js`），仍受字节上限、容器校验和
  取消/超时隔离；传入本次已校验的 `docxBytes` 时不再渲染第二次。PDF 排版复用共享 runner 的
  `runner.open` → `session.exportPdf()` → `finally await dispose()`，不读预览缓存、不发布
  临时 DOCX，也不把预览缓存伪装成交付。
- `server/office/preview/shared-layout.js` 持有生产默认的一份 `{engine, runner}`。
  `page-service.js` 的 `ensureInit()` 不再私自 new 一个 `max=1` runner：生产默认与 PDF 生成
  共用同一实例，合计只有一个重型排版槽；显式注入引擎/共享资源的隔离测试保持不变，
  没有请求时不启动外部进程。PDF 生成不调用 page-service，避免已占槽时递归申请。
- `server/office/pdf/validate.js` 用仓库已有的 PDF.js 回读：可解析、未加密、页数>0 且受
  `maxPages` / 总页面面积 / `maxPdfBytes` 约束，逐页尺寸有效并与排版元数据一致；所有路径
  释放 PDF.js 文档。校验通过后按 64 KiB 分块写入 sink，写入失败不发布半成品。
  日志不记录交付字节、正文或文件路径。
- 预算统一：`deadlineAt`（绝对时间）、`timeoutMs`（本轮总预算）和 `remainingMs`（上层剩余
  预算）折算到同一时钟后取最早值；显式 0、负数、`null`、非有限值和非数字类型在 Worker 与
  排队启动前拒绝，只有字段完全省略才使用内部默认 90000ms。内部渲染器原样透传 `ctx`，
  不扩大线上既有格式预算。
- 写后收口：每个 sink 块（含末块）同步或异步写完立即复核取消与绝对期限，会话释放后、
  成功返回前再复核一次；失败保留原始原因、会话必定释放，已交给 sink 的字节不声明可撤销，
  上层据此丢弃半成品而不发布。
- `tests/office-pdf-6d1.test.js`：62/62，普通 CI 不依赖 LibreOffice。用可控引擎与 Promise
  屏障锁定两模板、同源只渲染一次、空/截断/伪/加密 PDF、页数与面积超限、非法/过期预算、
  排队与运行取消、导出/校验/写入/清理各阶段失败、失败后恢复；补充 `remainingMs=0` 入口
  传参、零启动/零写入、多预算取最早值、末块写后取消、异步写入延迟过期与重试；预览与生成
  混合并发断言共享槽峰值 1、结束无占用，并锁定 page-service 复用注入的 runner。
- `scripts/office-pdf-samples.js` 复用 `docs/samples/office-6b/generate.js` 的 minutes/report
  输入，串行重建同源 DOCX 与 PDF，检查关键中文、表格首尾和逐页页脚页码，并生成真实逐页
  PNG 总览 `pages-overview.png`；`--check` 只读核验现有样例，不需要引擎。失败时只清理脚本
  自己创建的 `.tmp-PID`，保留已有成品；重建对比语义与页数，不要求不同时间导出的哈希一致。
- 真实样例：`docs/samples/office-pdf/{minutes,report}.pdf` 由本机离线 LibreOffice 串行生成，
  3 页 / 4 页；`README.md` 记录 DOCX/PDF 哈希、串行耗时与引擎进程树峰值 RSS，
  `pages-overview.md` 给出逐页文本索引，`pages-overview.png` 是真实页面缩略总览。
  会议纪要第 2 页留白来自源文档显式分页；工作报告跨页表头正常。说明不含本机绝对路径。
- 实测（Windows 本机、离线 `soffice.com`、串行）：首个样例含 DOCX Worker 与引擎首次排版
  35357 ms，第二个 24132 ms；引擎进程树峰值 RSS 534348 / 541840 KB；Node RSS 基线
  66696 KB、结束 199136 KB。不同机器与负载不可直接比较；6D2 接入正式任务交付前仍需在
  部署环境复测，并明确超时如何收敛到任务终态。

## 19. 阶段 6D2A：PDF 后端接入与同源三格式交付

本轮只做后端：真实 `POST /agent-tasks` 可在一次 `office_generate` 中交付
`会议纪要.docx`、同源 `会议纪要.pdf` 与 `行动项.xlsx`，沿用 `office.bundle.v1`、
既有领取接口和 5A 的整组原子发布。PDF 阅读器、制作面板、聊天与任务中心入口
留到 6D2B；本轮不宣称分页阅读或 PDF/A，不修改客户端与桌面端。

- 开关与能力：`BLUEBIRD_OFFICE_PDF=1` 默认关闭，且还要 `BLUEBIRD_OFFICE_TOOLS=1`
  与本机存在引擎可执行文件才出现在 `capabilities.officeFormats`。能力探测只做静态文件
  检查，不在启动或 `GET /` 时启动 LibreOffice；关闭生成不影响历史 PDF 的读取、下载、
  另存、备份与恢复。PDF 登记为 `preview:"none"`，旧客户端按普通可下载文件降级。
- 输出契约：`outputPlan` 支持 docx/pdf 的可选 `sourceId` 与模板；工具接受
  `sources:[{sourceId,document}]`，文件用 `sourceId` 引用，引用与内联互斥；
  重复、悬空、未使用、路径/URL/原始字节/自定义超时均拒绝。单 PDF 可内联 DocumentSpec。
  DOCX/PDF 同源时服务端只渲染 DOCX 一次，PDF 取本次已验证字节，与文件顺序无关；
  单 PDF 不发布中间件。请求指纹仅在含 PDF 时纳入 PDF 渲染版本，旧输入哈希不变。
- 预算：非 PDF 仍为 20s；只有校验通过且包含 PDF 的计划/调用把转换上限设为 90s、
  工具外层设为 95s，并以调用、任务、模型策略与全局预算中最早的绝对截止为准。
  模型不能提供超时字段；Worker、排队、排版、深校验与发布共用同一截止时间，
  过期不启动，取消后等待清理且不发布。
- 异步深校验：保留同步 `verify` 的清单/长度/哈希/文件头/尾标记检查；
  `verifyDeep()` 由发布前、任务提交/恢复、下载与另存、备份验收与恢复成功前显式 `await`。
  同步路径遇到异步校验 Promise 会显式拒绝；结构损坏但重算哈希的 PDF 不能通过深校验，
  失败时整组回滚，没有半组发布或未处理 rejection。
- 复用：直接复用 6D1 的 `server/office/pdf/`、`renderers/pdf.js` 与共享排版 runner，
  沿袭 MiniMax 本地 `docx_to_pdf.py` 的隔离 profile 思路但未移植其脚本；
  HTML 模板与 PDF Skill 留到 6D3，没有第二套转换器、浏览器或 Python。
- 专项与样例：`tests/office-pdf-delivery-6d2a.test.js` 79/79，真实 HTTP + 模拟模型 +
  可控排版器覆盖两模板同源、乱序三格式、失败回滚、幂等、预算/取消、sources 校验、
  损坏重算哈希与下载/另存；`scripts/office-pdf-delivery-samples.js` 用真实离线引擎串行
  生成三格式样例到 `docs/samples/office-6d2a/`，`--check` 只读核验。
- 实测（Windows 本机、离线 `soffice.com`、一次串行三格式）：端到端 31647 ms，
  转换队列峰值 1 / 上限 2、本轮进入 1 次、结束 active=0、queued=0；
  同源 DOCX 渲染一次。HTTP 链路证据来自模拟模型与可控排版器，不是真实付费模型调用；
  真实浏览器阅读验收、6D2B 入口与 6D3 模板均不在本轮范围。

### 19.1 PR #306 初审 P1 修复

- 同源关系：`outputPlan` 的 `sourceId` 与模板按规范化文件名逐项对齐；模型把 PDF 引到
  `different` 时任务失败且不产生文件组。缺失来源只按同名计划项继承，多来源与独立文件不再
  全局推断。服务端删除唯一 DOCX 回退与 `__inline__` 哨兵；只有显式同一 `sourceId`、
  相同模板且规范化 DocumentSpec 一致才复用本次 DOCX 字节。独立内联 A.docx / B.pdf
  各自渲染，B 的标题、模板和字节不再被 A 覆盖；同 ID 内容冲突显式拒绝。
- 写后收口：`commitAsync()` 在所有深校验 `await` 之后、目录改名之前执行取消/绝对期限复核；
  `prepareBundleAsync()` 在复用路径、发布完成后和最终返回前再次复核。深校验期间取消
  返回 `office_pdf_cancelled`、超时返回 `office_timeout`，staging 清理且不留正式组；
  已发布的组不被回滚误删，但绝不回报成功。
- 备份与恢复：`createBackupVerified()` 在轮转前完成 PDF 深校验，失败把坏快照改名
  `.incomplete` 且不执行 `applyRetention`，保留上次好快照；`verifySnapshotVerified()`
  与 `restoreSnapshotVerified()` 分别在恢复前和恢复后复核，恢复前失败不写目标目录。
  同步旧接口仍保留清单/长度/哈希语义，不静默放行未深校验的 PDF。
- 待提交产物：同步 `scanPendingCommits()` 不再确认含 PDF 的 `office.bundle.v1`；
  新增异步 `scanPendingCommitsVerified()`，在启动恢复中显式深校验通过后才确认引用，
  失败保持 pending，不确认也不交付。

### 19.2 PR #306 二审修复

- 旧同步备份 API 不再绕过深校验：非 PDF 快照仍按旧语义工作；含 PDF 的
  `createBackup()` / `verifySnapshot()` / `restoreSnapshot()` 明确返回
  `office_pdf_deep_verify_required` 并引导 Verified 接口。同步恢复在写目标之前拒绝，
  同步备份在轮转之前拒绝，不会把候选快照暴露为最新可恢复版本。
  `.incomplete` 目录与 `INCOMPLETE` 标记从 `listSnapshots()` 排除，坏快照隔离后
  上一份好备份仍可恢复；Verified 入口保持轮转前深校验与恢复前验收。
- 待提交扫描补上真实 owner：专项现在构造有任务引用且版本匹配的 pending-commit，
  正常 PDF 进入 `reconciled` 并变为 `committed`，结构损坏但哈希链重算的 PDF 进入
  `unverified` 且不能按已提交引用领取；同步扫描对两者都不确认。重复扫描幂等，
  无引用反例继续保留。

### 19.3 PR #306 三审修复

- 备份构建拆成私有 staged 路径与公开同步入口。公开 `createBackup()` 对含 PDF 的数据目录
  无条件拒绝，`deferRetention:true` 等公开参数不能绕过；非 PDF 旧语义保持兼容。
- `createBackupVerified()` 先在同盘、非 `data-` 前缀的 `.staging-*` 暂存目录完成复制与
  清单，再显式 `await` PDF 深校验；只有成功后才原子 `rename` 为正式 `data-*` 目录，
  随后写运行日志、成功状态和轮转。失败或进程中断不会把候选暴露为可恢复快照，也不会
  轮转掉上一份好备份；失败候选隔离为 `.staging-*.incomplete`。
- Promise 屏障专项证明：深校验暂停期间 `listSnapshots()` 为 0 且只存在 `.staging-*`；
  放行后才出现一份 `data-*` 正式快照。公开 `deferRetention:true`、遗留暂存、深验失败、
  旧快照保留与恢复均有反例覆盖。

## 20. 阶段 6D2B：PDF 制作、分页阅读与三格式联调

本轮只做公共后端阅读能力与 V9 公共客户端，不修改 `desktop/` / `desktop-win/` 或 TRAE 的
集成副本；不提供编辑、上传 PDF 阅读、OCR、HTML 模板、PPT 或打包，不进入 6D3。

- 制作：V9「制作文件」面板新增 PDF 选项。用户可单选 PDF，也可在 Word 行勾选
  「同源 PDF」后再添加独立 Excel；同源是明确选择，不按扩展名自动绑定。稳定
  `sourceId` 与模板写入 `outputPlan` 并参与幂等签名；同源关系变化会换键，
  原样重试继续复用。未关联文件不传 `sourceId`，旧请求指纹不变。
- 阅读：`page-preview` 四接口继续先做鉴权、任务归属、提交版本和原件深校验。
  PDF 走 6D1 校验层读取真实页数/尺寸，再交给共享 `runner.openFromPdf` 逐页渲染和搜索；
  全程 `probe=0`、`layout=0`，不让 PDF 经过 LibreOffice 重排或版本探测。缓存键包含
  格式、原件字节哈希、PDF 解析/渲染版本和参数，不与 DOCX 私有中间件混用；缓存命中、
  304 与搜索都不能绕过 `requireReadyFile`。
- 能力：`GET /` 的 `pagePreview` 改为按格式声明。`formats` 只列当前可用格式，
  `formatsAvailability` 与 `pdfReader` 明确区分；无 LibreOffice 时 DOCX 分页不可用而
  PDF 仍可读，旧客户端不会误报 Word。生成仍看 `officeTools ∩ officeFormats`；
  关闭生成不影响历史 PDF 阅读、下载与另存。分页关闭时原件操作不受影响。
- 客户端：`OfficeComposeSheet` 保持旧格式顺序，仅追加 PDF；`OfficeDeliveryCard` 对 PDF
  不取文本摘要、不以 `previewable` 早退，按 PDF 阅读能力直达统一阅读器；阅读器沿用
  页码、缩放、翻页、文本搜索跳转、下载与另存。旧服务缺少能力字段时不发页请求。
- 专项：`tests/office-pdf-reader-6d2b.test.js` 24/24，真实 HTTP + 模拟模型 + 可控排版器，
  在无 LibreOffice 路径验证单 PDF、同源三格式、两个入口、跨任务拒绝、旧版本、304、
  重启后缓存阅读和 `probe/layout` 次数为零；`office-preview-service` 169/169 与
  DOCX/Excel/旧文本客户端回归通过。

### 20.1 并行边界与桌面接入

TRAE 独占 `D:/Bluebird-integration-20261216`、`desktop/`、`desktop-win/` 与桌面右栏；
本轮未访问或修改这些副本。桌面端可直接复用公共层函数/类型：
`isOfficePdfPagePreviewUsable()`、`V9OfficePagePreviewCapabilities.formatsAvailability/pdfReader`
和 `GET /` 的 `capabilities.pdfReader`；打开请求沿用
`V9OfficeReaderOpenOptions { source, taskId, fileId, file, summary:null, capability, readerKind:'page' }`。
桌面接线示例：先判断 PDF 阅读能力，再用同一 `officeSource` 调用统一阅读器宿主，
下载与另存回调复用交付卡动作，不另写第二套 PDF 阅读器。

### 20.2 PR #307 初审修复

- **客户端真实带工具白名单**：制作载荷的构造独立到
  `lib/adapters/office-task-payload.ts`（只有类型依赖，可被后端专项直接转译消费），
  `buildOfficeTaskPayload()` 固定带 `allowedTools: ['office_generate']`。服务端仍按
  「Agent 能力 ∩ 请求白名单」授权，不扩权；不带白名单时执行者拿不到办公工具，
  任务会以 `office_delivery_missing` 失败。后端专项改为消费**真实客户端载荷**，
  不在 HTTP fixture 里手填字段，并断言 executor 侧确实收到 `office_generate`、
  单 PDF 与同源三格式均完成、旧格式 md 不回退。
- **PDF 入口不再消失**：交付卡把「PDF 阅读能力」与「摘要弹层的临时状态」分成两份状态，
  关闭任意摘要不再清掉 PDF 入口；数据源换代与文件集合变化时重新取能力，
  迟到结果用序号作废，旧服务缺能力字段时不显示入口。
- **同源勾选不残留**：格式切离 docx 时立即清除 `withPdf`，切回来不会隐式带出第 6 份交付物；
  提交前按展开后的真实交付数量核验上限，超过即拦截并提示。
- **阅读器按格式判定**：控制器原来硬编码只认 `docx`，PDF 点开会误进「不支持分页阅读」降级。
  现按被阅读文件的格式（docx / pdf）判定能力可用性。该缺陷由真实浏览器验收发现，
  单元测试当时未覆盖。

### 20.3 真实浏览器验收

用本机 Playwright 缓存 `D:/caches/ms-playwright`（不安装软件）导出 Expo Web 产物并驱动
Chromium：任务中心领取 → PDF 阅读 → 翻页 → 缩放 → 搜索跳转 → 下载 → 另存 → 窄屏，
再跑聊天入口同一路径。任务中心 15/15、聊天入口 5/5 通过，浏览器控制台无未处理错误；
页图是后端 PNG、下载字节与原件哈希一致、另存写出真实文件。截图见
`docs/samples/office-6d2b/screenshots/`，脚本与日志在
`C:/Users/Administrator/WorkBuddy/2026-12-15-21-04-29/evidence-6d2b/`。

### 20.4 PDF 预览状态 format 修复

分页状态里的 `format` 必须来自已鉴权原件对象的格式，不从文件名猜测。PDF 分支发布缓存时
显式写 `format: 'pdf'`，DOCX 分支同样显式写 `format: 'docx'`，不再依赖缓存层的默认值。
旧版本误写成 `docx` 的 PDF 缓存命中时，只按当前已鉴权原件的格式纠正这一条缓存 meta；
若无法安全纠正则只失效当前 key，交由下一次显式 POST 选择性重建，不清全局缓存、不改变
版本和缓存键。单 PDF、同源 PDF、DOCX、旧缓存、重启与重复 POST/GET 均有 format 断言；
PDF 路径仍保持 `probe=0`、`layout=0`。
