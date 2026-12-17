/**
 * 云岫 Bluebird — 自定义联网搜索（远程 MCP）配置
 *
 * 职责：保存用户配置的搜索 MCP 服务列表（上限 100 条）与「已验证」状态，
 * 密钥单独落 api-keys.json（复用 api-configs 的本地密钥槽），**不碰网络**。
 *
 * 多服务语义：
 *  - 列表可保存多个服务，新增不会再顶掉旧的；
 *  - 同一时间只有一个「使用中」（activeId），聊天里的 web_search / web_fetch 走它；
 *  - 每个服务一条独立 Token 槽（search_mcp_token_<id>），互不覆盖。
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
  // 旧版单配置的 Token 存在共用槽里，绑定后才能迁移到每服务独立的槽。
  migrateLegacyToken();
}

function readSecret(name) {
  return secretStore ? String(secretStore.getSecret(name) || '') : '';
}

function writeSecret(name, value) {
  if (!secretStore) return { error: 'secret_store_unavailable' };
  return secretStore.setSecret(name, value);
}

const CONFIG_FILE = path.join(DATA_DIR, 'search-mcp.json');
// 旧版单一 Token 槽：只在迁移时读取，迁移完成后清空。
const TOKEN_SECRET = 'search_mcp_token';
const TOKEN_SECRET_PREFIX = 'search_mcp_token_';

const MAX_SERVICES = 100;
const MAX_NAME_LEN = 50;
const MAX_URL_LEN = 2048;
// 进程内验证结论缓存上限：只是草稿测试的临时结果，不需要长期保留。
const MAX_VERIFIED_CACHE = 20;

const AUTH_MODES = Object.freeze(['none', 'bearer']);

let configCorrupted = false;
let pendingLegacyMigration = false;
// 持久化的配置：服务列表 + 当前使用中的一个，均不含 Token。
let state = load();
// 进程内的验证结论：fingerprint → 测试回执；只有与当前组合一致时才有效。
const verifiedByFingerprint = new Map();

function emptyState() {
  return { version: 2, activeId: null, services: [] };
}

function normalizeService(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const url = typeof raw.url === 'string' ? raw.url.slice(0, MAX_URL_LEN) : '';
  if (!url) return null;
  const id = typeof raw.id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(raw.id) ? raw.id : crypto.randomUUID();
  return {
    id,
    name: typeof raw.name === 'string' ? raw.name.slice(0, MAX_NAME_LEN) : '',
    url,
    authMode: AUTH_MODES.includes(raw.authMode) ? raw.authMode : 'none',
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

/** 兼容旧版单配置：把 { url, authMode, ... } 变成只有一条服务的列表。 */
function normalizeState(raw) {
  if (!raw || typeof raw !== 'object') return { state: emptyState(), legacy: false };
  if (raw.version === 2 && Array.isArray(raw.services)) {
    const services = [];
    for (const item of raw.services) {
      const service = normalizeService(item);
      if (!service) continue;
      services.push(service);
      if (services.length >= MAX_SERVICES) break;
    }
    const activeId = services.some((service) => service.id === raw.activeId) ? raw.activeId : null;
    return { state: { version: 2, activeId, services }, legacy: false };
  }
  if (typeof raw.url === 'string' && raw.url) {
    const service = normalizeService(raw);
    return {
      state: { version: 2, activeId: raw.enabled === true ? service.id : null, services: [service] },
      legacy: true,
    };
  }
  return { state: emptyState(), legacy: false };
}

