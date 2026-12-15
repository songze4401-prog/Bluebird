# 阶段 6B+2：文档分页预览服务（服务端）

> 范围：只做服务端（文件解析、能力开关、鉴权 API、私有缓存、并发去重、租约、回收、搜索）。
> 不包含 V9 阅读器（6B+3）、PDF/PPTX 适配器实现或 6C；未修改 `desktop-win/`。
> 6B+1 的排版引擎、字体与隔离基础见 `docs/office-preview-engine.md`。

## 1. 接口总览

路径均相对 `/agent-tasks/:taskId/office-files/:fileId`，全部 `requireAuth`，并复用
`server/routes/office-files.js` 的 `requireReadyFile`：**每次请求**先复核任务归属、任务/清单/产物状态
与原件字节，再进入缓存、304 或搜索。原件撤销、缺失、变更或跨任务访问都不会返回缓存字节。

| 方法与相对路径 | 成功 | 说明 |
| --- | --- | --- |
| `POST /page-preview` | `202` 准备中 / `200` 已就绪 | 首次打开或显式重试；`202` 带 `version`、`retryAfterMs`、`leaseTtlMs` 与 `Retry-After`；重复请求合并 |
| `GET /page-preview` | `200` | `status` 为 `preparing` / `ready` / `failed` / `unsupported`，附 `version`、`pageCount`、逐页尺寸与 `aspectRatio`/`pageRatios`、`searchable`、降级原因；准备中轮询会续租 |
| `GET /page-preview/pages/:page?width=960&version=…` | `200` PNG / `304` | 宽度只允许 `960`、`1600`；支持 `If-None-Match`/`ETag`；未就绪 `409 office_preview_not_ready`，越界 `400 office_preview_page_invalid`，旧版本 `409 office_preview_version_stale` |
| `GET /page-preview/search?q=…&cursor=…&version=…` | `200` | 按页返回有限片段（每页最多 3 条、总计最多 20 条）与可选定位框；游标绑定版本与查询哈希；无文本层 `409 office_preview_search_unavailable` |

旧 `GET /preview` 文本摘要、列表、下载、另存接口行为不变。下载始终输出原 DOCX，**不存在私有 PDF 下载接口**。
完整的请求/响应样例见 `docs/samples/office-preview/service/`（6B+3 可直接使用）。

### 1.1 错误与降级

| 场景 | HTTP / code | 说明 |
| --- | --- | --- |
| 开关关闭 | `409 office_preview_disabled`；GET 状态返回 `200 unsupported` | `GET /` 的 `capabilities.pagePreview.enabled=false`；摘要/下载仍可用 |
| 非 DOCX | `415 office_preview_unsupported`；GET 状态 `200 unsupported` | TXT/MD/CSV 继续走旧摘要接口 |
| 缺引擎 | `503 office_preview_engine_missing`；GET 状态 `200 unsupported` | 摘要、下载、另存不受影响 |
| 字体不完整 | `503 office_preview_fonts_missing` | 不启动转换，避免产出缺字体的排版 |
| 残留进程未确认退出 | `503 office_preview_engine_unhealthy`；GET 状态 `200 unsupported` | 禁止转换与版本探测；不杀旧 PID、不删目录 |
| 缓存空间不足 | `507 office_preview_cache_full`（任务 `failed` 可重试） | 不返回半成品；按页缓存写入不足时仍返回图像并带 `X-Preview-Cache: bypass` |
| 尚未就绪 / 已取消 | `409 office_preview_not_ready`（带 `status`/`reason`/`retryable`/`retryAfterMs`） | 客户端先轮询状态或显式 `POST` 重试 |
| 旧版本 | `409 office_preview_version_stale`（带 `currentVersion`） | 原件或引擎/字体/渲染配置变化后要求刷新 |
| 缓存损坏 | 单条失效；GET 状态 `failed retryable` / 页与搜索 `409 not_ready` | 不返回坏条目；下次 `POST` 只重建该条 |
| 无文本层 | `searchable=false`，`degraded="no_text_layer"`；搜索 `409 office_preview_search_unavailable` | 分页浏览仍可用 |
| 单页像素超限 | `413 office_preview_budget_exceeded` | 服务层按页尺寸预估像素并拒绝，不渲染 |

