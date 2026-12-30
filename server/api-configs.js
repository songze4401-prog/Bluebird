/* global __dirname */
/**
 * 云岫 Bluebird — API 服务商配置持久化（api-configs.js）
 *
 * 职责：多服务商 / 多模型配置的存储与校验，**不碰网络**（连接测试在
 * model-adapter.js）。与 persona.js / presence.js 保持同一套数据目录与
 * 原子写约定。
 *
 * 密钥安全边界（重要）：
 * - 元数据（服务商 / 模型 / 默认值）落 api-configs.json，**绝不含密钥**；
 * - 密钥单独落 api-keys.json（同目录，server/data 已被 .gitignore），
 *   写入后 chmod 0600（best-effort，Windows 上权限模型有限，见报告）；
 * - 密钥只经后端读取使用，任何路由响应都只返回脱敏 keyHint；
 * - 编辑配置时 apiKey 缺省或为空串 = 保留原有密钥，绝不意外覆盖。
 *
 * 已知限制（交付报告同步说明）：api-keys.json 是**明文静态存储**，
 * 靠文件权限 + gitignore 保护，未做静态加密——加密需要主密钥，而主密钥
 * 无法硬编码（任务书禁止），安全派生方案（如部署环境 KMS / 开机口令）
 * 标记为待确认，不用"明文冒充安全实现"。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeFileAtomicSync } = require('./atomic-write');
const { logDataEvent } = require('./data-events');

// 数据目录规则与 sessions.js / presence.js / persona.js 保持一致：
// 设了 BLUEBIRD_DATA_DIR 就用它（测试隔离），否则落 server/data/。
const { DATA_DIR } = require('./data-dir');

const CONFIG_FILE = path.join(DATA_DIR, 'api-configs.json');
const KEYS_FILE = path.join(DATA_DIR, 'api-keys.json');

const CONFIG_VERSION = 1;

// 内置 DeepSeek 服务商：从环境变量派生，不落盘、不可删除、不可改名。
// 升级后无感知的关键——默认服务商/模型即内置 DeepSeek，与改造前行为一致。
const BUILTIN_PROVIDER_ID = 'deepseek';
const BUILTIN_BASE_URL = 'https://api.deepseek.com';
const BUILTIN_TEXT_MODEL = 'deepseek-chat';
const BUILTIN_VISION_MODEL = 'deepseek-flash';
// DeepSeek 官方仍接受这两个旧 ID，并将它们路由到 V4.1-Flash-1214。
const BUILTIN_FLASH_ALIASES = Object.freeze([
  'deepseek-v4-flash',
  'deepseek-v4-flash-vision-exp',
]);

// 规模上限：服务商与模型数量做硬顶，防止配置文件被刷爆
const MAX_PROVIDERS = 20;
const MAX_MODELS_PER_PROVIDER = 20;
// 窗口上限：只防「把 1e12 当成上下文窗口」这类脏数据，不代表任何真实能力。
const MAX_CONTEXT_WINDOW = 100000000;
// P2-4：下限保护。过小窗口会让 fitRequest 的裁剪循环 O(n²) 且没有实际意义，
// 低于下限的元数据一律夹紧，不让 provider 配置触发病态路径。
const MIN_CONTEXT_WINDOW = 8192;
const MAX_NAME_LEN = 50;
const MAX_BASE_URL_LEN = 200;
const MAX_API_KEY_LEN = 200;
const MAX_MODEL_ID_LEN = 64;

// 模型 ID 字符集：收敛到安全子集，避免注入路径 / 查询串 / 日志混淆
// 模型 id 允许字母数字 . _ : - / —— 末位放行 `/` 是 OpenRouter / SiliconFlow
// 类聚合供应商的官方命名习惯（如 deepseek-ai/DeepSeek-V3），不加会被
// 「模型 id 非法」挡在门外，模型页表现为「添加不了」。
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;
const PROVIDER_TYPES = Object.freeze(['openai-compatible']);

// 包体默认工具开关：模型未显式声明 tools 时按支持处理（显式 false 仍保持关闭）。
// 仅由打包后的 backend-process 注入；源码与测试默认保持保守口径。
const DEFAULT_TOOLS = process.env.BLUEBIRD_DEFAULT_TOOLS === '1';
// 发行版隐藏内置 DeepSeek 供应商：模型列表、聊天模型菜单都不再出现；
// 默认模型回退到第一个可用的自定义供应商。联网搜索 Key 入口独立保留。
const HIDE_BUILTIN_PROVIDER = process.env.BLUEBIRD_HIDE_BUILTIN_PROVIDER === '1';

function builtinProvider() {
  const key = process.env.DEEPSEEK_API_KEY || '';
  return {
    id: BUILTIN_PROVIDER_ID,
    name: 'DeepSeek（内置）',
    type: 'deepseek',
    baseUrl: BUILTIN_BASE_URL,
    builtin: true,
    enabled: true,
    keyConfigured: Boolean(key),
    models: [
      {
        id: BUILTIN_TEXT_MODEL,
        name: 'DeepSeek Chat',
        enabled: true,
        // 能力声明只写代码确实依赖且确实存在的：视觉能力（flash 原生多模态）、
        // 工具调用（Agent V1 用 deepseek-chat 的 Function Calling）。
        // deepseek-chat 不在 provider /models 返回列表中，上下文长度保持未声明；
        // Context Runtime 会把未知窗口标注为 unknown_guard，不编造数值。
        capabilities: { vision: false, tools: true },
      },
      {
        id: BUILTIN_VISION_MODEL,
        name: 'DeepSeek Flash（视觉）',
        enabled: true,
        // V4.1 Flash 同时支持视觉与工具调用（2026-11-23 实测 provider：
        // 带 tools 的 chat/completions 返回 finish_reason=tool_calls + 真实调用）。
        // 因此它可以作为单模型同时承担图文与 Agent 工具循环。
        // contextWindow 来自 provider GET /models 的真实元数据
        // （2026-10-29 实测 deepseek-flash context_window=1048576,
        //  max_output_tokens=393216, input_modalities=[text,image]）。
        contextWindow: 1048576,
        capabilities: { vision: true, tools: true },
      },
      // 「读取接口模型」从内置服务商上游同步进来的额外模型（持久化在
      // builtinModels）。能力保持未声明（不虚报），用户可后续显式开启。
      ...(state.builtinModels || []).map(model => ({ ...model })),
    ],
  };
}

function defaultState() {
  return {
    version: CONFIG_VERSION,
    defaults: {
      providerId: BUILTIN_PROVIDER_ID,
      modelId: BUILTIN_TEXT_MODEL,
    },
    providers: [],
    // 内置服务商本身不落盘（从环境变量派生），但从上游「读取接口模型」
    // 新增的额外模型必须持久化，否则重启后凭空消失。
    builtinModels: [],
  };
}

// ---- 内存态与损坏保护 ----
// 与 persona.js 同策略：配置损坏时原地只读保护，拒绝写入（不覆盖用户数据），
// 修复/删除损坏文件后才恢复可写。
let state = defaultState();
let configCorrupted = false;
let keys = {};
let keysCorrupted = false;

function ensureDataDir() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  } catch (_) {
    /* 由后续写操作报错 */
  }
}

