/**
 * 云岫 Bluebird — 统一模型适配层（model-adapter.js）
 *
 * 职责：把"服务商配置"变成"可用的模型调用"，对上层（/chat、/chat/stream、
 * 连接测试）只暴露统一入口：
 *
 *   createChatCompletion({ providerId, modelId, messages, stream, ... })
 *     → 非流式返回 completion；stream:true 返回 async iterable（SSE 增量）
 *   classifyError(error) → { kind, status, message }（脱敏，可安全回给客户端）
 *   testProviderConnection(providerId) → 连接与模型可用性探测（限时 + 限体）
 *
 * 设计约束（任务书）：
 * - 服务商配置与调用逻辑解耦：本模块不认识"有哪些服务商"，只认 api-configs
 *   给的 provider 对象（id/baseUrl/models/key）；
 * - 复用 openai SDK（OpenAI Chat Completions 兼容格式，DeepSeek 亦兼容），
 *   不重复实现记忆 / 人格 / 情绪注入——那些仍在 index.js 原有流水里；
 * - 能力不虚报：vision/tools/reasoning 只在模型显式声明 true 时使用；
 * - 自定义 Base URL 的 SSRF 防护：保存校验 + 连接测试 + 调用前解析三重把关，
 *   阻断环回 / 私网 / 链路本地 / 云元数据地址（详见 assertPublicUrl）。
 *
 * 已知限制（交付报告同步说明）：
 * - 自定义 Provider 在每次聊天调用前重新解析并校验，连接固定到本次解析出的
 *   公网地址（保留 hostname 的 Host/SNI），不跟随重定向；内置 DeepSeek 的
 *   baseURL 是硬编码常量，跳过 DNS。
 * - 测试旁路 BLUEBIRD_ALLOW_PRIVATE_BASE_URL=1 会跳过内网拦截，仅供
 *   本地 mock 服务商测试使用，生产环境绝不允许设置（启动时有警告）。
 */
const dns = require('dns').promises;
const net = require('net');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const { Readable } = require('stream');
const { URL } = require('url');
const OpenAI = require('openai');
const monitoring = require('./monitoring');
const throttlePolicy = require('./agents/throttle-policy');
const circuitBreaker = require('./agents/circuit-breaker');

const {
  findProvider,
  getProviderKey,
  getDefaults,
  BUILTIN_PROVIDER_ID,
  BUILTIN_VISION_MODEL,
  BUILTIN_FLASH_ALIASES,
} = require('./api-configs');

// ---- 错误分类 ----
// kind 语义（任务书要求区分连接失败 / 限流 / 超时 / 模型生成失败）：
//   auth        服务商拒绝了密钥（401/403）
//   rate_limit  服务商限流（429）
//   timeout     超时（连接或读取）
//   connection  网络层连不上（DNS / 连接被拒等）
//   server      服务商 5xx
//   model       模型侧错误（上游 4xx 的业务错误，如模型不存在）
//   bad_request 请求格式被拒（如图片放错了消息位）
//   not_configured 没有可用密钥 / 服务商
//   provider_not_found / provider_disabled / model_not_found / model_disabled 本地配置错误
//   empty_response 上游成功但未返回有效正文
//   capability  请求了模型未声明支持的能力（本地拦截，未发请求）
const ERROR_STATUS = Object.freeze({
  auth: 502,
  rate_limit: 429,
  timeout: 504,
  connection: 502,
  server: 502,
  model: 502,
  bad_request: 400,
  not_configured: 500,
  provider_not_found: 400,
  provider_disabled: 503,
  model_not_found: 400,
  model_disabled: 409,
  empty_response: 502,
  capability: 400,
  cancelled: 499,
});

const ERROR_MESSAGE = Object.freeze({
  auth: '模型服务商拒绝了 API Key',
  rate_limit: '模型服务商限流，请稍后再试',
  timeout: '模型服务商响应超时',
  connection: '无法连接模型服务商',
  server: '模型服务商内部错误',
  model: '模型返回错误',
  bad_request: '请求格式不被模型服务商接受',
  not_configured: '未配置可用的模型服务商',
  provider_not_found: '模型服务商不存在',
  provider_disabled: '模型服务商已禁用',
  model_not_found: '模型不存在',
  model_disabled: '模型已禁用',
  empty_response: '模型没有返回有效内容',
  capability: '当前模型不支持该能力',
  cancelled: '客户端已断开，模型调用已取消',
});

class ModelCallError extends Error {
  constructor(kind, detail, messageOverride) {
    super(messageOverride || ERROR_MESSAGE[kind] || '模型调用失败');
    this.name = 'ModelCallError';
    this.kind = kind;
    this.status = ERROR_STATUS[kind] || 502;
    this.detail = detail || '';
  }
}

// ---- 密钥脱敏 ----
// 任何对外的 message / 日志都过这道 scrub，确保密钥不泄露。
function scrub(text, key) {
  if (!key || typeof text !== 'string') return text;
  return text.split(key).join('***');
}

// ---- SSRF 防护 ----

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'ip6-localhost',
  'ip6-loopback',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
]);

const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa'];

// 测试旁路：仅本地 mock 服务商使用。默认关闭；开启时启动警告（见文件尾部）。
// 运行时逐次读取（非常量）：环境变更即时生效，也便于测试在进程内切换。
function allowPrivateBaseUrl() {
  return process.env.BLUEBIRD_ALLOW_PRIVATE_BASE_URL === '1';
}

function ipv4ToInt(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    value = value * 256 + n;
  }
  return value;
}

function isPrivateIPv4(ip) {
  const value = ipv4ToInt(ip);
  if (value === null) return true; // 解析不了的一律按私网处理（保守）

  const inRange = (base, bits) => {
    // 位运算坑：JS 的 & 返回有符号 int32，>>> 0 才转无符号。
    // 两侧必须都转无符号再比较，否则 base 最高位为 1 的网段
    // （172.16/12、192.168/16、169.254/16 等）会因符号永远不相等，
    // 导致私网拦截静默失效。
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return ((value & mask) >>> 0) === ((base & mask) >>> 0);
  };

  return (
    inRange(0x00000000, 8) || // 0.0.0.0/8  "本网络"
    inRange(0x0a000000, 8) || // 10.0.0.0/8  私网
    inRange(0x64400000, 10) || // 100.64.0.0/10 CGNAT
    inRange(0x7f000000, 8) || // 127.0.0.0/8 环回
    inRange(0xa9fe0000, 16) || // 169.254.0.0/16 链路本地（云元数据 169.254.169.254 在此）
    inRange(0xac100000, 12) || // 172.16.0.0/12 私网
    inRange(0xc0a80000, 16) || // 192.168.0.0/16 私网
    inRange(0xc0000000, 24) || // 192.0.2.0/24 文档
    inRange(0xf0000000, 4) // 240.0.0.0/4 保留
  );
}

