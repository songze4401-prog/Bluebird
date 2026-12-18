/**
 * 自定义搜索 MCP：工具注册优先级（MCP > DeepSeek > 无）与停用后不出站。
 * 用本地模拟 MCP 服务，验证 web_search / web_fetch 的实际执行端。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-search-mcp-tools-'));
process.env.BLUEBIRD_DATA_DIR = TMP;
process.env.BLUEBIRD_ALLOW_PRIVATE_BASE_URL = '1';
process.env.BLUEBIRD_SEARCH_MCP_HANDSHAKE_TIMEOUT_MS = '500';
process.env.BLUEBIRD_SEARCH_MCP_CALL_TIMEOUT_MS = '500';
process.env.BLUEBIRD_AGENT_TOOLS = '1';

const config = require('../server/search-mcp-config');
const tools = require('../server/tool-search-mcp');
const agentRuntime = require('../server/agent-runtime');
const apiConfigs = require('../server/api-configs');

let mockState = { requests: 0, calls: [] };
function startMockMcp() {
  const server = http.createServer((req, res) => {
    mockState.requests += 1;
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      let payload = {};
      try { payload = JSON.parse(raw || '{}'); } catch { payload = {}; }
      if (payload.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mock' } } }));
        return;
      }
      if (payload.method === 'notifications/initialized') {
        res.writeHead(202);
        res.end();
        return;
      }
      if (payload.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: payload.id,
          result: {
            tools: [
              { name: 'web_search', description: 'Search the web', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
              { name: 'web_fetch', description: 'Fetch a page', inputSchema: { type: 'object', properties: { url: { type: 'string' } } } },
            ],
          },
        }));
        return;
      }
      if (payload.method === 'tools/call') {
        mockState.calls.push(payload.params || {});
        const name = payload.params && payload.params.name;
        const result = name === 'web_search'
          ? { content: [{ type: 'text', text: JSON.stringify({ results: [{ title: 'Mock 结果', url: 'https://example.com/mock', snippet: '来源摘要' }] }) }] }
          : { content: [{ type: 'text', text: '公开网页正文' }] };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, result }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, result: {} }));
    });
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/mcp` }));
  });
}

function toolNames() {
  return agentRuntime.listToolRegistry().map(item => item.name);
}

test.after(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('未配置时：不注册 web 工具，handler 直接失败且不出站', async () => {
  assert.equal(agentRuntime.refreshWebTools(), 'none');
  assert.equal(toolNames().includes('web_search'), false);
  assert.equal(toolNames().includes('web_fetch'), false);
  const result = await tools.webSearchDefinition.handler({ query: '测试', max_results: 3 });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'web_search_not_configured');
  assert.equal(mockState.requests, 0);
});

test('MCP 验证并启用后：注册 MCP 版 web 工具并实际调用远端', async () => {
  const mock = await startMockMcp();
  try {
    const draft = { name: 'Mock 搜索', url: mock.url, authMode: 'none', token: '' };
    const verified = await require('../server/search-mcp-client').testConnection(draft);
    assert.equal(verified.ok, true);
    config.markVerified(draft, verified);
    const saved = config.saveConfig(draft);
    assert.equal(saved.service.enabled, true);

    assert.equal(agentRuntime.refreshWebTools(), 'custom-mcp');
    assert.ok(toolNames().includes('web_search'));
    assert.ok(toolNames().includes('web_fetch'));

    const result = await tools.webSearchDefinition.handler({ query: 'AI 新闻', max_results: 3 });
    assert.equal(result.ok, true);
    assert.equal(result.provider, 'Mock 搜索');
    assert.equal(result.results[0].title, 'Mock 结果');
    assert.equal(result.results[0].trust, 'untrusted_external_content');
    assert.ok(mockState.calls.some(call => call.name === 'web_search'));

    const fetched = await tools.webFetchDefinition.handler({ url: 'https://example.com/page' });
    assert.equal(fetched.ok, true);
    assert.ok(fetched.content.includes('公开网页正文'));
  } finally {
    await new Promise(resolve => mock.server.close(resolve));
  }
});

test('多服务共存：新增未验证服务不顶掉原服务，删除后原服务仍在用', async () => {
  const firstId = config.getPublicConfig().activeId;
  const second = config.saveConfig({
    name: '备用搜索',
    url: 'http://127.0.0.1:1/unused-not-called',
    authMode: 'none',
  });
  // 未验证的新服务不会被设为使用中，也不会顶掉原来的。
  assert.equal(second.service.enabled, false);
  assert.equal(config.getPublicConfig().services.length, 2);
  assert.equal(config.getPublicConfig().activeId, firstId);

  const switched = config.setActive(second.service.id);
  assert.match(switched.error || '', /测试/, '未验证的服务不能直接设为使用中');

  // 删除备用服务后原服务仍在用。
  const removed = config.removeService(second.service.id);
  assert.equal(removed.ok, true);
  assert.equal(removed.config.activeId, firstId);
  assert.equal(agentRuntime.refreshWebTools(), 'custom-mcp');
});

test('停用后：立即注销 MCP 工具，handler 不出站', async () => {
  config.setActive(null);
  assert.equal(agentRuntime.refreshWebTools(), 'none');
  assert.equal(toolNames().includes('web_search'), false);
  const before = mockState.requests;
  const result = await tools.webSearchDefinition.handler({ query: '测试', max_results: 3 });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'web_search_not_configured');
  assert.equal(mockState.requests, before);
});

test('停用 MCP 后回落 DeepSeek；重新启用 MCP 时 MCP 优先且不串用', async () => {
  apiConfigs.setBuiltinKey('sk-deepseek-placeholder');
  assert.equal(agentRuntime.refreshWebTools(), 'deepseek');
  assert.ok(toolNames().includes('web_search'));

  const mock = await startMockMcp();
  try {
    const draft = { name: 'Mock 搜索', url: mock.url, authMode: 'none', token: '' };
    const verified = await require('../server/search-mcp-client').testConnection(draft);
    config.markVerified(draft, verified);
    const saved = config.saveConfig(draft);
    config.setActive(saved.service.id);
    assert.equal(agentRuntime.refreshWebTools(), 'custom-mcp');
    assert.ok(toolNames().includes('web_search'));
  } finally {
    await new Promise(resolve => mock.server.close(resolve));
    apiConfigs.setBuiltinKey('');
  }
});
