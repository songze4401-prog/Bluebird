/**
 * Agent 受控记忆写入工具：memory_remember
 *
 * Agent 只能提交候选；真正的创建/合并/更新/取代/拒绝/待确认由 memory.js
 * 的统一决策管线执行。服务端强制：
 * - sourceQuote 可选：填写时必须是当前用户原话中的连续片段（防编造），
 *   不填时正文由模型概括，不再要求逐字引用；
 * - 填写原话时，正文必须与该原话接地；
 * - 会话归属来自运行时上下文，不能由模型指定；
 * - 工具结果不含记忆正文。
 */
const { applyCandidate } = require('./memory');
// P5-2：工具 schema 的 enum 由统一白名单派生，避免第三份手抄副本。
const { ALLOWED_TYPES } = require('./memory-ranking');
const { textLength } = require('./text-utils');
const { detectExplicitMemoryIntent } = require('./memory-evidence');
const monitoring = require('./monitoring');

const LIMITS = Object.freeze({
  contentMax: 100,
  quoteMax: 200,
  keywordsMax: 5,
  targetIdMax: 120,
});

const ALLOWED_TYPE_LIST = Object.freeze([...ALLOWED_TYPES]);

function isIsoDate(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

const definition = Object.freeze({
  name: 'memory_remember',
  description:
    '提交一条关于用户的候选长期记忆。只能用于用户明确说出、值得跨会话保留的事实/偏好；' +
    '只有当前用户明确要求记住/保存时才可直接生效；普通直述也请主动提交为观察候选，无需追问确认。' +
    '明确要求时可用你自己的话概括，但概括必须有当前消息支持。sourceQuote 可选：' +
    '若填写则必须是当前用户消息里的连续原话片段（用于审计，不能编造）；' +
    '不填也能写入。临时情绪、一次性状态、模型推测不要提交。' +
    '如果用户是在纠正旧事实，可传 targetId 指定要更新的记忆。',
  parameters: Object.freeze({
    type: 'object',
    properties: Object.freeze({
      content: Object.freeze({
        type: 'string',
        description: '候选记忆正文，不超过 100 字',
        maxLength: LIMITS.contentMax,
      }),
      type: Object.freeze({
        type: 'string',
        enum: ALLOWED_TYPE_LIST,
        description: '记忆类别',
      }),
      sourceQuote: Object.freeze({
        type: 'string',
        description: '可选：当前用户消息中的连续原话片段（用于审计；不填也可写入）',
        maxLength: LIMITS.quoteMax,
      }),
      keywords: Object.freeze({
        type: 'array',
        items: Object.freeze({ type: 'string', maxLength: 20 }),
        maxItems: LIMITS.keywordsMax,
        description: '3-5 个与事实直接相关的关键词',
      }),
      confidence: Object.freeze({
        type: 'number',
        minimum: 0,
        maximum: 1,
        default: 0.9,
        description: '候选置信度；低置信候选可能进入待确认',
      }),
      targetId: Object.freeze({
        type: 'string',
        description: '可选：用户明确纠正时，要更新的记忆 id',
        maxLength: LIMITS.targetIdMax,
      }),
      validFrom: Object.freeze({
        type: 'string',
        description: '可选：事实开始生效的 ISO 时间',
      }),
      validTo: Object.freeze({
        type: 'string',
        description: '可选：事实失效的 ISO 时间；临时事件应提供',
      }),
      eventAt: Object.freeze({
        type: 'string',
        description: '可选：事实实际发生的时间（ISO）；用于避免把不同时间的事件合并',
      }),
      condition: Object.freeze({
        type: 'string',
        maxLength: 80,
        description: '可选：事实适用的条件；条件不同不得合并',
      }),
    }),
    required: Object.freeze(['content', 'type']),
  }),
  timeoutMs: 5000,
  // 受控写入工具：运行层要求 context 同时带 sessionId 与当前用户原话，
  // 真正的创建/合并/拒绝仍由 applyCandidate 的授权管线决定。
  readOnly: false,

  validate(args) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      return { ok: false, error: '参数必须是 JSON 对象' };
    }

    const content = typeof args.content === 'string' ? args.content.trim() : '';
    if (!content) return { ok: false, error: '缺少必填参数 content' };
    if (textLength(content) > LIMITS.contentMax) {
      return { ok: false, error: `content 超过 ${LIMITS.contentMax} 字上限` };
    }

    if (!ALLOWED_TYPE_LIST.includes(args.type)) {
      return { ok: false, error: 'type 不在允许范围内' };
    }

    const sourceQuote =
      typeof args.sourceQuote === 'string' ? args.sourceQuote.trim() : '';
    if (textLength(sourceQuote) > LIMITS.quoteMax) {
      return { ok: false, error: `sourceQuote 超过 ${LIMITS.quoteMax} 字上限` };
    }

    const keywords = Array.isArray(args.keywords)
      ? args.keywords
          .filter(item => typeof item === 'string')
          .map(item => item.trim())
          .filter(Boolean)
      : [];

    if (keywords.length > LIMITS.keywordsMax) {
      return { ok: false, error: `keywords 不能超过 ${LIMITS.keywordsMax} 个` };
    }

    let confidence = 0.9;
    if (args.confidence !== undefined) {
      if (typeof args.confidence !== 'number' || !Number.isFinite(args.confidence)) {
        return { ok: false, error: 'confidence 必须是数字' };
      }
      if (args.confidence < 0 || args.confidence > 1) {
        return { ok: false, error: 'confidence 必须在 0-1 之间' };
      }
      confidence = args.confidence;
    }

    const targetId =
      typeof args.targetId === 'string' && args.targetId.trim()
        ? args.targetId.trim()
        : null;

    if (targetId && textLength(targetId) > LIMITS.targetIdMax) {
      return { ok: false, error: 'targetId 过长' };
    }

    for (const key of ['validFrom', 'validTo', 'eventAt']) {
      if (args[key] !== undefined && !isIsoDate(args[key])) {
        return { ok: false, error: `${key} 必须是 ISO 时间` };
      }
    }

    const condition =
      typeof args.condition === 'string' ? args.condition.trim() : null;

    if (condition && textLength(condition) > 80) {
      return { ok: false, error: 'condition 不能超过 80 字' };
    }

    return {
      ok: true,
      args: {
        content,
        type: args.type,
        sourceQuote,
        keywords,
        confidence,
        targetId,
        validFrom: args.validFrom || null,
        validTo: args.validTo || null,
        eventAt: args.eventAt || null,
        condition,
      },
    };
  },

  async handler(args, context = {}) {
    // 记忆由主控模型独占：子 Agent（Bot 上下文）一律不得写入长期记忆。
    // 该工具在 Bot 白名单里只作为 Gateway 副作用判定的载体保留，执行到此硬闸拒绝。
    if (context && context.agentId) {
      return {
        ok: false,
        code: 'memory_main_agent_only',
        error: '长期记忆由主控 Agent 独占，子 Agent 不得写入',
      };
    }
    if (!context.sessionId || !context.userText) {
      // 缺来源上下文的调用也要留痕：Phase 0 观测显示 Agent 通道此前完全
      // 不可见（0 条写入事件），无从回答「调用失败是否被吞」。
      monitoring.recordMemoryWrite({
        action: 'none',
        status: 'skipped',
        written: false,
        reason: 'ungrounded_source',
        channel: 'agent_tool',
      });
      return {
        ok: false,
        code: 'ungrounded_source',
        error: '缺少当前会话或用户原话，拒绝提交候选',
        summary: '未写入：缺少来源上下文',
      };
    }

    // 记忆归属使用独立 scope；委派任务写入父主控会话，而不是 Bot 的 bs_ 会话。
    const memorySessionId = context.memoryScopeSessionId || context.sessionId;
    const explicitMemoryIntent = detectExplicitMemoryIntent(context.userText);
    const result = await applyCandidate(
      {
        content: args.content,
        type: args.type,
        sourceQuote: args.sourceQuote,
        keywords: args.keywords,
        confidence: args.confidence,
        targetId: args.targetId,
        validFrom: args.validFrom,
        validTo: args.validTo,
        eventAt: args.eventAt,
        condition: args.condition,
      },
      {
        sessionId: memorySessionId,
        // 可信用户身份由运行时注入：写侧与读侧共用同一作用域，
        // 同一用户的任意会话都能更正自己的记忆；跨用户仍被拒绝。
        userId: context.userId || null,
        messageId: context.userMessageId || null,
        sourceType: 'agent',
        // 只有服务端从当前用户原话识别到肯定保存请求时，才授予 explicit；
        // targetId/工具调用本身不构成用户同意。
        intent: args.targetId
          ? 'correction'
          : explicitMemoryIntent
            ? 'explicit'
            : 'auto',
        actor: 'agent',
        userText: context.userText,
        requireUserGrounding: true,
        // 2026-11-23：不强制逐字引用用户原话——sourceQuote 可省略；
        // 提供时仍会校验其真实出现在当前消息中（防编造）。
        allowMissingQuote: true,
        // 新增可自动落地；改写/合并/替代已有记忆必须先确认。
        requireMutationConfirmation: true,
        signal: context.signal,
      }
    );

    // 写入结果与抽取通道对齐：统一落 memory.write.completed（含 channel/decision），
    // 只带短码与数值，不带记忆正文；status 沿用监控枚举（成功/跳过），
    // 待确认由 decision=needs_confirmation 区分，不新造 status 值。
    monitoring.recordMemoryWrite({
      action: result.action || 'none',
      status: result.written ? 'success' : 'skipped',
      written: result.written === true,
      reason: result.written ? null : result.reason || null,
      channel: 'agent_tool',
      decision: result.decision || null,
    });

    if (result.decision === 'reject') {
      return {
        ok: false,
        code: 'memory_rejected',
        decision: result.decision,
        reason: result.reason,
        summary: `未写入：${result.reason}`,
        deliveryState: 'rejected',
        deliveryText: '记忆更正未被接受：当前记忆保持不变。',
      };
    }

    if (result.decision === 'needs_confirmation') {
      return {
        ok: true,
        pending: true,
        decision: result.decision,
        reason: result.reason,
        entryId: result.id || null,
        summary: '已记录为观察候选，待确认，尚未生效',
        deliveryState: 'pending',
        deliveryText: '候选待确认，尚未生效。无需追问用户。',
      };
    }

    return {
      ok: true,
      decision: result.decision,
      entryId: result.id || null,
      targetId: result.targetId || null,
      supersededId: result.supersededId || null,
      status: result.status || null,
      durable: result.durable === true,
      summary: `记忆已${result.decision === 'create' ? '新增' : '更新'}`,
      deliveryState: 'applied',
      deliveryText: '记忆更正已生效：已写入并可用于后续检索。',
    };
  },
});

module.exports = { definition, LIMITS };
