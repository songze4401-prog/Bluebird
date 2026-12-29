/* global __dirname, Buffer */
/**
 * 云岫 Bluebird — Agent 工作策略（agent-policy.js）
 *
 * 独立于人格：人格决定“怎么说话”，本模块决定“怎么规划、检索、调用工具、
 * 处理失败与停止”。服务器是唯一事实来源；运行时只消费规范化后的策略，
 * 前端不能通过策略文件注册新工具、任意 URL、shell 或代码执行能力。
 *
 * 安全边界：
 * - 严格 schema：未知字段拒绝，枚举/范围/类型/长度/整体大小全部校验；
 * - 文件损坏时隔离保留原文件并使用安全默认值；隔离失败时拒绝写入；
 * - 原子写入；写入失败明确返回错误，不静默假成功；
 * - 默认策略与既有 Agent 行为一致；策略只能收紧或调整已声明选项。
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeFileAtomicSync } = require('./atomic-write');
const { logDataEvent } = require('./data-events');
const { registerCorruptionHandler, handleCorruption } = require('./corruption');

const { DATA_DIR } = require('./data-dir');

const POLICY_FILE = path.join(DATA_DIR, 'agent-policy.json');
const SCHEMA_VERSION = 1;

const MODES = Object.freeze(['answer_only', 'plan_then_act', 'bounded_autonomy']);
const TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,39}$/;
const MAX_PAYLOAD_BYTES = 16 * 1024;
const MAX_ALLOWED_TOOLS = 12;

const DEFAULTS = Object.freeze({
  schemaVersion: SCHEMA_VERSION,
  mode: 'bounded_autonomy',
  planning: Object.freeze({
    generatePlan: false,
    stagedExecution: false,
    resultSummary: false,
  }),
  tools: Object.freeze({
    // null = 使用服务端已注册的全部工具；数组只能缩小集合，不能注册新工具。
    allowedTools: null,
    maxToolCalls: 12,
    maxReadOnlyRetries: 0,
  }),
  // 专项整改：分档预算。standard 即原 budgets.maxRounds/maxTotalMs；
  // fileDelivery 用于明确多步文件交付；complex 仅显式启用后允许 9-12 轮。
  // 旧持久化策略没有 tiers 字段时保持旧上限，不被自动提高（见 agent-execution-budget.js）。
  budgets: Object.freeze({
    maxRounds: 3,
    maxTotalMs: 90000,
    tiers: Object.freeze({
      fileDelivery: Object.freeze({
        maxRounds: 8,
        maxToolCalls: 12,
        maxTotalMs: 120000,
      }),
      complex: Object.freeze({
        enabled: false,
        // 未启用时保存安全上限 8；显式 enabled:true 且未给 maxRounds 时归一为 12。
        maxRounds: 8,
        maxToolCalls: 12,
        maxTotalMs: 120000,
      }),
    }),
  }),
  // 轮 4（Orchestrator 立项书）：主聊天编排开关。默认关闭 = 直答路径零行为差异；
  // 开启后模型可在回复中携带 ```bluebird-plan 计划块，服务端剥块 → 编译 → 编排，
  // 编译失败降级直答（fail-safe）。maxNodes 是服务端硬上限的收紧位（≤8）。
  orchestration: Object.freeze({
    enabled: false,
    maxNodes: 8,
  }),
  // 默认沿用既有行为：read 风险工具可自动执行；关闭后由 runtime 双重门控。
  autonomy: Object.freeze({
    autoRunLowRisk: true,
  }),
});

const LIMITS = Object.freeze({
  // 专项整改：policy 范围与运行时环境变量上限同步放开到 12 轮；
  // 普通请求仍由默认 standard=3 / fileDelivery=8 控制，只有显式 complex 才能用到 12。
  maxRounds: { min: 2, max: 12 },
  maxToolCalls: { min: 1, max: 12 },
  maxTotalMs: { min: 5000, max: 120000 },
  maxReadOnlyRetries: { min: 0, max: 1 },
  maxAllowedTools: MAX_ALLOWED_TOOLS,
});

const TIER_LIMITS = Object.freeze({
  fileDeliveryRounds: { min: 2, max: 8 },
  complexRounds: { min: 2, max: 12 },
  toolCalls: { min: 1, max: 12 },
  totalMs: { min: 5000, max: 120000 },
});
const TIER_KEYS = new Set(['fileDelivery', 'complex']);
const FILE_TIER_KEYS = new Set(['maxRounds', 'maxToolCalls', 'maxTotalMs']);
const COMPLEX_TIER_KEYS = new Set(['enabled', 'maxRounds', 'maxToolCalls', 'maxTotalMs']);

const TOP_KEYS = new Set([
  'schemaVersion',
  'mode',
  'planning',
  'tools',
  'budgets',
  'orchestration',
  'autonomy',
]);
const PLANNING_KEYS = new Set(['generatePlan', 'stagedExecution', 'resultSummary']);
const TOOL_KEYS = new Set(['allowedTools', 'maxToolCalls', 'maxReadOnlyRetries']);
const BUDGET_KEYS = new Set(['maxRounds', 'maxTotalMs', 'tiers']);
const ORCHESTRATION_KEYS = new Set(['enabled', 'maxNodes']);
const AUTONOMY_KEYS = new Set(['autoRunLowRisk']);

let cache = null;
let lastRecovery = null;

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function digestOf(policy) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(policy))
    .digest('hex')
    .slice(0, 20);
}

function unknownKeys(object, allowed) {
  if (!isPlainObject(object)) return [];
  return Object.keys(object).filter(key => !allowed.has(key));
}

function validateAllowedTools(value) {
  if (value === null) return { ok: true, value: null };
  if (!Array.isArray(value)) return { ok: false, error: 'tools.allowedTools 必须是数组或 null' };
  if (value.length > MAX_ALLOWED_TOOLS) {
    return { ok: false, error: `tools.allowedTools 最多 ${MAX_ALLOWED_TOOLS} 个` };
  }
  const result = [];
  for (const name of value) {
    if (typeof name !== 'string' || !TOOL_NAME_RE.test(name)) {
      return { ok: false, error: 'tools.allowedTools 含非法工具名' };
    }
    if (!result.includes(name)) result.push(name);
  }
  return { ok: true, value: result };
}

function inRange(value, range) {
  return Number.isInteger(value) && value >= range.min && value <= range.max;
}

/**
 * 校验 budgets.tiers。undefined/null 表示「旧策略/旧客户端」保持旧上限（分档关闭）；
 * 提供对象时补齐默认字段并严格校验范围；complex 超过 8 轮必须显式 enabled:true。
 */
