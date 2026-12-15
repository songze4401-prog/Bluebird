'use strict';

/**
 * Agent 执行预算与任务分档（agent-execution-budget.js）。
 *
 * 纯函数模块：不读盘、不发请求、不依赖运行时模块。为策略校验、运行时预算解析、
 * /agent-policy 配置展示与专项测试提供同一份事实来源。
 *
 * 分档（首版默认，可被管理员显式配置与环境上限收紧）：
 * - standard（普通工具请求）：3 轮 / 12 次工具 / 90s；
 * - fileDelivery（明确多步文件交付）：8 轮 / 12 次工具 / 120s；
 * - complex（显式复杂任务策略，默认关闭）：最多 12 轮，仍受总时限约束。
 *
 * 旧策略兼容：
 * - 已落盘或旧客户端 PUT 的策略没有 budgets.tiers 字段时，按「旧语义」处理：
 *   分档不启用，所有请求最多使用该策略自己的 budgets.maxRounds / maxTotalMs；
 *   不擅自把旧策略提升到 8 轮。显式启用路径是 PUT 含 budgets.tiers 的策略或 reset 默认策略。
 * - 管理员更低上限优先：环境变量 BLUEBIRD_AGENT_MAX_ROUNDS 作为所有档位的全局轮数上限；
 *   policy.tools.maxToolCalls 作为所有档位的工具次数上限；tier 配置低于默认时按配置；
 *   总时限上限 120s 不可被档位突破。
 *
 * 令牌预算：
 * - maxOutputTokens 限制单次输出（不会超过调用方传入的 maxTokens）；
 * - maxTotalTokens 限制一次 Agent 回合累计 Token（真实 usage + 缺失 usage 的保守估算）；
 * - 可用环境变量 BLUEBIRD_AGENT_MAX_TOTAL_TOKENS / BLUEBIRD_AGENT_MAX_OUTPUT_TOKENS 收紧。
 */

const { detectDeliveryIntent } = require('./agent-delivery-guard');

const BUDGET_VERSION = 'agent-execution-budget-v1';
const TIER_NAMES = Object.freeze(['standard', 'fileDelivery', 'complex']);

const TIER_DEFAULTS = Object.freeze({
  standard: Object.freeze({
    maxRounds: 3,
    maxToolCalls: 12,
    maxTotalMs: 90000,
    maxOutputTokens: 8192,
    maxTotalTokens: 150000,
  }),
  fileDelivery: Object.freeze({
    maxRounds: 8,
    maxToolCalls: 12,
    maxTotalMs: 120000,
    maxOutputTokens: 8192,
    maxTotalTokens: 250000,
  }),
  complex: Object.freeze({
    maxRounds: 12,
    maxToolCalls: 12,
    maxTotalMs: 120000,
    maxOutputTokens: 8192,
    maxTotalTokens: 400000,
  }),
});

// 策略配置校验范围（与 agent-policy.LIMITS 同源；tiers 为新增分档块）。
const LIMITS = Object.freeze({
  maxRounds: Object.freeze({ min: 2, max: 12 }),
  maxToolCalls: Object.freeze({ min: 1, max: 12 }),
  maxTotalMs: Object.freeze({ min: 5000, max: 120000 }),
  fileDeliveryRounds: Object.freeze({ min: 2, max: 8 }),
  complexRounds: Object.freeze({ min: 2, max: 12 }),
  maxTotalTokens: Object.freeze({ min: 1000, max: 5000000 }),
  maxOutputTokens: Object.freeze({ min: 256, max: 32768 }),
  hardMaxTotalMs: 120000,
  hardMaxToolCalls: 12,
  hardMaxRounds: 12,
});

const TIER_DESCRIPTIONS = Object.freeze({
  standard: '普通工具请求（默认 3 轮 / 12 次工具 / 90s）',
  fileDelivery: '明确多步文件交付（默认 8 轮 / 12 次工具 / 120s）',
  complex: '显式复杂任务策略（默认关闭；启用后最多 12 轮，仍受 120s 总时限约束）',
});

const LEGACY_ENABLE_HINT =
  '旧策略未包含 budgets.tiers，分档暂未启用（不擅自提高旧上限）。' +
  '如需启用，请通过 PUT /agent-policy 提交包含 budgets.tiers 的策略（fileDelivery / complex），' +
  '或 PUT {"reset": true} 恢复含分档默认值的新默认策略。';

function intInRange(value, min, max) {
  return Number.isInteger(value) && value >= min && value <= max;
}