function isPrivateIPv6(ip) {
  const lower = ip.toLowerCase().replace(/^\[|\]$/g, '');

  if (lower === '::' || lower === '::1') return true; // 未指定 / 环回
  if (lower.startsWith('fe80:')) return true; // 链路本地
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // ULA
  if (lower.startsWith('ff')) return true; // 组播
  if (lower.startsWith('::ffff:')) {
    // IPv4-mapped：按内嵌 IPv4 判断
    const mapped = lower.slice(7);
    if (mapped.includes('.')) return isPrivateIPv4(mapped);
    return false;
  }
  return false;
}

function isPrivateAddress(address) {
  if (address.includes(':')) return isPrivateIPv6(address);
  return isPrivateIPv4(address);
}

/**
 * 校验并解析 Base URL。返回 { url, addresses }。
 * 抛出 ModelCallError('bad_request')——URL 非法一律按请求错误，
 * 由路由层转 400，不发出任何请求。
 */
async function assertPublicUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new ModelCallError('bad_request', 'baseUrl 为空');
  }

  let url;
  try {
    url = new URL(rawUrl.trim());
  } catch (_) {
    throw new ModelCallError('bad_request', `baseUrl 不是合法 URL：${rawUrl}`);
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ModelCallError('bad_request', `baseUrl 仅支持 http/https：${url.protocol}`);
  }

  if (url.username || url.password) {
    throw new ModelCallError('bad_request', 'baseUrl 不允许携带用户凭据');
  }

  const hostname = url.hostname.toLowerCase();

  if (BLOCKED_HOSTNAMES.has(hostname)) {
    throw new ModelCallError('bad_request', `baseUrl 主机名被禁止：${hostname}`);
  }
  if (BLOCKED_HOST_SUFFIXES.some(suffix => hostname.endsWith(suffix))) {
    throw new ModelCallError('bad_request', `baseUrl 主机名被禁止：${hostname}`);
  }

  // 字面量 IP 直接判断；域名解析后逐一判断（取第一个 A/AAAA 也可能翻车，
  // 必须全量）
  let addresses = [];
  if (net.isIP(hostname)) {
    addresses = [hostname];
  } else {
    try {
      const records = await dns.lookup(hostname, { all: true });
      addresses = records.map(r => r.address);
    } catch (_) {
      throw new ModelCallError('bad_request', `baseUrl 域名无法解析：${hostname}`);
    }
  }

  if (!addresses.length) {
    throw new ModelCallError('bad_request', `baseUrl 域名无法解析：${hostname}`);
  }

  if (allowPrivateBaseUrl()) {
    // 测试旁路：本地 mock 服务商（127.0.0.1 等）放行。生产环境禁止设置
    // 该变量——启动时已有警告（见文件尾部）。
    console.warn(
      `[model-adapter] BLUEBIRD_ALLOW_PRIVATE_BASE_URL=1：已跳过内网拦截（${hostname} -> ${addresses.join(', ')}）——仅限测试`
    );
  } else {
    for (const address of addresses) {
      if (isPrivateAddress(address)) {
        throw new ModelCallError(
          'bad_request',
          `baseUrl 指向内网/保留地址（${address}），已拦截`
        );
      }
    }
  }

  return { url, addresses };
}

function pinnedLookup(addresses) {
  const records = [...new Set(addresses || [])]
    .filter(address => net.isIP(address))
    .map(address => ({ address, family: net.isIP(address) }));
  if (!records.length) return undefined;
  return (hostname, options, callback) => {
    if (options && options.all) {
      callback(null, records);
      return;
    }
    callback(null, records[0].address, records[0].family);
  };
}

function abortError() {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

// 用调用期解析出的地址建立连接，保留原 hostname 作为 Host/SNI。
// 这样 DNS 在复验后即使被重绑定，本次连接也不会改连到别的 IP。
function createPinnedFetch(baseUrl, addressSource) {
  const base = new URL(baseUrl);
  const resolveAddresses =
    typeof addressSource === 'function'
      ? addressSource
      : async () => addressSource;

  return async function pinnedFetch(input, init = {}) {
    const target = new URL(String(input));
    if (target.origin !== base.origin) {
      throw new TypeError('pinned fetch origin mismatch');
    }

    const lookup = pinnedLookup(await resolveAddresses());
    if (!lookup) {
      throw new ModelCallError('bad_request', 'Provider 没有可固定的公网地址');
    }

    const headers = {};
    new Headers(init.headers || {}).forEach((value, key) => {
      headers[key] = value;
    });
    // 自定义 fetch 不经过 undici 的自动解压；显式要求 identity，避免
    // 服务商回 gzip 后 JSON 解析失败。
    delete headers['accept-encoding'];
    delete headers['Accept-Encoding'];

    let body = null;
    if (init.body !== undefined && init.body !== null) {
      if (typeof init.body === 'string') body = Buffer.from(init.body);
      else if (Buffer.isBuffer(init.body)) body = init.body;
      else if (init.body instanceof Uint8Array) body = Buffer.from(init.body);
      else if (typeof init.body.getReader === 'function') {
        body = Buffer.from(await new Response(init.body).arrayBuffer());
      } else {
        body = Buffer.from(String(init.body));
      }
      if (!headers['content-length'] && !headers['Content-Length']) {
        headers['content-length'] = String(body.length);
      }
    }

    const transport = target.protocol === 'https:' ? https : http;
    const hostname = target.hostname.replace(/^\[|\]$/g, '');
    const options = {
      method: String(init.method || 'GET').toUpperCase(),
      hostname,
      path: `${target.pathname}${target.search}`,
      headers,
      lookup,
      ...(target.port ? { port: target.port } : {}),
      ...(target.protocol === 'https:' ? { servername: hostname } : {}),
    };

    return await new Promise((resolve, reject) => {
      let settled = false;
      let response = null;
      const cleanup = () => {
        if (init.signal) init.signal.removeEventListener('abort', onAbort);
      };
      const finishError = error => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };

      const request = transport.request(options, res => {
        response = res;
        if (settled) {
          res.resume();
          return;
        }
        settled = true;
        const responseHeaders = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (value === undefined) continue;
          responseHeaders.set(
            key,
            Array.isArray(value) ? value.join(', ') : String(value)
          );
        }
        const nullBody =
          res.statusCode === 204 || res.statusCode === 205 || res.statusCode === 304;
        resolve(
          new Response(nullBody ? null : Readable.toWeb(res), {
            status: res.statusCode,
            statusText: res.statusMessage,
            headers: responseHeaders,
          })
        );
        res.once('close', cleanup);
        res.once('end', cleanup);
      });

      const onAbort = () => {
        request.destroy(abortError());
        if (response) response.destroy(abortError());
      };

      if (init.signal) {
        if (init.signal.aborted) {
          cleanup();
          reject(abortError());
          return;
        }
        init.signal.addEventListener('abort', onAbort, { once: true });
      }

      request.on('error', finishError);
      request.end(body || undefined);
    });
  };
}

