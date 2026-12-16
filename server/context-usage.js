/**
 * 云岫 Bluebird — 会话上下文用量快照（context-usage.js）
 *
 * 桌面输入卡的「上下文用量」面板必须读真实数据，而不是演示常量：
 * - 每轮 /chat 上下文构建成功后，把 input-guard 的 measurement 落成一份快照；
 * - 快照按会话保存，附带用户选择的上下文上限（只作窗口上限，不篡改模型声明）；
 * - 读盘/写盘失败绝不阻断聊天：记录失败只告警，读取失败按无快照处理。
 *
 * 计量口径与 input-guard 一致：token 全部是估算值（heuristic-cjk-ascii-v1），
 * 面板上的「已使用」= 本轮估算输入 + 工具预留，不冒充 Provider 的真实 usage。
 */
const fs = require('fs');
const path = require('path');

const { DATA_DIR } = require('./data-dir');
const { writeFileAtomicSync } = require('./atomic-write');

const STORE_FILE = path.join(DATA_DIR, 'context-usage.json');
const STORE_VERSION = 1;
// 会话上限与 sessions.js 一致：只留最近活跃的若干条，避免文件无限增长。
const MAX_SESSIONS = 300;
const MIN_LIMIT_TOKENS = 1024;
const MAX_LIMIT_TOKENS = 8_000_000;

let store = null;

function nowIso() {
  return new Date().toISOString();
}

function emptyStore() {
  return { version: STORE_VERSION, sessions: {} };
}

function toPositiveInt(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
}

function sanitizeCategories(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    system: toPositiveInt(source.system),
    tools: toPositiveInt(source.tools),
    conversation: toPositiveInt(source.conversation),
    connectors: toPositiveInt(source.connectors),
    skills: toPositiveInt(source.skills),
  };
}

function sanitizeSnapshot(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const window = raw.window && typeof raw.window === 'object' ? raw.window : {};
  return {
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : nowIso(),
    providerId: typeof raw.providerId === 'string' ? raw.providerId : null,
    modelId: typeof raw.modelId === 'string' ? raw.modelId : null,
    declaredWindow: toPositiveInt(raw.declaredWindow) || null,
    limitTokens: toPositiveInt(raw.limitTokens) || null,
    window: {
      tokens: toPositiveInt(window.tokens),
      source: typeof window.source === 'string' ? window.source : null,
      verified: window.verified === true,
    },
    usedTokens: toPositiveInt(raw.usedTokens),
    reservedTokens: toPositiveInt(raw.reservedTokens),
    categories: sanitizeCategories(raw.categories),
    estimator: typeof raw.estimator === 'string' ? raw.estimator : null,
  };
}

function loadStore() {
  if (store) return store;

  store = emptyStore();
  try {
    if (!fs.existsSync(STORE_FILE)) return store;
    const parsed = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
    const sessions = parsed && parsed.sessions && typeof parsed.sessions === 'object'
      ? parsed.sessions
      : {};
    for (const [sessionId, snapshot] of Object.entries(sessions)) {
      const clean = sanitizeSnapshot(snapshot);
      if (sessionId && clean) store.sessions[sessionId] = clean;
    }
  } catch (error) {
    console.warn(`[context-usage] 读取快照失败：${error && error.message}`);
    store = emptyStore();
  }
  return store;
}

function saveStore() {
  const current = loadStore();
  const keys = Object.keys(current.sessions);
  if (keys.length > MAX_SESSIONS) {
    keys
      .sort((a, b) =>
        String(current.sessions[b].updatedAt || '').localeCompare(
          String(current.sessions[a].updatedAt || '')
        )
      )
      .slice(MAX_SESSIONS)
      .forEach(sessionId => {
        delete current.sessions[sessionId];
      });
  }

  try {
    writeFileAtomicSync(STORE_FILE, `${JSON.stringify(current, null, 2)}\n`);
  } catch (error) {
    // 快照只是可观测性数据：写失败不能把聊天打成 500。
    console.warn(`[context-usage] 写入快照失败：${error && error.message}`);
  }
}

/**
 * 把 input-guard 的 measurement 折算成「系统提示词 / 工具及子智能体 / 对话消息 /
 * 连接器及MCP / 技能」五类。
 *
 * - systemTokens 是全部 system 块合并后的估算，因此扣除技能、连接器、摘要/召回
 *   这些独立块后再归到「系统提示词」，避免重复计数；
 * - measurement.estimatedInputTokens 含 1.25 安全系数与校准系数，按比例分摊到
 *   输入类目，保证图例相加等于「已使用」；
 * - 工具预留在 input-guard 里属于 reserved，不在 estimatedInputTokens 内，
 *   这里单独计入并保持原值。
 */