// 运行时允许显式传入极低的总时长（测试/特殊部署用它验证绝对截止时间），
// 持久化策略仍由 agent-policy 的 5000ms 下限约束；这里只收紧上限。
function positiveDuration(value, max) {
  return Number.isInteger(value) && value > 0 && value <= max;
}

function envInt(env, name, fallback, min, max) {
  const raw = env && env[name];
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) return fallback;
  return parsed;
}

/** 运行时全局上限（可被环境变量收紧；未设置时为硬上限默认值）。 */
function readRuntimeCaps(env = process.env) {
  return {
    maxRounds: envInt(env, 'BLUEBIRD_AGENT_MAX_ROUNDS', LIMITS.hardMaxRounds, 2, 12),
    maxToolCalls: LIMITS.hardMaxToolCalls,
    maxTotalMs: LIMITS.hardMaxTotalMs,
    maxOutputTokens: envInt(
      env,
      'BLUEBIRD_AGENT_MAX_OUTPUT_TOKENS',
      TIER_DEFAULTS.standard.maxOutputTokens,
      LIMITS.maxOutputTokens.min,
      LIMITS.maxOutputTokens.max
    ),
    maxTotalTokens: envInt(
      env,
      'BLUEBIRD_AGENT_MAX_TOTAL_TOKENS',
      2000000,
      LIMITS.maxTotalTokens.min,
      LIMITS.maxTotalTokens.max
    ),
  };
}

function hasTierConfig(policy) {
  return Boolean(
    policy &&
      policy.budgets &&
      policy.budgets.tiers &&
      typeof policy.budgets.tiers === 'object' &&
      !Array.isArray(policy.budgets.tiers)
  );
}

/** 规范化策略里的分档配置（缺省字段补默认；只读，不修改入参）。 */
function normalizedTiers(policy) {
  if (!hasTierConfig(policy)) return null;
  const tiers = policy.budgets.tiers;
  const file = tiers.fileDelivery && typeof tiers.fileDelivery === 'object' ? tiers.fileDelivery : {};
  const complex = tiers.complex && typeof tiers.complex === 'object' ? tiers.complex : {};
  return {
    fileDelivery: {
      maxRounds: intInRange(file.maxRounds, 2, 8) ? file.maxRounds : TIER_DEFAULTS.fileDelivery.maxRounds,
      maxToolCalls: intInRange(file.maxToolCalls, 1, 12)
        ? file.maxToolCalls
        : TIER_DEFAULTS.fileDelivery.maxToolCalls,
      maxTotalMs: positiveDuration(file.maxTotalMs, LIMITS.hardMaxTotalMs)
        ? file.maxTotalMs
        : TIER_DEFAULTS.fileDelivery.maxTotalMs,
    },
    complex: {
      enabled: complex.enabled === true,
      maxRounds: intInRange(complex.maxRounds, 2, 12)
        ? complex.maxRounds
        : TIER_DEFAULTS.complex.maxRounds,
      maxToolCalls: intInRange(complex.maxToolCalls, 1, 12)
        ? complex.maxToolCalls
        : TIER_DEFAULTS.complex.maxToolCalls,
      maxTotalMs: positiveDuration(complex.maxTotalMs, LIMITS.hardMaxTotalMs)
        ? complex.maxTotalMs
        : TIER_DEFAULTS.complex.maxTotalMs,
    },
  };
}

/**
 * 按用户原文 / 任务类型 / 显式调用参数判定任务档位。不调用模型，不做付费分类。
 * - 只有明确保存文件或显式任务类型进入 fileDelivery；
 * - only 草稿 / 不明确 / 普通闲聊保持 standard（由模型自行决定是否调用工具）；
 * - complex 必须显式请求且策略显式启用 complex 档。
 */
