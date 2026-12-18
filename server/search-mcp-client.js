/**
 * 云岫 Bluebird — 远程 MCP 搜索服务客户端（Streamable HTTP）
 *
 * 只做三件事：握手（initialize + notifications/initialized）、发现工具
 * （tools/list）、调用只读工具（tools/call）。不做任何本地缓存写入。
 *
 * 安全边界：
 *  - 仅公网 HTTPS；测试旁路 BLUEBIRD_ALLOW_PRIVATE_BASE_URL=1 才放行本机 mock；
 *  - 重定向最多 3 跳，且只允许同 origin：Token 绝不跨来源发送；
 *  - 连接/调用超时、响应体积、结果条数都有硬上限；
 *  - 远程返回内容按不可信网页内容处理：不做任何指令解析，只做文本归一。
 *
 * 依赖解耦：URL 校验由组装根注入（model-adapter / tool-web 已在既有循环
 * 依赖圈内，直接 require 会把本模块拖进圈，scc 基线门禁会拦）。
 */
const PROTOCOL_VERSION = '2025-06-18';

let security = null;

/** 注入 URL 校验：{ assertPublicUrl, assertFetchableUrl }。 */
function bindSecurity(deps) {
  security = deps
    && typeof deps.assertPublicUrl === 'function'
    && typeof deps.assertFetchableUrl === 'function'
    ? deps
    : null;
}

function requireSecurity() {
  if (!security) throw mcpError('not_configured', '搜索服务的地址校验未初始化');
  return security;
}

