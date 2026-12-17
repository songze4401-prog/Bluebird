/**
 * 云岫 Bluebird — 自定义联网搜索（远程 MCP）配置
 *
 * 职责：保存用户选择的搜索 MCP 服务元数据与「已验证」状态，密钥单独落
 * api-keys.json（复用 api-configs 的本地密钥槽），**不碰网络**。
 *
 * 安全边界：
 *  - 元数据落 search-mcp.json，绝不含 Token；Token 只在后端内部读取；
 *  - 对路由只暴露 hasToken / 状态 / 能力，任何响应都不返回 Token 明文；
 *  - 保存不自动等于启用：只有与「最近一次测试通过的地址+认证组合」一致才允许启用；
 *  - 地址或凭据一变，旧的验证结论立即失效，需要重新测试；
 *  - 新装默认空配置，不带任何预置服务地址。
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { DATA_DIR } = require('./data-dir');
const { writeFileAtomicSync } = require('./atomic-write');

// 密钥存储由组装根注入（agent-runtime）：api-configs 在既有循环依赖圈内，
// 任何方向的静态/惰性 require 都会把本模块拖进圈（scc 基线门禁）。
let secretStore = null;

function bindSecretStore(store) {
  secretStore = store && typeof store.getSecret === 'function' ? store : null;
}

function readSecret(name) {
  return secretStore ? String(secretStore.getSecret(name) || '') : '';
}

function writeSecret(name, value) {
  if (!secretStore) return { error: 'secret_store_unavailable' };
  return secretStore.setSecret(name, value);
}

const CONFIG_FILE = path.join(DATA_DIR, 'search-mcp.json');
const TOKEN_SECRET = 'search_mcp_token';

const MAX_NAME_LEN = 50;
const MAX_URL_LEN = 2048;

const AUTH_MODES = Object.freeze(['none', 'bearer']);

let configCorrupted = false;
// 持久化的配置：不含 Token。
let state = load();
// 进程内的验证结论：只有与当前配置指纹一致时才有效。
let verified = null;

function emptyState() {
  return {
    version: 1,
    name: '',
    url: '',
    authMode: 'none',
    enabled: false,
    verifiedAt: null,
    fingerprint: null,
    capabilities: { search: false, fetch: false },
    tools: { search: null, fetch: null },
  };
}

function normalizeState(raw) {
  const base = emptyState();
  if (!raw || typeof raw !== 'object') return base;
  const authMode = AUTH_MODES.includes(raw.authMode) ? raw.authMode : 'none';
  return {
    ...base,
    name: typeof raw.name === 'string' ? raw.name.slice(0, MAX_NAME_LEN) : '',
    url: typeof raw.url === 'string' ? raw.url.slice(0, MAX_URL_LEN) : '',
    authMode,
    enabled: raw.enabled === true,
    verifiedAt: typeof raw.verifiedAt === 'string' ? raw.verifiedAt : null,
    fingerprint: typeof raw.fingerprint === 'string' ? raw.fingerprint : null,
    capabilities: {
      search: Boolean(raw.capabilities && raw.capabilities.search),
      fetch: Boolean(raw.capabilities && raw.capabilities.fetch),
    },
    tools: {
      search: typeof (raw.tools && raw.tools.search) === 'string' ? raw.tools.search : null,
      fetch: typeof (raw.tools && raw.tools.fetch) === 'string' ? raw.tools.fetch : null,
    },
  };
}

function load() {
  try {
    const text = fs.readFileSync(CONFIG_FILE, 'utf8');
    return normalizeState(JSON.parse(text));
  } catch (error) {
    if (error && error.code === 'ENOENT') return emptyState();
    // 损坏文件不阻塞启动：按空配置处理，用户重新保存即可覆盖。
    configCorrupted = true;
    console.warn(`[search-mcp] 配置读取失败，按空配置处理：${(error && error.message) || 'unknown'}`);
    return emptyState();
  }
}

function saveState() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  writeFileAtomicSync(CONFIG_FILE, JSON.stringify(state, null, 2));
}

function getToken() {
  return String(readSecret(TOKEN_SECRET) || '').trim();
}

/** 仅供后端（路由补全草稿 Token）使用，绝不下发。 */
function getStoredToken() {
  return getToken();
}

/** 配置指纹：地址 + 认证方式 + Token 的哈希；只用于判断「是否需要重新测试」。 */
function fingerprintOf({ url, authMode, token }) {
  return crypto
    .createHash('sha256')
    .update(`${String(url || '').trim()}\n${authMode}\n${token || ''}`)
    .digest('hex');
}

function currentFingerprint() {
  return fingerprintOf({ url: state.url, authMode: state.authMode, token: getToken() });
}

function isVerified() {
  if (!state.url || !state.verifiedAt) return false;
  return state.fingerprint === currentFingerprint();
}

/** 工具是否可用：已启用 + 验证仍有效 + 至少发现搜索工具。 */
function isReady() {
  return state.enabled && isVerified() && Boolean(state.tools.search);
}

// ---- 查询 ----

/** 路由可下发的公共配置：绝不含 Token。 */
function getPublicConfig() {
  const verifiedNow = isVerified();
  return {
    name: state.name,
    url: state.url,
    authMode: state.authMode,
    hasToken: Boolean(getToken()),
    enabled: state.enabled,
    verified: verifiedNow,
    verifiedAt: verifiedNow ? state.verifiedAt : null,
    capabilities: {
      search: verifiedNow && Boolean(state.capabilities.search) && Boolean(state.tools.search),
      fetch: verifiedNow && Boolean(state.capabilities.fetch) && Boolean(state.tools.fetch),
    },
    ready: isReady(),
  };
}

