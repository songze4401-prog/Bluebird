'use strict';

const apiConfigs = require('./api-configs');
const { supportsTools } = require('./model-adapter');

/**
 * 通话前台模型解析：优先已配置 Key 且声明 tools 的 Qwen，其次其它可用工具模型。
 *
 * 只看模型自带的 capabilities.tools，不做「OpenAI 兼容就一定支持工具」的猜测；
 * supportsTools 内部还会校验服务商 Key 是否可用，未配置的直接跳过。
 * 纯读配置，不写全局默认模型。
 */
const PREFERRED_MODELS = [
  'qwen4-35b-a3b',
  'qwen-flash-2025-07-28',
  'qwen4-max',
  'qwen-plus-character',
];

function resolveCallModel({
  providers = apiConfigs.listModelProviders(),
  supports = supportsTools,
  preferredModelId = process.env.BLUEBIRD_CALL_MODEL_ID || '',
} = {}) {
  const candidates = [];
  for (const provider of providers || []) {
    for (const model of provider.models || []) {
      if (model.enabled === false) continue;
      if (!model.capabilities || model.capabilities.tools !== true) continue;
      const name = String(model.name || '');
      const explicit = preferredModelId && model.id === preferredModelId;
      const preferredIndex = PREFERRED_MODELS.indexOf(model.id);
      const qwenFamily = /qwen/i.test(String(model.id)) || /qwen/i.test(name);
      // 排序分数越小越优先：显式指定 > 已知可用的千问型号 > 其它千问 > 非千问。
      const rank = explicit
        ? 0
        : preferredIndex >= 0
          ? 1 + preferredIndex
          : qwenFamily
            ? 20
            : 100;
      candidates.push({ providerId: provider.id, modelId: model.id, rank });
    }
  }
  candidates.sort((a, b) => a.rank - b.rank);
  for (const candidate of candidates) {
    if (supports(candidate.providerId, candidate.modelId)) {
      return { providerId: candidate.providerId, modelId: candidate.modelId };
    }
  }
  return null;
}

module.exports = { resolveCallModel };