失败只影响预览，不更改任务状态（任务仍为 `completed`）。

## 2. 私有缓存

- 目录：`<DATA_DIR>/cache/office-preview/`，包含 `entries/<key>/`、`tmp/`、`work/` 与
  `engine-identity.json`。**不参与备份**（`server/backup.js` 显式跳过 `cache/office-preview`），
  不写入 `agents/office-files/` 或任务产物/清单。
- 缓存键（`server/office/preview/page-service.js#buildKey`）：
  `sha256(JSON{schemaVersion, format:"docx", sourceSha256, engine, engineVersion, fontVersion, conversionParams, renderConfig})`，
  其中 `conversionParams` 固定导出器/参数版本，`renderConfig` 含允许宽度与单页像素上限；schema 版本为 1。
- 条目结构：`document.pdf`（私有 PDF 独立副本）、`meta.json`（来源/引擎/字体/页尺寸/哈希/时间/文本与页图哈希）、
  `text.json`（逐页文本与定位框）、`pages/pNNN-w960|1600.png`（按需生成）。
- 原子发布：先在 `tmp/entry-*` 写入 PDF 与 meta、`fsync`，再整体 `rename` 到 `entries/<key>`；
  页面 PNG 与文本索引同样临时文件 + `fsync` + `rename`。缓存发布完成后才释放排版句柄/临时目录。
- 预算与回收：默认 **256 MiB** 总预算（计入 PDF、页图、文本索引与 meta）、**24 小时** TTL、
  按 `lastAccessAt` 的 LRU 回收；`ensureSpace` 跳过正在使用（pin）的条目。
  空间不足时 `POST` 明确失败为 `office_preview_cache_full`（`507`），不会发布半条缓存。
- 完整性：读取时校验 meta 结构、PDF 长度/SHA-256/魔数与可解析性、PNG 头与页图 SHA-256、文本索引 SHA-256；
  任一损坏只失效当前条目并删除其目录，其他条目不受影响；下次 `POST` 重建。
- 重启复用：`engine-identity.json` 记录与引擎二进制路径/大小/mtime 及字体版本绑定的签名，避免重启后为了
  计算缓存键再启动 LibreOffice；命中缓存时 `layout=0`、`probe=0`。未缓存页通过 `reopenPdf` 从缓存 PDF
  重新打开（`pdfjs`）后光栅化，仍不重新排版。

## 3. 并发、租约与重试

- **全服务共享 1 个重型排版槽**：`page-service` 单例持有一个 `createPreviewRunner({maxConcurrent:1})`，
  所有文档排版串行；排队与转换受超时预算约束。无常驻 LibreOffice 进程。
- **同键合并**：同一缓存键的并发 `POST` 只启动一次排版；准备中（含 PDF 已发布、文本索引仍在提取）
  再次 `POST` 返回 `202` 并续租。所有端点共用同一状态判定：活动任务优先于磁盘缓存，因此
  `POST` / `GET` / 页图 / 搜索在索引阶段一致看到 `preparing`；索引失败降级为
  `ready + searchable=false + degraded="text_unavailable"`，分页仍可用。
- **重型周期限流**：按页渲染的并发上限默认 2、在途像素上限默认 12,000,000、单页像素上限
  6,000,000（均可在服务构造参数调整）。**整段重型周期**——缓存 PDF 读取/哈希校验、
  `reopenPdf` 解析、页面渲染、`dispose`——都在同一个槽内完成；排队前只读元数据估算像素，
  不持有整份 PDF；同页同宽先合并再去占槽，进槽后复验状态、页界、像素预算、缓存页与 PDF 完整性。
  缓存命中 `POST` 的 PDF 校验按条目合并为一次打开并同样排队；后台文本索引的 PDF 重开与提取也在
  该槽内执行，不绕过上限；各路径单层占槽，无嵌套占槽死锁。
