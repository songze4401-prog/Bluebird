# 语音通话与通话派任务（P1–P3）

对话页左上角电话图标 → 弹层通话。轮次制半双工：录音 → 上传识别 → 前台短回复 → TTS 播放；用户口头派活时前台立刻 `delegate_to_bot`，后台子代理执行，结果另行播报（P2）。

已完成 P1 骨架、P2 结果播报、P3 取消/确认/进度与挂断后提示；不做真双工、WebRTC、端侧识别、通话录音回放。

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/call/asr` | `multipart/form-data`，字段 `audio`；返回 `{ ok, text, durationMs, elapsedMs }` |
| POST | `/call/turn` | `{ sessionId, callId?, text, clientMessageId? }`；落盘用户话与回复，附 TTS |
| POST | `/call/announce` | `{ sessionId, callId?, taskIds }`；读任务生成 ≤200 字口语稿并合成语音 |
| POST | `/call/end` | `{ sessionId, callId? }`；记结束时间，回 `{ pendingResults }`，不取消任务 |
| GET | `/call/pending` | `?sessionId=&ack=1`；通话以来完成、没在通话里播报过的结果条数与摘要 |

全部端点挂 `requireAuth`。ASR 不落盘、不写会话；通话音频只用一次；announce 只读任务、不写会话。

## 通话回合

- 复用 `prepareChatRequest → prepareTurn(path:'call') → executeTurn → sanitizeReply → completeChatTurn`，不另起一套。
- `path='call'` 时：不读全局工具开关；模型参数固定 `temperature 0.4 / maxTokens 400 / timeout 20s`；普通 `/chat`、`/chat/stream` 参数与行为不变。
- 策略覆盖为 `bounded_autonomy` + 6 个工具白名单 + `maxToolCalls 3`。
- 追加两块 system：`call-core`（通话规则，critical）与 `call-tasks`（本会话未终态任务摘要，无任务不追加）。
- 任务进度用既有 `checkpoint` / `heartbeatAt` 翻译，不新增任务状态或存储字段。

## 工具白名单（恰好 6 个）

`delegate_to_bot`、`get_bot_task_status`、`cancel_bot_task`、`decide_bot_approval`、`memory_remember`、`memory_search`。

`cancel_bot_task` 与 `decide_bot_approval` 标记为 `callOnly`：普通聊天策略（`allowedTools=null`）看不到它们，模型即使凭空调用也会被 `tool_not_allowed` 拒绝；只有通话策略显式列出时才会暴露与执行。

## 前台模型

优先选「已配 Key + 声明 `tools:true`」的千问型号，顺序：`qwen4-35b-a3b` → `qwen-flash-2025-07-28` → `qwen4-max` → 其它 qwen → 非 qwen。可用 `BLUEBIRD_CALL_MODEL_ID` 显式覆盖。只影响通话，不改全局默认模型。

P0 实测：网关里名为 `Qwen` 的旧条码已 404，当前可用 `qwen4-35b-a3b`；`Qwen` 保留在配置里但不会被优先选中。

## 结果播报（P2）

`/call/announce` 是唯一播报入口，服务端只读任务字段（`status` / `goal` / `result.summary` / `errorCode`），模板化成口语稿：

- 完成：`<目标>，结果出来了：<摘要>`；失败：`<目标>没查成，<原因>`；超时 / 取消 / 还在查各有对应说法。
- 多条一次播报合并为「有 N 件事：…」；单次最多 4 条，整稿硬限制 200 字（TTS 上限 600）。
- 错误码不外抛英文，统一翻成「额度不够 / 你刚才没同意 / 超时了…」，未知码退「出了点问题」。
- 跨会话任务一律 404 `call_task_not_found`：通话只能听到自己派出去的事。
- 合成失败仍返回文字稿，附 `voiceError`，端侧退到通用 TTS 朗读兜底稿。

端侧队列（`app/v9/components/call/call-queue.ts`，纯函数）固定四条规则：

1. **不插嘴**：只有 `idle` 才开口，`listening/thinking/speaking` 一律排队。
2. **合并窗口 2s**：第一个结果到达后 2 秒内到齐的一批合成一次播报。
3. **还在查**：任务 running 超过 10 秒且空闲，主动播一次，每个任务只一次。
4. **长结果先问**：`summary` 超过 200 字先问「现在方便听吗」，肯定答复后才播；答非所问最多再问一次，问满两次直接播，避免结果永远卡住。

结果通过 `lib/adapters/tasks.ts` 的 `subscribeAgentResults(sessionId, onEvent, signal)` 订阅；挂断时 abort，不取消任务。

## 取消 / 口头确认 / 进度（P3）

- 「算了 / 别查了」→ 前台调 `cancel_bot_task`，走 `runtime.cancelTask` 真中断（不是只改状态）。
- 子代理要发消息、付款、删除时通过审批暂停；前台把问题原样转达，用户明确答应后才 `decide_bot_approval` 放行，答复含糊就再问，不替用户决定。
- 「查到哪了」→ `get_bot_task_status` 用既有 `checkpoint` / `heartbeatAt` 翻译成「已查 3 轮，正在第 4 步」，不改任务存储。
- 两个新工具只在通话白名单里，普通聊天不可见、也不能执行。

## 挂断与事后提示（P3）

- 挂断只停本地：停录音、停播放、断结果流，并 `POST /call/end` 记结束时间；**不取消任何任务**。
- 每轮通话的起点、已播报任务、「已提示到哪」记在 `server/call-ledger.json`（只保留最近 40 次通话、7 天，只有 taskId 与时间戳，不含消息正文）。
- 下次进入对话页调 `GET /call/pending?ack=1`：`count > 0` 时顶部显示「通话期间有 N 个任务完成」，点一下进任务页；只提示、不自动播报。
- 判定口径：本会话、`终态`、完成时间 ≥ 通话开始、未被 `/call/announce` 播过、且晚于上次提示的时间点。挂断后才完成的任务同样算，所以不会漏。

## 录音与 VAD（端侧）

- `expo-audio` 录音，`RecordingPresets.HIGH_QUALITY` + `isMeteringEnabled`。
- VAD 常量：阈值 -35 dB、静音 800ms、最短 300ms、最长 30s。
- 播放结束自动回到倾听；切后台停录音/播放；挂断只停本地，**不取消已派任务**。
- 音频文件由系统临时目录产生，上传后不保留。

## 配置

`app.json` 已补 `expo-audio` 插件、iOS 麦克风文案、Android `RECORD_AUDIO`。Expo Go 可能不生效，dev build / 正式包必须重新打包。

## 语音输出与模型档案（2026-12-12）

设置 → 语音是「一个开关 + 一份通用配置 + 一列模型档案」：开关控制是否合成语音条；通用配置放 DashScope 的 Key / 地域 / 接口地址；模型档案是若干「名称 + 模型 + 音色」组合，点一下即切换，添加新模型不会覆盖已有档案。

存储 `server/data/voice-config.json`（schema v2）：

- 通用：`enabled` / `mode` / `threshold` / `hideText` / `region` / `apiKey` / `endpoint` / `timeoutMs`
- 档案：`profiles: [{ id, name, model, voice, languageType, createdAt }]` + `activeProfileId`
- 顶层 `model` / `voice` / `languageType` 只是激活档案的运行时投影，不再落盘；TTS、ASR、缓存 key 继续读顶层，调用方无需感知档案。
- 旧配置（v1）首次读取时自动生成一条「千问语音」档案；任何写操作后落为 v2。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/voice/config` | 通用配置 + 档案列表 + 激活档案 |
| PUT | `/voice/config` | 通用字段；`activeProfileId` 切换；顶层 `model/voice` 落到激活档案（旧前端兼容） |
| POST | `/voice/profiles` | 新建档案（名称 ≤20 字、最多 10 条） |
| PUT | `/voice/profiles/:id` | 改名称 / 模型 / 音色 |
| DELETE | `/voice/profiles/:id` | 删除；最后一条返回 409；删除激活档案时自动切到剩余第一条 |
| POST | `/voice/test` | 可选 `profileId`，只临时试听、不切换激活档案 |

缓存 key 含模型、音色、地域、`languageType` 与文本，切换档案不会互相覆盖音频。

## 测试与已知边界

- 新增 `tests/call-*.test.js` 与 `tests/unit/call-*.test.ts(x)`。
- P0 已实测：ASR 200（0.72s 音频 645ms）、TTS 短句 774–1174ms、真实千问派任务成功（任务 running）。
- 已知环境问题：本机以「后台进程」方式启动服务时，模型网关的 pinned fetch 连不上上游（前台同一代码可通），属运行环境网络差异，不影响前台运行的常规部署；排查时先在终端前台启动服务验证。
- P2 已实现：结果订阅、合并播报、还在查、长结果确认、失败必播。
- P3 已完成：取消与口头确认工具、进度回答、`/call/end` 与 `/call/pending` 事后提示。
- 播报延迟取决于任务完成时刻；端侧每秒轮询一次队列，最坏多等 1 秒。