// 超时允许测试用环境变量压缩（自动化测试不能真的等 15s/30s）。
function envMs(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

const LIMITS = Object.freeze({
  handshakeTimeoutMs: envMs('BLUEBIRD_SEARCH_MCP_HANDSHAKE_TIMEOUT_MS', 15000),
  callTimeoutMs: envMs('BLUEBIRD_SEARCH_MCP_CALL_TIMEOUT_MS', 30000),
  maxResponseBytes: 1024 * 1024,
  maxRedirects: 3,
  maxResults: 20,
  maxTitleChars: 200,
  maxSnippetChars: 600,
  // 与 server/tool-web.js 的 LIMITS.contentMax 对齐（顶部引用会入圈）。
  maxContentChars: 8000,
  testQuery: 'MCP protocol Streamable HTTP',
  testFetchUrl: 'https://example.com',
});

function allowInsecureMcp() {
  return process.env.BLUEBIRD_ALLOW_PRIVATE_BASE_URL === '1';
}

function mcpError(code, message, statusCode) {
  const error = new Error(message);
  error.code = code;
  if (statusCode) error.statusCode = statusCode;
  return error;
}

function toPublicError(error) {
  return {
    code: (error && error.code) || 'search_mcp_failed',
    message: truncate((error && error.message) || '搜索服务调用失败', 300),
  };
}

function truncate(text, max) {
  const value = String(text == null ? '' : text);
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

/** 服务地址闸：公网 HTTPS（测试旁路才允许 http/本机）。 */
async function assertMcpUrl(rawUrl) {
  const { assertPublicUrl } = requireSecurity();
  let url;
  try {
    url = new URL(String(rawUrl || '').trim());
  } catch {
    throw mcpError('invalid_url', 'MCP 服务地址不是合法 URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw mcpError('invalid_url', `MCP 服务地址仅支持 https：${url.protocol}`);
  }
  if (url.protocol === 'http:' && !allowInsecureMcp()) {
    throw mcpError('insecure_url', 'MCP 服务地址必须使用 https');
  }
  if (url.username || url.password) {
    throw mcpError('invalid_url', 'MCP 服务地址不能包含用户名或密码');
  }
  try {
    await assertPublicUrl(url.href);
  } catch (error) {
    throw mcpError('blocked_url', (error && error.message) || 'MCP 服务地址不可访问');
  }
  return url;
}

async function readLimited(response, maxBytes) {
  const declared = Number(response.headers.get('content-length') || 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw mcpError('response_too_large', '服务响应超过大小上限');
  }
  const reader = response.body && typeof response.body.getReader === 'function'
    ? response.body.getReader()
    : null;
  if (!reader) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw mcpError('response_too_large', '服务响应超过大小上限');
    }
    return text;
  }
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch { /* 已关闭 */ }
      throw mcpError('response_too_large', '服务响应超过大小上限');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Streamable HTTP 可能返回 SSE：取与请求 id 匹配的 data 事件。 */
function parseSsePayload(text, expectedId) {
  const messages = [];
  for (const block of String(text).split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart())
      .join('\n')
      .trim();
    if (!data || data === '[DONE]') continue;
    try {
      messages.push(JSON.parse(data));
    } catch {
      // 非 JSON 事件（心跳等）忽略
    }
  }
  if (!messages.length) return null;
  return (
    messages.find(message => message && message.id === expectedId) ||
    messages.find(message => message && (message.result !== undefined || message.error !== undefined)) ||
    null
  );
}

/**
 * 单次 JSON-RPC POST。redirect 手动处理：同 origin 才跟随，跨源直接拒绝。
 * 返回 { json, sessionId }。
 */
async function postJson({ url, token, sessionId, payload, timeoutMs }) {
  let current = new URL(url);
  for (let hop = 0; hop <= LIMITS.maxRedirects; hop += 1) {
    let response;
    try {
      response = await fetch(current.href, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': PROTOCOL_VERSION,
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw mcpError('timeout', '连接搜索服务超时');
      }
      throw mcpError('unreachable', `搜索服务不可达：${(error && error.message) || 'network'}`);
    }

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get('location');
      if (!location) throw mcpError('bad_response', '服务返回重定向但缺少 Location');
      const next = new URL(location, current);
      if (next.origin !== current.origin) {
        throw mcpError('redirect_blocked', '服务重定向到了其它来源，已拒绝以免 Token 外泄');
      }
      if (next.protocol === 'http:' && !allowInsecureMcp()) {
        throw mcpError('redirect_blocked', '服务重定向到了非 https 地址，已拒绝');
      }
      try { await response.body?.cancel?.(); } catch { /* 忽略 */ }
      current = next;
      continue;
    }

    if (response.status === 401 || response.status === 403) {
      throw mcpError('auth_failed', `认证失败（HTTP ${response.status}）`, response.status);
    }
    if (response.status === 429) {
      throw mcpError('rate_limited', '搜索服务限流（HTTP 429）', 429);
    }
    if (response.status < 200 || response.status >= 300) {
      throw mcpError('bad_response', `搜索服务返回 HTTP ${response.status}`, response.status);
    }

    const nextSession = response.headers.get('mcp-session-id') || sessionId || '';
    if (response.status === 202) return { json: null, sessionId: nextSession };
    const text = await readLimited(response, LIMITS.maxResponseBytes);
    if (!text.trim()) return { json: null, sessionId: nextSession };
    const contentType = String(response.headers.get('content-type') || '').toLowerCase();
    let json = null;
    if (contentType.includes('text/event-stream')) {
      json = parseSsePayload(text, payload && payload.id);
    } else {
      try {
        json = JSON.parse(text);
      } catch {
        throw mcpError('bad_response', '搜索服务返回了无法解析的响应');
      }
    }
    return { json, sessionId: nextSession };
  }
  throw mcpError('redirect_blocked', '服务重定向次数过多');
}

async function rpc({ url, token, sessionId, method, params, id, timeoutMs }) {
  const payload = { jsonrpc: '2.0', method };
  if (id !== undefined) payload.id = id;
  if (params !== undefined) payload.params = params;
  const { json, sessionId: nextSession } = await postJson({
    url,
    token,
    sessionId,
    payload,
    timeoutMs: timeoutMs || LIMITS.handshakeTimeoutMs,
  });
  if (id === undefined) return { result: null, sessionId: nextSession };
  if (!json) throw mcpError('bad_response', '搜索服务没有返回 JSON-RPC 响应');
  if (json.error) {
    throw mcpError('bad_response', `搜索服务返回错误：${truncate(json.error.message || json.error.code, 200)}`);
  }
  return { result: json.result, sessionId: nextSession };
}

