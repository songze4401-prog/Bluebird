# Agent 执行预算与文件交付可靠性专项

分支：`fix/agent-execution-budget`（基于 `origin/main` `f6fe692`）。只改服务端策略/运行时/工作区工具与文档测试；**不改 `desktop-win/`、生产环境配置、`.env`，不进入 6D**。所有证据来自模拟服务商与隔离工作区，零付费调用。

## 1. 问题与修复范围

真实请求的失败形态：先检索、再要求把 Markdown 报告保存到工作区并给出路径和大小；前两轮各下发 23 个工具、第 3 轮 0 个，模型用正文封装继续检索；6 次工具调用没有 `workspace_write`，`workspace_list` 又因空路径失败。旧实现「跑满 3 轮 + 一次无工具补轮」后即使没有文件也可被当成正常回复。

本专项把这件事拆成六个可控面：动态执行预算与任务分档、多步骤任务执行能力、文件真实落盘与完成校验、工具参数纠错与失败恢复、防止无限循环/重复执行、Token 成本与停止原因统计。保留既有鉴权、审批、确认、幂等、#299 工具回执配对与补轮 usage。

## 2. 分档预算

| 档位 | 默认轮数 | 工具次数 | 总时限 | 触发条件 |
| --- | --- | --- | --- | --- |
| `standard` | 3 | 12 | 90s | 普通聊天/普通工具请求（包括明确「只要草稿」） |
| `fileDelivery` | 8 | 12 | 120s | 用户明确要求保存文件到工作区、或显式文件交付任务类型 |
| `complex` | 最多 12 | 12 | 120s | **必须**策略配置 `budgets.tiers.complex.enabled=true`；默认关闭 |

- 简单聊天能一轮结束就结束；不会为了「跑满档位」追加轮次。
- 只有显式复杂任务策略能配置到 12 轮；在线仍受 120s 绝对截止时间与客户端 chat/stream 200s 超时边界约束。
- 长任务仍复用既有后台任务机制（`POST /agent-tasks` / Worker），本专项不新增后台任务基础设施。
- 意图识别是确定性的纯函数，不新增每轮付费分类请求；不靠模型自报扩大权限，意图不明确不自动写入。

## 3. 配置示例与迁移

新默认策略（未落盘策略文件 / `PUT {"reset":true}` 时生效）：

```json
{
  "schemaVersion": 1,
  "mode": "bounded_autonomy",
  "planning": { "generatePlan": false, "stagedExecution": false, "resultSummary": false },
  "tools": { "allowedTools": null, "maxToolCalls": 12, "maxReadOnlyRetries": 0 },
  "budgets": {
    "maxRounds": 3,
    "maxTotalMs": 90000,
    "tiers": {
      "fileDelivery": { "maxRounds": 8, "maxToolCalls": 12, "maxTotalMs": 120000 },
      "complex": { "enabled": false, "maxRounds": 8, "maxToolCalls": 12, "maxTotalMs": 120000 }
    }
  }
}
```

启用复杂档（显式动作，允许 9–12 轮）：

```json
{
  "budgets": {
    "maxRounds": 3,
    "maxTotalMs": 90000,
    "tiers": {
      "complex": { "enabled": true, "maxRounds": 12 }
    }
  }
}
```

降低文件交付上限：

```json
{ "budgets": { "tiers": { "fileDelivery": { "maxRounds": 5, "maxToolCalls": 6 } } } }
```

迁移：旧策略文件没有 `budgets.tiers` 时按旧语义运行（`standard` 上限，最多旧策略自己的 3 轮/90s），**不会自动生成或抬高**。显式启用路径只有两条：带 `budgets.tiers` 的 `PUT /agent-policy`，或 `PUT {"reset":true}` 恢复含分档的新默认。`GET /agent-policy` 的 `budgetTiers` 会返回 `legacyPolicy`、`enableHint`、各档生效值与上限，供配置展示；`runtimeLimits` / `runtime` 同时给出 `maxRoundsCeiling`。

回滚：保存当前策略文件副本，然后 `PUT {"reset":true}` 回到新默认，或按上例 PUT 不含 `tiers` 的旧形状策略（回到旧上限）。运行时紧急收紧：`BLUEBIRD_AGENT_MAX_ROUNDS`（2–12，默认 12 作为全局上限； unset 不改变 standard=3 的默认行为）、`BLUEBIRD_AGENT_MAX_TOTAL_TOKENS`、`BLUEBIRD_AGENT_MAX_OUTPUT_TOKENS`。不需要重启即可读到环境变量的新值（默认 standard 导出常量在模块加载时确定）。