// ---- 目标解析 ----

/**
 * 解析一次聊天调用要用的服务商 + 模型。
 * 输入：{ providerId?, modelId?, wantVision? }（缺省用配置默认值）。
 * 返回 { providerId, modelId, model, provider } 或抛出 ModelCallError。
 */
function resolveTarget({ providerId, modelId, wantVision = false, keyOverride = null } = {}) {
  const defaults = getDefaults();

  const pid = providerId || defaults.providerId;
  const provider = findProvider(pid);

  if (!provider) throw new ModelCallError('provider_not_found', `服务商不存在：${pid}`);
  if (provider.enabled === false) {
    throw new ModelCallError('provider_disabled', `服务商已禁用：${pid}`);
  }

  const mid = modelId || defaults.modelId;
  const storedModel = provider.models.find(m => m.id === mid);
  const isBuiltinFlashAlias =
    provider.id === BUILTIN_PROVIDER_ID && BUILTIN_FLASH_ALIASES.includes(mid);
  const canonicalFlash = isBuiltinFlashAlias
    ? provider.models.find(m => m.id === BUILTIN_VISION_MODEL)
    : null;
  const model = storedModel || (canonicalFlash ? { ...canonicalFlash, id: mid } : null);

  if (!model) throw new ModelCallError('model_not_found', `模型不存在：${pid}/${mid}`);
  if (model.enabled === false) {
    throw new ModelCallError('model_disabled', `模型已禁用：${pid}/${mid}`);
  }

  if (wantVision && model.capabilities && model.capabilities.vision !== true) {
    throw new ModelCallError('capability', `模型 ${mid} 未声明视觉能力`);
  }

  const key = keyOverride || getProviderKey(provider.id);
  if (!key) {
    // 兼容旧文案：默认走内置 DeepSeek 且未配 key 时，保持与改造前逐字
    // 一致的 500 提示（既有测试与用户手册都依赖这段文案）。
    if (provider.id === BUILTIN_PROVIDER_ID) {
      throw new ModelCallError(
        'not_configured',
        '未配置 DEEPSEEK_API_KEY',
        '服务端未配置 DEEPSEEK_API_KEY，请在 server/.env 中填写后重启'
      );
    }
    throw new ModelCallError('not_configured', `服务商未配置 API Key：${provider.id}`);
  }

  return { providerId: provider.id, modelId: model.id, model, provider, key };
}

// 视觉目标解析：优先显式指定；否则取默认服务商里第一个声明 vision 的启用模型。
function resolveVisionTarget({ providerId, modelId, keyOverride = null } = {}) {
  const defaults = getDefaults();
  const pid = providerId || defaults.providerId;
  const provider = findProvider(pid);

  // 显式指定或默认服务商不存在/被禁用：明确报 not_configured，
  // 不落入 capability（那会掩盖"服务商没了"的真实原因）
  if (!provider) throw new ModelCallError('provider_not_found', `服务商不存在：${pid}`);
  if (provider.enabled === false) {
    throw new ModelCallError('provider_disabled', `服务商已禁用：${pid}`);
  }

  if (modelId) {
    return resolveTarget({ providerId: pid, modelId, wantVision: true, keyOverride });
  }

  // 未显式指定模型：优先沿用用户选中的默认模型（若它声明了视觉能力）。
  // 否则用户切到默认的视觉模型后，带图请求仍会被换成「第一个视觉模型」，
  // 造成设置里选了 B、实际调用 A。
  const preferredId = pid === defaults.providerId ? defaults.modelId : '';
  const preferredModel = preferredId
    ? provider.models.find(m => m.id === preferredId && m.enabled !== false)
    : null;

  if (preferredModel && preferredModel.capabilities?.vision === true) {
    return resolveTarget({ providerId: pid, modelId: preferredModel.id, wantVision: true, keyOverride });
  }

  const visionModel = provider.models.find(
    m => m.enabled !== false && m.capabilities && m.capabilities.vision === true
  );
  if (visionModel) {
    return resolveTarget({ providerId: pid, modelId: visionModel.id, wantVision: true, keyOverride });
  }

  // 默认服务商没有视觉模型：明确失败，不静默降级到不认图的模型
  // （那会让图片消息被当成乱码理解，比报错更糟）
  throw new ModelCallError(
    'capability',
    `服务商 ${pid} 没有声明视觉能力的模型，无法处理图片消息`
  );
}

// ---- client 缓存 ----
// 同一服务商复用 client（SDK 内部有连接池，按 provider 缓存避免每次新建）。
// 密钥变更后由路由层调 invalidateProviderCache。
const clientCache = new Map();

function getClient(provider, key, pinnedAddresses = null) {
  const pins =
    Array.isArray(pinnedAddresses) && pinnedAddresses.length
      ? [...new Set(pinnedAddresses)].sort()
      : null;
  const cacheKey = `${provider.id}|${pins ? pins.join(',') : 'default'}`;
  const cached = clientCache.get(cacheKey);
  if (cached && cached.key === key && cached.baseUrl === provider.baseUrl) {
    return cached.client;
  }

  const client = new OpenAI({
    apiKey: key,
    baseURL: provider.baseUrl,
    maxRetries: 0, // 重试策略由上层决定（V1 不自动重试，避免非幂等重复）
    ...(pins ? { fetch: createPinnedFetch(provider.baseUrl, pins) } : {}),
  });

  clientCache.set(cacheKey, { key, baseUrl: provider.baseUrl, client });
  return client;
}