function backupCorruptFile(file, tag) {
  // 与 memory.js 一致：损坏文件重命名为 .corrupt-<ts> 备份，再允许重建
  try {
    const stamp = Date.now();
    fs.renameSync(file, `${file}.corrupt-${stamp}`);
    logDataEvent('config-backup', `${tag} 文件损坏，已备份为 .corrupt-${stamp}`);
  } catch (error) {
    console.error(`api-configs: ${tag} 损坏文件备份失败:`, error.message);
  }
}

function loadConfigs() {
  state = defaultState();
  configCorrupted = false;

  let raw;
  try {
    raw = fs.readFileSync(CONFIG_FILE, 'utf8');
  } catch (_) {
    return; // 不存在：全默认（首次启动 / 全新部署）
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (_) {
    configCorrupted = true;
    logDataEvent('config-corrupt', 'api-configs.json 解析失败，已只读保护');
    return;
  }

  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.providers)) {
    configCorrupted = true;
    logDataEvent('config-corrupt', 'api-configs.json 结构非法，已只读保护');
    return;
  }

  // 只保留结构完整的条目；内置 id 保留给内置服务商，冲突的自定义条目丢弃
  const providers = parsed.providers
    .filter(p => p && typeof p.id === 'string' && p.id && p.id !== BUILTIN_PROVIDER_ID)
    .map(normalizeStoredProvider)
    .filter(Boolean)
    .slice(0, MAX_PROVIDERS);

  const defaults =
    parsed.defaults && typeof parsed.defaults === 'object'
      ? parsed.defaults
      : {};

  // 内置服务商的额外模型（“读取接口模型”新增的条目）。与写死的
  // BUILTIN_TEXT_MODEL / BUILTIN_VISION_MODEL 去重，并按模型规则清洗。
  const builtinModels = Array.isArray(parsed.builtinModels)
    ? parsed.builtinModels
        .filter(m => m && typeof m.id === 'string' && MODEL_ID_RE.test(m.id))
        .filter(m => m.id !== BUILTIN_TEXT_MODEL && m.id !== BUILTIN_VISION_MODEL)
        .map(m => normalizeModel(m))
        .filter(Boolean)
        .slice(0, MAX_MODELS_PER_PROVIDER - 2)
    : [];

  state = {
    version: CONFIG_VERSION,
    defaults: {
      providerId:
        typeof defaults.providerId === 'string' && defaults.providerId
          ? defaults.providerId
          : BUILTIN_PROVIDER_ID,
      modelId:
        typeof defaults.modelId === 'string' && defaults.modelId
          ? defaults.modelId
          : BUILTIN_TEXT_MODEL,
    },
    providers,
    builtinModels,
  };

  // 默认值引用的服务商/模型已不存在：回退到内置默认（不自动改用户文件，
  // 下次成功写入时自然修正；此处保证运行期始终有可用默认）
  const defProvider = findProvider(state.defaults.providerId);
  const isLegacyBuiltinFlashAlias =
    state.defaults.providerId === BUILTIN_PROVIDER_ID &&
    BUILTIN_FLASH_ALIASES.includes(state.defaults.modelId);
  if (isLegacyBuiltinFlashAlias) {
    state.defaults.modelId = BUILTIN_VISION_MODEL;
  } else if (!defProvider || !defProvider.models.some(m => m.id === state.defaults.modelId && m.enabled)) {
    state.defaults = {
      providerId: BUILTIN_PROVIDER_ID,
      modelId: BUILTIN_TEXT_MODEL,
    };
  }
}