## 4. 运行时约束与纠错

- **统一绝对截止时间**：`deadlineAt = min(startedAt + 档位 maxTotalMs, 调用方 deadlineAt)`。模型轮、工具、排队检查、强制 `tool_choice` 回退、纯文本补轮与 sink 前复核共用它；剩余不足 1 秒按真实剩余传参，不放大到 1000ms。
- **请求与 Token**：`modelCalls` 统计实际向服务商发起的请求数（模型轮 + 最多 1 次强制回退 + 最多 1 次结论补轮）；`modelRounds` 把纯文本补轮计入模型轮数；`usage` 仍是供应商真实 usage 累计，缺失 usage 记入 `usageMeta.unknownUsageRequests` 与保守估算，绝不记为零成本；单次输出与累计 Token 均由档位/环境变量限制。
- **防循环**：连续两次相同只读调用且结果无进展 → `no_progress_repeat` 停机；可恢复参数错误（如 `invalid_params`）全回合只有一次纠正提示，第二次同类错误 → `param_error_exhausted` 停机；末轮正文封装中的写工具不执行（`final_round_write_blocked`），不产生半成品。
- **参数纠错**：仅 `workspace_list` 的空字符串（含纯空白）按省略 `path` 处理并复用根目录约束；`workspace_read` / `workspace_write` 的空路径仍拒绝。其它路径/扩展名/白名单/配额规则不变。
- **写入结果不明**：写工具超时后，同一路径在查证前不得重试或覆盖（`write_outcome_unknown`）；成功的只读查证后自动解除。
- **保留审批**：待确认的 `workspace_write` 不是落盘成功；交付守卫不会推动绕过用户确认。

## 5. 交付核验与如实反馈

- 明确文件交付时，运行层记录本轮工具回执元数据（名称、成功状态、路径、字节数、SHA-256、模式、是否待确认），独立核验目标路径、实际字节数与内容哈希；中文按 UTF-8 字节计。
- 只有**本轮**成功写入且磁盘文件通过核验才算交付；已存在的同名文件不能冒充本轮成果。多文件按目标逐项核验，缺一即为 `partial`。
- 明确要求文件但只检索/声称成功：轮次、时间、Token 预算允许时追加一次带工具的纠偏轮（最多 2 次，且纠偏后至少留一轮结论机会）。纠偏仍走工具权限与审批，不自动开启权限。
- 最终回复按核验结果收口：成功时给出真实路径与字节数；`pending_confirmation` 明确「尚未落盘」；`missing` / `partial` 不把声明当事实；写入已成功但结论超时/失败时保留交付事实与路径/字节数。办公附件继续走 `office.file.generate` / `outputPlan` / 已确认产物；「已派发」不会被说成「已完成」。

## 6. 验收与证据

- 专项：`node tests/agent-execution-budget.test.js`，**50/50 通过**（自定义 runner，已登记基线）。模拟服务商严格校验每条消息的 `assistant.tool_calls` ↔ `tool` 回执配对与 id 唯一。
- 主案例（三轮检索后交付）：`rounds=5`、`requests=5`、工具 4 次、真实文件 `report.md` 99 字节（UTF-8），SHA-256 与磁盘内容一致，`delivery.state=delivered`、`writeCount=1`。
- 同组输入前后对照（同一模拟输入「先查资料，再把 Markdown 报告保存到工作区并给出路径和大小」）：

  | 策略 | 轮数 | 实际请求 | 工具次数 | 真实字节 | 停止原因 | 完成 |
  | --- | --- | --- | --- | --- | --- | --- |
  | 旧策略（无 tiers，模拟旧上限） | 1 | 1 | 0 | 0 | `delivery_unverified` | 否 |
  | 分档策略（fileDelivery=8） | 5 | 5 | 4 | 99 | 正常结束 | 是 |

  这只是模拟对照，不代表真实服务商的完成率；真实效果需要线上 usage 与交付日志继续校准。
- 相关回归：`agent-policy`(53)、`agent-tools`(199)、`knowledge-runtime`(10)、`agent-runtime-guards`(23)、`agent-workspace-tools`(26)、`agent-write-approval`、`agent-budget-atomic`(7)、`agent-cost-tracking`(3)、`agent-run-limits`(4)、`agent-router`、`chat-persist`(29)、`chat-stream`(39) 均通过；全量回归交 GitHub Actions。

