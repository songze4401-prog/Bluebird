/**
 * 回合执行器（TurnRunner）—— /chat 与 /chat/stream 共用的编排核心。
 *
 * 背景：两个聊天路由此前各自内联了整套编排，去注释后 174 行逐字重复
 * （/chat 重复率 69.6%、/chat/stream 47.0%）。任何横切改动都要写两遍，
 * 且两侧已经出现能力漂移（例如语音合成只存在于 /chat）。
 *
 * 本模块只负责“一个回合”的编排，**不认识 HTTP**：
 * - 不接收 req / res，不写 SSE，不决定状态码；
 * - 传输差异由调用方通过 hooks 表达：
 *     path              'chat' | 'stream'，用于保留两侧既有的步骤顺序与日志后缀
 *     stream            直答分支是否以 stream:true 调用模型
 *     agentStream       是否让 Agent 末轮走真实 token 流（缺省不传，保持 /chat 原行为）
 *     onDelta           正文增量回调；返回 false 表示停止消费
 *     onToolEvent       工具进度事件回调（仅流式）
 *     isClientGone      断连判定
 *     abortSignal       上游中止信号
 *     requireCompletion /chat 专用：无 completion 时抛错而不是静默返回
 * - 落盘与响应组装仍在路由层：completeChatTurn 依赖会话/在线状态等模块，
 *   本模块不越界。
 *
 * 行为契约：本文件是纯搬迁。除函数边界外不改变既有行为——包括两个路由
 * 之间本来就存在的顺序差异（见 executeTurn 内注释），也原样保留。
 */
'use strict';

const monitoring = require('../monitoring');
const modelCalibration = require('../model-calibration');
const claimGuard = require('../claim-guard');
const orchestrationChat = require('../orchestration-chat');
const { createChatCompletion, supportsTools } = require('../model-adapter');
const {
  runAgentTurn,
  agentToolsEnabled,
  noteSwitchObservation,
  listToolSpecs,
} = require('../agent-runtime');
const { getTask: getAgentTask } = require('../agents/tasks');
const {
  orchestrationPromptAppendix,
  withOrchestrationAppendix,
  evaluateAgentGate,
  agentStopReply,
  auditChatReply,
} = require('../chat-text');
const { requiresReadBack, hasReadBackReceipt } = require('../tool-postcondition');
const {
  detectExplicitMemoryIntent,
  detectMemoryCorrectionIntent,
} = require('../memory-evidence');

const NO_TOOLS_NOTICE =
  '【本轮工具不可用】本轮没有可调用的工具。不要在正文里输出 <tool_call>、DSML 或任何工具调用标记；需要工具才能完成的事，直接说明本轮做不了，或请用户切到支持工具的纯文字轮次再试。';

function withNoToolsNotice(messages) {
  if (!Array.isArray(messages) || !messages.length) return messages;
  const index = messages.findIndex(
    item => item && item.role === 'system' && typeof item.content === 'string'
  );
  if (index >= 0) {
    if (messages[index].content.includes('【本轮工具不可用】')) return messages;
    const copy = messages.slice();
    copy[index] = {
      ...copy[index],
      content: `${copy[index].content}\n\n${NO_TOOLS_NOTICE}`,
    };
    return copy;
  }
  return [{ role: 'system', content: NO_TOOLS_NOTICE }, ...messages];
}

// 每次真正调用提供方之前记录 sent 证据：使用与 createChatCompletion 完全
// 相同的 messages 数组；只记录标识/角色/数量，不记录正文。
function recordSentForContext(ctx, { round = 1, messages = ctx.requestMessages, toolsCount = 0 } = {}) {
  if (!ctx.contextTrace) return;
  ctx.contextTrace.recordSent({
    round,
    messages,
    contextIds: ctx.contextIds || [],
    model: {
      providerId: ctx.providerId,
      modelId: ctx.modelId,
      providerKind: monitoring.providerKind(),
    },
    toolsCount,
  });

  const list = Array.isArray(messages) ? messages : [];
  const nonSystem = list.filter(message => message && message.role !== 'system').length;
  monitoring.recordSent({
    count: nonSystem + (Array.isArray(ctx.contextIds) ? ctx.contextIds.length : 0),
    round,
    toolsCount,
    contextCount: Array.isArray(ctx.contextIds) ? ctx.contextIds.length : 0,
    messageCount: list.length,
  });
}