/** 握手 + 工具发现。每次调用都重新握手，兼容无 session 的 stateless 服务。 */
async function openSession({ url, token }) {
  const init = await rpc({
    url,
    token,
    method: 'initialize',
    params: {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'Bluebird Desktop', version: '1.0.0' },
    },
    id: 1,
    timeoutMs: LIMITS.handshakeTimeoutMs,
  });
  const sessionId = init.sessionId || '';
  // notifications/initialized 是规范要求；部分服务对无 id 通知返回 202。
  await rpc({
    url,
    token,
    sessionId,
    method: 'notifications/initialized',
    timeoutMs: LIMITS.handshakeTimeoutMs,
  });
  const list = await rpc({
    url,
    token,
    sessionId,
    method: 'tools/list',
    params: {},
    id: 2,
    timeoutMs: LIMITS.handshakeTimeoutMs,
  });
  const tools = Array.isArray(list.result && list.result.tools) ? list.result.tools : [];
  return { sessionId, tools };
}

function toolText(tool) {
  return `${(tool && tool.name) || ''} ${(tool && tool.description) || ''}`.toLowerCase();
}

function schemaHas(tool, prop) {
  const props = tool && tool.inputSchema && tool.inputSchema.properties;
  return Boolean(props && typeof props === 'object' && props[prop]);
}

// 远程服务的参数命名并不统一：Parallel 用 objective + search_queries、urls，
// 常见搜索服务用 query / q。这里按兼容候选匹配，而不是只认 query。
const SEARCH_ARG_CANDIDATES = ['query', 'q', 'search_query', 'query_text', 'objective', 'search_queries'];
const FETCH_ARG_CANDIDATES = ['url', 'uri', 'link', 'href', 'urls'];

function schemaHasAny(tool, names) {
  return names.some(name => schemaHas(tool, name));
}

/** 搜索工具：名字像搜索的优先（避免把 find_verticals 当成搜索），再退化到带搜索参数的工具。 */
function findSearchTool(tools) {
  const list = Array.isArray(tools) ? tools : [];
  const candidates = list.filter(tool => schemaHasAny(tool, SEARCH_ARG_CANDIDATES));
  const byName = candidates.find(tool => /search|搜索|查询/.test(String((tool && tool.name) || '').toLowerCase()));
  if (byName) return byName;
  return (
    candidates.find(tool => /search|搜索|查询|web/.test(toolText(tool))) ||
    candidates[0] ||
    null
  );
}

/** 读取工具：名字像抓取的优先，再退化到带 url/urls 参数的工具。 */
function findFetchTool(tools) {
  const list = Array.isArray(tools) ? tools : [];
  const candidates = list.filter(tool => schemaHasAny(tool, FETCH_ARG_CANDIDATES));
  const byName = candidates.find(tool => /fetch|crawl|scrape|reader/.test(String((tool && tool.name) || '').toLowerCase()));
  if (byName) return byName;
  return (
    candidates.find(tool => /fetch|read|crawl|scrape|extract|browse|读取|抓取|浏览|网页/.test(toolText(tool))) ||
    candidates[0] ||
    null
  );
}

function optionalArgName(tool, candidates) {
  const props = (tool && tool.inputSchema && tool.inputSchema.properties) || {};
  return candidates.find(name => Object.prototype.hasOwnProperty.call(props, name)) || null;
}

/**
 * 构造搜索参数：
 *  - query / q / search_query / query_text：字符串直传；
 *  - objective + search_queries（Parallel）：两个都带，语义更完整。
 */
function buildSearchArgs(tool, query, maxResults) {
  const props = (tool && tool.inputSchema && tool.inputSchema.properties) || {};
  const args = {};
  const primary = SEARCH_ARG_CANDIDATES.find(name => Object.prototype.hasOwnProperty.call(props, name));
  if (!primary) return null;
  if (primary === 'search_queries') args.search_queries = [query];
  else args[primary] = query;
  if (Object.prototype.hasOwnProperty.call(props, 'objective') && args.objective === undefined) {
    args.objective = query;
  }
  if (Object.prototype.hasOwnProperty.call(props, 'search_queries') && args.search_queries === undefined) {
    args.search_queries = [query];
  }
  const limitName = optionalArgName(tool, ['max_results', 'limit', 'num_results', 'numResults', 'count']);
  if (limitName) args[limitName] = Math.max(1, Math.min(maxResults || 8, LIMITS.maxResults));
  return args;
}