## 7. 未验证项与限制

- 未用付费服务商做真实网络验收；所有模型响应由模拟提供方产生，但文件写盘、哈希、字节数与审批状态是真实文件/真实工具行为。
- 交付守卫只认本轮工具回执中明确给出的路径、字节数与哈希；自定义写工具若不返回这些字段，会被判为「无法核验」，不会误报成功。
- 意图识别是文本规则，不覆盖所有自然语言表达；不明确时不自动写入，用户可明确指定目标路径。
- 路径/扩展名/配额/白名单仍由既有工作区工具实现，本专项只修正 `workspace_list` 空字符串这一个可恢复参数形态。

## 8. PR #304 架构复核修复（同分支追加）

原 PR 初验后，在同一分支集中修复三类 P1，不重写主线、不改桌面副本、不改 `.env`、不执行生产 `reset` / `PUT`。

### 8.1 文件目标错误

- `agent-delivery-guard.js` 改为按上下文把路径分成「待写输出」「只读来源」「冲突待确认」三类。支持中文书名号/反引号内含空格的完整文件名（如 `《Bluebird 产品战略与发展规划.md》`）；明确相对路径必须完整归一后相等，取消 `other/docs/report.md` 这种任意后缀命中；仅文件名才允许按 basename 匹配，显式目录/根目录限定仍走精确匹配。
- `读取 source.md，整理后保存到 result.md` 不再把 `source.md` 列为缺失交付项；纠偏提示也不会建议覆盖来源。来源与输出指向同一文件（含「读取后覆盖」）进入 `needs_confirmation`，不自动写入。
- 纠偏文案明确列出「已写入并核对 / 尚未完成目标 / 无权或待审批 / 待确认」，写错名只补缺、不盲目重复覆盖；仅有 `workspace_list` 等无关回执仍判 `missing`。

### 8.2 办公交付状态

- 删除 `officeAnyOk` 的误判。`office_generate` 的 `ok:true, prepared:false` 只算 `preparing`，`prepared:true` 只算 `prepared`；派发其它任务算 `dispatched_unrelated`；准备后失败算 `prepared_failed`。
- 只有当前任务已 `completed`、回执与任务 ID 关联、结果里有 `office.bundle.v1` 且版本引用与校验通过，才判 `delivered`。历史同名产物、其它任务产物不算本轮成果。
- executor 不在本轮等待自身任务完成（避免死锁/重复生成），沿用既有任务完成门禁；对外回复按真实阶段收口，不把「已准备」说成「已交付」。

### 8.3 taskType 接线与策略迁移

- `server/agents/runtime.js` 的 `execute()` 现在向 `runAgentTurn()` 传递结构化 `taskType`；`buildPolicy()` 只在共享策略已含 `budgets.tiers` 时增量投影分档配置，旧策略保持无 tiers、不自动升级。
- 显式任务预算继续优先：`budget.maxRounds`、`tools.maxToolCalls`、`modelProfile.timeoutMs` 都会收紧投影后的档位；全局 `BLUEBIRD_AGENT_MAX_ROUNDS` 与 120s 绝对截止时间仍生效。审批、工具白名单、角色配置与写入授权路径不变。
- `execute()` 结果回传 `tier` / `budget`，可用不含文件关键词的 goal + `taskType: workspace.file` 从真实调用链回验，而不只测分类函数。
- 迁移：旧策略文件原样保留即保持旧上限；显式启用仍是「PUT 含 `budgets.tiers` 的策略」或 `PUT {"reset":true}` 恢复新默认。回滚可恢复旧策略文件副本或 PUT 不含 tiers 的旧形状策略；紧急收紧用环境变量。读取回验由 `GET /agent-policy` 的 `budgetTiers` 与任务结果 `tier`/`budget` 给出，不修改生产配置。

### 8.4 修复前后对照（同组输入，模拟服务商 + 隔离工作区）

新增专项：`node tests/agent-pr304-review.test.js`。首次复核修复前 **8 通过 / 15 失败**（另有一次测试夹具缺 provider 的初始化异常）；首次复核后 **23 通过 / 0 失败**；二次复核补充失败派发与产物归属反例后为 **26 通过 / 0 失败**。