function recordUsageForContext(ctx, completion, round = 1) {
  if (!ctx) return null;

  const usage =
    completion && completion.usage && typeof completion.usage === 'object'
      ? completion.usage
      : null;
  const kind = monitoring.providerKind();
  const estimatedInputTokens =
    ctx.contextMeasurement && Number.isFinite(ctx.contextMeasurement.estimatedInputTokens)
      ? ctx.contextMeasurement.estimatedInputTokens
      : null;

  if (ctx.contextTrace) {
    ctx.contextTrace.recordProviderUsage({ round, usage, providerKind: kind });
  }

  // 真实 usage 到手才记账校准样本：估算口径是否偏小只能由 Provider 的
  // prompt_tokens 说话，stub 与缺 usage 一律不入库。
  if (
    ctx.contextMeasurement &&
    Number.isFinite(ctx.contextMeasurement.estimatedInputTokens) &&
    usage &&
    Number.isFinite(usage.prompt_tokens)
  ) {
    modelCalibration.observe({
      providerId: ctx.providerId,
      modelId: ctx.modelId,
      providerKind: kind,
      promptTokens: usage.prompt_tokens,
      estimatedInputTokens: ctx.contextMeasurement.estimatedInputTokens,
    });
  }

  return monitoring.recordTokenReconciliation({
    estimatedInputTokens,
    promptTokens: usage && Number.isFinite(usage.prompt_tokens) ? usage.prompt_tokens : null,
    providerKind: kind,
  });
}

// trace 只输出一次：成功、模型错误、工具路径共用同一个出口，避免重复行；
// 失败路径也必须留下证据，不能只在成功时记录。
function emitContextTrace(ctx) {
  if (!ctx || !ctx.contextTrace || ctx.contextTraceEmitted) return;
  console.error(`[context-trace] ${JSON.stringify(ctx.contextTrace.toJSON())}`);
  ctx.contextTraceEmitted = true;
}

// Agent 分支的 trace 收尾：工具步骤 + Provider usage + agent 元数据，然后统一出口。
function emitAgentTrace(ctx, outcome, completion) {
  if (!ctx.contextTrace) return;
  for (const step of outcome.toolSteps) {
    ctx.contextTrace.recordTool({
      name: step.name,
      ok: step.ok,
      code: step.code,
      summary: step.summary,
      durationMs: step.durationMs,
    });
  }
  // Provider 真实 usage 必须在 emitContextTrace 之前写入，否则 trace 里没有。
  recordUsageForContext(ctx, completion, outcome.rounds || 1);
  ctx.contextTrace.recordAgent(outcome);
  emitContextTrace(ctx);
}

// 编排接线：开关开启且回复携带计划块时，剥块 → 服务端编译 → 编排派发
// （父会话 = 当前聊天会话）；编译失败降级直答。开关关闭或无块：零行为差异。
function wireOrchestration(ctx, reply, path) {
  const wired = orchestrationChat.wireOrchestration({
    policy: ctx.agentPolicy,
    reply,
    userText: ctx.userText,
    userId: ctx.userId,
    sessionId: ctx.sessionId,
  });
  if (
    wired.reason !== 'dispatched' &&
    wired.reason !== 'no_block' &&
    wired.reason !== 'disabled'
  ) {
    console.warn(
      `[orchestration-chat] not dispatched${path === 'stream' ? ' (stream)' : ''}` +
        ` session=${ctx.sessionId} reason=${wired.reason}`
    );
  }
  return wired;
}

function ensureMemoryWriteReceipt(rawReply, ctx, toolSteps) {
  const userText = ctx && ctx.userText ? String(ctx.userText) : '';
  const explicitWrite =
    detectExplicitMemoryIntent(userText) || detectMemoryCorrectionIntent(userText);
  if (!explicitWrite || !claimGuard.detectMemorySuccessClaim(rawReply, { userText })) {
    return rawReply;
  }
  const receipt =
    Array.isArray(toolSteps) &&
    toolSteps.find(step => step && step.name === 'memory_remember');
  if (!receipt) {
    console.warn(`[memory-claim-guard] session=${ctx.sessionId} receipt=missing`);
    return '本轮未执行记忆写入，不能确认已更新。';
  }
  if (receipt.ok !== true) {
    return '记忆写入失败，不能确认已更新。';
  }
  if (!claimGuard.toolSucceeded(receipt)) {
    return '记忆更新已提交，等待用户确认；尚未生效。';
  }
  return rawReply;
}