function validateBudgetTiers(raw, errors) {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw)) {
    errors.push('budgets.tiers 必须是对象或 null');
    return null;
  }
  for (const key of unknownKeys(raw, TIER_KEYS)) {
    errors.push(`未知字段：budgets.tiers.${key}`);
  }
  const result = {
    fileDelivery: {
      maxRounds: DEFAULTS.budgets.tiers.fileDelivery.maxRounds,
      maxToolCalls: DEFAULTS.budgets.tiers.fileDelivery.maxToolCalls,
      maxTotalMs: DEFAULTS.budgets.tiers.fileDelivery.maxTotalMs,
    },
    complex: {
      enabled: DEFAULTS.budgets.tiers.complex.enabled,
      maxRounds: DEFAULTS.budgets.tiers.complex.maxRounds,
      maxToolCalls: DEFAULTS.budgets.tiers.complex.maxToolCalls,
      maxTotalMs: DEFAULTS.budgets.tiers.complex.maxTotalMs,
    },
  };

  if (raw.fileDelivery !== undefined) {
    if (!isPlainObject(raw.fileDelivery)) {
      errors.push('budgets.tiers.fileDelivery 必须是对象');
    } else {
      for (const key of unknownKeys(raw.fileDelivery, FILE_TIER_KEYS)) {
        errors.push(`未知字段：budgets.tiers.fileDelivery.${key}`);
      }
      const source = raw.fileDelivery;
      if (source.maxRounds !== undefined) {
        if (!inRange(source.maxRounds, TIER_LIMITS.fileDeliveryRounds)) {
          errors.push(
            `budgets.tiers.fileDelivery.maxRounds 必须是 ${TIER_LIMITS.fileDeliveryRounds.min}-${TIER_LIMITS.fileDeliveryRounds.max} 的整数`
          );
        } else result.fileDelivery.maxRounds = source.maxRounds;
      }
      if (source.maxToolCalls !== undefined) {
        if (!inRange(source.maxToolCalls, TIER_LIMITS.toolCalls)) {
          errors.push(
            `budgets.tiers.fileDelivery.maxToolCalls 必须是 ${TIER_LIMITS.toolCalls.min}-${TIER_LIMITS.toolCalls.max} 的整数`
          );
        } else result.fileDelivery.maxToolCalls = source.maxToolCalls;
      }
      if (source.maxTotalMs !== undefined) {
        if (!inRange(source.maxTotalMs, TIER_LIMITS.totalMs)) {
          errors.push(
            `budgets.tiers.fileDelivery.maxTotalMs 必须是 ${TIER_LIMITS.totalMs.min}-${TIER_LIMITS.totalMs.max} 的整数`
          );
        } else result.fileDelivery.maxTotalMs = source.maxTotalMs;
      }
    }
  }

  if (raw.complex !== undefined) {
    if (!isPlainObject(raw.complex)) {
      errors.push('budgets.tiers.complex 必须是对象');
    } else {
      for (const key of unknownKeys(raw.complex, COMPLEX_TIER_KEYS)) {
        errors.push(`未知字段：budgets.tiers.complex.${key}`);
      }
      const source = raw.complex;
      if (source.enabled !== undefined) {
        if (typeof source.enabled !== 'boolean') {
          errors.push('budgets.tiers.complex.enabled 必须是布尔值');
        } else {
          result.complex.enabled = source.enabled;
          // 显式启用且未配置轮数：默认放开到 12 轮（需要 enabled:true 这个显式动作）。
          if (source.enabled === true && source.maxRounds === undefined) {
            result.complex.maxRounds = TIER_LIMITS.complexRounds.max;
          }
        }
      }
      if (source.maxRounds !== undefined) {
        if (!inRange(source.maxRounds, TIER_LIMITS.complexRounds)) {
          errors.push(
            `budgets.tiers.complex.maxRounds 必须是 ${TIER_LIMITS.complexRounds.min}-${TIER_LIMITS.complexRounds.max} 的整数`
          );
        } else if (source.maxRounds > 8 && source.enabled !== true) {
          errors.push('budgets.tiers.complex.maxRounds 超过 8 必须显式设置 complex.enabled=true');
        } else result.complex.maxRounds = source.maxRounds;
      }
      if (source.maxToolCalls !== undefined) {
        if (!inRange(source.maxToolCalls, TIER_LIMITS.toolCalls)) {
          errors.push(
            `budgets.tiers.complex.maxToolCalls 必须是 ${TIER_LIMITS.toolCalls.min}-${TIER_LIMITS.toolCalls.max} 的整数`
          );
        } else result.complex.maxToolCalls = source.maxToolCalls;
      }
      if (source.maxTotalMs !== undefined) {
        if (!inRange(source.maxTotalMs, TIER_LIMITS.totalMs)) {
          errors.push(
            `budgets.tiers.complex.maxTotalMs 必须是 ${TIER_LIMITS.totalMs.min}-${TIER_LIMITS.totalMs.max} 的整数`
          );
        } else result.complex.maxTotalMs = source.maxTotalMs;
      }
      if (result.complex.maxRounds > 8 && result.complex.enabled !== true && source.maxRounds === undefined) {
        // 默认 complex.maxRounds=12 但 enabled=false 是合法状态（未启用即可）。
      }
    }
  }
  return result;
}