| 用例 | 修复前 | 修复后 |
| --- | --- | --- |
| 《Bluebird 产品战略与发展规划.md》 | `pathHints=[]`，写错名仍 `delivered` | 完整目标入 `pathHints`，错名判 `partial` |
| 反引号同名目标 | 只识别到 `产品战略与发展规划.md` | 完整识别 `Bluebird 产品战略与发展规划.md` |
| `docs/report.md` → `other/docs/report.md` | `delivered` | `partial`，`missingHints=[docs/report.md]` |
| `读取 source.md → 保存 result.md` | `missingHints=[source.md]` | `missingHints=[]`，来源哈希前后一致 |
| 来源/输出冲突 | 未识别 | `needs_confirmation`，不自动写 |
| `office_generate prepared:true` | `delivered` | `prepared`，回复「尚未提交」 |
| 准备后失败 / 历史同名产物 | `delivered` | `prepared_failed` / 未交付 |
| 派发 `research.analyze` | `dispatched_pending` | `dispatched_unrelated` |
| `taskType=workspace.file` + 无文件关键词 goal | 未传 taskType、按 standard | `taskType` 到达运行时，按分档且尊重 3 轮低上限 |
| 旧策略无 tiers | 无分档 | 仍无 tiers，读取回验 3 轮，不自动升级 |

真实写入验证：隔离工作区中 `wrong.md` 8 字节、`other/docs/report.md` 18 字节、`result.md` 18 字节均为真实落盘；`source.md` 写入前后 SHA-256 一致；`result.md` 的字节数与 SHA-256 与回执一致。办公状态由注入的任务/产物检查器判定，没有等待 executor 自身完成。

## 9. PR #304 二次复核修复（真实派发链）

二次复核发现：`/chat` 真实派发已创建并完成 `office.file.generate` 任务，HTTP 下载的清单与 CSV 字节也正确，但 `chat.json.delivery` 却是 `officeAttachment / dispatched_unrelated`，`office=null`。根因是运行时 `receipts.push` 只保留通用字段，丢掉工具结果里的 `taskId` / `taskType` / `expectedDeliverables`；`agent-delivery-guard.js` 的 `isOfficeDelegate` 只有弱判据；`verifyCurrentDelivery` 没把可信任务与提交产物传给守卫。直接构造 guard 入参的单测覆盖不到这条断点。

- `agent-runtime.js` 对工具结果做交付元数据白名单投影，只保留 `taskId`、`taskType`、交付契约、准备/提交状态、产物版本等服务端字段；路径仍取工具结果优先，不把模型参数当作任务身份。`office_generate` 的任务 ID / 类型来自运行时绑定，模型不能指定或覆盖；失败派发不会被记录成成功等待。
- `agents/runtime.js` 向 `runAgentTurn()` 注入只读 `getTask`，`verifyCurrentDelivery()` 按当前任务 ID 或成功派发回执里的任务 ID 回查任务与 `result.artifacts`。`isOfficeDelegate` 改为逐条派发回执判定：成功回执的办公任务类型/交付契约，或按该回执 `taskId` 回查到的办公任务才算派发；`research.analyze` 仍是 `dispatched_unrelated`，失败派发是 `failed`。
- `prepared:true` 仍只算 `prepared`，不在 executor 本轮等待自身完成。任务提交后，办公交付必须同时满足任务 `completed`、引用版本存在、产物存储归属等于当前任务、commit 状态为 `committed`、产物内容能被办公清单与字节哈希复核；任一不满足都不判 `delivered`。
- 真实 `office-chat-dispatch` 回归把用户消息改为「请生成办公文件附件：会议纪要.md 和 行动项.csv」，断言 `chat.json.delivery` 与真实创建的任务 ID 一致，同时保留任务归属、清单版本、下载哈希与 BOM 验证；另加真实 `/chat` 无关派发与失败派发反例。

回归：`office-chat-dispatch` 27/27（修复前 24 通过 + 新增 1 项失败：`dispatched_unrelated / office=null`），`agent-pr304-review` 26/26，`agent-execution-budget` 50/50（含 #299）。受影响回归与全量 CI 交 GitHub Actions。

## 10. PR #304 三审修复（派发终态与时序）

三审发现：主控在派发后生成回复之前，任务已经进入终态时，`verifyOfficeDelivery()` 仍只看 `resolvedTask` 是否失败，而成功派发回执一旦命中就无条件返回 `dispatched_pending`。真实 `/chat` 中，把执行器的 `会议纪要.md` 改成 `会议纪要.invalid` 后，回复前任务已是 `failed / office_delivery_missing`，但 HTTP 仍返回 `dispatched_pending`、`resultPending=true`、`failedCodes=[]`，并把失败包装成“稍后交付”。

