'use strict';

const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');
const { DATA_DIR } = require('./data-dir');
const { writeFileAtomicSync } = require('./atomic-write');
const sessions = require('./sessions');
const memory = require('./memory');
const { getInstanceUserId } = require('./user-scope');
const { isSensitive } = require('./memory-ranking');
const { detectExplicitMemoryIntent, hasHedge } = require('./memory-evidence');

const hour = 3600000;
const day = 24 * hour;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const owner = getInstanceUserId();
const file = path.join(DATA_DIR, 'memory-maintenance-' + hash(owner) + '.json');

// At local 04:00 the preceding calendar day is closed. Never infer an event
// timestamp from the statement date. No network calls or assistant assertions.
function cutoff(now) {
  return Math.floor((now + 4 * hour) / day) * day - 8 * hour;
}

function screenedText(message) {
  if (message.role !== 'user' || typeof message.content !== 'string') return null;
  const text = message.content.trim();
  if (!text || text.length > 300 || isSensitive(text) ||
      /token|密钥|令牌|密码|账号|@|https?:|[a-z0-9_-]{24}|(?:不想|不要|别|无需|不用|禁止|不能|不许|请勿).{0,10}(?:记|存|录|写入)|忘掉|忘记|删除|撤回|凭证|password|cookie|授权码|隐私|保密|[?？\n]/i.test(text)) return null;
  // Normalize only for screening. Never store the normalized text as a quote.
  const compact = text.normalize('NFKC').replace(/[\p{Z}\p{P}\p{Cf}\s]/gu, '');
  if (isSensitive(compact) ||
      /医院|诊所|病|症|癌|疾|药|醫|藥|就诊|确诊|过敏|体检|检查报告|手术|健康|血压|血糖|疼|痛|抑郁|焦虑|发烧|发热|怀孕|孕期|心理|治疗|复诊|感染|阳性|处方|门诊|住院|核磁|化疗|骨折|失眠|咳嗽|医保|疫苗|糖尿|hiv|diagnos|medical|hospital|allerg|diabet/i.test(compact) ||
      /地址|住址|住在|家在|定位|坐标|经度|纬度|北纬|东经|南纬|西经|经纬|小区|公寓|单元|街道|门牌|楼栋|弄堂|街|巷|路口|大道|村|宿舍|[路弄楼栋层室区镇][零一二三四五六七八九十百千\d]|[零一二三四五六七八九十百千\d][栋室楼层]|gps|latitude|longitude|address/i.test(compact) ||
      /生日|生辰|出生|诞辰|生于|寿辰|生的|证件|证号|证书编号|护照|身份证|身分證|驾照|驾驶证|通行证|社保|学号|军官证|居住证|签证|户口|户籍|passport|birthday|birthdate|dateofbirth/i.test(compact) ||
      /\d{5}|[a-z]{1,3}\d{4}|token|password|cookie|密钥|令牌|授权码|不要记录|别记录/i.test(compact) ||
      /[-+]?\d{1,3}[.]\d{3,}/.test(text.normalize('NFKC'))) return null;
  return text;
}

function extract(message) {
  const text = screenedText(message);
  if (!text) return null;
  const explicit = detectExplicitMemoryIntent(text);
  const summary = explicit ? text.replace(/^(请)?(记住|记下|记一下)[，,:： ]*/, '') : text;
  const stable = explicit && !hasHedge(text) &&
    /^我(?:一直|平时|通常)?(?:喜欢|偏好|习惯|不喜欢)[^，。！？；]{1,50}[。！]?$/.test(summary) &&
    !/最近|临时|这几天|今天|目前|暂时|有时|如果/.test(summary);
  const event = /^(?:我|我们)?(?:今天|昨天|明天|过几天|下个?月|下周|\d{1,4}[年月日号]|决定|已经|刚刚|刚才|打算|计划|完成了|参加了)/.test(text);
  if (!summary || (!explicit && !event)) return null;
  return { text: summary, preference: stable };
}

function readState(end) {
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (state.version !== 1 || !Number.isFinite(state.start) ||
        !Array.isArray(state.done) || !Number.isFinite(state.end)) throw new Error('bad checkpoint');
    return state;
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    // First run covers only the last closed day, not the whole chat archive.
    return { version: 1, start: end - day, end: 0, done: [] };
  }
}