function loadKeys() {
  keys = {};
  keysCorrupted = false;

  let raw;
  try {
    raw = fs.readFileSync(KEYS_FILE, 'utf8');
  } catch (_) {
    return;
  }

  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      for (const [id, value] of Object.entries(parsed)) {
        if (typeof value === 'string' && value) keys[id] = value;
      }
    }
  } catch (_) {
    // 密钥文件损坏：备份后按空处理（对应服务商变为"未配置密钥"，
    // 用户重新填写即可；绝不静默丢弃元数据）
    keysCorrupted = true;
    backupCorruptFile(KEYS_FILE, 'api-keys.json');
    logDataEvent('config-corrupt', 'api-keys.json 解析失败，已备份并置空');
  }
}

loadConfigs();
loadKeys();

function saveConfigs() {
  if (configCorrupted) return false;
  ensureDataDir();
  writeFileAtomicSync(
    CONFIG_FILE,
    JSON.stringify(
      {
        version: state.version,
        defaults: state.defaults,
        providers: state.providers,
        builtinModels: state.builtinModels || [],
      },
      null,
      2
    )
  );
  return true;
}

function saveKeys() {
  ensureDataDir();
  writeFileAtomicSync(KEYS_FILE, JSON.stringify(keys, null, 2));
  // 尽力收紧权限（POSIX 生效；Windows NTFS 上 chmod 基本是 no-op，
  // 防护主要靠 server/data 的 gitignore 与部署目录权限——报告已标注）
  try {
    fs.chmodSync(KEYS_FILE, 0o600);
  } catch (_) {
    /* 平台不支持：忽略 */
  }
}

// ---- 校验与归一化 ----

function normalizeStoredProvider(p) {
  if (
    typeof p.name !== 'string' ||
    typeof p.baseUrl !== 'string' ||
    !Array.isArray(p.models)
  ) {
    return null;
  }

  return {
    id: p.id,
    name: p.name.slice(0, MAX_NAME_LEN),
    type: PROVIDER_TYPES.includes(p.type) ? p.type : 'openai-compatible',
    baseUrl: p.baseUrl.slice(0, MAX_BASE_URL_LEN),
    enabled: p.enabled !== false,
    models: p.models
      .map(normalizeModel)
      .filter(Boolean)
      .slice(0, MAX_MODELS_PER_PROVIDER),
    createdAt: typeof p.createdAt === 'string' ? p.createdAt : new Date().toISOString(),
    updatedAt: typeof p.updatedAt === 'string' ? p.updatedAt : new Date().toISOString(),
  };
}