// 同步路径（记忆提取 / 表情包语义）拿不到预解析地址，用一个在每次 fetch
// 时重新解析并校验的 guarded client；仍然按目标地址固定连接。
function getGuardedClient(provider, key) {
  const cacheKey = `${provider.id}|guarded`;
  const cached = clientCache.get(cacheKey);
  if (cached && cached.key === key && cached.baseUrl === provider.baseUrl) {
    return cached.client;
  }
  const client = new OpenAI({
    apiKey: key,
    baseURL: provider.baseUrl,
    maxRetries: 0,
    fetch: createPinnedFetch(provider.baseUrl, async () => {
      const resolved = await assertPublicUrl(provider.baseUrl);
      return resolved.addresses;
    }),
  });
  clientCache.set(cacheKey, { key, baseUrl: provider.baseUrl, client });
  return client;
}

function invalidateProviderCache(providerId) {
  const prefix = `${String(providerId || '')}|`;
  for (const key of clientCache.keys()) {
    if (key === String(providerId || '') || key.startsWith(prefix)) {
      clientCache.delete(key);
    }
  }
}

/**
 * 表情包语义专用 client：固定走内置 DeepSeek（与改造前一致）。
 * 内置不可用时退回默认服务商；都不可用返回 null（调用方跳过语义生成）。
 */
function getMemoryClient() {
  const builtinKey = getProviderKey(BUILTIN_PROVIDER_ID);
  if (builtinKey) {
    return getClient(findProvider(BUILTIN_PROVIDER_ID), builtinKey);
  }

  try {
    const target = resolveTarget({});
    const key = getProviderKey(target.providerId);
    if (target.provider.id === BUILTIN_PROVIDER_ID) {
      return getClient(target.provider, key);
    }
    return getGuardedClient(target.provider, key);
  } catch (_) {
    return null;
  }
}

function reasoningFallbackText(message) {
  if (!message || typeof message !== 'object') return '';
  if (typeof message.reasoning_content === 'string' && message.reasoning_content.trim()) {
    return message.reasoning_content;
  }
  if (typeof message.reasoning === 'string' && message.reasoning.trim()) {
    return message.reasoning;
  }
  return '';
}

function normalizeCompletion(result, model) {
  if (!result || !Array.isArray(result.choices)) return result;
  const choice = result.choices[0];
  const message = choice && choice.message;
  if (!message || (typeof message.content === 'string' && message.content)) return result;
  if (!model || !model.capabilities || model.capabilities.reasoning !== true) return result;
  const fallback = reasoningFallbackText(message);
  if (!fallback) return result;
  message.content = fallback;
  delete message.reasoning_content;
  delete message.reasoning;
  return result;
}

function createStreamNormalizer(model) {
  const reasoningEnabled = Boolean(
    model && model.capabilities && model.capabilities.reasoning === true
  );
  let bufferedReasoning = '';
  let sawContent = false;
  let sawToolCall = false;

  const normalize = chunk => {
    if (!reasoningEnabled) return chunk;
    const choice = chunk && Array.isArray(chunk.choices) ? chunk.choices[0] : null;
    const delta = choice && choice.delta;
    if (!delta) return chunk;

    if (typeof delta.content === 'string' && delta.content.trim()) {
      sawContent = true;
    }
    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) {
      sawToolCall = true;
    }

    if (sawContent || sawToolCall) {
      delete delta.reasoning_content;
      delete delta.reasoning;
      return chunk;
    }

    const fallback = reasoningFallbackText(delta);
    if (fallback) {
      bufferedReasoning += fallback;
      delete delta.reasoning_content;
      delete delta.reasoning;
    }
    return chunk;
  };

  normalize.flush = () => {
    if (!bufferedReasoning || sawContent || sawToolCall) return null;
    const content = bufferedReasoning;
    bufferedReasoning = '';
    return {
      choices: [{ index: 0, delta: { content }, finish_reason: 'stop' }],
    };
  };

  return normalize;
}

// ---- 统一调用 ----

// ---- §26 Provider 维度闸门：熔断 + 有界队列 + 速率 + 并发槽位 ----
/**
 * 三道闸全部发生在"发上游请求之前"，并且**不改写错误码**：
 *  - 熔断打开 → 回上游最近一次的瞬态错误类别（timeout / connection / server / rate_limit）。
 *    对调用方来说"被熔断挡住"与"上游此刻就是这个病"是同一件事；新造一个码会让
 *    既有逐码断言（tests/model-providers.test.js）和客户端分支全部失真。
 *  - 限流拒绝 → 复用既有的 `rate_limit`（429），闸门明细挂在 error.throttle 上，
 *    含维度 / 机制 / 上限 / 当前占用 / retryAfterMs / 阈值版本。
 * 记账只有一个收口：非流式在返回或抛错处，流式在 wrapMonitoredStream 的 finish()。
 * 槽位带租约，调用方异常退出没来得及 release 时，最迟 leaseMs 后自动回收。
 */
const GATE_FALLBACK_KIND = 'rate_limit';

function gateDetail(parts) {
  return Object.entries(parts)
    .filter(([, value]) => value !== null && value !== undefined && value !== '')
    .map(([key, value]) => `${key}=${value}`)
    .join(',');
}