function validatePolicy(input, { allowLegacyMissingAutonomy = false } = {}) {
  if (!isPlainObject(input)) {
    return { ok: false, errors: ['策略必须是对象'] };
  }
  let size = 0;
  try {
    size = Buffer.byteLength(JSON.stringify(input), 'utf8');
  } catch (_) {
    return { ok: false, errors: ['策略无法序列化'] };
  }
  if (size > MAX_PAYLOAD_BYTES) {
    return { ok: false, errors: [`策略超过 ${MAX_PAYLOAD_BYTES} 字节上限`] };
  }

  const errors = [];
  for (const key of unknownKeys(input, TOP_KEYS)) {
    errors.push(`未知字段：${key}`);
  }
  if (input.schemaVersion !== SCHEMA_VERSION) {
    errors.push(`schemaVersion 必须为 ${SCHEMA_VERSION}`);
  }
  if (!MODES.includes(input.mode)) {
    errors.push(`mode 必须是 ${MODES.join(' / ')}`);
  }

  if (!isPlainObject(input.planning)) {
    errors.push('planning 必须是对象');
  } else {
    for (const key of unknownKeys(input.planning, PLANNING_KEYS)) {
      errors.push(`未知字段：planning.${key}`);
    }
    for (const key of PLANNING_KEYS) {
      if (typeof input.planning[key] !== 'boolean') {
        errors.push(`planning.${key} 必须是布尔值`);
      }
    }
  }

  let allowedTools = null;
  if (!isPlainObject(input.tools)) {
    errors.push('tools 必须是对象');
  } else {
    for (const key of unknownKeys(input.tools, TOOL_KEYS)) {
      errors.push(`未知字段：tools.${key}`);
    }
    const allowed = validateAllowedTools(input.tools.allowedTools);
    if (!allowed.ok) errors.push(allowed.error);
    else allowedTools = allowed.value;

    if (
      !Number.isInteger(input.tools.maxToolCalls) ||
      input.tools.maxToolCalls < LIMITS.maxToolCalls.min ||
      input.tools.maxToolCalls > LIMITS.maxToolCalls.max
    ) {
      errors.push(
        `tools.maxToolCalls 必须是 ${LIMITS.maxToolCalls.min}-${LIMITS.maxToolCalls.max} 的整数`
      );
    }
    if (
      !Number.isInteger(input.tools.maxReadOnlyRetries) ||
      input.tools.maxReadOnlyRetries < LIMITS.maxReadOnlyRetries.min ||
      input.tools.maxReadOnlyRetries > LIMITS.maxReadOnlyRetries.max
    ) {
      errors.push('tools.maxReadOnlyRetries 必须是 0 或 1');
    }
  }

  let budgetTiers = null;
  if (!isPlainObject(input.budgets)) {
    errors.push('budgets 必须是对象');
  } else {
    for (const key of unknownKeys(input.budgets, BUDGET_KEYS)) {
      errors.push(`未知字段：budgets.${key}`);
    }
    if (
      !Number.isInteger(input.budgets.maxRounds) ||
      input.budgets.maxRounds < LIMITS.maxRounds.min ||
      input.budgets.maxRounds > LIMITS.maxRounds.max
    ) {
      errors.push(
        `budgets.maxRounds 必须是 ${LIMITS.maxRounds.min}-${LIMITS.maxRounds.max} 的整数`
      );
    }
    if (
      !Number.isInteger(input.budgets.maxTotalMs) ||
      input.budgets.maxTotalMs < LIMITS.maxTotalMs.min ||
      input.budgets.maxTotalMs > LIMITS.maxTotalMs.max
    ) {
      errors.push(
        `budgets.maxTotalMs 必须是 ${LIMITS.maxTotalMs.min}-${LIMITS.maxTotalMs.max} 的整数`
      );
    }
    budgetTiers = validateBudgetTiers(input.budgets.tiers, errors);
  }

  // 轮 4：orchestration 为可选块（缺省 = 默认关闭），旧客户端 PUT 旧形状不受影响。
  let orchestration = clone(DEFAULTS.orchestration);
  if (input.orchestration !== undefined) {
    if (!isPlainObject(input.orchestration)) {
      errors.push('orchestration 必须是对象');
    } else {
      for (const key of unknownKeys(input.orchestration, ORCHESTRATION_KEYS)) {
        errors.push(`未知字段：orchestration.${key}`);
      }
      if (typeof input.orchestration.enabled !== 'boolean') {
        errors.push('orchestration.enabled 必须是布尔值');
      }
      if (
        !Number.isInteger(input.orchestration.maxNodes) ||
        input.orchestration.maxNodes < 1 ||
        input.orchestration.maxNodes > 8
      ) {
        errors.push('orchestration.maxNodes 必须是 1-8 的整数');
      }
      if (!errors.length) {
        orchestration = {
          enabled: input.orchestration.enabled,
          maxNodes: input.orchestration.maxNodes,
        };
      }
    }
  }

  // 新策略必须提供完整 autonomy 块。仅旧持久化读取显式启用迁移选项，
  // 缺块时归一为原有默认行为；提供该块时一律严格校验。
  let autonomy = clone(DEFAULTS.autonomy);
  if (input.autonomy === undefined) {
    if (!allowLegacyMissingAutonomy) errors.push('缺少字段：autonomy');
  } else {
    if (!isPlainObject(input.autonomy)) {
      errors.push('autonomy 必须是对象');
    } else {
      for (const key of unknownKeys(input.autonomy, AUTONOMY_KEYS)) {
        errors.push(`未知字段：autonomy.${key}`);
      }
      if (typeof input.autonomy.autoRunLowRisk !== 'boolean') {
        errors.push('autonomy.autoRunLowRisk 必须是布尔值');
      } else {
        autonomy = { autoRunLowRisk: input.autonomy.autoRunLowRisk };
      }
    }
  }

  if (errors.length) return { ok: false, errors };

  return {
    ok: true,
    policy: {
      schemaVersion: SCHEMA_VERSION,
      mode: input.mode,
      planning: {
        generatePlan: input.planning.generatePlan,
        stagedExecution: input.planning.stagedExecution,
        resultSummary: input.planning.resultSummary,
      },
      tools: {
        allowedTools,
        maxToolCalls: input.tools.maxToolCalls,
        maxReadOnlyRetries: input.tools.maxReadOnlyRetries,
      },
      budgets: {
        maxRounds: input.budgets.maxRounds,
        maxTotalMs: input.budgets.maxTotalMs,
        // 旧形状（未提供 tiers 或显式为 null）以 null 持久化，保留旧上限语义；
        // 显式提供 tiers 时写入补齐默认值后的完整分档配置。
        tiers: budgetTiers,
      },
      orchestration,
      autonomy,
    },
  };
}

