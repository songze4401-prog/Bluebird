# 语音通话与通话派任务（P1）

对话页左上角电话图标 → 弹层通话。轮次制半双工：录音 → 上传识别 → 前台短回复 → TTS 播放；用户口头派活时前台立刻 `delegate_to_bot`，后台子代理执行，结果另行播报（P2）。

本版本只做 P1 骨架；不做真双工、WebRTC、端侧识别、通话录音回放。

## 接口

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/call/asr` | `multipart/form-data`，字段 `audio`；返回 `{ ok, text, durationMs, elapsedMs }` |
| POST | `/call/turn` | `{ sessionId, callId?, text, clientMessageId? }`；落盘用户话与回复，附 TTS |

两个端点都挂 `requireAuth`。ASR 不落盘、不写会话；通话音频只用一次。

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

## 录音与 VAD（端侧）

- `expo-audio` 录音，`RecordingPresets.HIGH_QUALITY` + `isMeteringEnabled`。
- VAD 常量：阈值 -35 dB、静音 800ms、最短 300ms、最长 30s。
- 播放结束自动回到倾听；切后台停录音/播放；挂断只停本地，**不取消已派任务**。
- 音频文件由系统临时目录产生，上传后不保留。

## 配置

`app.json` 已补 `expo-audio` 插件、iOS 麦克风文案、Android `RECORD_AUDIO`。Expo Go 可能不生效，dev build / 正式包必须重新打包。

## 测试与已知边界

- 新增 `tests/call-*.test.js` 与 `tests/unit/call-*.test.ts(x)`。
- P0 已实测：ASR 200（0.72s 音频 645ms）、TTS 短句 774–1174ms、真实千问派任务成功（任务 running）。
- 已知环境问题：本机以「后台进程」方式启动服务时，模型网关的 pinned fetch 连不上上游（前台同一代码可通），属运行环境网络差异，不影响前台运行的常规部署；排查时先在终端前台启动服务验证。
- P2 播报队列、P3 取消/审批/挂断提示在后续阶段实现；`/call/end`、`/call/pending` 尚未提供。
