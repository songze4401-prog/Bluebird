/* global module */
/**
 * Memory Bot Runtime：直接对话与主控委派共用同一套执行循环。
 *
 * 运行时只消费服务端配置、加密凭证、Bot 会话与记忆工具；
 * 两个入口的差别只有消息构造、结果交付对象与是否记录任务。
 */
const crypto = require('crypto');
const fs = require('fs');
// agent-runtime 经惰性加载解环（解环 P1，2026-11-21）：runtime 与
// agent-runtime 的顶层互相依赖（agent-runtime→tool-dispatch-bot→orchestrator
// →router→runtime→agent-runtime 加载期环）由此打断；两个符号只在运行期用。
function getAgentRuntime() {
  return require('../agent-runtime');
}
const { classifyError } = require('../model-adapter');
const { getManifest, prioritizeTaskTools } = require('./manifest');
const { extractWebSources } = require('./web-sources');
const { assertRunnable } = require('./registry');
const sessions = require('./sessions');
const tasks = require('./tasks');
const dependencies = require('./dependencies');
const workerScope = require('./worker-scope');
const resultDelivery = require('./result-delivery');
const deadLetter = require('./dead-letter');
const { projectWorkerContext, validateHandoff } = require('./context-projection');
const artifactStore = require('./artifact-store');
const { normalizeWorkerResult } = require('./worker-result');
const { createToolAuthorizer } = require('./tool-gateway');
const { AgentError, budgetExceededError, classifyFailureMode, errorContractFingerprint } = require('./errors');
const approvalDeadline = require('./approval-deadline');
const conflictRecord = require('./conflict-record');
const artifactCommit = require('./artifact-commit');
const { createSideEffectGuard } = require('./side-effect-guard');
// 阶段 5B：办公交付物的清单读回与提交前可读性复核。office/* 是叶子模块
// （只依赖 data-dir 与自身），不反向依赖 Agent 栈，因此这条边不制造新环。
const officeService = require('../office/service');
// 阶段 6A：输出计划与清单的一一匹配（提交前第二道闸）。
const officePlan = require('../office/plan');
const { detectDeliveryIntent, checkOfficeFormats } = require('../agent-delivery-guard');
const crashHook = require('./crash-hook');
const opLedger = require('./op-ledger');
const workflowStore = require('./workflow-store');
const fencing = require('./fencing');
const riskPolicy = require('./risk-policy');
const { HIGH_RISK_TASK_TYPES } = require('./autonomy-policy');
const { createCleanupScheduler } = require('./orphan-scheduler');
const improvementLoop = require('./improvement-loop');
const planRevision = require('./plan-revision');
const orchestrationEngine = require('./orchestration-engine');
const verificationLoop = require('./verification-loop');
const stormSuppression = require('./storm-suppression');
const throttlePolicy = require('./throttle-policy');
const circuitBreaker = require('./circuit-breaker');

// §20 第 349 步：这四种码表示"本实例已经没有写入资格"。
// 旧运行据此只退出、不改写任务状态——归属权已归持有当前代次的那次运行。
const FENCING_AUTHORITY_CODES = new Set([
  fencing.STALE_GENERATION,
  fencing.FENCING_REVOKED,
  fencing.TOKEN_INVALID,
  fencing.TOKEN_MISSING,
]);

const MAX_USER_MESSAGE = 4000;
const HISTORY_MESSAGES = 24;
const MAX_TASK_TOOLS = 6;
// 工具调用次数预算与“允许的工具种类数”无关。旧实现用工具种类数当上限，
// 3 个工具就只能调用 3 次，正常的多次检索会提前耗尽预算。
const MAX_TASK_TOOL_CALLS = 6;
// Phase 3 第 1 项：生产者等待独立审校任务收敛的上限。超时即按"审校不可用"
// 保守处理（转人工），绝不当成通过；上限不超过单个 Task deadline 的量级。
const REVIEW_WAIT_MS = Math.min(
  60000,
  Math.max(5000, Number(process.env.BLUEBIRD_AGENT_REVIEW_WAIT_MS) || 30000)
);
// Worker 心跳：运行期间每 N 毫秒刷新任务 heartbeatAt 并写一条安全事件。
// 只证明"执行器仍活着"，不携带任何内容。
const HEARTBEAT_MS = Math.min(
  60000,
  Math.max(20, Number(process.env.BLUEBIRD_AGENT_HEARTBEAT_MS) || 5000)
);
// 单进程部署的写者身份：pid + 进程内唯一实例 id。租约据此判断"是否还是我"。
const WORKER_OWNER_ID = `${process.pid}:${crypto.randomUUID()}`;
const LEASE_TTL_MS = Math.min(
  300000,
  Math.max(15000, Number(process.env.BLUEBIRD_AGENT_LEASE_MS) || 60000)
);
const activeRuns = new Map();
// §26 任务维度并发：取值与 env 口径完全沿用原实现（夹到 1..4，默认 2），
// 只是把来源收进版本化阈值表，避免出现"运行时一个数、策略文件另一个数"。
const TASK_CONCURRENCY = throttlePolicy.effectiveThresholds().thresholds.task.concurrency.limit;
let scheduling = false;

function nowIso() {
  return new Date().toISOString();
}

// W5：恢复时只复核已尝试的工作区写入路径，保留相对路径、大小与 hash，
// 绝不把文件正文带进任务结果或父会话消息。
function inspectAttemptedWrites(records) {
  if (String(process.env.BLUEBIRD_RECOVERY_EVIDENCE || '1').trim() === '0') return [];
  if (!Array.isArray(records) || !records.length) return [];
  let workspace = null;
  try {
    workspace = require('../tool-workspace');
  } catch (_) {
    return [];
  }
  if (!workspace.isEnabled()) return [];
  const seen = new Set();
  const out = [];
  for (const raw of records) {
    const relativePath = String(raw && raw.path ? raw.path : '').slice(0, 200);
    if (!relativePath || seen.has(relativePath)) continue;
    seen.add(relativePath);
    const item = { path: relativePath };
    if (raw.backup && /^[A-Za-z0-9._-]{1,120}$/.test(raw.backup)) item.backup = raw.backup;
    try {
      const resolved = workspace.resolveWithinRoot(relativePath);
      const absolutePath =
        typeof resolved === 'string' ? resolved : resolved && resolved.absolutePath;
      if (!absolutePath || !fs.existsSync(absolutePath)) {
        item.exists = false;
        item.status = 'missing';
      } else if (fs.statSync(absolutePath).isFile()) {
        const content = fs.readFileSync(absolutePath);
        item.exists = true;
        item.size = content.length;
        item.sha256 = crypto.createHash('sha256').update(content).digest('hex');
        item.status = 'present';
      } else {
        item.exists = null;
        item.status = 'not_a_file';
      }
    } catch (_) {
      item.exists = null;
      item.status = 'unverifiable';
    }
    out.push(item);
  }
  return out.slice(0, 20);
}

// B-02 重试决策归属：Gateway / 模型适配层只返回结果与错误（含 retryable 事实），
// 不做任何重试；重试/恢复的唯一决策入口是本函数（Workflow Engine 侧）。
// 收敛点：调度期退避与运行期 retry/terminal/recovery 都必须经过这里，
// 禁止在其它分支散落重试判断。
const RETRYABLE_MODEL_ERROR_CODES = Object.freeze([
  'model_connection',
  'model_rate_limit',
  'model_timeout',
]);
const DISPATCH_RETRY_DELAY_MS = 2000;

function decideFailureDisposition({
  phase = 'run',
  errorCode,
  cancelled = false,
  timedOut = false,
  allowedTools = [],
  attempts = 0,
  maxAttempts = 1,
  dispatchDelayMs = DISPATCH_RETRY_DELAY_MS,
} = {}) {
  // 调度期失败（尚未进入 accepted）：只决定"延后多久再取队"，不消耗任务 attempt。
  if (phase === 'dispatch') {
    return {
      action: 'retry_dispatch',
      retryable: true,
      retryAtMs: dispatchDelayMs,
      status: null,
      errorCode: errorCode || 'agent_task_failed',
      // A-10：调度期失败也带失败模式，便于 §17 监控按类聚合。
      failureMode: classifyFailureMode({ errorCode }),
    };
  }
  const artifactFailure =
    typeof errorCode === 'string' && errorCode.startsWith('artifact_');
  // 副作用结果不确定（账本 started/unknown）：不能重试也不能当 failed → recovery。
  const sideEffectFailure =
    typeof errorCode === 'string' && errorCode.startsWith('side_effect_');
  // 代次存储不可用：读不出谁有写入资格，需人工/启动对账，不是终态失败。
  const fencingUnavailable = errorCode === 'fencing_unavailable';
  // FM-1 角色漂移（§17）：越界输出已被确定性校验拒绝，重路由前先缩小上下文
  //（由收口路径处理）；无副作用任务允许在 attempts 上限内重跑。
  const roleDriftFailure = errorCode === 'verification_role_drift';
  // FM-2 交接上下文丢失（§17）：必需约束未传递，Worker 未启动 → recovery，
  // 由人工补齐或从已验证引用重建后恢复，不能盲目重跑。
  const handoffFailure = errorCode === 'handoff_context_missing';
  // 副作用判定按真实写工具（tasks.SIDE_EFFECT_TOOLS）走；记忆工具只属于主控，
  // 不再作为子 Agent 任务的副作用标记。
  const hasSideEffects =
    Array.isArray(allowedTools) &&
    allowedTools.some(name => tasks.SIDE_EFFECT_TOOLS.includes(name));
  const retryable =
    !cancelled &&
    !sideEffectFailure &&
    !hasSideEffects &&
    (artifactFailure || roleDriftFailure || RETRYABLE_MODEL_ERROR_CODES.includes(errorCode)) &&
    attempts < maxAttempts;
  const status = cancelled
    ? 'cancelled'
    : sideEffectFailure || artifactFailure || fencingUnavailable || handoffFailure
      ? 'recovery'
      : timedOut
        ? 'timed_out'
        : 'failed';
  const action =
    retryable
      ? 'retry'
      : status === 'recovery'
        ? 'recovery'
        : status === 'cancelled'
          ? 'cancelled'
          : 'terminal';
  return {
    action,
    retryable,
    status,
    errorCode,
    // A-10 / §17：把本次失败归到失败模式清单之一（无法归类为 null），
    // 事件与监控直接消费该字段，不在别处重复判定。
    failureMode: classifyFailureMode({ errorCode }),
    artifactFailure,
    sideEffectFailure,
    fencingUnavailable,
    timedOut,
    cancelled,
    attempts,
    maxAttempts,
  };
}

/**
 * §26 第 4 项：重规划风暴抑制的唯一生产接入点。
 *
 * `decideFailureDisposition` 已经判过"允不允许再试"（错误类别 + attempts/maxAttempts），
 * 这里再判"该不该再试"：等价计划反复撞同一个错误、冷却期内再投、
 * 每 Task 超过 §25 上限、或换个 runId 想把计数洗掉，都收口成终态而不是继续退避。
 *
 * 细则 1（收益声明）在这里刻意不生效：生产路径重跑沿用同一份冻结计划，
 * 没有"改计划再跑"的入口，拿一个不可能满足的条件拦正常退避是错的。
 * 该细则的接入点在提案/自改进链（P5-G），纯函数与用例已就绪。
 */
function boundPlanDigest(task = {}) {
  if (!task.planId || !task.planVersion) return null;
  try {
    const version = workflowStore.getVersion(task.planId, task.planVersion);
    return workflowStore.digestPlan(version.plan);
  } catch (error) {
    // 计划读不回时不猜哈希：其余四条细则照常生效。
    return null;
  }
}

// FM-6（§17）：收口时收集本任务可交付的部分结果——只认产物存储里归属本任务、
// 仍可读（active/pending-commit/committed）的记录。交付的是引用列表 + 缺口披露，
// 绝不把未完成内容伪装成完成；读存储失败按空处理（维持空 summary 旧口径）。
function collectPartialOutcome(taskId) {
  if (!taskId) return [];
  try {
    return artifactStore
      .all()
      .filter(
        item =>
          item &&
          item.taskId === taskId &&
          item.id &&
          ['active', 'pending-commit', 'committed'].includes(item.status)
      )
      .slice(0, 20)
      .map(item => ({
        kind: String(item.kind || ''),
        id: String(item.id),
        ...(Number.isInteger(item.version) ? { version: item.version } : {}),
      }));
  } catch (_) {
    return [];
  }
}

/**
 * 等价判据用的错误身份：只按 (taskId, 错误类别) 归一。
 * §23 的 errorFingerprint 刻意带 runId（用于单次故障的日志相关性），而每次重试都会换
 * 一个新 runId——直接拿它当等价键会让"同一任务反复撞同一个错"永远不相等，
 * 细则 2 就形同虚设。这里复用同一个哈希函数，只是把 runId 置空。
 */
function stormErrorIdentity({ task, errorCode }) {
  const code = String(errorCode || 'agent_failed');
  return errorContractFingerprint({
    code,
    taskId: String(task.taskId || ''),
    runId: '',
    causeRef: 'storm-equivalence',
    message: code,
  });
}

function retryFingerprint({ task, errorCode, error = null }) {
  // 错误对象自带指纹时仍然用它做关联展示，但等价键始终按任务维度重算。
  return stormErrorIdentity({ task, errorCode });
}

function admitRetryAttempt({
  task,
  runId = null,
  errorCode = null,
  error = null,
  now = Date.now(),
  policy = null,
} = {}) {
  const planDigest = boundPlanDigest(task);
  const decision = stormSuppression.decide(
    {
      taskId: task.taskId,
      runId,
      planDigest,
      errorFingerprint: retryFingerprint({ task, errorCode, error }),
      requiresClaim: false,
    },
    { policy, now }
  );
  return { ...decision, planDigest };
}