async function nominate(message, sessionId, text) {
  const known = memory.getMemoriesForUser(owner, { includePending: true, includeArchived: true });
  // Never evict existing memories to make room for a nightly suggestion.
  if (known.length >= 99 || known.filter(m => m.status === 'pending').length >= 19 ||
      known.some(m => m.content === text || m.contributions?.some(c =>
        c.sessionId === sessionId && c.messageId === message.id))) return false;
  const result = await memory.applyCandidate({
    content: text, type: 'preference', confidence: 0.8,
    keywords: [text.replace(/^我(?:一直|平时|通常)?(?:喜欢|偏好|习惯|不喜欢)/, '').slice(0, 16)], sourceQuote: text, observedAt: message.createdAt,
    requiresConfirmation: true, confirmationReason: 'diary_preference',
  }, {
    sessionId, messageId: message.id, userId: owner, userText: message.content,
    sourceType: 'user', requireUserGrounding: true, actor: 'diary',
    sourceStillPresent: () => Boolean(sessions.getSessionForUser(sessionId, owner) &&
      sessions.getMessages(sessionId).some(m => m.id === message.id &&
        m.role === 'user' && m.content === message.content && m.createdAt === message.createdAt)),
  });
  return result.status === 'pending';
}

async function run(end) {
  const state = readState(end);
  if (state.end >= end) return { skipped: true };
  const done = new Set(state.done);

  const stats = { written: 0, pending: 0, failed: 0 };
  const save = () => writeFileAtomicSync(file, JSON.stringify(state));
  fs.mkdirSync(DATA_DIR, { recursive: true });
  save();
  for (const { id: sessionId } of sessions.listSessions(owner)) {
    await new Promise(resolve => setImmediate(resolve));
    if (!sessions.getSessionForUser(sessionId, owner)) continue;
    const messages = sessions.getMessages(sessionId);
    for (const m of messages) {
      const at = Date.parse(m.createdAt);
      if (m.role !== 'user' || !m.id || !Number.isFinite(at) || at < state.start || at >= end) continue;
      const key = hash([sessionId, m.id, m.createdAt, m.content]);

      if (done.has(key)) continue;
      const entry = extract(m);
      if (!entry) continue;
      try {
        const saved = sessions.diary.put({ userId: owner, sessionId, messageId: m.id, expectedSource: m, text: entry.text });
        if (entry.preference && await nominate(m, sessionId, entry.text)) stats.pending++;
        if (!saved.existing) stats.written++;
        done.add(key);
        if (done.size % 16 === 0) {
          state.done = [...done];
          save();
        }
        await new Promise(resolve => setImmediate(resolve));
      } catch {
        stats.failed++;
      }
    }
  }
  state.done = stats.failed ? [...done] : [];
  if (!stats.failed) state.start = end;
  state.stats = stats;
  if (!stats.failed) state.end = end;
  save();
  return stats;
}

let running;
function runDaily(now = Date.now()) {
  if (!memory.MEMORY_ENABLED) return Promise.resolve({ skipped: true });
  if (!running) running = run(cutoff(now)).finally(() => { running = null; });
  return running;
}

function start() {
  if (!memory.MEMORY_ENABLED) return () => {};
  let timer;
  let stopped = false;
  const tick = async () => {
    let retry = true;
    try {
      try { await require('./diary-pending-cleanup').retry(); }
      catch { console.error('Diary pending cleanup unavailable'); }
      const stats = await runDaily();
      retry = Boolean(stats.failed);
      if (!stats.skipped) console.log('[diary] daily counts', stats);
    } catch {
      console.error('[diary] maintenance failed');
    }
    if (stopped) return;
    const now = Date.now();
    timer = setTimeout(tick, retry ? hour : cutoff(now) + day + 4 * hour - now);
    timer.unref();
  };
  void tick();
  return () => { stopped = true; clearTimeout(timer); };
}

function latestRun(userId) {
  if (userId !== owner) return null;
  const { end, stats } = readState(cutoff(Date.now()));
  if (!stats) return null;
  const { written, pending, failed } = stats;
  if (![written, pending, failed].every(Number.isSafeInteger)) return null;
  return { through: end ? new Date(end - 1 + 8 * hour).toISOString().slice(0, 10) : null,
    written, pending, failed };
}

module.exports = { screenedText, latestRun, runDaily, start, extract, cutoff };
