/**
 * 云岫 Bluebird — Context Runtime v3 输入保护（input-guard.js）
 *
 * 唯一职责：保证最终发往模型的请求适配真实模型能力，不负责按来源类别配额
 * 决定信息价值。计量口径：
 *
 * - 优先使用模型声明的 contextWindow（model.contextWindow）；
 * - 未声明时 windowSource = 'unknown_guard'，使用配置的保守护栏值，
 *   明确标注"不是模型真实窗口"，不编造能力；
 * - token 估算使用 cross-module 统一的 heuristic-cjk-ascii-v1（CJK 1 / ASCII 0.25 /
 *   其他 Unicode 0.5），并按 estimatorSafetyFactor 放大；误差范围在 trace 中明示；
 * - 图片不按 dataURL 字符计数，按 perImageTokens 保守计。
 *
 * 超限时确定性降级顺序（每一步都记录 dropped 原因）：
 *   1) 低优先级上下文块（记忆 → 召回 → 摘要 → 表情/情绪/人格等非关键系统块）
 *   2) 较早历史消息（保留最近 minHistoryMessages 条完整消息）
 *   3) 仍超限 → 显式失败，绝不静默截断当前任务或核心安全规则。
 */
const { config: defaultConfig } = require('./config');
const { estimateTokens, describeMessageContent, textLength } = require('./text');
const { modelMessageId, tagModelMessage } = require('./projection');

function renderSystem(blocks) {
  return blocks
    .filter(block => block && block.text)
    .map(block => block.text)
    .join('\n\n');
}

function measureMessage(message, config) {
  const { text, imageCount, hasUnsupportedBlock } = describeMessageContent(
    message && message.content
  );
  return {
    text,
    imageCount,
    hasUnsupportedBlock,
    tokens:
      estimateTokens(text) +
      imageCount * config.inputGuard.perImageTokens +
      config.inputGuard.perMessageOverheadTokens,
  };
}

