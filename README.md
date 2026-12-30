# Bluebird

**Personal AI Operating System｜个人 AI 操作系统**

*A local-first personal AI operating system built around a unified agent runtime, persistent memory, and multi-agent collaboration.*

大多数 AI 助手停留在“一问一答”的对话窗口里：关掉会话，背景就忘了；换个工具，上下文又得从头交代。Bluebird 想解决的正是这件事——把长期记忆、任务编排、多 Agent 协作和工具调用放进同一套运行时，搭一个真正属于个人的本地 AI 基础设施。

它不只负责聊天。它尝试记住你的上下文与习惯，在需要时拆解复杂任务、调度不同专长的 Agent 和外部工具去推进工作，并把每一次运行的过程留下来，可观测、可评测、可复盘。

## 核心方向

- Persistent Intelligence（长期记忆）：跨会话沉淀知识、经验与上下文，不用每次从头交代背景。
- Autonomous Agents（多智能体协作）：不同专长的 Agent 拥有独立工作空间，支持任务委派与协同执行。
- Unified Runtime（统一运行时）：集中管理 Agent 生命周期、任务调度、事件流转与执行环境。
- Personal Identity（可配置人格）：支持自定义人设、行为规则与长期偏好，贴合个人交互习惯。
- Multimodal Intelligence（多模态交互）：面向文本、图像、语音的统一交互框架（完整多模态能力仍在演进中）。
- Model & Tool Ecosystem（模型与工具生态）：接入多模型并支持路由分发，通过可扩展接口调用外部工具。
- Continuous Evolution（可观测与评测）：内置运行追踪、监控与质量评估，让系统迭代有据可依。

## 当前状态

项目目前处于持续开发阶段，采用单用户、本地优先（Local-first）架构：

- 技术栈：Expo / React Native 客户端 + Node.js / Express API，数据暂由本地 JSON 与文件系统管理。
- 当前进度：统一运行时的基础能力已经搭好，长期记忆、专业 Agent、任务执行、统一检索、模型接入、系统监控与评测模块均已落地并持续迭代；Android 端已打通签名 APK 的 CI 构建与审批发布流程，客户端使用 Bluebird 吉祥物作为启动图标。
- 部署方式：服务端可部署在自有服务器上，合并到主分支的变更会被自动拉取生效；日常开发以小步 PR 推进，每次合并都经过 CI 质量门。
- 已知限制：目前受限于单进程运行与本地 JSON 存储（数据库迁移在规划中），部分能力尚未完工，真实的端到端验证仍需加强。多用户、分布式执行与完整多模态属于后续演进规划，现阶段尚未交付。

## Stack

- Client: React Native 0.88 / Expo 58 / TypeScript；单入口 `index.ts` → `app/v9/V9Root.tsx`（v9 UI，mock-only），无 Expo Router。
- API: Node.js / Express 5.2，默认 `:3000`，**必须单进程运行**（数据目录由进程内缓存整文件重写，启动时强制单实例锁）。
- Models: 内置 DeepSeek（`DEEPSEEK_API_KEY`）+ 用户配置的 OpenAI Chat Completions 兼容服务。
- Storage: `server/data/`（或 `BLUEBIRD_DATA_DIR`）下的 JSON 文件 + `uploads/` + `sticker-repo/`。

## Quick start

```bash
npm install

# 配置（不要提交 .env；客户端与服务端 token 必须一致）
cp .env.example .env
cp server/.env.example server/.env

node server/index.js       # API :3000
npx expo start             # Metro :8081
```

`server/.env` 读取 `DEEPSEEK_API_KEY`、`BLUEBIRD_API_TOKEN`、`PORT`、`MEMORY_ENABLED`、`BLUEBIRD_MONITORING`、`BLUEBIRD_CORS_ORIGINS`（浏览器来源白名单，未配置时只允许本地 Expo Web 开发端口）；根 `.env` 读取 `EXPO_PUBLIC_API_URL`、`EXPO_PUBLIC_BLUEBIRD_API_TOKEN`。

## Quality gates

```bash
npm test                    # backend: auto-discovers tests/*.test.js (217 files / 4727 checks)
npm run test:unit -- --ci   # frontend: 77 suites / 940 cases
npx tsc --noEmit            # TypeScript
npm run lint                # Expo ESLint
npm run eval:context        # real-model capability eval (needs DEEPSEEK_API_KEY; not in CI)
npm run eval:retrieval      # fixed-corpus unified retrieval eval (lexical/exact; no external model)
npm run eval:embedding      # real embedding + hybrid + reranker open-domain eval (needs a real embedding/reranker service; not in CI)
```

真实 Agent 审计基线（W0，当前预期非零退出，直到 W1/W2/W3 修复）：

```bash
npm run audit:agent -- --run --out audit-agent-e2e.json
```

它真实启动 API、使用临时数据目录、按 A–F 检查跨轮文件连续性/委派/长任务；缺凭证时返回 2，不伪装通过。

CI (`.github/workflows/ci.yml`) runs TypeScript, lint, the fixed evaluations, and a single coverage-verifier invocation that executes every backend suite and Jest once on Node 22, plus two data-isolation tripwires that ensure tests never read or write the real `server/data`.