/**
 * 风暴收口的审计落点（§26 第 4 项）。独立成函数有两个原因：
 *  1) 事件类型必须在 `tasks.EVENT_TYPES` 白名单里、payload 键必须在
 *     `SAFE_PAYLOAD_KEYS` 里，否则 `safeEvent` 只会 console.warn，
 *     审计"写了"却一条都没落——这类静默丢弃只能靠真的写一次去验；
 *  2) 判定与落账分离，终态收口仍复用既有失败分支，不新建第二条终态写入路径。
 */
function recordStormDenial({ task, runId = null, errorCode, disposition, stormGate }) {
  safeEvent(
    task.botId,
    'replan.storm_denied',
    {
      status: disposition.status,
      errorCode,
      rule: stormGate.rule || 'unknown',
      rulesHit: (stormGate.violations || []).map(item => item.rule).join(','),
      retryAfterMs: stormGate.retryAfterMs || 0,
      replanCount: stormGate.replans || 0,
      planDigest: stormGate.planDigest || null,
      policyVersion: stormGate.policyVersion || '',
    },
    { taskId: task.taskId, runId, sessionId: task.sessionId }
  );
}

/**
 * §20 第 349 步：产物落盘与结果提交前的写入资格判定。
 * 与副作用闸门同一份令牌、同一个判定函数，但审计 phase 不同——
 * "工具被拦"与"产物/结果被拦"是两个落点，混在一个事件里就分不清旧 Worker 死在哪一步。
 */
function assertWriteAuthority({ task, token, runId = null, phase }) {
  const verdict = fencing.verify({ taskId: task.taskId, token });
  if (verdict.ok) return verdict;
  safeEvent(
    task.botId,
    'plan.fencing_denied',
    {
      errorCode: verdict.code,
      heldGeneration: verdict.heldGeneration,
      currentGeneration: verdict.currentGeneration,
      policyVersion: verdict.policyVersion,
      phase,
    },
    { taskId: task.taskId, runId, sessionId: task.sessionId }
  );
  throw new AgentError(
    verdict.code,
    '写入资格已失效（代次被取代或撤销），产物与结果已阻止落盘',
    409
  );
}

/**
 * 记账失败不写事件：事件写失败本身也是记账失败，再发一次只会重复出错。
 * 熔断状态真的坏掉时，下一次 `guard()` 会显式抛错，问题不会被吞掉。
 */
function recordWorkerOutcome(botId, ok, errorCode) {
  if (!botId) return null;
  try {
    return circuitBreaker.record({
      kind: 'worker',
      targetId: String(botId),
      ok,
      errorCode: ok ? null : errorCode,
    });
  } catch (error) {
    console.warn(
      `[agent-breaker] record failed bot=${botId} reason=${String(error.message || error).slice(0, 120)}`
    );
    return null;
  }
}

// retrying 退避到期时的补调度定时器。setRetry / 派发退避发生后，任务被
// nextQueuedTask 的 retryAt 过滤挡在队外，若此刻队列里没有其它可派发任务，
// 立即触发的那次 scheduleTaskQueue 取不到队、之后也没有任何事件再来"撞醒"
// 调度器——退避到期后队列就此卡死（活性缺陷，队列活性回归测试锁定）。
// 这里按 retryAt 装载一次性定时器兜底；unref 保证不阻止进程正常退出。
const retryPumpTimers = new Set();

function armRetryPump(retryAtIso) {
  const at = Date.parse(retryAtIso);
  if (!Number.isFinite(at)) return;
  const delayMs = Math.max(50, at - Date.now() + 50);
  const timer = setTimeout(() => {
    retryPumpTimers.delete(timer);
    scheduleTaskQueue();
  }, delayMs);
  retryPumpTimers.add(timer);
  if (typeof timer.unref === 'function') timer.unref();
}

// P4-4：recoverInterrupted 会把崩溃前的 running 无副作用任务直接写进 retrying，
// 但不会调 setRetry，因此没有定时器。启动恢复后统一按 retryAt 兜底装载。
function armRecoveredRetryPumps() {
  let armed = 0;
  for (const task of Object.values(tasks.rawTasksById())) {
    if (task && task.status === 'retrying' && task.retryAt) {
      armRetryPump(task.retryAt);
      armed += 1;
    }
  }
  return armed;
}

function scheduleTaskQueue() {
  if (scheduling) return;
  scheduling = true;
  try {
    // Phase 1 交付物 2：每次取队前先收敛依赖失败（含下游的下游），
    // 这样所有终态写入路径都不必各自埋钩子——它们最终都会走到这里。
    tasks.settleDependencies();
    while (activeRuns.size < TASK_CONCURRENCY) {
      const next = tasks.nextQueuedTask();
      if (!next) break;
      runTask(next.taskId).catch(error => {
        console.warn(
          `[agent-queue] task=${next.taskId} code=${
            (error && error.code) || 'agent_task_failed'
          }`
        );
        try {
          const task = tasks.getRawTask(next.taskId);
          if (task && !tasks.isTerminalStatus(task.status)) {
            if (task.status === 'queued' || task.status === 'retrying') {
              // 未能进入 accepted 的失败：延后重试而不是原地热循环。
              // 退避时长同样由 decideFailureDisposition 统一裁决。
              const dispatch = decideFailureDisposition({
                phase: 'dispatch',
                errorCode: (error && error.code) || 'agent_task_failed',
              });
              const retryAtIso = new Date(
                Date.now() + dispatch.retryAtMs
              ).toISOString();
              tasks.updateTask(next.taskId, { retryAt: retryAtIso });
              armRetryPump(retryAtIso);
            } else {
              tasks.transitionTask(next.taskId, {
                to: 'failed',
                completedAt: new Date().toISOString(),
                errorCode: (error && error.code) || 'agent_task_failed',
              });
            }
          }
        } catch (_) {
          // 存储损坏时保持显式失败日志，避免队列无限重试同一任务。
        }
        scheduleTaskQueue();
      });
    }
  } finally {
    scheduling = false;
  }
}

// §16：memory_search 的结果没有版本化 artifact 引用，无法构造可解析的
// `{kind,id,version}`（强行构造会让 Gateway 永久断链），因此按来源标签继承。
// 来源映射（本仓库裁决，非 Notion 原文）：import/tool/web → external:*，
// user/agent/model → internal:*；缺来源元数据 → unknown。
function memorySearchTaintLabels(result) {
  const labels = ['tool:memory_search'];
  const items = Array.isArray(result && result.results) ? result.results : [];
  for (const item of items) {
    const sources = Array.isArray(item && item.sourceTypes) ? item.sourceTypes : [];
    if (sources.length === 0) {
      labels.push('unknown');
      continue;
    }
    for (const source of sources) {
      const name = String(source || '').trim().toLowerCase();
      if (!name) {
        labels.push('unknown');
      } else if (name === 'import') {
        labels.push('external:import');
      } else if (name === 'tool') {
        labels.push('external:tool');
      } else if (name === 'web') {
        labels.push('external:web');
      } else {
        labels.push(`internal:${name.slice(0, 32)}`);
      }
    }
  }
  return labels;
}

function safeEvent(botId, eventType, payload = {}, context = {}) {
  try {
    tasks.appendEvent({
      botId,
      taskId: context.taskId || null,
      runId: context.runId || null,
      sessionId: context.sessionId || null,
      eventType,
      payload,
    });
  } catch (error) {
    // 事件落盘失败不能把已经完成的模型答案伪装成失败；错误只记录短码。
    console.warn(
      `[agent-event] write failed bot=${botId} type=${eventType} code=${
        (error && error.code) || 'event_write_failed'
      }`
    );
  }
}

async function waitForReviewTask(taskId, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const reviewTask = tasks.getRawTask(taskId);
    if (!reviewTask) return null;
    if (tasks.isTerminalStatus(reviewTask.status)) return reviewTask;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return tasks.getRawTask(taskId);
}

// 记忆工具只属于主控，不从子 Agent 的模型可见工具中暴露；manifest 里的
// memory_remember 仅作为副作用判定载体保留。
const MODEL_HIDDEN_TOOLS = new Set(['memory_remember']);

function allowedToolsFor(config, manifest, taskTools, agentId = null, taskContext = {}) {
  const manifestSet = new Set(manifest.toolAllowlist);
  const configTools = config.toolAllowlist.filter(
    name => manifestSet.has(name) && !MODEL_HIDDEN_TOOLS.has(name)
  );
  if (!Array.isArray(taskTools)) return configTools;
  const taskSet = new Set(taskTools);
  return configTools.filter(name => taskSet.has(name));
}

function buildPolicy({ config, allowedTools, toolsSupported, budget = null, taskType = null }) {
  const planned = budget && Number.isInteger(budget.maxRounds) ? budget : null;
  // 按任务类型优先保留必需工具（office.file.generate → office_generate），
  // 再应用 6 个工具上限；禁止直接按声明顺序截断导致办公工具被挤掉。
  const taskTools = toolsSupported
    ? prioritizeTaskTools(allowedTools, taskType, MAX_TASK_TOOLS)
    : [];
  const policy = {
    schemaVersion: 1,
    mode: 'bounded_autonomy',
    planning: {
      generatePlan: planned ? planned.generatePlan === true : false,
      stagedExecution: false,
      resultSummary: false,
    },
    tools: {
      allowedTools: taskTools,
      maxToolCalls: toolsSupported
        ? planned
          ? planned.maxToolCalls
          : MAX_TASK_TOOL_CALLS
        : 0,
      maxReadOnlyRetries: toolsSupported
        ? planned
          ? planned.maxReadOnlyRetries
          : 1
        : 0,
    },
    budgets: {
      maxRounds: planned ? planned.maxRounds : 3,
      maxTotalMs: config.modelProfile.timeoutMs,
    },
  };

  // PR #304：委派链路过去只带 base 预算、没有 tiers，taskType 也没下发，
  // 所以结构化文件任务仍按 standard 跑。这里只做最小增量桥接：
  // 旧共享策略没有 tiers 时不补、不自动升级；已启用分档时才投影过来，
  // 且显式任务预算/模型 profile 超时/工具白名单仍是更低优先的硬上限。
  if (toolsSupported) {
    try {
      const budgetModule = require('../agent-execution-budget');
      const tiers = getAgentRuntime().getSharedBudgetTiers();
      if (tiers) {
        const roundCap = planned ? planned.maxRounds : budgetModule.TIER_DEFAULTS.fileDelivery.maxRounds;
        const toolCap = policy.tools.maxToolCalls;
        const totalCap = config.modelProfile.timeoutMs;
        policy.budgets.tiers = {
          fileDelivery: {
            maxRounds: Math.max(2, Math.min(tiers.fileDelivery.maxRounds, roundCap)),
            maxToolCalls: Math.max(1, Math.min(tiers.fileDelivery.maxToolCalls, toolCap)),
            maxTotalMs: Math.min(tiers.fileDelivery.maxTotalMs, totalCap),
          },
          complex: {
            enabled: tiers.complex.enabled === true,
            maxRounds: Math.max(2, Math.min(tiers.complex.maxRounds, roundCap)),
            maxToolCalls: Math.max(1, Math.min(tiers.complex.maxToolCalls, toolCap)),
            maxTotalMs: Math.min(tiers.complex.maxTotalMs, totalCap),
          },
        };
      }
    } catch (_) {
      // 共享策略读取失败时保持旧行为：不带 tiers，按显式任务预算运行。
    }
  }
  return policy;
}

function normalizeHistory(messages) {
  return messages
    .filter(message => message && (message.role === 'user' || message.role === 'assistant'))
    .slice(-HISTORY_MESSAGES)
    .map(message => ({ role: message.role, content: String(message.content || '') }))
    .filter(message => message.content.trim());
}

function extractEvidence(name, result, evidence, changes) {
  if (!result || result.ok !== true) return;
  if (name === 'memory_search' && Array.isArray(result.results)) {
    for (const item of result.results.slice(0, 10)) {
      if (item && item.id) evidence.push({ kind: 'memory', id: String(item.id) });
    }
  }
  if (name === 'memory_remember') {
    for (const id of [result.entryId, result.targetId, result.supersededId]) {
      if (id) evidence.push({ kind: 'memory', id: String(id) });
    }
    if (result.entryId || result.targetId) {
      changes.push({
        kind: result.pending ? 'memory.pending' : 'memory',
        id: String(result.entryId || result.targetId),
        decision: String(result.decision || ''),
      });
    }
  }
  if (name === 'knowledge_search' && Array.isArray(result.citations)) {
    for (const citation of result.citations.slice(0, 10)) {
      if (citation && (citation.id || citation.label)) {
        evidence.push({
          kind: 'knowledge',
          id: String(citation.id || citation.label),
        });
      }
    }
  }
}

// ③ §11 第 1 步的生产者：把工具实际产出、值得长期留存的输出登记为产物候选。
// 这里只收集元数据（引用/决定），正文不复制到产物存储，避免重复与泄漏。
function collectArtifacts(name, result, artifacts, taskId = null) {
  if (!result || result.ok !== true) return;
  if (name === 'memory_remember') {
    for (const id of [result.entryId, result.targetId]) {
      if (!id) continue;
      artifacts.push({
        kind: 'memory',
        content: {
          id: String(id),
          decision: String(result.decision || ''),
          pending: result.pending === true,
        },
        // §16：工具产出的来源标签（并集传播，生产者只能追加）。
        sourceLabels: [`tool:${name}`],
      });
    }
  }
  if (name === 'office_generate' && result.prepared === true && taskId) {
    // 清单从存储读回，不取工具返回值：模型消息里不带 blobKey/哈希/路径，
    // 提交进产物的必须是磁盘上那份已发布的清单。
    const bundle = officeService.readBundle(taskId);
    if (bundle) {
      // 一份清单承载全部文件：产物协议按 kind 去重，逐文件提交会把前面的挤掉。
      artifacts.push({
        kind: officeService.KIND,
        content: bundle.manifest,
        sourceLabels: [`tool:${name}`],
      });
    }
  }
}

