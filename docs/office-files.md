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

## 10. 明确不做 / 已知取舍

- 不做 DOCX/XLSX/PDF（阶段 6）、PPTX（阶段 7）、在线编辑、外链、自动外发、
  跨任务版本树、历史上传迁移、独立文件中心。
- 不做 5B 的工具注册与派发、不做 5C 的客户端交互。
- 沿用**单实例写入假设**（与 `server/data/` 的既有约束一致）；没有跨进程文件锁。
- 首版不承诺模型能单次生成上限大小的内容；限额只是闸门，不是目标。
- CSV 的公式前缀用单引号；不同表格软件对它的呈现不完全一致。
- `md` 首版与 txt 同字节语义，没有 Markdown 规范化。