function measureRequest({
  systemBlocks = [],
  historyMessages = [],
  currentMessage = null,
  toolsReserveTokens = 0,
  model = {},
  config = defaultConfig,
  calibration = null,
  windowCapTokens = null,
}) {
  const guard = config.inputGuard;
  const systemPrompt = renderSystem(systemBlocks);
  const systemTokens = estimateTokens(systemPrompt);
  const history = historyMessages.map(message => measureMessage(message, config));
  const current = currentMessage ? measureMessage(currentMessage, config) : null;

  // 逐块 Token（估算）：让「记忆块占多少 Token」可核对，而不是只给一个总数。
  // 同一段文本单独估算与拼接后估算可能差几个 token，因此这里按块独立计算，
  // 并显式标注来源是估算器而不是 Provider。
  const blocks = systemBlocks
    .filter(block => block && block.text)
    .map(block => ({
      id: block.id || null,
      kind: block.kind || null,
      tokens: estimateTokens(String(block.text)),
      length: textLength(String(block.text)),
    }));
  const blockTokensByKind = {};
  for (const block of blocks) {
    const kind = block.kind || 'unknown';
    blockTokensByKind[kind] = (blockTokensByKind[kind] || 0) + block.tokens;
  }

  const rawInputTokens =
    systemTokens +
    history.reduce((sum, item) => sum + item.tokens, 0) +
    (current ? current.tokens : 0);

  // 校准系数只放大、不缩小（clamp 1–3，由 model-calibration 侧给定）：
  // 一旦 Provider 真实回传的 prompt_tokens 系统性高于本地估算，就按真实比值
  // 抬高估算，避免「估算说装得下、上游说超长」。没有样本时系数为 1，口径不变。
  const calibrationFactor =
    calibration && Number.isFinite(calibration.appliedFactor)
      ? Math.min(Math.max(calibration.appliedFactor, 1), 3)
      : 1;
  const estimatedInputTokens = Math.ceil(
    rawInputTokens * guard.estimatorSafetyFactor * calibrationFactor
  );
  const declaredWindow = Number.isFinite(model.contextWindow) && model.contextWindow > 0
    ? Math.floor(model.contextWindow)
    : null;
  // 会话级上限只能把声明窗口往下压，不能放大；未声明窗口的模型不接受上限，
  // 继续用 unknownWindowGuardTokens 的守护值（不能凭空给模型编造能力）。
  const sessionCap =
    Number.isFinite(windowCapTokens) && windowCapTokens > 0
      ? Math.floor(windowCapTokens)
      : null;
  const cappedWindow =
    declaredWindow && sessionCap ? Math.min(declaredWindow, sessionCap) : declaredWindow;
  const windowTokens = cappedWindow || guard.unknownWindowGuardTokens;
  const windowSource = !declaredWindow
    ? 'unknown_guard'
    : cappedWindow < declaredWindow
      ? 'session_limit'
      : 'declared';
  const reserved = guard.outputReserveTokens + toolsReserveTokens + guard.safetyMarginTokens;
  const safeInputTokens = windowTokens - reserved;

  return {
    estimator: 'heuristic-cjk-ascii-v1',
    tokenSource: 'estimate',
    estimatorErrorRange: 'CJK≈1/字，ASCII≈0.25/字符；未校准目标模型 tokenizer，按 1.25 保守放大',
    safetyFactor: guard.estimatorSafetyFactor,
    // 校准证据：无真实 usage 样本时为 null，不假装校准过。
    calibration: calibration
      ? {
          ratio: Number.isFinite(calibration.ratio) ? calibration.ratio : null,
          factor: calibrationFactor,
          sampleCount: Number.isFinite(calibration.sampleCount) ? calibration.sampleCount : 0,
          source: calibration.source || 'provider_usage',
          updatedAt: calibration.updatedAt || null,
        }
      : null,
    window: {
      tokens: windowTokens,
      source: windowSource,
      verified: Boolean(declaredWindow),
      ...(declaredWindow ? { declaredTokens: declaredWindow } : {}),
      ...(cappedWindow && declaredWindow && cappedWindow < declaredWindow
        ? { limitTokens: cappedWindow }
        : {}),
    },
    outputReserveTokens: guard.outputReserveTokens,
    toolsReserveTokens,
    safetyMarginTokens: guard.safetyMarginTokens,
    systemTokens,
    historyTokens: history.reduce((sum, item) => sum + item.tokens, 0),
    currentTokens: current ? current.tokens : 0,
    // 上下文块（记忆/知识/摘要/历史摘录）的 Token 归属；规则块也属于记忆类。
    blocks,
    blockTokensByKind,
    memoryTokens:
      (blockTokensByKind.memory || 0) +
      (blockTokensByKind.core_memory || 0) +
      (blockTokensByKind.core_rule || 0),
    knowledgeTokens: blockTokensByKind.knowledge || 0,
    rawInputTokens,
    estimatedInputTokens,
    reservedTokens: reserved,
    safeInputTokens,
    totalRequiredTokens: estimatedInputTokens + reserved,
    fits: estimatedInputTokens <= safeInputTokens,
    history: history.map((item, index) => ({
      index,
      tokens: item.tokens,
      imageCount: item.imageCount,
      hasUnsupportedBlock: item.hasUnsupportedBlock,
    })),
    current: current
      ? { tokens: current.tokens, imageCount: current.imageCount, hasUnsupportedBlock: current.hasUnsupportedBlock }
      : null,
  };
}