function normalizeModel(m, previous = null) {
  if (!m || typeof m.id !== 'string' || !MODEL_ID_RE.test(m.id)) return null;

  const previousCaps =
    previous && previous.capabilities && typeof previous.capabilities === 'object'
      ? previous.capabilities
      : {};
  const caps =
    m.capabilities && typeof m.capabilities === 'object'
      ? m.capabilities
      : previousCaps;
  function normalizeCapabilitySource(key) {
    const field = `${key}CapabilitySource`;
    if (m[field] === 'manual' || m[field] === 'provider_models') return m[field];
    if (previous && (previous[field] === 'manual' || previous[field] === 'provider_models')) {
      return previous[field];
    }
    // 旧配置中已保存的能力值没有来源字段，视为本地设置以免同步悄然改写。
    return m.capabilities && typeof m.capabilities[key] === 'boolean' ? 'manual' : undefined;
  }
  const visionCapabilitySource = normalizeCapabilitySource('vision');
  const toolsCapabilitySource = normalizeCapabilitySource('tools');
  const reasoningCapabilitySource = normalizeCapabilitySource('reasoning');

  // 上下文窗口：只接受有限正整数；PATCH 未提交时保留上一次的值与来源/时间，
  // 否则用户改一次名字就把已同步的窗口元数据丢了，退化成保守护栏。
  const windowCandidate = Number.isFinite(Number(m.contextWindow))
    ? Number(m.contextWindow)
    : previous && Number.isFinite(previous.contextWindow)
      ? previous.contextWindow
      : null;
  const contextWindow =
    windowCandidate && windowCandidate > 0
      ? Math.max(MIN_CONTEXT_WINDOW, Math.min(Math.floor(windowCandidate), MAX_CONTEXT_WINDOW))
      : undefined;
  const contextWindowSource =
    contextWindow && typeof m.contextWindowSource === 'string'
      ? m.contextWindowSource.slice(0, 40)
      : contextWindow
        ? (previous && previous.contextWindowSource) || 'manual'
        : undefined;

  return {
    id: m.id.slice(0, MAX_MODEL_ID_LEN),
    // PATCH 只提交 id 时必须保留已有名称/能力，不能静默把 tools/vision/reasoning 关掉。
    name:
      typeof m.name === 'string'
        ? m.name.slice(0, MAX_NAME_LEN)
        : previous && typeof previous.name === 'string'
          ? previous.name
          : m.id,
    enabled:
      typeof m.enabled === 'boolean'
        ? m.enabled
        : previous
          ? previous.enabled !== false
          : true,
    // 只接受布尔能力；缺省 = 未知 = 不支持（调用方按不支持处理，不虚报）
    // tools：Tool Calling 支持。reasoning：允许 reasoning_content 作为空 content 的兜底。
    capabilities: {
      vision: caps.vision === true,
      tools: caps.tools === true || (caps.tools === undefined && DEFAULT_TOOLS),
      reasoning: caps.reasoning === true,
    },
    ...(visionCapabilitySource ? { visionCapabilitySource } : {}),
    ...(toolsCapabilitySource ? { toolsCapabilitySource } : {}),
    ...(reasoningCapabilitySource ? { reasoningCapabilitySource } : {}),
    ...(contextWindow ? { contextWindow } : {}),
    ...(contextWindowSource ? { contextWindowSource } : {}),
    ...(contextWindow && previous && previous.contextWindowSyncedAt
      ? { contextWindowSyncedAt: previous.contextWindowSyncedAt }
      : {}),
  };
}

function validateProviderInput(input, { requireKey }) {
  const errors = [];

  if (!input || typeof input !== 'object') {
    return { errors: ['请求体必须是对象'] };
  }

  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name) errors.push('name 不能为空');
  else if (name.length > MAX_NAME_LEN) errors.push(`name 长度不能超过 ${MAX_NAME_LEN}`);

  const baseUrl = typeof input.baseUrl === 'string' ? input.baseUrl.trim() : '';
  if (!baseUrl) errors.push('baseUrl 不能为空');
  else if (baseUrl.length > MAX_BASE_URL_LEN)
    errors.push(`baseUrl 长度不能超过 ${MAX_BASE_URL_LEN}`);

  const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
  if (requireKey && !apiKey) errors.push('apiKey 不能为空');
  if (apiKey.length > MAX_API_KEY_LEN)
    errors.push(`apiKey 长度不能超过 ${MAX_API_KEY_LEN}`);

  const models = Array.isArray(input.models) ? input.models : [];
  if (!models.length) errors.push('至少需要一个模型');
  else if (models.length > MAX_MODELS_PER_PROVIDER)
    errors.push(`单个服务商最多 ${MAX_MODELS_PER_PROVIDER} 个模型`);
  else {
    const seen = new Set();
    for (const m of models) {
      if (!m || typeof m.id !== 'string' || !MODEL_ID_RE.test(m.id)) {
        errors.push(`模型 id 非法：${JSON.stringify(m && m.id)}（允许字母数字 . _ : -）`);
        continue;
      }
      if (seen.has(m.id)) {
        errors.push(`模型 id 重复：${m.id}`);
        continue;
      }
      seen.add(m.id);
    }
  }

  return { errors, value: { name, baseUrl, apiKey, models } };
}

// ---- 对外只读视图（脱敏） ----

function keyHint(key) {
  if (!key) return null;
  if (key.length <= 8) return '****';
  return `${key.slice(0, 3)}...${key.slice(-4)}`;
}

function publicProvider(provider) {
  if (!provider) return null;

  const key = getProviderKey(provider.id);

  return {
    id: provider.id,
    name: provider.name,
    type: provider.type,
    baseUrl: provider.baseUrl,
    builtin: Boolean(provider.builtin),
    enabled: provider.enabled !== false,
    keyConfigured: Boolean(key),
    keyHint: keyHint(key),
    models: provider.models.map(m => ({ ...m, capabilities: { ...m.capabilities } })),
    createdAt: provider.createdAt,
    updatedAt: provider.updatedAt,
  };
}

function findProvider(id) {
  if (id === BUILTIN_PROVIDER_ID) return HIDE_BUILTIN_PROVIDER ? null : builtinProvider();
  return state.providers.find(p => p.id === id) || null;
}

/**
 * 服务商列表（含内置；发行版可通过 BLUEBIRD_HIDE_BUILTIN_PROVIDER 隐藏内置）。
 * 永远不含完整密钥。
 */
