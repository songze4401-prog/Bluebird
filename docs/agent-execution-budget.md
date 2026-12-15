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
