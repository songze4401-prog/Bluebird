/**
 * 语音模块基座测试：配置校验 / 80 字阈值 / Markdown 剥离 / 缓存 key /
 * DashScope HTTP 调用与音频落盘 / 下载失败降级。
 *
 * 隔离：BLUEBIRD_DATA_DIR 指向临时目录，fetch 走桩，不请求外部服务。
 * 运行：node --test tests/voice-module.test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('node:assert/strict');
const { test, beforeEach, afterEach } = require('node:test');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-voice-'));
process.env.BLUEBIRD_DATA_DIR = TMP;
// 本地 stub 端点走 127.0.0.1；SSRF 专项用例会临时关闭这个测试旁路。
process.env.BLUEBIRD_ALLOW_PRIVATE_BASE_URL = '1';

const voiceConfig = require('../server/voice-config');
const voiceTts = require('../server/voice-tts');

const originalFetch = global.fetch;

function restoreFetch() {
  global.fetch = originalFetch;
}

// SSRF 校验始终执行；这里只替换"校验通过后怎么发请求"，让现有 fetch 桩继续生效。
beforeEach(() => {
  voiceTts.setPinnedFetchFactoryForTests(async () => global.fetch);
});
afterEach(() => {
  voiceTts.setPinnedFetchFactoryForTests(null);
  restoreFetch();
});

test('朗读文本剥离情绪与提醒标签', () => {
  // 这些标签对用户不可见，也绝不能被 TTS 念出来。
  assert.equal(
    voiceTts.cleanSpeechText('[mood:calm]好的[remind:明早八点|提醒我喝水]'),
    '好的'
  );
  assert.equal(
    voiceTts.cleanSpeechText('[remind:十分钟后|提醒我喝水]到点了'),
    '到点了'
  );
});

test('默认配置：关闭、80 字阈值、音色白名单', () => {
  const config = voiceConfig.getConfig();
  assert.equal(config.enabled, false);
  assert.equal(config.threshold, 80);
  assert.equal(config.mode, 'all');
  assert.equal(config.hideText, false);
  assert.equal(config.model, 'qwen3-tts-flash');
  assert.ok(voiceConfig.VOICES.some(item => item.id === config.voice));
});

test('配置更新校验：非法 mode / threshold / voice 都拒绝', () => {
  assert.throws(() => voiceConfig.updateConfig({ mode: 'bogus' }), /invalid_mode/);
  assert.throws(() => voiceConfig.updateConfig({ threshold: 0 }), /invalid_threshold/);
  assert.throws(() => voiceConfig.updateConfig({ threshold: 601 }), /invalid_threshold/);
  assert.throws(() => voiceConfig.updateConfig({ voice: 'no-such-voice' }), /invalid_voice/);
  assert.throws(() => voiceConfig.updateConfig({ enabled: 'yes' }), /invalid_enabled/);
});

test('公开配置不回传 API Key 明文', () => {
  voiceConfig.updateConfig({ apiKey: 'sk-secret' });
  const publicConfig = voiceConfig.getPublicConfig();
  assert.equal(publicConfig.apiKey, undefined);
  assert.equal(publicConfig.apiKeySet, true);
  assert.ok(Array.isArray(publicConfig.voices));
});

test('智能模式 80 字阈值；Markdown 与代码块不计数', () => {
  const config = { ...voiceConfig.getConfig(), enabled: true, mode: 'smart', threshold: 80 };
  assert.equal(voiceConfig.shouldSpeak('短句', config), true);
  assert.equal(voiceConfig.shouldSpeak('字'.repeat(81), config), false);
  assert.equal(
    voiceConfig.shouldSpeak(`\`\`\`js\n${'x'.repeat(200)}\n\`\`\`\n短句`, config),
    true
  );
  assert.equal(voiceConfig.countChars('**加粗** `code` [链接](http://x)'), 2);
});

test('缓存 key 随模型与音色变化，换音色自动失效', () => {
  const base = voiceConfig.getConfig();
  const a = voiceConfig.audioKey('同一句话', base);
  const b = voiceConfig.audioKey('同一句话', { ...base, voice: 'Ethan' });
  const c = voiceConfig.audioKey('同一句话', { ...base, model: 'qwen-audio-3.1-tts-flash' });
  assert.notEqual(a, b);
  assert.notEqual(a, c);
  assert.match(a, /^[a-f0-9]{64}$/);
});

test('命中缓存时不再调用远端', async () => {
  voiceConfig.ensureDirs();
  const config = { ...voiceConfig.getConfig(), apiKey: 'sk-test', voice: 'Cherry' };
  const target = voiceConfig.audioFile('缓存命中测试', config);
  fs.writeFileSync(target, Buffer.from('RIFF-test'));

  let called = false;
  global.fetch = async () => { called = true; throw new Error('不应调用'); };
  try {
    const result = await voiceTts.synthesize('缓存命中测试', config);
    assert.equal(result.cached, true);
    assert.match(result.url, /^\/voice\/audio\/[a-f0-9]{64}\.wav$/);
    assert.equal(called, false);
  } finally {
    restoreFetch();
  }
});

test('未配置 Key 时明确报错', async () => {
  global.fetch = async () => { throw new Error('不应调用'); };
  try {
    await voiceTts.synthesize('测试', { ...voiceConfig.getConfig(), apiKey: '' });
    assert.fail('应抛出 voice_key_missing');
  } catch (error) {
    assert.equal(error.code, 'voice_key_missing');
  } finally {
    restoreFetch();
  }
});

test('DashScope 调用正确并把 URL 音频下载落盘', async () => {
  const config = {
    ...voiceConfig.getConfig(),
    apiKey: 'sk-test',
    region: 'beijing',
    endpoint: 'http://127.0.0.1:9/multimodal-generation',
    model: 'qwen3-tts-flash',
    voice: 'Cherry',
    languageType: 'Chinese',
  };
  const calls = [];
  global.fetch = async (url, options) => {
    calls.push({ url, options });
    if (String(url).includes('multimodal-generation')) {
      return {
        ok: true,
        json: async () => ({
          status_code: 200,
          output: { audio: { url: 'http://127.0.0.1:9/audio.wav', expires_at: 9999999999 } },
          usage: { characters: 2 },
        }),
      };
    }
    return { ok: true, arrayBuffer: async () => Uint8Array.from(Buffer.from('RIFF-audio')).buffer };
  };

  try {
    const result = await voiceTts.synthesize('你好', config);
    assert.equal(result.cached, false);
    assert.equal(result.characters, 2);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, 'http://127.0.0.1:9/multimodal-generation');
    assert.equal(calls[0].options.headers.Authorization, 'Bearer sk-test');
    const body = JSON.parse(calls[0].options.body);
    assert.equal(body.model, 'qwen3-tts-flash');
    assert.equal(body.input.voice, 'Cherry');
    assert.equal(body.input.text, '你好');
    const file = voiceConfig.audioFile('你好', config);
    assert.equal(fs.readFileSync(file, 'utf8'), 'RIFF-audio');
  } finally {
    restoreFetch();
  }
});

test('音频下载失败按 voice_download_failed 上报，不落半截文件', async () => {
  const config = {
    ...voiceConfig.getConfig(),
    apiKey: 'sk-test',
    endpoint: 'http://127.0.0.1:9/multimodal-generation',
  };
  global.fetch = async (url) => {
    if (String(url).includes('multimodal-generation')) {
      return { ok: true, json: async () => ({ output: { audio: { url: 'http://127.0.0.1:9/x.wav' } } }) };
    }
    return { ok: false, status: 502 };
  };
  try {
    await voiceTts.synthesize('下载失败测试', config);
    assert.fail('应抛出 voice_download_failed');
  } catch (error) {
    assert.equal(error.code, 'voice_download_failed');
    assert.equal(fs.existsSync(voiceConfig.audioFile('下载失败测试', config)), false);
  } finally {
    restoreFetch();
  }
});

test('缓存 key 也随语言设置变化', () => {
  const base = { ...voiceConfig.getConfig(), languageType: 'Chinese' };
  const a = voiceConfig.audioKey('同一句话', base);
  const b = voiceConfig.audioKey('同一句话', { ...base, languageType: 'English' });
  assert.notEqual(a, b);
});

test('配置文件损坏时停写，不静默回退默认值', () => {
  const backup = fs.existsSync(voiceConfig.CONFIG_FILE)
    ? fs.readFileSync(voiceConfig.CONFIG_FILE, 'utf8')
    : null;
  try {
    fs.writeFileSync(voiceConfig.CONFIG_FILE, '{ broken json');
    assert.throws(() => voiceConfig.getConfig(), /voice_config_corrupted/);
    assert.throws(() => voiceConfig.updateConfig({ enabled: true }), /voice_config_corrupted/);
    assert.equal(fs.readFileSync(voiceConfig.CONFIG_FILE, 'utf8'), '{ broken json');
  } finally {
    if (backup) fs.writeFileSync(voiceConfig.CONFIG_FILE, backup);
    else fs.unlinkSync(voiceConfig.CONFIG_FILE);
  }
});

test('/voice/* 路由：鉴权、关闭状态与阈值拒绝', async () => {
  const express = require('express');
  const { createVoiceRouter } = require('../server/routes/voice');
  voiceConfig.updateConfig({
    enabled: false,
    apiKey: '',
    mode: 'smart',
    threshold: 80,
    voice: 'Cherry',
  });

  const app = express();
  app.use(express.json());
  app.use(createVoiceRouter({
    requireAuth: (req, res, next) => {
      if (req.headers['x-auth'] !== 'ok') return res.status(401).json({ error: 'unauthorized' });
      next();
    },
  }));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const noAuth = await fetch(`${base}/voice/config`);
    assert.equal(noAuth.status, 401);

    const configRes = await fetch(`${base}/voice/config`, { headers: { 'x-auth': 'ok' } });
    const config = await configRes.json();
    assert.equal(config.config.apiKeySet, false);
    assert.equal(config.config.apiKey, undefined);

    const invalid = await fetch(`${base}/voice/config`, {
      method: 'PUT',
      headers: { 'x-auth': 'ok', 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'bogus' }),
    });
    assert.equal(invalid.status, 400);

    const disabled = await fetch(`${base}/voice/tts`, {
      method: 'POST',
      headers: { 'x-auth': 'ok', 'content-type': 'application/json' },
      body: JSON.stringify({ text: '短句' }),
    });
    assert.equal(disabled.status, 409);

    voiceConfig.updateConfig({ enabled: true, apiKey: 'sk-test' });
    const tooLong = await fetch(`${base}/voice/tts`, {
      method: 'POST',
      headers: { 'x-auth': 'ok', 'content-type': 'application/json' },
      body: JSON.stringify({ text: '字'.repeat(81) }),
    });
    assert.equal(tooLong.status, 409);
  } finally {
    server.close();
    voiceConfig.updateConfig({ enabled: false, apiKey: '' });
  }
});

test('/voice/* 配置损坏时返回 500，不静默回退也不挂起', async () => {
  const express = require('express');
  const { createVoiceRouter } = require('../server/routes/voice');
  voiceConfig.ensureDirs();
  const backup = fs.existsSync(voiceConfig.CONFIG_FILE)
    ? fs.readFileSync(voiceConfig.CONFIG_FILE, 'utf8')
    : null;

  const app = express();
  app.use(express.json());
  app.use(createVoiceRouter({ requireAuth: (_req, _res, next) => next() }));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    fs.writeFileSync(voiceConfig.CONFIG_FILE, '{ broken json');

    const configRes = await fetch(`${base}/voice/config`);
    assert.equal(configRes.status, 500);

    // 修复前 getConfig 在 try 外抛出，Express 5 会走默认错误页；现在应统一成 JSON。
    const tts = await fetch(`${base}/voice/tts`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '短句' }),
    });
    assert.equal(tts.status, 500);
    const payload = await tts.json();
    assert.match(payload.error, /voice_config_corrupted/);
  } finally {
    server.close();
    if (backup) fs.writeFileSync(voiceConfig.CONFIG_FILE, backup);
    else fs.unlinkSync(voiceConfig.CONFIG_FILE);
  }
});

test('自定义端点可保存、去空格、记录保存时间；非法地址拒绝', () => {
  assert.throws(() => voiceConfig.updateConfig({ endpoint: 'ftp://bad' }), /invalid_endpoint/);
  const saved = voiceConfig.updateConfig({
    endpoint: '  https://example.test/tts  ',
    apiKey: '  sk-test  ',
  });
  assert.equal(saved.endpoint, 'https://example.test/tts');
  assert.equal(saved.apiKeySet, true);
  assert.ok(saved.savedAt);
  assert.equal(voiceConfig.getConfig().apiKey, 'sk-test');
  const other = voiceConfig.audioKey('同一句话', { ...voiceConfig.getConfig(), endpoint: 'https://other.test/tts' });
  assert.notEqual(other, voiceConfig.audioKey('同一句话', voiceConfig.getConfig()));
});

test('/voice/connect 真实调用端点并返回连通性结果', async () => {
  const express = require('express');
  const { createVoiceRouter } = require('../server/routes/voice');
  voiceConfig.updateConfig({
    apiKey: 'sk-test',
    endpoint: 'http://127.0.0.1:9/custom-tts',
    enabled: false,
  });

  const calls = [];
  global.fetch = async (url, options) => {
    calls.push({ url, options });
    if (String(url).includes('custom-tts')) {
      return { ok: true, json: async () => ({ output: { audio: { data: 'UklGRg==' } } }) };
    }
    throw new Error('不应调用音频下载');
  };

  const app = express();
  app.use(express.json());
  app.use(createVoiceRouter({ requireAuth: (_req, _res, next) => next() }));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const response = await originalFetch(`${base}/voice/connect`, { method: 'POST' });
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.ok, true);
    assert.equal(payload.endpoint, 'http://127.0.0.1:9/custom-tts');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://127.0.0.1:9/custom-tts');
  } finally {
    server.close();
    restoreFetch();
    voiceConfig.updateConfig({ apiKey: '', endpoint: voiceConfig.DEFAULT_ENDPOINT });
  }
});

test('P1-8：配置端点拒绝私网/云元数据地址', async () => {
  const previous = process.env.BLUEBIRD_ALLOW_PRIVATE_BASE_URL;
  delete process.env.BLUEBIRD_ALLOW_PRIVATE_BASE_URL;
  try {
    await assert.rejects(
      () => voiceConfig.validateEndpoint('http://169.254.169.254/'),
      /invalid_endpoint/
    );
    await assert.rejects(
      () => voiceConfig.validateEndpoint('http://127.0.0.1:8080'),
      /invalid_endpoint/
    );
    await assert.rejects(
      () => voiceConfig.validateEndpoint('http://10.0.0.1/'),
      /invalid_endpoint/
    );
  } finally {
    if (previous === undefined) delete process.env.BLUEBIRD_ALLOW_PRIVATE_BASE_URL;
    else process.env.BLUEBIRD_ALLOW_PRIVATE_BASE_URL = previous;
  }
});

test('P1-8：TTS 拒绝危险端点，API Key 不出网', async () => {
  const previous = process.env.BLUEBIRD_ALLOW_PRIVATE_BASE_URL;
  delete process.env.BLUEBIRD_ALLOW_PRIVATE_BASE_URL;
  let called = false;
  global.fetch = async () => {
    called = true;
    throw new Error('不应发出请求');
  };
  try {
    await assert.rejects(
      () =>
        voiceTts.synthesize('你好', {
          ...voiceConfig.getConfig(),
          apiKey: 'sk-test',
          endpoint: 'http://169.254.169.254/latest/meta-data/',
        }),
      error => error && error.code === 'voice_unsafe_endpoint'
    );
    assert.equal(called, false);
  } finally {
    if (previous === undefined) delete process.env.BLUEBIRD_ALLOW_PRIVATE_BASE_URL;
    else process.env.BLUEBIRD_ALLOW_PRIVATE_BASE_URL = previous;
  }
});
