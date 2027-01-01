/* global __dirname */
const { Buffer } = require('node:buffer');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '.env') });

const express = require('express');
const cors = require('cors');
// 版本号单一来源：package.json。GET / 不再自带一份会漂移的字面量。
const { version: SERVER_VERSION } = require('../package.json');
const retrieval = require('./retrieval');
const { createRetrievalRouter } = require('./retrieval/routes');
const { createAgentRouter } = require('./agents/routes');
// 阶段 5C：能力开关信息（GET / 的 capabilities.officeTools）。
const officeGenerateTool = require('./tool-office-generate');
// 阶段 6B+2：分页预览能力声明（独立开关；GET / 不启动 LibreOffice）。
const pagePreviewService = require('./office/preview/page-service');
const workbookPreviewService = require('./office/xlsx/workbook-service');
const agentRuntime = require('./agents/runtime');
const agentArtifactCommit = require('./agents/artifact-commit');
const orchestrationChat = require('./orchestration-chat');
const agentApprovals = require('./agents/approvals');
const videoJobs = require('./video/jobs');
const { createVideoRouter } = require('./routes/video');
const toolWorkspace = require('./tool-workspace');
const workspacePending = require('./workspace-pending');
const turnReceipts = require('./turn-receipts');
const agentLedger = require('./agent-ledger');
const { estimateTokens } = require('./text-utils');
const skillsLoader = require('./skills-loader');
const { createSkillsRouter } = require('./routes/skills');
// 启用状态经依赖注入进入 skills-loader（拆接口，SCC 冻结门禁 R1）：
// 组装根持有 persona，技能层不回指配置层，避免闭出新循环圈。
skillsLoader.setEnablementProvider(() => getPersonaConfig().enabledSkills || []);

// 生产级可观测性：独立模块 + 只读查询 API。记录失败绝不影响主业务；
// BLUEBIRD_MONITORING=0 可关闭，前端会显示 disabled 而不是健康。
const monitoring = require('./monitoring');
const { createMonitoringRouter } = require('./monitoring/routes');
const auditCapture = require('./monitoring/audit-capture');

// 模型客户端统一由 model-adapter.js 按服务商配置创建（内置 DeepSeek 从
// DEEPSEEK_API_KEY 派生）。缺 key 时服务照常启动（管理接口可用），
// /chat 返回明确提示，而不是模块加载即崩溃。

const app = express();
const PORT = process.env.PORT || 3000;

// 统一错误体：{ error: 中文短句, code: 机器可读码 }。
// 前端 ApiError 直接读这两个字段（lib/api/errors.ts），不再各自拼文案。
// 503 = 服务当前不可用但没坏（存储只读、限流锁定）；500 只留给真正的内部错误。
function storeUnavailable(res, message) {
  return res.status(503).json({ error: message, code: 'store_unavailable' });
}

// CORS 只放行显式来源；原生客户端/curl 不携带 Origin，不受影响。
// 默认仅本地 Expo Web 开发端口，生产必须用 BLUEBIRD_CORS_ORIGINS 配置。
const DEFAULT_CORS_ORIGINS = [
  'http://localhost:8081',
  'http://127.0.0.1:8081',
  'http://localhost:19006',
  'http://127.0.0.1:19006',
];
const CORS_ALLOWED_ORIGINS = (() => {
  const raw = process.env.BLUEBIRD_CORS_ORIGINS;
  const list = (typeof raw === 'string' ? raw : '')
    .split(',')
    .map(item => item.trim())
    .filter(Boolean);
  return new Set(list.length ? list : DEFAULT_CORS_ORIGINS);
})();

function isAllowedCorsOrigin(origin) {
  return Boolean(origin) && CORS_ALLOWED_ORIGINS.has(origin);
}

// 不在允许列表的浏览器来源直接 403，避免把 CORS 配置错误伪装成业务错误。
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && !isAllowedCorsOrigin(origin)) {
    return res.status(403).json({ error: 'Origin 不在允许列表' });
  }
  next();
});
app.use(
  cors({
    origin(origin, callback) {
      if (!origin || isAllowedCorsOrigin(origin)) {
        callback(null, origin || false);
        return;
      }
      callback(null, false);
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
    maxAge: 600,
  })
);

// 简单内存限流：客户端 bundle 里必然带 EXPO_PUBLIC_ token（纯前端无法隐藏），
// 这是缓解 token 泄露后被暴力/盗刷的基本防线。按 IP 限频，不能靠旋转
// Authorization 换桶绕过；认证失败另有独立锁定计数。
const RATE_LIMIT_WINDOW = 60 * 1000;
const AUTH_FAILURE_WINDOW = 5 * 60 * 1000;
const AUTH_FAILURE_MAX = 10;
const rateBuckets = new Map();
const authFailures = new Map();

function clientIp(req) {
  return req.ip || req.socket.remoteAddress || 'unknown';
}

// 默认每分钟 60 次。数值可由部署方调整（自建/压测/自动化），但不允许关掉到 0，
// 也不做不设限：下限 1、上限 100000 都由这里兜住。
const RATE_LIMIT_PER_WINDOW = Math.min(
  Math.max(Number(process.env.BLUEBIRD_RATE_LIMIT_PER_WINDOW) || 60, 1),
  100000
);

function rateLimit({ maxPerWindow = RATE_LIMIT_PER_WINDOW } = {}) {
  return (req, res, next) => {
    const key = clientIp(req);
    const now = Date.now();
    const bucket = rateBuckets.get(key);

    if (!bucket || now - bucket.start > RATE_LIMIT_WINDOW) {
      rateBuckets.set(key, { start: now, count: 1 });
      return next();
    }

    if (bucket.count >= maxPerWindow) {
      res.set('Retry-After', String(Math.ceil((bucket.start + RATE_LIMIT_WINDOW - now) / 1000)));
      return res.status(429).json({ error: '请求过于频繁，请稍后再试' });
    }

    bucket.count++;
    next();
  };
}

app.use(rateLimit());

// 鉴权必须先于 body 解析：未认证请求即使带 8MB JSON 也不会进入 body-parser。
// 只放行根路径（版本探测）与 CORS 预检；所有业务路由仍保留各自的 requireAuth。
app.use((req, res, next) => {
  if (req.method === 'OPTIONS') return next();
  if (req.method === 'GET' && req.path === '/') return next();
  // 视频运维控制台是静态页面（无数据、无密钥），浏览器直接打开不能带 Bearer；
  // 页面内的数据请求仍由前端自行带 Token，服务端接口鉴权不变。
  if (req.method === 'GET' && req.path === '/video/console') return next();
  // P3-10：<Image> 不能带 Header；实测无鉴权读表情包图片为 401。
  // 只在这一条只读图片路径把 query token 转成 Bearer，其他路径口径不变。
  if (
    req.method === 'GET' &&
    /^\/sticker-repo\/[^/]+\/image$/.test(req.path) &&
    typeof req.query.token === 'string' &&
    tokenMatches(req.query.token, process.env.BLUEBIRD_API_TOKEN)
  ) {
    req.headers.authorization = `Bearer ${req.query.token}`;
  }
  return requireAuth(req, res, next);
});

// 视频上传是裸流（octet-stream / video/*），必须注册在全局 JSON parser 之前：
// body-parser 会先消费请求体，反序挂载会让上传流提前结束。
app.use('/video', createVideoRouter({ requireAuth, auditAction }));

// 图片上传路由单独放宽 body limit（base64 比原图大约 33%，5MB 图约 6.7MB）。
// 必须注册在全局 1mb parser 之前：body-parser 按注册顺序消费请求体，
// 反序的话大 body 会先被全局限制拦死，路由级的 8mb 永远等不到。
// 已解析过的请求（req._body）会被后续 parser 跳过，不会解析两次。
app.use('/uploads/image', express.json({ limit: '8mb' }));
// 普通文件上传：10MB 上限经 base64 后约 13.3MB，路由级放宽到 14MB。
app.use('/uploads/file', express.json({ limit: '14mb' }));
// 表情包仓库上传同理：图片以 dataURL 提交，与 uploads 共用 8mb 路由级限额
app.use('/sticker-repo', express.json({ limit: '8mb' }));
// 工作区文件上传只接受 base64 JSON；限额在全局鉴权之后、通用 1MB parser 之前生效。
app.use('/workspace/files/upload', express.json({ limit: '14mb' }));
app.use(express.json({ limit: '1mb' }));

// 埋点中间件注册在 body 解析之后（需要 sessionId 生成脱敏 session_ref）。
// 监控初始化放在单实例锁之后（见文件末尾），避免被拒绝启动的实例先写监控文件。
app.use(monitoring.monitoringMiddleware());

// 统一检索：查询只读，摄取/删除/重建写索引；全部复用 Bearer 鉴权与全局限流。
app.use('/retrieval', createRetrievalRouter({ requireAuth }));
// Memory Bot：独立配置/凭证/会话/任务；写操作复用 Bearer 鉴权与全局限流。
app.use(createAgentRouter({ requireAuth, auditAction }));
// 只读监控 API：复用现有 Bearer 鉴权与全局限流；没有任何写接口。
app.use('/monitoring', createMonitoringRouter({ requireAuth }));
// 技能：清单与启用开关（设置页技能面板用）；load_skill 工具由 BLUEBIRD_SKILLS 控制注册。
app.use('/skills', createSkillsRouter({ requireAuth }));

// 定期清理过期限流桶，防止内存无限增长
setInterval(() => {
  const now = Date.now();
  for (const [key, bucket] of rateBuckets) {
    if (now - bucket.start > RATE_LIMIT_WINDOW) rateBuckets.delete(key);
  }
  for (const [key, failure] of authFailures) {
    if (now - failure.start > AUTH_FAILURE_WINDOW) authFailures.delete(key);
  }
}, RATE_LIMIT_WINDOW).unref();

function getTimeContext(timeZone) {
  const tz = typeof timeZone === 'string' && timeZone.trim()
    ? timeZone
    : 'UTC';

  try {
    const parts = new Intl.DateTimeFormat('zh-CN', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
      hour12: false,
    }).formatToParts(new Date());

    const v = Object.fromEntries(
      parts.filter(x => x.type !== 'literal').map(x => [x.type, x.value])
    );

    const hour = Number(v.hour);
    const period =
      hour < 6 ? '凌晨' :
      hour < 12 ? '上午' :
      hour < 14 ? '中午' :
      hour < 18 ? '下午' :
      hour < 23 ? '晚上' : '深夜';

    return `【当前时间】
${v.year}年${v.month}月${v.day}日 ${v.weekday} ${v.hour}:${v.minute}
时间段：${period}`;
  } catch {
    return '【当前时间】暂时无法确定';
  }
}

function tokenMatches(provided, expected) {
  const { timingSafeEqual } = require('crypto');
  const actual = Buffer.from(String(provided || ''));
  const wanted = Buffer.from(String(expected || ''));
  if (!wanted.length) return false;
  if (actual.length !== wanted.length) {
    // 长度不同也走一次恒定时间比较，避免用长度快速探测 token。
    timingSafeEqual(wanted, wanted);
    return false;
  }
  return timingSafeEqual(actual, wanted);
}

function requireAuth(req, res, next) {
  const expected = process.env.BLUEBIRD_API_TOKEN;
  const auth = req.headers.authorization || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";

  if (!expected || !tokenMatches(token, expected)) {
    const key = clientIp(req);
    const now = Date.now();
    let failure = authFailures.get(key);
    if (!failure || now - failure.start > AUTH_FAILURE_WINDOW) {
      failure = { start: now, count: 0 };
    }
    failure.count += 1;
    authFailures.set(key, failure);
    res.set('WWW-Authenticate', 'Bearer');
    if (failure.count > AUTH_FAILURE_MAX) {
      res.set(
        'Retry-After',
        String(Math.ceil((failure.start + AUTH_FAILURE_WINDOW - now) / 1000))
      );
      return res.status(429).json({ error: '认证失败次数过多，请稍后再试' });
    }
    return res.status(401).json({ error: "Unauthorized" });
  }

  authFailures.delete(clientIp(req));
  next();
}

// 高风险数据操作审计：只记录动作、对象类别、结果、操作者/会话的哈希引用，
// 不记录任何数据正文、路径或令牌原文。监控未启用时为 no-op。
function auditAction(
  req,
  action,
  { target = 'system', result = 'success', sessionId = null, reason = null } = {}
) {
  try {
    monitoring.recordAudit({
      action,
      target,
      result,
      reason,
      actorRef: monitoring.actorRefFor(req.headers.authorization),
      sessionRef: monitoring.sessionRefFor(sessionId),
    });
  } catch (_) {
    /* 审计失败不影响主业务 */
  }
}


const {
  processMemory,
  clearMemories,
  clearSessionMemories,
  recallMemoryBySourceQuote,
  getMemoriesForUser,
  getPendingMemoriesForUser,
  confirmPending,
  rejectPending,
  archiveMemory,
  deleteMemory,
  verifyStoreConsistency,
  getWriteOutcomes,
} = require('./memory');
const {
  detectExplicitMemoryIntent,
  detectMemoryCorrectionIntent,
} = require('./memory-evidence');

const { logDataEvent } = require('./data-events');
const { buildProfile, applyProfileFeedback } = require('./profile');

const {
  getEmotion,
  buildEmotionContext,
  applyTimeDecay,
  applyObservation,
} = require('./emotion');

const crypto = require('crypto');

// 多会话存储：会话列表 / 新建会话 / 按会话读写消息 / 旧数据迁移
// 全部收在 sessions.js，index.js 只负责路由与请求编排。
const {
  DEFAULT_SESSION_ID,
  HISTORY_PAGE_MAX,
  HISTORY_PAGE_DEFAULT,
  getHistoryPage,
  listSessions,
  getSessionForUser,
  checkSessionOwnership,
  createSession,
  getMessages,
  appendMessagesDetailed,
  updateMessageVoice,
  replaceMessages,
  getAllMessages,
  deleteSession,
  renameSessionFromFirstMessage,
} = require('./sessions');

// 在线状态感知：用户活跃状态与「Blue 等待用户回复」分开记录，
// 独立存于 presence.json，不触碰会话、记忆、情绪数据。
const {
  recordReport: recordPresenceReport,
  recordUserMessage: recordPresenceUserMessage,
  recordBlueMessage: recordPresenceBlueMessage,
  resetSessionWait,
  forgetSession,
  getPresence,
} = require('./presence');

// 人格面板配置：独立存于 persona.json，每次 /chat 读取当前值翻译成风格规则。
const {
  DEFAULTS: PERSONA_DEFAULTS,
  CUSTOM_PROMPT_MAX_CHARS: PERSONA_CUSTOM_PROMPT_MAX_CHARS,
  SYSTEM_PROMPT_MAX_CHARS: PERSONA_SYSTEM_PROMPT_MAX_CHARS,
  getConfig: getPersonaConfig,
  saveConfig: savePersonaConfig,
  resetConfig: resetPersonaConfig,
} = require('./persona');

// 内置后端提示词：用户未自定义时使用；控制面板读取/重置也以它为准。
const { BLUEBIRD_SYSTEM_PROMPT } = require('./blue-system-prompt');
const claimGuard = require('./claim-guard');
const {
  requiresReadBack,
  requiresDelegation,
} = require('./tool-postcondition');

// 回复分段：默认一条消息；只有超过单条硬上限才按语义边界分片（纯函数）。
const { splitReplyIntoSegments, DEFAULT_MAX_CHARS } = require('./split-reply');

// 聊天文本/解析/格式化纯函数簇：R3a 自本文件迁出（server/chat-text.js），
// 经解构回注保持调用点零改动。
const {
  MAX_ATTACHMENTS,
  REPLY_MAX_CHARS,
  STICKER_SYNTAX,
  STICKER_GUIDANCE,
  evaluateAgentGate,
  estimateAgentToolsReserve,
  isImageAttachment,
  attachmentDataUrl,
  renderProjectedHistoryMessage,
  parseReplyAttachments,
  buildAssistantReplyText,
  buildTimeGapContext,
  gapSemanticLabel,
  buildPersonaPrompt,
} = require('./chat-text');

// 回合执行器：/chat 与 /chat/stream 共用的编排核心。
// 迁移前两侧有 174 行逐字重复；现在编排只在此一处，路由层只保留传输差异。
const {
  prepareTurn,
  executeTurn,
  sanitizeReply,
  emitContextTrace,
  receiptStatusFor,
} = require('./kernel/turn-runner');

// 聊天请求幂等：/chat 与 /chat/stream 共用同一份键→响应缓存。
const idempotency = require('./idempotency');