function load() {
  try {
    const text = fs.readFileSync(CONFIG_FILE, 'utf8');
    const normalized = normalizeState(JSON.parse(text));
    pendingLegacyMigration = normalized.legacy;
    return normalized.state;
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

function secretNameOf(id) {
  return `${TOKEN_SECRET_PREFIX}${id}`;
}

function findService(id) {
  return state.services.find((service) => service.id === id) || null;
}

function getServiceToken(service) {
  if (!service || service.authMode !== 'bearer') return '';
  return String(readSecret(secretNameOf(service.id)) || '').trim();
}

/** 旧版共用 Token 槽 → 当前唯一一条服务的独立槽。 */
function migrateLegacyToken() {
  if (!pendingLegacyMigration || !secretStore) return;
  const service = state.services[0];
  pendingLegacyMigration = false;
  if (!service) {
    saveState();
    return;
  }
  const token = String(readSecret(TOKEN_SECRET) || '').trim();
  if (!token) {
    saveState();
    return;
  }
  const written = writeSecret(secretNameOf(service.id), token);
  if (written && written.error) {
    // 写入失败时保留旧槽，下次绑定再试，不丢用户凭据。
    pendingLegacyMigration = true;
    return;
  }
  writeSecret(TOKEN_SECRET, '');
  saveState();
}

/** 配置指纹：地址 + 认证方式 + Token 的哈希；只用于判断「是否需要重新测试」。 */
function fingerprintOf({ url, authMode, token }) {
  return crypto
    .createHash('sha256')
    .update(`${String(url || '').trim()}\n${authMode}\n${token || ''}`)
    .digest('hex');
}

function isVerified(service) {
  if (!service || !service.url || !service.verifiedAt) return false;
  return service.fingerprint === fingerprintOf({
    url: service.url,
    authMode: service.authMode,
    token: getServiceToken(service),
  });
}

/** 某服务是否可用：正在使用 + 验证仍有效 + 至少发现搜索工具。 */
function isReadyService(service) {
  return Boolean(service)
    && state.activeId === service.id
    && isVerified(service)
    && Boolean(service.tools.search);
}

/** web 工具是否可用：使用中的服务处于可用状态。 */
function isReady() {
  return isReadyService(findService(state.activeId));
}

// ---- 查询 ----

function toPublicService(service) {
  const verifiedNow = isVerified(service);
  return {
    id: service.id,
    name: service.name,
    url: service.url,
    authMode: service.authMode,
    hasToken: Boolean(getServiceToken(service)),
    enabled: state.activeId === service.id,
    verified: verifiedNow,
    verifiedAt: verifiedNow ? service.verifiedAt : null,
    capabilities: {
      search: verifiedNow && Boolean(service.capabilities.search) && Boolean(service.tools.search),
      fetch: verifiedNow && Boolean(service.capabilities.fetch) && Boolean(service.tools.fetch),
    },
    ready: isReadyService(service),
  };
}

/** 路由可下发的公共配置：绝不含 Token。 */
function getPublicConfig() {
  return {
    services: state.services.map(toPublicService),
    activeId: state.activeId,
    ready: isReady(),
    maxServices: MAX_SERVICES,
  };
}

/** 后端内部使用：使用中服务的连接参数与工具名。 */
function getRuntime() {
  const service = findService(state.activeId);
  if (!isReadyService(service)) return null;
  return {
    id: service.id,
    name: service.name,
    url: service.url,
    token: getServiceToken(service),
    searchTool: service.tools.search,
    fetchTool: service.tools.fetch,
  };
}

/** 仅供后端（路由补全草稿 Token）使用，绝不下发。 */
function getStoredToken(serviceId) {
  const service = serviceId ? findService(serviceId) : findService(state.activeId);
  return getServiceToken(service);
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
 * 只记录「地址 + 认证 + Token」这一组合；不改变已保存的配置。
 */
function markVerified(draft, result) {
  const fingerprint = fingerprintOf({
    url: draft.url,
    authMode: draft.authMode,
    token: draft.authMode === 'bearer' ? draft.token || '' : '',
  });
  const entry = {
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
  verifiedByFingerprint.set(fingerprint, entry);
  if (verifiedByFingerprint.size > MAX_VERIFIED_CACHE) {
    const oldest = verifiedByFingerprint.keys().next().value;
    verifiedByFingerprint.delete(oldest);
  }
  return { fingerprint, ...entry };
}

function getLastVerified() {
  let latest = null;
  for (const [fingerprint, entry] of verifiedByFingerprint) latest = { fingerprint, ...entry };
  return latest;
}

function verifiedFor(fingerprint, existing) {
  const cached = verifiedByFingerprint.get(fingerprint);
  if (cached) return cached;
  if (existing && existing.fingerprint === fingerprint && existing.verifiedAt) {
    return {
      at: existing.verifiedAt,
      capabilities: existing.capabilities,
      tools: existing.tools,
    };
  }
  return null;
}

/**
 * 新增或更新一个搜索服务。默认「保存即使用」：只有与最近一次测试通过的组合
 * 一致时才设为使用中；地址/凭据刚改过（requiresTest）则保存但保持未使用。
 * - 不带 id：新增（超过 100 条上限时拒绝）；
 * - 带 id：编辑该服务，Token 留空时沿用原 Token（地址与认证方式未变时）；
 * - 认证方式改为「无需认证」：清除该服务的 Token 槽。
 */
function saveConfig(input) {
  if (configCorrupted) return { error: 'config_corrupted' };
  const draft = normalizeDraft(input);
  if (draft.errors.length) return { error: draft.errors.join('；') };

  const requestedId = typeof (input && input.id) === 'string' ? input.id : '';
  const existing = requestedId ? findService(requestedId) : null;
  if (requestedId && !existing) return { error: '要编辑的搜索服务不存在' };
  if (!existing && state.services.length >= MAX_SERVICES) {
    return { error: `最多保存 ${MAX_SERVICES} 个搜索服务，请先删除不用的服务` };
  }

  const id = existing ? existing.id : crypto.randomUUID();
  // 留空且没有改地址/认证方式时沿用已存 Token，避免编辑名称就把凭据清掉。
  const reuseToken = Boolean(existing)
    && existing.url === draft.url
    && existing.authMode === 'bearer'
    && draft.authMode === 'bearer';
  const nextToken = draft.authMode === 'bearer'
    ? (draft.token || (reuseToken ? getServiceToken(existing) : ''))
    : '';
  if (draft.authMode === 'bearer' && !nextToken) return { error: 'Bearer Token 不能为空' };

  const fingerprint = fingerprintOf({ url: draft.url, authMode: draft.authMode, token: nextToken });
  const verifiedMatch = verifiedFor(fingerprint, existing);
  const wantActive = (input && input.enable === false) !== true && Boolean(verifiedMatch);

  if (draft.authMode === 'bearer') {
    // 只有输入了新 Token 才写槽；留空沿用原有凭据。
    if (draft.token) {
      const written = writeSecret(secretNameOf(id), nextToken);
      if (written && written.error) return written;
    }
  } else if (existing) {
    writeSecret(secretNameOf(id), '');
  }

  const nextService = {
    id,
    name: draft.name,
    url: draft.url,
    authMode: draft.authMode,
    verifiedAt: verifiedMatch ? verifiedMatch.at : null,
    fingerprint: verifiedMatch ? fingerprint : null,
    capabilities: verifiedMatch
      ? { search: Boolean(verifiedMatch.capabilities.search), fetch: Boolean(verifiedMatch.capabilities.fetch) }
      : { search: false, fetch: false },
    tools: verifiedMatch
      ? { search: verifiedMatch.tools.search || null, fetch: verifiedMatch.tools.fetch || null }
      : { search: null, fetch: null },
  };

  state.services = existing
    ? state.services.map((service) => (service.id === id ? nextService : service))
    : [...state.services, nextService];

  const wasActive = state.activeId === id;
  if (wantActive) state.activeId = id;
  else if (wasActive) state.activeId = null;

  saveState();

  return {
    ok: true,
    service: toPublicService(nextService),
    config: getPublicConfig(),
    // 地址/凭据刚改过且没测试：配置保存成功，但不会启用。
    requiresTest: !verifiedMatch,
  };
}

/** 切换使用中的服务；同一时间只允许一个，传 null 表示停用。 */
function setActive(serviceId) {
  if (configCorrupted) return { error: 'config_corrupted' };
  if (!serviceId) {
    state.activeId = null;
    saveState();
    return { ok: true, config: getPublicConfig() };
  }
  const service = findService(serviceId);
  if (!service) return { error: '搜索服务不存在' };
  if (!service.url) return { error: '请先配置并测试搜索服务' };
  if (!isVerified(service)) return { error: '请先测试连接，通过后才能启用' };
  if (!service.tools.search) return { error: '该服务没有可用的搜索工具' };
  state.activeId = service.id;
  saveState();
  return { ok: true, config: getPublicConfig() };
}

/** 删除一个搜索服务（连同它自己的 Token 槽）。 */
function removeService(serviceId) {
  if (configCorrupted) return { error: 'config_corrupted' };
  const service = findService(serviceId);
  if (!service) return { error: '搜索服务不存在' };
  state.services = state.services.filter((item) => item.id !== service.id);
  if (state.activeId === service.id) state.activeId = null;
  writeSecret(secretNameOf(service.id), '');
  saveState();
  return { ok: true, config: getPublicConfig() };
}

/** 清除全部搜索服务与 Token（界面不默认暴露，供测试与重置使用）。 */
function clearConfig() {
  for (const service of state.services) writeSecret(secretNameOf(service.id), '');
  writeSecret(TOKEN_SECRET, '');
  state = emptyState();
  verifiedByFingerprint.clear();
  configCorrupted = false;
  pendingLegacyMigration = false;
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
  TOKEN_SECRET_PREFIX,
  MAX_SERVICES,
  bindSecretStore,
  getPublicConfig,
  getRuntime,
  getStoredToken,
  isReady,
  isConfigCorrupted,
  saveConfig,
  setActive,
  removeService,
  markVerified,
  getLastVerified,
  fingerprintOf,
  clearConfig,
};
