/**
 * 聊天请求幂等键（/chat 与 /chat/stream 共用）。
 *
 * 解决的是「客户端不知道服务端到底收没收到」：客户端在发送那一刻生成
 * clientMessageId，重试时复用同一个键；服务端据此识别重复请求并返回
 * **第一次的完整响应**（文字 / 消息 id / 语音 / 路由元数据），而不是再调一次模型。
 *
 * 语义（对齐 Stripe 的 Idempotency-Key 与仓库内 agents/tasks.js 的既有范式）：
 *   - 同键 + 同指纹 → 命中缓存，原样返回首次响应；
 *   - 同键 + 不同指纹 → 409 冲突（防止键被复用串消息）；
 *   - 同键且首次请求仍在进行 → 第二个请求等待同一个 Promise，共用结果；
 *   - 只缓存成功响应；失败不缓存，允许用同键重试；
 *   - 键与响应都持久化到 BLUEBIRD_DATA_DIR/idempotency-responses.json，
 *     进程重启后仍能识别。
 *
 * 存储纪律与仓库其它 JSON 存储一致：原子写、损坏隔离改名、有界（条数 + TTL）。
 * 已知边界：消息落盘与本缓存落盘之间有一个极小的崩溃窗口；真在该窗口崩溃时
 * 重试会重新生成一次回复（at-least-once），不会静默丢消息。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DATA_DIR } = require('./data-dir');
const { writeFileAtomicSync } = require('./atomic-write');

const STORE_FILE = path.join(DATA_DIR, 'idempotency-responses.json');

const LIMITS = Object.freeze({
  keyMax: 120,
  entryMax: 500,
  ttlMs: 7 * 24 * 60 * 60 * 1000,
});

// 键只限制长度与控制字符，不限制字符集：它是客户端生成的不透明标识。
const CONTROL_CHAR = /[\x00-\x1f\x7f]/;

function nowIso() {
  return new Date().toISOString();
}

/**
 * 归一化幂等键。非法键返回 null（调用方按「未提供」处理，行为与老客户端一致）。
 * @param {unknown} raw
 * @returns {string | null}
 */
function normalizeKey(raw) {
  if (typeof raw !== 'string') return null;
  const key = raw.trim();
  if (!key || key.length > LIMITS.keyMax || CONTROL_CHAR.test(key)) return null;
  return key;
}

/**
 * 请求指纹：同键不同内容必须报冲突，否则重试可能把另一句话当成原请求。
 * @param {{ sessionId?: string, userText?: string, attachmentIds?: string[] }} payload
 * @returns {string}
 */
function fingerprint({ sessionId = '', userText = '', attachmentIds = [] } = {}) {
  const ids = Array.isArray(attachmentIds) ? attachmentIds.join(',') : '';
  return crypto
    .createHash('sha256')
    .update(`${sessionId}\n${userText}\n${ids}`)
    .digest('hex');
}

function emptyStore() {
  return { version: 1, entries: {} };
}

function loadStore() {
  let raw;
  try {
    raw = fs.readFileSync(STORE_FILE, 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return emptyStore();
    console.error(`[idempotency] 读取失败，按空库继续：${error && error.message}`);
    return emptyStore();
  }

  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !parsed.entries || typeof parsed.entries !== 'object') {
      throw new Error('entries 不是对象');
    }
    return { version: 1, entries: parsed.entries };
  } catch (error) {
    // 损坏文件隔离改名，绝不覆盖用户数据；按空库继续不阻断聊天。
    const aside = `${STORE_FILE}.corrupt-${Date.now()}`;
    try {
      fs.renameSync(STORE_FILE, aside);
    } catch (_) {
      /* 改名失败也不能影响主链路 */
    }
    console.error(`[idempotency] 文件损坏已隔离到 ${aside}：${error && error.message}`);
    return emptyStore();
  }
}

let store = loadStore();