- **失败与显式重试**：排版/缓存失败或索引期间租约过期后状态为 `failed`（`retryable:true`）；再次 `POST`
  启动新代次（已发布的 PDF 缓存保留并被复用）。
  每个任务有单调递增 `generation`，旧代次的迟到回调在发布前校验 `generation/current/aborted`；
  文本索引期间缓存条目保持 pin（回收跳过），写回文本/元数据前校验条目身份（`createdAt + pdf.sha256`）
  与 `generation`，过期回调不能写回替换后的条目；缓存发布使用原子 rename，不会覆盖新代次条目。
- **阅读租约（客户端契约）**：
  - `POST` 返回 `202` 时创建租约，默认 `leaseTtlMs=10000`、`retryAfterMs=800`；
  - **只有 `GET /page-preview` 状态轮询（以及准备中的再次 `POST`）会续租**；页面/搜索请求不续租；
  - 客户端在 `preparing` 期间必须按不超过 `leaseTtlMs/2` 的间隔轮询（推荐直接用 `retryAfterMs`）；
    页面隐藏/切后台时保持低频轮询，或退出阅读器后停止轮询；
  - 最后一个读者停止轮询超过 `leaseTtlMs` → 服务端取消未完成排版（`office_preview_cancelled`，释放槽位），
    再次 `POST` 可重试；一旦缓存已发布则不再受租约取消影响；
  - `POST` 返回 `202` 后连接立即关闭**不会**取消（工作与请求连接解耦）。
  - 多读者共享同一文档时共享同一租约：任一读者轮询即可续租；响应不包含其他会话/任务信息。
- **无状态 GET**：`GET /page-preview`、能力查询、列表、摘要、下载均不启动 LibreOffice；`GET /page-preview`
  只读取磁盘身份/缓存与做文件系统级隔离检查。

### 3.1 PR #298 P1 复核修复与前后对比

三项均用可控 Promise 屏障在**同一服务实例**上确定性复现（不依赖毫秒延迟），修复前失败、修复后通过：

| 项目 | 修复前实测 | 修复后实测 |
| --- | --- | --- |
| P1-1 索引阶段状态一致 | 首次 `POST` 202；阻塞 `extractPageText` 时重复 `POST` 返回 **200 ready**，`GET` 为 preparing，首页 `office_preview_not_ready`（互相矛盾） | 重复 `POST` 返回 **202 preparing**（续租），`GET` 为 preparing，首页明确 `not_ready(preparing)`；释放索引后收到 `ready` 即可取首页；索引失败降级、条目失效旧回调不写回、重试重建均通过 |
| P1-2 冷启动重复探测 | 空身份缓存下延迟 `probe`，同文件三并发 `probeCalls=3` | 按引擎签名共享在途 Promise，三并发 `probeCalls=1`；不同文件同样 `probe=1` 且各自排版；探测失败全部等待者失败且可重试；过期签名晚返回不写回新身份 |
| P1-3 资源限制过晚 | 3 页 × 960/1600 六并发、延迟 `reopenPdf`：**同时 reopen 6 次**，limiter active=0/peak=0；缓存命中 POST 三并发同时打开 **3 次** | 六并发下 **reopen 峰值 2**（limiter active=2、queued=4）；完成后渲染 6 页、槽位归零；同页同宽先合并（1 次 reopen、0 排队）；失败释放槽位、重试成功；多文档 FIFO；缓存命中 POST 合并为 **1 次**校验；后台索引解析排队不绕过上限、无嵌套死锁 |

