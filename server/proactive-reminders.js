/* global __dirname */
// 定时主动提醒：存储 + 调度。到点生成消息的逻辑由外部 fireHandler 注入，
// 本模块只负责"什么时候触发"和"可靠落盘"，不碰模型调用。
//
// 安全边界：
//   - 待发上限 50 条，超了明确拒绝，不静默丢
//   - 只接受未来 1 秒 ~ 30 天内的触发时间（“2:45 提醒我”这种只剩几十秒的也要能设）
//   - 错过触发超过 5 分钟不再补发（进程休眠/重启恢复时过期直接取消）
//   - 数据文件损坏时进入只读保护，绝不用空库覆盖原文件

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { logDataEvent } = require('./data-events');
const { writeFileAtomicSync } = require('./atomic-write');

const { DATA_DIR } = require('./data-dir');
const STORE_FILE = path.join(DATA_DIR, 'proactive-reminders.json');

const MAX_PENDING = 50;
// 预约时允许的最短提前量：只要求“还没到点”，1 秒就够，不再卡 5 分钟。
const MIN_LEAD_MS = 1000;
// 错过触发后的补发窗口：超过 5 分钟视为过期，不再补发。
const STALE_TOLERANCE_MS = 5 * 60 * 1000;
const MAX_LEAD_MS = 30 * 24 * 60 * 60 * 1000;
const STORE_VERSION = 1;

let store = null;
let readOnly = false;
let fireHandler = null;
const timers = new Map();

function nowIso() {
  return new Date().toISOString();
}

function emptyStore() {
  return { version: STORE_VERSION, reminders: [] };
}

function isStoreShape(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Array.isArray(value.reminders);
}

function sanitize(value) {
  const out = emptyStore();
  if (!isStoreShape(value)) return out;
  for (const row of value.reminders) {
    if (!row || typeof row !== 'object') continue;
    if (typeof row.id !== 'string' || !row.id) continue;
    if (typeof row.fireAt !== 'string' || !Number.isFinite(Date.parse(row.fireAt))) continue;
    if (typeof row.task !== 'string') continue;
    if (typeof row.sessionId !== 'string') continue;
    out.reminders.push({
      id: row.id.slice(0, 80),
      fireAt: row.fireAt,
      task: row.task.slice(0, 200),
      sessionId: row.sessionId.slice(0, 120),
      status: row.status === 'fired' || row.status === 'cancelled' ? row.status : 'pending',
      createdAt: typeof row.createdAt === 'string' ? row.createdAt : nowIso(),
      firedAt: typeof row.firedAt === 'string' ? row.firedAt : null,
    });
  }
  return out;
}

function load() {
  if (store) return store;
  let text = null;
  try {
    text = fs.readFileSync(STORE_FILE, 'utf8');
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      readOnly = true;
      logDataEvent({ module: 'proactive-reminders', level: 'error', event: 'read_failed', reason: error.name });
    }
    store = emptyStore();
    return store;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    readOnly = true;
    logDataEvent({ module: 'proactive-reminders', level: 'error', event: 'corrupt', reason: 'json_parse_error' });
    store = emptyStore();
    return store;
  }
  if (!isStoreShape(parsed)) {
    readOnly = true;
    logDataEvent({ module: 'proactive-reminders', level: 'error', event: 'corrupt', reason: 'invalid_shape' });
    store = emptyStore();
    return store;
  }
  store = sanitize(parsed);
  return store;
}

function save() {
  if (readOnly) {
    logDataEvent({ module: 'proactive-reminders', level: 'error', event: 'write_refused', reason: 'read_only' });
    return false;
  }
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    writeFileAtomicSync(STORE_FILE, JSON.stringify(store, null, 2));
    return true;
  } catch (error) {
    logDataEvent({ module: 'proactive-reminders', level: 'error', event: 'write_failed', reason: error.code || error.name });
    return false;
  }
}