// key -> { fingerprint, promise }。只在首个请求进行中存在；完成/失败即移除。
const inFlight = new Map();

function prune() {
  const cutoff = Date.now() - LIMITS.ttlMs;
  const entries = Object.entries(store.entries).filter(([, entry]) => {
    const at = Date.parse(entry && entry.createdAt);
    return Number.isFinite(at) && at >= cutoff;
  });
  if (entries.length > LIMITS.entryMax) {
    entries.sort((a, b) => Date.parse(a[1].createdAt) - Date.parse(b[1].createdAt));
    entries.splice(0, entries.length - LIMITS.entryMax);
  }
  store = { version: 1, entries: Object.fromEntries(entries) };
}

function persist() {
  prune();
  writeFileAtomicSync(STORE_FILE, JSON.stringify(store, null, 2));
}

/**
 * 查重。
 * @returns {{ state: 'miss' | 'hit' | 'conflict' | 'in_flight', body?: any, promise?: Promise<any> }}
 */
function check(key, fp) {
  if (!key) return { state: 'miss' };

  const entry = store.entries[key];
  if (entry) {
    const created = Date.parse(entry.createdAt);
    if (Number.isFinite(created) && Date.now() - created < LIMITS.ttlMs) {
      if (entry.fingerprint !== fp) return { state: 'conflict' };
      return { state: 'hit', body: entry.body };
    }
    // 过期记录按未命中处理；删除后不立即落盘，避免每次查询都写文件。
    delete store.entries[key];
  }

  const pending = inFlight.get(key);
  if (pending) {
    if (pending.fingerprint !== fp) return { state: 'conflict' };
    return { state: 'in_flight', promise: pending.promise };
  }

  return { state: 'miss' };
}

/**
 * 开始一次请求：返回一个 Promise 给并发的重复请求等待。
 * 调用方必须在成功时 settle(body)、失败时 reject(err)，两者都只能调用一次。
 */
function begin(key, fp) {
  if (!key) return { promise: null, settle: () => {}, reject: () => {} };

  let settle;
  let reject;
  const promise = new Promise((resolve, rej) => {
    settle = resolve;
    reject = rej;
  });
  // 避免并发等待方收到 unhandled rejection；失败路径会显式 reject。
  promise.catch(() => {});
  inFlight.set(key, { fingerprint: fp, promise });

  let done = false;
  return {
    promise,
    settle(body) {
      if (done) return;
      done = true;
      settle(body);
      inFlight.delete(key);
    },
    reject(error) {
      if (done) return;
      done = true;
      reject(error);
      inFlight.delete(key);
    },
  };
}

/**
 * 成功响应落盘；失败不调用本函数，因此失败可重试。
 * skipCache：客户端已断开或本轮未真正落盘（persisted!==true）时必须跳过，
 * 否则重试会命中"用户没收到/磁盘里也没有"的幽灵回复（红线 6/7）。
 */
function complete(key, fp, body, { sessionId = '', skipCache = false } = {}) {
  if (!key || skipCache) return;
  try {
    store.entries[key] = {
      fingerprint: fp,
      sessionId,
      body,
      createdAt: nowIso(),
    };
    persist();
  } catch (error) {
    // 缓存写失败不能影响已经生成好的回复。
    console.error(`[idempotency] 落盘失败：${error && error.message}`);
  }
}

/** 仅供测试/诊断使用：清空内存与磁盘缓存。 */
function reset() {
  store = emptyStore();
  inFlight.clear();
  try {
    fs.unlinkSync(STORE_FILE);
  } catch (error) {
    if (!error || error.code !== 'ENOENT') throw error;
  }
}

function stats() {
  return { entries: Object.keys(store.entries).length, inFlight: inFlight.size };
}

module.exports = {
  LIMITS,
  STORE_FILE,
  normalizeKey,
  fingerprint,
  check,
  begin,
  complete,
  reset,
  stats,
};