- `evaluateOfficeDelegate()` 对每条成功办公派发只按该回执自己的 `taskId` 回查可信任务与产物；多派发按「已交付 > 明确失败/未核验 > 仍等待」取最有结论的一条，不串用其它任务的状态或产物。
- 终态语义按仓库 `status-vocabulary.js`：`failed` / `cancelled` / `timed_out` / `recovery` 是终态，不再等待；`retrying` 与 `waiting_approval` 属于恢复中/审批中，仍可等待但 `resultPending` 反映真实阶段。终态失败返回 `failed`、正确任务 ID、`resultPending=false` 与安全失败码（如 `office_delivery_missing`）。
- 任务 `completed` 但产物未通过版本归属和清单字节哈希核验时，返回 `completed_unverified`，明确“未核验”，不伪装等待，也不声称交付。
- `applyDeliveryToReply()` 对终态失败与未核验移除模型原文里的“稍后交付”承诺，不再只在前面追加一句更正。

三组真实 `/chat` 时序由 Promise 屏障控制（禁止 sleep）。`tests/office-chat-dispatch.test.js` 修复前：任务先完成场景固定 `pending` 断言失败；任务先失败场景 HTTP 为 `dispatched_pending`、`resultPending=true`。修复后：

| 时序 | 回复前任务 | HTTP delivery | 对外回复 |
| --- | --- | --- | --- |
| 主控先回复 | `queued`，未终态 | `dispatched_pending`、`resultPending=true` | 任务完成前不确认附件 |
| 任务先完成 | `completed` | `delivered`，钉住任务 ID 与版本 | 不声称未完成 |
| 任务先失败 | `failed / office_delivery_missing` | `failed`，`resultPending=false`，`failedCodes=[office_delivery_missing]` | 不承诺稍后交付 |

回归：`office-chat-dispatch` 35/35（修复前 27 项中固定 pending 断言失败 + 新增 8 项时序断言），`agent-pr304-review` 32/32（新增 6 项终态/恢复中/多派发断言），`agent-execution-budget` 50/50（含 #299）。无关派发与派发调用失败反例保留；全量 CI 交 GitHub Actions。

## 11. 聊天办公交付意图修复（fix/chat-office-intent-trae）

真实聊天里「总结一份内容大纲，以PDF的格式给我」只得到文字，任务书要求明确格式也必须进入派发与交付核验；同时真实记录出现「工具已成功但正文说未执行任何工具」。本节记录修复边界与验证，不改前端、不改桌面运行副本。

### 11.1 意图识别

- `agent-delivery-guard.js` 新增「以/用/按 PDF 格式」「整理成 PDF」「PDF 格式发我」三类格式交付表达，并提取 `officeFormats`（pdf / word / excel / slides / markdown）进入 `intent` 与派发计划。
- 能力问句（「能生成 PDF 吗」「PDF 能导出吗」）判为 `ambiguous_capability_question`，只回答能力，不自动派发；否定交付（「不要生成 PDF 文件」「不生成附件」）与「只给我文字」判为 `draftOnly`，不触发纠偏。
- 「总结这个 PDF」「这个 PDF 的格式是什么」仍判 `none`，检索不等于交付。

### 11.2 办公纠偏

- `agent-runtime.js` 的交付纠偏从 `workspaceFile` 扩展到 `officeAttachment`，但只在该回合能看到 `delegate_to_bot`（主控）且状态为 `missing`（本轮完全没有派发/生成回执）时触发；已派发、审批中、执行中不重复建任务。轮数与预算沿用 #304 的分档，不新增轮次。
- `buildCorrectiveInstruction()` 的办公分支要求 `delegate_to_bot` + `taskType=office.file.generate`，goal 明确文件名与格式，context 必须带上本轮已取回的材料要点与来源，不允许空目标；主控不得越权直写，派发成功只能如实说明等待任务完成。
- 明确格式进入交付核验：`inspectOfficeArtifact()` 只投影清单里的格式元数据；任务完成但产物格式与要求不符（例如要求 PDF、实际 docx）返回 `format_mismatch`，不判 `delivered`，并按真实格式改写回复。清单没有格式信息时不做格式否定。

### 11.3 工具回执事实