实现落点：`page-service.js` 的 `inspectState`（统一状态判定）、`resolveIdentity`（按签名共享在途探测 +
过期签名丢弃）、`validateCachedEntry`（缓存命中校验合并并占槽）、`runJob`（索引期 pin 与条目身份守卫、
索引解析占槽）、`page()`（元数据预估 → 去重 → 占槽 → 进槽复验 → PDF 读取/解析/渲染/dispose）；
`cache-store.js` 增加 `isPdfStatValid`（页图缓存快速路径轻量校验）与写入 `isCurrent` 守卫。
契约对外行为不变：索引期间 `POST` 仍返回 202，稳定收到 `ready` 后首页必可读。

## 4. 重启隔离与资源边界

- 专用工作根目录：`<DATA_DIR>/cache/office-preview/work/`，每次转换仍是独立 `job-*` 目录。
- 终止失败时除任务目录内 `.unconfirmed-exit` 外，还在工作根目录写入 `.unconfirmed-exit`
  （记录 `{dir, pids, at}`，原子写入）。重启后内存 quarantine 丢失，但标记仍在。
- 转换与版本探测前（`engine.probe/layout` 与 `service.prepare`）检查工作根标记：
  - 标记中任一 PID 存活、PID 列表为空/非法、存活检查抛错、标记损坏或目录越界 → `office_preview_engine_unhealthy`，
    **不启动进程、不删除任何目录、不尝试杀旧 PID**；
  - 标记中全部 PID 确认不存在 → 只清理记录过的目录并移除标记；未记录目录不动；
  - 部分退出（有死有活）按“无法确认”处理，不清理任何目录；
  - 根标记存在时 `sweepStaleJobs` 不做按目录年龄的清理（不再只看目录年龄）。
- 服务能力声明与关闭：`GET /` 新增
  `capabilities.pagePreview = {enabled, available, formats:["docx"], search, widths, engine:{name,present,fonts}, leaseTtlMs, retryAfterMs, reason}`。
  开关 `BLUEBIRD_OFFICE_PAGE_PREVIEW=1` 独立于 DOCX 生成开关 `BLUEBIRD_OFFICE_DOCX`，默认关闭。
  开关关闭/缺引擎/字体缺失/标记未恢复时 `available=false` 并给出原因；旧客户端忽略该字段。
- 关闭/回滚：`shutdown()` 会取消未完成准备并清除租约定时器；回滚只需关闭分页开关，保留原件、任务与摘要接口。
  历史 DOCX 的摘要/下载/备份不依赖生成或分页开关。

## 5. 搜索与日志脱敏

- 查询词限制 1–64 字符；空/超长返回 `400 office_preview_search_invalid`（不回显搜索词）。
- 游标为不透明 base64url JSON，内含 `version`、查询哈希 `qh` 与 `nextPage`；换查询词、换版本或篡改游标返回
  `400 office_preview_search_cursor_invalid`（版本不匹配时先返回 `409 office_preview_version_stale`）。
- 结果按页聚合，每页最多 3 条片段、总计最多 20 条，超出时给出 `nextCursor` 与 `truncated:true`；
  定位框来自文本项坐标（PDF 点），可选。
- 访问日志（`BLUEBIRD_OFFICE_PREVIEW_ACCESS_LOG=1` 时输出 `[office-preview-access]`）与错误日志
  （`[office-preview-error]`，5xx 即使未开开关也会输出）统一经 `redactPreviewUrl` 处理：`q`/`query`/`cursor`/
  `token`/`authorization` 的值替换为 `[redacted]`；响应与错误体也不回显搜索词或游标原文。
  监控中间件只记录路由模板，不记录 query。

## 6. 本地真实引擎冒烟（仅一次串行短样例）

环境：Windows 11 x64、Node v22.22.2；离线 LibreOffice 26.8.3.1（`_tools/lo/extracted`，不入库）、
字体 `noto-cjk-2.004`（`_tools/fonts`）；样例 `docs/samples/office-6b/minutes.docx`（3 页）。
只跑一次串行冒烟，未跑完整性能矩阵、未修改验收阈值：