/** 构造读取参数：urls（Parallel）用数组，其余用字符串。 */
function buildFetchArgs(tool, pageUrl) {
  const props = (tool && tool.inputSchema && tool.inputSchema.properties) || {};
  const primary = FETCH_ARG_CANDIDATES.find(name => Object.prototype.hasOwnProperty.call(props, name));
  if (!primary) return null;
  return primary === 'urls' ? { urls: [pageUrl] } : { [primary]: pageUrl };
}

function contentText(result) {
  const parts = result && Array.isArray(result.content) ? result.content : [];
  return parts
    .filter(part => part && part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join('\n')
    .trim();
}

function pickResultList(candidates) {
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) return candidate;
    if (candidate && typeof candidate === 'object') {
      for (const key of ['results', 'organic_results', 'items', 'data', 'web', 'documents', 'pages']) {
        if (Array.isArray(candidate[key])) return candidate[key];
      }
    }
  }
  return null;
}

function normalizeResult(item) {
  if (typeof item === 'string') {
    return {
      title: truncate(item, LIMITS.maxTitleChars),
      url: '',
      snippet: '',
      siteName: '',
      date: '',
      trust: 'untrusted_external_content',
    };
  }
  const source = item && typeof item === 'object' ? item : {};
  const url = String(source.url || source.link || source.href || source.uri || '').trim();
  const title = String(source.title || source.name || url || '').trim();
  const snippet = String(
    source.snippet || source.summary || source.description || source.content || source.text || ''
  ).trim();
  return {
    title: truncate(title, LIMITS.maxTitleChars),
    url: truncate(url, 2048),
    snippet: truncate(snippet, LIMITS.maxSnippetChars),
    siteName: truncate(source.site_name || source.siteName || '', 120),
    date: truncate(source.date || source.published_at || source.publishedAt || '', 40),
    trust: 'untrusted_external_content',
  };
}

/** 纯文本结果兜底：每行提到一个 URL 就当作一条来源，不臆造摘要。 */
function parseTextResults(text) {
  const results = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/https?:\/\/[^\s)\]"'<>]+/);
    if (!match) continue;
    const url = match[0];
    const title = trimmed.replace(url, '').replace(/[[\]()\-–—:：|]+/g, ' ').trim() || url;
    results.push({
      title: truncate(title, LIMITS.maxTitleChars),
      url,
      snippet: '',
      siteName: '',
      date: '',
      trust: 'untrusted_external_content',
    });
  }
  return results;
}

function parseSearchResult(result, maxResults) {
  const text = contentText(result);
  const structured = result && result.structuredContent;
  const candidates = [];
  if (structured && typeof structured === 'object') candidates.push(structured);
  if (text) {
    try {
      candidates.push(JSON.parse(text));
    } catch {
      // 纯文本结果走行解析
    }
  }
  const list = pickResultList(candidates);
  const results = (list || parseTextResults(text))
    .slice(0, Math.max(1, Math.min(maxResults || LIMITS.maxResults, LIMITS.maxResults)))
    .map(normalizeResult)
    .filter(item => item.url || item.title);
  return { results, text };
}

async function callTool({ url, token, sessionId, tool, args, timeoutMs }) {
  const response = await rpc({
    url,
    token,
    sessionId,
    method: 'tools/call',
    params: { name: tool.name, arguments: args },
    id: 3,
    timeoutMs: timeoutMs || LIMITS.callTimeoutMs,
  });
  const result = response.result || {};
  if (result.isError === true) {
    throw mcpError('tool_error', truncate(contentText(result) || '搜索工具返回错误', 300));
  }
  return result;
}

/** 搜索：握手 → 发现搜索工具 → tools/call → 归一为标题/来源/摘要。 */
async function search({ url, token, query, maxResults }) {
  const session = await openSession({ url, token });
  const tool = findSearchTool(session.tools);
  if (!tool) throw mcpError('missing_tool', '该服务没有提供搜索工具');
  const args = buildSearchArgs(tool, query, maxResults);
  if (!args) throw mcpError('missing_tool', '该服务的搜索工具没有可用的查询参数');
  const result = await callTool({ url, token, sessionId: session.sessionId, tool, args });
  return { ...parseSearchResult(result, maxResults || LIMITS.maxResults), toolName: tool.name };
}