function listModelProviders() {
  const providers = HIDE_BUILTIN_PROVIDER
    ? [...state.providers]
    : [builtinProvider(), ...state.providers];
  return providers.map(publicProvider);
}

function getModelProvider(id) {
  return publicProvider(findProvider(String(id || '')));
}

function getDefaults() {
  if (HIDE_BUILTIN_PROVIDER && state.defaults.providerId === BUILTIN_PROVIDER_ID) {
    // 内置供应商隐藏后，默认模型回退到第一个有启用模型的自定义供应商；
    // 优先选已配置 Key 的供应商，避免回退到一个必然报错的模型。
    const candidates = state.providers.filter(
      provider => provider.enabled !== false && (provider.models || []).some(model => model.enabled !== false)
    );
    const preferred = candidates.find(provider => Boolean(getProviderKey(provider.id))) || candidates[0];
    const model = preferred && (preferred.models || []).find(item => item.enabled !== false);
    if (preferred && model) return { providerId: preferred.id, modelId: model.id };
    return { providerId: '', modelId: '' };
  }
  return { ...state.defaults };
}

function isConfigCorrupted() {
  return configCorrupted;
}

// ---- 内部：仅适配层可用，绝不进路由响应 ----

function getProviderKey(id) {
  if (id === BUILTIN_PROVIDER_ID) {
    // 设置页保存的内置 Key 优先；环境变量保留为部署时的兜底。
    return keys[BUILTIN_PROVIDER_ID] || process.env.DEEPSEEK_API_KEY || '';
  }
  return keys[id] || '';
}

/**
 * 内置 DeepSeek Key：打包版没有 .env，联网搜索（DeepSeek Tools API）需要
 * 在设置里单独录入。传空串表示清除。
 */
function setBuiltinKey(apiKey) {
  if (configCorrupted) return { error: 'config_corrupted' };
  const value = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (value.length > MAX_API_KEY_LEN) {
    return { error: `API Key 长度不能超过 ${MAX_API_KEY_LEN}` };
  }
  if (value) keys[BUILTIN_PROVIDER_ID] = value;
  else delete keys[BUILTIN_PROVIDER_ID];
  saveKeys();
  return { ok: true, apiKeySet: Boolean(getProviderKey(BUILTIN_PROVIDER_ID)) };
}

// 通用本地密钥（非模型服务商）：自定义搜索 MCP 的 Bearer Token 等。
// 与模型密钥同文件、同权限，只在后端内部使用；任何路由响应都不得下发。
const MAX_SECRET_LEN = 4096;

function getSecret(name) {
  const slot = `secret:${String(name || '')}`;
  return keys[slot] || '';
}

function setSecret(name, value) {
  if (configCorrupted) return { error: 'config_corrupted' };
  const slot = `secret:${String(name || '')}`;
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length > MAX_SECRET_LEN) {
    return { error: `密钥长度不能超过 ${MAX_SECRET_LEN}` };
  }
  if (text) keys[slot] = text;
  else delete keys[slot];
  saveKeys();
  return { ok: true, apiKeySet: Boolean(text) };
}

// ---- 变更操作 ----

function addModelProvider(input) {
  if (configCorrupted) return { error: 'config_corrupted' };
  if (state.providers.length >= MAX_PROVIDERS) {
    return { error: `服务商数量已达上限（${MAX_PROVIDERS}）` };
  }

  const { errors, value } = validateProviderInput(input, { requireKey: true });
  if (errors.length) return { error: errors.join('；') };

  const now = new Date().toISOString();
  const provider = {
    id: crypto.randomUUID(),
    name: value.name,
    type: 'openai-compatible',
    baseUrl: value.baseUrl,
    enabled: true,
    models: value.models.map(m => normalizeModel(m)),
    createdAt: now,
    updatedAt: now,
  };

  state.providers.push(provider);
  keys[provider.id] = value.apiKey;
  saveConfigs();
  saveKeys();

  return { provider: publicProvider(provider) };
}

