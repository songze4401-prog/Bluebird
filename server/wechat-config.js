'use strict';

/**
 * 微信通道配置与会话游标持久化。
 *
 * 文件位置：<DATA_DIR>/wechat-channel.json（生产落在被 gitignore 的 server/data）。
 * 只在这里保存 bot token；对外只暴露 botId / userId / 连接状态，绝不回传 token。
 * 损坏时抛错并停写，避免静默回退默认值覆盖掉可人工恢复的文件。
 */

const fs = require('fs');
const path = require('path');

const { DATA_DIR } = require('./data-dir');
const { writeFileAtomicSync } = require('./atomic-write');

const CONFIG_FILE = path.join(DATA_DIR, 'wechat-channel.json');
const VERSION = 1;
const DEFAULT_SESSION_ID = 'default';

function nowIso() {
  return new Date().toISOString();
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function emptyConfig() {
  return {
    version: VERSION,
    sessionId: DEFAULT_SESSION_ID,
    account: null,
    // getupdates 的增量游标：重启后从这里继续，避免重复处理旧消息。
    cursor: '',
    updatedAt: null,
  };
}

function sanitizeAccount(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const botToken = typeof value.botToken === 'string' ? value.botToken.trim() : '';
  const botId = typeof value.botId === 'string' ? value.botId.trim() : '';
  if (!botToken || !botId) return null;
  const userId = typeof value.userId === 'string' ? value.userId.trim() : '';
  const baseUrl =
    typeof value.baseUrl === 'string' && /^https:\/\//i.test(value.baseUrl.trim())
      ? value.baseUrl.trim()
      : '';
  return {
    botToken,
    botId,
    userId,
    baseUrl,
    connectedAt:
      typeof value.connectedAt === 'string' && value.connectedAt
        ? value.connectedAt
        : nowIso(),
  };
}

function readRaw() {
  if (!fs.existsSync(CONFIG_FILE)) return emptyConfig();

  let raw = '';
  try {
    raw = fs.readFileSync(CONFIG_FILE, 'utf8');
  } catch {
    throw new Error('wechat_config_unreadable');
  }

  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('wechat_config_corrupted');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('wechat_config_corrupted');
  }

  return {
    version: VERSION,
    sessionId:
      typeof parsed.sessionId === 'string' && parsed.sessionId.trim()
        ? parsed.sessionId.trim()
        : DEFAULT_SESSION_ID,
    account: sanitizeAccount(parsed.account),
    cursor: typeof parsed.cursor === 'string' ? parsed.cursor : '',
    updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
  };
}

function writeConfig(next) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  writeFileAtomicSync(CONFIG_FILE, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

function getConfig() {
  return readRaw();
}

/** 前端可见状态：不含 botToken。 */
function getPublicStatus() {
  const config = readRaw();
  return {
    connected: Boolean(config.account && config.account.botToken),
    account: config.account
      ? {
          botId: config.account.botId,
          userId: config.account.userId,
          baseUrl: config.account.baseUrl,
          connectedAt: config.account.connectedAt,
        }
      : null,
    sessionId: config.sessionId,
    updatedAt: config.updatedAt,
  };
}

function saveAccount({ botToken, botId, userId, baseUrl } = {}) {
  const account = sanitizeAccount({ botToken, botId, userId, baseUrl });
  if (!account) throw new Error('wechat_account_invalid');

  const current = readRaw();
  return writeConfig({
    ...current,
    version: VERSION,
    account,
    updatedAt: nowIso(),
  });
}

function clearAccount() {
  const current = readRaw();
  return writeConfig({
    ...current,
    version: VERSION,
    account: null,
    cursor: '',
    updatedAt: nowIso(),
  });
}

/** 每轮长轮询后保存游标；相同游标不重复写盘。 */
function saveCursor(cursor) {
  const text = typeof cursor === 'string' ? cursor : '';
  const current = readRaw();
  if (current.cursor === text) return current;
  return writeConfig({ ...current, version: VERSION, cursor: text });
}

function setSessionId(sessionId) {
  const text = typeof sessionId === 'string' ? sessionId.trim() : '';
  const current = readRaw();
  return writeConfig({
    ...current,
    version: VERSION,
    sessionId: text || DEFAULT_SESSION_ID,
    updatedAt: nowIso(),
  });
}

module.exports = {
  CONFIG_FILE,
  DEFAULT_SESSION_ID,
  getConfig,
  getPublicStatus,
  saveAccount,
  clearAccount,
  saveCursor,
  setSessionId,
};
