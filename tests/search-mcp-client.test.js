/**
 * 自定义搜索 MCP 客户端：本地模拟 Streamable HTTP 服务覆盖全部分支。
 *
 * 覆盖：握手/工具发现/搜索/网页读取、鉴权失败、限流、超时、空结果、
 * 缺工具、坏响应、超大响应、跨源重定向拒绝、同源重定向跟随、Token 只发同源。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

// 测试钩子：压缩超时，避免单测真的等 15s/30s；旁路只用于本机 mock。
process.env.BLUEBIRD_ALLOW_PRIVATE_BASE_URL = '1';
process.env.BLUEBIRD_SEARCH_MCP_HANDSHAKE_TIMEOUT_MS = '300';
process.env.BLUEBIRD_SEARCH_MCP_CALL_TIMEOUT_MS = '300';

const { assertPublicUrl } = require('../server/model-adapter');
const { assertFetchableUrl } = require('../server/tool-web');
const client = require('../server/search-mcp-client');
// 组装根在 agent-runtime 里注入 URL 校验；单测直接绑定同一份实现。
client.bindSecurity({ assertPublicUrl, assertFetchableUrl });

const DEFAULT_TOOLS = [
  {
    name: 'web_search',
    description: 'Search the public web',
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'number' } } },
  },
  {
    name: 'web_fetch',
    description: 'Fetch a public web page',
    inputSchema: { type: 'object', properties: { url: { type: 'string' } } },
  },
];

function startMcpServer(options = {}) {
  const state = { requests: 0, authorizations: [], methods: [], paths: [] };
  const server = http.createServer((req, res) => {
    state.requests += 1;
    state.paths.push(req.url || '');
    state.authorizations.push(req.headers.authorization || '');
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      let payload = {};
      try { payload = JSON.parse(raw || '{}'); } catch { payload = {}; }
      state.methods.push(payload.method || '');

      // 同源重定向：首跳到 /mcp-inner，第二跳正常处理。
      if (options.sameOriginRedirect && req.url === '/mcp' && payload.method === 'initialize') {
        res.writeHead(307, { location: '/mcp-inner' });
        res.end();
        return;
      }
      if (options.redirectTo && payload.method === 'initialize') {
        res.writeHead(307, { location: options.redirectTo });
        res.end();
        return;
      }

      const respond = () => handle(req, res, payload, options);
      if (options.delayMs) setTimeout(respond, options.delayMs);
      else respond();
    });
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, state, url: `http://127.0.0.1:${server.address().port}/mcp` });
    });
  });
}

function handle(req, res, payload, options) {
  if (options.status) {
    res.writeHead(options.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'mock failure' }));
    return;
  }
  if (options.badJson) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('not-json');
    return;
  }
  const tools = options.tools || DEFAULT_TOOLS;
  if (payload.method === 'initialize') {
    res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' });
    res.end(JSON.stringify({
      jsonrpc: '2.0',
      id: payload.id,
      result: {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'mock-search', version: '1.0.0' },
      },
    }));
    return;
  }
  if (payload.method === 'notifications/initialized') {
    res.writeHead(202);
    res.end();
    return;
  }
  if (payload.method === 'tools/list') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, result: { tools } }));
    return;
  }
  if (payload.method === 'tools/call') {
    const name = payload.params && payload.params.name;
    if (options.oversized) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: payload.id,
        result: { content: [{ type: 'text', text: 'x'.repeat(1024 * 1024 + 10) }] },
      }));
      return;
    }
    if (options.toolError) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: payload.id,
        result: { content: [{ type: 'text', text: '工具执行失败' }], isError: true },
      }));
      return;
    }
    let result;
    if (name === 'web_search') {
      const results = options.searchResults !== undefined
        ? options.searchResults
        : [{ title: 'Example', url: 'https://example.com/a', snippet: '公开摘要' }];
      result = { content: [{ type: 'text', text: JSON.stringify({ results }) }] };
    } else if (name === 'web_fetch') {
      result = { content: [{ type: 'text', text: options.fetchText || '# Example\n公开网页正文' }] };
    } else {
      result = { content: [{ type: 'text', text: '' }] };
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, result }));
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, result: {} }));
}

function close(server) {
  return new Promise(resolve => server.close(resolve));
}

test('测试连接：握手、工具发现、试搜与试读，Token 只带在请求头', async () => {
  const mock = await startMcpServer();
  try {
    const result = await client.testConnection({ name: 'mock', url: mock.url, token: 'test-token' });
    assert.equal(result.ok, true);
    assert.deepEqual(result.capabilities, { search: true, fetch: true });
    assert.equal(result.tools.search, 'web_search');
    assert.equal(result.tools.fetch, 'web_fetch');
    assert.equal(result.sample.title, 'Example');
    assert.equal(result.emptyResult, false);
    assert.ok(mock.state.methods.includes('initialize'));
    assert.ok(mock.state.methods.includes('notifications/initialized'));
    assert.ok(mock.state.methods.includes('tools/list'));
    assert.ok(mock.state.methods.includes('tools/call'));
    assert.ok(mock.state.authorizations.every(value => value === 'Bearer test-token'));
  } finally {
    await close(mock.server);
  }
});

test('搜索与网页读取：结果归一为标题/来源/摘要', async () => {
  const mock = await startMcpServer({
    searchResults: [
      { title: 'One', url: 'https://example.com/1', snippet: '摘要一' },
      { title: 'Two', link: 'https://example.com/2', description: '摘要二' },
    ],
    fetchText: '# 标题\n正文段落',
  });
  try {
    const searched = await client.search({ url: mock.url, token: '', query: 'AI 新闻', maxResults: 5 });
    assert.equal(searched.results.length, 2);
    assert.equal(searched.results[0].url, 'https://example.com/1');
    assert.equal(searched.results[1].url, 'https://example.com/2');
    assert.equal(searched.results[0].trust, 'untrusted_external_content');
    const fetched = await client.fetchPage({ url: mock.url, token: '', pageUrl: 'https://example.com/page' });
    assert.ok(fetched.content.includes('正文段落'));
  } finally {
    await close(mock.server);
  }
});

test('空结果：连接成功但单独标记', async () => {
  const mock = await startMcpServer({ searchResults: [] });
  try {
    const result = await client.testConnection({ url: mock.url, token: '' });
    assert.equal(result.ok, true);
    assert.equal(result.emptyResult, true);
    assert.equal(result.sample, null);
  } finally {
    await close(mock.server);
  }
});

test('缺少搜索工具：返回 missing_tool', async () => {
  const mock = await startMcpServer({
    tools: [{ name: 'web_fetch', description: 'Fetch', inputSchema: { type: 'object', properties: { url: { type: 'string' } } } }],
  });
  try {
    const result = await client.testConnection({ url: mock.url, token: '' });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'missing_tool');
  } finally {
    await close(mock.server);
  }
});

test('HTTP 错误映射：401/429/500', async () => {
  for (const [status, code] of [[401, 'auth_failed'], [429, 'rate_limited'], [500, 'bad_response']]) {
    const mock = await startMcpServer({ status });
    try {
      const result = await client.testConnection({ url: mock.url, token: '' });
      assert.equal(result.ok, false);
      assert.equal(result.error.code, code, String(status));
    } finally {
      await close(mock.server);
    }
  }
});

test('坏响应与工具错误', async () => {
  const bad = await startMcpServer({ badJson: true });
  try {
    const result = await client.testConnection({ url: bad.url, token: '' });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'bad_response');
  } finally {
    await close(bad.server);
  }
  const toolError = await startMcpServer({ toolError: true });
  try {
    const result = await client.testConnection({ url: toolError.url, token: '' });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'tool_error');
  } finally {
    await close(toolError.server);
  }
});

test('超时：按客户端预算中断', async () => {
  const mock = await startMcpServer({ delayMs: 900 });
  try {
    const started = Date.now();
    const result = await client.testConnection({ url: mock.url, token: '' });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'timeout');
    assert.ok(Date.now() - started < 5000);
  } finally {
    await close(mock.server);
  }
});

test('跨源重定向被拒绝，目标来源收不到请求（Token 不外泄）', async () => {
  const other = await startMcpServer();
  const redirecting = await startMcpServer({ redirectTo: other.url });
  try {
    const result = await client.testConnection({ url: redirecting.url, token: 'secret-token' });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'redirect_blocked');
    assert.equal(other.state.requests, 0);
  } finally {
    await close(redirecting.server);
    await close(other.server);
  }
});

test('同源重定向跟随并仍能完成测试', async () => {
  const mock = await startMcpServer({ sameOriginRedirect: true });
  try {
    const result = await client.testConnection({ url: mock.url, token: '' });
    assert.equal(result.ok, true);
    assert.ok(mock.state.paths.includes('/mcp-inner'));
  } finally {
    await close(mock.server);
  }
});

test('响应超过大小上限被拦截', async () => {
  const mock = await startMcpServer({ oversized: true });
  try {
    const result = await client.testConnection({ url: mock.url, token: '' });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'response_too_large');
  } finally {
    await close(mock.server);
  }
});

test('非 https 地址在未开测试旁路时被拒绝', async () => {
  const previous = process.env.BLUEBIRD_ALLOW_PRIVATE_BASE_URL;
  process.env.BLUEBIRD_ALLOW_PRIVATE_BASE_URL = '0';
  try {
    const result = await client.testConnection({ url: 'http://127.0.0.1:9/mcp', token: '' });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'insecure_url');
  } finally {
    if (previous === undefined) delete process.env.BLUEBIRD_ALLOW_PRIVATE_BASE_URL;
    else process.env.BLUEBIRD_ALLOW_PRIVATE_BASE_URL = previous;
  }
});