function updateModelProvider(id, patch) {
  if (configCorrupted) return { error: 'config_corrupted' };

  const target = String(id || '');
  if (target === BUILTIN_PROVIDER_ID) {
    return { error: '内置 DeepSeek 服务商不可编辑' };
  }

  const provider = state.providers.find(p => p.id === target);
  if (!provider) return { error: 'not_found' };

  const body = patch && typeof patch === 'object' ? patch : {};

  // 局部更新：只校验出现的字段。apiKey 缺省或空串 = 保留原密钥。
  const next = { ...provider };

  if (body.name !== undefined) {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name) return { error: 'name 不能为空' };
    if (name.length > MAX_NAME_LEN) return { error: `name 长度不能超过 ${MAX_NAME_LEN}` };
    next.name = name;
  }

  if (body.baseUrl !== undefined) {
    const baseUrl = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : '';
    if (!baseUrl) return { error: 'baseUrl 不能为空' };
    if (baseUrl.length > MAX_BASE_URL_LEN)
      return { error: `baseUrl 长度不能超过 ${MAX_BASE_URL_LEN}` };
    next.baseUrl = baseUrl;
  }

  if (body.models !== undefined) {
    const models = Array.isArray(body.models) ? body.models : [];
    if (!models.length) return { error: '至少需要一个模型' };
    if (models.length > MAX_MODELS_PER_PROVIDER)
      return { error: `单个服务商最多 ${MAX_MODELS_PER_PROVIDER} 个模型` };

    const seen = new Set();
    for (const m of models) {
      if (!m || typeof m.id !== 'string' || !MODEL_ID_RE.test(m.id)) {
        return { error: `模型 id 非法：${JSON.stringify(m && m.id)}` };
      }
      if (seen.has(m.id)) return { error: `模型 id 重复：${m.id}` };
      seen.add(m.id);
    }
    const previousModels = new Map(provider.models.map(model => [model.id, model]));
    next.models = models.map(model =>
      normalizeModel(model, previousModels.get(model.id) || null)
    );
  }

  // 默认服务商被禁用 / 默认模型被摘掉：拒绝，避免默认指向不可用目标
  const willBeDefault =
    state.defaults.providerId === provider.id &&
    (next.enabled === false ||
      (body.models !== undefined &&
        !next.models.some(m => m.id === state.defaults.modelId && m.enabled)));

  if (willBeDefault) {
    return { error: '不能禁用当前默认服务商或移除其默认模型，请先切换默认模型' };
  }

  if (body.enabled !== undefined) next.enabled = body.enabled === true;

  next.updatedAt = new Date().toISOString();

  // 先落密钥（若提供），再落元数据：任一步失败都不会出现"元数据新、密钥旧"的错位
  if (typeof body.apiKey === 'string' && body.apiKey.trim()) {
    if (body.apiKey.trim().length > MAX_API_KEY_LEN) {
      return { error: `apiKey 长度不能超过 ${MAX_API_KEY_LEN}` };
    }
    keys[provider.id] = body.apiKey.trim();
    saveKeys();
  }

  Object.assign(provider, next);
  saveConfigs();

  return { provider: publicProvider(provider) };
}

/**
 * 把服务商 GET /models 返回的窗口元数据同步进已保存的服务商模型记录。
 * 只写服务商声明的数值，并记下来源与同步时间；没声明的模型保持未声明，
 * 由 Context Runtime 标注 unknown_guard——绝不因为「测试连通了」就编一个窗口。
 * 内置 DeepSeek 的窗口在代码里按实测值声明，不接受运行时覆盖。
 */
function applyProviderModelMetadata(id, models) {
  if (configCorrupted) return { error: 'config_corrupted', updated: [], rejected: [] };
  const target = String(id || '');
  if (target === BUILTIN_PROVIDER_ID) {
    // 写死的两个模型窗口由代码管理，不接受运行时覆盖；但「读取接口模型」
    // 新同步进来的 builtinModels 允许写服务商真实声明的窗口。
    const list = Array.isArray(models) ? models : [];
    const declared = new Map();
    for (const item of list) {
      if (!item || typeof item.id !== 'string' || !item.id) continue;
      const value = Number(item.contextWindow);
      declared.set(item.id, Number.isFinite(value) && value > 0 ? Math.floor(value) : null);
    }

    const syncedAt = new Date().toISOString();
    const updated = [];
    const rejected = [];
    const extra = state.builtinModels || [];
    for (const [id, value] of declared.entries()) {
      const model = extra.find(m => m.id === id);
      if (!model) {
        rejected.push({ id, reason: 'builtin_managed' });
        continue;
      }
      if (!value) {
        rejected.push({ id, reason: 'no_window_in_metadata' });
        continue;
      }
      model.contextWindow = Math.max(MIN_CONTEXT_WINDOW, Math.min(value, MAX_CONTEXT_WINDOW));
      model.contextWindowSource = 'provider_models';
      model.contextWindowSyncedAt = syncedAt;
      updated.push({ id, contextWindow: model.contextWindow });
    }

    if (updated.length) saveConfigs();
    return { error: null, updated, rejected };
  }
  const provider = state.providers.find(p => p.id === target);
  if (!provider) return { error: 'provider_not_found', updated: [], rejected: [] };
  if (!Array.isArray(models)) {
    return { error: 'invalid_models', updated: [], rejected: [] };
  }

  const declared = new Map();
  for (const item of models) {
    if (!item || typeof item.id !== 'string' || !item.id) continue;
    const value = Number(item.contextWindow);
    declared.set(item.id, Number.isFinite(value) && value > 0 ? Math.floor(value) : null);
  }

  const syncedAt = new Date().toISOString();
  const updated = [];
  const rejected = [];
  for (const model of provider.models) {
    if (!declared.has(model.id)) continue;
    const value = declared.get(model.id);
    if (!value) {
      rejected.push({ id: model.id, reason: 'no_window_in_metadata' });
      continue;
    }
    model.contextWindow = Math.max(MIN_CONTEXT_WINDOW, Math.min(value, MAX_CONTEXT_WINDOW));
    model.contextWindowSource = 'provider_models';
    model.contextWindowSyncedAt = syncedAt;
    updated.push({ id: model.id, contextWindow: model.contextWindow });
  }

  if (updated.length) {
    provider.updatedAt = syncedAt;
    saveConfigs();
  }
  return { error: null, updated, rejected };
}