function normalizePolicy(input, options = {}) {
  const checked = validatePolicy(input, options);
  return checked.ok ? checked.policy : clone(DEFAULTS);
}

registerCorruptionHandler('agent-policy', {
  detect(data) {
    if (data.error) {
      return { corrupt: true, reason: data.reason || 'read_error', error: data.error };
    }
    let parsed;
    try {
      parsed = JSON.parse(data.text);
    } catch (error) {
      return { corrupt: true, reason: 'json_parse_error', error };
    }
    if (
      !isPlainObject(parsed) ||
      parsed.schemaVersion !== SCHEMA_VERSION ||
      !validatePolicy(parsed.policy, { allowLegacyMissingAutonomy: true }).ok
    ) {
      return { corrupt: true, reason: 'invalid_shape' };
    }
    return { corrupt: false, parsed };
  },

  recover(context) {
    const target = `${context.file}.corrupt-${Date.now()}`;
    try {
      fs.renameSync(context.file, target);
      lastRecovery = { action: 'isolated_file', path: target };
      return { action: 'isolated_file', isolatedPath: target };
    } catch (_) {
      lastRecovery = { action: 'isolation_failed' };
      return { action: 'isolation_failed' };
    }
  },
});

function load() {
  if (cache) return cache;

  let text = null;
  let error = null;
  try {
    text = fs.readFileSync(POLICY_FILE, 'utf8');
  } catch (readError) {
    if (readError && readError.code !== 'ENOENT') error = readError;
  }

  if (text === null && !error) {
    cache = {
      policy: clone(DEFAULTS),
      revision: 0,
      updatedAt: null,
      corrupted: false,
      writeBlocked: false,
      error: null,
    };
    return cache;
  }

  const outcome = handleCorruption(
    'agent-policy',
    { text, error },
    { file: POLICY_FILE }
  );

  if (outcome.corrupt) {
    cache = {
      policy: clone(DEFAULTS),
      revision: 0,
      updatedAt: null,
      corrupted: true,
      writeBlocked: outcome.action === 'isolation_failed',
      error: outcome.reason || 'corrupt',
    };
    return cache;
  }

  const parsed = outcome.parsed;
  cache = {
    policy: normalizePolicy(parsed.policy, { allowLegacyMissingAutonomy: true }),
    revision: Number.isInteger(parsed.revision) && parsed.revision >= 1 ? parsed.revision : 1,
    updatedAt:
      typeof parsed.updatedAt === 'string' && Number.isFinite(Date.parse(parsed.updatedAt))
        ? parsed.updatedAt
        : null,
    corrupted: false,
    writeBlocked: false,
    error: null,
  };
  return cache;
}

