'use strict';

/**
 * 微信会话上下文：每个微信用户一条最新 context_token 与最后入站时间。
 *
 * context_token 由 getupdates 按消息下发，出站 sendmessage 必须原样回传；
 * 超过 24 小时的回复通道不再接收（对应产品文案里的 24 小时窗口）。
 * 文件损坏时抛错并停写，避免覆盖可人工恢复的数据。
 */

const fs = require('fs');
const path = require('path');

const { DATA_DIR } = require('./data-dir');
const { writeFileAtomicSync } = require('./atomic-write');

const CONTEXT_FILE = path.join(DATA_DIR, 'wechat-context.json');
const VERSION = 1;
const WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_USERS = 200;

function nowIso() {
  return new Date().toISOString();
}

function emptyStore() {
  return { version: VERSION, users: {} };
}

function sanitizeUser(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const contextToken =
    typeof value.contextToken === 'string' ? value.contextToken.trim() : '';
  if (!contextToken) return null;
  const lastInboundAt =
    typeof value.lastInboundAt === 'string' && value.lastInboundAt
      ? value.lastInboundAt
      : nowIso();
  return {
    contextToken,
    lastInboundAt,
    lastMessageId:
      typeof value.lastMessageId === 'string' ? value.lastMessageId : '',
  };
}

function readStore() {
  if (!fs.existsSync(CONTEXT_FILE)) return emptyStore();

  let raw = '';
  try {
    raw = fs.readFileSync(CONTEXT_FILE, 'utf8');
  } catch {
    throw new Error('wechat_context_unreadable');
  }

  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('wechat_context_corrupted');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('wechat_context_corrupted');
  }

  const users = {};
  const source = parsed.users && typeof parsed.users === 'object' ? parsed.users : {};
  for (const [userId, value] of Object.entries(source)) {
    const key = String(userId || '').trim();
    if (!key) continue;
    const clean = sanitizeUser(value);
    if (clean) users[key] = clean;
  }

  return { version: VERSION, users };
}

function writeStore(store) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  writeFileAtomicSync(CONTEXT_FILE, `${JSON.stringify(store, null, 2)}\n`);
  return store;
}

function rememberInbound(userId, { contextToken, messageId = '', at = null } = {}) {
  const key = String(userId || '').trim();
  const token = typeof contextToken === 'string' ? contextToken.trim() : '';
  if (!key || !token) throw new Error('wechat_context_invalid');

  const store = readStore();
  store.users[key] = {
    contextToken: token,
    lastInboundAt: at ? new Date(at).toISOString() : nowIso(),
    lastMessageId: typeof messageId === 'string' ? messageId : String(messageId || ''),
  };

  // 个人通道正常只有一个用户；上限只防异常增长，超出时丢最久未活跃的。
  const ids = Object.keys(store.users);
  if (ids.length > MAX_USERS) {
    ids
      .sort((a, b) => {
        const left = Date.parse(store.users[a].lastInboundAt) || 0;
        const right = Date.parse(store.users[b].lastInboundAt) || 0;
        return left - right;
      })
      .slice(0, ids.length - MAX_USERS)
      .forEach(id => delete store.users[id]);
  }

  writeStore(store);
  return store.users[key];
}

function getContext(userId) {
  const key = String(userId || '').trim();
  if (!key) return null;
  const store = readStore();
  return store.users[key] || null;
}

/** 距最后入站是否仍在 24 小时窗口内；无 token 一律 false。 */
function canReply(userId, now = Date.now()) {
  const entry = getContext(userId);
  if (!entry || !entry.contextToken) return false;
  const last = Date.parse(entry.lastInboundAt);
  if (!Number.isFinite(last)) return false;
  return now - last <= WINDOW_MS;
}

function clearAll() {
  return writeStore(emptyStore());
}

module.exports = {
  CONTEXT_FILE,
  WINDOW_MS,
  rememberInbound,
  getContext,
  canReply,
  clearAll,
};