function enterProviderGate({ providerId, holderId, now = Date.now() }) {
  const policy = circuitBreaker.effectivePolicy();
  // 半开期要占用探测名额（并发调用不能一起打穿上游），所以这里带 reserveProbe + 落盘路径。
  const guard = circuitBreaker.guard(
    circuitBreaker.load(),
    { kind: 'provider', targetId: providerId, now },
    policy,
    { reserveProbe: true, filePath: circuitBreaker.BREAKER_FILE }
  );
  if (!guard.allowed) {
    const kind = guard.lastTransientCode || GATE_FALLBACK_KIND;
    const error = new ModelCallError(kind, gateDetail({ gate: guard.reason, providerId, retryAfterMs: guard.retryAfterMs, openedAt: guard.openedAt }));
    error.throttle = {
      dimension: 'provider',
      mechanism: 'breaker',
      reason: guard.reason,
      state: guard.state,
      retryAfterMs: guard.retryAfterMs,
      lastTransientCode: guard.lastTransientCode || null,
      policyVersion: circuitBreaker.BREAKER_POLICY_VERSION,
      upstreamRequested: false,
    };
    return { allowed: false, error, release() {} };
  }

  const admit = throttlePolicy.admitProvider({ providerId, holderId, now });
  if (!admit.allowed) {
    const info = admit.decision;
    const error = new ModelCallError(
      GATE_FALLBACK_KIND,
      gateDetail({ gate: info.mechanism, providerId, limit: info.limit, used: info.used, retryAfterMs: info.retryAfterMs })
    );
    error.throttle = {
      dimension: info.dimension,
      mechanism: info.mechanism,
      reason: info.reason,
      limit: info.limit,
      used: info.used,
      retryAfterMs: info.retryAfterMs,
      errorFingerprint: info.errorFingerprint,
      policyVersion: info.policyVersion,
      upstreamRequested: false,
    };
    return { allowed: false, error, release() {} };
  }

  let settled = false;
  const settle = (ok, errorCode = null) => {
    if (settled) return;
    settled = true;
    try {
      circuitBreaker.record({ kind: 'provider', targetId: providerId, ok, errorCode, at: Date.now() });
    } catch (error) {
      // 记账失败不能把一次已经成功的上游调用变成失败；
      // 但要让它看得见——熔断状态不可写时，下一次调用会因读失败而显式报错。
      console.warn(`[model-adapter] 熔断记账失败：${String(error.message || error).slice(0, 120)}`);
    }
    admit.release();
  };
  return { allowed: true, error: null, settle, release: () => settle(true) };
}

function createAuxiliaryMonitor({ providerId, modelId, kind, sessionRef }) {
  const auxiliary = monitoring.beginAuxiliaryModel({ providerId, modelId, kind, sessionRef });
  return {
    complete({ status = 'success', usage = null } = {}) {
      auxiliary.complete({
        status,
        usage,
        errorCode: status === 'success' ? null : status,
      });
    },
    fail({ status = 'failed', errorCode = null } = {}) {
      const normalizedStatus = ['timeout', 'denied', 'cancelled'].includes(status)
        ? status
        : 'failed';
      auxiliary.complete({
        status: normalizedStatus,
        errorCode,
      });
    },
  };
}

/**
 * 创建聊天补全。stream:true 时返回 SDK 的 async iterable，
 * 由调用方 for-await 消费（/chat/stream 现有循环原样复用）。
 *
 * tools / tool_choice 为 Agent 工具调用专用：**不传时请求体与改造前
 * 逐字节一致**（条件展开，绝不下发空数组或默认值）。传入时原样透传
 * 给 OpenAI 兼容服务商，响应里的 tool_calls 由调用方（agent-runtime）
 * 解析执行。
 *
 * §26：进入本函数即先过 Provider 维度闸门（见 enterProviderGate），
 * 被挡住时一次上游请求都不发。
 */
async function createChatCompletion({
  providerId,
  modelId,
  messages,
  stream = false,
  temperature = 0.8,
  maxTokens = 1200,
  timeout = 90000,
  wantVision = false,
  tools,
  tool_choice,
  monitoringRound = 1,
  monitoringKind = null,
  sessionRef = null,
  credentialKey = null,
  signal = null,
}) {
  const target = wantVision
    ? resolveVisionTarget({ providerId, modelId, keyOverride: credentialKey })
    : resolveTarget({ providerId, modelId, wantVision: false, keyOverride: credentialKey });

  const key = target.key;
  const startedAt = Date.now();
  // 闸门在 beginModelCall 之前：被本地挡住的调用不该在监控里冒充一次模型请求。
  const gate = enterProviderGate({ providerId: target.providerId, holderId: `${process.pid}:${crypto.randomUUID()}` });
  if (!gate.allowed) throw gate.error;
  const kind = monitoringKind || (stream ? 'stream' : 'chat');
  const monitor =
    kind === 'memory_extract'
      ? createAuxiliaryMonitor({
          providerId: target.providerId,
          modelId: target.modelId,
          kind,
          sessionRef,
        })
      : monitoring.beginModelCall({
          providerId: target.providerId,
          modelId: target.modelId,
          kind,
          round: monitoringRound,
          toolsCount: Array.isArray(tools) ? tools.length : 0,
          stream,
        });

  let result;
  try {
    // 自定义 Provider 每次调用都重新解析并固定地址；内置 DeepSeek 的
    // baseURL 是硬编码可信常量，跳过 DNS 以免测试/离线环境依赖解析。
    const pinnedAddresses =
      target.provider.id === BUILTIN_PROVIDER_ID
        ? null
        : (await assertPublicUrl(target.provider.baseUrl)).addresses;
    result = await getClient(target.provider, key, pinnedAddresses).chat.completions.create(
      {
        model: target.modelId,
        temperature,
        max_tokens: maxTokens,
        messages,
        ...(stream ? { stream: true } : {}),
        ...(tools ? { tools } : {}),
        ...(tool_choice ? { tool_choice } : {}),
      },
      {
        timeout,
        ...(signal && typeof signal === 'object' ? { signal } : {}),
      }
    );
  } catch (error) {
    const normalized = normalizeSdkError(error, key);
    gate.settle(false, normalized.kind);
    monitor.fail({
      status: monitoringStatusForKind(normalized.kind),
      durationMs: Date.now() - startedAt,
      errorCode: normalized.kind,
      errorCategory: 'provider',
    });
    throw normalized;
  }

  if (!stream) {
    const normalized = normalizeCompletion(result, target.model);
    gate.settle(true);
    monitor.complete({
      status: 'success',
      durationMs: Date.now() - startedAt,
      usage: normalized && normalized.usage ? normalized.usage : null,
    });
    return normalized;
  }

  // 少数 OpenAI 兼容网关会忽略 stream:true，直接回一份非流式 JSON。统一成
  // async iterable，上层 for-await 不会拿到不可迭代对象（否则表现为通用错误，
  // 把「服务商没按流式返回」这个真实原因藏掉）。
  const iterable =
    result && typeof result[Symbol.asyncIterator] === 'function'
      ? result
      : (async function* singleChunkStream() {
          const choices =
            result && Array.isArray(result.choices) ? result.choices : [];
          yield {
            model: (result && result.model) || target.model,
            usage: (result && result.usage) || null,
            choices: choices.map((choice, index) => ({
              index: Number.isInteger(choice && choice.index) ? choice.index : index,
              delta: (choice && choice.message) || {},
              finish_reason: (choice && choice.finish_reason) || 'stop',
            })),
          };
        })();

  return wrapMonitoredStream(
    iterable,
    monitor,
    startedAt,
    (ok, code) => gate.settle(ok, ok ? null : streamSettleKind(code)),
    createStreamNormalizer(target.model),
    signal,
    key
  );
}