## Data safety

- Everything the user owns lives in one directory: `server/data/` or `BLUEBIRD_DATA_DIR`. It is gitignored.
- The API must run as a single process; a second instance is refused by the startup lock.
- Each session retains up to 1000 messages; `/history` returns at most 200 per page and the client loads older pages with a `before` cursor. Trimming releases unreferenced upload files.
- Back up with `node scripts/bluebird-backup.js` (recursive snapshot + SHA-256 manifest). API keys are excluded by default; see `AGENTS.md` for `--encrypt-secrets`.
- Rehearse restore with `node scripts/bluebird-restore-drill.js`.
- `api-keys.json` is plaintext at rest (best-effort `0600`); do not commit the data directory or `.env` files.

## Observability

- 只读控制台：设置抽屉 →「系统监控」；总览 / Trace / 上下文·记忆 / 工具 / 模型·成本 / 错误·事件 / 安全·可靠性 / 健康·告警。
- 真实链路埋点覆盖 HTTP、会话、上下文、记忆检索、模型、工具、SSE 与落盘；事件/Trace/审计/告警分别有界存储于 `server/data/monitoring/`（`BLUEBIRD_DATA_DIR` 可覆盖）。
- 默认启用；`BLUEBIRD_MONITORING=0` 可关闭，前端会显示 disabled/degraded，而不是健康。API 只读、复用 Bearer 鉴权，入口为 `/monitoring/*`。
- Token 用量优先使用供应商 usage；成本未配置费率时显示“未配置”，不编造金额。外部通知未配置，当前只有站内告警。
- 契约、指标口径、告警规则、容量上限与未完成项见 `docs/observability.md`。

## Documentation

- `AGENTS.md` — architecture, data safety, commands, tests, and rules. This is the primary engineering reference.
- `docs/archive/phase5-charter-2026-11-06.md` — Phase 5 立项书：Notion v1.0 未实现项的交付包拆分、每轮验收定义、轮数估算（14–20 轮，中位 16）与里程碑对应的台账预期状态。
- `docs/phase5a-eval-tiers-and-comparators.md` — Phase 5-A 第 1 轮（§14）：评测集四类分层与可见性裁剪、泄漏检测与轮换退役、五类可比较基线与配置记录身份，含 `--matrix`/`--leak-scan` 实测输出与已知限制。
- `docs/archive/phase5a-quality-indicators-2026-11-07.md` — Phase 5-A 第 2 轮（§7）：八项质量指标的可执行口径（过度拆解率、并行耗时收益、失败恢复率、重复副作用率、证据完整率、来源独立性、Reviewer 检出率、审批命中率与误拦截率），unknown 绝不回落成 0 的三条硬约束、两份实测语料的逐行数字，以及本轮实测发现的四处假数与修法。
- `docs/archive/phase5b-throttle-breaker-storm-2026-11-07.md` — Phase 5-B 第 1–3 轮（§26）：Run/Task/Agent/Provider 四维限流阈值、Provider/工具/Worker 三态熔断（滑动窗口 + 半开探测名额 + 确定性错误不计故障率）、重规划风暴五条细则，三处生产接入（`createChatCompletion`、工具网关、路由剔除）与审计落账口径，以及第 3 轮的闸门开/关本地开销基准（三态归因、可比性硬规则、慢上游对照与基准自身的已知限制）。
- `docs/archive/handover-2026-11-03.md` — handover snapshot: current baseline, what P1–P6 actually proves, unverified/blocked items with evidence, hard constraints, and the acceptance command chain.
- `docs/persona-custom-prompt.md` — the user-authored persona text: field contract, priority order, untrusted-text handling, and validation error codes.
- `docs/unified-retrieval.md` — unified semantic retrieval/knowledge index: contracts, source connectors, hybrid pipeline, API, limits, verified/blocked capabilities.
- `docs/voice-call.md` — 语音通话（P1–P3）：轮次制录音/ASR、通话回合、6 个通话专用工具与模型选择；结果播报（合并窗口 / 还在查 / 长结果先问 / 失败必播）；挂断记结束时间、下次进入对话页提示「通话期间有 N 个任务完成」。
- `docs/video-analysis.md` — 视频画面分析（P0–P3）：裸流上传与容器白名单、串行任务与取消/恢复、画面时间线与带时间引用的追问、局部高密重采样与原件保留策略、每日配额/镜头采样/统计与运维控制台；明确本版本不含音频与 OCR。
- `docs/p5-profile-feedback.md` — traceable profile and confirm/deny/correct feedback: derived-view contract, source trace, idempotency, tombstones, API and limits.
- `docs/p6-ops-visualization.md` — Memory Center profile/timeline/graph, manual governance, audit console and permission checks.
- `docs/observability.md` — monitoring architecture, event/metric contract, alert rules, retention, privacy, and known gaps.
- `MODEL_ROUTING_RISKS.md` — current status of model-routing risks; the 2026-10-25 original is archived under `docs/archive/`.

## License

MIT
