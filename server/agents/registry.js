/* global module */
/**
 * Bot Registry：发现、状态与可运行性检查。
 * Registry 只聚合 Manifest / Config / Credential / Session，不承载业务逻辑。
 */
const { getManifest, listManifests } = require('./manifest');
const { publicConfig, getRuntimeConfig } = require('./config');
const { listCredentials } = require('./credentials');
const { listSessions } = require('./sessions');
const { listEvents } = require('./tasks');
const { findProvider, getDefaults, getProviderKey } = require('../api-configs');
const { getCredentialKey } = require('./credentials');
const { AgentError } = require('./errors');
const permissions = require('./permissions');

function credentialFor(config, credentials) {
  if (!config.modelProfile.credentialId) return null;
  return (
    credentials.find(item => item.credentialId === config.modelProfile.credentialId) ||
    null
  );
}

/**
 * 允许跟随全局默认模型的 Agent：只放开办公执行 Agent。
 * 其它 Bot 仍要求显式绑定模型与凭证，避免改变既有路由/测试语义。
 */
const INHERIT_DEFAULT_MODEL_BOTS = new Set(['executor']);

/**
 * Agent 未显式绑定模型时跟随全局默认模型。
 * 只对白名单内、且「完全未配置」的 Agent 生效：显式选过模型的 Agent 仍按原规则
 * 要求独立凭证，避免静默改写用户已经配置好的子 Agent。
 */
function effectiveProfile(config, chatModel = null) {
  const stored = config.modelProfile || {};
  if (chatModel && INHERIT_DEFAULT_MODEL_BOTS.has(config.botId)) {
    return {
      ...stored,
      providerId: chatModel.providerId,
      modelId: chatModel.modelId,
      credentialId: null,
      inherited: true,
    };
  }
  if (stored.providerId && stored.modelId) {
    return { ...stored, inherited: false };
  }
  if (!INHERIT_DEFAULT_MODEL_BOTS.has(config.botId)) {
    return { ...stored, inherited: false };
  }
  let defaults = null;
  try {
    defaults = getDefaults();
  } catch {
    defaults = null;
  }
  if (!defaults || !defaults.providerId || !defaults.modelId) {
    return { ...stored, inherited: false };
  }
  return {
    ...stored,
    providerId: defaults.providerId,
    modelId: defaults.modelId,
    credentialId: null,
    inherited: true,
  };
}

function providerKeyConfigured(providerId) {
  try {
    return Boolean(String(getProviderKey(providerId) || '').trim());
  } catch {
    return false;
  }
}