/**
 * 「读取接口模型」：把服务商 GET /models 返回的模型列表合并进本地记录。
 * 只新增本地没有的模型（name 暂用 id 占位），已存的模型一个都不动——
 * 窗口元数据由 /test 的 applyProviderModelMetadata 负责，这里绝不编造。
 * 内置 DeepSeek：写死的两个模型不可增删，但允许从上游同步新增额外模型
 * （持久化在 state.builtinModels）。
 */
function addProviderModelsFromUpstream(id, upstreamModels) {
  if (configCorrupted) return { error: 'config_corrupted', added: [] };
  const target = String(id || '');
  if (!Array.isArray(upstreamModels)) return { error: 'invalid_models', added: [] };

  function explicitCapabilities(item) {
    const raw = item && item.capabilities && typeof item.capabilities === 'object'
      ? item.capabilities
      : {};
    const result = {};
    for (const key of ['vision', 'tools', 'reasoning']) {
      if (typeof raw[key] === 'boolean') result[key] = raw[key];
    }
    return Object.keys(result).length ? result : null;
  }

  function mergeCapabilities(model, incoming) {
    if (!incoming) return false;
    if (!model.capabilities || typeof model.capabilities !== 'object') model.capabilities = {};
    let changed = false;
    for (const key of ['vision', 'tools', 'reasoning']) {
      if (typeof incoming[key] !== 'boolean') continue;
      const sourceField = `${key}CapabilitySource`;
      if (model[sourceField] === 'manual') continue;
      if (model.capabilities[key] !== incoming[key]) {
        model.capabilities[key] = incoming[key];
        changed = true;
      }
      if (model[sourceField] !== 'provider_models') {
        model[sourceField] = 'provider_models';
        changed = true;
      }
    }
    return changed;
  }

  function newModel(item, capabilities) {
    return normalizeModel({
      id: item.id,
      name: item.name || item.id,
      enabled: true,
      ...(capabilities ? { capabilities } : {}),
      ...(capabilities && typeof capabilities.vision === 'boolean'
        ? { visionCapabilitySource: 'provider_models' }
        : {}),
      ...(capabilities && typeof capabilities.tools === 'boolean'
        ? { toolsCapabilitySource: 'provider_models' }
        : {}),
      ...(capabilities && typeof capabilities.reasoning === 'boolean'
        ? { reasoningCapabilitySource: 'provider_models' }
        : {}),
    });
  }

  // 内置服务商：只允许「读取上游新增」，不允许删除/改名写死的两个模型。
  // 新增条目持久化在 state.builtinModels，重启后仍存在。
  if (target === BUILTIN_PROVIDER_ID) {
    const known = new Set([
      BUILTIN_TEXT_MODEL,
      BUILTIN_VISION_MODEL,
      ...BUILTIN_FLASH_ALIASES,
      ...(state.builtinModels || []).map(model => model.id),
    ]);
    const added = [];
    const updated = [];
    for (const item of upstreamModels) {
      if (!item || typeof item.id !== 'string' || !MODEL_ID_RE.test(item.id)) continue;
      const capabilities = explicitCapabilities(item);
      const existing = (state.builtinModels || []).find(model => model.id === item.id);
      if (existing) {
        if (mergeCapabilities(existing, capabilities)) updated.push({ id: item.id });
        continue;
      }
      if (known.has(item.id)) continue;
      if (2 + (state.builtinModels || []).length >= MAX_MODELS_PER_PROVIDER) break;
      const model = newModel(item, capabilities);
      if (!model) continue;
      if (!Array.isArray(state.builtinModels)) state.builtinModels = [];
      state.builtinModels.push(model);
      added.push({ id: item.id });
      known.add(item.id);
    }
    if (added.length || updated.length) saveConfigs();
    return { error: null, added, updated };
  }

  const provider = state.providers.find(p => p.id === target);
  if (!provider) return { error: 'provider_not_found', added: [] };

  const known = new Set(provider.models.map(m => m.id));
  const added = [];
  const updated = [];
  for (const item of upstreamModels) {
    if (!item || typeof item.id !== 'string' || !MODEL_ID_RE.test(item.id)) continue;
    const capabilities = explicitCapabilities(item);
    const existing = provider.models.find(model => model.id === item.id);
    if (existing) {
      if (mergeCapabilities(existing, capabilities)) updated.push({ id: item.id });
      continue;
    }
    if (known.has(item.id)) continue;
    if (provider.models.length >= MAX_MODELS_PER_PROVIDER) break;
    const model = newModel(item, capabilities);
    if (!model) continue;
    provider.models.push(model);
    added.push({ id: item.id });
    known.add(item.id);
  }

  if (added.length || updated.length) {
    provider.updatedAt = new Date().toISOString();
    saveConfigs();
  }
  return { error: null, added, updated };
}

