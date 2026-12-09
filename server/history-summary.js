'use strict';

/**
 * 云岫 Bluebird — 历史滚动摘要（history-summary.js）
 *
 * 为什么需要它：sessions 只保留最近 1000 条消息，超出的消息会被裁掉。
 * 一旦裁掉，Context Runtime 的 summaryInput 就再也看不到它们，用户早期
 * 说过的偏好/决策会真正丢失。
 *
 * 本模块在每轮聊天落盘之后，把「近期窗口之外」的旧消息（含刚被裁剪的
 * 消息）复用 context/summary 的抽取式摘要压成一份持久化滚动摘要，
 * 供后续轮次由 engine 注入。
 *
 * 边界：
 * - 只压缩，不删除任何原始消息；
 * - 摘要只引用原始消息里的原话，不是指令，也不改写/推断；
 * - 存储损坏时按「无滚动摘要」降级，不抛、不覆盖原文件；
 * - 覆盖 id 有上限，超出后淘汰最早的记录（对应内容已进入摘要文本）。
 */
const fs = require('fs');
const path = require('path');

const { DATA_DIR } = require('./data-dir');
const { writeFileAtomicSync } = require('./atomic-write');
const { estimateTokens, truncateToTokenBudget } = require('./text-utils');
const { config: defaultConfig } = require('./context/config');
const { buildHistorySummary } = require('./context/summary');

const STORE_FILE = path.join(DATA_DIR, 'history-summaries.json');
const STORE_VERSION = 1;
// coveredIds 只用于去重，不需要永久保留：2000 条已远超实际保留窗口。
const MAX_COVERED_IDS = 2000;
// 与 context/summary.js 的输出头保持一致，合并多批摘要时去掉重复头。
const SUMMARY_HEADER_PREFIX = '【较早对话摘要';

let cache = null;
let cacheCorrupted = false;

function emptyStore() {
  return { version: STORE_VERSION, sessions: {} };
}

function loadStore() {
  if (cache) return cache;

  cache = emptyStore();
  let raw = null;

  try {
    raw = fs.readFileSync(STORE_FILE, 'utf8');
  } catch (error) {
    if (error && error.code !== 'ENOENT') cacheCorrupted = true;
    return cache;
  }

  try {
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      !parsed.sessions ||
      typeof parsed.sessions !== 'object' ||
      Array.isArray(parsed.sessions)
    ) {
      throw new Error('invalid_shape');
    }

    for (const [sessionId, entry] of Object.entries(parsed.sessions)) {
      if (!sessionId || !entry || typeof entry !== 'object') continue;
      cache.sessions[sessionId] = {
        text: typeof entry.text === 'string' ? entry.text : '',
        coveredIds: Array.isArray(entry.coveredIds)
          ? entry.coveredIds
              .filter(id => typeof id === 'string' && id)
              .slice(-MAX_COVERED_IDS)
          : [],
        updatedAt: typeof entry.updatedAt === 'string' ? entry.updatedAt : null,
      };
    }
  } catch (error) {
    // 损坏隔离：保留原文件等待人工处理，本进程按无摘要降级且拒绝写入。
    cacheCorrupted = true;
    cache = emptyStore();
    console.error(
      `[history-summary] 摘要文件不可用，按无滚动摘要继续且拒绝写入：${
        error && error.message ? error.message : error
      }`
    );
  }

  return cache;
}

function getSummary(sessionId) {
  const empty = { text: '', coveredIds: [], updatedAt: null };
  if (typeof sessionId !== 'string' || !sessionId) return empty;

  const entry = loadStore().sessions[sessionId];
  if (!entry) return empty;

  return {
    text: entry.text,
    coveredIds: entry.coveredIds.slice(),
    updatedAt: entry.updatedAt,
  };
}

function saveSummary(sessionId, { text = '', coveredIds = [] } = {}) {
  if (typeof sessionId !== 'string' || !sessionId) {
    throw new Error('sessionId required');
  }

  const state = loadStore();

  if (cacheCorrupted) {
    throw new Error('history-summaries.json 不可用，拒绝覆盖');
  }

  state.sessions[sessionId] = {
    text: String(text || ''),
    coveredIds: (Array.isArray(coveredIds) ? coveredIds : [])
      .filter(id => typeof id === 'string' && id)
      .slice(-MAX_COVERED_IDS),
    updatedAt: new Date().toISOString(),
  };

  fs.mkdirSync(DATA_DIR, { recursive: true });
  writeFileAtomicSync(STORE_FILE, JSON.stringify(state, null, 2));
}

// 合并两段摘要文本：后一段的重复标题行去掉，避免每轮都出现一份新表头。
function mergeSummaryText(base, addition) {
  const left = typeof base === 'string' ? base.trim() : '';
  const right = typeof addition === 'string' ? addition.trim() : '';
  if (!left) return right;
  if (!right) return left;

  const lines = right.split('\n');
  if (lines.length && lines[0].startsWith(SUMMARY_HEADER_PREFIX)) lines.shift();

  const body = lines.join('\n').trim();
  return body ? `${left}\n${body}` : left;
}