function evaluateStatus(config, credential, profile = config.modelProfile) {
  if (config.enabled !== true) {
    return { status: 'disabled', reason: 'disabled' };
  }
  if (!profile.providerId || !profile.modelId) {
    return { status: 'degraded', reason: 'model_not_configured' };
  }
  const provider = findProvider(profile.providerId);
  if (!provider) return { status: 'degraded', reason: 'provider_not_found' };
  if (provider.enabled === false) return { status: 'degraded', reason: 'provider_disabled' };
  const model = provider.models.find(item => item.id === profile.modelId);
  if (!model) return { status: 'degraded', reason: 'model_not_found' };
  if (model.enabled === false) return { status: 'degraded', reason: 'model_disabled' };
  // 继承全局默认的 Agent 直接用主模型的服务商 Key，不再要求单独录入 Agent 凭证。
  if (!credential) {
    return profile.inherited && providerKeyConfigured(profile.providerId)
      ? { status: 'enabled', reason: null }
      : { status: 'degraded', reason: 'credential_not_configured' };
  }
  if (credential.providerId !== profile.providerId) {
    return { status: 'degraded', reason: 'credential_provider_mismatch' };
  }
  return { status: 'enabled', reason: null };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function buildAgent(botId, chatModel = null) {
  const manifest = getManifest(botId);
  if (!manifest) throw new AgentError('agent_not_found', 'Agent 不存在', 404);
  const config = publicConfig(botId);
  const profile = effectiveProfile(config, chatModel);
  let credentials = [];
  let credentialError = null;
  if (!chatModel || !profile.inherited) {
    try {
      credentials = listCredentials(botId);
    } catch (error) {
      credentialError = error && error.code ? error.code : 'credential_store_error';
    }
  }
  const credential = profile.inherited ? null : credentialFor(config, credentials);
  const evaluated = credentialError
    ? { status: 'degraded', reason: credentialError }
    : evaluateStatus(config, credential, profile);
  const events = listEvents(botId, { limit: 1 });
  const sessions = listSessions(botId);

  return {
    botId: manifest.botId,
    displayName: manifest.displayName,
    version: manifest.version,
    description: manifest.description,
    capabilities: [...manifest.capabilities],
    acceptedTaskTypes: [...manifest.acceptedTaskTypes],
    // Task Contract v1：路由层按这份 schema 校验输入，Worker 按它产出结果。
    taskContracts: clone(manifest.taskContracts),
    entrypoints: [...manifest.entrypoints],
    permissionProfileId: config.permissionProfileId,
    toolAllowlist: [...config.toolAllowlist],
    availableTools: [...manifest.toolAllowlist],
    permission: permissions.getPermissionProfile(botId),
    // 健康状态是运行时计算值（配置/服务商/凭证），不写进 Manifest。
    health: {
      status: evaluated.status,
      reason: evaluated.reason,
      checkedAt: new Date().toISOString(),
    },
    concurrencyLimit: manifest.concurrencyLimit,
    routingPriority: manifest.routingPriority,
    defaultTimeoutMs: manifest.defaultTimeoutMs,
    minTimeoutMs: manifest.minTimeoutMs,
    maxTimeoutMs: manifest.maxTimeoutMs,
    status: evaluated.status,
    statusReason: evaluated.reason,
    enabled: config.enabled,
    model: {
      providerId: profile.providerId,
      modelId: profile.modelId,
      temperature: profile.temperature,
      maxTokens: profile.maxTokens,
      timeoutMs: profile.timeoutMs,
      // 是否跟随全局默认模型（未显式绑定 Agent 模型）。
      inherited: profile.inherited === true,
    },
    credential,
    sessionsCount: sessions.length,
    lastActivityAt: events[0] ? events[0].timestamp : null,
    updatedAt: config.updatedAt,
  };
}

function listAgents(officeChatModel = null) {
  return listManifests().map(manifest =>
    buildAgent(manifest.botId, INHERIT_DEFAULT_MODEL_BOTS.has(manifest.botId) ? officeChatModel : null)
  );
}

function getAgent(botId) {
  return buildAgent(botId);
}

function assertRunnable(botId, chatModel = null) {
  const agent = buildAgent(botId, chatModel);
  if (agent.status === 'disabled') {
    throw new AgentError('bot_disabled', 'Agent 已停用', 409);
  }
  if (agent.status !== 'enabled') {
    throw new AgentError(
      'bot_not_ready',
      `Agent 尚未就绪（${agent.statusReason || 'configuration_incomplete'}）`,
      409
    );
  }
  const stored = getRuntimeConfig(botId);
  const profile = effectiveProfile(stored, chatModel);
  const provider = findProvider(profile.providerId);
  const model = provider && provider.models.find(item => item.id === profile.modelId);
  if (!model) {
    throw new AgentError('bot_not_ready', 'Agent 模型不可用', 409);
  }
  // 显式绑定用 Agent 自己的凭证；继承全局默认时直接用主模型的服务商 Key。
  let credentialKey = '';
  if (profile.credentialId) {
    credentialKey = getCredentialKey(
      profile.credentialId,
      botId,
      profile.providerId
    );
  } else if (profile.inherited) {
    credentialKey = String(getProviderKey(profile.providerId) || '');
  }
  const config = {
    ...stored,
    modelProfile: {
      ...stored.modelProfile,
      providerId: profile.providerId,
      modelId: profile.modelId,
    },
  };
  return { agent, config, provider, model, credentialKey };
}

module.exports = {
  listAgents,
  getAgent,
  assertRunnable,
  evaluateStatus,
};
