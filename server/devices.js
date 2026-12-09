'use strict';

/**
 * 云岫 Bluebird — 设备中心存储（devices.js）
 *
 * 只存设备元数据与最近一次心跳，不存 IP、位置、硬件 ID 或聊天内容。
 * 在线状态不落盘：读取列表时按服务端时间实时计算，避免客户端时钟偏差。
 *
 * 损坏隔离：devices.json 读取/解析失败时按空列表降级并拒绝写入，
 * 保留原文件等待人工处理；设备中心不可用不影响聊天主流程。
 */
const fs = require('fs');
const path = require('path');

const { DATA_DIR } = require('./data-dir');
const { writeFileAtomicSync } = require('./atomic-write');
const { logDataEvent } = require('./data-events');

const DEVICES_FILE = path.join(DATA_DIR, 'devices.json');
const STORE_VERSION = 1;
const MAX_DEVICES_PER_USER = 20;

// 前台 30 秒心跳；允许丢一次心跳后仍判在线。
const ONLINE_TTL_MS = 90 * 1000;
// 主动退到后台后的宽限期，超过即判离线。
const BACKGROUND_TTL_MS = 10 * 60 * 1000;

const MAX_NAME = 60;
const MAX_MODEL = 80;
const MAX_OS_NAME = 40;
const MAX_OS_VERSION = 40;
const MAX_APP_VERSION = 32;
const MAX_USER_ID = 120;

const PLATFORMS = new Set(['ios', 'android', 'web', 'other']);
const APP_STATES = new Set(['foreground', 'background']);
const DEVICE_ID_RE =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

let cache = null;
let corrupted = false;

function nowIso(ms) {
  return new Date(ms).toISOString();
}

function emptyStore() {
  return { version: STORE_VERSION, devices: {} };
}

function cleanText(value, max) {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, max);
}

function fallbackName(platform) {
  return platform === 'web' ? '浏览器' : '未知设备';
}

function deviceError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function devicesEnabled() {
  return String(process.env.BLUEBIRD_DEVICES || '1').trim() !== '0';
}

function loadStore() {
  if (cache) return cache;

  cache = emptyStore();
  let raw = null;

  try {
    raw = fs.readFileSync(DEVICES_FILE, 'utf8');
  } catch (error) {
    if (error && error.code !== 'ENOENT') {
      corrupted = true;
      logDataEvent({
        module: 'devices',
        file: DEVICES_FILE,
        event: 'devices_store_unavailable',
        level: 'error',
        error,
        action: 'read_only_protection',
      });
    }
    return cache;
  }

  try {
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      Array.isArray(parsed) ||
      parsed.version !== STORE_VERSION ||
      !parsed.devices ||
      typeof parsed.devices !== 'object' ||
      Array.isArray(parsed.devices)
    ) {
      throw new Error('invalid_shape');
    }

    for (const [key, entry] of Object.entries(parsed.devices)) {
      if (!entry || typeof entry !== 'object') continue;
      const id = typeof entry.id === 'string' ? entry.id : key;
      const userId = cleanText(entry.userId, MAX_USER_ID);
      if (!DEVICE_ID_RE.test(id) || !userId) continue;

      cache.devices[id] = {
        id,
        userId,
        name: cleanText(entry.name, MAX_NAME) || fallbackName(entry.platform),
        model: cleanText(entry.model, MAX_MODEL),
        platform: PLATFORMS.has(entry.platform) ? entry.platform : 'other',
        osName: cleanText(entry.osName, MAX_OS_NAME),
        osVersion: cleanText(entry.osVersion, MAX_OS_VERSION),
        appVersion: cleanText(entry.appVersion, MAX_APP_VERSION),
        appState: APP_STATES.has(entry.appState) ? entry.appState : 'foreground',
        createdAt:
          typeof entry.createdAt === 'string' && entry.createdAt
            ? entry.createdAt
            : nowIso(Date.now()),
        lastSeenAt:
          typeof entry.lastSeenAt === 'string' && entry.lastSeenAt
            ? entry.lastSeenAt
            : nowIso(Date.now()),
        revokedAt: typeof entry.revokedAt === 'string' ? entry.revokedAt : null,
      };
    }
  } catch (error) {
    corrupted = true;
    cache = emptyStore();
    logDataEvent({
      module: 'devices',
      file: DEVICES_FILE,
      event: 'devices_store_corrupted',
      level: 'error',
      reason: error && error.message ? error.message : 'invalid_shape',
      action: 'read_only_protection',
    });
    console.error(
      `[devices] 设备文件不可用，按空列表降级且拒绝写入：${
        error && error.message ? error.message : error
      }`
    );
  }

  return cache;
}

function writeStore(next) {
  if (corrupted) {
    throw deviceError('device_store_unavailable', '设备存储不可用');
  }

  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    writeFileAtomicSync(DEVICES_FILE, JSON.stringify(next, null, 2));
  } catch (error) {
    logDataEvent({
      module: 'devices',
      file: DEVICES_FILE,
      event: 'devices_store_write_failed',
      level: 'error',
      error,
      action: 'write_failed',
    });
    throw deviceError('device_store_unavailable', '设备存储不可用');
  }

  cache = next;
}

/**
 * 记录一次心跳（幂等 upsert）。
 * 返回 { device, created }；device 含内部 userId，路由层需用 toPublicDevice 输出。
 */