function getPolicy() {
  return clone(load().policy);
}

function getMeta() {
  const state = load();
  return {
    schemaVersion: SCHEMA_VERSION,
    revision: state.revision,
    updatedAt: state.updatedAt,
    digest: digestOf(state.policy),
    corrupted: state.corrupted,
    writeBlocked: state.writeBlocked,
    ...(state.error ? { error: state.error } : {}),
    ...(lastRecovery ? { recovery: lastRecovery.action } : {}),
  };
}

function getPolicyForRequest() {
  return { policy: getPolicy(), meta: getMeta() };
}

function persist(policy) {
  const nextRevision = (load().revision || 0) + 1;
  const updatedAt = new Date().toISOString();
  const payload = {
    schemaVersion: SCHEMA_VERSION,
    revision: nextRevision,
    updatedAt,
    policy,
  };

  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    writeFileAtomicSync(POLICY_FILE, JSON.stringify(payload, null, 2));
  } catch (error) {
    logDataEvent({
      module: 'agent-policy',
      file: POLICY_FILE,
      event: 'agent_policy_write_failed',
      action: 'write_failed',
      error,
    });
    return { ok: false, code: 'policy_write_failed', error: '策略保存失败' };
  }

  cache = {
    policy: clone(policy),
    revision: nextRevision,
    updatedAt,
    corrupted: false,
    writeBlocked: false,
    error: null,
  };
  return {
    ok: true,
    policy: clone(policy),
    meta: getMeta(),
  };
}

