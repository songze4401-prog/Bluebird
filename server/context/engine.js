/**
 * 云岫 Bluebird — Context Runtime v3 单一调用链（engine.js）
 *
 * 读取会话与当前输入 → 选择近期原文 → 长程召回 → 抽取式摘要 →
 * 记忆检索与覆盖/冲突裁决 → 安全渲染 → 输入保护 → 输出真实请求。
 *
 * 这是唯一上下文链路：不再有 softTarget/perTypeMax/固定保底预算，
 * 也不再有“开关关闭时走另一套 20 条历史”的双路径。
 *
 * 降级边界：
 * - 记忆检索失败：记录错误，继续用历史/摘要，不影响聊天；
 * - 摘要失败：记录错误，保留近期原文与召回原文，原始消息不删除；
 * - 输入超限：显式返回 context_too_large，绝不静默截断当前任务或核心规则。
 */
const { config: defaultConfig } = require('./config');
const { selectHistory } = require('./history');
const { buildHistorySummary } = require('./summary');
const historySummary = require('../history-summary');
const { retrieveMemory } = require('./retriever');
const { retrieveKnowledge } = require('./knowledge');
const { buildContext } = require('./builder');
const recallLedger = require('../retrieval/recall-ledger');
const { fitRequest, deriveBudgets } = require('./input-guard');
const modelCalibration = require('../model-calibration');
const { createTrace } = require('./trace');
const { planContext, applyPlanToConfig } = require('./orchestrator');
const { selectCoreMemories } = require('./core-memory');

// 记忆状态标准化：把内部检索状态映射为对外契约状态。
// - ok → ok（检索成功且有结果）
// - no_result（空查询/空库）→ empty（确实没有相关记忆，不是失败）
// - source_unavailable（记忆未启用）→ empty（能力关闭，无记忆可注入）
// - timeout → degraded（超出时间预算，本轮降级但可恢复）
// - retrieval_error + breaker → degraded（熔断降级，可恢复）
// - retrieval_error（其他异常）→ failed（检索失败，但不阻断主控）
function normalizeMemoryState(status, extra = {}) {
  if (extra && extra.timeout === true) return 'degraded';
  if (status === 'ok') return 'ok';
  if (
    status === 'no_result' ||
    status === 'source_unavailable' ||
    status === 'skipped'
  ) {
    return 'empty';
  }
  if (status === 'retrieval_error') return extra && extra.breaker ? 'degraded' : 'failed';
  return 'failed';
}

function verifyContext({ selection, summary, build, fit }) {
  const checks = [];

  const expiredEntered = build.memory.accepted.some(
    item =>
      item.freshness &&
      item.freshness.status === 'expired' &&
      item.type === 'realtime_data'
  );
  checks.push({ ok: !expiredEntered, rule: 'no_expired_realtime_in_context' });

  const recentIds = new Set(selection.recent.map(entry => entry.message.id).filter(Boolean));
  const duplicateRecall = selection.recalled.some(entry =>
    recentIds.has(entry.message.id)
  );
  checks.push({ ok: !duplicateRecall, rule: 'no_recent_recalled_duplicate' });

  const blockItemIds = new Set(
    (build.blocks || []).flatMap(block => block.itemIds || [])
  );
  const injectedContextValid = (fit.injectedContextIds || []).every(id =>
    blockItemIds.has(id)
  );
  checks.push({ ok: injectedContextValid, rule: 'injected_context_ids_subset_of_blocks' });

  const summaryIds = new Set(
    (summary && summary.sources ? summary.sources : []).map(source => source.messageId)
  );
  const summaryDecisions = new Set(
    (selection.decisions || [])
      .filter(item => item.stage === 'summarized')
      .map(item => item.messageId)
  );
  const summaryTraceable = [...summaryIds].every(id => summaryDecisions.has(id));
  checks.push({ ok: summaryTraceable, rule: 'summary_sources_traceable' });

  // 实际注入标识数必须等于真实请求中的非 system 消息数（历史 + 当前任务）。
  // 具体 ID 集合与 sent trace 的一致性由集成测试逐项比较。
  const nonSystemCount = fit.messages.filter(message => message.role !== 'system').length;
  checks.push({
    ok: fit.injectedMessageIds.length === nonSystemCount,
    rule: 'injected_messages_match_request_messages',
  });

  const failed = checks.filter(check => !check.ok);
  return {
    ok: failed.length === 0,
    reason: failed.length
      ? failed.map(check => check.rule).join(', ')
      : '全部验证通过',
    checks,
    windowVerified: Boolean(
      fit.measurement && fit.measurement.window && fit.measurement.window.verified
    ),
  };
}