function heartbeat(input = {}) {
  const userId = cleanText(input.userId, MAX_USER_ID);
  if (!userId) throw deviceError('forbidden', '缺少可信用户身份');

  const deviceId =
    typeof input.deviceId === 'string' ? input.deviceId.trim() : '';
  if (!DEVICE_ID_RE.test(deviceId)) {
    throw deviceError('invalid_device', '设备 ID 无效');
  }

  if (input.platform !== undefined && !PLATFORMS.has(input.platform)) {
    throw deviceError('invalid_device', '平台无效');
  }
  if (input.appState !== undefined && !APP_STATES.has(input.appState)) {
    throw deviceError('invalid_device', '前后台状态无效');
  }

  const state = loadStore();
  if (corrupted) throw deviceError('device_store_unavailable', '设备存储不可用');

  const existing = state.devices[deviceId] || null;

  if (existing) {
    if (existing.userId !== userId) {
      throw deviceError('forbidden', '无权操作该设备');
    }
    if (existing.revokedAt) {
      throw deviceError('device_revoked', '该设备已被移除');
    }
  } else {
    const count = Object.values(state.devices).filter(
      (item) => item.userId === userId && !item.revokedAt
    ).length;
    if (count >= MAX_DEVICES_PER_USER) {
      throw deviceError('device_limit', '设备数量已达上限');
    }
  }

  const nowMs = Number.isFinite(input.now) ? input.now : Date.now();
  const timestamp = nowIso(nowMs);
  const platform =
    input.platform || (existing && existing.platform) || 'other';
  const name =
    cleanText(input.name, MAX_NAME) ||
    (existing && existing.name) ||
    cleanText(input.model, MAX_MODEL) ||
    fallbackName(platform);

  const entry = {
    id: deviceId,
    userId,
    name,
    model: cleanText(input.model, MAX_MODEL) || (existing && existing.model) || '',
    platform,
    osName:
      cleanText(input.osName, MAX_OS_NAME) || (existing && existing.osName) || '',
    osVersion:
      cleanText(input.osVersion, MAX_OS_VERSION) ||
      (existing && existing.osVersion) ||
      '',
    appVersion:
      cleanText(input.appVersion, MAX_APP_VERSION) ||
      (existing && existing.appVersion) ||
      '',
    appState:
      input.appState || (existing && existing.appState) || 'foreground',
    createdAt: existing ? existing.createdAt : timestamp,
    lastSeenAt: timestamp,
    revokedAt: null,
  };

  writeStore({
    version: STORE_VERSION,
    devices: { ...state.devices, [deviceId]: entry },
  });

  return { device: entry, created: !existing };
}

function computeStatus(device, now = Date.now()) {
  const nowMs = Number.isFinite(now) ? now : Date.now();
  const lastSeenMs = device && device.lastSeenAt ? Date.parse(device.lastSeenAt) : NaN;
  const age = Number.isFinite(lastSeenMs) ? Math.max(0, nowMs - lastSeenMs) : Infinity;

  if (device && device.appState === 'background') {
    return age <= BACKGROUND_TTL_MS ? 'background' : 'offline';
  }
  if (device && device.appState === 'foreground') {
    return age <= ONLINE_TTL_MS ? 'online' : 'offline';
  }
  return 'offline';
}

function toPublicDevice(device, now = Date.now()) {
  return {
    id: device.id,
    name: device.name,
    model: device.model,
    platform: device.platform,
    osName: device.osName,
    osVersion: device.osVersion,
    appVersion: device.appVersion,
    status: computeStatus(device, now),
    createdAt: device.createdAt,
    lastSeenAt: device.lastSeenAt,
  };
}

/**
 * 读取某用户可见的设备列表。状态在读取时按 now 计算，便于测试注入时间。
 * 存储损坏时返回空列表并带 degraded:true，不抛错。
 */
function listDevices({ userId, now = Date.now() } = {}) {
  const owner = cleanText(userId, MAX_USER_ID);
  const nowMs = Number.isFinite(now) ? now : Date.now();
  const state = loadStore();

  if (corrupted || !owner) {
    return {
      devices: [],
      serverTime: nowIso(nowMs),
      statusTtl: { onlineMs: ONLINE_TTL_MS, backgroundMs: BACKGROUND_TTL_MS },
      degraded: true,
    };
  }

  const rank = { online: 0, background: 1, offline: 2 };
  const devices = Object.values(state.devices)
    .filter((device) => device.userId === owner && !device.revokedAt)
    .map((device) => toPublicDevice(device, nowMs))
    .sort((a, b) => {
      const byStatus = rank[a.status] - rank[b.status];
      if (byStatus !== 0) return byStatus;
      return Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt);
    });

  return {
    devices,
    serverTime: nowIso(nowMs),
    statusTtl: { onlineMs: ONLINE_TTL_MS, backgroundMs: BACKGROUND_TTL_MS },
  };
}

function getStoreStatus() {
  const state = loadStore();
  return {
    file: DEVICES_FILE,
    corrupted,
    count: Object.keys(state.devices).length,
  };
}

// 测试用：丢弃进程内缓存，让下一次读取重新走磁盘。
function resetCacheForTests() {
  cache = null;
  corrupted = false;
}

module.exports = {
  DEVICES_FILE,
  MAX_DEVICES_PER_USER,
  ONLINE_TTL_MS,
  BACKGROUND_TTL_MS,
  devicesEnabled,
  heartbeat,
  listDevices,
  computeStatus,
  toPublicDevice,
  getStoreStatus,
  resetCacheForTests,
};