function summarizeMeasurement(measurement) {
  const m = measurement && typeof measurement === 'object' ? measurement : {};
  const blockTokens = m.blockTokensByKind && typeof m.blockTokensByKind === 'object'
    ? m.blockTokensByKind
    : {};

  const skills = toPositiveInt(blockTokens.skills);
  const connectors = ['knowledge', 'memory', 'core_memory', 'core_rule'].reduce(
    (sum, kind) => sum + toPositiveInt(blockTokens[kind]),
    0
  );
  const conversationBlocks = ['summary', 'recalled'].reduce(
    (sum, kind) => sum + toPositiveInt(blockTokens[kind]),
    0
  );

  const systemTokens = toPositiveInt(m.systemTokens);
  const system = Math.max(0, systemTokens - skills - connectors - conversationBlocks);
  const conversationRaw =
    toPositiveInt(m.historyTokens) + toPositiveInt(m.currentTokens) + conversationBlocks;
  const inputRaw = system + conversationRaw + connectors + skills;
  const estimatedInputTokens = toPositiveInt(m.estimatedInputTokens);
  const scale = inputRaw > 0 && estimatedInputTokens > 0 ? estimatedInputTokens / inputRaw : 1;

  const categories = {
    system: Math.round(system * scale),
    tools: toPositiveInt(m.toolsReserveTokens),
    conversation: Math.round(conversationRaw * scale),
    connectors: Math.round(connectors * scale),
    skills: Math.round(skills * scale),
  };
  const usedTokens = estimatedInputTokens + categories.tools;
  const sum =
    categories.system +
    categories.tools +
    categories.conversation +
    categories.connectors +
    categories.skills;
  // 四舍五入误差落到最大的分类上，保证「图例相加 = 已使用」。
  if (sum !== usedTokens) {
    const largest = Object.keys(categories).reduce((best, key) =>
      categories[key] > categories[best] ? key : best
    );
    categories[largest] = Math.max(0, categories[largest] + (usedTokens - sum));
  }

  const window = m.window && typeof m.window === 'object' ? m.window : {};
  return {
    windowTokens: toPositiveInt(window.tokens),
    windowSource: typeof window.source === 'string' ? window.source : null,
    windowVerified: window.verified === true,
    usedTokens,
    reservedTokens: toPositiveInt(m.reservedTokens),
    categories,
  };
}

/** 每轮上下文构建成功后写入最新快照。 */
function recordMeasurement({
  sessionId,
  measurement,
  providerId = null,
  modelId = null,
  declaredWindow = null,
  limitTokens = null,
} = {}) {
  if (typeof sessionId !== 'string' || !sessionId) return null;

  const current = loadStore();
  const previous = current.sessions[sessionId] || null;
  const summary = summarizeMeasurement(measurement);
  const snapshot = {
    updatedAt: nowIso(),
    providerId: typeof providerId === 'string' ? providerId : (previous && previous.providerId) || null,
    modelId: typeof modelId === 'string' ? modelId : (previous && previous.modelId) || null,
    declaredWindow: toPositiveInt(declaredWindow) || (previous && previous.declaredWindow) || null,
    limitTokens: toPositiveInt(limitTokens) || null,
    window: {
      tokens: summary.windowTokens,
      source: summary.windowSource,
      verified: summary.windowVerified,
    },
    usedTokens: summary.usedTokens,
    reservedTokens: summary.reservedTokens,
    categories: summary.categories,
    estimator:
      measurement && typeof measurement.estimator === 'string' ? measurement.estimator : null,
  };

  current.sessions[sessionId] = snapshot;
  saveStore();
  return snapshot;
}

/** 读取最新快照；没有走过上下文构建的会话返回 null。 */
function getSnapshot(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return null;
  const current = loadStore();
  const entry = current.sessions[sessionId];
  // 只设置过上限、还没产生任何请求的会话没有 measurement，不当作快照返回。
  return entry && entry.estimator ? entry : null;
}

/** 会话级上下文上限（null = 不限制，按模型声明窗口）。 */
function getLimit(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return null;
  const entry = loadStore().sessions[sessionId];
  return entry && Number.isFinite(entry.limitTokens) && entry.limitTokens > 0
    ? entry.limitTokens
    : null;
}

/** 写入会话级上下文上限；null 表示清除上限。返回落盘后的值。 */
function setLimit(sessionId, tokens) {  if (typeof sessionId !== 'string' || !sessionId) return null;

  const current = loadStore();
  const previous = current.sessions[sessionId] || sanitizeSnapshot({});
  const nextValue = tokens === null || tokens === undefined ? null : toPositiveInt(tokens) || null;
  current.sessions[sessionId] = {
    ...previous,
    limitTokens: nextValue,
    updatedAt: nowIso(),
  };
  saveStore();
  return nextValue;
}

/** 会话删除时清掉对应快照，避免留下孤儿条目。 */
function clearSession(sessionId) {
  if (typeof sessionId !== 'string' || !sessionId) return;
  const current = loadStore();
  if (!current.sessions[sessionId]) return;
  delete current.sessions[sessionId];
  saveStore();
}

module.exports = {
  STORE_FILE,
  MIN_LIMIT_TOKENS,
  MAX_LIMIT_TOKENS,
  summarizeMeasurement,
  recordMeasurement,
  getSnapshot,
  getLimit,
  setLimit,
  clearSession,
};