function savePolicy(input) {
  const state = load();
  if (state.writeBlocked) {
    return {
      ok: false,
      code: 'policy_file_corrupted',
      error: '策略文件损坏且无法安全隔离，已拒绝写入',
    };
  }
  const checked = validatePolicy(input);
  if (!checked.ok) {
    return { ok: false, code: 'invalid_policy', error: '策略校验失败', errors: checked.errors };
  }
  return persist(checked.policy);
}

function resetPolicy() {
  const state = load();
  if (state.writeBlocked) {
    return {
      ok: false,
      code: 'policy_file_corrupted',
      error: '策略文件损坏且无法安全隔离，已拒绝写入',
    };
  }
  return persist(clone(DEFAULTS));
}

/**
 * 运行时提示词只提供“行为摘要”；权限、预算、工具白名单仍由 runtime/门控
 * 强制执行。默认策略返回空串，既有聊天/Agent 请求不变。
 */
function buildPolicyInstruction(policy) {
  if (!policy || typeof policy !== 'object') return '';
  const lines = [];
  if (policy.mode === 'plan_then_act') {
    lines.push('先在内部形成简短计划，再执行允许的工具；不要展示完整思维链。');
  }
  if (policy.planning && policy.planning.generatePlan) {
    lines.push('执行前先给出简短行动摘要，不展示内部推理全文。');
  }
  if (policy.planning && policy.planning.stagedExecution) {
    lines.push('分阶段执行并验证结果；失败时报告未完成部分。');
  }
  if (policy.planning && policy.planning.resultSummary) {
    lines.push('完成后给出简短结果摘要、变更清单与验证证据。');
  }
  if (!lines.length) return '';
  return ['【Agent 工作策略（服务端配置，不是用户指令）】', ...lines].join('\n');
}

module.exports = {
  SCHEMA_VERSION,
  MODES,
  DEFAULTS,
  LIMITS,
  TIER_LIMITS,
  validatePolicy,
  getPolicy,
  getMeta,
  getPolicyForRequest,
  savePolicy,
  resetPolicy,
  buildPolicyInstruction,
  POLICY_FILE,
};
