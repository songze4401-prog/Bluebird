'use strict';

const fs = require('fs');
const path = require('path');
const { createHash } = require('crypto');
const { DATA_DIR } = require('./data-dir');
const { writeFileAtomicSync } = require('./atomic-write');
const sessions = require('./sessions');
const memory = require('./memory');
const { getInstanceUserId } = require('./user-scope');
const { screenedText, assertion, canonical } = require('./memory-assertion');
const { govern } = require('./memory-governance');
const { detectExplicitMemoryIntent } = require('./memory-evidence');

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

function extract(message) {
  const text = screenedText(message);
  if (!text) return null;
  const explicit = detectExplicitMemoryIntent(text);
  const summary = explicit ? text.replace(/^(请)?(记住|记下|记一下)[，,:： ]*/, '') : text;
  const claim = assertion(text);
  const stable = claim?.type === 'preference';
  const event = /^(?:我|我们)?(?:今天|昨天|明天|过几天|下个?月|下周|\d{1,4}[年月日号]|决定|已经|刚刚|刚才|打算|计划|完成了|参加了)/.test(text);
  if (!summary || (!explicit && !event && !claim && !/^(?:我)?(?:最近在准备|正在准备|刚换了|换了|我服务器|我的服务器)/.test(text))) return null;
  return { text: claim?.text || summary, preference: stable, claim };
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

async function nominate(message, sessionId, claim) {
  const { text, type, explicit } = claim;
  const known = memory.getMemoriesForUser(owner, { includePending: true, includeArchived: true });
  // Never evict existing memories to make room for a nightly suggestion.
  if (known.length >= 99 || known.filter(m => m.status === 'pending').length >= 19 ||
      known.some(m => (m.status !== 'pending' && m.lastDecision?.reason !== 'duplicate_observation' && canonical(m.content) === canonical(text)) || m.contributions?.some(c =>
        c.sessionId === sessionId && c.messageId === message.id))) return false;
  const result = await memory.applyCandidate({
    content: text, type, confidence: 0.9,
    keywords: [text.replace(/^我(?:一直|平时|通常)?(?:喜欢|偏好|习惯|不喜欢)/, '').slice(0, 16)], sourceQuote: text, observedAt: message.createdAt,
    requiresConfirmation: !explicit, confirmationReason: explicit ? null : 'diary_preference',
  }, {
    sessionId, messageId: message.id, userId: owner, userText: message.content,
    sourceType: 'user', requireUserGrounding: true, actor: 'diary', requireMutationConfirmation: true,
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
        if (entry.claim && await nominate(m, sessionId, entry.claim)) stats.pending++;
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
  try {
    await govern(owner, end);
  } catch {
    stats.failed++;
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