function ensureReadBackReceipt(rawReply, ctx, toolSteps) {
  if (!requiresReadBack(ctx && ctx.userText)) return rawReply;
  if (hasReadBackReceipt(toolSteps, ctx && ctx.userText)) return rawReply;
  if (/(?:无法|不能|没有|未|没|不支持|无权|不可用)/.test(String(rawReply || ''))) {
    return rawReply;
  }
  console.warn(`[readback-guard] session=${ctx.sessionId} receipt=missing`);
  return '本轮未调用读取/核对工具，无法确认实际内容。';
}

async function reconcileAgentClaim({
  ctx,
  rawReply,
  toolSteps,
  abortSignal,
  round,
  orchestrationDispatched = false,
}) {
  return claimGuard.reconcileClaim({
    reply: rawReply,
    toolSteps,
    userText: ctx.userText,
    orchestrationDispatched,
    sessionId: ctx.sessionId,
    retry: async correctionInstruction => {
      const messages = [
        ...ctx.requestMessages,
        { role: 'assistant', content: rawReply },
        { role: 'system', content: correctionInstruction },
      ];
      const retryRound = round + 1;
      recordSentForContext(ctx, { round: retryRound, messages, toolsCount: 0 });
      const completion = await createChatCompletion({
        providerId: ctx.providerId,
        modelId: ctx.modelId,
        wantVision: ctx.useVision,
        temperature: 0.2,
        maxTokens: 8192,
        timeout: 90000,
        messages,
        monitoringRound: retryRound,
        signal: abortSignal,
      });
      recordUsageForContext(ctx, completion, retryRound);
      const reply = completion.choices?.[0]?.message?.content;
      return typeof reply === 'string' ? reply : '';
    },
  });
}

function receiptStatusFor(agentOn, toolSteps) {
  if (!agentOn) return null;
  const steps = Array.isArray(toolSteps) ? toolSteps : [];
  if (!steps.length) return 'no_tool_calls';
  if (steps.some(step => step && step.pendingConfirmation)) return 'pending';
  if (steps.some(step => step && step.ok !== true)) return 'failed';
  return 'executed';
}

/**
 * 前置：模型路由记账、Agent 三重门控、编排协议注入、trace/monitoring 记账。
 *
 * @param {object} ctx prepareChatRequest 产出的上下文
 * @param {{ path: 'chat'|'stream' }} options
 * @returns {{ ctx, path, agentGate, agentOn, agentSwitchOn, agentToolsSupported }}
 */
/**
 * 回合运行参数：普通聊天保持原值；通话用更短回复、更低温度、更短超时。
 * 抽成纯函数，便于测试固定「path!=='call' 不受影响」。
 */
function resolveTurnSettings(path) {
  if (path === 'call') {
    return { isCall: true, switchOn: true, temperature: 0.4, maxTokens: 400, timeout: 20000 };
  }
  return {
    isCall: false,
    switchOn: agentToolsEnabled(),
    temperature: 0.8,
    maxTokens: 8192,
    timeout: 90000,
  };
}