function storedMessageTokens(message, config) {
  const guard = (config && config.inputGuard) || defaultConfig.inputGuard;
  const perImageTokens = Number.isFinite(guard.perImageTokens)
    ? guard.perImageTokens
    : 1024;
  const overheadTokens = Number.isFinite(guard.perMessageOverheadTokens)
    ? guard.perMessageOverheadTokens
    : 4;
  const content =
    message && typeof message.content === 'string' ? message.content : '';
  const imageCount =
    message && Array.isArray(message.attachments) ? message.attachments.length : 0;
  return estimateTokens(content) + imageCount * perImageTokens + overheadTokens;
}

// 与 selectHistory 同一口径：从最新往回装，至少保留 minRecentMessages 条，
// 超出 recentBudgetTokens 的位置就是滚动摘要的起点（不包含该条）。
function recentCutoffIndex(messages, config) {
  const history = (config && config.history) || defaultConfig.history;
  const budget = Number.isFinite(history.recentBudgetTokens)
    ? history.recentBudgetTokens
    : 4000;
  const minRecent = Number.isFinite(history.minRecentMessages)
    ? history.minRecentMessages
    : 4;

  let used = 0;
  let count = 0;

  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const mustKeep = count < minRecent;
    const cost = storedMessageTokens(messages[i], config);

    if (!mustKeep && used + cost > budget) return i + 1;

    used += cost;
    count += 1;
  }

  return 0;
}

// 超长时从最早的内容行开始丢弃，保留表头与最新摘要（渐进压缩的方向）。
function trimToBudget(text, maxTokens) {
  const limit =
    Number.isFinite(maxTokens) && maxTokens > 0 ? Math.floor(maxTokens) : 0;
  if (!text || limit <= 0) return '';
  if (estimateTokens(text) <= limit) return text;

  const lines = text.split('\n');
  const header =
    lines.length && lines[0].startsWith(SUMMARY_HEADER_PREFIX) ? lines.shift() : '';
  let dropped = 0;

  const compose = () => {
    const parts = [];
    if (header) parts.push(header);
    if (dropped > 0) parts.push('（更早的摘要因长度上限已省略）');
    parts.push(...lines);
    return parts.join('\n');
  };

  while (lines.length && estimateTokens(compose()) > limit) {
    lines.shift();
    dropped += 1;
  }

  return truncateToTokenBudget(compose(), limit);
}

/**
 * 生成下一版滚动摘要（纯计算，不写盘）。
 * 返回 { text, coveredIds, added, sources }：
 * - added 为本轮新纳入压缩的消息数（0 表示无需写盘）；
 * - sources 为本批抽取到摘要条目的数量（仅用于日志）。
 */
function buildRollingSummary({
  sessionId,
  messages = [],
  trimmedMessages = [],
  config = defaultConfig,
} = {}) {
  const existing = getSummary(sessionId);
  const covered = new Set(existing.coveredIds);
  const cutoff = recentCutoffIndex(messages, config);

  const fresh = [];
  const seen = new Set();

  const push = message => {
    if (!message || typeof message !== 'object') return;
    const id = typeof message.id === 'string' ? message.id : '';
    if (!id || covered.has(id) || seen.has(id)) return;
    seen.add(id);
    fresh.push(message);
  };

  // 先放已从存储裁掉的消息（更早），再放当前存储里近期窗口之外的消息。
  for (const message of trimmedMessages) push(message);
  for (let i = 0; i < cutoff; i += 1) push(messages[i]);

  if (!fresh.length) {
    return {
      text: existing.text,
      coveredIds: existing.coveredIds,
      added: 0,
      sources: 0,
    };
  }

  const built = buildHistorySummary(fresh, { config });
  const merged = mergeSummaryText(existing.text, built.rendered);
  const historyConfig = config.history || defaultConfig.history;
  const summaryBudget = Number.isFinite(historyConfig.summaryBudgetTokens)
    ? historyConfig.summaryBudgetTokens
    : defaultConfig.history.summaryBudgetTokens;
  const text = trimToBudget(merged, summaryBudget * 2);
  const coveredIds = existing.coveredIds
    .concat(fresh.map(message => message.id))
    .slice(-MAX_COVERED_IDS);

  return {
    text,
    coveredIds,
    added: fresh.length,
    sources: built.count || 0,
  };
}

// 测试用：丢弃进程内缓存，让下一次读取重新走磁盘。
function resetCacheForTests() {
  cache = null;
  cacheCorrupted = false;
}

module.exports = {
  STORE_FILE,
  MAX_COVERED_IDS,
  getSummary,
  saveSummary,
  buildRollingSummary,
  mergeSummaryText,
  resetCacheForTests,
};