function classifyExecutionTier({ userText = '', taskType = null, explicitTier = null, policy = null } = {}) {
  const intent = detectDeliveryIntent(userText, { taskType });
  const tiers = normalizedTiers(policy);
  const complexAllowed = Boolean(tiers && tiers.complex.enabled === true);

  if (explicitTier === 'complex') {
    if (complexAllowed) {
      return { tier: 'complex', requestedTier: 'complex', reason: 'explicit_complex', intent };
    }
    return {
      tier: 'standard',
      requestedTier: 'complex',
      reason: 'complex_not_enabled',
      tierFallback: 'complex_not_enabled',
      intent,
    };
  }

  if (explicitTier === 'fileDelivery') {
    if (tiers) {
      return { tier: 'fileDelivery', requestedTier: 'fileDelivery', reason: 'explicit_file_delivery', intent };
    }
    return {
      tier: 'standard',
      requestedTier: 'fileDelivery',
      reason: 'legacy_policy_tiers_disabled',
      tierFallback: 'legacy_policy_tiers_disabled',
      intent,
    };
  }

  const normalizedTaskType = typeof taskType === 'string' ? taskType.trim() : '';
  if (normalizedTaskType === 'office.file.generate' || normalizedTaskType === 'workspace.file') {
    if (tiers) {
      return { tier: 'fileDelivery', requestedTier: 'fileDelivery', reason: 'task_type_file_delivery', intent };
    }
    return {
      tier: 'standard',
      requestedTier: 'fileDelivery',
      reason: 'legacy_policy_tiers_disabled',
      tierFallback: 'legacy_policy_tiers_disabled',
      intent,
    };
  }

  if (intent.kind === 'workspaceFile' || intent.kind === 'officeAttachment') {
    if (tiers) {
      return { tier: 'fileDelivery', requestedTier: 'fileDelivery', reason: `intent_${intent.kind}`, intent };
    }
    return {
      tier: 'standard',
      requestedTier: 'fileDelivery',
      reason: 'legacy_policy_tiers_disabled',
      tierFallback: 'legacy_policy_tiers_disabled',
      intent,
    };
  }

  // 显式复杂任务策略：用户明确说明复杂/多阶段，且策略启用了 complex 档。
  if (complexAllowed && /(?:复杂任务|多阶段任务|完整项目|complex\s+task)/i.test(String(userText || ''))) {
    return { tier: 'complex', requestedTier: 'complex', reason: 'explicit_complex_request', intent };
  }

  return { tier: 'standard', requestedTier: 'standard', reason: intent.draftOnly ? 'draft_only' : 'standard', intent };
}

/**
 * 解析一次 Agent 回合的有效预算。
 *
 * @returns {{
 *   version: string, tier: string, requestedTier: string, reason: string,
 *   legacyTiers: boolean, tierFallback: string|null, intent: object,
 *   maxRounds: number, maxToolCalls: number, maxTotalMs: number,
 *   maxOutputTokens: number, maxTotalTokens: number,
 *   startedAt: number, deadlineAt: number, ceilings: object
 * }}
 */
function resolveExecutionBudget({
  policy = null,
  requestedTier = null,
  userText = '',
  taskType = null,
  explicitTier = null,
  now = Date.now(),
  deadlineAt = null,
  env = process.env,
} = {}) {
  const caps = readRuntimeCaps(env);
  const tiersConfigured = hasTierConfig(policy);
  const classification = classifyExecutionTier({
    userText,
    taskType,
    explicitTier: explicitTier || requestedTier,
    policy,
  });

  const policyMaxRounds =
    policy && policy.budgets && intInRange(policy.budgets.maxRounds, 2, 12)
      ? policy.budgets.maxRounds
      : TIER_DEFAULTS.standard.maxRounds;
  const policyMaxTotalMs =
    policy && policy.budgets && positiveDuration(policy.budgets.maxTotalMs, LIMITS.hardMaxTotalMs)
      ? policy.budgets.maxTotalMs
      : TIER_DEFAULTS.standard.maxTotalMs;
  const policyMaxToolCalls =
    policy && policy.tools && intInRange(policy.tools.maxToolCalls, 1, 12)
      ? policy.tools.maxToolCalls
      : TIER_DEFAULTS.standard.maxToolCalls;

  const tiers = normalizedTiers(policy);
  let tier = classification.tier;
  let rounds = policyMaxRounds;
  let totalMs = policyMaxTotalMs;
  let toolCalls = policyMaxToolCalls;
  let tierFallback = classification.tierFallback || null;

  if (tiers && tier === 'fileDelivery') {
    const config = tiers.fileDelivery;
    rounds = config.maxRounds;
    totalMs = config.maxTotalMs;
    toolCalls = Math.min(config.maxToolCalls, policyMaxToolCalls);
  } else if (tiers && tier === 'complex' && tiers.complex.enabled) {
    const config = tiers.complex;
    rounds = config.maxRounds;
    totalMs = config.maxTotalMs;
    toolCalls = Math.min(config.maxToolCalls, policyMaxToolCalls);
  } else {
    if (tier !== 'standard') {
      tierFallback = tierFallback || 'complex_not_enabled';
      tier = 'standard';
    }
  }

  // 管理员更低上限 & 运行时全局上限：一律收紧，不允许档位绕过。
  rounds = Math.max(2, Math.min(rounds, caps.maxRounds, LIMITS.hardMaxRounds));
  totalMs = Math.min(totalMs, caps.maxTotalMs, LIMITS.hardMaxTotalMs);
  toolCalls = Math.min(toolCalls, caps.maxToolCalls, LIMITS.hardMaxToolCalls);

  const tierDefaults = TIER_DEFAULTS[tier] || TIER_DEFAULTS.standard;
  const maxOutputTokens = Math.min(tierDefaults.maxOutputTokens, caps.maxOutputTokens);
  const maxTotalTokens = Math.min(tierDefaults.maxTotalTokens, caps.maxTotalTokens);

  const budgetDeadlineAt = now + totalMs;
  const effectiveDeadlineAt =
    Number.isFinite(deadlineAt) && deadlineAt > 0
      ? Math.min(budgetDeadlineAt, deadlineAt)
      : budgetDeadlineAt;

  return {
    version: BUDGET_VERSION,
    tier,
    requestedTier: classification.requestedTier,
    reason: classification.reason,
    legacyTiers: !tiersConfigured,
    tierFallback,
    intent: classification.intent,
    maxRounds: rounds,
    maxToolCalls: toolCalls,
    maxTotalMs: totalMs,
    maxOutputTokens,
    maxTotalTokens,
    startedAt: now,
    deadlineAt: effectiveDeadlineAt,
    ceilings: caps,
  };
}

