'use strict';

/**
 * 通话台账（P3）：记录每次通话的起止时间、已播报的任务、已经提示过的结果。
 *
 * 为什么单独一份文件，而不是写进会话或任务：
 * - `/call/end` 要「记录结束时间」，`/call/pending` 要回答「通话以来完成、但你还没
 *   听到的结果有几个」——这两个信息必须跨进程重启仍在；
 * - 结果本身已经由 result-delivery 写进会话，再写一次会让同一条结果出现两遍；
 * - 任务存储结构（TASK_FIELDS / 状态词）不许改，所以任务在这里只读，不落任何状态。
 *
 * 文件里只有 taskId 数组和时间戳，没有消息正文；只保留最近 40 次通话。
 */

const fs = require('fs');
const path = require('path');

const { writeFileAtomicSync } = require('./atomic-write');
const { DATA_DIR } = require('./data-dir');
const { isTerminalStatus } = require('./call-prompt');

const SCHEMA_VERSION = 1;
const MAX_CALLS = 40;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ITEMS = 10;
const SUMMARY_MAX_CHARS = 120;
const MAX_ANNOUNCED = 50;

function toIso(value) {
  const ms = value instanceof Date ? value.getTime() : Number(value);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return new Date(ms).toISOString();
}

function msOf(value) {
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) ? parsed : 0;
}

// 任务「什么时候完成的」：终态写入 completedAt；个别路径只更新 updatedAt。
function finishedAtMs(task) {
  return msOf(task && (task.completedAt || task.updatedAt || task.createdAt));
}

function truncate(text, max) {
  const chars = Array.from(String(text || '').trim());
  if (chars.length <= max) return chars.join('');
  return `${chars.slice(0, max).join('')}…`;
}

function emptyState() {
  return { version: SCHEMA_VERSION, calls: {} };
}

function normalizeState(raw) {
  if (!raw || typeof raw !== 'object') return emptyState();
  if (raw.version !== SCHEMA_VERSION) return emptyState();
  const calls = raw.calls && typeof raw.calls === 'object' ? raw.calls : {};
  const clean = {};
  for (const [callId, record] of Object.entries(calls)) {
    if (!record || typeof record !== 'object') continue;
    if (typeof record.sessionId !== 'string' || !record.sessionId) continue;
    if (!Number.isFinite(msOf(record.startedAt))) continue;
    clean[String(callId)] = {
      callId: String(callId),
      sessionId: record.sessionId,
      startedAt: record.startedAt,
      endedAt: typeof record.endedAt === 'string' ? record.endedAt : null,
      announced: Array.isArray(record.announced)
        ? record.announced.filter(id => typeof id === 'string').slice(0, MAX_ANNOUNCED)
        : [],
      promptedUntilAt:
        typeof record.promptedUntilAt === 'string' ? record.promptedUntilAt : null,
    };
  }
  return { version: SCHEMA_VERSION, calls: clean };
}