function prepareTurn(ctx, { path }) {
  const isStream = path === 'stream';
  // 通话回合（path='call'）不读全局开关：通话端点自身已做鉴权与配额，
  // 且它的工具白名单是独立收紧的。普通 /chat、/chat/stream 行为不变。
  const settings = resolveTurnSettings(path);
  const isCall = settings.isCall;

  monitoring.recordModelRoute({
    requested: ctx.modelRoute.requested,
    actual: ctx.modelRoute.actual,
    auto: ctx.modelRoute.auto,
    reason: ctx.modelRoute.reason,
  });

  // 真实 API 调用流水：每次消耗密钥都在日志留痕，便于与服务商控制台
  // 用量对账、排查意外调用来源。纯日志，不影响逻辑，绝不含密钥本身。
  console.log(
    `[AI call] main-reply session=${ctx.sessionId}${isStream ? ' (stream)' : ''}` +
      ` at=${new Date().toISOString()}` +
      ` provider=${ctx.providerId} model=${ctx.modelId}` +
      ` attachments=${ctx.attachments.length}`
  );

  // Agent 工具调用（V1）三重门控，全部在后端强制执行：
  // ① 紧急开关 BLUEBIRD_AGENT_TOOLS=1（默认关，每请求重读）；
  // ② 模型显式声明支持 Tool Calling（supportsTools，未知一律 false）；
  // ③ 策略允许的工具清单非空。
  // 2026-11-23：V4.1 Flash 实测同时支持视觉与工具，带图不再关闭工具。
  // 任一不满足都走下方原路径，行为与改造前逐字节一致。
  noteSwitchObservation();
  const agentSwitchOn = settings.switchOn;
  const agentToolsSupported = supportsTools(ctx.providerId, ctx.modelId);
  const agentGate = evaluateAgentGate({
    switchOn: agentSwitchOn,
    toolsSupported: agentToolsSupported,
    hasNewImage: ctx.hasNewImage,
    policyMode: ctx.agentPolicy.mode,
    policyToolCount: listToolSpecs(ctx.agentPolicy).length,
  });
  const agentOn = agentGate.allowed;

  // 轮 4：编排开关开启时给模型追加计划块协议。
  const orchestrationAppendix = agentOn
    ? orchestrationPromptAppendix(ctx.agentPolicy)
    : null;
  if (orchestrationAppendix) {
    ctx.requestMessages = withOrchestrationAppendix(ctx.requestMessages, orchestrationAppendix);
  }

  if (ctx.contextTrace) {
    ctx.contextTrace.recordPolicy(ctx.agentPolicy, ctx.agentPolicyMeta, agentGate);
  }
  monitoring.recordAgentGate({
    path,
    switchOn: agentSwitchOn,
    toolsSupported: agentToolsSupported,
    hasNewImage: ctx.hasNewImage,
    includeHistoryImages: ctx.includeHistoryImages,
    useVision: ctx.useVision,
    reason: agentGate.reason,
    allowed: agentOn,
  });

  // 只记录判定元数据：模型、开关、能力、新图/历史图、原因、是否放行。
  // 不记录用户消息、附件内容、工具参数或记忆正文。
  console.log(
    `[agent-gate] path=${path} provider=${ctx.providerId} model=${ctx.modelId}` +
      ` switch=${agentSwitchOn} toolsCapability=${agentToolsSupported}` +
      ` hasNewImage=${ctx.hasNewImage} includeHistoryImages=${ctx.includeHistoryImages}` +
      ` hasImage=${ctx.useVision} reason=${agentGate.reason} allowed=${agentOn}` +
      ` policyMode=${ctx.agentPolicy.mode} policyRevision=${ctx.agentPolicyMeta.revision}`
  );

  if (agentOn) {
    console.log(
      `[agent] tools enabled${isStream ? ' (stream)' : ''} session=${ctx.sessionId}` +
        ` provider=${ctx.providerId} model=${ctx.modelId}`
    );
  }

  return { ctx, path, agentGate, agentOn, agentSwitchOn, agentToolsSupported, settings };
}

/**
 * 执行：Agent 分支（工具循环 + 编排接线 + 声明核对 + trace）或直答分支
 * （含流式增量消费）。
 *
 * 不做空回复判定：/chat 抛 ModelCallError、/chat/stream 发 error 事件，
 * 两侧错误形状不同，交由调用方处理。
 *
 * @returns {{ rawReply, completion, toolSteps, agentOutcome,
 *             agentReachedMaxRounds, upstreamModel, rounds }}
 */