// 新增提醒。fireAt 必须是 Date 或 ISO 字符串。
function schedule({ fireAt, task, sessionId }) {
  const current = load();
  if (readOnly) return { ok: false, reason: 'store_read_only' };

  const time = fireAt instanceof Date ? fireAt.getTime() : Date.parse(fireAt);
  if (!Number.isFinite(time)) return { ok: false, reason: 'invalid_time' };

  const lead = time - Date.now();
  if (lead < MIN_LEAD_MS) return { ok: false, reason: 'too_soon' };
  if (lead > MAX_LEAD_MS) return { ok: false, reason: 'too_far' };

  const cleanTask = String(task || '').trim().slice(0, 200);
  if (!cleanTask) return { ok: false, reason: 'empty_task' };

  const pendingCount = current.reminders.filter((r) => r.status === 'pending').length;
  if (pendingCount >= MAX_PENDING) return { ok: false, reason: 'limit_reached' };

  const record = {
    id: crypto.randomUUID(),
    fireAt: new Date(time).toISOString(),
    task: cleanTask,
    sessionId: String(sessionId || 'default').slice(0, 120),
    status: 'pending',
    createdAt: nowIso(),
    firedAt: null,
  };
  current.reminders.push(record);
  if (!save()) {
    current.reminders.pop();
    return { ok: false, reason: 'write_failed' };
  }
  armTimer(record);
  return { ok: true, reminder: { ...record } };
}

function cancel(id) {
  const current = load();
  const record = current.reminders.find((r) => r.id === id && r.status === 'pending');
  if (!record) return false;
  record.status = 'cancelled';
  if (!save()) {
    record.status = 'pending';
    return false;
  }
  clearTimer(id);
  return true;
}

function clearTimer(id) {
  const timer = timers.get(id);
  if (timer) {
    clearTimeout(timer);
    timers.delete(id);
  }
}

function armTimer(record) {
  if (record.status !== 'pending') return;
  clearTimer(record.id);
  const delay = Date.parse(record.fireAt) - Date.now();
  // 超过 24.8 天的 setTimeout 会溢出，启动恢复时只挂近处的，远处的交给下次唤醒
  if (delay > 2147483647) return;
  const timer = setTimeout(() => {
    timers.delete(record.id);
    fire(record.id);
  }, Math.max(0, delay));
  if (typeof timer.unref === 'function') timer.unref();
  timers.set(record.id, timer);
}

async function fire(id) {
  const current = load();
  const record = current.reminders.find((r) => r.id === id);
  if (!record || record.status !== 'pending') return { ok: false, reason: 'not_pending' };

  // 过期太久不补发（进程睡了 / 定时器漂移）
  if (Date.parse(record.fireAt) < Date.now() - STALE_TOLERANCE_MS) {
    record.status = 'cancelled';
    save();
    return { ok: false, reason: 'expired' };
  }

  if (typeof fireHandler !== 'function') {
    return { ok: false, reason: 'no_handler' };
  }

  try {
    const outcome = await fireHandler(record);
    if (outcome && outcome.skip) {
      record.status = 'cancelled';
    } else {
      record.status = 'fired';
      record.firedAt = nowIso();
    }
    if (!save()) return { ok: false, reason: 'write_failed' };
    return { ok: true, skipped: !!(outcome && outcome.skip) };
  } catch (error) {
    // 生成失败不标记为已触发：保留 pending，下次启动恢复再试一次
    logDataEvent({ module: 'proactive-reminders', level: 'error', event: 'fire_failed', reason: error.code || error.name });
    return { ok: false, reason: 'handler_error' };
  }
}

function setFireHandler(handler) {
  fireHandler = typeof handler === 'function' ? handler : null;
}

// 启动恢复：把 pending 的都挂回定时器。过期的直接取消，不补发。
function start() {
  const current = load();
  let armed = 0;
  let expired = 0;
  for (const record of current.reminders) {
    if (record.status !== 'pending') continue;
    if (Date.parse(record.fireAt) < Date.now() - STALE_TOLERANCE_MS) {
      record.status = 'cancelled';
      expired += 1;
      continue;
    }
    armTimer(record);
    armed += 1;
  }
  if (expired > 0) save();
  return { armed, expired };
}

function stop() {
  for (const id of timers.keys()) clearTimer(id);
}

function list({ status = 'pending' } = {}) {
  const current = load();
  return current.reminders
    .filter((r) => status === 'all' || r.status === status)
    .map((r) => ({ ...r }))
    .sort((a, b) => Date.parse(a.fireAt) - Date.parse(b.fireAt));
}

// 测试用：重置内存缓存（不删文件）
function resetForTest() {
  stop();
  store = null;
  readOnly = false;
  fireHandler = null;
}

module.exports = {
  schedule,
  cancel,
  list,
  fire,
  setFireHandler,
  start,
  stop,
  resetForTest,
  STORE_FILE,
  MAX_PENDING,
};