/** GET /agent-policy 用的配置与生效档位展示（不包含任何用户内容）。 */
function describeBudgetPolicy(policy, env = process.env) {
  const caps = readRuntimeCaps(env);
  const tiers = normalizedTiers(policy);
  const enabled = Boolean(tiers);
  const active = {};
  for (const name of TIER_NAMES) {
    const resolved = resolveExecutionBudget({
      policy,
      explicitTier: name === 'complex' ? 'complex' : name === 'fileDelivery' ? 'fileDelivery' : null,
      userText: '',
      env,
    });
    active[name] = {
      configured: name === 'standard' ? true : Boolean(tiers),
      enabled: name === 'complex' ? Boolean(tiers && tiers.complex.enabled) : name === 'fileDelivery' ? Boolean(tiers) : true,
      maxRounds: name === 'complex' && !(tiers && tiers.complex.enabled) ? null : resolved.maxRounds,
      maxToolCalls: name === 'complex' && !(tiers && tiers.complex.enabled) ? null : resolved.maxToolCalls,
      maxTotalMs: name === 'complex' && !(tiers && tiers.complex.enabled) ? null : resolved.maxTotalMs,
      maxOutputTokens: resolved.maxOutputTokens,
      maxTotalTokens: resolved.maxTotalTokens,
      effectiveTier: resolved.tier,
      note:
        name === 'complex' && !(tiers && tiers.complex.enabled)
          ? '未启用：需要 budgets.tiers.complex.enabled=true 才能使用 9–12 轮'
          : name !== 'standard' && !tiers
            ? '旧策略未分档：当前回落为 standard 预算'
            : TIER_DESCRIPTIONS[name],
    };
  }
  return {
    enabled,
    legacyPolicy: !enabled,
    source: enabled ? 'policy' : 'legacy',
    enableHint: enabled ? null : LEGACY_ENABLE_HINT,
    descriptions: TIER_DESCRIPTIONS,
    defaults: {
      standard: { ...TIER_DEFAULTS.standard },
      fileDelivery: { ...TIER_DEFAULTS.fileDelivery },
      complex: { ...TIER_DEFAULTS.complex, maxRounds: 8, enabled: false },
    },
    configuredTiers: tiers,
    active,
    ceilings: {
      maxRounds: caps.maxRounds,
      maxToolCalls: caps.maxToolCalls,
      maxTotalMs: caps.maxTotalMs,
      maxOutputTokens: caps.maxOutputTokens,
      maxTotalTokens: caps.maxTotalTokens,
    },
    limits: {
      maxRounds: { ...LIMITS.maxRounds },
      maxToolCalls: { ...LIMITS.maxToolCalls },
      maxTotalMs: { ...LIMITS.maxTotalMs },
      fileDeliveryRounds: { ...LIMITS.fileDeliveryRounds },
      complexRounds: { ...LIMITS.complexRounds },
    },
  };
}

module.exports = {
  BUDGET_VERSION,
  TIER_NAMES,
  TIER_DEFAULTS,
  LIMITS,
  LEGACY_ENABLE_HINT,
  readRuntimeCaps,
  hasTierConfig,
  normalizedTiers,
  classifyExecutionTier,
  resolveExecutionBudget,
  describeBudgetPolicy,
};
