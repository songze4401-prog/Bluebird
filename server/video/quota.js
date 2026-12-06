'use strict';

/* global process */

const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('../data-dir');
const { writeFileAtomicSync } = require('../atomic-write');
const { CONFIG } = require('./config');
const { VideoError } = require('./errors');

/**
 * P3 产品化配额：按用户、按自然日（UTC）限制视频相关消耗。
 *
 * 为什么是「内存计数 + 原子落盘」而不是每次读盘：
 * - 配额检查发生在请求路径上，必须同步、低开销；
 * - 单实例部署（启动锁已保证），内存计数是权威，落盘用于重启后延续当天用量；
 * - 写盘失败只记日志、不阻断业务：配额是成本护栏，不是数据正确性边界，
 *   为它把上传/追问打成 500 反而扩大故障面。重启会丢最后一次计数，属于已知取舍。
 *
 * 跨天不靠定时任务：读取时发现日期变化就直接重置，避免午夜前后两套计数并存。
 */

const QUOTA_FILE = path.join(DATA_DIR, 'video', 'quota.json');
const QUOTA_VERSION = 1;
const DIMENSIONS = Object.freeze(['jobs', 'bytes', 'asks', 'deep']);

const LABELS = Object.freeze({
  jobs: '任务数',
  bytes: '上传流量',
  asks: '追问次数',
  deep: '深度重采样次数',
});

let state = null;
let nowProvider = () => Date.now();

function dayKey(now = nowProvider()) {
  return new Date(now).toISOString().slice(0, 10);
}

function limitFor(dimension) {
  switch (dimension) {
    case 'jobs':
      return CONFIG.quotaJobsPerDay;
    case 'bytes':
      return CONFIG.quotaUploadBytesPerDay;
    case 'asks':
      return CONFIG.quotaAsksPerDay;
    case 'deep':
      return CONFIG.quotaDeepPerDay;
    default:
      return 0;
  }
}

function emptyState(day = dayKey()) {
  return { version: QUOTA_VERSION, day, users: {} };
}

function load(force = false) {
  if (state && !force) {
    // 跨天：日期变了直接重置，不保留昨天计数
    if (state.day !== dayKey()) state = emptyState();
    return state;
  }

  let parsed = null;
  try {
    parsed = JSON.parse(fs.readFileSync(QUOTA_FILE, 'utf8'));
  } catch (error) {
    if (!error || error.code !== 'ENOENT') {
      console.error('[video] 配额表读取失败，按当天零用量启动：', error && error.message);
    }
  }

  if (
    !parsed ||
    parsed.version !== QUOTA_VERSION ||
    typeof parsed.users !== 'object' ||
    parsed.day !== dayKey()
  ) {
    state = emptyState();
  } else {
    state = { version: QUOTA_VERSION, day: parsed.day, users: parsed.users };
  }
  return state;
}

function save() {
  try {
    fs.mkdirSync(path.dirname(QUOTA_FILE), { recursive: true });
    writeFileAtomicSync(
      QUOTA_FILE,
      JSON.stringify({ version: QUOTA_VERSION, day: state.day, users: state.users }, null, 2)
    );
  } catch (error) {
    // 配额落盘失败不阻断业务，仅记录；重启后当天用量会从最后一次成功落盘恢复
    console.error('[video] 配额落盘失败：', error && error.message);
  }
}

function usageOf(userId) {
  load();
  const key = String(userId || 'default');
  const current = state.users[key] || {};
  const used = {};
  for (const dimension of DIMENSIONS) {
    const value = Number(current[dimension]);
    used[dimension] = Number.isFinite(value) && value > 0 ? value : 0;
  }
  return { key, used };
}

/**
 * 预检：本次操作若超限则抛 429，detail 形如 `asks:9/10` 便于日志定位。
 * 未提供的维度按 0 处理，不写入计数。
 */
function check(userId, usage = {}) {
  const { key, used } = usageOf(userId);
  for (const dimension of DIMENSIONS) {
    const amount = Number(usage[dimension]);
    if (!Number.isFinite(amount) || amount <= 0) continue;
    const limit = limitFor(dimension);
    if (used[dimension] + amount > limit) {
      throw new VideoError(
        'video_quota_exceeded',
        `今日视频${LABELS[dimension]}配额已用完（${used[dimension]}/${limit}）`,
        429,
        `${dimension}:${used[dimension]}/${limit}`
      );
    }
  }
  return { ok: true, used };
}

/** 成功后记账。只累加正数；写盘失败不抛错。 */
function consume(userId, usage = {}) {
  const { key, used } = usageOf(userId);
  let changed = false;
  for (const dimension of DIMENSIONS) {
    const amount = Number(usage[dimension]);
    if (!Number.isFinite(amount) || amount <= 0) continue;
    used[dimension] += amount;
    changed = true;
  }
  if (!changed) return used;

  state.users[key] = used;
  save();
  return used;
}

function snapshot(userId) {
  const { used } = usageOf(userId);
  const limits = {};
  for (const dimension of DIMENSIONS) limits[dimension] = limitFor(dimension);
  return { day: dayKey(), used, limits };
}

function resetForTests(options = {}) {
  state = null;
  nowProvider = typeof options.now === 'function' ? options.now : () => Date.now();
  load(true);
}

function setNowForTests(fn) {
  nowProvider = typeof fn === 'function' ? fn : () => Date.now();
}

module.exports = {
  QUOTA_FILE,
  DIMENSIONS,
  dayKey,
  check,
  consume,
  snapshot,
  _resetForTests: resetForTests,
  _setNowForTests: setNowForTests,
};