function deleteModelProvider(id) {
  if (configCorrupted) return { error: 'config_corrupted' };

  const target = String(id || '');
  if (target === BUILTIN_PROVIDER_ID) {
    return { error: '内置 DeepSeek 服务商不可删除' };
  }

  const index = state.providers.findIndex(p => p.id === target);
  if (index === -1) return { error: 'not_found' };

  if (state.defaults.providerId === target) {
    return { error: '不能删除当前默认服务商，请先切换默认模型' };
  }

  state.providers.splice(index, 1);
  delete keys[target];
  saveConfigs();
  saveKeys();

  return { ok: true };
}

function deleteModelFromProvider(providerId, modelId) {
  if (configCorrupted) return { error: 'config_corrupted' };

  const targetProvider = String(providerId || '');
  const targetModel = String(modelId || '');
  if (targetProvider === BUILTIN_PROVIDER_ID) {
    return { error: '内置服务商的模型不可删除' };
  }
  const provider = findProvider(targetProvider);
  if (!provider) return { error: 'not_found' };

  const index = provider.models.findIndex(m => m.id === targetModel);
  if (index === -1) return { error: 'not_found' };
  const defaults = state.defaults || {};
  if (defaults.providerId === targetProvider && defaults.modelId === targetModel) {
    return { error: '不能删除当前默认模型，请先切换默认模型' };
  }

  // 最后一个模型：删掉它供应商就空了，没有存在意义——直接连供应商一起删
  //（默认保护上面已挡，keys 里的密钥同步清理）。此前这里拒绝删除，
  // 单模型供应商的「删除模型」在模型页表现为怎么点都删不掉。
  if (provider.models.length <= 1) {
    const providerIndex = state.providers.findIndex(p => p.id === targetProvider);
    state.providers.splice(providerIndex, 1);
    delete keys[targetProvider];
    saveConfigs();
    saveKeys();
    return { ok: true, providerRemoved: true };
  }

  provider.models.splice(index, 1);
  provider.updatedAt = new Date().toISOString();
  saveConfigs();
  return { ok: true };
}

function setDefaultModel(input) {
  if (configCorrupted) return { error: 'config_corrupted' };

  const providerId = input && typeof input.providerId === 'string' ? input.providerId : '';
  const modelId = input && typeof input.modelId === 'string' ? input.modelId : '';

  const provider = findProvider(providerId);
  if (!provider) return { error: '服务商不存在' };
  if (provider.enabled === false) return { error: '服务商已禁用' };

  const legacyFlashAlias =
    provider.id === BUILTIN_PROVIDER_ID && BUILTIN_FLASH_ALIASES.includes(modelId);
  const model = provider.models.find(m => m.id === modelId) ||
    (legacyFlashAlias ? provider.models.find(m => m.id === BUILTIN_VISION_MODEL) : null);
  if (!model) return { error: '模型不存在' };
  if (model.enabled === false) return { error: '模型已禁用' };

  state.defaults = { providerId: provider.id, modelId: model.id };
  saveConfigs();

  return { defaults: getDefaults() };
}

function setProviderEnabled(id, enabled) {
  if (configCorrupted) return { error: 'config_corrupted' };

  const target = String(id || '');
  if (target === BUILTIN_PROVIDER_ID) {
    return { error: '内置 DeepSeek 服务商不可禁用（保证零配置可运行）' };
  }

  const provider = state.providers.find(p => p.id === target);
  if (!provider) return { error: 'not_found' };

  if (enabled === false && state.defaults.providerId === target) {
    return { error: '不能禁用当前默认服务商，请先切换默认模型' };
  }

  provider.enabled = enabled === true;
  provider.updatedAt = new Date().toISOString();
  saveConfigs();

  return { provider: publicProvider(provider) };
}

module.exports = {
  MIN_CONTEXT_WINDOW,
  MAX_CONTEXT_WINDOW,
  BUILTIN_PROVIDER_ID,
  BUILTIN_BASE_URL,
  BUILTIN_TEXT_MODEL,
  BUILTIN_VISION_MODEL,
  BUILTIN_FLASH_ALIASES,
  CONFIG_FILE,
  KEYS_FILE,
  builtinProvider,
  listModelProviders,
  getModelProvider,
  findProvider,
  getDefaults,
  isConfigCorrupted,
  getProviderKey,
  setBuiltinKey,
  getSecret,
  setSecret,
  addModelProvider,
  updateModelProvider,
  applyProviderModelMetadata,
  addProviderModelsFromUpstream,
  deleteModelProvider,
  deleteModelFromProvider,
  setDefaultModel,
  setProviderEnabled,
  keyHint,
};
