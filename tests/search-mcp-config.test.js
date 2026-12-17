/**
 * 自定义搜索 MCP 配置：空配置、多服务共存、上限、切换使用中、验证失效、
 * 重启保留、删除与旧版单配置迁移。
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
const URL_BACKUP = 'https://backup.example.com/mcp';
const TOKEN = 'sk-search-secret-token';
const TOKEN_BACKUP = 'sk-search-backup-token';

let primaryId = '';

test('新装为空列表：无预置地址、无凭据、未使用', () => {
  const publicConfig = config.getPublicConfig();
  assert.deepEqual(publicConfig.services, []);
  assert.equal(publicConfig.activeId, null);
  assert.equal(publicConfig.ready, false);
  assert.equal(publicConfig.maxServices, 100);
  assert.equal(config.isReady(), false);
  assert.equal(config.getRuntime(), null);
});

test('Bearer 模式缺少 Token 时拒绝保存', () => {
  const result = config.saveConfig({ name: '搜索', url: URL_PRIMARY, authMode: 'bearer', token: '' });
  assert.ok(result.error);
  assert.match(result.error, /Token/);
});

test('未测试的地址只能保存，不能设为使用中', () => {
  const result = config.saveConfig({ name: '搜索', url: URL_PRIMARY, authMode: 'bearer', token: TOKEN });
  assert.equal(result.ok, true);
  assert.equal(result.requiresTest, true);
  assert.equal(result.service.enabled, false);
  assert.equal(result.service.verified, false);
  assert.equal(result.service.ready, false);
  assert.equal(result.config.services.length, 1);
  primaryId = result.service.id;
  assert.ok(primaryId);
});

test('测试通过后保存即使用，公共配置不含 Token 明文', () => {
  const draft = { name: '搜索', url: URL_PRIMARY, authMode: 'bearer', token: TOKEN };
  config.markVerified(draft, {
    capabilities: { search: true, fetch: true },
    tools: { search: 'web_search', fetch: 'web_fetch' },
  });
  const saved = config.saveConfig({ ...draft, id: primaryId });
  assert.equal(saved.ok, true);
  assert.equal(saved.service.id, primaryId);
  assert.equal(saved.service.enabled, true);
  assert.equal(saved.service.verified, true);
  assert.equal(saved.service.ready, true);
  assert.equal(saved.service.hasToken, true);
  assert.equal(JSON.stringify(saved.config).includes(TOKEN), false);
  // 内部运行时需要 Token 才能调用远端；它只存在于后端进程内。
  assert.equal(config.getRuntime().token, TOKEN);
});

test('重启后服务列表与验证状态保留，Token 仍只在内部', () => {
  delete require.cache[require.resolve('../server/search-mcp-config')];
  const reloaded = require('../server/search-mcp-config');
  reloaded.bindSecretStore({ getSecret: apiConfigs.getSecret, setSecret: apiConfigs.setSecret });
  active = reloaded;
  const publicConfig = reloaded.getPublicConfig();
  assert.equal(publicConfig.services.length, 1);
  assert.equal(publicConfig.services[0].id, primaryId);
  assert.equal(publicConfig.services[0].url, URL_PRIMARY);
  assert.equal(publicConfig.services[0].enabled, true);
  assert.equal(publicConfig.services[0].verified, true);
  assert.equal(publicConfig.services[0].ready, true);
  assert.equal(JSON.stringify(publicConfig).includes(TOKEN), false);
  assert.equal(reloaded.getRuntime().token, TOKEN);
});

test('新增第二个服务不会顶掉原来的，切换使用中只保留一个', () => {
  const draft = { name: '备用搜索', url: URL_BACKUP, authMode: 'bearer', token: TOKEN_BACKUP };
  active.markVerified(draft, {
    capabilities: { search: true, fetch: false },
    tools: { search: 'search', fetch: null },
  });
  const saved = active.saveConfig(draft);
  assert.equal(saved.ok, true);
  assert.equal(saved.config.services.length, 2);
  assert.equal(saved.service.enabled, true);
  const backupId = saved.service.id;
  assert.notEqual(backupId, primaryId);
  // 新服务成为使用中，老服务仍然存在，只是不再使用。
  const primary = saved.config.services.find(service => service.id === primaryId);
  assert.equal(primary.enabled, false);
  assert.equal(primary.url, URL_PRIMARY);
  assert.equal(active.getRuntime().token, TOKEN_BACKUP);

  // 切回老服务：使用中的只有一个，运行时令牌跟着切换。
  const switched = active.setActive(primaryId);
  assert.equal(switched.ok, true);
  assert.equal(switched.config.activeId, primaryId);
  assert.equal(switched.config.services.filter(service => service.enabled).length, 1);
  assert.equal(active.getRuntime().token, TOKEN);
});

test('最多保存 100 个服务，超出时拒绝新增', () => {
  const before = active.getPublicConfig().services.length;
  for (let index = before; index < 100; index += 1) {
    const saved = active.saveConfig({
      name: `备用 ${index}`,
      url: `https://filler-${index}.example.com/mcp`,
      authMode: 'none',
      token: '',
    });
    assert.equal(saved.ok, true);
  }
  assert.equal(active.getPublicConfig().services.length, 100);
  const overflow = active.saveConfig({
    name: '第 101 个',
    url: 'https://overflow.example.com/mcp',
    authMode: 'none',
  });
  assert.ok(overflow.error);
  assert.match(overflow.error, /100/);
  // 删掉一个后可以再新增。
  const victim = active.getPublicConfig().services.find(service => service.id !== primaryId);
  const removed = active.removeService(victim.id);
  assert.equal(removed.ok, true);
  assert.equal(removed.config.services.length, 99);
  const again = active.saveConfig({ name: '补位', url: 'https://refill.example.com/mcp', authMode: 'none' });
  assert.equal(again.ok, true);
  assert.equal(again.config.services.length, 100);
});

test('停用后立即不可用，运行时配置为空', () => {
  const result = active.setActive(null);
  assert.equal(result.ok, true);
  assert.equal(result.config.activeId, null);
  assert.equal(result.config.ready, false);
  assert.equal(active.isReady(), false);
  assert.equal(active.getRuntime(), null);
  const enabled = active.setActive(primaryId);
  assert.equal(enabled.ok, true);
  assert.equal(enabled.config.ready, true);
});

test('地址改变后验证结论失效，不能直接启用', () => {
  const saved = active.saveConfig({
    id: primaryId,
    name: '搜索',
    url: 'https://other.example.com/mcp',
    authMode: 'bearer',
    token: TOKEN,
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.requiresTest, true);
  assert.equal(saved.service.enabled, false);
  assert.equal(saved.service.verified, false);
  const enable = active.setActive(primaryId);
  assert.ok(enable.error);
  assert.match(enable.error, /测试/);
});

test('无需认证时携带 Token 属于非法输入', () => {
  const result = active.saveConfig({ name: '搜索', url: 'https://other.example.com/mcp', authMode: 'none', token: 'should-not-be-here' });
  assert.ok(result.error);
});

test('删除服务会清掉它自己的 Token 槽', () => {
  const removed = active.removeService(primaryId);
  assert.equal(removed.ok, true);
  assert.equal(removed.config.services.some(service => service.id === primaryId), false);
  assert.equal(active.getStoredToken(primaryId), '');
  const missing = active.removeService(primaryId);
  assert.match(missing.error, /不存在/);
});

test('旧版单配置自动迁移为一条服务，Token 移到独立槽', () => {
  const legacyToken = 'sk-legacy-token';
  const legacyUrl = 'https://legacy.example.com/mcp';
  const fingerprint = active.fingerprintOf({ url: legacyUrl, authMode: 'bearer', token: legacyToken });
  active.clearConfig();
  fs.writeFileSync(
    path.join(TMP, 'search-mcp.json'),
    JSON.stringify({
      version: 1,
      name: '旧搜索',
      url: legacyUrl,
      authMode: 'bearer',
      enabled: true,
      verifiedAt: new Date().toISOString(),
      fingerprint,
      capabilities: { search: true, fetch: false },
      tools: { search: 'web_search', fetch: null },
    })
  );
  apiConfigs.setSecret('search_mcp_token', legacyToken);

  delete require.cache[require.resolve('../server/search-mcp-config')];
  const migrated = require('../server/search-mcp-config');
  migrated.bindSecretStore({ getSecret: apiConfigs.getSecret, setSecret: apiConfigs.setSecret });
  active = migrated;

  const publicConfig = migrated.getPublicConfig();
  assert.equal(publicConfig.services.length, 1);
  assert.equal(publicConfig.services[0].name, '旧搜索');
  assert.equal(publicConfig.services[0].url, legacyUrl);
  assert.equal(publicConfig.services[0].enabled, true);
  assert.equal(publicConfig.services[0].verified, true);
  assert.equal(publicConfig.services[0].hasToken, true);
  assert.equal(migrated.getRuntime().token, legacyToken);
  // 迁移完成后旧共用槽清空，避免两个槽指向同一凭据。
  assert.equal(apiConfigs.getSecret('search_mcp_token'), '');
});