function dedupeById(items) {

  const seen = new Set();
  const out = [];
  for (const item of items) {
    const key = `${item.kind}:${item.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

async function execute({
  botId,
  messages,
  sessionId = null,
  // 记忆作用域独立于 Bot 对话会话；委派任务由 runTask 传入父主控 session。
  memoryScopeSessionId = null,
  // 长期记忆是用户级：委派任务沿用父请求的可信用户身份。
  userId = null,
  userText = '',
  taskId = null,
  taskType = null,
  goal = '',
  chatModel = null,
  // 阶段 6A：办公制作任务的输出计划（普通任务为 null）。
  outputPlan = null,
  // 阶段 6B：任务截止时间（epoch ms），工具/Worker/验证共用同一预算。
  deadlineAt = null,
  taskTools = null,
  budget = null,
  mode = 'direct_chat',
  signal = null,
  onToolEvent = null,
  onProgress = null,
  toolAuthorizer = null,
  onToolDenied = null,
  // 收口 C：预授权作用域（只对 failOpenEligible 工具生效）
  failOpen = null,
  // §20 第 349 步：本次运行的写入资格令牌（由 runTask 铸造，只留在内存）。
  fencingToken = null,
  // W3：任务级写入授权（只有 workspace.write 审批执行后由 runTask 传入）。
  writeAuthorization = null,
  // W5：部分结果收集器，由 runTask 持有，失败收口时仍有证据可用。
  partialCollector = null,
  runId: runIdOverride = null,
  stream = false,
  onDelta = null,
}) {
  const { config, model, credentialKey } = assertRunnable(botId, chatModel);
  const manifest = getManifest(botId);
  const toolsSupported = Boolean(model.capabilities && model.capabilities.tools === true);
  const allowedTools = allowedToolsFor(config, manifest, taskTools, botId, {
    mode,
    taskType,
    goal,
  });
  const policy = buildPolicy({ config, allowedTools, toolsSupported, budget, taskType });
  const collector = partialCollector || { toolSteps: [], evidence: [], changes: [], writes: [], webSources: [] };
  if (!Array.isArray(collector.webSources)) collector.webSources = [];
  const evidence = [];
  const changes = [];
  const artifactInputs = [];
  // Worker 生命周期已经有 runId 时复用它，保证任务、事件与结果指向同一次运行。
  const runId = runIdOverride || `run_${crypto.randomUUID()}`;
  // P2：只有委派任务接幂等账本；主控直聊没有 taskId，不产生任何账本行。
  const sideEffectGuard =
    taskId && mode === 'delegated_task'
      ? createSideEffectGuard({ agentId: botId, taskId, fencingToken })
      : null;
  let lastRound = 0;
  let progressToolCalls = 0;

  if (signal && signal.aborted) {
    throw new AgentError('cancelled', '运行已取消', 409);
  }

  let outcome;
  try {
    outcome = await getAgentRuntime().runAgentTurn({
      providerId: config.modelProfile.providerId,
      modelId: config.modelProfile.modelId,
      agentId: botId,
      messages,
      sessionId,
      memoryScopeSessionId,
      userId,
      userText,
      taskId,
      runId,
      // PR #304 二次复核：运行时按成功派发回执回查任务身份与提交产物；
      // 只读查询由任务层提供，模型不能直接构造 getTask 结果。
      getTask: id => tasks.getTask(id),
      // 阶段 6A：只把当前任务的输出计划投影给工具，模型不能跨任务读取。
      outputPlan: Array.isArray(outputPlan) ? outputPlan : null,
      deadlineAt: Number.isFinite(deadlineAt) ? deadlineAt : null,
      temperature: config.modelProfile.temperature,
      maxTokens: config.modelProfile.maxTokens,
      timeout: config.modelProfile.timeoutMs,
      policy,
      isClientGone: signal
        ? () => signal.aborted || Boolean(sideEffectGuard && sideEffectGuard.blocked())
        : sideEffectGuard
          ? () => sideEffectGuard.blocked()
          : undefined,
      abortSignal: signal,
      credentialKey,
      toolAuthorizer,
      onToolDenied,
      failOpen,
      writeAuthorization,
      sideEffect: sideEffectGuard,
      stream,
      onDelta,
      // 委派任务必须有正文结论；主控直聊不要求，避免改变普通对话行为。
      requireConclusion: mode === 'delegated_task',
      // 结构化任务类型是预算分档的权威来源：即使 goal 完全不含文件关键词，
      // 文件类任务也按对应档位运行；显式低预算仍由 policy 与 deadline 收紧。
      taskType: taskType || null,
      onRequest: ({ round }) => {
        lastRound = round;
        safeEvent(
          botId,
          'model.requested',
          {
            round,
            providerId: config.modelProfile.providerId,
            modelId: config.modelProfile.modelId,
            mode,
          },
          { taskId, runId, sessionId }
        );
        if (typeof onProgress === 'function') {
          onProgress({ round, toolCalls: progressToolCalls, phase: 'model_requested' });
        }
      },
      onToolEvent: event => {
        if (event.type === 'tool_end') {
          collector.toolSteps.push({
            name: event.name,
            ok: event.ok === true,
            summary: event.summary || '',
            ...(event.code ? { code: event.code } : {}),
            ...(event.evidence ? { evidence: event.evidence } : {}),
          });
        }
        const eventType =
          event.type === 'tool_start'
            ? 'tool.started'
            : event.ok
              ? 'tool.completed'
              : 'tool.failed';
        safeEvent(
          botId,
          eventType,
          {
            tool: event.name,
            ok: event.ok === true,
            ...(event.code ? { errorCode: event.code } : {}),
            mode,
          },
          { taskId, runId, sessionId }
        );
        if (typeof onToolEvent === 'function') {
          onToolEvent(event);
        }
      },
      onToolResult: result => {
        progressToolCalls += 1;
        // W5：并行沉淀部分结果，失败收口时不再交空壳。
        extractEvidence(result.name, result.result, collector.evidence, collector.changes);
        extractWebSources(result.name, result.result, collector.webSources);
        if (result.ok === true && result.name === 'workspace_write') {
          const writePath =
            result.result && result.result.path
              ? result.result.path
              : result.result && result.result.evidence && result.result.evidence.path;
          if (writePath) {
            collector.writes.push({
              path: String(writePath).slice(0, 200),
              backup:
                result.result && result.result.backup
                  ? String(result.result.backup).slice(0, 120)
                  : null,
            });
          }
        }
        extractEvidence(result.name, result.result, evidence, changes);
        collectArtifacts(result.name, result.result, artifactInputs, taskId);
        if (result.ok && result.name === 'memory_search') {
          safeEvent(
            botId,
            'memory.read',
            {
              resultCount: Array.isArray(result.result.results)
                ? result.result.results.length
                : 0,
              mode,
            },
            { taskId, runId, sessionId }
          );
          // §16 读到即继承：记忆检索结果没有可解析的版本化 artifact 引用，
          // 用来源标签记录（缺失来源元数据时记 unknown，绝不默认干净）。
          tasks.appendTaintLabels(taskId, memorySearchTaintLabels(result.result), {
            source: 'tool.memory_search',
          });
        }
        if (result.ok && result.name === 'memory_remember') {
          safeEvent(
            botId,
            'memory.write_proposed',
            {
              decision: result.result.decision || '',
              pending: result.result.pending === true,
              mode,
            },
            { taskId, runId, sessionId }
          );
          if (result.result.entryId || result.result.targetId) {
            safeEvent(
              botId,
              'memory.changed',
              {
                decision: result.result.decision || '',
                pending: result.result.pending === true,
                mode,
              },
              { taskId, runId, sessionId }
            );
          }
        }
        if (typeof onProgress === 'function') {
          onProgress({
            round: lastRound,
            toolCalls: progressToolCalls,
            phase: 'tool_result',
          });
        }
      },
    });
  } catch (error) {
    if (signal && signal.aborted) {
      throw new AgentError('cancelled', '运行已取消', 409);
    }
    const info = classifyError(error);
    // classifyError 返回 { code, status, error }；S7 修复：此前误读 info.kind，
    // 导致所有模型错误都退化成 model_failed，重试白名单永不命中。
    const code =
      info.code === 'timeout' ? 'model_timeout' : `model_${info.code || 'failed'}`;
    safeEvent(
      botId,
      'model.failed',
      { errorCode: code, mode },
      { taskId, runId, sessionId }
    );
    throw new AgentError(code, info.message || '模型调用失败', info.status || 502);
  }

  // 副作用结果不确定优先于取消/超时：已经发生的写操作不能因为任务超时就当没发生。
  if (sideEffectGuard && sideEffectGuard.blocked()) {
    // 代次被取代/撤销是确定性拒绝：副作用一次都没做，不能按"结果不确定"转 recovery。
    const denial = sideEffectGuard.denial;
    if (denial) {
      safeEvent(
        botId,
        'plan.fencing_denied',
        {
          errorCode: denial.code,
          heldGeneration: denial.heldGeneration,
          currentGeneration: denial.currentGeneration,
          policyVersion: denial.policyVersion,
          phase: 'side_effect',
          mode,
        },
        { taskId, runId, sessionId }
      );
      throw new AgentError(
        denial.code,
        '写入资格已失效（代次被取代或撤销），副作用已阻止执行',
        409
      );
    }
    throw new AgentError(
      sideEffectGuard.status || 'side_effect_unknown',
      '副作用结果不确定，转入 recovery 等待人工核对',
      409
    );
  }

  if (signal && signal.aborted) {
    throw new AgentError('cancelled', '运行已取消', 409);
  }

  safeEvent(
    botId,
    'model.completed',
    {
      rounds: outcome.rounds,
      stopReason: outcome.stopReason || null,
      mode,
    },
    { taskId, runId, sessionId }
  );

  return {
    rawReply: outcome.rawReply,
    toolSteps: outcome.toolSteps,
    rounds: outcome.rounds,
    stopReason: outcome.stopReason,
    toolsEnabled: toolsSupported && allowedTools.length > 0,
    evidence: dedupeById(evidence),
    changes,
    artifacts: artifactInputs,
    webSources: collector.webSources,
    requiresConfirmation: changes.some(item => item.kind === 'memory.pending'),
    model: {
      providerId: config.modelProfile.providerId,
      modelId: config.modelProfile.modelId,
    },
    // B-06：供应商真实 usage（多轮累计）；缺失时为 null，绝不估算。
    usage: outcome.usage || null,
    runId,
    // 预算可观测：委派任务是否真的按结构化 taskType 命中分档，可由任务结果回验。
    tier: outcome.tier || null,
    budget: outcome.budget || null,
  };
}

function requireText(value, label, max) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw new AgentError('invalid_message', `${label}不能为空`);
  if (text.length > max) throw new AgentError('invalid_message', `${label}过长`);
  return text;
}

function emptyReplyError(stopReason) {
  if (stopReason === 'tool_call_budget') {
    return new AgentError(
      'tool_call_budget',
      '子 Agent 工具调用预算已用尽，未能生成总结',
      502
    );
  }
  return new AgentError('empty_reply', '子 Agent 没有返回内容', 502);
}

async function chat(botId, {
  sessionId = null,
  message,
  // 可信用户身份：直接对话没有父主控会话，但仍要按用户级读长期记忆。
  userId = null,
  signal = null,
  onToolEvent = null,
  stream = false,
  onDelta = null,
} = {}) {
  const text = requireText(message, '消息', MAX_USER_MESSAGE);
  let session = sessionId ? sessions.getSession(botId, sessionId) : null;
  if (sessionId && !session) {
    throw new AgentError('agent_session_not_found', 'Bot 会话不存在', 404);
  }
  if (!session) {
    session = sessions.createSession(botId, { title: text.slice(0, 30) });
  }

  sessions.appendMessages(botId, session.id, [
    { role: 'user', content: text, createdAt: new Date().toISOString() },
  ]);
  const history = sessions.getMessages(botId, session.id) || [];
  const config = require('./config').getRuntimeConfig(botId);
  const messages = [
    { role: 'system', content: config.prompt.systemPrompt },
    ...normalizeHistory(history),
  ];

  const result = await execute({
    botId,
    messages,
    sessionId: session.id,
    userId,
    userText: text,
    mode: 'direct_chat',
    signal,
    onToolEvent,
    stream,
    onDelta,
  });

  const reply = typeof result.rawReply === 'string' ? result.rawReply.trim() : '';
  if (!reply) {
    throw emptyReplyError(result.stopReason);
  }
  const appended = sessions.appendMessages(botId, session.id, [
    {
      role: 'assistant',
      content: reply,
      createdAt: new Date().toISOString(),
      toolSteps: result.toolSteps,
    },
  ]);

  return {
    ok: true,
    botId,
    sessionId: session.id,
    session: sessions.getSession(botId, session.id),
    message: appended.messages[0],
    toolSteps: result.toolSteps,
    evidence: result.evidence,
    changes: result.changes,
    requiresConfirmation: result.requiresConfirmation,
    toolsEnabled: result.toolsEnabled,
    model: result.model,
    stopReason: result.stopReason,
    messageCount: appended.messageCount,
  };
}

// S6 / v1.3 §32.1：审批等待期间只有“资源期限耗尽”能收敛 Task，
// 审批记录保持 pending；deadlineExceeded 是唯一触发源。
// 有副作用工具时结果未知 → recovery；否则 → timed_out。
// S6b：状态收敛统一由 tasks.convergeWaitingApprovalDeadline 完成（与重启恢复同一实现），
// 这里只补 run history、租约、结果投递与事件。
function finalizeWaitingApprovalExpiry(task, outcome) {
  const { status, errorCode, result, finishedAt, runId } = outcome;
  tasks.recordRunFinish(task.taskId, {
    runId,
    status,
    errorCode,
    finishedAt,
    usage: (result && result.usage) || null,
  });
  tasks.releaseLease(task.taskId);
  resultDelivery.deliverTaskOutcome(task.taskId, { status, result, errorCode });
  safeEvent(
    task.botId,
    status === 'recovery' ? 'task.uncertain' : 'task.timed_out',
    { status, errorCode, phase: 'waiting_approval' },
    { taskId: task.taskId, runId, sessionId: task.sessionId }
  );
}

function convergeExpiredWaitingApproval(task, runId) {
  const outcome = tasks.convergeWaitingApprovalDeadline(task.taskId);
  if (!outcome) return;
  finalizeWaitingApprovalExpiry(task, { ...outcome, runId: runId || outcome.runId });
}

// P4-2：deadline 在审校等待期间触发时，任务仍是 running；这里按与
// waiting_approval 相同的口径收敛，避免 finally 只放租约不迁状态造成永久 running。
function convergeDeadlineRunningTask(task, { runId = null, sideEffects = false } = {}) {
  const latest = tasks.getRawTask(task && task.taskId);
  if (!latest || latest.status !== 'running' || tasks.isTerminalStatus(latest.status)) return null;
  const status = sideEffects ? 'recovery' : 'timed_out';
  const errorCode = 'task_deadline_exceeded';
  const finishedAt = nowIso();
  const result = {
    status,
    errorCode,
    finishedAt,
    phase: 'review_wait',
    summary: sideEffects
      ? '资源期限已到，且本轮可能产生副作用，转人工核对'
      : '资源期限已到，任务收敛为超时',
  };
  tasks.transitionTask(latest.taskId, {
    to: status,
    completedAt: finishedAt,
    errorCode,
    result,
  });
  tasks.recordRunFinish(latest.taskId, {
    runId,
    status,
    errorCode,
    finishedAt,
    usage: null,
  });
  tasks.releaseLease(latest.taskId);
  resultDelivery.deliverTaskOutcome(latest.taskId, { status, result, errorCode });
  safeEvent(
    latest.botId,
    status === 'recovery' ? 'task.uncertain' : 'task.timed_out',
    { status, errorCode, phase: 'review_wait' },
    { taskId: latest.taskId, runId, sessionId: latest.sessionId }
  );
  return status;
}

// S6b：计时器到期回调。任务已离开 waiting_approval 时直接跳过，避免误收敛。
function handleWaitingApprovalExpiry(taskId) {
  const task = tasks.getRawTask(taskId);
  if (!task || task.status !== 'waiting_approval') return;
  convergeExpiredWaitingApproval(task, task.runId || null);
}

approvalDeadline.setExpireHandler(handleWaitingApprovalExpiry);

async function runTask(taskId, { resumeFromApproval = false } = {}) {
  const task = tasks.getRawTask(taskId);
  if (!task) return;
  // waiting_approval 是暂停态，不是终态；由 approvals.execute/reject 收尾。
  if (tasks.isTerminalStatus(task.status) || task.status === 'waiting_approval') return;
  // W3：审批执行已把任务迁到 running；这里跳过 accepted/running 的重复迁移，
  // 但仍走租约、预算、fencing 与完整工具链。
  const alreadyRunning = resumeFromApproval && task.status === 'running';
  // Phase 1 交付物 2：依赖未就绪不在执行侧启动。
  // 判定复用 dependencies.isReady（与 tasks.nextQueuedTask 是同一实现），
  // 这里只是防「取队后依赖态变化」的二次确认，未就绪立即回队列。
  if (!dependencies.isReady(task, tasks.rawTasksById())) return;

  const controller = new AbortController();
  activeRuns.set(task.taskId, controller);
  const runId = `run_${crypto.randomUUID()}`;
  let deadlineExceeded = false;
  let leaseLost = false;
  // 代次被取代/撤销：本实例不再拥有任务，不再改写它的状态与租约。
  let authorityLost = false;
  let deadlineTimer = null;
  let heartbeatTimer = null;
  // W5：即使 execute() 在中途抛错，这些由工具事件/结果回调沉淀的证据也能收口。
  const partial = { toolSteps: [], evidence: [], changes: [], writes: [] };

  const recordCheckpoint = ({ round = 0, toolCalls = 0, phase = 'progress' } = {}) => {
    const checkpoint = {
      round: Number.isInteger(round) ? round : 0,
      toolCalls: Number.isInteger(toolCalls) ? toolCalls : 0,
      phase: String(phase || 'progress').slice(0, 40),
      at: nowIso(),
    };
    try {
      tasks.recordCheckpoint(task.taskId, checkpoint);
    } catch (_) {
      // checkpoint 落盘失败不中止执行；事件仍提供可追溯信号。
    }
    safeEvent(
      task.botId,
      'worker.checkpoint',
      {
        status: 'running',
        rounds: checkpoint.round,
        toolCalls: checkpoint.toolCalls,
        phase: checkpoint.phase,
      },
      { taskId: task.taskId, runId, sessionId: task.sessionId }
    );
  };

  // S7：retrying 任务退避到期后直接启动 attempt（retrying → running），
  // 不再经 queued/accepted 中转。
  const retryAttempt = task.status === 'retrying';

  // B-06：本次 attempt 的 Token 预留。reserve 在 execute 之前一次性占用剩余额度，
  // 结束后按真实 usage 结算并回冲差额；失败/取消/未拿到 usage 时释放。
  let reservation = null;
  const settleReservation = usage => {
    if (!reservation || reservation.settled) return;
    const total =
      usage && Number.isFinite(usage.total_tokens) && usage.total_tokens > 0
        ? Math.floor(usage.total_tokens)
        : 0;
    reservation.settled = true;
    tasks.settleTaskBudget(task.taskId, {
      reserved: reservation.amount,
      actual: total,
    });
  };
  const releaseReservation = () => {
    if (!reservation || reservation.settled) return;
    reservation.settled = true;
    try {
      tasks.releaseTaskBudget(task.taskId, { amount: reservation.amount });
    } catch (_) {
      // 释放失败由下一次 reserve 的账本校验兜底，不能影响任务终态。
    }
  };

  try {
    // ---- accept ----
    // 先拿租约：已有其他存活 Worker 持有时不执行；租约在手才进入 accepted。
    tasks.acquireLease(task.taskId, {
      ownerId: WORKER_OWNER_ID,
      ttlMs: LEASE_TTL_MS,
    });
    // §20 第 349 步：本次运行的写入资格在这里铸造，之后只留在内存里。
    // 租约易主或计划迁移后的新运行会铸出更高代次，旧 Worker 手里的旧令牌随即失效。
    // 刻意不让 Worker 重新读盘"领当前令牌"——那等于让旧 Worker 自己给自己续资格。
    const fencingToken = fencing.issue({
      taskId: task.taskId,
      planId: task.planId || null,
      planVersion: task.planVersion === undefined ? null : task.planVersion,
      runId,
    });
    safeEvent(
      task.botId,
      'plan.fencing_issued',
      {
        generation: fencingToken.generation,
        planId: fencingToken.planId,
        planVersion: fencingToken.planVersion,
        policyVersion: fencingToken.policyVersion,
      },
      { taskId: task.taskId, runId, sessionId: task.sessionId }
    );
    tasks.recordRunStart(task.taskId, {
      runId,
      attempt: (Number.isInteger(task.attempts) ? task.attempts : 0) + 1,
      startedAt: nowIso(),
    });
    if (retryAttempt) {
      // 重试启动前最后一次确认：期间被取消/已离开 retrying 则不再执行。
      const due = tasks.getRawTask(task.taskId);
      if (
        !due ||
        tasks.isTerminalStatus(due.status) ||
        due.status !== 'retrying' ||
        due.cancelRequested
      ) {
        return;
      }
    } else if (!alreadyRunning) {
      tasks.transitionTask(task.taskId, {
        to: 'accepted',
        runId,
        runStartedAt: nowIso(),
        heartbeatAt: nowIso(),
        checkpoint: null,
      });
      safeEvent(
        task.botId,
        'task.accepted',
        { status: 'accepted', taskType: task.taskType },
        { taskId: task.taskId, runId, sessionId: task.sessionId }
      );

      const afterAccept = tasks.getRawTask(task.taskId);
      if (
        !afterAccept ||
        tasks.isTerminalStatus(afterAccept.status) ||
        afterAccept.status === 'waiting_approval' ||
        afterAccept.cancelRequested
      ) {
        return;
      }
    }

    // ---- Worker 会话：缺失时补建，归属检查 + 生命周期 ----
    let workerSessionId = task.sessionId;
    if (!workerSessionId) {
      const created = sessions.createSession(task.botId, {
        title: String(task.goal || '').slice(0, 30),
        scope: 'worker',
      });
      workerSessionId = created.id;
      tasks.updateTask(task.taskId, {
        workerSessionId,
        sessionId: workerSessionId,
      });
      task.workerSessionId = workerSessionId;
      task.sessionId = workerSessionId;
    }
    const workerSession = sessions.getSession(task.botId, workerSessionId);
    if (!workerSession) {
      throw new AgentError('worker_session_missing', 'Worker 会话不存在', 409);
    }
    // 归属检查：已在运行的 Worker 保留自己的会话；已终态任务的会话允许
    // 顺序复用，避免 API 调用方传回旧会话时永久不可用。
    let allowTakeover = false;
    if (workerSession.owner && workerSession.owner.taskId !== task.taskId) {
      const ownerTask = tasks.getTask(workerSession.owner.taskId);
      allowTakeover = Boolean(ownerTask && tasks.isTerminalStatus(ownerTask.status));
    }
    // 隔离边界：归属判定与 owner 绑定统一走 worker-scope（拒绝码仍是
    // worker_session_owner_mismatch），运行时不再手工 attachOwner。
    workerScope.openWorkerScope({
      botId: task.botId,
      taskId: task.taskId,
      sessionId: workerSessionId,
      runId,
      allowTakeover,
    });
    sessions.markRunning(task.botId, workerSessionId, runId);

    // ---- start ----
    const runningSince = Date.now();
    if (!alreadyRunning) {
      tasks.transitionTask(task.taskId, {
        to: 'running',
        startedAt: new Date(runningSince).toISOString(),
        retryAt: null,
      });
    }
    // P5 注入点：任务已进入 running，回合还没开始。
    crashHook.hold('task.after-running');
    safeEvent(
      task.botId,
      'task.started',
      { status: 'running', taskType: task.taskType },
      { taskId: task.taskId, runId, sessionId: task.sessionId }
    );

    heartbeatTimer = setInterval(() => {
      try {
        tasks.renewLease(task.taskId, {
          ownerId: WORKER_OWNER_ID,
          ttlMs: LEASE_TTL_MS,
        });
        tasks.updateTask(task.taskId, { heartbeatAt: nowIso() });
      } catch (error) {
        if (error && error.code === 'task_lease_lost') {
          leaseLost = true;
          if (heartbeatTimer) clearInterval(heartbeatTimer);
          heartbeatTimer = null;
          controller.abort();
          return;
        }
        // 其他心跳写入失败只影响可观测性，不中止执行。
      }
      safeEvent(
        task.botId,
        'worker.heartbeat',
        { status: 'running' },
        { taskId: task.taskId, runId, sessionId: task.sessionId }
      );
    }, HEARTBEAT_MS);
    if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();

    // deadlineMs 此前只被存储与校验，运行时不执行，任务可以无限跑。
    // 这里在任务真正开始执行时起算截止时间：到期中止本次运行，
    // 并把任务收敛成 timed_out（而不是被误判成用户取消）。
    const deadlineMs =
      Number.isInteger(task.deadlineMs) && task.deadlineMs > 0 ? task.deadlineMs : null;
    // 阶段 6B：把同一个截止时间传给工具层（含排队、Worker 与验证）。
    const taskDeadlineAt = deadlineMs ? runningSince + deadlineMs : null;
    if (deadlineMs) {
      const remaining = Math.max(0, deadlineMs - (Date.now() - runningSince));
      deadlineTimer = setTimeout(() => {
        deadlineExceeded = true;
        controller.abort();
      }, remaining);
      if (typeof deadlineTimer.unref === 'function') deadlineTimer.unref();
    }

    // ---- execute：只投影任务所需的摘要/引用/授权数据 ----
    // FM-2 交接上下文丢失（§17）：委派方声明了必需约束（requiredContextKeys）
    // 而 context/contextRef 都承载不了时，阻断执行——Worker 不启动、模型零调用，
    // 任务按 disposition 走 recovery；缺失键能从 contextRef 已验证产物重建时
    // 放行并留 handoff.context_rebuilt 审计。
    const handoff = validateHandoff({
      task,
      resolveContextRef: ref => artifactStore.readContent(String(ref)),
    });
    if (!handoff.ok) {
      throw new AgentError(
        'handoff_context_missing',
        `必需约束未传递（§17 FM-2）：${handoff.missing.join(',')}`,
        409,
        {
          requiredKeys: handoff.requiredKeys.join(','),
          missingKeys: handoff.missing.join(','),
        }
      );
    }
    if (handoff.rebuilt) {
      safeEvent(
        task.botId,
        'handoff.context_rebuilt',
        {
          rebuilt: true,
          rebuiltFrom: handoff.rebuiltFrom,
          requiredKeys: handoff.requiredKeys.join(','),
        },
        { taskId: task.taskId, runId, sessionId: task.sessionId || null }
      );
    }
    const config = require('./config').getRuntimeConfig(task.botId);
    // FM-2：从已验证引用重建出的约束必须真的进入 Worker 上下文，否则「重建放行」
    // 只是放行、模型仍看不到约束值。这里只改本次投影用的一份副本，不回写任务记录
    //（原 context 保持原样，审计以 handoff.context_rebuilt 为准）。
    const projectionTask = handoff.rebuilt
      ? { ...task, context: JSON.stringify(handoff.rebuiltObject) }
      : task;
    const projection = projectWorkerContext({
      task: projectionTask,
      systemPrompt: config.prompt.systemPrompt,
    });
    const toolMeta = {};
    for (const item of getAgentRuntime().listToolMetadata()) {
      if (item && item.name) toolMeta[item.name] = item;
    }

    // P5-E（§13）：七因子风险评估。等级只由服务端信号计算（工具风险标签、
    // 任务类型、来源污点），Agent 没有任何自报等级的输入口（不得自行降级）。
    // 结果落 risk.assessed 审计。runtime 只对**工具级 R3**（声明了 high_risk
    // 风险标签的工具）只升不降地打开独立审校；任务类型驱动的 R3（如
    // action.execute）的强制审校属于验证强度分发，接入点在 autonomy-policy
    //（Phase 4 受控开关，默认关闭）——在 runtime 无条件打开会把一整类任务
    // 悄悄改道转人工，那是 Owner 决策，不是本轮权限。
    const liveTaskForRisk = tasks.getRawTask(task.taskId) || task;
    const toolRiskLabels = (Array.isArray(task.allowedTools) ? task.allowedTools : []).map(
      name => (toolMeta[name] && toolMeta[name].risk) || 'unknown'
    );
    const riskAssessment = riskPolicy.assessRisk({
      highRiskTaskType: HIGH_RISK_TASK_TYPES.has(task.taskType),
      taskType: task.taskType,
      toolRisks: toolRiskLabels,
      taintLabels: artifactStore.readTaintLabels(liveTaskForRisk),
    });
    // 只认工具标签里显式的 high_risk；任务类型驱动的 R3（action.execute 等）
    // 不在 runtime 抬审校（理由见上）。
    // W3：写入已由人工 workspace.write 审批授权时，审批本身就是高风险门；
    // 不再二次抬独立审校，否则每个已批准写入都要再等一个 reviewer 任务，
    // 60s deadline 内很容易被误判成 recovery。确定性验证仍然保留。
    const reviewRaised =
      toolRiskLabels.includes('high_risk') &&
      task.requiresReview !== true &&
      task.writeApproved !== true;
    if (reviewRaised) {
      tasks.updateTask(task.taskId, { requiresReview: true });
    }
    safeEvent(
      task.botId,
      'risk.assessed',
      {
        level: riskAssessment.level,
        escalated: riskAssessment.escalated,
        requiresReviewRaised: reviewRaised,
        policyVersion: riskAssessment.policyVersion,
        missingKeys: riskAssessment.missingFactors.join(','),
      },
      { taskId: task.taskId, runId, sessionId: task.sessionId || null }
    );
    const authorizer = createToolAuthorizer({
      allowedTools: task.allowedTools,
      // §16：每次工具调用前重新读取任务的来源链与污点（跨 Agent 读取可能在
      // 运行中追加；只在规划时快照会漏掉这些继承）。
      getTaintState: () => {
        const live = tasks.getRawTask(task.taskId) || task;
        return {
          provenanceRefs: Array.isArray(live.provenanceRefs) ? live.provenanceRefs : [],
          taintLabels: Array.isArray(live.taintLabels) ? live.taintLabels : ['unknown'],
        };
      },
      toolMeta,
      onDecision: decision => {
        safeEvent(
          task.botId,
          'tool.policy_decision',
          {
            tool: decision.tool,
            decision: decision.decision,
            ruleId: decision.ruleId,
            policyVersion: decision.policyVersion,
            mode: 'delegated_task',
          },
          { taskId: task.taskId, runId, sessionId: task.sessionId || null }
        );
      },
    });
    recordCheckpoint({ round: 0, toolCalls: 0, phase: 'started' });

    // B-06：执行前原子预留。按 Task 剩余上限全额预留（预估不精确，结算时回冲），
    // 无上限/额度耗尽一律 budget_exceeded 且 retryable=false。
    const budgetSnapshot = tasks.getTaskBudgetSnapshot(task.taskId);
    const budgetLimit = budgetSnapshot ? budgetSnapshot.limit : null;
    const budgetRemaining = budgetSnapshot ? budgetSnapshot.remaining : null;
    if (budgetLimit === null || budgetRemaining === null || budgetRemaining <= 0) {
      throw budgetExceededError({
        taskId: task.taskId,
        scope: 'task',
        required: 1,
        remaining: budgetRemaining === null ? 0 : Math.max(0, budgetRemaining),
        runId: task.budgetRunId || null,
        causeRef: budgetLimit === null ? 'budget_not_configured' : 'budget_exhausted',
      });
    }
    tasks.reserveTaskBudget(task.taskId, { amount: budgetRemaining });
    reservation = { amount: budgetRemaining, settled: false };

    // 办公交付任务在系统消息里再次明确交付边界：已有安装的 agents.json
    // 会保留旧 prompt，不能只依赖 manifest 默认提示。这里每次都注入，
    // 防止执行器用 workspace_write 写文本/二进制文件冒充办公交付。
    const taskMessages = projection.messages.slice();
    if (task.taskType === 'office.file.generate') {
      const guardMessage = {
        role: 'system',
        content:
          '本任务是办公文件交付：必须调用 office_generate 生成真实文件，不能只用文本回复。' +
          '禁止用 workspace_write 写 .pdf/.docx/.xlsx/.pptx，或用文本文件冒充办公交付。' +
          'office_generate 不可用或被拒绝时，如实说明无法生成，不得改交其它格式冒充。',
      };
      if (taskMessages[0] && taskMessages[0].role === 'system') {
        taskMessages.splice(1, 0, guardMessage);
      } else {
        taskMessages.unshift(guardMessage);
      }
    }

    const result = await execute({
      botId: task.botId,
      messages: taskMessages,
      sessionId: task.sessionId,
      // 委派任务：Bot 会话只承载执行轨迹，记忆读写归属父主控会话。
      memoryScopeSessionId: projection.memoryScopeSessionId,
      userId: projection.userId,
      // 写入接地优先使用主控用户原话；旧任务或直接任务才回落到 goal。
      userText: projection.userText,
      taskId: task.taskId,
      taskType: task.taskType,
      goal: task.goal,
      chatModel: task.chatModel || null,
      // 阶段 6A：任务计划随执行上下文下发给工具；旧任务没有计划时为 null。
      outputPlan: Array.isArray(task.outputPlan) ? task.outputPlan : null,
      deadlineAt: taskDeadlineAt,
      taskTools: task.allowedTools,
      runId,
      // 路由层冻结的 Fast/Slow 预算随任务落库，执行时不再读当前配置。
      budget: task.budget || null,
      mode: 'delegated_task',
      signal: controller.signal,
      toolAuthorizer: authorizer,
      fencingToken,
      // W3：只有审批执行路径写入 writeApproved=true；未授权任务在工具层
      // 仍会收到 confirmation_required，不会因为任务有 workspace_write 就放行。
      partialCollector: partial,
      writeAuthorization:
        task.writeApproved === true
          ? {
              approved: true,
              taskId: task.taskId,
              approvalId: task.writeApprovalId || null,
              scope: task.writeApprovalScope || null,
              // P2：审批冻结的工具集合；老任务缺该字段 → null → 运行层按「仅 workspace_write」处理。
              tools: Array.isArray(task.writeApprovalTools) ? task.writeApprovalTools : null,
            }
          : null,
      // 作用域取自任务记录（planId/planVersion 是创建时冻结的），
      // 老任务缺这两个字段时如实传 null——判定侧会拒绝而不是当成"无计划继续跑"。
      failOpen: {
        taskId: task.taskId,
        runId,
        planId: task.planId || null,
        planVersion: task.planVersion === undefined ? null : task.planVersion,
        targetScope: `task:${task.taskId}`,
        subject: projection.userId || null,
        environment: process.env.BLUEBIRD_ENV || 'dev',
        resource: `bot:${task.botId}`,
        operation: 'execute',
      },
      onToolDenied: ({ name, code, detail, ruleId, policyVersion }) => {
        safeEvent(
          task.botId,
          'tool.denied',
          {
            tool: name,
            errorCode: code,
            detail: detail || null,
            ruleId: ruleId || null,
            policyVersion: policyVersion || null,
            mode: 'delegated_task',
          },
          { taskId: task.taskId, runId, sessionId: task.sessionId }
        );
      },
      onProgress: recordCheckpoint,
    });

    // B-06：结算本次预留。真实 usage 缺失时按 0 结算（相当于全额回冲），
    // 不拿字符数估算冒充 token；该限制已在用例注释中如实标注。
    settleReservation(result && result.usage);

    const latest = tasks.getRawTask(task.taskId);
    if (!latest || tasks.isTerminalStatus(latest.status) || latest.cancelRequested) {
      return;
    }
    if (latest.status === 'waiting_approval') {
      // 审批在模型执行期间创建：保留等待态，不覆盖为 completed。
      // 但若资源期限已耗尽，按不变量只收敛 Task，审批记录保持 pending。
      if (deadlineExceeded) convergeExpiredWaitingApproval(latest, runId);
      return;
    }

    const summary = typeof result.rawReply === 'string' ? result.rawReply.trim() : '';
    if (!summary) {
      throw emptyReplyError(result.stopReason);
    }
    // 跑满轮次后只拿到工具回执（如"已读取 912 字节"）不是结论。
    // 补轮仍拿不到正文时按失败收口，绝不把任务标成 completed。
    if (result.conclusionFallback === true) {
      throw new AgentError(
        'missing_final_conclusion',
        '只有工具回执、没有正文结论，不允许标记 completed',
        409
      );
    }

    // §20 第 349 步：模型执行期间可能已换代（计划迁移 / 租约易主后新运行启动）。
    // 产物落盘前再判一次资格，过期即拒绝，一个产物都不落。
    assertWriteAuthority({ task, token: fencingToken, runId, phase: 'artifact_persist' });

    // ③ §11 第 1 步：先把产物落盘并拿到 artifactRef（含 version），
    // 再在第 2/3 步把引用与状态一起提交。落盘失败会抛 artifact_*，由 catch 转 retry/recovery。
    // 产物来源：工具产出的持久对象（如记忆写入）+ 本次最终回复本身（message）。
    const produced = Array.isArray(result.artifacts) ? result.artifacts.slice() : [];
    produced.push({ kind: 'message', content: { text: summary } });

    // 阶段 5B P1：派发时声明的交付契约在此硬闸。
    // 只认已经准备好的产物候选，不读模型回复、不根据 allowedTools 推断——
    // 「我生成好了」这类文本没有任何证明力。
    const required = Array.isArray(task.expectedDeliverables)
      ? task.expectedDeliverables
      : [];
    if (required.length) {
      const missing = required.filter(kind => !produced.some(item => item && item.kind === kind && item.content));
      if (missing.length) {
        throw new AgentError(
          'office_delivery_missing',
          '任务缺少必需的交付产物，不能标记为完成',
          409,
          { expectedDeliverables: required, missingDeliverables: missing }
        );
      }
    }

    // 阶段 5B：交付文件在落盘前重新核对可读性（清单点名的每个字节必须还在，
    // 长度与哈希一致）。校验失败不进入 completed：宁可走既有重试/恢复，
    // 也不交一份「任务成功但文件打不开」的结果。
    const requiredOfficeFormats =
      task.taskType === 'office.file.generate' && !task.outputPlan?.length
        ? detectDeliveryIntent(task.parentUserText).officeFormats
        : [];
    for (const item of produced) {
      if (!item || item.kind !== officeService.KIND) continue;
      try {
        await officeService.verifyBundleDeep(item.content);
      } catch (error) {
        throw new AgentError(
          'office_bundle_unavailable',
          '交付文件在提交前不可读，本次不标记完成',
          409,
          { reason: (error && error.code) || 'unreadable' }
        );
      }
      const fileFormats = item.content.files.map(file => file.format);
      const coverage = checkOfficeFormats(requiredOfficeFormats, fileFormats);
      if (!coverage.ok) {
        throw new AgentError('office_format_mismatch', '生成的文件缺少用户要求的格式', 409, {
          missingFormats: coverage.missing,
          actualFormats: fileFormats,
        });
      }
      // 阶段 6A：任务带输出计划时，清单必须与计划逐项匹配（名称/格式/数量）。
      // 工具准备阶段已核对一次；这里是提交前的第二道闸，防止计划在运行中被绕过。
      if (Array.isArray(task.outputPlan) && task.outputPlan.length) {
        try {
          officePlan.assertManifestMatchesPlan(task.outputPlan, item.content.files);
        } catch (error) {
          throw new AgentError(
            'office_output_mismatch',
            '交付文件与制作计划不一致，本次不标记完成',
            409,
            (error && error.details) || null
          );
        }
      }
    }

    const artifactRefs = artifactCommit.persistTaskArtifacts({
      taskId: task.taskId,
      runId: result.runId || runId,
      artifacts: produced,
      // §16：任务级上游引用随产物落盘；缺字段的旧任务按空数组处理（不伪造来源）。
      provenanceRefs: Array.isArray(task.provenanceRefs) ? task.provenanceRefs : [],
    });

    // §27：产物生成即按生产者声明落到 declared（唯一写入者仍是 Verification Engine，
    // 这里只是 Engine 路径的第一档；Producer 无法自行越过该档）。
    verificationLoop.applyArtifactTrustLevel({
      refs: artifactRefs,
      level: 'declared',
      reason: 'producer_declared',
      taskId: task.taskId,
      runId: result.runId || runId,
    });

    const finalResult = normalizeWorkerResult({
      status: 'completed',
      summary,
      artifacts: artifactRefs,
      toolSteps: result.toolSteps,
      evidence: result.evidence,
      changes: result.changes,
      requiresConfirmation: result.requiresConfirmation === true,
      rounds: result.rounds,
      stopReason: result.stopReason,
      model: result.model,
      usage: result.usage,
      runId: result.runId || runId,
      finishedAt: nowIso(),
    });

    // Phase 3 第 1 项：进入 completed 前先过确定性验证（不依赖模型的机械校验）。
    // 校验失败不得进入 completed；错误码直接落到任务 errorCode。
    const verification = verificationLoop.verifyDeterministic({
      taskId: task.taskId,
      result: finalResult,
    });

    // §27：确定性校验全过才升到 evidence_checked；未过则保持/降回 declared 并记原因。
    // 未触发审校（requiresReview=false）时最高只到这一档，绝不跳到 independently_verified。
    verificationLoop.applyArtifactTrustLevel({
      refs: artifactRefs,
      level: verification.ok ? 'evidence_checked' : 'declared',
      reason: verification.ok ? 'deterministic_passed' : verification.errorCode || 'verification_failed',
      taskId: task.taskId,
      runId: result.runId || runId,
    });

    const current = tasks.getRawTask(task.taskId);
    if (!current) return;

    const primary = verificationLoop.primaryArtifactRef(finalResult);
    let review = null;
    if (current.requiresReview === true) {
      // 独立审校：必须是一个独立任务（不同 taskId + 独立 worker 作用域），
      // 由既有 orchestrator 路由到 reviewer；绝不在本任务内自查自批。
      if (!primary) {
        review = {
          decision: 'needs_human',
          valid: false,
          code: 'review_artifact_missing',
          evidence: [],
          reviewTaskId: null,
        };
      } else {
        let opened = null;
        try {
          opened = verificationLoop.openReview({
            producerTaskId: task.taskId,
            artifactRef: primary,
            runId,
          });
        } catch (error) {
          // 无法建立独立审校：按"审校不可用"保守处理，绝不当作通过。
          safeEvent(
            task.botId,
            'verification.verdict',
            {
              verdict: 'needs_human',
              producerTaskId: task.taskId,
              deterministicOk: verification.ok,
              errorCode: (error && error.code) || 'verification_review_unavailable',
              mode: 'review',
            },
            { taskId: task.taskId, runId, sessionId: task.sessionId }
          );
          review = {
            decision: 'needs_human',
            valid: false,
            // FM-5（§17）：保留真实短码（如 verification_review_not_independent），
            // 让同源偏差经 resolveConflict → resolution.errorCode 进入统一命名与
            // 处置路由（classifyFailureMode → verification_source_bias），
            // 而不是被泛化成 review_unavailable 丢掉分类依据。
            code: (error && error.code) || 'review_unavailable',
            evidence: [],
            reviewTaskId: null,
          };
        }
        if (opened) {
          // 审校任务由 orchestrator → router 创建时已入队，这里只等待其终态，
          // 不重复执行（避免与队列调度并发跑同一任务）。
          review = verificationLoop.parseVerdict(
            await waitForReviewTask(opened.reviewTaskId, REVIEW_WAIT_MS)
          );
        }
      }

      // 审校期间任务可能已取消/被审批冻结/超时收敛：以当前状态为准。
      const afterReview = tasks.getRawTask(task.taskId);
      if (deadlineExceeded && afterReview && afterReview.status === 'running') {
        convergeDeadlineRunningTask(afterReview, {
          runId,
          sideEffects: partial.writes.length > 0,
        });
        return;
      }
      if (
        !afterReview ||
        tasks.isTerminalStatus(afterReview.status) ||
        afterReview.cancelRequested ||
        afterReview.status === 'waiting_approval'
      ) {
        return;
      }

      const resolution = verificationLoop.planGate({
        deterministic: verification,
        review,
        task: afterReview,
      });
      verificationLoop.auditResolution({
        producerTask: afterReview,
        deterministic: verification,
        review,
        resolution,
        runId,
      });

      if (resolution.action === 'approval') {
        // 冲突 / 高风险审校不通过 / 审校无法给出结论：默认保守（不通过 + 标 conflict），
        // 停在审批节点等人工；审批超时只标 overdue，绝不解释为通过。
        // §28：冲突先落 ConflictRecord，再进入人工审批，保证裁决前就有可复读的记录。
        if (resolution.outcome === 'conflict') {
          conflictRecord.persist(
            conflictRecord.createRecord({
              subjectKey: `${afterReview.taskId}:${primary && primary.id ? primary.id : 'verification'}`,
              candidateRefs: primary && primary.id ? [String(primary.id)] : [],
              conflictType: 'factual',
              evidenceRefs: [
                `deterministic:${verification.errorCode || 'pass'}`,
                `review:${review && review.decision ? review.decision : 'needs_human'}`,
              ],
              resolutionStatus: 'open',
              rationale: resolution.errorCode || 'verification_conflict',
              taskId: afterReview.taskId,
              runId,
            })
          );
        }
        // §27：任一验证失败不得保留高一档，降回 declared 并记录原因。
        verificationLoop.applyArtifactTrustLevel({
          refs: artifactRefs,
          level: 'declared',
          reason: resolution.errorCode || 'verification_conflict',
          taskId: task.taskId,
          runId,
        });
        verificationLoop.invalidateArtifactRefs(finalResult, {
          reason: resolution.errorCode || 'verification_conflict',
        });
        verificationLoop.requestHumanApproval({
          producerTask: afterReview,
          artifactRef: primary,
          resolution,
          deterministic: verification,
          review,
          runId,
        });
        return;
      }
      if (resolution.action === 'reject') {
        verificationLoop.applyArtifactTrustLevel({
          refs: artifactRefs,
          level: 'declared',
          reason: resolution.errorCode || 'review_rejected',
          taskId: task.taskId,
          runId,
        });
        verificationLoop.invalidateArtifactRefs(finalResult, {
          reason: resolution.errorCode || 'review_rejected',
        });
        safeEvent(
          task.botId,
          'verification.rejected',
          {
            status: 'failed',
            errorCode: resolution.errorCode,
            checkCode: verification.errorCode || '',
            deterministicOk: verification.ok,
            verdict: review && review.decision ? review.decision : 'needs_human',
            mode: 'verification',
          },
          { taskId: task.taskId, runId, sessionId: task.sessionId }
        );
        throw new AgentError(
          resolution.errorCode || 'review_rejected',
          '独立审校与机械校验一致判定不通过',
          409
        );
      }
      // action === complete：两边一致通过，继续进入 completed。
    } else if (!verification.ok) {
      verificationLoop.applyArtifactTrustLevel({
        refs: artifactRefs,
        level: 'declared',
        reason: verification.errorCode,
        taskId: task.taskId,
        runId,
      });
      verificationLoop.invalidateArtifactRefs(finalResult, {
        reason: verification.errorCode,
      });
      safeEvent(
        task.botId,
        'verification.rejected',
        {
          status: 'failed',
          errorCode: verification.errorCode,
          checkCode: verification.errorCode,
          deterministicOk: false,
          mode: 'verification',
        },
        { taskId: task.taskId, runId, sessionId: task.sessionId }
      );
      throw new AgentError(
        verification.errorCode || verificationLoop.VERIFY_CODES.structure,
        '确定性验证未通过，不得进入 completed',
        409
      );
    }

    // §27：只有"独立审校任务（非同一任务自审）通过"才允许 primary 产物到
    // independently_verified；requiresReview=false 的路径永远停在上面的 evidence_checked。
    if (current.requiresReview === true && review && review.decision === 'pass' && primary) {
      verificationLoop.applyArtifactTrustLevel({
        refs: [primary],
        level: 'independently_verified',
        reason: 'independent_review_passed',
        taskId: task.taskId,
        runId,
        evidenceRefs: (review.evidence || []).map(item => item && item.id).filter(Boolean),
        scope: review.reviewTaskId ? `independent-review:${review.reviewTaskId}` : 'independent-review',
      });
    }

    // §11 第 2/3 步：进入 completed 前，任务记录已持有产物引用；校验门禁在
    // transitionTask 内执行，状态与 result 同一次落盘（stateVersion 同一次 +1）。
    // 独立审校可能等了数十秒，期间同样可能换代，因此提交前再判一次；
    // 此时被拒会留下 pending-commit 产物，由既有 scanPendingCommits 收敛（不新增恢复路径）。
    // P5-C2 发布门：计划声明 publishGate 且命中本任务 → 交付先过审批。任务停在
    // waiting_approval（复用既有审批语义，不新造状态）；产物留在 pending-commit，
    // 由审批执行（deliverOnApproval）统一收口；拒绝/超时走既有取消路径——交付
    // 永不发生（fail-closed）。raise 失败不阻断交付门（走正常 completed）由
    // 调用方显式 fail-safe：此处让错误进 catch，按普通失败收口，不静默放行。
    const publishGate = require('./publish-gate');
    if (publishGate.gateForTask(task)) {
      publishGate.requestPublishApproval({ task, finalResult, runId });
      return;
    }
    assertWriteAuthority({ task, token: fencingToken, runId, phase: 'result_commit' });
    artifactCommit.completeTask(task.taskId, {
      completedAt: finalResult.finishedAt,
      result: finalResult,
    });
    tasks.recordRunFinish(task.taskId, {
      runId,
      status: 'completed',
      finishedAt: finalResult.finishedAt,
      usage: finalResult.usage || null,
    });
    recordWorkerOutcome(task.botId, true, null);
    tasks.releaseLease(task.taskId);
    safeEvent(
      task.botId,
      'task.completed',
      {
        status: 'completed',
        rounds: result.rounds,
        toolCalls: result.toolSteps.length,
        stopReason: result.stopReason || null,
      },
      { taskId: task.taskId, runId, sessionId: task.sessionId }
    );
    resultDelivery.deliverTaskOutcome(task, {
      status: 'completed',
      result: finalResult,
    });
    // 轮 3（Orchestrator）：成功收口也进编排引擎（产物显式共享给直接下游 +
    // 全节点终态后归约）——与 catch 内失败收口同一入口，fail-safe。
    if (task.planId && String(task.planId).startsWith('plan_pc_')) {
      try {
        orchestrationEngine
          .onPlanTaskSettled({ taskId: task.taskId, status: 'completed' })
          .catch(error =>
            console.warn(
              `[orchestration] hook error: ${(error && error.code) || (error && error.message) || 'unknown'}`
            )
          );
      } catch (_) {
        // 引擎不可用不影响任务收口。
      }
    }
  } catch (error) {
    const latest = tasks.getRawTask(task.taskId);
    if (!latest || tasks.isTerminalStatus(latest.status)) return;
    if (latest.status === 'waiting_approval') {
      // 同上：只有 deadline 触发的收敛，审批 SLA/取消都不改写 Task 终态。
      if (deadlineExceeded) convergeExpiredWaitingApproval(latest, runId);
      return;
    }

    // 租约已被其他 Worker 持有：本实例不执行，稍后再试，不改变任务状态。
    if (error && error.code === 'task_lease_held') {
      try {
        tasks.updateTask(task.taskId, {
          retryAt: new Date(Date.now() + 2000).toISOString(),
        });
      } catch (_) {
        // 状态竞争不影响结论。
      }
      safeEvent(
        task.botId,
        'task.recovered',
        { status: latest.status, errorCode: 'task_lease_held', mode: 'retry' },
        { taskId: task.taskId, sessionId: task.sessionId }
      );
      return;
    }

    // §20 第 349 步：写入资格已归别人（换代或撤销），本实例只退出、不改写任务状态。
    // 与 task_lease_held 同口径——旧运行不是任务的主人，它的失败不能把新运行改成失败。
    // 拒绝事件已由 assertWriteAuthority / execute() 的闸门分支落过，不重复记。
    if (error && FENCING_AUTHORITY_CODES.has(error.code)) {
      authorityLost = true;
      return;
    }

    // 心跳续租失败：租约丢失后必须停止执行，不能继续写入结果。
    if (leaseLost) {
      const lostResult = normalizeWorkerResult({
        status: 'failed',
        summary: '',
        errorCode: 'task_lease_lost',
        runId,
        finishedAt: nowIso(),
      });
      tasks.transitionTask(task.taskId, {
        to: 'failed',
        completedAt: lostResult.finishedAt,
        errorCode: 'task_lease_lost',
        result: lostResult,
      });
      tasks.recordRunFinish(task.taskId, {
        runId,
        status: 'failed',
        errorCode: 'task_lease_lost',
        finishedAt: lostResult.finishedAt,
      });
      resultDelivery.deliverTaskOutcome(task.taskId, {
        status: 'failed',
        result: lostResult,
        errorCode: 'task_lease_lost',
      });
      safeEvent(
        task.botId,
        'task.failed',
        {
          status: 'failed',
          errorCode: 'task_lease_lost',
          failureMode: 'stale_lease',
        },
        { taskId: task.taskId, runId, sessionId: task.sessionId }
      );
      return;
    }

    // 截止时间到期的中止在 execute() 里会被归一成 cancelled（信号已断），
    // 这里必须先认出来：它是超时，不是用户取消，且不可重试。
    const cancelled =
      !deadlineExceeded &&
      (latest.cancelRequested || (error && error.code === 'cancelled'));
    const timedOut = deadlineExceeded || (error && error.code === 'model_timeout');
    const errorCode = deadlineExceeded
      ? 'deadline_exceeded'
      : (error && error.code) || (timedOut ? 'model_timeout' : 'agent_failed');
    const attempts = Number.isInteger(latest.attempts) ? latest.attempts : 0;
    const maxAttempts = Number.isInteger(latest.maxAttempts) ? latest.maxAttempts : 1;
    // ③ §11 第 4 步 + B-02：retry/terminal/recovery 的唯一裁决点。
    // 产物写失败绝不允许 completed；无副作用任务按 retry 退避，有副作用
    // （已写记忆等）时不能重跑，收口为 recovery 等人工核对。
    const disposition = decideFailureDisposition({
      errorCode,
      cancelled,
      timedOut,
      allowedTools: latest.allowedTools,
      attempts,
      maxAttempts,
    });

    // §26：允许再试之后还要过风暴判据。命中即走下面既有的终态收口，
    // 不新建第二条终态写入路径；任务上的 errorCode 保留根因，
    // 风暴本身由事件与 details 表达（否则"为什么没重跑"会盖掉"为什么失败"）。
    const stormGate = disposition.retryable
      ? admitRetryAttempt({ task: latest, runId, errorCode, error })
      : { allowed: true, rule: null, violations: [] };

    if (disposition.retryable && stormGate.allowed) {
      tasks.recordRunFinish(task.taskId, {
        runId,
        status: 'retry',
        errorCode,
        finishedAt: nowIso(),
      });
      const retried = tasks.setRetry(task.taskId, { errorCode });
      // 退避到期时补一次调度（见 armRetryPump 注释）——否则队列里没有其它
      // 可派发任务时，retrying 任务永远等不到下一次运行。
      armRetryPump(retried.retryAt);
      // FM-1（§17）：角色漂移重路由前先缩小上下文——丢弃本次越界输出所依据的
      // 自由文本 context，只保留 goal 与已验证引用（contextRef 不受影响），
      // 迫使下一次运行回到 Manifest 声明的职责边界内重新作答。
      if (disposition.failureMode === 'role_drift') {
        try {
          tasks.updateTask(task.taskId, { context: '' });
        } catch (_) {
          // 收窄失败不阻止重试本身；下一次运行仍受确定性校验约束。
        }
      }
      safeEvent(
        task.botId,
        'task.recovered',
        {
          status: retried.status,
          errorCode,
          mode: 'retry',
          attempts: retried.attempts,
          ...(disposition.failureMode ? { failureMode: disposition.failureMode } : {}),
          ...(retried.retryAt ? { retryAt: retried.retryAt } : {}),
        },
        { taskId: task.taskId, sessionId: task.sessionId }
      );
      return;
    }

    if (disposition.retryable && !stormGate.allowed) {
      recordStormDenial({ task: latest, runId, errorCode, disposition, stormGate });
    }

    const status = disposition.status;
    // 统一结果 schema：失败/取消/超时也落一份结果，而不是 result: null。
    // FM-6（§17）：达上限/被风暴判据收口时交付部分结果并披露缺口，而不是空
    // summary——部分结果只引用产物存储里归属本任务、仍可读的记录；没有可交付
    // 部分结果且本次失败本可重试（被风暴判据或 attempt 上限拦下）时，
    // 落 task.decision_requested 请求决策，不留静默终态。
    const partialRefs = collectPartialOutcome(task.taskId);
    const attemptedWrites = inspectAttemptedWrites(partial.writes);
    // sideEffectGuard 属于 execute() 内层；runTask 只按保守证据判断：
    // recovery + 已尝试写入/副作用错误码一律按“不确定”处理，不猜已失败。
    const sideEffectUncertain =
      status === 'recovery' &&
      (String(errorCode).startsWith('side_effect_') || partial.writes.length > 0);
    const sideEffectState = sideEffectUncertain
      ? 'uncertain'
      : attemptedWrites.length
        ? 'applied'
        : 'none';
    const needsReview = status === 'recovery' && sideEffectState !== 'none';
    const partialSummary = partial.toolSteps.length
      ? `任务未完成（${errorCode}）：已执行 ${partial.toolSteps.length} 项工具，已保留工具回执与证据；缺口与未完成原因见 errorCode。`
      : '';
    const failureResult = normalizeWorkerResult({
      status,
      summary:
        partialSummary ||
        (partialRefs.length
          ? `任务未完成（${errorCode}）：已交付 ${partialRefs.length} 项部分结果，缺口与未完成原因见 errorCode 与审计事件（§17 FM-6）。`
          : ''),
      artifacts: partialRefs,
      evidence: partial.evidence,
      toolSteps: partial.toolSteps,
      changes: partial.changes,
      errorCode,
      runId,
      finishedAt: nowIso(),
      sideEffectState,
      requiresReview: needsReview,
      recovery: {
        attemptedWrites,
        nextSteps:
          sideEffectState === 'uncertain'
            ? ['按列出的路径与 sha256 人工核对服务端文件', '确认后再决定是否重跑剩余步骤']
            : sideEffectState === 'applied'
              ? ['核对已写文件的 hash 与内容', '确认后执行剩余步骤']
              : ['按错误码重试或调整任务目标'],
      },
    });
    tasks.transitionTask(task.taskId, {
      to: status,
      completedAt: failureResult.finishedAt,
      errorCode,
      result: failureResult,
    });
    tasks.recordRunFinish(task.taskId, {
      runId,
      status,
      errorCode,
      finishedAt: failureResult.finishedAt,
    });
    // §26 Worker 维度记账：终态失败按 worker 码域分类，
    // 只有 model_* / internal_error / dependency_failed / agent_failed 算健康度故障。
    recordWorkerOutcome(task.botId, false, errorCode);
    // 死信：连续失败已达上限 → 在既有 failed 终态上打标记（不新增状态）。
    // 只有真正重试耗尽才算死信；取消/超时/结果不确定（recovery）不走这里。
    if (status === 'failed' && attempts >= maxAttempts) {
      try {
        deadLetter.mark(task.taskId, { errorCode, attempts, maxAttempts });
      } catch (_) {
        // 死信标记失败不反转任务终态；下次启动可补标。
      }
    }
    tasks.releaseLease(task.taskId);
    resultDelivery.deliverTaskOutcome(task.taskId, {
      status,
      result: failureResult,
      errorCode,
    });
    safeEvent(
      task.botId,
      status === 'cancelled'
        ? 'task.cancelled'
        : status === 'timed_out'
          ? 'task.timed_out'
          : 'task.failed',
      {
        status,
        errorCode,
        ...(partialRefs.length ? { partial: true, partialCount: partialRefs.length } : {}),
        ...(disposition.failureMode ? { failureMode: disposition.failureMode } : {}),
      },
      { taskId: task.taskId, runId, sessionId: task.sessionId }
    );
    if (!partialRefs.length && status === 'failed' && !cancelled && !timedOut) {
      const retryBlocked =
        attempts >= maxAttempts || (stormGate && stormGate.allowed === false);
      if (retryBlocked) {
        // FM-6：没有可交付的部分结果且重试已被判据拦下——请求决策而不是静默终态。
        safeEvent(
          task.botId,
          'task.decision_requested',
          {
            status,
            errorCode,
            attempts,
            maxAttempts,
            decisionRequested: true,
            ...(disposition.failureMode ? { failureMode: disposition.failureMode } : {}),
          },
          { taskId: task.taskId, runId, sessionId: task.sessionId }
        );
      }
    }

    // P5-C2 修订闭环：验证拒绝导致的终态失败且有计划血缘 → 尝试修订（fail-safe：
    // 修订失败不改变任务终态，只留 plan.revision_skipped 事件）。重跑集由
    // plan-revision 按同计划 failed 任务（含被依赖判死的未启动下游）圈定。
    if (
      status === 'failed' &&
      !cancelled &&
      !timedOut &&
      latest.planId &&
      VERIFICATION_REJECT_CODES.has(errorCode)
    ) {
      try {
        planRevision.createRevision({ failedTaskId: task.taskId, reason: errorCode, runId });
      } catch (revisionError) {
        safeEvent(
          task.botId,
          'plan.revision_skipped',
          { skipReason: (revisionError && revisionError.code) || 'revision_failed' },
          { taskId: task.taskId, runId, sessionId: task.sessionId }
        );
      }
    }

    // 轮 3（Orchestrator）：编译器产物图（plan_pc_）的终态收口 → 编排引擎
    //（产物显式共享给直接下游 + 全节点终态后归约/审校门/发布门/根交付）。
    // fail-safe：引擎失败不改变任务终态；异步 fire-and-forget，错误只进日志。
    if (latest.planId && String(latest.planId).startsWith('plan_pc_')) {
      try {
        orchestrationEngine
          .onPlanTaskSettled({ taskId: task.taskId, status, errorCode })
          .catch(() => {});
      } catch (_) {
        // 引擎不可用不影响任务收口。
      }
    }
  } finally {
    if (deadlineTimer) clearTimeout(deadlineTimer);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    // 同一任务可能已有新一代次的运行在跑：只清自己的控制器，别把新运行从取消表里摘掉。
    if (activeRuns.get(task.taskId) === controller) activeRuns.delete(task.taskId);
    // B-06：未经 settle 的预留必须释放（失败/取消/提前返回/抛错的所有路径）。
    releaseReservation();
    // 租约只在本次运行结束时释放；释放失败由过期机制兜底。
    // 资格已归别人时不解租：同进程的 ownerId 相同，贸然释放会把新运行的租约一并清掉。
    try {
      const finalTask = tasks.getRawTask(task.taskId);
      if (!authorityLost && finalTask && finalTask.lease) {
        tasks.releaseLease(task.taskId);
      }
    } catch (_) {
      // 忽略释放失败，避免影响任务终态。
    }
    // §20 第 349 步：任务已终态即收回写入资格——取消/完成后仍在跑的旧 Worker
    // 不能再落副作用。撤销失败不反转任务终态，下一次启动对账会补撤。
    try {
      const finalTask = tasks.getRawTask(task.taskId);
      if (finalTask && tasks.isTerminalStatus(finalTask.status)) {
        const revoked = fencing.revoke({
          taskId: task.taskId,
          reason: `task_terminal:${finalTask.status}`,
        });
        if (revoked && revoked.changed) {
          safeEvent(
            task.botId,
            'plan.fencing_revoked',
            {
              generation: revoked.generation,
              reason: revoked.revokeReason,
              policyVersion: fencing.FENCING_POLICY_VERSION,
            },
            { taskId: task.taskId, runId, sessionId: task.sessionId }
          );
        }
      }
    } catch (_) {
      // 代次存储不可用时副作用判定本身已 fail-closed，这里不再放大成启动失败。
    }
    // Worker 会话生命周期收口：状态由 Task 状态投影，未知值在投影函数内记日志后回退 closed。
    try {
      const finalTask = tasks.getRawTask(task.taskId);
      sessions.closeSession(task.botId, task.sessionId, {
        status: sessions.deriveLifecycleStatus(finalTask ? finalTask.status : null),
        reason: finalTask ? finalTask.errorCode : null,
      });
    } catch (_) {
      // 会话收口失败不影响任务终态。
    }
    scheduleTaskQueue();
  }
}

function startTask(taskId) {
  setImmediate(() => {
    const task = tasks.getTask(taskId);
    if (task && !tasks.isTerminalStatus(task.status)) {
      scheduleTaskQueue();
    }
  });
}

// 计划解析失败的三种码（与 Workflow Store 抛出的错误一一对应）。
const PLAN_FAILURE_CODES = new Set([
  'plan_missing',
  'plan_version_mismatch',
  'plan_corrupt',
  'plan_store_corrupted',
  'plan_unavailable',
]);

// P5-C2：触发修订闭环的验证拒绝码 = 确定性验证码 + 审校裁决拒绝/冲突码。
// needs_human 不在此列——它走审批，不是终态失败。
const VERIFICATION_REJECT_CODES = new Set([
  ...Object.values(verificationLoop.VERIFY_CODES),
  verificationLoop.DECISION_CODES.reviewRejected,
  verificationLoop.DECISION_CODES.conflict,
]);

/**
 * 启动时按 (planId, planVersion) 解析每个已绑定任务。
 *
 * 收敛规则（fail-closed）：
 * - 计划中存在且 digest 自洽 → 照常调度，并补写 pin（上次可能死在 pin 之前）；
 * - 计划缺失 / 版本不符 / 内容损坏 → 任务一律 recovery + 对应 errorCode，不续跑；
 * - Store 文件整体损坏 → 所有绑定任务一律 recovery + plan_store_corrupted。
 *
 * 已终态任务不反转：状态机的终态没有出边，把 completed 改回 recovery 既非法也会
 * 改写历史结论。它们仍占用 pin（裁剪不会删），只计入 skippedTerminal。
 *
 * 与「任务文件损坏直接退出」的区别：任务文件是整个 Agent 子系统的事实源，
 * 读不出来就无法判断该投递/取消什么，只能退出；计划文件是附加层，损坏只影响
 * 引用它的任务，把它们收敛到 recovery 之后，其余任务仍可正常处理——
 * 服务继续启动是「把损坏局部化」，而不是「假装没有计划」。
 */
function convergeWorkflowPlans({ now = Date.now() } = {}) {
  const summary = {
    checked: 0,
    resolved: 0,
    failed: 0,
    failedTaskIds: [],
    errorCodes: {},
    skippedTerminal: 0,
    skippedUnbound: 0,
    storeCorrupted: false,
    pinned: 0,
  };
  const all = tasks.allTasks();
  const bound = all.filter(task => task && task.planId !== null && task.planId !== undefined);
  summary.skippedUnbound = all.length - bound.length;
  if (bound.length === 0) return summary;

  let storeError = null;
  try {
    workflowStore.read();
  } catch (error) {
    storeError = error;
  }

  if (storeError) {
    summary.storeCorrupted = true;
    for (const task of bound) {
      summary.checked += 1;
      if (tasks.isTerminalStatus(task.status)) {
        summary.skippedTerminal += 1;
        continue;
      }
      const result = tasks.forcePlanRecovery(task.taskId, {
        errorCode: 'plan_store_corrupted',
        now,
      });
      if (result.changed) {
        summary.failed += 1;
        summary.failedTaskIds.push(task.taskId);
        summary.errorCodes.plan_store_corrupted =
          (summary.errorCodes.plan_store_corrupted || 0) + 1;
        safeEvent(
          task.botId,
          'task.uncertain',
          { status: 'recovery', errorCode: 'plan_store_corrupted', phase: 'workflow_plan' },
          { taskId: task.taskId }
        );
      }
    }
    return summary;
  }

  for (const task of bound) {
    summary.checked += 1;
    let errorCode = null;
    try {
      if (typeof task.planId !== 'string' || !Number.isInteger(task.planVersion)) {
        throw new AgentError('plan_version_mismatch', '任务计划指针不完整', 409);
      }
      workflowStore.getVersion(task.planId, task.planVersion);
    } catch (error) {
      errorCode = PLAN_FAILURE_CODES.has(error && error.code) ? error.code : 'plan_corrupt';
    }

    if (errorCode === null) {
      summary.resolved += 1;
      try {
        workflowStore.pinRef({
          taskId: task.taskId,
          planId: task.planId,
          planVersion: task.planVersion,
          now,
        });
        summary.pinned += 1;
      } catch (_) {
        // 补写 pin 失败只影响裁剪保护；任务文件里的指针仍可解析。
      }
      continue;
    }

    if (tasks.isTerminalStatus(task.status)) {
      summary.skippedTerminal += 1;
      continue;
    }
    const result = tasks.forcePlanRecovery(task.taskId, { errorCode, now });
    if (result.changed) {
      summary.failed += 1;
      summary.failedTaskIds.push(task.taskId);
      summary.errorCodes[errorCode] = (summary.errorCodes[errorCode] || 0) + 1;
      safeEvent(
        task.botId,
        'task.uncertain',
        { status: 'recovery', errorCode, phase: 'workflow_plan' },
        { taskId: task.taskId }
      );
    }
  }
  return summary;
}

// 进程内唯一调度器：initializeTaskQueue 可能被多次调用（测试、热重启路径），
// start() 幂等，不会叠加定时器。
let orphanScheduler = null;

function ensureOrphanScheduler() {
  if (!orphanScheduler) orphanScheduler = createCleanupScheduler();
  return orphanScheduler;
}

/**
 * §20 第 349 步（恢复侧）：启动时对账代次存储。
 * - 读得回来：计数器原样保留（绝不重建，重建等于让旧令牌复活），
 *   终态任务的令牌补撤一次（上次可能死在终态写入与撤销之间）。
 * - 读不回来 / 代次回退：所有非终态任务一律 recovery + fencing_unavailable，
 *   与 plan_store_corrupted 同一口径——把损坏局部化，而不是假装没有代次判定。
 */
function convergeFencingTokens({ now = Date.now() } = {}) {
  const summary = {
    available: true,
    storeCorrupted: false,
    counter: 0,
    records: 0,
    active: 0,
    revoked: 0,
    sealed: 0,
    failed: 0,
    failedTaskIds: [],
  };

  let state = null;
  try {
    state = fencing.recover();
  } catch (_) {
    state = null;
  }

  if (!state) {
    summary.available = false;
    summary.storeCorrupted = true;
    for (const task of tasks.allTasks()) {
      if (!task || tasks.isTerminalStatus(task.status)) continue;
      const result = tasks.forcePlanRecovery(task.taskId, {
        errorCode: fencing.FENCING_UNAVAILABLE,
        now,
      });
      if (!result.changed) continue;
      summary.failed += 1;
      summary.failedTaskIds.push(task.taskId);
      safeEvent(
        task.botId,
        'task.uncertain',
        {
          status: 'recovery',
          errorCode: fencing.FENCING_UNAVAILABLE,
          phase: 'fencing',
        },
        { taskId: task.taskId }
      );
    }
    return summary;
  }

  summary.counter = state.counter;
  summary.records = state.records;
  summary.active = state.active;
  summary.revoked = state.revoked;
  for (const task of tasks.allTasks()) {
    if (!task || !tasks.isTerminalStatus(task.status)) continue;
    try {
      const revoked = fencing.revoke({
        taskId: task.taskId,
        reason: `task_terminal:${task.status}`,
        now,
      });
      if (revoked && revoked.changed) summary.sealed += 1;
    } catch (_) {
      // 单个任务补撤失败不影响其余对账；副作用判定本身读不到记录即拒绝。
    }
  }
  return summary;
}

function initializeTaskQueue() {
  try {
    tasks.flushEventOutbox();
  } catch (_) {
    // 事件主文件不可写时 outbox 仍在磁盘，下一次读取会继续重试。
  }
  // 计划解析必须早于中断恢复：计划不可用是更上游的失败原因，先把这些任务
  // fail-closed 掉，再让 recoverInterrupted 处理剩下的中间态任务。
  let planSummary = null;
  try {
    planSummary = convergeWorkflowPlans();
  } catch (_) {
    planSummary = null;
  }
  // 代次对账与计划解析同级：读不出代次就无法判断谁还有写入资格，先 fail-closed。
  let fencingSummary = null;
  try {
    fencingSummary = convergeFencingTokens();
  } catch (_) {
    fencingSummary = null;
  }
  // 单进程部署：启动时不存在仍存活的其他 Worker，旧租约一律视为过期。
  // 多 Worker 场景由调用方传入存活 owner 集合，未过期的租约保持 running。
  const recovered = tasks.recoverInterrupted({ ownerId: null });
  // P5：启动即封账——上次崩溃留下的 started 全部转 unknown，绝不留给下一次调用复用。
  let sealedOps = [];
  try {
    sealedOps = opLedger.sealStarted();
  } catch (_) {
    sealedOps = [];
  }
  for (const taskId of recovered.taskIds || []) {
    const task = tasks.getRawTask(taskId);
    if (!task) continue;
    safeEvent(
      task.botId,
      'task.recovered',
      { status: task.status, mode: 'queue_recovery' },
      { taskId }
    );
  }
  for (const taskId of recovered.recoveryTaskIds || []) {
    const task = tasks.getRawTask(taskId);
    if (!task) continue;
    // 事件类型名与 errorCode 沿用历史拼写，保持事件/审计字段集合不变；
    // payload.status 自 S5 起反映正式状态 recovery。
    safeEvent(
      task.botId,
      'task.uncertain',
      { status: 'recovery', errorCode: 'recovery_uncertain_side_effects' },
      { taskId }
    );
  }
  for (const taskId of recovered.expiredWaitingApproval || []) {
    const task = tasks.getRawTask(taskId);
    if (!task) continue;
    // S6b：重启时已过期的审批等待任务，按与活计时器同一规则收敛后补事件。
    safeEvent(
      task.botId,
      task.status === 'recovery' ? 'task.uncertain' : 'task.timed_out',
      {
        status: task.status,
        errorCode: task.errorCode,
        phase: 'waiting_approval',
      },
      { taskId, runId: task.runId || null, sessionId: task.sessionId }
    );
  }
  try {
    // 恢复后再补投递：终态（含 recovery）且未投递的结果会在这里补发一次。
    resultDelivery.recoverPending();
  } catch (_) {
    // 结果投递恢复失败不阻塞任务队列；下次 SSE/snapshot 或启动再试。
  }
  // ③ §11 第 5 步（恢复侧）：产物已写但状态提交失败时，启动扫描重新关联同一产物；
  // 无引用且超过 §38 TTL 的才标记 orphan。扫描失败不影响任务队列启动。
  let artifactScan = null;
  try {
    artifactScan = artifactCommit.scanPendingCommits();
  } catch (_) {
    artifactScan = null;
  }
  // 收口 B：孤儿清理挂生产节奏——启动跑一次 + 周期跑（默认 6 小时，A 类）。
  // 单实例防重入；失败只记账不崩服务；进程崩溃后不补跑漏掉的周期。
  let orphanCleanup = null;
  try {
    orphanCleanup = ensureOrphanScheduler().start({ now: Date.now() });
  } catch (_) {
    orphanCleanup = null;
  }
  // P5-G：自我改进闭环的生产节奏——启动 + 每小时一次（unref，不阻进程退出，
  // 可用 BLUEBIRD_IMPROVEMENT_LOOP_INTERVAL_MS=0 停用）：失败模式起草
  //（带开放提案去重）+ 已发布提案的回归检查（缺省重跑评测对照基线）。
  // 失败只记账不崩服务；提案的批准/发布永远等人工，调度器只做起草与安全方向回滚。
  let improvementScheduler = null;
  try {
    improvementScheduler = improvementLoop
      .createImprovementScheduler()
      .start({ runOnStart: true });
  } catch (_) {
    improvementScheduler = null;
  }
  const retryPumpsArmed = armRecoveredRetryPumps();
  scheduleTaskQueue();
  return {
    retryPumpsArmed,
    recovered: recovered.recovered,
    recovery: recovered.recovery,
    leftRunning: recovered.leftRunning,
    queued: tasks.queuedCount(),
    concurrency: TASK_CONCURRENCY,
    sealedOps: sealedOps.length,
    plans: planSummary,
    fencing: fencingSummary,
    improvementLoop: improvementScheduler ? { started: true } : { started: false },
    artifactScan: artifactScan
      ? {
          scanned: artifactScan.scanned,
          reconciled: artifactScan.reconciled.length,
          orphaned: artifactScan.orphaned.length,
          pending: artifactScan.pending.length,
        }
      : null,
    orphanCleanup: orphanCleanup ? orphanCleanup.stats : null,
  };
}

function getQueueStats({ limits = false } = {}) {
  const stats = {
    concurrency: TASK_CONCURRENCY,
    active: activeRuns.size,
    queued: tasks.queuedCount(),
    health: tasks.healthSnapshot(),
  };
  // 阈值与闸门状态每次都要读三个状态文件；调度轮询里默认不带，
  // 需要看闸门的人显式要（或调 limitsSnapshot）。
  return limits ? { ...stats, limits: limitsSnapshot() } : stats;
}

/**
 * §26「有配置、有状态」的观测出口：四维阈值 + 限流占用 + 熔断三态 + 风暴记账。
 * 状态文件读坏时不把异常穿给健康接口，而是显式回 `available:false` 附原因——
 * 这是观测面板而不是授权判定，让它变成 500 会把服务误报成不可用。
 */
function limitsSnapshot({ now = Date.now() } = {}) {
  try {
    const thresholds = throttlePolicy.effectiveThresholds();
    return {
      available: true,
      at: new Date(now).toISOString(),
      throttle: throttlePolicy.statusOf(throttlePolicy.load(), thresholds.thresholds, now),
      policy: throttlePolicy.policySnapshot(),
      breaker: circuitBreaker.snapshot({ now }),
      storm: stormSuppression.status({ now }),
      fencing: fencing.snapshot(),
    };
  } catch (error) {
    return { available: false, reason: String(error.message || error).slice(0, 200), at: new Date(now).toISOString() };
  }
}

function cancelTask(taskId) {
  const task = tasks.getTask(taskId);
  if (!task) throw new AgentError('task_not_found', '任务不存在', 404);
  if (tasks.isTerminalStatus(task.status)) return task;
  const finishedAt = nowIso();
  const result = normalizeWorkerResult({
    status: 'cancelled',
    summary: '',
    errorCode: 'cancelled',
    runId: task.runId || null,
    finishedAt,
  });
  tasks.transitionTask(taskId, {
    to: 'cancelled',
    cancelRequested: true,
    completedAt: finishedAt,
    errorCode: 'cancelled',
    result,
  });
  const controller = activeRuns.get(taskId);
  if (controller) controller.abort();
  resultDelivery.deliverTaskOutcome(taskId, {
    status: 'cancelled',
    result,
    errorCode: 'cancelled',
  });
  safeEvent(task.botId, 'task.cancelled', { status: 'cancelled' }, { taskId });
  try {
    sessions.closeSession(task.botId, task.sessionId, {
      status: sessions.deriveLifecycleStatus('cancelled'),
      reason: 'cancelled',
    });
  } catch (_) {
    // 会话收口失败不影响取消结果。
  }
  setImmediate(scheduleTaskQueue);
  return tasks.getTask(taskId);
}

module.exports = {
  chat,
  execute,
  startTask,
  cancelTask,
  runTask,
  inspectAttemptedWrites,
  initializeTaskQueue,
  convergeWorkflowPlans,
  convergeFencingTokens,
  getQueueStats,
  allowedToolsFor,
  buildPolicy,
  decideFailureDisposition,
  armRecoveredRetryPumps,
  convergeDeadlineRunningTask,
  admitRetryAttempt,
  recordStormDenial,
  limitsSnapshot,
};