function createCallLedger({ file, now = () => Date.now(), maxCalls = MAX_CALLS } = {}) {
  const storageFile = file || path.join(DATA_DIR, 'call-ledger.json');
  let cache = null;

  function load() {
    if (cache) return cache;
    try {
      cache = normalizeState(JSON.parse(fs.readFileSync(storageFile, 'utf8')));
    } catch (_) {
      // 文件不存在 / 损坏 / 半截 JSON：从空台账开始，绝不让通话接口因此 500。
      cache = emptyState();
    }
    return cache;
  }

  function save(state) {
    // 过期与超量记录在写盘前剪掉，文件不会无限增长。
    const horizon = now() - MAX_AGE_MS;
    const records = Object.values(state.calls).filter(
      record => msOf(record.startedAt) >= horizon
    );
    records.sort((a, b) => msOf(b.startedAt) - msOf(a.startedAt));
    const kept = {};
    for (const record of records.slice(0, maxCalls)) kept[record.callId] = record;
    state.calls = kept;

    const dir = path.dirname(storageFile);
    try {
      fs.mkdirSync(dir, { recursive: true });
      writeFileAtomicSync(storageFile, JSON.stringify(state, null, 2));
    } catch (error) {
      // 台账写不进去只影响「下次进入对话页的提示」，不能影响通话本身。
      console.warn(`[call-ledger] save failed: ${error.message}`);
    }
  }

  function latestForSession(state, sessionId) {
    let found = null;
    for (const record of Object.values(state.calls)) {
      if (record.sessionId !== sessionId) continue;
      if (!found || msOf(record.startedAt) >= msOf(found.startedAt)) found = record;
    }
    return found;
  }

  /**
   * 开始（或延续）一次通话。同一 callId 重复调用只保留最早的 startedAt，
   * 这样一轮通话里多次 /call/turn 不会把起点往后推，也不会把前面完成的任务漏掉。
   */
  function touch({ sessionId, callId, at = now() }) {
    const state = load();
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!sid) return null;
    const cid = String(callId || `call_${at}`).slice(0, 120);

    const existing = state.calls[cid];
    if (existing) {
      if (existing.sessionId !== sid) return existing; // callId 撞车：不跨会话改名
      return existing;
    }

    const record = {
      callId: cid,
      sessionId: sid,
      startedAt: toIso(at) || new Date().toISOString(),
      endedAt: null,
      announced: [],
      promptedUntilAt: null,
    };
    state.calls[cid] = record;
    save(state);
    return record;
  }

  /** 记录这轮通话里已经播报过的任务，避免下次进入时重复提示。 */
  function markAnnounced({ sessionId, callId, taskIds = [] }) {
    const ids = (Array.isArray(taskIds) ? taskIds : [])
      .filter(id => typeof id === 'string' && id.trim())
      .slice(0, MAX_ANNOUNCED);
    if (!ids.length) return null;

    const state = load();
    const record =
      (callId && state.calls[String(callId)]) || latestForSession(state, sessionId);
    if (!record || record.sessionId !== sessionId) return null;

    const merged = new Set(record.announced);
    let changed = false;
    for (const id of ids) {
      if (merged.has(id)) continue;
      merged.add(id);
      changed = true;
    }
    if (!changed) return record;

    record.announced = [...merged].slice(-MAX_ANNOUNCED);
    save(state);
    return record;
  }

  /**
   * 算「这个会话在最近一次通话以来完成、且没在通话里播报过」的结果。
   * 上限按「完成时间 ≥ 通话开始」判断，不设上界：挂断后才完成的任务同样要提示。
   */
  function pickPending(state, sessionId, tasks = []) {
    const record = latestForSession(state, sessionId);
    if (!record) return { record: null, items: [], count: 0 };

    const startedAt = msOf(record.startedAt);
    const announced = new Set(record.announced);
    const promptedUntil = msOf(record.promptedUntilAt);

    const matched = (Array.isArray(tasks) ? tasks : []).filter(task => {
      if (!task || !task.taskId) return false;
      if (task.parentSessionId !== sessionId) return false;
      if (!isTerminalStatus(task.status)) return false;
      if (announced.has(task.taskId)) return false;
      const finished = finishedAtMs(task);
      if (!finished || finished < startedAt) return false;
      // 已经提示过的那一段不再重复；之后新完成的仍然算。
      if (promptedUntil && finished <= promptedUntil) return false;
      return true;
    });

    matched.sort((a, b) => finishedAtMs(a) - finishedAtMs(b));
    const items = matched.slice(0, MAX_ITEMS).map(task => ({
      taskId: task.taskId,
      status: task.status,
      summary: truncate(
        (task.result && task.result.summary) || task.goal || task.errorCode || '',
        SUMMARY_MAX_CHARS
      ),
      finishedAt: toIso(finishedAtMs(task)),
    }));

    return { record, items, count: matched.length, finishedAtMs: matched.map(finishedAtMs) };
  }

  function pending({ sessionId, tasks = [] }) {
    const state = load();
    const { record, items, count, finishedAtMs: times = [] } = pickPending(
      state,
      sessionId,
      tasks
    );
    if (!record) return { callId: null, count: 0, items: [], startedAt: null, endedAt: null };
    return {
      callId: record.callId,
      count,
      items,
      startedAt: record.startedAt,
      endedAt: record.endedAt,
      // 内部字段：ack 用它把「已提示到哪」钉住；不对外暴露 JSON 之外的形状。
      lastFinishedAtMs: times.length ? times[times.length - 1] : 0,
    };
  }

  /** 结束通话：记结束时间，回一份当时还欠着的播报条数。不取消任何任务。 */
  function end({ sessionId, callId, at = now(), tasks = [] }) {
    const state = load();
    // 带了 callId 就只认这一次通话：拿旧 callId 来结束，绝不能把最新那通电话记成已结束。
    // 没带 callId（老客户端）才回落到本会话最近一次通话。
    const record = callId
      ? state.calls[String(callId)] || null
      : latestForSession(state, sessionId);
    if (!record) return { callId: null, endedAt: null, pendingResults: 0 };
    if (record.sessionId !== sessionId) return { callId: null, endedAt: null, pendingResults: 0 };

    const offline = pickPending(state, sessionId, tasks);
    const endedAt = toIso(at) || new Date().toISOString();
    record.endedAt = endedAt;
    save(state);

    return {
      callId: record.callId,
      startedAt: record.startedAt,
      endedAt,
      durationMs: Math.max(0, msOf(endedAt) - msOf(record.startedAt)),
      // 挂断那一刻还没播出去的结果，就是下次进入对话页要提示的那批（之后完成的另算）。
      pendingResults: offline.count,
    };
  }

  /**
   * 标记「已提示到某个时间点」，下次进入不会为同一条结果再弹一次。
   * 只接受本次 pending 算出来的最晚完成时间，避免客户端乱传把后面的结果吞掉。
   */
  function ack({ sessionId, callId, until = 0 }) {
    const state = load();
    const record = callId
      ? state.calls[String(callId)] || null
      : latestForSession(state, sessionId);
    if (!record || record.sessionId !== sessionId) return null;

    const stamp = toIso(until);
    if (!stamp) return record;
    if (msOf(record.promptedUntilAt) >= msOf(stamp)) return record;

    record.promptedUntilAt = stamp;
    save(state);
    return record;
  }

  function reset() {
    cache = null;
  }

  return { touch, markAnnounced, pending, end, ack, reset, storageFile };
}

const defaultLedger = createCallLedger();

module.exports = {
  createCallLedger,
  defaultLedger,
  ...defaultLedger,
  SCHEMA_VERSION,
  MAX_CALLS,
  MAX_ITEMS,
  SUMMARY_MAX_CHARS,
};