// ---- 路由族（健康度审计 R3b：按域拆出，deps 显式注入）----
const { createSessionsRouter } = require('./routes/sessions');
const { createUploadsRouter } = require('./routes/uploads');
const { createDocLibrary } = require('./doc-library');
const { createDocContext } = require('./doc-context');
const { extractDocument } = require('./doc-parse');
const { DATA_DIR } = require('./data-dir');
const { createModelProvidersRouter } = require('./routes/model-providers');
const { createSearchMcpRouter } = require('./routes/search-mcp');
const { createMemoryRouter } = require('./routes/memory');
const { createDevicesRouter } = require('./routes/devices');
const { createWorkspaceFilesRouter } = require('./routes/workspace-files');
const { createOfficeFilesRouter } = require('./routes/office-files');
const { createVoiceRouter } = require('./routes/voice');
const { createWechatRouter } = require('./routes/wechat');
const wechatChannelConfig = require('./wechat-config');
const wechatContext = require('./wechat-context');
const wechatIlink = require('./wechat-ilink');
const { createWechatMonitor } = require('./wechat-monitor');
const { createCallRouter } = require('./routes/call');
const { createCallStream } = require('./call-stream');
const callLedger = require('./call-ledger');
const voiceConfig = require('./voice-config');
const { injectDeviceContext } = require('./device-context');
const voiceTts = require('./voice-tts');
const voiceAsr = require('./voice-asr');
const callPrompt = require('./call-prompt');
const { resolveCallModel } = require('./call-model');
const agentTasks = require('./agents/tasks');
const recallLedger = require('./retrieval/recall-ledger');

// 多模态图片模块：上传校验 / 存储 / 读取 / 表情包索引
const {
  UploadError,
  KIND_STICKER,
  saveImage,
  getImageMeta,
  readImageBuffer,
  listStickers,
  deleteImage,
  getFileMeta,
  readFileBuffer,
} = require('./uploads');

// 表情包仓库：用户与 AI 共享的自包含模块（sha256 去重 / 物理删除 / 候选列表）。
// 不依赖 uploads.js；聊天消息里的 sticker 附件直接引用仓库 ID。
const {
  StickerRepoError,
  SEMANTIC_AUTO: STICKER_SEMANTIC_AUTO,
  MAX_CANDIDATES: STICKER_MAX_CANDIDATES,
  addSticker,
  getSticker,
  listStickers: listStickerRepo,
  updateSticker,
  deleteSticker,
  countStickers,
  readStickerImage,
  buildStickerCandidates,
  formatCandidateLine,
  generateStickerSemantic,
} = require('./sticker-repo');

// 多服务商 / 多模型配置：持久化在 api-configs.js（元数据与密钥分离存储），
// 网络调用与 SSRF 防护在 model-adapter.js。内置 DeepSeek 服务商从环境变量
// 派生，默认服务商/模型即内置 DeepSeek——升级后无需任何重新配置。
const {
  BUILTIN_PROVIDER_ID,
  listModelProviders,
  getModelProvider,
  getDefaults,
  isConfigCorrupted,
  addModelProvider,
  updateModelProvider,
  deleteModelProvider,
  setDefaultModel,
  setProviderEnabled,
} = require('./api-configs');

const {
  ModelCallError,
  assertPublicUrl,
  resolveTarget,
  resolveVisionTarget,
  createChatCompletion,
  supportsTools,
  classifyError,
  testProviderConnection,
  invalidateProviderCache,
} = require('./model-adapter');
require('./memory-core').injectMemoryCore({ createChatCompletion });

// Agent 工作策略：独立于人格，服务端策略文件为唯一事实来源。
const {
  DEFAULTS: AGENT_POLICY_DEFAULTS,
  LIMITS: AGENT_POLICY_LIMITS,
  getPolicy: getAgentPolicy,
  getMeta: getAgentPolicyMeta,
  getPolicyForRequest: getAgentPolicyForRequest,
  savePolicy: saveAgentPolicy,
  resetPolicy: resetAgentPolicy,
} = require('./agent-policy');
const executionBudget = require('./agent-execution-budget');

const { getTask: getAgentTask } = require('./agents/tasks');

// Agent 工具调用（V1）：工具注册、多轮循环与开关判定都在 agent-runtime。
// 默认关闭，只有 BLUEBIRD_AGENT_TOOLS=1 且模型声明 tools 能力时才启用。
const {
  runAgentTurn,
  agentToolsEnabled,
  noteSwitchObservation,
  listToolSpecs,
  listToolMetadata,
  MAX_ROUNDS,
  TOOL_TIMEOUT_DEFAULT,
  ensureWebTools,
  refreshWebTools,
  searchMcpConfig,
  searchMcpClient,
} = require('./agent-runtime');

// Context Runtime v3：唯一上下文链路（无兼容双路径）。
const { runContextRuntime } = require('./context/engine');
const { resolveUserId, getInstanceUserId } = require('./user-scope');
const {
  projectStoredMessages,
} = require('./context/projection');
const { config: contextConfig } = require('./context/config');
// 进阶上下文压缩：持久化滚动摘要（覆盖 1000 条保留上限之外的旧消息）。
const historySummary = require('./history-summary');

// 情绪标签剥离：全量（/chat）与增量（/chat/stream）共用同一套规则。
const { stripMoodTags, createMoodTagStripper } = require('./stream-strip');
// 定时提醒标签：提取 + 隐藏 + 时间解析；到点生成走 proactive-reminders。
const {
  stripRemindTags,
  createRemindTagStripper,
  registerReplyReminders,
} = require('./remind-strip');
const proactiveReminders = require('./proactive-reminders');
const { stripToolProtocolText, looksLikeToolProtocol } = require('./textual-tool-calls');

// 单实例守卫：必须在 listen 之前、且必须在路由注册之后调用，
// 这样被测试 require 时不会先抢锁再崩，而是走到 listen 拦截那里正常起来。
const {
  acquireSingleInstance,
  installShutdownHooks,
} = require('./single-instance');

// 解析请求里的会话 id：显式传入则用显式值，未传则落到「默认会话」。
// 这样旧客户端（不带 sessionId）的 /chat、/history 行为与改造前完全一致。
function resolveSessionId(req, source) {
  const raw =
    source === 'query'
      ? req.query && req.query.sessionId
      : req.body && req.body.sessionId;

  const value = typeof raw === 'string' ? raw.trim() : '';

  return value || DEFAULT_SESSION_ID;
}

// ============ 微信 ClawBot 通道 ============