/** 读取：目标 URL 先过本地闸，再调用远程读取工具。 */
async function fetchPage({ url, token, pageUrl }) {
  const { assertFetchableUrl } = requireSecurity();
  assertFetchableUrl(pageUrl);
  const session = await openSession({ url, token });
  const tool = findFetchTool(session.tools);
  if (!tool) throw mcpError('missing_tool', '该服务没有提供网页读取工具');
  const args = buildFetchArgs(tool, pageUrl);
  if (!args) throw mcpError('missing_tool', '该服务的读取工具没有 url 参数');
  const result = await callTool({ url, token, sessionId: session.sessionId, tool, args });
  const text = contentText(result);
  const structured = result && result.structuredContent && typeof result.structuredContent === 'object'
    ? result.structuredContent
    : null;
  return {
    title: truncate((structured && (structured.title || structured.name)) || '', LIMITS.maxTitleChars),
    content: truncate(text, LIMITS.maxContentChars),
    toolName: tool.name,
  };
}

/**
 * 测试连接：握手 + 工具发现 + 固定公开查询试搜（+ 有读取工具时试读一个公开页）。
 * 返回结构直接给设置页；失败时 error 带可执行提示。
 */
async function testConnection({ name, url, token }) {
  const base = { name: (name || '').trim(), url: (url || '').trim() };
  try {
    await assertMcpUrl(url);
  } catch (error) {
    return { ok: false, capabilities: { search: false, fetch: false }, tools: { search: null, fetch: null }, error: toPublicError(error) };
  }

  let session;
  try {
    session = await openSession({ url: base.url, token });
  } catch (error) {
    return { ok: false, capabilities: { search: false, fetch: false }, tools: { search: null, fetch: null }, error: toPublicError(error) };
  }

  const searchTool = findSearchTool(session.tools);
  const fetchTool = findFetchTool(session.tools);
  if (!searchTool) {
    return {
      ok: false,
      capabilities: { search: false, fetch: Boolean(fetchTool) },
      tools: { search: null, fetch: fetchTool ? fetchTool.name : null },
      error: { code: 'missing_tool', message: '该服务没有可用的搜索工具（需要带 query 参数的工具）' },
    };
  }

  let results = [];
  try {
    const args = buildSearchArgs(searchTool, LIMITS.testQuery, 3);
    if (!args) throw mcpError('missing_tool', '该服务的搜索工具没有可用的查询参数');
    const result = await callTool({
      url: base.url,
      token,
      sessionId: session.sessionId,
      tool: searchTool,
      args,
    });
    results = parseSearchResult(result, 3).results;
  } catch (error) {
    return {
      ok: false,
      capabilities: { search: false, fetch: Boolean(fetchTool) },
      tools: { search: searchTool.name, fetch: fetchTool ? fetchTool.name : null },
      error: toPublicError(error),
    };
  }

  let fetchWorks = false;
  if (fetchTool) {
    try {
      const args = buildFetchArgs(fetchTool, LIMITS.testFetchUrl);
      if (!args) throw mcpError('missing_tool', '该服务的读取工具没有 url 参数');
      const result = await callTool({
        url: base.url,
        token,
        sessionId: session.sessionId,
        tool: fetchTool,
        args,
      });
      fetchWorks = contentText(result).length > 0;
    } catch {
      // 读取能力单独记录：试读失败不算整体测试失败。
      fetchWorks = false;
    }
  }

  return {
    ok: true,
    capabilities: { search: true, fetch: fetchWorks },
    tools: { search: searchTool.name, fetch: fetchTool ? fetchTool.name : null },
    sample: results.length
      ? { title: results[0].title, url: results[0].url }
      : null,
    // 成功响应但零条结果：给用户单独提示，不当失败。
    emptyResult: results.length === 0,
    error: null,
  };
}

module.exports = {
  PROTOCOL_VERSION,
  LIMITS,
  bindSecurity,
  assertMcpUrl,
  openSession,
  findSearchTool,
  findFetchTool,
  search,
  fetchPage,
  testConnection,
  toPublicError,
};
