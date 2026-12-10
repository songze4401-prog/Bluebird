/**
 * 通话前台模型解析：优先 Qwen、跳过未声明工具/未配 Key 的模型。
 */
const test = require('node:test');
const assert = require('node:assert');

const { resolveCallModel } = require('../server/call-model');

const providers = [
  {
    id: 'builtin',
    models: [
      { id: 'deepseek-chat', capabilities: { tools: true } },
      { id: 'deepseek-flash', capabilities: { tools: true } },
    ],
  },
  {
    id: 'custom',
    models: [
      { id: 'glm-5', capabilities: { tools: true } },
      { id: 'Qwen', capabilities: { tools: true } },
      { id: 'text-only', capabilities: { tools: false } },
    ],
  },
];

test('优先选择 Qwen（同供应商内也优先）', () => {
  const picked = resolveCallModel({
    providers,
    supports: (providerId, modelId) => modelId !== 'deepseek-flash',
  });
  assert.deepEqual(picked, { providerId: 'custom', modelId: 'Qwen' });
});

test('Qwen 不可用时退回其它可用工具模型', () => {
  const picked = resolveCallModel({
    providers,
    supports: (providerId, modelId) => modelId === 'glm-5' || modelId === 'deepseek-chat',
  });
  // 无 Qwen 时按配置顺序回退：内置 deepseek-chat 先于自定义供应商
  assert.deepEqual(picked, { providerId: 'builtin', modelId: 'deepseek-chat' });
});

test('全部缺 Key / 不支持工具时返回 null', () => {
  assert.equal(resolveCallModel({ providers, supports: () => false }), null);
});