| 阶段 | 结果 |
| --- | --- |
| 冷启动 `POST` | `202`，耗时 4451 ms（含 `--version` 版本探测 ~4.4s） |
| 首次可读（状态 ready + 首页 PNG） | 29206 ms（其中 ready 28922 ms；首页渲染约 284 ms） |
| 冷路径调用计数 | probe=1、layout=1；PDF 136,922 B、首页 PNG 160,099 B、缓存总 308,644 B |
| 冷路径嵌入字体 | `NotoSerifCJKsc-Bold` / `NotoSerifCJKsc-Regular` / `NotoSansCJKsc-Bold`（无系统宋体/黑体） |
| 重启后同一原件 `POST` | `200 ready`，10 ms；首次可读 23 ms；版本一致 |
| 重启路径调用计数 | layout=0、probe=0、页面渲染=0（首页 PNG 直接命中缓存） |

说明：冷启动仍远超 5s 目标（与 6B+1 结论一致，瓶颈为 LibreOffice 启动与首次 profile 初始化）；
本轮未做性能优化或阈值调整。干净无字体环境未在全新虚拟机复跑（沿用 6B+1 的强制替换 + 嵌入字体核对证据）。

## 7. 测试与验收证据

- `tests/office-preview-service.test.js`（169 项，真实 HTTP + 真实已提交 DOCX 任务 + 可控假引擎/确定性屏障）：
  能力声明/开关独立、缺引擎仍可摘要下载、不触发 LibreOffice 的查询、冷/热路径调用次数、发布先于释放、
  重启复用（layout=0/probe=0）、缓存损坏（PDF/meta/页图/文本）单条失效重建、同键三并发/三文档单槽串行/
  同页同宽去重、渲染并发与像素预算、租约过期取消后重试、POST 202 断连不取消、轮询续租、失败显式重试、
  过期回调不覆盖新版本、跨任务 404、原件缺失/变更拒绝 304/缓存、引擎升级旧版本 409、搜索游标/限制/无文本层、
  日志脱敏、TTL 过期、预算 LRU 回收与 pin 跳过、空间不足 `cache_full`、备份排除、重启隔离标记（存活阻塞、
  全部退出恢复）等；以及 PR #298 P1 回归（确定性 Promise 屏障：索引期状态一致/失败降级/旧回调不写回、
  探测合并/失败清理/过期签名、六页并发峰值、失败释放、重复页去重、多文档 FIFO、缓存命中 POST 合并与
  后台索引占槽）。
- `tests/office-preview-engine.test.js`（106 项）：新增根目录 `.unconfirmed-exit` 纯检查/恢复/部分退出/
  标记损坏/无可核验 PID/真实存活子进程不杀不删/全部退出恢复/`sweepStaleJobs` 跳过/`reopenPdf` 校验与
  `exportPdf` 独立副本。
- 既有 `office-files`、`office-binary-6a`、`office-docx-6b`、`office-docx-e2e` 等回归由远端 CI 统一执行；
  接口登记 `scripts/api-capability-registry.json` 新增四条 api-only 能力（6B+3 接入后转为 ui）。

## 8. 未验证项与限制

- 真实引擎仅 Windows x64 单次冒烟；Linux 发行物需对应 LibreOffice 构建与 `soffice` 路径。
- 未做 6B+3 客户端阅读器、缩放/滚动体验、低内存设备实测；本轮只提供服务端契约与样例。
- 缓存命中仍按请求调用 `requireReadyFile` 复核整份原件字节（安全优先）；未做跨请求的短时验证结果复用。
- 搜索为逐页子串匹配（大小写不敏感），不做分词/相关度排序；定位框来自文本项坐标，跨文本项匹配时可能为空。
- 未在全新无字体虚拟机复跑离线包；引擎包（解包约 1.6 GB）仍需部署介质分发，不入 Git。
- 冷启动性能目标仍未达到（沿用 6B+1 数据与结论），本轮未调整阈值、未默认启用常驻进程。
