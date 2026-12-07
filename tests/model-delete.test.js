/**
 * 单模型删除测试：隔离临时目录，不启动主服务，避免触发全局限流。
 * 运行：node --test tests/model-delete.test.js
 */
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-model-delete-'));
process.env.BLUEBIRD_DATA_DIR = TMP;
process.env.BLUEBIRD_ALLOW_PRIVATE_BASE_URL = '1';

const express = require('express');
const apiConfigs = require('../server/api-configs');
const { createModelProvidersRouter } = require('../server/routes/model-providers');

function addProvider(name, models) {
  const result = apiConfigs.addModelProvider({
    name,
    baseUrl: 'https://example.test/v1',
    apiKey: 'sk-test',
    models,
  });
  assert.ok(result.provider, result.error || 'add provider failed');
  return result.provider;
}

test('内置服务商的模型不可删除', () => {
  const result = apiConfigs.deleteModelFromProvider('deepseek', 'deepseek-chat');
  assert.match(result.error, /内置服务商/);
});

test('自定义服务商可删除单个模型，最后一个模型连带供应商一并删除', async () => {
  const provider = addProvider('删除测试', [
    { id: 'del-a', name: 'A' },
    { id: 'del-b', name: 'B' },
  ]);

  const app = express();
  app.use(express.json());
  app.use(createModelProvidersRouter({
    requireAuth: (_req, _res, next) => next(),
    auditAction: () => {},
  }));
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;

  try {
    const first = await fetch(`${base}/model-providers/${provider.id}/models/del-a`, { method: 'DELETE' });
    assert.equal(first.status, 200);

    const listed = apiConfigs.getModelProvider(provider.id);
    assert.equal(listed.models.length, 1);
    assert.equal(listed.models[0].id, 'del-b');

    // 删最后一个模型：供应商随之清空删除（旧行为是 400 拒绝，导致模型页
    // 单模型供应商的「删除模型」怎么点都没效果）。
    const last = await fetch(`${base}/model-providers/${provider.id}/models/del-b`, { method: 'DELETE' });
    assert.equal(last.status, 200);
    const payload = await last.json();
    assert.equal(payload.ok, true);
    assert.equal(apiConfigs.getModelProvider(provider.id), null);
  } finally {
    server.close();
  }
});

test('当前默认模型不可删除', () => {
  const provider = addProvider('默认保护', [
    { id: 'keep', name: 'Keep' },
    { id: 'drop', name: 'Drop' },
  ]);
  apiConfigs.setDefaultModel({ providerId: provider.id, modelId: 'keep' });
  const result = apiConfigs.deleteModelFromProvider(provider.id, 'keep');
  assert.match(result.error, /当前默认模型/);
});