// 入站消息复用 /chat 的完整管线（上下文、工具、落盘），走本机内部 HTTP；
// 监控模块只负责协议与长轮询，不复制聊天编排逻辑。
async function handleWechatInbound({ userId, text, contextToken }) {
  const config = wechatChannelConfig.getConfig();
  const account = config.account;
  if (!account || !account.botToken) throw new Error('wechat_account_missing');

  const address = server.address();
  const port = address && address.port;
  const token = process.env.BLUEBIRD_API_TOKEN;
  if (!port || !token) throw new Error('wechat_internal_chat_unavailable');

  const response = await fetch(`http://127.0.0.1:${port}/chat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({
      message: text,
      sessionId: config.sessionId || DEFAULT_SESSION_ID,
    }),
    signal: AbortSignal.timeout(180000),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.error || `chat ${response.status}`);
  }

  const reply =
    typeof payload.reply === 'string' && payload.reply.trim()
      ? payload.reply.trim()
      : Array.isArray(payload.replies)
        ? payload.replies
            .map(item => (item && item.content) || '')
            .filter(Boolean)
            .join('\n')
            .trim()
        : '';
  if (!reply) throw new Error('wechat_reply_empty');

  // 出站前再确认一次 24 小时窗口；超时就不发，等用户下一条消息刷新 context_token。
  if (!wechatContext.canReply(userId)) {
    console.warn('[wechat] reply skipped: 24h window expired');
    return;
  }

  for (const chunk of wechatIlink.splitText(reply, 500)) {
    await wechatIlink.sendText({
      baseUrl: account.baseUrl || undefined,
      token: account.botToken,
      to: userId,
      text: chunk,
      contextToken,
    });
  }
}

const wechatMonitor = createWechatMonitor({
  config: wechatChannelConfig,
  context: wechatContext,
  ilink: wechatIlink,
  onMessage: handleWechatInbound,
  logger: console,
});

// ============ 多模态（图片 / 表情包）辅助 ============

// 表情包发送语法（V1 候选列表模式）：仓库非空时与候选列表一起注入。
// 关键规则——只能使用候选列表里的 ID，从机制上杜绝编造不存在的表情包。

// 清理类接口的确认闸门（D-2）。
// clear 会整体清空数据：此前"数据目录位于系统临时目录"就直接放行，于是容器化
// 或临时部署的真实实例会静默失去二次确认（审计 P3-12）。现在确认与否只取决于
// 请求方是否显式声明 intent（body.confirm === true），与目录位置无关：
// 前端在用户点确认后本来就带这个字段，能力不受影响。
// 返回 null 表示允许；否则返回拒绝原因。
function clearGuardError(req) {
  if (req.body && req.body.confirm === true) return null;

  return '该操作会清空数据，需要二次确认（请求体传 confirm: true）';
}

// 多模态附件回收：撤回 / 清理消息后，删掉不再被任何消息引用的图片文件。
// 同一张图被多个消息引用（重发）时不会误删；删文件失败只记日志，
// 不影响撤回/清理本身的结果（消息已删，孤儿文件可后续手动清理）。
function releaseOrphanAttachments(attachmentsList) {
  const candidates = new Set();

  for (const attachments of attachmentsList) {
    if (!Array.isArray(attachments)) continue;
    for (const item of attachments) {
      if (item && typeof item.id === 'string') candidates.add(item.id);
    }
  }

  if (!candidates.size) return [];

  const referenced = new Set();
  for (const message of getAllMessages()) {
    if (!message || !Array.isArray(message.attachments)) continue;
    for (const item of message.attachments) {
      if (item && typeof item.id === 'string') referenced.add(item.id);
    }
  }

  const removed = [];
  for (const id of candidates) {
    if (referenced.has(id)) continue;
    try {
      if (deleteImage(id)) removed.push(id);
    } catch (error) {
      console.error('Orphan image cleanup error:', id, error.message);
    }
  }
  return removed;
}

// ---- 路由族（健康度审计 R3b：按域拆出，deps 显式注入）----
app.use(createSessionsRouter({
  requireAuth,
  resolveSessionId,
  auditAction,
  storeUnavailable,
  clearGuardError,
  releaseOrphanAttachments,
}));
const docLibrary = createDocLibrary({
  dataDir: DATA_DIR,
  readFileBuffer,
  getFileMeta,
  extractDocument,
  ingestDocumentText: retrieval.ingestDocumentText,
  removeSource: retrieval.removeSource,
});
const docContext = createDocContext({
  getDocument: docLibrary.getDocument,
  readText: record => {
    if (!record || !record.textFile) return null;
    try {
      const fs = require('fs');
      return fs.readFileSync(path.join(DATA_DIR, record.textFile), 'utf8');
    } catch (_) {
      return null;
    }
  },
  searchForContext: retrieval.searchForContext,
});

// 已上传资料清单：文件正文只在当轮注入（见聊天路由的文件附件块），后续轮次
// 模型上下文里没有正文。这里把「用户已上传过哪些资料」作为独立上下文注入，
// 让模型用 knowledge_search 检索，而不是以「工作区里没有」为由要求用户重传。
const UPLOADED_FILES_NOTE_MAX = 6;
const UPLOADED_FILES_NOTE_TTL_DAYS = 30;

function buildUploadedFilesNote({ storedItems, currentFiles, docLibrary: library }) {
  const entries = [];
  const seenId = new Set();
  const seenName = new Set();

  const push = (id, name, mime, size, pages, status) => {
    const cleanName = String(name || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 80);
    if (!cleanName) return;
    if (id && seenId.has(id)) return;
    const nameKey = `${cleanName}:${Number(size) || 0}`;
    if (seenName.has(nameKey)) return;
    if (id) seenId.add(id);
    seenName.add(nameKey);
    entries.push({
      name: cleanName,
      mime: String(mime || ''),
      pages: Number(pages) || 0,
      status: String(status || ''),
    });
  };

  const recordOf = id => {
    if (!id || !library || typeof library.getDocument !== 'function') return null;
    try {
      return library.getDocument(id);
    } catch (_) {
      return null;
    }
  };

  for (const item of Array.isArray(storedItems) ? storedItems : []) {
    if (!item || item.role !== 'user' || !Array.isArray(item.files)) continue;
    for (const file of item.files) {
      if (!file || typeof file.id !== 'string') continue;
      const record = recordOf(file.id);
      push(file.id, file.name, file.mime, file.size, record && record.pages, record && record.status);
    }
  }
  for (const file of Array.isArray(currentFiles) ? currentFiles : []) {
    if (!file || typeof file.id !== 'string') continue;
    const record = recordOf(file.id);
    push(file.id, file.name, file.mime, file.size, record && record.pages, record && record.status);
  }

  // 旧消息没有 files 元数据时的兜底：最近解析完成的文档（单用户本机应用，
  // 全局索引即本人上传的资料）。_records 是普通对象（documents/index.json），
  // 不是 Map；按名称+大小去重，最多列 6 条。
  if (entries.length < UPLOADED_FILES_NOTE_MAX && library && library._records) {
    const rawRecords = library._records;
    const recordList = rawRecords instanceof Map
      ? [...rawRecords.values()]
      : Object.values(rawRecords);
    const cutoff = Date.now() - UPLOADED_FILES_NOTE_TTL_DAYS * 24 * 60 * 60 * 1000;
    const recent = recordList
      .filter(record => record && record.status === 'ready' && record.name)
      .filter(record => {
        const at = Date.parse(record.updatedAt || record.createdAt || '');
        return Number.isFinite(at) ? at >= cutoff : true;
      })
      .sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0));
    for (const record of recent) {
      push(record.fileId, record.name, record.mime, record.bytes, record.pages, record.status);
    }
  }

  const picked = entries.slice(0, UPLOADED_FILES_NOTE_MAX);
  if (!picked.length) return '';

  const describe = entry => {
    const meta = [];
    if (entry.mime) meta.push(entry.mime);
    if (entry.pages > 0) meta.push(`${entry.pages} 页`);
    if (entry.status === 'ready') meta.push('已解析入库');
    else if (entry.status === 'failed') meta.push('解析失败');
    else if (entry.status) meta.push('解析中');
    return `- ${entry.name}${meta.length ? `（${meta.join('，')}）` : ''}`;
  };

  return [
    '【上下文 · 用户已上传的资料】用户此前已经上传过下列文件，资料已入库；不要再让用户重新上传。',
    ...picked.map(describe),
    '需要这些资料的原文时，先调用 knowledge_search（sources 可包含 document）检索；仅凭工作区目录里没有这个文件就断言“资料不存在”是错误的。',
    '用户问起「之前发的资料 / 你能看见吗」时，先检索这些文档再回答，不要直接说没见过。',
  ].join('\n');
}
app.use(createUploadsRouter({ requireAuth, auditAction, docLibrary }));
app.use(createModelProvidersRouter({ requireAuth, auditAction, ensureWebTools }));
app.use(createSearchMcpRouter({ requireAuth, auditAction, refreshWebTools, searchMcpConfig, searchMcpClient }));
async function summarizeWorkspaceConfirmation({ result }) {
  const target = resolveTarget({});
  const summaryInput = workspacePending.buildConfirmSummaryInput(result);
  const completion = await createChatCompletion({
    providerId: target.providerId,
    modelId: target.modelId,
    temperature: 0.2,
    maxTokens: 300,
    timeout: 30_000,
    messages: [
      {
        role: 'system',
        content:
          '你是 Bluebird 的对话助手。用户刚确认了一项操作。输入只包含 success 布尔值；请只据此用简洁自然的中文说明操作已成功或未成功，不要推断操作细节，不要展示原始命令、JSON、退出码、工作区回执或内部工具名称，不要输出代码块，也不要建议重复执行。',
      },
      { role: 'user', content: JSON.stringify(summaryInput) },
    ],
  });
  const text = completion && completion.choices && completion.choices[0] &&
    completion.choices[0].message && completion.choices[0].message.content;
  return typeof text === 'string' ? text.trim().slice(0, 1200) : '';
}

app.use(createMemoryRouter({
  requireAuth,
  resolveUserId,
  auditAction,
  clearGuardError,
  // 工作区确认回执回填会话：模型下一轮才能看到真实执行结果，不再重复发起。
  appendSessionMessages: appendMessagesDetailed,
  getSessionMessages: getMessages,
  summarizeWorkspaceResult: summarizeWorkspaceConfirmation,
}));
// 设备中心：心跳登记 + 列表；只看本人设备，状态由服务端按心跳计算。
app.use(createDevicesRouter({ requireAuth, resolveUserId, auditAction }));
// 文件管理 UI 与 Agent 工具共用同一 Bluebird 工作区根目录及路径沙箱。
app.use('/workspace', createWorkspaceFilesRouter({ requireAuth }));
// 阶段 5B：办公交付文件（列表 / 预览 / 下载 / 另存）。统一 requireAuth，
// 文件 ID 不授予访问权：每次请求都按该任务已提交的清单核对归属。
app.use(createOfficeFilesRouter({ requireAuth }));
app.use(createVoiceRouter({ requireAuth }));

// 通话：ASR（multipart 裸流）+ 前台回合。回合走独立 path='call'，
// 工具白名单与参数只在通话内收紧，不影响普通聊天。
app.use('/call', createCallRouter({
    requireAuth,
    auditAction,
    resolveCallModel,
    prepareChatRequest,
    prepareTurn,
    getAgentPolicy,
    executeTurn,
    sanitizeReply,
    completeChatTurn,
    updateMessageVoice,
    idempotency,
    tasks: agentTasks,
    voiceConfig,
    voiceTts,
    voiceAsr,
    classifyError,
    callLedger,
    callTools: {
      cancelTask: agentRuntime.cancelTask,
      getApproval: agentApprovals.getApproval,
      approve: agentApprovals.approve,
      reject: agentApprovals.reject,
    },
  })
);

// 微信 ClawBot：二维码登录、状态与断开。消息监控独立于请求生命周期。
app.use('/wechat', createWechatRouter({
    requireAuth,
    auditAction,
    config: wechatChannelConfig,
    context: wechatContext,
    ilink: wechatIlink,
    monitor: wechatMonitor,
    logger: console,
  })
);

app.get('/', (req, res) => {
  res.json({
    name: 'Bluebird API',
    status: 'online',
    version: SERVER_VERSION,
    // 服务端能力开关（阶段 5C）：客户端据此决定是否显示「制作文件」入口，
    // 绝不读取服务端环境变量。开关关闭时已交付文件仍可查看与下载。
    capabilities: {
      officeTools: officeGenerateTool.isEnabled(),
      // 阶段 6A：可生成的格式清单。老服务没有该字段时，客户端只允许 5C 的三种；
      // 关闭生成入口时清单为空（历史下载不依赖它）。
      officeFormats: officeGenerateTool.isEnabled() ? officeGenerateTool.formats() : [],
      // 阶段 6B+2：分页预览能力。与生成开关独立；老客户端忽略该字段，
      // 6B+3 据此决定是否显示分页阅读入口（不读服务端环境变量）。
      pagePreview: pagePreviewService.getSharedPagePreviewService().capabilities(),
      // 6D2B：PDF 只读原件，不依赖 LibreOffice/字体；与生成开关和历史 DOCX 语义独立。
      pdfReader: pagePreviewService.getSharedPagePreviewService().capabilities().pdfReader,
      // 阶段 6C2：只读工作簿摘要/窗口能力。与 BLUEBIRD_OFFICE_XLSX 生成开关独立：
      // 关闭生成后历史/已交付 XLSX 仍可摘要和按窗口读取；老服务缺字段时客户端可退回下载。
      workbookPreview: {
        available: workbookPreviewService.status === 'ready',
        formats: ['xlsx'],
        maxRows: workbookPreviewService.MAX_ROW_LIMIT,
        maxColumns: workbookPreviewService.MAX_COL_LIMIT,
        maxCells: workbookPreviewService.MAX_WINDOW_CELLS,
      },
    },
  });
});

// ---- 会话管理 ----

// 会话列表：按最近活跃（updatedAt）倒序；只列本人的会话
app.get('/emotion', requireAuth, (req, res) => {
  try {
    res.json(getEmotion());
  } catch (error) {
    console.error('Emotion API Error:', error);
    res.status(500).json({ error: '读取情绪状态失败' });
  }
});

// ---- 在线状态（Presence V1） ----

// 客户端上报：前后台切换、心跳、用户互动。三类信息都走同一个接口，
// 重复请求按 eventId 去重，乱序到达的旧事件不会回滚状态。
app.post('/presence/report', requireAuth, (req, res) => {
  try {
    const body = req.body || {};
    const appState = body.appState;
    const heartbeat = body.heartbeat === true;
    const interaction = body.interaction === true;

    if (
      appState !== undefined &&
      appState !== 'foreground' &&
      appState !== 'background'
    ) {
      return res.status(400).json({
        error: 'appState 只能是 foreground 或 background',
      });
    }

    if (!appState && !heartbeat && !interaction) {
      return res.status(400).json({ error: '缺少状态上报内容' });
    }

    if (
      body.eventId !== undefined &&
      (typeof body.eventId !== 'string' || !body.eventId.trim())
    ) {
      return res.status(400).json({ error: 'eventId 必须是非空字符串' });
    }

    if (
      body.occurredAt !== undefined &&
      (typeof body.occurredAt !== 'string' ||
        Number.isNaN(Date.parse(body.occurredAt)))
    ) {
      return res.status(400).json({ error: 'occurredAt 必须是合法时间' });
    }

    if (body.sessionId !== undefined && typeof body.sessionId !== 'string') {
      return res.status(400).json({ error: 'sessionId 必须是字符串' });
    }

    // 只接受真实存在且属于本人的会话，避免上报把等待状态写到任意 id 上
    const requested = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
    const sessionId =
      requested && getSessionForUser(requested, resolveUserId(req)) ? requested : null;

    const result = recordPresenceReport(
      {
        appState: appState || null,
        heartbeat,
        interaction,
        eventId:
          typeof body.eventId === 'string' ? body.eventId.trim() : null,
        occurredAt: body.occurredAt,
        sessionId,
      },
      Date.now()
    );

    res.json({
      ok: true,
      duplicate: result.duplicate,
      presence: result.presence,
    });
  } catch (error) {
    console.error('Presence report error:', error);
    res.status(500).json({ error: '状态上报失败' });
  }
});

// 读取当前状态快照：用户活跃状态 + 指定会话的 Blue 等待回复状态。
app.get('/presence', requireAuth, (req, res) => {
  try {
    const sessionId = resolveSessionId(req, 'query');

    if (!getSessionForUser(sessionId, resolveUserId(req))) {
      return res.status(404).json({ error: '会话不存在' });
    }

    res.json({ presence: getPresence(sessionId, Date.now()) });
  } catch (error) {
    console.error('Presence API Error:', error);
    res.status(500).json({ error: '读取在线状态失败' });
  }
});

// 人格面板：读取当前配置 + 服务端默认值（前端「恢复默认」以此为准）
// + 字段上限（前端字数提示与服务端校验共用同一个数，避免两处写死漂移）。
app.get('/persona', requireAuth, (req, res) => {
  const config = getPersonaConfig();

  res.json({
    config,
    defaults: PERSONA_DEFAULTS,
    limits: {
      customPromptMaxChars: PERSONA_CUSTOM_PROMPT_MAX_CHARS,
      systemPromptMaxChars: PERSONA_SYSTEM_PROMPT_MAX_CHARS,
    },
    // 后端提示词：default 是代码内置版本，effective 是下一轮实际注入的版本。
    // 用户清空自定义时 effective 会回退到 default，面板据此展示真实内容。
    systemPrompt: {
      default: BLUEBIRD_SYSTEM_PROMPT,
      effective: config.systemPrompt || BLUEBIRD_SYSTEM_PROMPT,
      customized: Boolean(config.systemPrompt),
    },
  });
});

// 保存人格配置：{ config: {...} } 整体覆盖；{ reset: true } 恢复服务端默认。
// 三态错误码：400 校验失败（旧配置与编辑内容都不丢）、409 文件损坏原地保护、
// 500 落盘失败。customPrompt 是用户自填文本，长度/类型超限一律整份拒绝。
app.put('/persona', requireAuth, (req, res) => {
  const body = req.body || {};
  const result =
    body.reset === true ? resetPersonaConfig() : savePersonaConfig(body.config);

  if (!result.ok) {
    if (result.code === 'invalid_config') {
      return res.status(400).json({ error: result.error, code: result.code });
    }

    if (result.code === 'persona_file_corrupted') {
      return res.status(409).json({ error: result.error, code: result.code });
    }

    return res.status(500).json({ error: result.error, code: result.code });
  }

  res.json({ config: result.config });
});

// Agent 工作策略：GET 返回服务端策略、默认值、版本摘要与已注册工具；
// PUT 整体保存或 reset:true 恢复默认。策略文件损坏时由模块安全回退默认并
// 拒绝不安全覆盖，路由只返回受控错误码。
app.get('/agent-policy', requireAuth, (req, res) => {
  try {
    res.json({
      policy: getAgentPolicy(),
      defaults: AGENT_POLICY_DEFAULTS,
      meta: getAgentPolicyMeta(),
      limits: AGENT_POLICY_LIMITS,
      runtimeLimits: {
        // 兼容旧字段：默认 standard 档上限；新增全局/总时限上限供配置展示。
        maxRounds: MAX_ROUNDS,
        maxRoundsCeiling: executionBudget.readRuntimeCaps().maxRounds,
        maxTotalMs: AGENT_POLICY_LIMITS.maxTotalMs.max,
        maxToolCalls: AGENT_POLICY_LIMITS.maxToolCalls.max,
      },
      runtime: {
        // 只读状态：UI 可以展示，不能通过本接口改写服务端环境开关。
        switchOn: agentToolsEnabled(),
        maxRounds: MAX_ROUNDS,
        maxRoundsCeiling: executionBudget.readRuntimeCaps().maxRounds,
        toolTimeoutDefaultMs: TOOL_TIMEOUT_DEFAULT,
        imageRequestsDisableTools: true,
      },
      // 专项整改：任务分档配置与生效上限、旧策略迁移路径（只读展示）。
      budgetTiers: executionBudget.describeBudgetPolicy(getAgentPolicy()),
      availableTools: listToolMetadata(),
    });
  } catch (_) {
    res.status(500).json({ error: '读取 Agent 策略失败', code: 'policy_read_failed' });
  }
});

app.put('/agent-policy', requireAuth, (req, res) => {
  const body = req.body || {};
  const outcome =
    body.reset === true
      ? resetAgentPolicy()
      : saveAgentPolicy(body.policy !== undefined ? body.policy : body.config);

  if (!outcome.ok) {
    if (outcome.code === 'policy_file_corrupted') {
      return res.status(409).json({ error: outcome.error, code: outcome.code });
    }
    if (outcome.code === 'invalid_policy') {
      return res.status(400).json({
        error: outcome.error,
        code: outcome.code,
        details: Array.isArray(outcome.errors) ? outcome.errors : [],
      });
    }
    return res.status(500).json({ error: outcome.error || '保存 Agent 策略失败', code: outcome.code });
  }

  res.json({ policy: outcome.policy, meta: outcome.meta });
});

// 记忆库：删除单条记忆。优先用稳定 id，旧的 createdAt + content 定位继续支持。
// ---- /chat 与 /chat/stream 共享的内部流程 ----
// 两条路由的差异只在模型调用方式（一次性 / 流式）与响应形式（JSON / SSE），
// 前置校验、上下文组装、清洗分条、落盘、presence、记忆提取完全一致。

// 通话前台模型：优先选已配置 Key 且声明 tools 的 Qwen；找不到再退其它可用工具模型。
// 只影响通话端点，不改全局默认模型。

// 文件附件注入已迁移到 doc-context.js 的 buildDocumentContext（见 prepareChatRequest）。

// 前置：解析参数 + 校验 + 组装 systemPrompt。
// 校验失败返回 { error: [status, body] }，路由直接回 JSON（此时未切 SSE）；
// 成功返回 { ctx }。
async function prepareChatRequest(req) {
  // 每个聊天请求一个 requestId：贯穿上下文 trace、日志、记忆提取与响应，
  // 便于把「主控检索 → 过滤 → 注入 → 写入」整条链路的日志串起来排查。
  const requestId = `req_${crypto.randomUUID()}`;
  const { message, history = [], attachmentIds, stickerIds, fileIds } = req.body;
  // 视频画面分析上下文（PR #240）：前端随消息附带画面时间线摘要，作为
  // 独立 user 消息块注入模型上下文。刻意不落盘——用户消息只存用户输入
  // 原文，历史回读与会话标题都不会出现这段内部附文。
  const videoContext =
    typeof req.body.videoContext === 'string' ? req.body.videoContext.trim().slice(0, 12000) : '';
  const sessionId = resolveSessionId(req, 'body');
  // 可信用户身份：只从服务端身份解析，绝不读 req.body/query 里的 userId。
  // 长期记忆的读作用域用它（用户级），会话作用域仍用于消息与任务状态。
  const userId = resolveUserId(req);

  // 多模态附件：引用已上传图片的 id（POST /uploads/image 返回值）。
  const attachments = [];

  {
    const rawIds = Array.isArray(attachmentIds) ? attachmentIds : [];

    if (rawIds.length > MAX_ATTACHMENTS) {
      return {
        error: [400, { error: `单条消息最多携带 ${MAX_ATTACHMENTS} 张图片` }],
      };
    }

    for (const rawId of rawIds) {
      const meta = getImageMeta(String(rawId || ''));

      if (!meta) {
        return {
          error: [400, { error: `图片不存在或已失效：${rawId}` }],
        };
      }

      attachments.push(meta);
    }

    // 表情包消息：引用仓库 ID（POST /sticker-repo 返回值）。
    // 与临时图片共用同一个 attachments 数组与同一条数量上限，
    // 消息结构对前端统一（kind==='sticker' 走仓库图片接口）。
    const rawStickerIds = Array.isArray(stickerIds) ? stickerIds : [];

    if (rawStickerIds.length + rawIds.length > MAX_ATTACHMENTS) {
      return {
        error: [
          400,
          { error: `单条消息最多携带 ${MAX_ATTACHMENTS} 个图片或表情包` },
        ],
      };
    }

    for (const rawId of rawStickerIds) {
      const entry = getSticker(String(rawId || ''));

      if (!entry) {
        return {
          error: [400, { error: `表情包不存在：${rawId}` }],
        };
      }

      attachments.push({
        id: entry.id,
        kind: KIND_STICKER,
        mime: entry.mime,
        name: entry.name,
      });
    }
  }

  // 普通文件附件：引用已上传文件的 id（POST /uploads/file 返回值）。
  // 与图片分开计数：一条消息最多 MAX_ATTACHMENTS 个文件。
  const files = [];

  {
    const rawFileIds = Array.isArray(fileIds) ? fileIds : [];

    if (rawFileIds.length > MAX_ATTACHMENTS) {
      return {
        error: [400, { error: `单条消息最多携带 ${MAX_ATTACHMENTS} 个文件` }],
      };
    }

    for (const rawId of rawFileIds) {
      const meta = getFileMeta(String(rawId || ''));

      if (!meta) {
        return {
          error: [400, { error: `文件不存在或已失效：${rawId}` }],
        };
      }

      files.push(meta);
    }
  }

  // 纯发图/纯发文件（无文字）合法：有附件时放空文本校验；纯视频消息（空文本 +
  // videoContext）同样放行——分析上下文即本次请求的实质内容。
  if (
    !attachments.length &&
    !files.length &&
    !videoContext &&
    (typeof message !== 'string' || !message.trim())
  ) {
    return { error: [400, { error: '消息不能为空', code: 'invalid_message' }] };
  }

  // 会话必须已存在且属于本人：跨会话或未知会话一律拒绝，保证严格隔离
  if (!getSessionForUser(sessionId, resolveUserId(req))) {
    return { error: [404, { error: '会话不存在' }] };
  }

  // message 非字符串且无附件时已在上面 400；这里兼容纯发图场景
  const userText = typeof message === 'string' ? message.trim() : '';

  // 用户消息 id 在模型回合之前生成：Agent 工具（tasks.createTask 的
  // parentMessageId、memory_remember 的 messageId）要引用这条消息，
  // id 必须先于工具调用存在。落盘时复用同一个 id（completeChatTurn）。
  // 幂等键由客户端在发送那一刻生成；重试复用同一个键。老客户端不带该字段时
  // 回退到服务端随机 id，行为与改造前完全一致。
  const clientMessageId = idempotency.normalizeKey(req.body && req.body.clientMessageId);
  const userMessageId = clientMessageId || crypto.randomUUID();
  const idemFingerprint = idempotency.fingerprint({
    sessionId,
    userText,
    // 文件与图片一起进指纹：同一句文本配不同附件必须视为不同请求。
    attachmentIds: [...attachments.map((item) => item.id), ...files.map((item) => item.id)],
  });

  // 上下文历史以服务端存储为准：不同会话严格隔离，客户端就算传来别的
  // 会话的历史也不会串进来。图片消息在这里转成模型可用的形态。
  const storedItems = getMessages(sessionId) || [];

  // 会话加载证据：只记录条数，不记录任何消息正文或原始会话 ID。
  monitoring.recordSessionLoaded({ messageCount: storedItems.length });

  // 历史里只有 user 消息会产生 image blocks（AI 的图片/表情包本就降级为文本），
  // 所以只统计用户图片；它决定目标模型能否承载完整上下文。
  const historyHasUserImages = storedItems.some(
    item =>
      item &&
      item.role === 'user' &&
      Array.isArray(item.attachments) &&
      item.attachments.some(isImageAttachment)
  );

  // 模型目标解析（多服务商）：
  // DEFERRED(F2b-请求级模型, 2026-12-05)：当前前端刻意不传 providerId/modelId，
  // 所有请求走下面的全局默认分支。本段请求级能力保留可用、不删除；将来前端恢复
  // 传参即可生效（详见 lib/adapters/chat.ts 的同名标记）。
  // 1) 请求级 providerId/modelId 优先——前端若带则按本次所选模型执行；
  // 2) 两者都缺省时回退到服务端全局默认模型（兼容旧客户端，行为与改造前一致）；
  // 3) 缺失/无效/已禁用的服务商或模型一律明确报错，绝不静默改用其他文本模型。
  // 请求级选择只影响本次请求，不写回全局默认配置（resolveTarget 纯读）。
  const requestedProviderId =
    typeof req.body.providerId === 'string' ? req.body.providerId.trim() : '';
  const requestedModelId =
    typeof req.body.modelId === 'string' ? req.body.modelId.trim() : '';

  let modelTarget;

  try {
    modelTarget = resolveTarget({
      providerId: requestedProviderId || undefined,
      modelId: requestedModelId || undefined,
    });
  } catch (error) {
    const info = classifyError(error);
    return {
      error: [info.status, { error: info.error, code: info.code }],
    };
  }

  // 解析成功后先记下「用户所选模型」：它是自动路由提示里要展示的对照目标
  const selectedTarget = modelTarget;

  // 图片能力路由：所选模型未声明视觉能力时，沿用现有的能力路由
  // （同一服务商内挑默认视觉模型，其次第一个启用的视觉模型），
  // 并把实际使用的模型如实回报给前端——绝不把纯文本模型当成「看过图」。
  // 服务商没有可用视觉模型时明确报错，不跨服务商乱跳，也不静默降级。
  let visionAutoRouted = false;

  if (attachments.length && modelTarget.model.capabilities?.vision !== true) {
    try {
      const visionTarget = resolveVisionTarget({
        providerId: modelTarget.providerId,
      });

      visionAutoRouted = visionTarget.modelId !== modelTarget.modelId;
      modelTarget = visionTarget;
    } catch (error) {
      const info = classifyError(error);
      return {
        error: [info.status, { error: info.error, code: info.code }],
      };
    }
  }

  // 本次请求新上传的图片。Agent 工具互斥只看这个变量；
  // 历史图片不再单独关闭 Agent。
  const hasNewImage = attachments.some(isImageAttachment);

  // 历史图片只在目标模型声明视觉能力时才随上下文上行；否则降级为文本占位，
  // 保证「选哪个模型就用哪个模型」，不因历史图片被迫换模型。
  const includeHistoryImages =
    historyHasUserImages && modelTarget.model.capabilities?.vision === true;

  const useVision = hasNewImage || includeHistoryImages;

  // B1：客户端历史回退只对「默认会话」开放。
  // 服务端存储是权威来源；默认会话存储为空时沿用旧客户端历史，
  // 具名会话即使为空也绝不注入客户端传来的其他会话历史。
  const historySourceItems =
    storedItems.length || sessionId !== DEFAULT_SESSION_ID
      ? storedItems
      : Array.isArray(history)
        ? history
        : [];

  const projectedHistory = projectStoredMessages(historySourceItems, {
    sessionId,
  });

  const memoryQuery = userText;

  const timeContext = getTimeContext(req.body.timeZone || 'Asia/Shanghai');
  const gapContext = buildTimeGapContext(
    req.body.timeZone || 'Asia/Shanghai',
    sessionId
  );

  // 情绪惯性：先做时间衰减，再生成情绪上下文。
  // E3：衰减基于"全局上次衰减检查时间"（emotion 模块内部维护），
  // 不再使用当前会话的 gapSeconds —— 切换旧会话不会额外衰减全局情绪。
  applyTimeDecay();
  const emotionContext = buildEmotionContext();

  // 人格面板：每轮读取当前配置（用户可能刚在面板里改过），翻译成风格规则
  const personaConfig = getPersonaConfig();
  const personaContext = buildPersonaPrompt(personaConfig);

  console.log(
    `Time gap: ${gapContext.timeContext}` +
      (gapContext.gapSeconds != null ? ` (${gapContext.gapSeconds}s)` : '')
  );

  // 多模态上下文说明：STICKER_GUIDANCE 仅在本次会话涉及图片时注入；
  // 纯文本请求在无表情包仓库时 system prompt 与改造前逐字节一致。
  const visionInstructions = [];

  if (useVision) {
    if (attachments.some(att => att.kind === KIND_STICKER)) {
      visionInstructions.push(STICKER_GUIDANCE);
    }
  }

  // AI 候选列表（V1）：按当前情绪打分取前 N 条（上限 STICKER_MAX_CANDIDATES），
  // 仓库非空即注入。注入后纯文本会话的 AI 也能主动发表情包——"是否发、
  // 发哪一个"由模型按对话情境判断，prompt 规则约束不硬发；
  // 后端只校验 ID 真实性（parseReplyAttachments），编造的 ID 一律忽略。
  // 候选列表注入不改变模型选择：纯文本会话仍走默认文本模型。
  const stickerCandidates = buildStickerCandidates({
    emotion: getEmotion().emotion,
    limit: STICKER_MAX_CANDIDATES,
  });

  if (stickerCandidates.length) {
    visionInstructions.push(STICKER_SYNTAX);
    visionInstructions.push(
      `【可发送的表情包】\n${stickerCandidates
        .map(formatCandidateLine)
        .join('\n')}`
    );
  }

  // 当前用户消息：带附件时转成 content blocks（文本 + 图片 dataURL）。
  // 图片从服务端磁盘读取，不信任客户端传来的任何图片字节。
  let userContent = userText;

  if (attachments.length) {
    const blocks = [];
    if (userText) blocks.push({ type: 'text', text: userText });

    for (const att of attachments) {
      const dataUrl = attachmentDataUrl(att);
      if (dataUrl) {
        blocks.push({ type: 'image_url', image_url: { url: dataUrl } });
      }
    }

    if (blocks.length) userContent = blocks;
  }

  // 当前任务消息：与历史消息共用同一模型消息契约。
  const currentMessage = { role: 'user', content: userContent };

  // 基础系统块按优先级声明：core 永不裁剪；时间/表情/情绪/人格等非关键块
  // 在输入保护阶段可先让位，决策记录在 trace.build.dropped。
  // 后端提示词由用户在控制面板编辑；空值回退内置默认。
  const activeSystemPrompt = personaConfig.systemPrompt || BLUEBIRD_SYSTEM_PROMPT;

  // 技能清单（任务书 2026-11-21）：只注入已启用技能的 name+description（非全文，
  // 正文由模型按需 load_skill）；BLUEBIRD_SKILLS 关或未启用任何技能时不加块，
  // 行为与旧版完全一致。
  const skillsContext =
    process.env.BLUEBIRD_SKILLS === '1' ? skillsLoader.buildPromptList() : null;

  const baseSystemBlocks = [
    {
      id: 'core',
      kind: 'core',
      priority: 100,
      critical: true,
      text: activeSystemPrompt,
    },
    ...(timeContext || gapContext.promptText
      ? [
          {
            id: 'time',
            kind: 'time',
            priority: 80,
            critical: false,
            text: [timeContext, gapContext.promptText].filter(Boolean).join('\n\n'),
          },
        ]
      : []),
    ...(emotionContext
      ? [{ id: 'emotion', kind: 'emotion', priority: 20, critical: false, text: emotionContext }]
      : []),
    ...(personaContext
      ? [{ id: 'persona', kind: 'persona', priority: 25, critical: false, text: personaContext }]
      : []),
    ...(skillsContext
      ? [{ id: 'skills', kind: 'skills', priority: 30, critical: false, text: skillsContext }]
      : []),
    ...(visionInstructions.length
      ? [
          {
            id: 'sticker',
            kind: 'sticker',
            priority: 10,
            critical: false,
            text: visionInstructions.join('\n\n'),
          },
        ]
      : []),
  ];

  // 通话模式追加两块：通话规则（critical）与本会话未终态任务摘要（有任务才加）。
  // 只在 /call/turn 设置的 req.callMode 下生效，普通 /chat 不触发。
  if (req.callMode) {
    baseSystemBlocks.push({
      id: 'call-core',
      kind: 'call',
      priority: 95,
      critical: true,
      text: callPrompt.CALL_CORE_TEXT,
    });
    const tasksText =
      typeof req.callMode.buildTasksBlock === 'function'
        ? req.callMode.buildTasksBlock(sessionId) || ''
        : '';
    if (tasksText) {
      baseSystemBlocks.push({
        id: 'call-tasks',
        kind: 'call-tasks',
        priority: 60,
        critical: false,
        text: tasksText,
      });
    }
  }

  // Agent 工具循环会在请求内追加 tool 消息：按工具 schema + 每轮结果预留
  // 输入预算。这是保守上界；轮数仍由 agent-runtime 的 MAX_ROUNDS 控制。
  const agentPolicyState = getAgentPolicyForRequest();
  const agentPolicy = agentPolicyState.policy;
  const agentPolicyMeta = agentPolicyState.meta;
  const agentPossible = evaluateAgentGate({
    switchOn: agentToolsEnabled(),
    toolsSupported: supportsTools(modelTarget.providerId, modelTarget.modelId),
    hasNewImage,
    policyMode: agentPolicy.mode,
    policyToolCount: listToolSpecs(agentPolicy).length,
  }).allowed;
  // W1/W4：回执与长任务账本 system 块都要占输入预算，先算出来再预留，
  // 避免在 input-guard 之后追加导致实际请求超出窗口。
  const turnReceiptNote = turnReceipts.buildTurnReceiptNote(storedItems);
  agentLedger.ensureLedger(sessionId, userText);
  const ledgerNote = agentLedger.buildLedgerContextBlock(sessionId);
  const botResultNote = buildBotResultNote(storedItems);
  const systemNote = [turnReceiptNote, ledgerNote, botResultNote].filter(Boolean).join('\n\n');
  const receiptReserveTokens = systemNote ? estimateTokens(systemNote) : 0;
  const toolsReserveTokens =
    (agentPossible ? estimateAgentToolsReserve() : 0) + receiptReserveTokens;

  let contextRuntime;
  const contextBuildStartedAt = Date.now();
  const contextSpan = monitoring.startSpan('context.build', {
    history_total: projectedHistory.length,
  });
  monitoring.recordEvent({
    event_name: monitoring.EVENTS.CONTEXT_BUILD_STARTED,
    component: 'context',
    status: 'unknown',
    attributes: {
      history_total: projectedHistory.length,
    },
  });

  try {
    contextRuntime = await runContextRuntime({
      task: memoryQuery,
      sessionId,
      userId,
      requestId,
      projectedMessages: projectedHistory,
      renderMessage: item =>
        renderProjectedHistoryMessage(item, {
          includeImages: includeHistoryImages,
          placeholderImages: true,
        }),
      renderFinalMessage: item =>
        renderProjectedHistoryMessage(item, {
          includeImages: includeHistoryImages,
        }),
      systemBlocks: baseSystemBlocks,
      currentMessage,
      model: {
        providerId: modelTarget.providerId,
        modelId: modelTarget.modelId,
        contextWindow: modelTarget.model.contextWindow,
      },
      toolsReserveTokens,
      config: contextConfig,
    });
  } catch (error) {
    contextSpan.end({ status: 'failed', errorCode: 'context_runtime_error' });
    monitoring.recordContextBuild({
      runtime: {
        ok: false,
        errorCode: 'context_runtime_error',
        error: '上下文组装失败',
        trace: { stages: {}, history: {}, retrieval: {} },
        measurement: {},
        memory: { accepted: [] },
        summary: { count: 0 },
        dropped: [],
      },
      durationMs: Date.now() - contextBuildStartedAt,
    });
    monitoring.recordTask({
      status: 'failed',
      termination: 'context_runtime_error',
      durationMs: Date.now() - contextBuildStartedAt,
      errorCode: 'context_runtime_error',
    });
    console.error(
      `[context] runtime 异常 session=${sessionId}` +
        ` error=${error && error.message ? error.message : error}`
    );
    return {
      error: [500, { error: '上下文组装失败', code: 'context_runtime_error' }],
    };
  }

  contextSpan.end({
    status: contextRuntime.ok ? 'success' : 'failed',
    errorCode: contextRuntime.errorCode || null,
  });
  monitoring.recordContextBuild({
    runtime: contextRuntime,
    durationMs: Date.now() - contextBuildStartedAt,
  });

  if (!contextRuntime.ok) {
    monitoring.recordTask({
      status: 'failed',
      termination:
        contextRuntime.errorCode === 'context_too_large'
          ? 'context_rejected'
          : 'context_build_failed',
      durationMs: Date.now() - contextBuildStartedAt,
      errorCode: contextRuntime.errorCode || 'context_runtime_error',
    });
    console.error(`[context-trace] ${JSON.stringify(contextRuntime.trace)}`);
    const status = contextRuntime.errorCode === 'context_too_large' ? 413 : 500;
    return {
      error: [
        status,
        {
          error: contextRuntime.error || '上下文组装失败',
          code: contextRuntime.errorCode || 'context_runtime_error',
        },
      ],
    };
  }

  const contextTrace = contextRuntime.traceApi;
  const systemPrompt = contextRuntime.systemPrompt;
  // W1/W4：把最近轮次回执与长任务账本作为独立 system 块插在当前 user 之前。
  // 不拼进 assistant 正文；note 为空时 messages 原样返回（旧行为零变化）。
  const receiptInjection = turnReceipts.injectTurnReceipts(
    contextRuntime.messages,
    storedItems,
    systemNote
  );
  const requestMessages = receiptInjection.messages;

  // 视频画面分析注入：独立 user 消息块，结构上与用户原文隔离（不拼接）。
  // 带文字时插在当前用户消息之前；纯视频消息（空文本）在末尾补一句请求语。
  // 两者都只存在于本次请求的 messages，不写 history、不进标题。
  if (videoContext) {
    const videoBlock = {
      role: 'user',
      content:
        '【附件上下文 · 视频画面分析】以下是随消息视频的自动画面分析，仅供本次回复参考，请勿逐条复述时间线。\n' +
        videoContext,
    };

    if (userText) {
      let insertAt = requestMessages.length;

      for (let i = requestMessages.length - 1; i >= 0; i--) {
        if (requestMessages[i] && requestMessages[i].role === 'user') {
          insertAt = i;
          break;
        }
      }

      requestMessages.splice(insertAt, 0, videoBlock);
    } else {
      requestMessages.push(videoBlock);
      requestMessages.push({
        role: 'user',
        content: '（用户发来一段视频，请基于上面的画面分析直接回复）',
      });
    }
  }
  // 文件附件注入：与视频分析同为独立 user 块，只存在于本次请求的 messages，
  // 不写 history、不进标题、不出现在用户气泡里。
  if (files.length) {
    const { text: fileContent, stats: fileStats } = await docContext.buildDocumentContext({
      files,
      query: userText,
      sessionId,
    });
    const fileBlock = { role: 'user', content: fileContent };
    if (contextTrace) {
      contextTrace.files = fileStats;
    }

    if (userText || attachments.length) {
      let insertAt = requestMessages.length;

      for (let i = requestMessages.length - 1; i >= 0; i--) {
        if (requestMessages[i] && requestMessages[i].role === 'user') {
          insertAt = i;
          break;
        }
      }

      requestMessages.splice(insertAt, 0, fileBlock);
    } else {
      requestMessages.push(fileBlock);
      requestMessages.push({
        role: 'user',
        content: '（用户发来文件附件，请基于上面的文件内容直接回复）',
      });
    }
  }
  // 已上传资料清单：每轮注入（同样不写 history）。文件正文只在当轮存在，
  // 没有这份清单，模型下一轮会以为资料不存在并要求用户重传。
  const uploadedFilesNote = buildUploadedFilesNote({
    storedItems,
    currentFiles: files,
    docLibrary,
  });
  if (uploadedFilesNote) {
    const noteBlock = { role: 'user', content: uploadedFilesNote };
    if (userText || attachments.length) {
      let insertAt = requestMessages.length;

      for (let i = requestMessages.length - 1; i >= 0; i--) {
        if (requestMessages[i] && requestMessages[i].role === 'user') {
          insertAt = i;
          break;
        }
      }

      requestMessages.splice(insertAt, 0, noteBlock);
    } else {
      requestMessages.push(noteBlock);
    }
    if (contextTrace) {
      contextTrace.uploadedFiles = uploadedFilesNote.length;
    }
    // 只记长度，不记文件名：用来确认资料清单确实进了本轮上下文。
    console.log(`[uploaded-files] session=${sessionId} chars=${uploadedFilesNote.length}`);
  }
  // 设备上下文（日历/通讯录/位置/文件名）：与视频分析同样只存在于本次请求的
  // messages，不写 history、不进标题。空值或未授权时原样返回。
  injectDeviceContext(requestMessages, req.body.deviceContext);

  const promptHistory = contextRuntime.historyMessages;
  if (receiptInjection.note) {
    console.log(
      `[system-notes] session=${sessionId} injected=true length=${receiptInjection.note.length} ledger=${Boolean(ledgerNote)}`
    );
  }

  console.log(
    `[context] runtime session=${sessionId}` +
      ` req=${requestId}` +
      ` history=${contextRuntime.trace.history.totalMessages}` +
      ` recent=${contextRuntime.trace.history.recent}` +
      ` recalled=${contextRuntime.trace.history.recalled}` +
      ` summary=${contextRuntime.summary.count}` +
      ` memory=${contextRuntime.memory.accepted.length}/${contextRuntime.trace.retrieval.candidates}` +
      ` memStatus=${contextRuntime.memoryStatus}` +
      ` memState=${contextRuntime.memoryState}` +
      ` memError=${contextRuntime.memoryError || '-'}` +
      ` dropped=${contextRuntime.dropped.length}` +
      ` window=${contextRuntime.measurement.window.tokens}` +
      ` windowSource=${contextRuntime.measurement.window.source}` +
      ` windowVerified=${contextRuntime.measurement.window.verified}` +
      ` calibration=${
        contextRuntime.measurement.calibration
          ? `${contextRuntime.measurement.calibration.ratio}x/${contextRuntime.measurement.calibration.sampleCount}`
          : 'none'
      }` +
      ` estInput=${contextRuntime.measurement.estimatedInputTokens}` +
      ` toolsReserve=${contextRuntime.measurement.toolsReserveTokens}`
  );

  // W6-1：默认关闭；开启后只留截断 Prompt 与请求 id 的加密摘要。
  auditCapture.capture({
    requestId,
    event: 'prompt',
    payload: { userText, sessionId },
  });

  return {
    ctx: {
      requestId,
      sessionId,
      userId,
      userText,
      userMessageId,
      clientMessageId,
      idemFingerprint,
      attachments,
      // 文件附件只进本次请求的上下文，不随用户消息落盘（与视频分析同口径）。
      files,
      hasNewImage,
      includeHistoryImages,
      useVision,
      userContent,
      promptHistory,
      requestMessages,
      // W4：最终汇总轮仍有 pending 步骤时，强制对应工具先补齐。
      ledgerForcedTools: agentLedger.forcedToolsForPending(sessionId, userText),
      systemPrompt,
      personaConfig,
      agentPolicy,
      agentPolicyMeta,
      contextTrace,
      contextMeasurement: contextRuntime.measurement,
      contextSummary: contextRuntime.summary,
      contextDropped: contextRuntime.dropped,
      contextIds: contextRuntime.contextIds,
      // 记忆编排状态（阶段3 可观测性）：memoryState 为标准契约状态
      // （ok / empty / degraded / failed），memoryStatus 为内部检索状态。
      contextMemoryState: contextRuntime.memoryState || 'empty',
      contextMemoryStatus: contextRuntime.memoryStatus || 'no_result',
      providerId: modelTarget.providerId,
      providerName: modelTarget.provider.name,
      modelId: modelTarget.modelId,
      // 结构化路由结果（前端提示的唯一来源）：
      // requested 是本次「所选模型」（请求级 ids 优先，缺省为全局默认），
      // actual 才是真正下发的服务商/模型；auto=true 表示图片触发了能力路由。
      modelRoute: {
        requested: {
          providerId: selectedTarget.providerId,
          providerName: selectedTarget.provider.name,
          modelId: selectedTarget.modelId,
          source: requestedProviderId || requestedModelId ? 'request' : 'default',
        },
        actual: {
          providerId: modelTarget.providerId,
          providerName: modelTarget.provider.name,
          modelId: modelTarget.modelId,
        },
        auto: visionAutoRouted,
        reason: visionAutoRouted ? 'vision_unsupported' : null,
      },
    },
  };
}

// W1：本轮工具回执状态。agentOn=false 的普通聊天不写字段（旧响应零变化），
// 也不把闲聊回复标记成需要核对的执行轮次。
// W6-4：记忆写入的交付状态只认工具回执，不认模型自称。
function memoryDeliveryFromToolSteps(steps) {
  const list = Array.isArray(steps) ? steps : [];
  const step = list.find(item => item && item.name === 'memory_remember');
  if (!step) return null;
  const evidence = step.evidence && typeof step.evidence === 'object' ? step.evidence : {};
  const state = ['pending', 'applied', 'rejected'].includes(evidence.deliveryState)
    ? evidence.deliveryState
    : /等待用户确认|待确认/.test(String(step.summary || ''))
      ? 'pending'
      : /未写入|拒绝/.test(String(step.summary || ''))
        ? 'rejected'
        : 'applied';
  const text =
    state === 'pending'
      ? '记忆更正待确认：尚未生效，确认后才会用于后续会话检索。'
      : state === 'rejected'
        ? '记忆更正未被接受：当前记忆保持不变。'
        : '记忆更正已生效：已写入并可用于后续检索。';
  return { state, text };
}

// receiptStatusFor 已迁至 turn-runner。

// 子任务回执：会话里已有子 Agent 的完成/失败结果时，提示模型优先基于
// 回执回答进度类问题（「写好没」），不要重新搜索或重复派发。
function buildBotResultNote(items) {
  if (!Array.isArray(items) || !items.length) return '';
  const hit = items
    .slice(-12)
    .some(item => item && typeof item.id === 'string' && item.id.startsWith('bot-result-'));
  if (!hit) return '';
  return (
    '[子任务回执] 本会话已收到子代理任务结果。用户询问进度或是否完成时，' +
    '直接基于该回执回答已完成的动作与产物（含文件名），不要重新搜索、不要重复派发；' +
    '回执没有说明的内容再如实说没有。'
  );
}

// W4：只在“长任务最终交付”或“回复退化成一条工具摘要”时替换成账本清单，
// 普通进度轮仍由模型自由表达，避免每轮都刷一份长清单。
function shouldReplaceWithLedger(reply, userText, ledger) {
  if (!ledger || !Array.isArray(ledger.steps) || !ledger.steps.length) return false;
  const text = String(reply || '').trim();
  const toolSummary =
    /^(?:工作区|已读取|已覆盖|已创建|已追加|已写入|已列出|已删除)[^\n]{0,48}$/.test(text);
  const finalIntent = /汇总|总结|最终|全部|整个|清单|剩余|进度/.test(String(userText || ''));
  const { pending, failed } = agentLedger.counts(ledger);
  const hasStepCoverage = ledger.steps.some(step =>
    new RegExp(`步骤${step.index}|(?:^|[^\\d])${step.index}[.、]`).test(text)
  );
  // 步骤全部完成（或没有失败）时，模型回复就是最终答复，绝不用清单覆盖。
  // 旧实现只要用户任务含“总结/全部”就把长回复整条替换成清单，
  // 表现为无论问什么都回同一份「长任务交付清单」。
  if (!pending && !failed) return false;
  if (!toolSummary && !finalIntent) return false;
  if (hasStepCoverage) return false;
  // 还有未完成步骤时，只兜底短回复/工具摘要；有实质内容的长回复保留原文。
  if (!toolSummary && text.length >= 120) return false;
  return true;
}

// 收尾：清洗情绪标签 -> 分条 -> 落盘 -> presence。
// isClientGone 是函数：流式路由里客户端可能在生成中途断开，取值发生在收尾时刻。
// toolSteps：Agent 工具执行摘要（可选）。作为消息独立字段挂在最后一条
// assistant 消息上并随落盘保存，绝不拼进 content；普通聊天不传即零变化。
// receiptStatus：W1 的回执状态，供下一轮投影注入“有回执/无回执”提示。
function completeChatTurn({
  ctx,
  rawReply,
  isClientGone,
  userMessageReceivedAt,
  toolSteps,
  webSources = [],
  receiptStatus = null,
  orchestrationDispatched = false,
}) {
  const { sessionId, userText, userMessageId, attachments, files = [], personaConfig } = ctx;

  // W2：交付前最后一道校验。即使用户可见内容只保留模型回复，也要把
  // 未获回执支持的完成声明记进监控，避免“看起来正常”的假完成无人发现。
  const deliveryMismatch = claimGuard.detectClaimMismatch(
    rawReply,
    Array.isArray(toolSteps) ? toolSteps : [],
    { userText, orchestrationDispatched }
  );
  if (claimGuard.claimGuardEnabled() && deliveryMismatch) {
    monitoring.recordEvent({
      event_name: monitoring.EVENTS.CLAIM_MISMATCH,
      component: 'agent',
      status: 'partial_success',
      level: 'warn',
      error_category: 'tool',
      session_ref: sessionId,
      attributes: {
        a_type: deliveryMismatch.aType,
        b_type: deliveryMismatch.bType,
        tool_group: deliveryMismatch.toolGroup,
        retry_succeeded: false,
        stage: 'delivery',
      },
    });
    console.warn(
      `[delivery-claim-guard] session=${sessionId} type=${deliveryMismatch.aType}/${deliveryMismatch.bType}`
    );
  }

  // W6-1：最终工具回执与回复 hash；不存回复正文。
  auditCapture.capture({
    requestId: ctx.requestId,
    event: 'tool_receipts',
    payload: { toolSteps, receiptStatus, replyHash: auditCapture.hash(rawReply) },
  });

  // W4：用服务端账本收口最终交付；B/F 的“已创建 b-step3.txt / 已读取 4 字节”
  // 这类工具摘要不再代替 3/15 步清单。
  agentLedger.bindReceipts(sessionId, toolSteps, userText);
  const ledgerDelivery = agentLedger.buildDeliverySummary(sessionId);
  const ledgerForCheck = agentLedger.getLedger(sessionId);
  if (
    ledgerDelivery &&
    shouldReplaceWithLedger(rawReply, userText, ledgerForCheck)
  ) {
    rawReply = ledgerDelivery;
    console.warn(`[task-ledger] session=${sessionId} delivery=replaced`);
  }

  const { reply: moodStripped, mood } = stripMoodTags(rawReply);
  // 定时提醒标签：提取后从可见回复擦掉，注册到点任务。标签里时间解析不了时，
  // 先用用户原话里的时间兜底，仍不行才放弃，绝不让标签出现在用户可见的气泡里。
  const { reply: remindStripped0, reminders: parsedReminders } = stripRemindTags(moodStripped);

  // 注册提醒：模型漏写 [remind:] 标签、但正文已经向用户承诺“几点提醒你”时，
  // 不再只贴一句“未设置”的技术提示，而是直接从用户原话/回复正文里取时间
  // 自动补设，让提醒真正生效；只有实在补不上时才给一句自然说明。
  const claimedUnbacked =
    claimGuard.claimGuardEnabled() &&
    claimGuard.detectUnbackedReminderClaim(moodStripped, parsedReminders.length);
  if (claimedUnbacked) {
    console.warn(`[reminder-claim-guard] session=${sessionId} promised-but-no-tag`);
  }
  const reminderResult = registerReplyReminders({
    sessionId,
    userText,
    replyText: moodStripped,
    parsedReminders,
    claimedUnbacked,
    schedule: (input) => proactiveReminders.schedule(input),
  });
  // 已成功补设就不再提示；只有承诺了提醒却始终没设上时才给一句自然说明。
  const reminderClaimUnbacked = reminderResult.unbacked;
  // 工具协议文本兜底（2026-11-22）：工具未启用（如视觉模型轮次）或模型把
  // 调用写成正文时，<tool_call>…</tool_call> 绝不能进入气泡或落盘历史。
  const protocolMarkup = looksLikeToolProtocol(remindStripped0);
  const strippedReply = stripToolProtocolText(remindStripped0);
  // 整条回复只有协议块时给一句可读的兜底，不能留空气泡。
  const cleanedReply =
    protocolMarkup && !strippedReply
      ? '（原本是一条工具调用，但这次没有执行成功）'
      : strippedReply;

  // 提醒实在没设上（解析不出时间/超上限等少见情况）：正文保留，末尾补一句
  // 自然说明，不向用户暴露“提醒标签”这类技术细节。
  const replyWithReminderNote = reminderClaimUnbacked
    ? `${cleanedReply}${cleanedReply ? '\n\n' : ''}（这次提醒没能设上，到点你自己留意下时间。）`
    : cleanedReply;

  // 图片/表情包声明解析（[sticker:ID] / [image:ID]）在情绪标签清洗之后：
  // 标记可能在正文任意位置，三级校验通过转为消息附件，不通过整段删除。
  const parsedReply = parseReplyAttachments(replyWithReminderNote, MAX_ATTACHMENTS);

  // BUG-03：整条回复只有一个表情包标记时，剥离后正文为空；旧实现用
  // `body || cleanedReply` 兜底，把原始 [sticker:...] 又拼回正文。
  // 现在统一走兜底函数：清残留标记 → 压缩空白 → 空则补文案。
  const reply = buildAssistantReplyText(parsedReply.body, parsedReply.attachments);
  const replyAttachments = parsedReply.attachments;

  // 一条回复默认只落一条 assistant 消息；只有超过单条硬上限才按语义边界分片。
  // 旧 messageMode 仍随 persona 配置传入，但不再改变切分规则。
  const segments = splitReplyIntoSegments(reply, personaConfig.messageMode, {
    maxChars: REPLY_MAX_CHARS,
  });

  // 同步生成稳定 id 并立即返回给前端（撤回需要）；appendMessagesDetailed 会沿用已有 id。
  const now = new Date().toISOString();

  // 回复带出的图片/表情包附件挂在最后一格气泡上：阅读顺序与
  // 「先文字后表情」的自然节奏一致，历史读回时也在同一条消息里
  // Agent 工具摘要同理：只在最后一格带，前端可据此展示执行痕迹。
  const hasToolSteps = Array.isArray(toolSteps) && toolSteps.length > 0;
  const hasWebSources = Array.isArray(webSources) && webSources.length > 0;
  const assistantMessages = segments.map((content, index) => ({
    id: crypto.randomUUID(),
    role: 'assistant',
    content,
    createdAt: now,
    ...(index === segments.length - 1 && replyAttachments.length
      ? { attachments: replyAttachments }
      : {}),
    ...(index === segments.length - 1 && hasToolSteps ? { toolSteps } : {}),
    ...(index === segments.length - 1 && hasWebSources ? { webSources } : {}),
    ...(index === segments.length - 1 && receiptStatus ? { receiptStatus } : {}),
  }));

  const stamped = [
        {
          // 复用模型回合前生成的 id：Agent 工具里引用的 parentMessageId
          // 与落盘后的用户消息 id 是同一个值。
          id: userMessageId || crypto.randomUUID(),
          role: 'user',
          content: userText,
          createdAt: now,
          ...(attachments.length ? { attachments } : {}),
          // 文件附件只落元数据：下一轮靠它提醒模型「资料已上传过」，正文不落库
          ...(files.length
            ? {
                files: files.map(({ id: fileId, name: fileName, mime, size }) => ({
                  id: fileId,
                  name: fileName,
                  mime,
                  size,
                })),
              }
            : {}),
        },
        ...assistantMessages,
      ];

  // 本轮 [mood:] 只是"观察信号"，交给情绪系统做惯性更新后再返回当期真实状态
  const emotion = applyObservation(mood);

  // A1：落盘改到返回之前同步完成。此前是 setImmediate 异步写盘，客户端先拿到
  // 200、写失败却完全看不到；同步写还顺带消掉了同一会话并发读-改-写的毫秒级
  // 竞争（Node 单线程下这段同步代码不可被打断）。
  // 客户端已断开时不落盘，避免回复成为"幽灵消息"（用户没收到却已入库）。
  let persisted = false;
  let trimmedMessages = [];
  const persistStartedAt = Date.now();
  const persistSpan = monitoring.startSpan('persistence.write', {
    message_count: stamped.length,
  });
  monitoring.recordEvent({
    event_name: monitoring.EVENTS.PERSISTENCE_WRITE_STARTED,
    component: 'persistence',
    status: 'unknown',
    attributes: { message_count: stamped.length },
  });

  if (!isClientGone()) {
    try {
      const appended = appendMessagesDetailed(sessionId, stamped);
      persisted = !!appended.messages;
      trimmedMessages = Array.isArray(appended.trimmed) ? appended.trimmed : [];

      if (!persisted) {
        console.error(
          'History persist FAILED:',
          sessionId,
          stamped.length,
          'messages were NOT saved'
        );
      } else {
        // 首条消息落盘后给占位标题的会话自动命名；只改占位，不覆盖自定义名。
        renameSessionFromFirstMessage(sessionId, userText);
      }

      persistSpan.end({
        status: persisted ? 'success' : 'failed',
        errorCode: persisted ? null : 'write_failed',
      });
      monitoring.recordPersistence({
        status: persisted ? 'success' : 'failed',
        messageCount: stamped.length,
        trimmedCount: trimmedMessages.length,
        durationMs: Date.now() - persistStartedAt,
      });
    } catch (error) {
      console.error('History save error:', error);
      persistSpan.end({ status: 'failed', errorCode: 'write_exception' });
      monitoring.recordPersistence({
        status: 'failed',
        messageCount: stamped.length,
        trimmedCount: 0,
        durationMs: Date.now() - persistStartedAt,
      });
    }
  } else {
    persistSpan.end({ status: 'skipped', errorCode: 'client_closed' });
    monitoring.recordPersistence({
      status: 'skipped',
      messageCount: stamped.length,
      trimmedCount: 0,
      durationMs: Date.now() - persistStartedAt,
    });
  }

  // 达到保留上限后裁掉的旧消息：它们的图片/表情包引用可能已无人使用。
  // 必须等落盘成功后再扫描全库；只删确认无引用的文件，清理失败不影响回复。
  if (persisted && trimmedMessages.length) {
    try {
      const removed = releaseOrphanAttachments(
        trimmedMessages.map(item => item && item.attachments)
      );
      console.log(
        `[sessions] trimmed=${trimmedMessages.length}` +
          ` session=${sessionId} releasedUploads=${removed.length}`
      );
    } catch (error) {
      console.error('Trim orphan cleanup error:', error.message);
    }
  }

  // 进阶上下文压缩：落盘成功后把近期窗口之外的旧消息（含本轮刚被
  // 1000 条上限裁掉的消息）渐进压缩成持久化滚动摘要，供后续轮次注入。
  // 异步执行且失败只记日志，不影响已经返回的回复。
  if (persisted) scheduleHistorySummary(sessionId, trimmedMessages);

  // Presence 联动：用户消息无论是否落盘都算一次真实互动；
  // Blue 的回复只有真正返回给客户端（非 clientGone）才开启等待计时。
  // 失败只记录日志，绝不影响聊天主流程。
  try {
    recordPresenceUserMessage(sessionId, userMessageReceivedAt);

    if (!isClientGone()) {
      recordPresenceBlueMessage(sessionId, Date.now());
    }
  } catch (error) {
    console.error('Presence update error:', error);
  }

  return {
    // reply 保留完整原文：旧客户端（不识 replies）显示行为不变
    reply,
    // 分条后的气泡数组：新客户端按此逐条展示；每条都是已落盘的独立消息
    replies: assistantMessages.map(
      ({ id, content, createdAt, attachments: att, toolSteps: steps, webSources: sources, receiptStatus: status }) => ({
        id,
        content,
        createdAt,
        ...(att ? { attachments: att } : {}),
        // Agent 工具执行摘要（仅最后一格可能出现）：独立字段，不含敏感内容
        ...(steps ? { toolSteps: steps } : {}),
        // 桌面内置浏览器：本轮搜索/抓取的结构化出处（仅最后一格）
        ...(sources ? { webSources: sources } : {}),
        ...(status ? { receiptStatus: status } : {}),
      })
    ),
    persisted,
    mood: emotion.emotion,
    intensity: emotion.intensity,
    userMessageId: stamped[0].id,
    assistantMessageId: assistantMessages[0].id,
    // 多模态附件：前端据此展示图片/表情包，历史接口同样会返回
    userAttachments: attachments,
    assistantAttachments: replyAttachments,
    // Agent 工具执行摘要：有则随响应返回，无则整个字段不出现（旧响应零变化）
    ...(hasToolSteps ? { toolSteps } : {}),
    // 桌面内置浏览器：结构化出处（标题+URL），无则不出现
    ...(hasWebSources ? { webSources } : {}),
    // W1：本轮回执状态（executed/failed/pending/no_tool_calls/not_applicable）
    ...(receiptStatus ? { receiptStatus } : {}),
    // W6-4：记忆已生效/待确认的显式交付状态
    ...(memoryDeliveryFromToolSteps(toolSteps)
      ? { memoryDelivery: memoryDeliveryFromToolSteps(toolSteps) }
      : {}),
    // 服务端统一时间，供前端展示，避免客户端时钟偏差
    createdAt: now,
  };
}

// 每会话同一时刻只跑一次压缩：避免快速连续对话时重复读-改-写摘要文件。
// 若压缩尚未结束又来了新的裁剪消息，先入队，等本轮结束后再补一次，
// 保证被裁掉的消息不会因为并发而漏压。
const historySummaryInFlight = new Set();
const historySummaryPending = new Map();

function scheduleHistorySummary(sessionId, trimmedMessages = []) {
  if (!sessionId) return;

  if (historySummaryInFlight.has(sessionId)) {
    const queued = historySummaryPending.get(sessionId) || [];
    historySummaryPending.set(sessionId, queued.concat(trimmedMessages));
    return;
  }

  historySummaryInFlight.add(sessionId);

  setImmediate(() => {
    try {
      const messages = getMessages(sessionId) || [];
      const result = historySummary.buildRollingSummary({
        sessionId,
        messages,
        trimmedMessages,
        config: contextConfig,
      });

      if (result.added > 0) {
        historySummary.saveSummary(sessionId, {
          text: result.text,
          coveredIds: result.coveredIds,
        });
        console.log(
          `[history-summary] session=${sessionId} added=${result.added}` +
            ` sources=${result.sources} covered=${result.coveredIds.length}` +
            ` tokens=${estimateTokens(result.text)}`
        );
      }
    } catch (error) {
      console.error(
        `[history-summary] 压缩失败 session=${sessionId}:`,
        error && error.message ? error.message : error
      );
    } finally {
      historySummaryInFlight.delete(sessionId);

      const queued = historySummaryPending.get(sessionId);
      if (queued) {
        historySummaryPending.delete(sessionId);
        if (queued.length) scheduleHistorySummary(sessionId, queued);
      }
    }
  });
}

// 长期记忆提取：响应完成后异步进行，失败只记日志。
// 默认跟随本次请求的 Provider/模型；也可成对配置 BLUEBIRD_MEMORY_PROVIDER_ID
// 与 BLUEBIRD_MEMORY_MODEL_ID 作为固定辅助模型。抽取统一走 model-adapter。
function scheduleMemoryExtraction(
  userText,
  sessionId,
  attachments = [],
  options = {}
) {
  setImmediate(() => {
    const explicitProvider = String(process.env.BLUEBIRD_MEMORY_PROVIDER_ID || '').trim();
    const explicitModel = String(process.env.BLUEBIRD_MEMORY_MODEL_ID || '').trim();
    if (Boolean(explicitProvider) !== Boolean(explicitModel)) {
      console.error(
        '[memory-extraction] BLUEBIRD_MEMORY_PROVIDER_ID 与 BLUEBIRD_MEMORY_MODEL_ID 必须成对配置'
      );
      monitoring.recordMemoryWrite({
        action: 'none',
        status: 'skipped',
        written: false,
        reason: 'invalid_auxiliary_config',
        channel: 'extraction',
      });
      return;
    }
    const providerId = explicitProvider || options.providerId || null;
    const modelId = explicitModel || options.modelId || null;
    // 纯发图（无文字）时给记忆提取一个占位文本，避免空串进提取器
    const memoryText =
      userText ||
      (attachments.length
        ? `（发送了${attachments.length}张${
            attachments[0].kind === KIND_STICKER ? '表情包' : '图片'
          }）`
        : userText);
    // 提取是响应完成后的后台动作，返回值没人接就变成黑洞：
    // 这里把结论（写入/合并/更正/拒写短码）落成结构化事件，
    // 具体原因短码由 memory.js 的 reportSkip 与 writeOutcomes 记录。
    processMemory(null, memoryText, sessionId, {
      providerId,
      modelId,
      messageId: options.messageId || null,
      // 可信用户身份要一路带到 applyCandidate：否则写侧仍按会话级判定，
      // 新会话里的"改口"会被拒成 unauthorized_target。
      userId: options.userId || null,
    })
      .then(outcome => {
        if (!outcome) return;
        if (outcome.reason === 'not_triggered') return; // 普通闲聊，不值得记

        monitoring.recordMemoryWrite({
          action: outcome.action || 'none',
          status: outcome.written ? 'success' : 'skipped',
          written: outcome.written === true,
          reason: outcome.written ? null : outcome.reason,
          channel: 'extraction',
          decision: outcome.decision || null,
          detail: outcome.detail || null,
          observerMode: outcome.observerMode || null,
        });

        logDataEvent({
          module: 'memory',
          event: outcome.written
            ? 'memory_write_applied'
            : 'memory_write_skipped',
          level: 'info',
          action: outcome.action || 'none',
          reason: outcome.written ? null : outcome.reason,
          extra: {
            sessionId,
            requestId: options.requestId || null,
            written: outcome.written === true,
            id: outcome.id || null,
            supersededId: outcome.supersededId || null,
          },
        });
      })
      .catch(error => {
        monitoring.recordMemoryWrite({
          action: 'extract',
          status: 'failed',
          written: false,
          reason: error && error.name ? error.name : 'extract_failed',
        });
        logDataEvent({
          module: 'memory',
          event: 'memory_extract_failed',
          level: 'error',
          error,
          action: 'extract',
          extra: { sessionId, requestId: options.requestId || null },
        });
      });
  });
}

// 非 Agent 路径的模型约束与回合编排已迁至 server/kernel/turn-runner.js：
// NO_TOOLS_NOTICE / withNoToolsNotice / recordSentForContext / recordUsageForContext
// / ensureMemoryWriteReceipt / ensureReadBackReceipt / reconcileAgentClaim
// / emitContextTrace / receiptStatusFor 均从该模块导入，此处不再重复实现。

// 每次真正调用提供方之前的 sent 证据记录已迁至 turn-runner（recordSentForContext）。

// 记忆写入回执校验已迁至 turn-runner（ensureMemoryWriteReceipt）。

// 读回回执校验已迁至 turn-runner（ensureReadBackReceipt）。

// Provider 返回后的声明对账已迁至 turn-runner（reconcileAgentClaim）。

// Provider usage 记账与 Token 对账已迁至 turn-runner（recordUsageForContext）。

// trace 统一出口已迁至 turn-runner（emitContextTrace）。

app.post('/chat', requireAuth, async (req, res) => {
  // 客户端提前断开时标记，避免回复落盘成"幽灵消息"（用户没收到却已入库）；
  // 同时中止进行中的工具执行——已完成的只读工具不回滚，但不再做无用功。
  let clientGone = false;
  const disconnect = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) {
      clientGone = true;
      disconnect.abort();
    }
  });

  // 用户消息的到达时刻：Presence 用它计算「用户最后互动时间」，
  // 与模型耗时无关（回复可能几十秒后才完成）。
  const userMessageReceivedAt = Date.now();
  let ctxForTrace = null;
  // 失败路径也要记录真实的 Agent 轮数/工具数；这些变量必须在 try 外声明。
  let lastAgentRounds = 0;
  let lastAgentToolCount = 0;
  // 幂等事务句柄：成功时 settle，失败时 reject 让并发的重复请求一起失败。
  let idemTx = null;

  try {
    const prepared = await prepareChatRequest(req);

    if (prepared.error) {
      const [status, body] = prepared.error;
      return res.status(status).json(body);
    }

    // 幂等：同键同内容返回首次完整响应；同键不同内容报冲突；
    // 首次请求仍在进行时，重复请求等待同一个结果，不再调模型。
    const { clientMessageId, idemFingerprint, sessionId } = prepared.ctx;
    const idem = idempotency.check(clientMessageId, idemFingerprint);
    if (idem.state === 'conflict') {
      return res.status(409).json({
        error: '幂等键与请求内容不一致',
        code: 'idempotency_conflict',
      });
    }
    if (idem.state === 'hit') {
      return res.json(idem.body);
    }
    if (idem.state === 'in_flight') {
      return res.json(await idem.promise);
    }
    idemTx = idempotency.begin(clientMessageId, idemFingerprint);

    // 前置：路由记账 + Agent 三重门控 + 编排协议注入（与 /chat/stream 共用）。
    const turn = prepareTurn(prepared.ctx, { path: 'chat' });
    const { ctx, agentGate, agentOn } = turn;
    ctxForTrace = ctx;

    // 执行：Agent 工具循环或直答模型调用（与 /chat/stream 共用）。
    const outcome = await executeTurn(turn, {
      isClientGone: () => clientGone,
      abortSignal: disconnect.signal,
      // /chat 的既有语义：拿不到 completion 直接抛错，而不是静默返回空回复。
      requireCompletion: true,
    });

    const toolSteps = outcome.toolSteps;
    lastAgentRounds = outcome.rounds;
    lastAgentToolCount = Array.isArray(toolSteps) ? toolSteps.length : 0;

    let rawReply = outcome.rawReply;

    if (typeof rawReply !== 'string' || !rawReply.trim()) {
      throw new ModelCallError('empty_response', '模型没有返回有效内容');
    }

    // 交付前三道服务端校验：工具审计 → 记忆写入回执 → 读回回执。
    rawReply = sanitizeReply(ctx, rawReply, toolSteps);

    const result = completeChatTurn({
      ctx,
      rawReply,
      isClientGone: () => clientGone,
      userMessageReceivedAt,
      ...(toolSteps ? { toolSteps } : {}),
      webSources: outcome.webSources || [],
      receiptStatus: receiptStatusFor(agentOn, toolSteps),
      orchestrationDispatched: Boolean(outcome.orchestrationDispatched),
    });

    // 非 Agent 路径的 trace 收尾（无工具调用，同样输出结构化 trace）
    emitContextTrace(ctx);

    monitoring.recordTask({
      status: clientGone
        ? 'cancelled'
        : outcome.agentReachedMaxRounds
          ? 'partial_success'
          : 'success',
      termination: clientGone
        ? 'client_closed'
        : outcome.agentReachedMaxRounds
          ? 'max_rounds'
          : 'model_end',
      durationMs: Date.now() - userMessageReceivedAt,
      rounds: agentOn ? lastAgentRounds : 1,
      toolCount: lastAgentToolCount,
    });

    // 语音基座：语言模型先出文本，再按配置把同一段文本交给 TTS；
    // 失败不阻断聊天——没有 voice 字段时前端照常显示文字气泡。
    // 配置读取也必须包在 try 内：voice-config.json 损坏时 getConfig 会抛错，
    // 不能让语音配置问题把已经生成的文字回复打成 500。
    let voice = null;
    try {
      // 用清洗后的可见正文合成语音：rawReply 里还带着 [mood:] / [remind:] 标签，
      // 直接朗读会把标签内容念出来。
      if (!clientGone && result.reply && voiceConfig.shouldSpeak(result.reply)) {
        voice = await voiceTts.synthesize(result.reply, voiceConfig.getConfig());
      }
    } catch (error) {
      console.warn(`[voice] synthesis skipped: ${error.code || error.message}`);
    }

    // 语音条写入会话：/chat 响应里的 voice 只活在本次请求，历史重载后要能继续显示。
    // 多段回复时 voice 与 ChatScreen 的挂载规则一致，只挂最后一段。
    if (voice && Array.isArray(result.replies) && result.replies.length > 0) {
      const lastReply = result.replies[result.replies.length - 1];
      try {
        const savedVoice = updateMessageVoice(ctx.sessionId, lastReply.id, {
          url: voice.url,
          muted: false,
        });
        if (!savedVoice.ok) {
          console.warn(`[voice] metadata persist skipped: ${savedVoice.reason}`);
        }
      } catch (error) {
        console.warn(`[voice] metadata persist failed: ${error.message}`);
      }
    }

    if (recallLedger.ENABLED) {
      recallLedger.observe(ctx.sessionId, [result.reply, JSON.stringify(toolSteps || [])].join('\n'));
    }

    // 先构造完整响应体，再写幂等缓存并放行在途等待方；缓存失败不影响本次回复。
    const responseBody = {
      ...result,
      ...(voice ? { voice } : {}),
      // model 是本次请求实际解析并按此下发的服务商模型（与设置页所选一致）；
      // upstreamModel 才是供应商响应里回显的 model 字段（部分供应商会改写，
      // 例如 DeepSeek 对 deepseek-chat 也回显 deepseek-flash，不能用来判断切换）。
      model: ctx.modelId,
      providerId: ctx.providerId,
      upstreamModel: outcome.upstreamModel,
      // 结构化路由结果：requested / actual / auto / reason，与流式 done 语义一致
      modelRoute: ctx.modelRoute,
      sessionId: ctx.sessionId,
      // 新图触发了 Agent 工具互斥时给用户的提示（不落盘、不进历史）
      ...(agentGate.notice ? { agentNotice: agentGate.notice } : {}),
      // 轮 4（Orchestrator）：编排回执（additive；未派发时缺省不出现该键）
      ...(turn.orchestrationMeta ? { orchestration: turn.orchestrationMeta } : {}),
      // 专项整改：明确文件交付时才返回核验回执，普通聊天响应形状不变。
      ...(outcome.delivery && outcome.delivery.required
        ? { delivery: outcome.delivery, agentBudget: outcome.agentBudget }
        : {}),
      // 记忆编排状态（阶段3 可观测性，additive）：标准契约状态 ok/empty/degraded/failed
      memoryState: ctx.contextMemoryState,
      memoryStatus: ctx.contextMemoryStatus,
      // 请求级追踪标识：贯穿上下文 trace 与记忆提取日志
      requestId: ctx.requestId,
    };

    // 客户端已断开或落盘失败时绝不写幂等缓存：重试必须能真正重做并落盘，
    // 不能命中"用户没看到、磁盘里也没有"的幽灵回复。
    const cacheable = !clientGone && result.persisted === true;
    idempotency.complete(clientMessageId, idemFingerprint, responseBody, {
      sessionId,
      skipCache: !cacheable,
    });
    idemTx.settle(responseBody);
    res.json(responseBody);

    // 没有落盘的消息不得进入记忆抽取：否则记忆库有事实、sessions.json 里
    // 却没有对应消息，/history/recall 的 sourceQuote 撤回找不到锚点。
    if (cacheable) {
      scheduleMemoryExtraction(ctx.userText, ctx.sessionId, ctx.attachments, {
        providerId: ctx.providerId,
        modelId: ctx.modelId,
        messageId: result.userMessageId || null,
        requestId: ctx.requestId,
        // 自动抽取的更正同样按用户级作用域判定可见性：新会话里改口要能覆盖旧记忆。
        userId: ctx.userId,
      });
    }
  } catch (error) {
    // 失败不写缓存：允许用同一个键重试；并发等待方一起收到失败。
    if (idemTx) idemTx.reject(error);
    emitContextTrace(ctxForTrace);
    // 客户端已断开：不再往已关闭的连接写响应（会抛 ERR_STREAM_WRITE_AFTER_END），
    // 只按取消记账，不落盘。
    if (clientGone) {
      monitoring.recordTask({
        status: 'cancelled',
        termination: 'client_closed',
        durationMs: Date.now() - userMessageReceivedAt,
        rounds: lastAgentRounds || 1,
        toolCount: lastAgentToolCount,
        errorCode: 'client_closed',
      });
      return;
    }
    // 模型调用类错误：按 kind 映射 HTTP 状态，返回结构化错误（已脱敏）；
    // 其余（内部 bug）保持原有 500 语义不变。
    if (error instanceof ModelCallError) {
      console.error('AI API Error:', error.kind, error.message);
      monitoring.recordTask({
        status:
          error.kind === 'cancelled'
            ? 'cancelled'
            : error.kind === 'timeout'
              ? 'timeout'
              : error.kind === 'auth'
                ? 'denied'
                : 'failed',
        termination: 'model_error',
        durationMs: Date.now() - userMessageReceivedAt,
        rounds: lastAgentRounds || 1,
        toolCount: lastAgentToolCount,
        errorCode: error.kind,
      });
      return res.status(error.status).json({
        error: error.message,
        code: error.kind,
        ...(process.env.NODE_ENV === 'development' && error.detail
          ? { detail: String(error.detail).slice(0, 300) }
          : {}),
      });
    }

    console.error('AI API Error:', error);
    monitoring.recordTask({
      status: 'failed',
      termination: 'internal_error',
      durationMs: Date.now() - userMessageReceivedAt,
      rounds: lastAgentRounds || 1,
      toolCount: lastAgentToolCount,
      errorCode: 'internal_error',
    });

    res.status(500).json({
      error: 'AI 请求失败',
      detail:
        process.env.NODE_ENV === 'development'
          ? error.message
          : undefined,
    });
  }
});

// 流式聊天：与 /chat 完全相同的前置校验、上下文组装与收尾落盘，
// 差异仅在模型以 stream:true 调用，回复增量通过 SSE 逐段推送给客户端。
// 事件协议（每事件一行 data: JSON + 空行）：
//   {"type":"delta","content":"..."}  增量正文（前导情绪标签已被服务端剥掉）
//   {"type":"done", ...}              收尾，字段与 /chat 响应完全一致
//   {"type":"error","error":"..."}    失败（不落盘、不产生幽灵消息）
app.post('/chat/stream', requireAuth, async (req, res) => {
  let clientGone = false;
  const disconnect = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) {
      clientGone = true;
      disconnect.abort();
    }
  });

  const userMessageReceivedAt = Date.now();
  let ctxForTrace = null;
  // 失败/断连路径也要记录 Agent 真实轮数与工具数，声明在 try 之外。
  let lastAgentRounds = 0;
  let lastAgentToolCount = 0;

  // 校验与上下文组装：失败时还没切 SSE，按普通 JSON 错误返回，
  // 客户端收到非 200 可走旧 /chat 回退路径
  let prepared;

  try {
    prepared = await prepareChatRequest(req);
  } catch (error) {
    monitoring.recordSseCompleted({
      status: 'rejected',
      durationMs: Date.now() - userMessageReceivedAt,
      errorCode: 'prepare_failed',
    });
    console.error('AI API Error:', error);
    return res.status(500).json({ error: 'AI 请求失败' });
  }

  if (prepared.error) {
    const [status, body] = prepared.error;
    monitoring.recordSseCompleted({
      status: 'rejected',
      durationMs: Date.now() - userMessageReceivedAt,
      errorCode: body && body.code ? body.code : `http_${status}`,
    });
    return res.status(status).json(body);
  }

  const { clientMessageId, idemFingerprint, sessionId } = prepared.ctx;
  const idem = idempotency.check(clientMessageId, idemFingerprint);
  if (idem.state === 'conflict') {
    monitoring.recordSseCompleted({
      status: 'rejected',
      durationMs: Date.now() - userMessageReceivedAt,
      errorCode: 'idempotency_conflict',
    });
    return res.status(409).json({
      error: '幂等键与请求内容不一致',
      code: 'idempotency_conflict',
    });
  }
  let idemTx = null;

  // 前置：路由记账 + Agent 三重门控 + 编排协议注入（与 /chat 共用）。
  // 放在 SSE 开流之前：门控或配置异常时仍能返回 JSON 错误，而不是半截流。
  const turn = prepareTurn(prepared.ctx, { path: 'stream' });
  const { ctx, agentGate, agentOn } = turn;
  ctxForTrace = ctx;

  // 需要服务端后置核对的意图（读回 / 记忆写入 / 显式委派）一律先缓冲：
  // 这类回复的最终文本可能被整体改写，先把未验证内容发给用户再改口没有意义。
  const deferVerifiedDelta =
    requiresReadBack(ctx.userText) ||
    detectExplicitMemoryIntent(ctx.userText) ||
    detectMemoryCorrectionIntent(ctx.userText) ||
    requiresDelegation(ctx.userText);

  const sseStartedAt = Date.now();
  let sseFirstTokenAt = null;
  let sseDeltaEvents = 0;
  let sseFinalized = false;
  const sseSpan = monitoring.startSpan('response.stream', {
    stream: true,
  });

  const finishSse = (status, errorCode = null) => {
    if (sseFinalized) return;
    sseFinalized = true;
    sseSpan.end({
      status:
        status === 'completed'
          ? 'success'
          : status === 'aborted'
            ? 'cancelled'
            : status === 'rejected'
              ? 'denied'
              : 'failed',
      errorCode,
    });
    monitoring.recordSseCompleted({
      status,
      durationMs: Date.now() - sseStartedAt,
      firstTokenMs: sseFirstTokenAt ? sseFirstTokenAt - sseStartedAt : null,
      deltaEvents: sseDeltaEvents,
      errorCode,
    });
  };

  res.status(200);
  res.set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    // 反向代理（如有）禁用缓冲，保证 delta 即时到达
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  monitoring.recordSseStarted();

  const sendEvent = payload => {
    if (clientGone || res.writableEnded) return false;

    try {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
      if (payload && payload.type === 'delta') {
        sseDeltaEvents += 1;
        if (sseFirstTokenAt === null) sseFirstTokenAt = Date.now();
      }
      return true;
    } catch (_error) {
      return false;
    }
  };

  // 分段模式随流下发（首个事件，早于所有 delta）：
  // 前端据此在流式期用同一套 splitReplyIntoSegments 切气泡，
  // done 时替换成权威分条不会有「先并后分」的跳变。
  // 旧客户端忽略未知 type 即可，不改变 delta / done 语义。
  sendEvent({
    type: 'meta',
    messageMode:
      (ctx.personaConfig && ctx.personaConfig.messageMode) || 'auto',
    // 流式期与服务端 done 使用同一上限；旧客户端缺省时用 lib 默认 400。
    replyMaxChars: REPLY_MAX_CHARS,
    sessionId: ctx.sessionId,
  });

  // 幂等命中：把首次响应按 SSE 协议回放（delta + done），不再调模型。
  if (idem.state === 'hit' || idem.state === 'in_flight') {
    let cached;
    try {
      cached = idem.state === 'hit' ? idem.body : await idem.promise;
    } catch (error) {
      // 首个同键请求失败时，等待方不能让 SSE 半开着一直等。
      // Express 5 会捕获 async rejection，但连接不关闭——必须自己收口。
      const code = (error && error.code) || 'in_flight_failed';
      finishSse('failed', code);
      sendEvent({ type: 'error', error: '前序请求失败', code });
      res.end();
      return;
    }
    if (cached && typeof cached.reply === 'string' && cached.reply) {
      sendEvent({ type: 'delta', content: cached.reply });
    }
    finishSse('completed');
    sendEvent({ type: 'done', ...(cached || {}) });
    res.end();
    return;
  }
  idemTx = idempotency.begin(clientMessageId, idemFingerprint);
  const rejectIdem = (error) => {
    if (idemTx) idemTx.reject(error);
  };

  let rawReply = '';
  let streamOutcome = null;
  // 轮 4（Orchestrator）：编排回执元数据（done 事件 additive 字段）。
  let streamOrchestrationMeta = null;
  // model 保持为「本次实际请求的模型」，不被上游回显覆盖；
  // upstreamModel 单独记录供应商响应里的 model（部分供应商会改写）。
  const model = ctx.modelId;
  let upstreamModel = null;
  let toolSteps = null;
  let agentReachedMaxRounds = false;
  // 正文是否已经按 token 流实时下发过。下发过就不能再整段重发，只能在核对后
  // 追加增量；没下发过（缓冲模式、或工具回执需要先核对的轮次）就在核对完成后
  // 把权威文本作为唯一 delta 发出。
  let bodyStreamedLive = false;
  // 情绪标签 + 定时提醒标签串联剥离：两个 stripper 都要经过，用户才看不到任何暗号。
  const moodStripper = createMoodTagStripper();
  const remindStripper = createRemindTagStripper();
  const stripper = {
    push: (chunk) => remindStripper.push(moodStripper.push(chunk)),
    flush: () => remindStripper.flush() + moodStripper.flush(),
  };
  let streamError = null;

  try {
    const outcome = await executeTurn(turn, {
      isClientGone: () => clientGone,
      abortSignal: disconnect.signal,
      stream: true,
      agentStream: !deferVerifiedDelta,
      // Agent 末轮增量：原样转发；发送失败不提前终止（与迁移前一致）。
      onDelta: text => {
        const emit = stripper.push(text);
        if (emit) {
          bodyStreamedLive = true;
          sendEvent({ type: 'delta', content: emit });
        }
      },
      onToolEvent: event => {
        sendEvent(event);
      },
      // 直答增量：发送失败即停止消费（与迁移前一致）。
      onModelDelta: text => {
        const emit = stripper.push(text);
        if (emit && !deferVerifiedDelta) {
          bodyStreamedLive = true;
          if (!sendEvent({ type: 'delta', content: emit })) return false;
        }
        return true;
      },
    });

    streamOutcome = outcome;
    rawReply = outcome.rawReply;
    toolSteps = outcome.toolSteps;
    agentReachedMaxRounds = outcome.agentReachedMaxRounds;
    lastAgentRounds = outcome.rounds;
    lastAgentToolCount = Array.isArray(toolSteps) ? toolSteps.length : 0;
    upstreamModel = outcome.upstreamModel;
    streamOrchestrationMeta = turn.orchestrationMeta || null;
  } catch (error) {
    streamError = error;
  }

  // 客户端断开：直接结束，不落盘、不发 done
  if (clientGone) {
    rejectIdem(new ModelCallError('cancelled', '客户端已断开'));
    finishSse('aborted', 'client_closed');
    monitoring.recordTask({
      status: 'cancelled',
      termination: 'client_closed',
      durationMs: Date.now() - userMessageReceivedAt,
      rounds: agentOn ? lastAgentRounds : 1,
      toolCount: lastAgentToolCount,
      errorCode: 'client_closed',
    });
    try {
      res.end();
    } catch (_) {
      /* ignore */
    }
    return;
  }

  if (streamError) {
    rejectIdem(streamError);
    emitContextTrace(ctxForTrace);
    finishSse(
      streamError instanceof ModelCallError && streamError.kind === 'cancelled'
        ? 'aborted'
        : 'failed',
      streamError instanceof ModelCallError ? streamError.kind : 'stream_error'
    );
    monitoring.recordTask({
      status:
        streamError instanceof ModelCallError && streamError.kind === 'cancelled'
          ? 'cancelled'
          : streamError instanceof ModelCallError && streamError.kind === 'timeout'
            ? 'timeout'
            : streamError instanceof ModelCallError && streamError.kind === 'auth'
              ? 'denied'
              : 'failed',
      termination: 'model_error',
      durationMs: Date.now() - userMessageReceivedAt,
      rounds: agentOn ? lastAgentRounds : 1,
      toolCount: lastAgentToolCount,
      errorCode:
        streamError instanceof ModelCallError ? streamError.kind : 'stream_error',
    });
    // 模型调用类错误带 code（连接/限流/超时/服务商/模型，已脱敏）；
    // 内部错误保持原有通用文案。客户端断开的场景上面已提前返回。
    if (streamError instanceof ModelCallError) {
      console.error('AI stream error:', streamError.kind, streamError.message);
      sendEvent({
        type: 'error',
        error: streamError.message,
        code: streamError.kind,
      });
    } else {
      console.error('AI stream error:', streamError);
      sendEvent({ type: 'error', error: 'AI 请求失败' });
    }
    res.end();
    return;
  }

  if (typeof rawReply !== 'string' || !rawReply.trim()) {
    rejectIdem(new ModelCallError('empty_response', '模型没有返回有效内容'));
    finishSse('failed', 'empty_response');
    monitoring.recordTask({
      status: 'failed',
      termination: 'empty_response',
      durationMs: Date.now() - userMessageReceivedAt,
      rounds: agentOn ? lastAgentRounds : 1,
      toolCount: lastAgentToolCount,
      errorCode: 'empty_response',
    });
    sendEvent({ type: 'error', error: '模型没有返回有效内容', code: 'empty_response' });
    res.end();
    return;
  }

  // 缓冲里剩余的非标签内容放行（若有半截标签说明模型输出截断，
  // done 事件的权威文本仍由 stripMoodTags 全量清洗兜底）
  const beforeClaimCheck = rawReply;
  // 交付前三道服务端校验：工具审计 → 记忆写入回执 → 读回回执。
  rawReply = sanitizeReply(ctx, rawReply, toolSteps);
  if (rawReply !== beforeClaimCheck && bodyStreamedLive) {
    // 校验说明是服务端追加的纯文本，直接作为末段 delta 让用户当场看到；
    // 已实时下发过正文时，只有「追加」这一种形状能安全地补 delta——整段改写
    // 交给 done 的权威文本收口（客户端在 done 用权威分条整体替换）。
    if (rawReply.startsWith(beforeClaimCheck)) {
      sendEvent({ type: 'delta', content: rawReply.slice(beforeClaimCheck.length) });
    }
  }

  if (!bodyStreamedLive) {
    // 缓冲模式：核对后的权威文本作为唯一 delta，用户看不到未核对的内容。
    const emit = stripper.push(rawReply);
    if (emit) sendEvent({ type: 'delta', content: emit });
  }
  const tail = stripper.flush();
  if (tail) sendEvent({ type: 'delta', content: tail });

  let result;

  try {
    result = completeChatTurn({
      ctx,
      rawReply,
      isClientGone: () => clientGone,
      userMessageReceivedAt,
      ...(toolSteps ? { toolSteps } : {}),
      webSources: streamOutcome && streamOutcome.webSources ? streamOutcome.webSources : [],
      receiptStatus: receiptStatusFor(agentOn, toolSteps),
      orchestrationDispatched: Boolean(streamOutcome && streamOutcome.orchestrationDispatched),
    });
  } catch (error) {
    rejectIdem(error);
    console.error('AI stream finalize error:', error);
    emitContextTrace(ctxForTrace);
    finishSse('failed', 'finalize_error');
    monitoring.recordTask({
      status: 'failed',
      termination: 'finalize_error',
      durationMs: Date.now() - userMessageReceivedAt,
      rounds: agentOn ? lastAgentRounds : 1,
      toolCount: lastAgentToolCount,
      errorCode: 'finalize_error',
    });
    sendEvent({ type: 'error', error: 'AI 请求失败' });
    res.end();
    return;
  }

  // 非 Agent 路径的 trace 收尾（无工具调用，同样输出结构化 trace）
  emitContextTrace(ctx);

  monitoring.recordTask({
    status: agentReachedMaxRounds ? 'partial_success' : 'success',
    termination: agentReachedMaxRounds ? 'max_rounds' : 'model_end',
    durationMs: Date.now() - userMessageReceivedAt,
    rounds: agentOn ? lastAgentRounds : 1,
    toolCount: lastAgentToolCount,
  });
  finishSse('completed');

  const doneBody = {
    ...result,
    ...(agentGate.notice ? { agentNotice: agentGate.notice } : {}),
    ...(streamOrchestrationMeta ? { orchestration: streamOrchestrationMeta } : {}),
    ...(streamOutcome && streamOutcome.delivery && streamOutcome.delivery.required
      ? { delivery: streamOutcome.delivery, agentBudget: streamOutcome.agentBudget }
      : {}),
    model,
    providerId: ctx.providerId,
    upstreamModel,
    modelRoute: ctx.modelRoute,
    sessionId: ctx.sessionId,
    memoryState: ctx.contextMemoryState,
    memoryStatus: ctx.contextMemoryStatus,
    requestId: ctx.requestId,
  };
  // 与 /chat 同一幂等语义：未落盘/客户端断开不缓存、不抽取记忆。
  const streamCacheable = !clientGone && result && result.persisted === true;
  idempotency.complete(clientMessageId, idemFingerprint, doneBody, {
    sessionId,
    skipCache: !streamCacheable,
  });
  idemTx.settle(doneBody);
  sendEvent({ type: 'done', ...doneBody });
  res.end();

  if (streamCacheable) {
    scheduleMemoryExtraction(ctx.userText, ctx.sessionId, ctx.attachments, {
      providerId: ctx.providerId,
      modelId: ctx.modelId,
      messageId: result && result.userMessageId ? result.userMessageId : null,
      requestId: ctx.requestId,
      // 与 /chat 一致：更正按用户级作用域判定，新会话改口能覆盖旧记忆。
      userId: ctx.userId,
    });
  }
});

// 未匹配的路由统一回 JSON 404：不再落回 Express 默认的 HTML 页面，
// 前端拿到的始终是 { error, code }。
app.use((req, res) => {
  res.status(404).json({ error: '接口不存在', code: 'not_found' });
});

// 统一 JSON 错误出口：body-parser 的 400/413 与未捕获路由错误不再返回
// Express 默认 HTML 堆栈页；只回受控短句，不泄露内部实现。
app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  const status = Number(error && (error.status || error.statusCode)) || 500;
  let message = '请求格式无效';
  let code = 'bad_request';
  if (status === 413) {
    message = '请求体过大';
    code = 'payload_too_large';
  } else if (status === 400 && error && error.type === 'entity.parse.failed') {
    message = '请求体不是合法 JSON';
    code = 'invalid_json';
  } else if (status >= 500) {
    message = '服务器内部错误';
    code = 'internal_error';
    console.error(
      'Unhandled request error:',
      error && error.message ? error.message : error
    );
  }
  res.status(status).json({ error: message, code });
});

// ---- 定时主动提醒：到点生成消息并落盘 ----
// 只做后端：生成一条 assistant 消息存进会话历史，App 下次打开时看到。
// 没有推送通道，不主动通知手机（B 案后续再上）。
const REMIND_SYSTEM_PROMPT = [
  '你是 Bluebird，正在给主人发一条主动消息。',
  '这是主人之前交代你在指定时间做的事。结合下面的近期上下文和长期记忆，用自然的口吻把这件事回应好。',
  '如果从上下文看这件事已经作废（比如主人说取消了/不用了），只输出 [skip]，不要输出任何其他文字。',
  '不要输出 [mood:] 或 [remind:] 标签。只输出要发给主人的消息正文。',
].join('\n');

proactiveReminders.setFireHandler(async (record) => {
  const recent = (getMessages(record.sessionId) || []).slice(-12);
  const contextLines = recent
    .map((m) => `${m.role === 'user' ? '主人' : '你'}：${String(m.content || '').slice(0, 160)}`)
    .join('\n');

  let memoryLines = '';
  try {
    const memories = await getMemoriesForUser(getInstanceUserId());
    memoryLines = (memories || [])
      .filter((m) => m && m.status !== 'archived' && m.content)
      .slice(-8)
      .map((m) => `- ${String(m.content).slice(0, 120)}`)
      .join('\n');
  } catch (_) {
    // 记忆不可用不影响主动消息生成
  }

  const target = resolveTarget({});
  const response = await createChatCompletion({
    providerId: target.providerId,
    modelId: target.modelId,
    messages: [
      { role: 'system', content: REMIND_SYSTEM_PROMPT },
      {
        role: 'user',
        content: [
          `要处理的事：${record.task}`,
          contextLines ? `\n近期对话：\n${contextLines}` : '',
          memoryLines ? `\n长期记忆摘要：\n${memoryLines}` : '',
        ].filter(Boolean).join('\n'),
      },
    ],
    temperature: 0.8,
    maxTokens: 600,
    timeout: 90000,
  });

  const raw = String(response && response.choices && response.choices[0]
    ? response.choices[0].message?.content || ''
    : '');
  if (/\[skip\]/i.test(raw)) return { skip: true };

  // 主动消息里绝不能带标签：剥掉 mood / remind，防止递归注册新提醒。
  const { reply } = stripRemindTags(stripMoodTags(raw).reply);
  const text = reply.trim();
  if (!text) return { skip: true };

  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  appendMessagesDetailed(record.sessionId, [
    { id, role: 'assistant', content: text, createdAt: now, proactive: true },
  ]);
  return { skip: false, id };
});

// 先抢占数据目录锁：已有实例在跑、或数据目录不可用，都直接退出，
// 绝不带病启动造成静默覆盖（acquireSingleInstance 失败时不会返回）。
acquireSingleInstance({ port: PORT });

// 单实例守卫通过后才恢复定时器：多实例绝不能重复触发同一条提醒。
const reminderRecovery = proactiveReminders.start();
console.log(
  `[proactive-reminders] armed=${reminderRecovery.armed} expired=${reminderRecovery.expired}`
);

// 检索索引初始化失败不阻止聊天服务启动：状态接口会显式返回 degraded，
// 上下文只降级外部知识块，主链路仍可用。
const retrievalStatus = retrieval.initialize();
if (!retrievalStatus.enabled) {
  console.log('[retrieval] 统一检索已关闭（BLUEBIRD_RETRIEVAL=0）');
} else {
  console.log(`[retrieval] 统一检索状态：${retrievalStatus.state || 'unknown'}`);
}

// 长文档恢复：进程被杀时停在 parsing 的记录重置为 queued 重新入队。
// 恢复失败只降级，不阻止服务启动。
try {
  const docRecovered = docLibrary.recover();
  if (docRecovered) {
    console.log(`[docs] 恢复未完成解析记录 ${docRecovered} 条，重新入队`);
  }
} catch (error) {
  console.error(
    `[docs] 文档恢复失败，服务继续启动：code=${(error && error.code) || 'recovery_error'}`
  );
}
// 拿到锁之后再初始化监控：初始化失败只降级，不影响聊天主链路。
monitoring.initMonitoring();

// 重启恢复：crash 时停在 accepted/running 的任务重新入队；
// executing 审批按幂等账本收敛：已成功→收敛为已执行，可能已执行→recovery 等人工核对，
// 只有账本确认没执行过才判失败；一律不自动重试。
// 恢复失败不得阻止 app.listen：单张表损坏时聊天/记忆/会话仍可用，
// 失败原因记结构化数据事件 + stderr，由状态接口/日志暴露降级。
let approvalRecovery = { recovered: 0, overdue: 0 };
try {
  approvalRecovery = agentApprovals.recoverInterrupted();
} catch (error) {
  logDataEvent({
    module: 'agents',
    file: 'approvals.recovery',
    event: 'startup_recovery_failed',
    reason: (error && error.code) || 'recovery_error',
    error,
    action: 'continuing',
    extra: { phase: 'approvals', errorName: (error && error.name) || null },
  });
  console.error(`[agents] 审批恢复失败，服务继续启动：code=${(error && error.code) || 'recovery_error'}`);
}
let agentQueue = { recovered: 0, concurrency: 0 };
try {
  agentQueue = agentRuntime.initializeTaskQueue();
} catch (error) {
  logDataEvent({
    module: 'agents',
    file: 'tasks.recovery',
    event: 'startup_recovery_failed',
    reason: (error && error.code) || 'recovery_error',
    error,
    action: 'continuing',
    extra: { phase: 'task_queue', errorName: (error && error.name) || null },
  });
  console.error(`[agents] 任务队列恢复失败，服务继续启动：code=${(error && error.code) || 'recovery_error'}`);
}

// 6D2A：同步启动扫描不确认含 PDF 的产物；这里显式 await 深校验后再确认。
// 未确认前交付状态仍非 ready，不会把未深校验的 PDF 当成可领取文件。
agentArtifactCommit.scanPendingCommitsVerified().then(summary => {
  if (summary && Array.isArray(summary.unverified) && summary.unverified.length) {
    logDataEvent({
      module: 'agents',
      file: 'artifacts.recovery',
      event: 'pending_pdf_unverified',
      reason: 'office_pdf_deep_verify_failed',
      action: 'kept_pending',
      extra: { count: summary.unverified.length },
    });
  }
}).catch(error => {
  logDataEvent({
    module: 'agents',
    file: 'artifacts.recovery',
    event: 'pending_pdf_verify_error',
    reason: (error && error.code) || 'recovery_error',
    action: 'kept_pending',
  });
});

console.log(
  `[agents] task queue concurrency=${agentQueue.concurrency} recovered=${agentQueue.recovered} ` +
    `approvalsInterrupted=${approvalRecovery.recovered} ` +
    `approvalsOverdue=${approvalRecovery.overdue}`
);

// 视频任务恢复：非终态任务重新入队，上传丢失的判失败，崩溃残留上传/工作目录按 TTL 清理。
// 与 Agent 恢复同口径：恢复失败只降级，不阻止服务启动。
let videoRecovery = { requeued: 0, failed: 0, removedUploads: 0, removedWorkDirs: 0, prunedAsks: 0, prunedSources: 0 };
try {
  videoRecovery = videoJobs.recover();
} catch (error) {
  logDataEvent({
    module: 'video',
    file: 'video.recovery',
    event: 'startup_recovery_failed',
    reason: (error && error.code) || 'recovery_error',
    error,
    action: 'continuing',
  });
  console.error(
    `[video] 任务恢复失败，服务继续启动：code=${(error && error.code) || 'recovery_error'}`
  );
}
console.log(
  `[video] requeued=${videoRecovery.requeued} failed=${videoRecovery.failed} ` +
    `removedUploads=${videoRecovery.removedUploads} removedWorkDirs=${videoRecovery.removedWorkDirs} ` +
    `prunedAsks=${videoRecovery.prunedAsks} prunedSources=${videoRecovery.prunedSources}`
);

const bindHost = process.env.BLUEBIRD_BIND_HOST === '127.0.0.1' ? '127.0.0.1' : '0.0.0.0';
let stopDiary = () => {};
const server = app.listen(PORT, bindHost, () => {
  // PORT 为 0 时由操作系统分配空闲端口，日志回显真实端口
  console.log(`Bluebird API running on port ${server.address().port}`);

  stopDiary = require('./memory-maintenance').start();
  server.once('close', stopDiary);

  // 已绑定微信账号时启动长轮询；测试可通过 BLUEBIRD_WECHAT_MONITOR=0 关闭。
  if (process.env.BLUEBIRD_WECHAT_MONITOR !== '0') {
    try {
      if (wechatChannelConfig.getConfig().account) {
        wechatMonitor.start();
        console.log('[wechat] monitor started');
      }
    } catch (error) {
      console.warn(`[wechat] monitor start skipped: ${(error && error.message) || error}`);
    }
  }
});

server.once('listening', () => {
  const retryDiary = () => {
    try { require('./diary-store').retryCleanup(); }
    catch { console.error('Diary cleanup queue unavailable'); }
  };
  retryDiary();
  const diaryTimer = setInterval(retryDiary, 3600000);
  diaryTimer.unref();
  server.once('close', () => clearInterval(diaryTimer));
});

// 通话实时识别：WebSocket 上行 PCM，桥接 DashScope 流式转写。
// 与 /call/asr 的整段上传并存，后者保留给旧客户端与降级路径。
const callStream = createCallStream({ server });

installShutdownHooks(server, {
  onShutdown: () => {
    stopDiary();
    callStream.close();
    proactiveReminders.stop();
    wechatMonitor.stop();
    // 运行中的视频任务回退为 queued，下次启动重跑；不在这里判取消
    videoJobs.shutdown();
    // 阶段 6B+2：取消未完成的分页预览准备并清掉租约定时器。
    pagePreviewService.getSharedPagePreviewService().shutdown();
    monitoring.shutdownMonitoring();
  },
});

// P1-7：进程级兜底。只把"静默退出"变成"留栈 + 结构化事件 + 优雅退出(1)"，
// 绝不吞异常、绝不继续运行——带病存活比退出更危险。
let processFailureHandled = false;
function installProcessFailureGuards() {
  const handleFatal = (kind, error) => {
    if (processFailureHandled) return;
    processFailureHandled = true;
    const stack = error && error.stack ? error.stack : String(error);
    console.error(`[process] ${kind}: ${stack}`);
    logDataEvent({
      module: 'process',
      file: kind,
      event: 'process_failure',
      level: 'error',
      reason: (error && error.code) || kind,
      error,
      action: 'graceful_exit',
      extra: { kind },
    });
    try {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    } catch (_) {
      /* ignore */
    }
    const hardStop = setTimeout(() => process.exit(1), 3000);
    if (hardStop.unref) hardStop.unref();
    try {
      server.close(() => {
        clearTimeout(hardStop);
        process.exit(1);
      });
    } catch (_) {
      clearTimeout(hardStop);
      process.exit(1);
    }
  };
  process.on('unhandledRejection', reason => handleFatal('unhandledRejection', reason));
  process.on('uncaughtException', error => handleFatal('uncaughtException', error));
}
installProcessFailureGuards();

// 导出 app 与 server 实例：测试可用 PORT=0 拿到系统分配的空闲端口，
// 避免固定端口被占用时误连到别的服务（会读写对方的真实数据目录）。
// buildTimeGapContext / gapSemanticLabel 导出仅供时间间隔测试断言，运行行为不变。
module.exports = { app, server, buildTimeGapContext, gapSemanticLabel };