async function executeTurn(turn, hooks = {}) {
  const { ctx, agentOn, path } = turn;
  // executeTurn 由 /chat、/chat/stream、/call 共用：设置随 turn 带过来，避免再次读环境。
  const settings = turn.settings || resolveTurnSettings(path);
  const isClientGone = typeof hooks.isClientGone === 'function' ? hooks.isClientGone : () => false;
  const abortSignal = hooks.abortSignal;
  const onDelta = typeof hooks.onDelta === 'function' ? hooks.onDelta : null;
  // 直答分支的增量回调可与 Agent 分支不同：迁移前 /chat/stream 在直答路径
  // 上"发送失败即 break"，Agent 路径则继续消费到结束。保留这一差异。
  const onModelDelta =
    typeof hooks.onModelDelta === 'function' ? hooks.onModelDelta : onDelta;
  const onToolEvent = typeof hooks.onToolEvent === 'function' ? hooks.onToolEvent : null;

  let rawReply = '';
  let completion = null;
  let toolSteps = null;
  let agentOutcome = null;
  let agentReachedMaxRounds = false;
  let upstreamModel = null;
  let rounds = 0;

  if (agentOn) {
    const options = {
      providerId: ctx.providerId,
      modelId: ctx.modelId,
      sessionId: ctx.sessionId,
      userId: ctx.userId,
      userText: ctx.userText,
      userMessageId: ctx.userMessageId,
      getTask: getAgentTask,
      // 通话：更低的随机性、更短回复、更短超时；普通聊天保持原参数。
      temperature: settings.temperature,
      maxTokens: settings.maxTokens,
      timeout: settings.timeout,
      isClientGone,
      abortSignal,
      messages: ctx.requestMessages,
      policy: ctx.agentPolicy,
      ...(path === 'call' && hooks.callTools ? { callTools: hooks.callTools } : {}),
      forcedToolNames: ctx.ledgerForcedTools || [],
      onRequest: requestMeta => recordSentForContext(ctx, requestMeta),
    };
    // 只在流式路由传流式相关键：/chat 的调用形状保持原样。
    if (hooks.agentStream !== undefined) options.stream = hooks.agentStream;
    if (onDelta) options.onDelta = onDelta;
    if (onToolEvent) options.onToolEvent = onToolEvent;

    const outcome = await runAgentTurn(options);
    agentOutcome = outcome;
    completion = outcome.completion;
    rawReply = outcome.rawReply;
    toolSteps = outcome.toolSteps.length ? outcome.toolSteps : null;
    agentReachedMaxRounds = outcome.reachedMaxRounds === true;
    rounds = outcome.rounds;
    upstreamModel =
      completion && typeof completion.model === 'string' ? completion.model : null;

    console.log(
      `[agent] finished${path === 'stream' ? ' (stream)' : ''} session=${ctx.sessionId}` +
        ` rounds=${outcome.rounds} tools=${outcome.toolSteps.length}` +
        ` stop=${outcome.stopReason || 'none'}`
    );

    if (!completion) {
      // 客户端在首轮模型调用前就已断开：没有任何可收尾内容。
      // /chat 侧沿用原来的 500 语义（先落 trace 再抛错）；
      // /chat/stream 侧由调用方按空回复处理。
      if (hooks.requireCompletion) {
        emitAgentTrace(ctx, outcome, null);
        throw new Error('模型没有返回有效内容');
      }
      return {
        rawReply: '',
        completion: null,
        toolSteps: null,
        agentOutcome: outcome,
        agentReachedMaxRounds: false,
        upstreamModel: null,
        // 与迁移前一致：/chat/stream 只在拿到 completion 后才把轮数写进统计。
        rounds: 0,
      };
    }

    // 两个路由的既有步骤顺序不同，这里按 path 原样保留，避免"顺手修正"
    // 变成行为变更：
    // - /chat：编排 → 声明核对 → trace → 停止原因兜底
    // - /chat/stream：停止原因兜底 → trace → 编排 → 声明核对
    //   （stream 的 trace 因此不包含核对重试的 usage；这是既有事实，不在本步修正）
    if (path === 'stream') {
      if (!rawReply && outcome.stopReason) {
        rawReply = agentStopReply(outcome.stopReason);
      }
      emitAgentTrace(ctx, outcome, completion);

      const wired = wireOrchestration(ctx, rawReply, path);
      rawReply = wired.reply;
      turn.orchestrationMeta = wired.orchestration;

      const reconciled = await reconcileAgentClaim({
        ctx,
        rawReply,
        toolSteps: Array.isArray(toolSteps) ? toolSteps : [],
        abortSignal,
        round: outcome.rounds || 1,
        orchestrationDispatched: Boolean(wired.orchestration),
      });
      rawReply = reconciled.reply;
      if (reconciled.retried) rounds += 1;
    } else {
      const wired = wireOrchestration(ctx, rawReply, path);
      rawReply = wired.reply;
      turn.orchestrationMeta = wired.orchestration;

      const reconciled = await reconcileAgentClaim({
        ctx,
        rawReply,
        toolSteps: Array.isArray(toolSteps) ? toolSteps : [],
        abortSignal,
        round: outcome.rounds || 1,
        orchestrationDispatched: Boolean(wired.orchestration),
      });
      rawReply = reconciled.reply;
      if (reconciled.retried) rounds += 1;

      emitAgentTrace(ctx, outcome, completion);
      if (!rawReply && outcome.stopReason) {
        rawReply = agentStopReply(outcome.stopReason);
      }
    }
  } else {
    // 工具本轮不可用：明确告诉模型不要输出工具协议文本。
    // trace 必须记录真正发出去的那份 messages，否则内容指纹对不上。
    const outgoingMessages = withNoToolsNotice(ctx.requestMessages);
    recordSentForContext(ctx, { messages: outgoingMessages });

    if (hooks.stream) {
      const streamIter = await createChatCompletion({
        providerId: ctx.providerId,
        modelId: ctx.modelId,
        wantVision: ctx.useVision,
        temperature: 0.8,
        maxTokens: 8192,
        timeout: 90000,
        signal: abortSignal,
        stream: true,
        messages: outgoingMessages,
      });

      // 流式 usage 由供应商在末帧给出（不保证存在）：拿到就记，拿不到记 missing。
      let streamUsage = null;

      for await (const chunk of streamIter) {
        // 客户端已断开：中止上游流，不落盘，避免幽灵消息
        if (isClientGone()) {
          try {
            if (streamIter.controller) streamIter.controller.abort();
          } catch (_) {
            /* 中止失败不影响主流程 */
          }
          break;
        }

        if (chunk && typeof chunk.model === 'string') upstreamModel = chunk.model;
        if (chunk && chunk.usage && typeof chunk.usage === 'object') {
          streamUsage = chunk.usage;
        }

        const delta =
          chunk &&
          chunk.choices &&
          chunk.choices[0] &&
          chunk.choices[0].delta &&
          typeof chunk.choices[0].delta.content === 'string'
            ? chunk.choices[0].delta.content
            : '';

        if (!delta) continue;

        rawReply += delta;

        if (onModelDelta && onModelDelta(delta) === false) break;
      }

      recordUsageForContext(ctx, { usage: streamUsage }, 1);
    } else {
      completion = await createChatCompletion({
        providerId: ctx.providerId,
        modelId: ctx.modelId,
        wantVision: ctx.useVision,
        temperature: 0.8,
        maxTokens: 8192,
        timeout: 90000,
        messages: outgoingMessages,
        // 客户端断开时中止上游调用，不让模型把额度耗在没人要的回复上
        signal: abortSignal,
      });

      rawReply = completion.choices?.[0]?.message?.content;
      upstreamModel = typeof completion.model === 'string' ? completion.model : null;
      recordUsageForContext(ctx, completion, 1);
    }
  }

  return {
    rawReply,
    completion,
    toolSteps,
    agentOutcome,
    orchestrationDispatched: Boolean(turn && turn.orchestrationMeta),
    agentReachedMaxRounds,
    upstreamModel,
    rounds,
    // 专项整改：交付核验与分档预算作为 additive 元数据向上传递；
    // 只有明确文件交付意图时路由层才把它放进响应，普通聊天形状不变。
    delivery: agentOutcome && agentOutcome.delivery ? agentOutcome.delivery : null,
    agentBudget: agentOutcome && agentOutcome.budget ? agentOutcome.budget : null,
    // 桌面内置浏览器：本轮 web_search/web_fetch 的结构化出处（标题+URL）。
    webSources: agentOutcome && Array.isArray(agentOutcome.webSources) ? agentOutcome.webSources : [],
  };
}

/**
 * 回复交付前的三道服务端校验：工具调用审计 → 记忆写入回执 → 读回回执。
 * 纯函数式改写，不落盘。
 */
function sanitizeReply(ctx, rawReply, toolSteps) {
  let reply = auditChatReply(rawReply, ctx, toolSteps);
  reply = ensureMemoryWriteReceipt(reply, ctx, toolSteps);
  reply = ensureReadBackReceipt(reply, ctx, toolSteps);
  return reply;
}

module.exports = {
  resolveTurnSettings,
  prepareTurn,
  executeTurn,
  sanitizeReply,
  emitContextTrace,
  receiptStatusFor,
  // 导出内部件仅供单测直接验证，生产调用请走上面五个入口。
  __internal: {
    withNoToolsNotice,
    recordSentForContext,
    recordUsageForContext,
    reconcileAgentClaim,
    ensureMemoryWriteReceipt,
    ensureReadBackReceipt,
    emitAgentTrace,
    wireOrchestration,
  },
};