/** 后端内部使用：工具调用需要的连接参数与工具名。 */
function getRuntime() {
  if (!isReady()) return null;
  return {
    name: state.name,
    url: state.url,
    token: state.authMode === 'bearer' ? getToken() : '',
    searchTool: state.tools.search,
    fetchTool: state.tools.fetch,
  };
}

function isConfigCorrupted() {
  return configCorrupted;
}

// ---- 变更 ----

function normalizeDraft(input) {
  const raw = input && typeof input === 'object' ? input : {};
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  const url = typeof raw.url === 'string' ? raw.url.trim() : '';
  const authMode = AUTH_MODES.includes(raw.authMode) ? raw.authMode : '';
  const token = typeof raw.token === 'string' ? raw.token.trim() : '';
  const errors = [];
  if (name.length > MAX_NAME_LEN) errors.push(`服务名称不能超过 ${MAX_NAME_LEN} 字`);
  if (!url) errors.push('MCP 服务地址不能为空');
  if (url.length > MAX_URL_LEN) errors.push(`MCP 服务地址不能超过 ${MAX_URL_LEN} 字`);
  if (!authMode) errors.push('认证方式只能是无需认证或 Bearer Token');
  if (authMode === 'none' && token) errors.push('无需认证时不要填写 Token');
  if (authMode === 'bearer' && !token) errors.push('Bearer Token 不能为空');
  return { name, url, authMode, token, errors };
}

/**
 * 保存草稿测试通过的验证结论。
 * 只记录与当前进程内存一致的组合；不改变已保存配置。
 */
function markVerified(draft, result) {
  const fp = fingerprintOf(draft);
  verified = {
    fingerprint: fp,
    at: new Date().toISOString(),
    capabilities: {
      search: Boolean(result && result.capabilities && result.capabilities.search),
      fetch: Boolean(result && result.capabilities && result.capabilities.fetch),
    },
    tools: {
      search: (result && result.tools && result.tools.search) || null,
      fetch: (result && result.tools && result.tools.fetch) || null,
    },
  };
  return verified;
}

function getLastVerified() {
  return verified;
}

/**
 * 保存配置。默认「保存并启用」：只有与最近一次测试通过的组合一致时才启用；
 * 地址/凭据刚改过（requiresTest）则保存元数据但保持停用。
 * - Token 必须由调用方显式给出（路由会为未改动的配置补全已存 Token），
 *   避免把旧 Token 静默发往新地址；
 * - 认证方式改为「无需认证」：清除已存 Token；
 * - 地址/认证/Token 与最近一次验证不一致：清除验证结论并关闭启用。
 */
function saveConfig(input) {
  if (configCorrupted) return { error: 'config_corrupted' };
  const draft = normalizeDraft(input);
  if (draft.errors.length) return { error: draft.errors.join('；') };

  const nextToken = draft.authMode === 'bearer' ? draft.token : '';

  const fp = fingerprintOf({ url: draft.url, authMode: draft.authMode, token: nextToken });
  const verifiedMatch =
    verified && verified.fingerprint === fp
      ? verified
      : (state.fingerprint === fp && state.verifiedAt
        ? { fingerprint: fp, at: state.verifiedAt, capabilities: state.capabilities, tools: state.tools }
        : null);
  const wantEnabled = !(input && input.enable === false);

  const tokenResult = writeSecret(TOKEN_SECRET, nextToken);
  if (tokenResult && tokenResult.error) return tokenResult;

  state = {
    ...state,
    name: draft.name,
    url: draft.url,
    authMode: draft.authMode,
    enabled: verifiedMatch ? wantEnabled : false,
    verifiedAt: verifiedMatch ? verifiedMatch.at : null,
    fingerprint: verifiedMatch ? fp : null,
    capabilities: verifiedMatch
      ? { search: Boolean(verifiedMatch.capabilities.search), fetch: Boolean(verifiedMatch.capabilities.fetch) }
      : { search: false, fetch: false },
    tools: verifiedMatch
      ? { search: verifiedMatch.tools.search || null, fetch: verifiedMatch.tools.fetch || null }
      : { search: null, fetch: null },
  };
  verified = verifiedMatch ? verifiedMatch : null;
  saveState();

  return {
    ok: true,
    config: getPublicConfig(),
    // 地址/凭据刚改过且没测试：配置保存成功，但不会启用。
    requiresTest: !verifiedMatch,
  };
}

/** 启停。启用要求当前配置仍处于已验证状态。 */
function setEnabled(enabled) {
  if (configCorrupted) return { error: 'config_corrupted' };
  if (enabled === true) {
    if (!state.url) return { error: '请先配置并测试搜索服务' };
    if (!isVerified()) return { error: '请先测试连接，通过后才能启用' };
    if (!state.tools.search) return { error: '该服务没有可用的搜索工具' };
  }
  state = { ...state, enabled: enabled === true };
  saveState();
  return { ok: true, config: getPublicConfig() };
}

/** 清除配置与 Token（界面不默认暴露，供测试与重置使用）。 */
function clearConfig() {
  state = emptyState();
  verified = null;
  configCorrupted = false;
  writeSecret(TOKEN_SECRET, '');
  try {
    fs.rmSync(CONFIG_FILE, { force: true });
  } catch {
    /* 文件不在也无所谓 */
  }
  return { ok: true, config: getPublicConfig() };
}

module.exports = {
  CONFIG_FILE,
  TOKEN_SECRET,
  bindSecretStore,
  getPublicConfig,
  getRuntime,
  getStoredToken,
  isReady,
  isVerified,
  isConfigCorrupted,
  saveConfig,
  setEnabled,
  markVerified,
  getLastVerified,
  fingerprintOf,
  clearConfig,
};