/**
 * 流式收尾码 → 服务商错误类别。
 * 客户端主动关闭（cancelled / client_closed）不是服务商故障，按确定性计；
 * 中途断流属于服务商侧，按瞬态计并推高故障率。
 */
function streamSettleKind(code) {
  const value = String(code || '');
  if (value === 'cancelled' || value === 'client_closed') return 'cancelled';
  if (Object.prototype.hasOwnProperty.call(ERROR_STATUS, value)) return value;
  return 'server';
}

function monitoringStatusForKind(kind) {
  if (kind === 'timeout') return 'timeout';
  if (kind === 'auth') return 'denied';
  if (kind === 'cancelled') return 'cancelled';
  return 'failed';
}

// 流式响应没有统一的 usage 承诺：能拿到就用供应商真实值，拿不到就明确标 missing。
// 迭代正常结束记 success，调用方提前 return（客户端断连）记 cancelled，
// 迭代抛错记 failed；原始错误对象原样抛回，保持上层错误语义不变。
function isAbortError(error) {
  return Boolean(
    error &&
      (error.name === 'AbortError' ||
        error.name === 'APIUserAbortError' ||
        error.code === 'ABORT_ERR' ||
        error.code === 'ERR_ABORTED')
  );
}

// 流式空闲超时（供应商卡死防线）：流式回包两块数据之间若长时间无动静，
// 判定供应商停住，中止上游并记 timeout。只管"停顿"，不管总时长——
// 模型慢生成不受影响。调整 env BLUEBIRD_STREAM_IDLE_TIMEOUT_MS（默认 30000
// 毫秒，0 或负数关闭，上限 300000），设 0 可回退到旧行为。
// 注意它与 SDK 的 timeout（默认 90000，管请求发出到拿到响应头/整包）不冲突：
// 流式 body 一旦开始流动，那个计时器已结束，这道看门狗在它之后接管。
const STREAM_IDLE_TIMEOUT_DEFAULT_MS = 30000;
const STREAM_IDLE_TIMEOUT_MAX_MS = 300000;

