/**
 * 语音模型档案（v2）：旧配置迁移、增删改、切换激活、试听投影与持久化。
 *
 * 隔离：BLUEBIRD_DATA_DIR 指向临时目录，不触碰真实配置。
 * 运行：node --test tests/voice-profiles.test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('node:assert/strict');
const { test, beforeEach } = require('node:test');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-voice-profiles-'));
process.env.BLUEBIRD_DATA_DIR = TMP;

const voiceConfig = require('../server/voice-config');

const { CONFIG_FILE } = voiceConfig;

// v1：模型/音色在顶层，没有档案列表。
const V1_CONFIG = {
  version: 1,
  enabled: true,
  mode: 'smart',
  threshold: 100,
  hideText: true,
  provider: 'dashscope',
  region: 'beijing',
  apiKey: 'sk-test-key',
  endpoint: '',
  savedAt: '2026-01-01T00:00:00.000Z',
  model: 'qwen3-tts-flash',
  voice: 'Ethan',
  languageType: 'Chinese',
  timeoutMs: 15000,
};

function writeConfigFile(config) {
  fs.mkdirSync(TMP, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2) + '\n');
}

function readConfigFile() {
  return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
}

function seedV1() {
  writeConfigFile(V1_CONFIG);
}

beforeEach(() => {
  fs.rmSync(CONFIG_FILE, { force: true });
});

test('旧配置迁移：顶层模型与音色变成唯一一条档案', () => {
  seedV1();

  const config = voiceConfig.getConfig();
  assert.equal(config.version, voiceConfig.SCHEMA_VERSION);
  assert.equal(config.profiles.length, 1);
  assert.equal(config.activeProfileId, config.profiles[0].id);
  assert.equal(config.profileId, config.profiles[0].id);
  // 投影到顶层，TTS/缓存 key 继续按原字段工作。
  assert.equal(config.model, 'qwen3-tts-flash');
  assert.equal(config.voice, 'Ethan');
  assert.equal(config.languageType, 'Chinese');
});

test('迁移是只读的：没有写操作时磁盘仍是旧结构', () => {
  seedV1();
  voiceConfig.getConfig();
  voiceConfig.getConfig();

  const onDisk = readConfigFile();
  assert.equal(onDisk.version, 1);
  assert.equal(onDisk.model, 'qwen3-tts-flash');
});

test('默认配置：一条可直接使用的档案', () => {
  const config = voiceConfig.getConfig();
  assert.equal(config.enabled, false);
  assert.equal(config.threshold, 80);
  assert.equal(config.profiles.length, 1);
  assert.equal(config.model, 'qwen3-tts-flash');
  assert.ok(voiceConfig.VOICES.some(item => item.id === config.voice));
});

test('添加模型不覆盖已有档案，激活项保持不变', () => {
  seedV1();
  const before = voiceConfig.getConfig();
  const original = before.profiles[0];

  const after = voiceConfig.addProfile({
    name: '男声播报',
    model: 'qwen3-tts-flash',
    voice: 'Ethan',
  });

  assert.equal(after.profiles.length, 2);
  const kept = after.profiles.find(item => item.id === original.id);
  assert.ok(kept, '原档案必须保留');
  assert.equal(kept.model, original.model);
  assert.equal(after.activeProfileId, original.id);
  assert.ok(after.profiles.some(item => item.name === '男声播报' && item.voice === 'Ethan'));
});

test('切换激活档案：顶层投影随之变化，缓存 key 也区分开', () => {
  seedV1();
  const config = voiceConfig.getConfig();
  const added = voiceConfig.addProfile({ name: 'Cherry', model: 'qwen3-tts-flash', voice: 'Cherry' });
  const target = added.profiles.find(item => item.voice === 'Cherry');

  const beforeKey = voiceConfig.audioKey('你好', config);
  const switched = voiceConfig.updateConfig({ activeProfileId: target.id });
  const afterConfig = voiceConfig.getConfig();

  assert.equal(switched.activeProfileId, target.id);
  assert.equal(afterConfig.voice, 'Cherry');
  assert.notEqual(voiceConfig.audioKey('你好', afterConfig), beforeKey);
});

test('旧前端写顶层 model/voice：只改激活档案，不新增档案', () => {
  seedV1();
  const config = voiceConfig.updateConfig({ model: 'qwen3-tts-flash-2026', voice: 'Chelsie' });

  assert.equal(config.profiles.length, 1);
  assert.equal(config.profiles[0].model, 'qwen3-tts-flash-2026');
  assert.equal(config.profiles[0].voice, 'Chelsie');
  assert.equal(config.model, 'qwen3-tts-flash-2026');
});

test('新增档案校验：非法音色、非法模型、超长名称都拒绝', () => {
  assert.throws(() => voiceConfig.addProfile({ model: 'qwen3-tts-flash', voice: 'Nobody' }), /invalid_voice/);
  assert.throws(() => voiceConfig.addProfile({ model: 'bad model!', voice: 'Cherry' }), /invalid_model/);
  assert.throws(
    () => voiceConfig.addProfile({ name: '名'.repeat(21), model: 'qwen3-tts-flash', voice: 'Cherry' }),
    /invalid_profile_name/
  );
});

test('档案数量上限：超过 10 条拒绝新增', () => {
  seedV1();
  for (let index = 0; index < voiceConfig.MAX_PROFILES - 1; index += 1) {
    voiceConfig.addProfile({ name: `副本 ${index + 1}`, model: 'qwen3-tts-flash', voice: 'Cherry' });
  }
  assert.equal(voiceConfig.getConfig().profiles.length, voiceConfig.MAX_PROFILES);
  assert.throws(
    () => voiceConfig.addProfile({ name: '再来一条', model: 'qwen3-tts-flash', voice: 'Cherry' }),
    /too_many_profiles/
  );
});

test('编辑档案：名称、模型、音色都能改，且不影响其他档案', () => {
  const first = voiceConfig.getConfig().profiles[0];
  const config = voiceConfig.addProfile({ name: '备用', model: 'qwen3-tts-flash', voice: 'Ethan' });
  const second = config.profiles.find(item => item.id !== first.id);

  const updated = voiceConfig.updateProfile(second.id, {
    name: '夜间男声',
    model: 'qwen3-tts-flash-2026',
    voice: 'Serena',
  });

  const changed = updated.profiles.find(item => item.id === second.id);
  assert.equal(changed.name, '夜间男声');
  assert.equal(changed.model, 'qwen3-tts-flash-2026');
  assert.equal(changed.voice, 'Serena');
  assert.equal(updated.profiles.find(item => item.id === first.id).voice, first.voice);
  assert.throws(() => voiceConfig.updateProfile('missing', { name: 'x' }), /profile_not_found/);
});

test('删除非激活档案：激活项不变', () => {
  const first = voiceConfig.getConfig().profiles[0];
  const config = voiceConfig.addProfile({ name: '备用', model: 'qwen3-tts-flash', voice: 'Ethan' });
  const second = config.profiles.find(item => item.id !== first.id);

  const removed = voiceConfig.removeProfile(second.id);
  assert.equal(removed.profiles.length, 1);
  assert.equal(removed.activeProfileId, first.id);
});

test('删除激活档案：自动切到剩余第一条', () => {
  const first = voiceConfig.getConfig().profiles[0];
  const config = voiceConfig.addProfile({ name: '备用', model: 'qwen3-tts-flash', voice: 'Ethan' });
  const second = config.profiles.find(item => item.id !== first.id);

  voiceConfig.updateConfig({ activeProfileId: second.id });
  const removed = voiceConfig.removeProfile(second.id);

  assert.equal(removed.profiles.length, 1);
  assert.equal(removed.activeProfileId, first.id);
  assert.equal(removed.voice, first.voice);
});

test('最后一条档案不允许删除', () => {
  const only = voiceConfig.getConfig().profiles[0];
  assert.throws(() => voiceConfig.removeProfile(only.id), /last_profile/);
});

test('试听指定档案：投影正确，但不改变激活档案', () => {
  seedV1();
  const config = voiceConfig.addProfile({ name: '女声', model: 'qwen3-tts-flash', voice: 'Cherry' });
  const target = config.profiles.find(item => item.voice === 'Cherry');

  const preview = voiceConfig.getProfileConfig(target.id);
  assert.equal(preview.model, target.model);
  assert.equal(preview.voice, 'Cherry');
  assert.equal(preview.profileId, target.id);
  assert.equal(voiceConfig.getConfig().activeProfileId, config.activeProfileId);
  assert.throws(() => voiceConfig.getProfileConfig('missing'), /profile_not_found/);
});

test('写操作后落盘为 v2：不再有顶层 model/voice', () => {
  seedV1();
  voiceConfig.addProfile({ name: '男声', model: 'qwen3-tts-flash', voice: 'Ethan' });

  const onDisk = readConfigFile();
  assert.equal(onDisk.version, 2);
  assert.equal(onDisk.profiles.length, 2);
  assert.ok(onDisk.activeProfileId);
  assert.equal(onDisk.model, undefined);
  assert.equal(onDisk.voice, undefined);
  assert.equal(onDisk.languageType, undefined);
  assert.equal(onDisk.apiKey, V1_CONFIG.apiKey);
});

test('损坏的档案条目被修正，其余档案照常可用', () => {
  writeConfigFile({
    ...V1_CONFIG,
    version: 2,
    activeProfileId: 'p_ok',
    profiles: [
      { id: 'p_ok', name: '正常', model: 'qwen3-tts-flash', voice: 'Cherry', languageType: 'Chinese' },
      { id: 'p_ok', name: '重复 id', model: 'not a model!', voice: 'Nobody' },
    ],
  });

  const config = voiceConfig.getConfig();
  assert.equal(config.profiles.length, 2);
  const ids = config.profiles.map(item => item.id);
  assert.equal(new Set(ids).size, 2, '重复 id 必须被拆开');
  const repaired = config.profiles.find(item => item.name === '重复 id');
  assert.equal(repaired.model, 'qwen3-tts-flash');
  assert.ok(voiceConfig.VOICES.some(item => item.id === repaired.voice));
});