- 模型正文出现「未执行/没有调用……工具」的全盘否认，且本轮确有成功工具回执时，`applyToolReceiptFacts()` 在正文前追加一段服务端事实：实际工具名与次数、失败项、办公附件状态（未调用生成/未派发/已派发待完成/已完成/失败/格式不符）。不改写模型正文，也不做全局字符串替换。
- `claim-guard.js` 识别到该服务端事实段且包含真实工具名时跳过二次改写，避免“模型否认 → 声称核对 → 仍无结论”的空转；没有回执的普通聊天不追加任何内容。

### 11.4 跨会话历史检索接线

- `tool-search-past-messages.js` 的 `purpose` 从自造值 `tool_search_past_messages` 改为检索执行器白名单内的 `agent_tool`，修复 `invalid_purpose` 导致的历史消息检索不可用；范围仍只限本用户、排除当前会话，不扩权限。

### 11.5 验证与证据

- `tests/agent-pr304-review.test.js`：49/49。新增格式交付正例 4 项、反例 4 项、能力问句/已有文档阅读与交付请求的边界、办公纠偏文案、格式不符/格式匹配、回执事实与正常聊天不受影响等 17 项断言。
- `tests/office-chat-dispatch.test.js`：53/53。新增真实 `POST /chat` 的 PDF 场景：用户原句先 `knowledge_search`、模型只回文字 → 纠偏轮可见 `delegate_to_bot` → 唯一任务派发 → `completed` → `office-files` ready → 下载哈希一致 → PDF.js 深校验通过；另有「工具成功但正文否认」场景固定 `【工具回执】` 与未派发状态。本机无 LibreOffice，PDF 渲染字节由仓库样例 `docs/samples/office-pdf/minutes.pdf` 提供，清单校验、提交、下载与 PDF.js 解析均为真实实现。
- `tests/retrieval-cross-session.test.js`：6/6。新增工具 handler 真实检索：可查本用户其它会话、排除当前会话与其他用户。
- `tests/agent-execution-budget.test.js` 50/50、`claim-guard-file-write` 7/7、`claim-guard-read-reminder` 6/6 保持不变。
- 未验证：没有付费模型调用；真实部署环境的 PDF 引擎渲染未在本机执行（无 soffice），以样例字节 + 真实解析替代并在 PR 中标注。

## 12. 办公任务工具优先级修复（fix/office-task-tool-priority）

真实桌面记录：主控派发 `office.file.generate` 时省略 `allowedTools`，任务按默认落库为 executor 全量白名单（10 个）；运行层 `buildPolicy()` 再按声明顺序 `slice(0, MAX_TASK_TOOLS=6)`，`office_generate`（第 9 位）被 workspace 工具挤掉。执行器只能用 `workspace_write` 写了一个 `.md`，任务终态以 `office_delivery_missing` 失败，界面显示「任务没有生成需要的文件就被判定完成，已被服务端拦截」。

- `manifest.prioritizeTaskTools()`：按任务类型把必需工具（`office.file.generate → office_generate`）排到最前，再应用 6 个工具上限；其它任务保持原顺序。`agents/runtime.buildPolicy()` 改用它，任何入口创建的任务都不会再因截断丢失办公工具。
- `delegate_to_bot`：省略 `allowedTools` 的办公任务默认申请 `office_generate + knowledge_search + workspace_list + workspace_read`，并与 **executor 运行配置 ∩ Manifest** 取交集（只启用 `office_generate` 时默认就只有它）；不含 `workspace_write`（避免触发写入审批），也不会被上限截断。显式请求按实际启用集合严格校验，不静默扩大或改写权限；显式收窄缺少 `office_generate` 时直接拒绝派发（fail-closed）。任务创建层（`tasks.createTask`）对 `office.file.generate` 同样校验必需工具，任何入口都无法创建缺 `office_generate` 的办公任务。
- executor 系统提示明确禁止用 `workspace_write` 写 `.pdf/.docx/.xlsx/.pptx` 或伪造二进制内容冒充办公交付；办公工具不可用时如实说明。
- 回归：`office-chat-dispatch` 62/62（主控省略 `allowedTools` 时按实际配置取交集、执行器收到禁止冒充的办公交付约束并交付 PDF；部分只读工具、只启用 `office_generate`、必需工具禁用、显式越权与缺工具收窄均有断言）、`agent-pr304-review` 59/59（6 个上限下保留 `office_generate`、非办公任务顺序不变、`buildPolicy` 生效）。