function readStreamIdleTimeoutMs() {
  const raw = process.env.BLUEBIRD_STREAM_IDLE_TIMEOUT_MS;
  if (raw === undefined || String(raw).trim() === '') {
    return STREAM_IDLE_TIMEOUT_DEFAULT_MS;
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return STREAM_IDLE_TIMEOUT_DEFAULT_MS;
  return Math.min(value, STREAM_IDLE_TIMEOUT_MAX_MS);
}

function streamIdleTimeoutError() {
  return new ModelCallError(
    'timeout',
    '模型服务商响应超时（流式数据长时间无更新）'
  );
}

function wrapMonitoredStream(
  stream,
  monitor,
  startedAt,
  onSettle = null,
  normalizeChunk = null,
  signal = null,
  key = null
) {
  let settled = false;
  let usage = null;
  let finalPending = false;

  // 流式停顿防线：每次等上游下一块数据都用"idle 计时器"竞速。计时器到点
  // 说明供应商停住：中止上游（后续迟到的数据静默丢弃）并记 timeout。
  let timedOut = false;
  const abortUpstream = iterator => {
    try {
      if (
        stream &&
        stream.controller &&
        typeof stream.controller.abort === 'function'
      ) {
        stream.controller.abort();
      }
    } catch (_) {
      /* 中止失败不影响超时结论 */
    }
    try {
      if (iterator && typeof iterator.return === 'function') {
        const returned = iterator.return();
        if (returned && typeof returned.catch === 'function') {
          returned.catch(() => {});
        }
      }
    } catch (_) {
      /* 同上 */
    }
  };
  const nextWithIdle = iterator => {
    const idleMs = readStreamIdleTimeoutMs();
    if (!Number.isFinite(idleMs) || idleMs <= 0) return iterator.next();
    return new Promise((resolve, reject) => {
      let decided = false;
      const timer = setTimeout(() => {
        if (decided) return;
        decided = true;
        timedOut = true;
        abortUpstream(iterator);
        reject(streamIdleTimeoutError());
      }, idleMs);
      const pending = iterator.next();
      // 超时后上游若迟到结算，一律吞掉，避免未观察的拒绝。
      pending.then(
        () => {},
        () => {}
      );
      pending.then(
        value => {
          if (decided) return;
          decided = true;
          clearTimeout(timer);
          resolve(value);
        },
        error => {
          if (decided) return;
          decided = true;
          clearTimeout(timer);
          reject(error);
        }
      );
    });
  };

  const finish = (status, errorCode = null) => {
    if (settled) return;
    settled = true;
    if (status === 'success') {
      monitor.complete({
        status,
        durationMs: Date.now() - startedAt,
        usage,
      });
    } else {
      monitor.fail({
        status,
        durationMs: Date.now() - startedAt,
        errorCode,
        errorCategory: status === 'cancelled' ? null : 'provider',
      });
    }
    // §26：流式的熔断记账与限流槽位释放只有这一个收口，不会重复计数。
    if (onSettle) onSettle(status === 'success', status === 'success' ? null : String(errorCode || status));
  };

  const cancelled = () => {
    finish('cancelled', 'client_closed');
    return new ModelCallError('cancelled', '客户端已断开，模型调用已取消');
  };

  return new Proxy(stream, {
    get(target, property) {
      if (property === Symbol.asyncIterator) {
        return function monitoredIterator() {
          const iterator = target[Symbol.asyncIterator]();
          return {
            async next() {
              if (signal && signal.aborted) throw cancelled();
              if (timedOut) throw streamIdleTimeoutError();
              if (finalPending) {
                finalPending = false;
                finish('success');
                return { done: true, value: undefined };
              }
              try {
                const step = await nextWithIdle(iterator);
                if (signal && signal.aborted) throw cancelled();
                if (step.done) {
                  const flushed =
                    normalizeChunk && typeof normalizeChunk.flush === 'function'
                      ? normalizeChunk.flush()
                      : null;
                  if (flushed) {
                    finalPending = true;
                    return { done: false, value: flushed };
                  }
                  finish('success');
                  return step;
                }
                if (step.value && step.value.usage) {
                  usage = step.value.usage;
                }
                if (step.value && typeof normalizeChunk === 'function') {
                  step.value = normalizeChunk(step.value);
                }
                return step;
              } catch (error) {
                if (timedOut) {
                  finish('failed', 'timeout');
                  throw streamIdleTimeoutError();
                }
                if ((signal && signal.aborted) || isAbortError(error)) {
                  throw cancelled();
                }
                const normalized = normalizeSdkError(error, key);
                finish('failed', normalized.kind);
                throw normalized;
              }
            },
            async return(value) {
              finish('cancelled', 'client_closed');
              if (typeof iterator.return !== 'function') return { done: true, value };
              try {
                return await iterator.return(value);
              } catch (error) {
                if ((signal && signal.aborted) || isAbortError(error)) {
                  return { done: true, value };
                }
                throw normalizeSdkError(error, key);
              }
            },
            async throw(error) {
              if ((signal && signal.aborted) || isAbortError(error)) {
                throw cancelled();
              }
              const normalized = normalizeSdkError(error, key);
              finish('failed', normalized.kind);
              if (typeof iterator.throw === 'function') {
                try {
                  return await iterator.throw(error);
                } catch (streamError) {
                  throw normalizeSdkError(streamError, key);
                }
              }
              throw normalized;
            },
          };
        };
      }
      return Reflect.get(target, property);
    },
  });
}

/**
 * 目标模型是否声明支持 Tool Calling。
 * 规则（任务书）：只有"已验证"（内置 deepseek-chat，官方文档确认）或
 * "用户显式声明"（自定义服务商模型 capabilities.tools === true）两种来源
 * 返回 true；未声明/未知一律 false——绝不仅因 OpenAI 兼容接口就假定支持。
 * 目标解析失败（服务商/模型不存在）同样返回 false（安全默认）。
 */
function supportsTools(providerId, modelId, { keyOverride = null } = {}) {
  try {
    const target = resolveTarget({ providerId, modelId, keyOverride });
    return Boolean(
      target.model.capabilities && target.model.capabilities.tools === true
    );
  } catch (_) {
    return false;
  }
}

// ---- 错误归一化 ----

function normalizeSdkError(error, key) {
  if (error instanceof ModelCallError) return error;

  const status = error && typeof error.status === 'number' ? error.status : null;
  const name = error && error.name ? error.name : '';
  const rawMessage = error && error.message ? error.message : String(error);
  const message = scrub(rawMessage, key);

  // SDK 超时与连接错误的类名（openai v7）：
  // APIConnectionTimeoutError / APIConnectionError / APITimeoutError
  if (name === 'APIConnectionTimeoutError' || name === 'APITimeoutError') {
    return new ModelCallError('timeout', message);
  }
  if (name === 'APIConnectionError') {
    return new ModelCallError('connection', message);
  }
  // 客户端断开造成的中止：不是服务商故障，监控不能算作 provider 失败。
  if (name === 'AbortError' || name === 'APIUserAbortError') {
    return new ModelCallError('cancelled', message);
  }
  if (error && error.code === 'ETIMEDOUT') {
    return new ModelCallError('timeout', message);
  }
  if (
    error &&
    (error.code === 'ECONNREFUSED' ||
      error.code === 'ECONNRESET' ||
      error.code === 'ENOTFOUND' ||
      error.code === 'EAI_AGAIN' ||
      error.code === 'EPIPE')
  ) {
    return new ModelCallError('connection', message);
  }

  if (status === 401 || status === 403) return new ModelCallError('auth', message);
  if (status === 429) return new ModelCallError('rate_limit', message);
  if (status === 408) return new ModelCallError('timeout', message);
  if (status === 400) return new ModelCallError('bad_request', message);
  if (status === 404) return new ModelCallError('model', message); // 多为模型 id 不存在
  if (status !== null && status >= 500) return new ModelCallError('server', message);
  if (status !== null && status >= 400) return new ModelCallError('model', message);

  return new ModelCallError('connection', message);
}

/**
 * 把任意错误转成可安全返回给客户端的结构（绝不含密钥）。
 * 流式路径中途出错也用这个——事件协议里带 { code } 即可。
 */
function classifyError(error) {
  const normalized =
    error instanceof ModelCallError ? error : normalizeSdkError(error, '');

  const detail =
    process.env.NODE_ENV === 'development' && normalized.detail
      ? String(normalized.detail).slice(0, 300)
      : undefined;

  return {
    code: normalized.kind,
    status: normalized.status,
    error: normalized.message,
    ...(detail ? { detail } : {}),
  };
}

// ---- 连接测试 ----
// 约束（任务书）：限制超时与响应体大小；不把用户 URL 当可信地址；
// 错误摘要不得含密钥。探测端点优先 GET {baseUrl}/models（OpenAI 兼容标准），
// 404 时按"可达但无 /models 端点"报告 ok:false + code:'endpoint_missing'。

const TEST_TIMEOUT_MS = 5000;
const TEST_MAX_BODY_BYTES = 64 * 1024;

// 服务商 /models 里代表「上下文窗口」的键名白名单。只认窗口语义的键：
// max_tokens / max_output_tokens 是输出上限，混进来会把窗口算大。
const CONTEXT_WINDOW_KEYS = Object.freeze([
  'context_window',
  'contextWindow',
  'max_context_length',
  'context_length',
]);

function extractModelCapabilities(item) {
  const model = item && typeof item === 'object' ? item : {};
  const declared = model.capabilities && typeof model.capabilities === 'object'
    ? model.capabilities
    : {};
  const capabilities = {};

  for (const key of ['vision', 'tools', 'reasoning']) {
    if (typeof declared[key] === 'boolean') capabilities[key] = declared[key];
  }

  if (typeof model.vision === 'boolean' && capabilities.vision === undefined) {
    capabilities.vision = model.vision;
  } else if (typeof model.supports_vision === 'boolean' && capabilities.vision === undefined) {
    capabilities.vision = model.supports_vision;
  }

  const inputModalities = Array.isArray(model.input_modalities)
    ? model.input_modalities
    : Array.isArray(model.architecture?.input_modalities)
      ? model.architecture.input_modalities
      : null;
  if (inputModalities && capabilities.vision === undefined) {
    capabilities.vision = inputModalities.some(value =>
      ['image', 'images', 'image_url'].includes(String(value).trim().toLowerCase())
    );
  }

  return Object.keys(capabilities).length ? capabilities : null;
}

function extractModelWindows(payload) {
  const list = payload && Array.isArray(payload.data) ? payload.data : [];
  const out = [];
  for (const item of list.slice(0, 200)) {
    const id = item && typeof item.id === 'string' ? item.id.trim() : '';
    if (!id) continue;
    let contextWindow = null;
    for (const key of CONTEXT_WINDOW_KEYS) {
      const value = Number(item && item[key]);
      if (Number.isFinite(value) && value > 0) {
        contextWindow = Math.floor(value);
        break;
      }
    }
    const capabilities = extractModelCapabilities(item);
    out.push({ id, contextWindow, ...(capabilities ? { capabilities } : {}) });
  }
  return out;
}

async function testProviderConnection(providerId, { keyOverride = null } = {}) {
  const started = Date.now();

  let provider;
  let pinnedAddresses = null;
  try {
    provider = findProvider(String(providerId || ''));
    if (!provider) throw new ModelCallError('not_configured', '服务商不存在');

    // 内置服务商 URL 是硬编码可信常量，跳过 SSRF 解析（省一次 DNS）；
    // 自定义服务商必须先过 SSRF 校验，并把解析结果固定到本次探测连接。
    if (provider.id !== BUILTIN_PROVIDER_ID) {
      pinnedAddresses = (await assertPublicUrl(provider.baseUrl)).addresses;
    }
  } catch (error) {
    const info = classifyError(error);
    return { ok: false, ...info, latencyMs: Date.now() - started };
  }

  const key = keyOverride || getProviderKey(provider.id);
  if (!key) {
    const info = classifyError(new ModelCallError('not_configured', '未配置 API Key'));
    return { ok: false, ...info, latencyMs: Date.now() - started };
  }

  const base = provider.baseUrl.replace(/\/+$/, '');
  let target;
  try {
    target = new URL(`${base}/models`);
  } catch (_) {
    const info = classifyError(
      new ModelCallError('bad_request', `baseUrl 不是合法 URL：${provider.baseUrl}`)
    );
    return { ok: false, ...info, latencyMs: Date.now() - started };
  }

  return new Promise(resolve => {
    const transport = target.protocol === 'https:' ? https : http;
    let settled = false;

    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ latencyMs: Date.now() - started, ...result });
    };

    const timer = setTimeout(() => {
      req.destroy();
      finish({ ok: false, code: 'timeout', error: '连接测试超时' });
    }, TEST_TIMEOUT_MS);

    const req = transport.request(
      target,
      {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${key}`,
          Accept: 'application/json',
        },
        ...(pinnedAddresses ? { lookup: pinnedLookup(pinnedAddresses) } : {}),
      },
      res => {
        let size = 0;
        const chunks = [];
        res.on('data', chunk => {
          size += chunk.length;
          if (size <= TEST_MAX_BODY_BYTES) chunks.push(chunk);
          if (size > TEST_MAX_BODY_BYTES) {
            req.destroy();
            finish({
              ok: false,
              code: 'response_too_large',
              error: `响应体超过 ${TEST_MAX_BODY_BYTES} 字节上限`,
              httpStatus: res.statusCode,
            });
          }
        });

        res.on('end', () => {
          const status = res.statusCode || 0;
          if (status >= 200 && status < 300) {
            // 顺手把 /models 的窗口元数据带回去：只有服务商声明的数值才算「已声明」，
            // 解析不出来就是 null，由调用方保持 unknown_guard，绝不编造。
            let models = [];
            try {
              models = extractModelWindows(JSON.parse(Buffer.concat(chunks).toString('utf8')));
            } catch (_) {
              models = [];
            }
            finish({
              ok: true,
              code: 'ok',
              error: '连接成功',
              httpStatus: status,
              models,
            });
          } else if (status === 401 || status === 403) {
            finish({
              ok: false,
              code: 'auth',
              error: 'API Key 被拒绝',
              httpStatus: status,
            });
          } else if (status === 429) {
            finish({ ok: false, code: 'rate_limit', error: '被限流', httpStatus: status });
          } else if (status === 404) {
            finish({
              ok: false,
              code: 'endpoint_missing',
              error: '服务商可达，但不支持 GET /models（可改用聊天补全探测）',
              httpStatus: status,
            });
          } else if (status >= 500) {
            finish({
              ok: false,
              code: 'server',
              error: '服务商内部错误',
              httpStatus: status,
            });
          } else {
            finish({
              ok: false,
              code: 'model',
              error: `服务商返回 ${status}`,
              httpStatus: status,
            });
          }
        });

        res.on('error', () => {
          finish({ ok: false, code: 'connection', error: '读取响应失败' });
        });
      }
    );

    req.on('error', err => {
      const code =
        err.code === 'ETIMEDOUT' || err.code === 'ECONNABORTED'
          ? 'timeout'
          : 'connection';
      finish({ ok: false, code, error: '无法连接服务商' });
    });

    req.end();
  });
}

module.exports = {
  ModelCallError,
  ERROR_STATUS,
  assertPublicUrl,
  createPinnedFetch,
  pinnedLookup,
  isPrivateAddress,
  resolveTarget,
  resolveVisionTarget,
  createChatCompletion,
  supportsTools,
  classifyError,
  testProviderConnection,
  extractModelWindows,
  invalidateProviderCache,
  getMemoryClient,
  enterProviderGate,
  streamSettleKind,
  // 供测试检查流式收尾语义，不参与业务逻辑
  wrapMonitoredStream,
  readStreamIdleTimeoutMs,
};

// 启动警告：测试旁路一旦带进生产，自定义 Base URL 就能打内网。
if (process.env.BLUEBIRD_ALLOW_PRIVATE_BASE_URL === '1') {
  console.warn(
    '[model-adapter] ⚠️ BLUEBIRD_ALLOW_PRIVATE_BASE_URL=1 已启用：自定义 Base URL 的内网拦截被跳过。此设置仅供测试，生产环境必须删除。'
  );
}