function fitRequest({
  systemBlocks = [],
  contextBlocks = [],
  historyMessages = [],
  currentMessage = null,
  toolsReserveTokens = 0,
  model = {},
  config = defaultConfig,
  calibration = null,
  windowCapTokens = null,
} = {}) {
  const guard = config.inputGuard;
  let baseBlocks = systemBlocks.slice();
  let extraBlocks = contextBlocks.slice();
  let history = historyMessages.slice();
  const dropped = [];

  const evaluate = (candidateHistory = history) => {
    const blocks = [...baseBlocks, ...extraBlocks].filter(block => block && block.text);
    const systemPrompt = renderSystem(blocks);
    const measurement = measureRequest({
      systemBlocks: blocks,
      historyMessages: candidateHistory,
      currentMessage,
      toolsReserveTokens,
      model,
      config,
      calibration,
      windowCapTokens,
    });
    return { blocks, systemPrompt, measurement };
  };

  let state = evaluate();

  const dropLowest = (collection) => {
    if (!collection.length) return false;
    let index = 0;
    for (let i = 1; i < collection.length; i += 1) {
      if ((collection[i].priority || 0) < (collection[index].priority || 0)) index = i;
    }
    const [removed] = collection.splice(index, 1);
    dropped.push({
      id: removed.id,
      kind: removed.kind || 'block',
      stage: 'injected',
      reason: 'input_guard_trim',
      priority: removed.priority || 0,
    });
    return true;
  };

  // 先裁上下文块，再裁非关键系统块；核心系统块永远不裁。
  while (!state.measurement.fits) {
    if (dropLowest(extraBlocks)) {
      state = evaluate();
      continue;
    }
    const optionalBase = baseBlocks.filter(block => block.critical === false);
    if (optionalBase.length) {
      dropLowest(baseBlocks.filter(block => block.critical === false));
      // dropLowest 作用在临时数组上：按 id 从真实数组移除
      const removedId = dropped[dropped.length - 1].id;
      baseBlocks = baseBlocks.filter(block => block.id !== removedId || block.critical !== false);
      state = evaluate();
      continue;
    }
    break;
  }

  // 仍超限：从最旧历史开始丢弃，保留最近 minHistoryMessages 条完整消息。
  // P2-4：fits 对"保留条数"单调，改二分找最小可容纳条数，
  // 避免每丢一条就全量 evaluate（dropped=451 时 O(n²)）。
  const minKeep = Math.min(guard.minHistoryMessages || 0, history.length);
  if (!state.measurement.fits && history.length > minKeep) {
    let lo = minKeep;
    let hi = history.length;
    let bestKeep = null;
    let bestState = null;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const candidate = evaluate(history.slice(history.length - mid));
      if (candidate.measurement.fits) {
        bestKeep = mid;
        bestState = candidate;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    const keep = bestKeep === null ? minKeep : bestKeep;
    const removed = history.slice(0, history.length - keep);
    for (const item of removed) {
      dropped.push({
        id: modelMessageId(item),
        kind: 'history',
        stage: 'injected',
        reason: 'input_guard_trim_oldest_history',
      });
    }
    history = history.slice(history.length - keep);
    state = bestState || evaluate();
  }

  if (!state.measurement.fits) {
    return {
      ok: false,
      errorCode: 'context_too_large',
      error:
        `输入超过安全上限：估算输入 ${state.measurement.estimatedInputTokens} + ` +
        `预留 ${state.measurement.reservedTokens} > 窗口 ${state.measurement.window.tokens}` +
        `（windowSource=${state.measurement.window.source}）`,
      systemPrompt: state.systemPrompt,
      messages: [],
      historyMessages: history,
      measurement: state.measurement,
      dropped,
      injectedMessageIds: [],
      injectedContextIds: [],
      keptBaseBlockIds: baseBlocks.map(block => block.id),
    };
  }

  const injectedContextIds = extraBlocks
    .filter(block => block && block.text)
    .flatMap(block => block.itemIds || []);

  history.forEach((message, index) => {
    if (!modelMessageId(message)) {
      tagModelMessage(message, `history:${index}`);
    }
  });
  if (currentMessage && !modelMessageId(currentMessage)) {
    tagModelMessage(currentMessage, 'current-user');
  }

  const injectedMessageIds = [
    ...history.map(message => modelMessageId(message)).filter(Boolean),
    ...(currentMessage ? [modelMessageId(currentMessage)] : []),
  ];

  const messages = [
    { role: 'system', content: state.systemPrompt },
    ...history,
    ...(currentMessage ? [currentMessage] : []),
  ];

  return {
    ok: true,
    errorCode: null,
    error: null,
    systemPrompt: state.systemPrompt,
    messages,
    historyMessages: history,
    measurement: state.measurement,
    dropped,
    injectedMessageIds,
    injectedContextIds,
    keptBaseBlockIds: baseBlocks.map(block => block.id),
  };
}

/**
 * 按真实窗口收缩历史/摘要预算（只减不增）。
 *
 * 窗口很小（或某些服务商声明了 4k/8k 级窗口）时，配置里按 24k 护栏定的预算
 * 会在 input-guard 阶段整段被裁掉，等于白读一遍历史再丢弃。这里提前按窗口
 * 比例收缩，让「装得下」在选择阶段就成立；配置值始终是上限，绝不因为窗口大
 * 就自动放大预算——那需要估算校准证据，属于另一件事。
 */
function deriveBudgets({ windowTokens, history = {}, inputGuard = {} } = {}) {
  const window =
    Number.isFinite(windowTokens) && windowTokens > 0
      ? Math.floor(windowTokens)
      : Number.isFinite(inputGuard.unknownWindowGuardTokens)
        ? Math.floor(inputGuard.unknownWindowGuardTokens)
        : 0;
  const shares = { recentBudgetTokens: 0.4, summaryBudgetTokens: 0.15, longRangeBudgetTokens: 0.15 };
  const next = { ...history };
  const capped = [];
  for (const [field, share] of Object.entries(shares)) {
    const configured = Number(next[field]);
    if (!Number.isFinite(configured) || configured <= 0) continue;
    const limit = Math.floor(window * share);
    if (limit > 0 && limit < configured) {
      next[field] = limit;
      capped.push(field);
    }
  }
  return { history: next, capped };
}

module.exports = {
  fitRequest,
  measureRequest,
  renderSystem,
  deriveBudgets,
};
