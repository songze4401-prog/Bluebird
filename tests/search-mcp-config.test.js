/**
 * 自定义搜索 MCP 配置：空配置、保存、验证失效、重启保留、启停与非法输入。
 * 数据目录指向临时目录，绝不触碰仓库 server/data。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bb-search-mcp-config-'));
process.env.BLUEBIRD_DATA_DIR = TMP;

const apiConfigs = require('../server/api-configs');
const config = require('../server/search-mcp-config');
// 组装根在 agent-runtime 里注入密钥存储；单测直接绑定同一份实现。
config.bindSecretStore({ getSecret: apiConfigs.getSecret, setSecret: apiConfigs.setSecret });
let active = config;

test.after(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

const URL_PRIMARY = 'https://search.example.com/mcp';
const TOKEN = 'sk-search-secret-token';

test('新装为空配置：无预置地址、无凭据、未启用', () => {
  const publicConfig = config.getPublicConfig();
  assert.equal(publicConfig.url, '');
  assert.equal(publicConfig.enabled, false);
  assert.equal(publicConfig.hasToken, false);
  assert.equal(publicConfig.ready, false);
  assert.equal(config.isReady(), false);
});

test('Bearer 模式缺少 Token 时拒绝保存', () => {
  const result = config.saveConfig({ name: '搜索', url: URL_PRIMARY, authMode: 'bearer', token: '' });
  assert.ok(result.error);
  assert.match(result.error, /Token/);
});

test('未测试的地址只能保存，不能启用', () => {
  const result = config.saveConfig({ name: '搜索', url: URL_PRIMARY, authMode: 'bearer', token: TOKEN });
  assert.equal(result.ok, true);
  assert.equal(result.requiresTest, true);
  assert.equal(result.config.enabled, false);
  assert.equal(result.config.verified, false);
  assert.equal(result.config.ready, false);
});

test('测试通过后保存即启用，公共配置不含 Token 明文', () => {
  const draft = { name: '搜索', url: URL_PRIMARY, authMode: 'bearer', token: TOKEN };
  config.markVerified(draft, {
    capabilities: { search: true, fetch: true },
    tools: { search: 'web_search', fetch: 'web_fetch' },
  });
  const saved = config.saveConfig(draft);
  assert.equal(saved.ok, true);
  assert.equal(saved.config.enabled, true);
  assert.equal(saved.config.verified, true);
  assert.equal(saved.config.ready, true);
  assert.equal(saved.config.hasToken, true);
  assert.equal(JSON.stringify(saved.config).includes(TOKEN), false);
  // 内部运行时需要 Token 才能调用远端；它只存在于后端进程内。
  assert.equal(config.getRuntime().token, TOKEN);
});

test('重启后配置与验证状态保留，Token 仍只在内部', () => {
  delete require.cache[require.resolve('../server/search-mcp-config')];
  const reloaded = require('../server/search-mcp-config');
  reloaded.bindSecretStore({ getSecret: apiConfigs.getSecret, setSecret: apiConfigs.setSecret });
  active = reloaded;
  const publicConfig = reloaded.getPublicConfig();
  assert.equal(publicConfig.url, URL_PRIMARY);
  assert.equal(publicConfig.enabled, true);
  assert.equal(publicConfig.verified, true);
  assert.equal(publicConfig.ready, true);
  assert.equal(JSON.stringify(publicConfig).includes(TOKEN), false);
  assert.equal(reloaded.getRuntime().token, TOKEN);
});

test('停用后立即不可用，运行时配置为空', () => {
  const result = active.setEnabled(false);
  assert.equal(result.ok, true);
  assert.equal(result.config.enabled, false);
  assert.equal(result.config.ready, false);
  assert.equal(active.isReady(), false);
  assert.equal(active.getRuntime(), null);
});

test('地址改变后验证结论失效，不能直接启用', () => {
  const saved = active.saveConfig({ name: '搜索', url: 'https://other.example.com/mcp', authMode: 'bearer', token: TOKEN });
  assert.equal(saved.ok, true);
  assert.equal(saved.requiresTest, true);
  assert.equal(saved.config.enabled, false);
  assert.equal(saved.config.verified, false);
  const enable = active.setEnabled(true);
  assert.ok(enable.error);
  assert.match(enable.error, /测试/);
});

test('无需认证时携带 Token 属于非法输入', () => {
  const result = active.saveConfig({ name: '搜索', url: 'https://other.example.com/mcp', authMode: 'none', token: 'should-not-be-here' });
  assert.ok(result.error);
});
