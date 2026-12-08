# 遗留聊天栈登记（legacy-chat-stack）

> 状态：**保留（不删除）**，等待复用
> 登记日期：2026-12-05
> 背景：v9 UI 重写后，下列 9 个文件不再被生产入口 `index.ts` 引用，在依赖图上表现为孤儿。
> 结论：其中 3 个是流式与消息变换的**唯一实现**，删除等于重写；另外 6 个是 v9 尚未覆盖的能力参考。

---

## 1. 清单

### 1.1 库（F2 直接复用，禁止删除）

| 文件 | 行数 | 职责 | 复用点 |
|---|---|---|---|
| `lib/stream.ts` | 267 | `POST /chat/stream` 的 SSE 客户端。RN 的 fetch 不支持读取流式响应体，这里用 **XHR onprogress** 增量读 `responseText`，按 `\n\n` 分帧、解析 `data:` 行，支持 fallback / abort / error 三态 | **已接入 v9 发送链路**（工具步骤实时事件）；正文增量仍未接 |
| `lib/chat-messages.ts` | 373 | 纯函数变换层：服务端响应 / 流式文本 → 渲染用 `Message[]`。含分条、工具步骤视图、流式气泡替换、历史映射、欢迎语 | 流式期与 done 后的分条一致性 |
| `lib/agent-results-stream.ts` | 168 | 子 Agent 结果 SSE：`snapshot` 断线重连 + 增量推送 + 按消息 id 去重 | 任务页实时回传（v9 目前是一次性拉取） |

### 1.2 状态编排层（能力参考，v9 补齐后再评估）

| 文件 | 行数 | 职责 | v9 当前缺口 |
|---|---|---|---|
| `hooks/useChatSession.ts` | 925 | 聊天核心：发送、读历史、**上翻分页**、清空、**撤回**、流式分条、断线、失败重试气泡 | 无流式、**无上翻分页**（一次拉全部）、无失败重试 |
| `hooks/useSessionList.ts` | 82 | 会话列表唯一数据源 + 并发刷新只认最后一次（防连点回退） | 连点防抖逻辑 |
| `hooks/useSessionActions.ts` | 163 | 新建 / 选择 / 删除会话时同步「服务端表 + 当前 id + 消息列表」三处状态 + busy 防连点 | 三处状态一致性 |
| `hooks/useAttachments.ts` | 152 | 选图 / 贴纸 / 上传 / 预览，上限 4 张 | **贴纸发送**（v9 聊天无入口）、统一上限校验 |
| `hooks/useModelSelection.ts` | 167 | 当前模型的只读镜像 + 显示名；**每个请求携带 providerId/modelId** | **请求级模型切换**（设置页只能改默认值） |
| `hooks/useStreamingPreference.ts` | 50 | 流式开关，AsyncStorage 持久化，默认开启 | 开关本身 |

---

## 2. 复用计划（F2 顺序）

1. `lib/stream.ts` 已接入 `lib/adapters/chat.ts` 的 `sendStream`：v9 发送时消费工具事件，done 后仍用权威回复；正文流式渲染待后续接入
2. 用 `lib/chat-messages.ts` 处理 delta 分条，不另写一套
3. `lib/agent-results-stream.ts` 接回任务页，替代一次性拉取
4. 从 `useChatSession` 搬三件事到 v9：上翻分页、失败重试、请求级模型
5. 补贴纸入口（后端 `sticker-repo` 接口齐全，只是 v9 没接）

---

## 3. 删除条件

以下三条**同时**满足，才允许删除本清单中的文件：

1. 上表「v9 当前缺口」全部清零，且有测试覆盖；
2. 连续两个版本没有新增引用（`grep -r` 在 `app/`、`lib/`、`hooks/`、`index.ts` 中为空）；
3. `lib/` 三个文件已完成迁移或确认不再需要（它们是唯一实现，不能随 hooks 一起删）。

任何一条不满足，只能标记、不能删除。

---

## 4. 维护约定

- 新增代码 import 这些文件时，必须在 PR 描述里写明用途与后续计划；
- **不要在这些文件上继续加新功能**——它们不是活跃代码，改这里不会影响线上行为；
- 修 bug 时若同时影响 v9 与这里，先改 v9，再评估是否需要回填；
- 本清单与文件头部的 `@legacy-chat-stack` 标记必须同步更新。

---

## 5. 为什么不直接删

- `lib/stream.ts` 的 XHR 流式读法是踩过 RN 兼容性坑的成果（fetch 不支持流式响应体、没有原生 EventSource），重写成本远高于保留；
- `lib/chat-messages.ts` 的分条规则与服务端 `split-reply.js` 是同一套契约，删掉会丢失客户端侧的对照实现；
- 6 个 hooks 记录了 v9 尚未覆盖的四项能力（分页、重试、请求级模型、贴纸），是补齐时的参考实现。