async function runContextRuntime({
  task = '',
  sessionId = null,
  userId = null,
  requestId = null,
  projectedMessages = [],
  renderMessage,
  renderFinalMessage,
  systemBlocks = [],
  currentMessage = null,
  model = {},
  toolsReserveTokens = 0,
  windowCapTokens = null,
  injected = {},
  config = defaultConfig,
  plan: planOverride = null,
  now = Date.now(),
} = {}) {
  const plan = planOverride || planContext({ task });
  const planLayers = plan.layers || {};
  const planBudgets = plan.budgets || {};
  let effectiveConfig = applyPlanToConfig(config, plan);
  const trace = createTrace({ task, sessionId, requestId });
  const guard = effectiveConfig.inputGuard;
  // 预算按真实窗口收缩（只减不增）：窗口小的模型不该先按 24k 读历史再被
  // input-guard 整段裁掉。会话级上限同样只压不抬。
  const declaredWindow =
    Number.isFinite(model.contextWindow) && model.contextWindow > 0
      ? Math.floor(model.contextWindow)
      : null;
  const sessionCap =
    Number.isFinite(windowCapTokens) && windowCapTokens > 0
      ? Math.floor(windowCapTokens)
      : null;
  const windowForBudgets =
    (declaredWindow && sessionCap ? Math.min(declaredWindow, sessionCap) : declaredWindow) ||
    guard.unknownWindowGuardTokens;
  const budgetShape = deriveBudgets({
    windowTokens: windowForBudgets,
    history: effectiveConfig.history,
    inputGuard: guard,
  });
  if (budgetShape.capped.length) {
    effectiveConfig = {
      ...effectiveConfig,
      history: budgetShape.history,
    };
    trace.recordBudgetCaps?.(budgetShape.capped);
  }

  trace.recordOrchestration(plan);

  const selection = selectHistory({
    messages: projectedMessages,
    query: task,
    render: renderMessage,
    config: effectiveConfig,
    perImageTokens: guard.perImageTokens,
    overheadTokens: guard.perMessageOverheadTokens,
  });

  // 选择阶段用占位图片估算；只对真正进入近期窗口的消息读取真实图片。
  if (typeof renderFinalMessage === 'function') {
    selection.recent = selection.recent.map(entry => {
      let modelMessage = entry.modelMessage;
      try {
        modelMessage = renderFinalMessage(entry.message) || entry.modelMessage;
      } catch (_) {
        modelMessage = entry.modelMessage;
      }
      return { ...entry, modelMessage };
    });
  }

  let summary;

  // 持久化滚动摘要：覆盖已被 1000 条保留上限裁掉、无法再出现在
  // projectedMessages 里的旧消息。只读取，写入发生在聊天落盘之后。
  let rollingSummary = { text: '', coveredIds: [] };

  if (planLayers.summary === false) {
    summary = { ok: true, rendered: '', sources: [], conflicts: [], count: 0 };
  } else {
    try {
      rollingSummary = historySummary.getSummary(sessionId);
    } catch (_) {
      rollingSummary = { text: '', coveredIds: [] };
    }

    if (rollingSummary.text && rollingSummary.coveredIds.length) {
      const covered = new Set(rollingSummary.coveredIds);
      // 已进入滚动摘要的消息不再重复参与本轮抽取式摘要。
      selection.summaryInput = selection.summaryInput.filter(
        message => !covered.has(message.id)
      );
    }

    try {
      summary = buildHistorySummary(selection.summaryInput, {
        config: effectiveConfig,
      });
    } catch (error) {
      summary = {
        ok: false,
        rendered: '',
        sources: [],
        conflicts: [],
        count: 0,
        error: error && error.message ? error.message : '摘要生成失败',
      };
    }
  }

  // 滚动摘要与本次摘要合并注入；sources 仍只保留本次摘要的来源，
  // 保证 summary_sources_traceable 校验只追溯本轮的 decision。
  if (rollingSummary.text) {
    summary = {
      ...summary,
      rendered: historySummary.mergeSummaryText(
        rollingSummary.text,
        summary.rendered
      ),
    };
  }

  trace.recordHistory(selection, summary);

  // 2026-11-23：常驻记忆默认开启；只有显式 BLUEBIRD_CORE_MEMORY=0 才关闭。
  const coreMemoryEnabled =
    String(process.env.BLUEBIRD_CORE_MEMORY || '1').trim() !== '0';
  let coreMemorySelection = { items: [], truncated: 0 };
  if (coreMemoryEnabled) {
    try {
      coreMemorySelection = selectCoreMemories({ userId, sessionId });
    } catch (_) {
      // 增强项失败不能把聊天变成 500：本轮按无常驻记忆继续。
      coreMemorySelection = { items: [], truncated: 0 };
    }
  }

  let retrieval;
  try {
    retrieval = await retrieveMemory({
      task,
      sessionId,
      userId,
      injected,
      config: effectiveConfig,
      plan,
      now,
    });
  } catch (error) {
    retrieval = {
      status: 'retrieval_error',
      count: 0,
      items: [],
      error: error && error.message ? error.message : '记忆检索异常',
    };
  }

  let knowledge;

  if (planLayers.knowledge === false) {
    knowledge = {
      status: 'skipped',
      count: 0,
      items: [],
      trace: null,
      reason: 'intent_no_knowledge',
    };
  } else {
    try {
      knowledge = await retrieveKnowledge({
        task,
        sessionId,
        userId,
        now,
        ...(Array.isArray(planLayers.knowledgeSources)
          ? { sources: planLayers.knowledgeSources }
          : {}),
        ...(Number.isFinite(planBudgets.knowledge && planBudgets.knowledge.limit)
          ? { limit: planBudgets.knowledge.limit }
          : {}),
        ...(Number.isFinite(
          planBudgets.knowledge && planBudgets.knowledge.tokenBudget
        )
          ? { tokenBudget: planBudgets.knowledge.tokenBudget }
          : {}),
        ...(Number.isFinite(
          planBudgets.knowledge && planBudgets.knowledge.timeoutMs
        )
          ? { timeoutMs: planBudgets.knowledge.timeoutMs }
          : {}),
      });
    } catch (error) {
      knowledge = {
        status: 'error',
        count: 0,
        items: [],
        trace: null,
        errorCode: (error && error.code) || 'knowledge_retrieval_failed',
        error: '外部知识检索失败',
      };
    }
  }

  const build = buildContext({
    recent: selection.recent,
    recalled: selection.recalled,
    summary,
    memoryItems: retrieval.items || [],
    knowledgeItems: knowledge.items || [],
    coreMemoryItems: coreMemorySelection.items,
    config: effectiveConfig,
  });

  trace.recordRetrieval(retrieval, build.memory, retrieval.diagnostics || null);
  if (recallLedger.ENABLED) recallLedger.record(sessionId, requestId, build.memory.accepted);
  trace.recordCoreMemory({
    selected: coreMemorySelection.items.length,
    truncated: coreMemorySelection.truncated,
    deduped: build.coreMemory.deduped,
  });
  trace.recordKnowledge(knowledge, build.knowledge);

  // 估算校准：只取该 provider+model 的真实 usage 中位比值；无样本即 null。
  const calibration = modelCalibration.viewFor({
    providerId: model.providerId,
    modelId: model.modelId,
  });

  const fit = fitRequest({
    systemBlocks,
    contextBlocks: build.blocks,
    historyMessages: selection.recent.map(entry => entry.modelMessage),
    currentMessage,
    toolsReserveTokens,
    model,
    config: effectiveConfig,
    calibration,
    windowCapTokens,
  });

  trace.recordStages({
    candidate:
      (selection.tokens.totalMessages || 0) +
      (retrieval.count || 0) +
      (knowledge.count || 0),
    selected:
      selection.recent.length +
      selection.recalled.length +
      (summary.sources ? summary.sources.length : 0) +
      coreMemorySelection.items.length +
      (retrieval.count || 0) +
      (knowledge.count || 0),
    accepted:
      selection.recent.length +
      selection.recalled.length +
      (summary.sources ? summary.sources.length : 0) +
      coreMemorySelection.items.length +
      build.memory.accepted.length +
      build.knowledge.accepted.length +
      (currentMessage ? 1 : 0),
  });
  trace.recordBuild(build, fit);

  if (!fit.ok) {
    const verification = {
      ok: false,
      reason: fit.errorCode || 'context_too_large',
      checks: [{ ok: false, rule: fit.errorCode || 'context_too_large' }],
      windowVerified: false,
    };
    trace.recordVerification(verification);
    return {
      ok: false,
      errorCode: fit.errorCode,
      error: fit.error,
      requestId,
      systemPrompt: fit.systemPrompt,
      messages: [],
      historyMessages: fit.historyMessages,
      measurement: fit.measurement,
      dropped: fit.dropped,
      contextIds: [],
      summary,
      memory: build.memory,
      coreMemory: {
        selected: coreMemorySelection.items.length,
        truncated: coreMemorySelection.truncated,
        deduped: build.coreMemory.deduped,
      },
      // 记忆编排契约字段：检索状态（ok / no_result / source_unavailable / retrieval_error）。
      // 主控据此区分"确实没有相关记忆"与"检索失败/降级"，避免把故障伪装成空结果。
      memoryStatus: retrieval.status || 'retrieval_error',
      memoryState: normalizeMemoryState(retrieval.status, retrieval),
      memoryError: retrieval.error || null,
      knowledge: {
        ...build.knowledge,
        status: knowledge.status,
        count: knowledge.count || 0,
        error: knowledge.error || null,
      },
      trace: trace.toJSON(),
      traceApi: trace,
    };
  }

  const verification = verifyContext({
    selection,
    summary,
    build,
    fit,
  });
  trace.recordVerification(verification);

  // 摘要错误是非致命降级；验证只覆盖进入上下文的实际内容。
  const summaryWarning = summary.ok === false ? summary.error : null;

  return {
    ok: verification.ok,
    error: verification.ok ? null : `上下文验证失败：${verification.reason}`,
    errorCode: verification.ok ? null : 'context_verification_failed',
    requestId,
    systemPrompt: fit.systemPrompt,
    messages: fit.messages,
    historyMessages: fit.historyMessages,
    measurement: fit.measurement,
    dropped: fit.dropped,
    contextIds: fit.injectedContextIds,
    injectedMessageIds: fit.injectedMessageIds,
    summary: {
      count: summary.count || 0,
      sources: summary.sources || [],
      conflicts: summary.conflicts || [],
      warning: summaryWarning,
    },
    memory: build.memory,
    coreMemory: {
      selected: coreMemorySelection.items.length,
      truncated: coreMemorySelection.truncated,
      deduped: build.coreMemory.deduped,
    },
    // 记忆编排契约字段：检索状态（ok / no_result / source_unavailable / retrieval_error）。
    memoryStatus: retrieval.status || 'retrieval_error',
    memoryState: normalizeMemoryState(retrieval.status, retrieval),
    memoryError: retrieval.error || null,
    knowledge: {
      ...build.knowledge,
      status: knowledge.status,
      count: knowledge.count || 0,
      error: knowledge.error || null,
    },
    verification,
    trace: trace.toJSON(),
    traceApi: trace,
  };
}

module.exports = {
  runContextRuntime,
  verifyContext,
  normalizeMemoryState,
};
