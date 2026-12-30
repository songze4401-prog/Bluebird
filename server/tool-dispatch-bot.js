/**
 * 主控 → 子 Agent 的受控派发工具。
 *
 * 工具只负责创建并排队一个已有的 agent task；执行仍由子 Agent Runtime
 * 完成，结果写入 Task Store 并投递回主控当前会话。它不是第二套执行器，
 * 也不允许主控直接调用记忆维护接口。
 */
const { getManifest, isKnownBot, listManifests } = require('./agents/manifest');
const { createHash } = require('node:crypto');
// 默认工具必须按「Agent 实际启用配置 ∩ Manifest」取交集：Router 用实际配置
// 校验 allowedTools，只用静态 Manifest 生成默认值会把已禁用的可选工具带进去，
// 导致整个派发被 task_not_allowed 拒绝。
const { publicConfig } = require('./agents/config');
// Phase 1 交付物 1：创建/排队统一走唯一编排入口（内部复用 Router，不另起一套）。
const orchestrator = require('./agents/orchestrator');
const mainSessions = require('./sessions');
const { textLength } = require('./text-utils');
const deliveryGuard = require('./agent-delivery-guard');
// 阶段 5B P1：开关关闭时不向模型推荐未启用的办公工具/交付契约。
const officeGenerate = require('./tool-office-generate');
const OFFICE_ENABLED = officeGenerate.isEnabled();
const OFFICE_TASK_TYPE = 'office.file.generate';
// 不传 allowedTools 时，办公任务默认只申请生成与只读检索工具：
// 不包含 workspace_write（避免触发写入审批），也避免全量白名单被工具上限
// 截断后丢掉 office_generate。
const OFFICE_DEFAULT_TOOLS = Object.freeze([
  'office_generate',
  'knowledge_search',
  'workspace_list',
  'workspace_read',
]);
const { REQUIRED_DELIVERABLES } = require('./agents/manifest');
const OFFICE_KIND = 'office.bundle.v1';
const DELIVERABLES_MAX = 8;

const GOAL_MAX = 2000;
const CONTEXT_MAX = 8000;
const ALLOWED_TOOLS_MAX = 6;
// 路由错误码 → 工具错误码。旧调用方依赖 bot_not_ready 等既有短码，
// 适配器负责翻译，不把控制面内部错误码暴露给模型。
const TOOL_ERROR_CODES = Object.freeze({
  agent_not_available: 'bot_not_ready',
  agent_not_found: 'bot_not_ready',
  capability_not_found: 'invalid_task_type',
  tool_not_allowed: 'invalid_args',
  invalid_task: 'invalid_args',
  agent_queue_full: 'agent_queue_full',
});

// 历史 memory.* 任务类型仍存在于 manifest 里做存量兼容，但新任务一律由主控
// 直接处理记忆：不得再通过 delegate_to_bot 创建。
function isLegacyMemoryTaskType(taskType) {
  return typeof taskType === 'string' && taskType.startsWith('memory.');
}

/**
 * 目标 Agent 实际可用的工具 = 运行配置的白名单 ∩ Manifest。
 * 读取失败返回 null，由调用方对办公任务 fail-closed。
 */
function effectiveAgentTools(botId, manifest) {
  try {
    const config = publicConfig(botId);
    const configured = Array.isArray(config.toolAllowlist) ? config.toolAllowlist : [];
    return manifest.toolAllowlist.filter(name => configured.includes(name));
  } catch (_) {
    return null;
  }
}

function delegatableTaskTypes() {
  return listManifests()
    .map(manifest => ({
      botId: manifest.botId,
      taskTypes: (manifest.acceptedTaskTypes || []).filter(
        taskType => !isLegacyMemoryTaskType(taskType)
      ),
    }))
    .filter(item => item.taskTypes.length);
}

const TASK_TYPE_GUIDE = delegatableTaskTypes()
  .map(item => `${item.botId}: ${item.taskTypes.join(' / ')}`)
  .join('；');

const BOT_ID_GUIDE = delegatableTaskTypes()
  .map(item => item.botId)
  .join(' / ');

function validate(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, error: '参数必须是 JSON 对象' };
  }
  const botId = typeof args.botId === 'string' ? args.botId.trim() : '';
  if (!botId) {
    return {
      ok: false,
      error: `缺少必填参数 botId（可选：${BOT_ID_GUIDE}）；不确定目标 Agent 时先问用户`,
    };
  }
  if (!isKnownBot(botId)) {
    return { ok: false, error: `未知的 Agent：${botId}` };
  }
  const manifest = getManifest(botId);
  const agentTools = effectiveAgentTools(botId, manifest);
  if (isLegacyMemoryTaskType(args.taskType)) {
    return {
      ok: false,
      error: '长期记忆由主控 Agent 直接处理，不要委派给子 Agent',
    };
  }
  if (!manifest.acceptedTaskTypes.includes(args.taskType)) {
    return { ok: false, error: `taskType 不在 ${botId} 受理范围` };
  }
  // 办公交付任务类型的契约由服务端按任务类型强制注入；开关关闭时不允许派发，
  // 否则任务注定无法完成（工具根本没注册）。
  if (args.taskType === OFFICE_TASK_TYPE && !OFFICE_ENABLED) {
    return { ok: false, error: '办公文件工具未启用，不能派发 office.file.generate 任务' };
  }
  if (args.taskType === OFFICE_TASK_TYPE && args.expectedDeliverables !== undefined) {
    const declared = Array.isArray(args.expectedDeliverables) ? args.expectedDeliverables : null;
    const required = REQUIRED_DELIVERABLES[OFFICE_TASK_TYPE] || [];
    if (
      !declared ||
      declared.length !== required.length ||
      declared.some(kind => !required.includes(kind))
    ) {
      return {
        ok: false,
        error: `office.file.generate 的交付契约由服务端固定为 ${required.join('、')}；请省略该参数或原样声明`,
      };
    }
  }
  const goal = typeof args.goal === 'string' ? args.goal.trim() : '';
  if (!goal) return { ok: false, error: '缺少必填参数 goal' };
  if (textLength(goal) > GOAL_MAX) {
    return { ok: false, error: `goal 超过 ${GOAL_MAX} 字上限` };
  }
  const context =
    typeof args.context === 'string' ? args.context.trim() : '';
  if (textLength(context) > CONTEXT_MAX) {
    return { ok: false, error: `context 超过 ${CONTEXT_MAX} 字上限` };
  }
  // 交付契约是显式声明，不根据 allowedTools 推断：
  // 工具可见 ≠ 这个任务必须交付文件（普通任务不受影响）。
  let expectedDeliverables = null;
  if (args.expectedDeliverables !== undefined) {
    if (
      !Array.isArray(args.expectedDeliverables) ||
      !args.expectedDeliverables.length
    ) {
      return { ok: false, error: 'expectedDeliverables 必须是非空数组' };
    }
    if (args.expectedDeliverables.length > DELIVERABLES_MAX) {
      return { ok: false, error: 'expectedDeliverables 数量超限' };
    }
    const kinds = [];
    for (const kind of args.expectedDeliverables) {
      if (typeof kind !== 'string' || !kind.trim() || kind.trim().length > 40) {
        return { ok: false, error: 'expectedDeliverables 只能是非空产物 kind（≤40 字符）' };
      }
      kinds.push(kind.trim());
    }
    if (kinds.includes(OFFICE_KIND) && !OFFICE_ENABLED) {
      return { ok: false, error: '办公文件工具未启用，不能声明该交付要求' };
    }
    expectedDeliverables = [...new Set(kinds)];
  }

  let allowedTools = null;
  if (args.allowedTools !== undefined) {
    if (!Array.isArray(args.allowedTools) || !args.allowedTools.length) {
      return { ok: false, error: 'allowedTools 必须是非空数组' };
    }
    if (args.allowedTools.length > ALLOWED_TOOLS_MAX) {
      return { ok: false, error: 'allowedTools 数量超限' };
    }
    // 显式请求严格校验：只允许实际启用（配置 ∩ Manifest）的工具，
    // 不静默扩大或改写权限；Router 也会按同一集合复核。
    const allowed = new Set(agentTools || manifest.toolAllowlist);
    for (const name of args.allowedTools) {
      if (typeof name !== 'string' || !allowed.has(name)) {
        return { ok: false, error: `allowedTools 超出 ${botId} 当前启用的能力范围` };
      }
    }
    allowedTools = [...new Set(args.allowedTools)];
  }
  if (args.taskType === OFFICE_TASK_TYPE && allowedTools === null) {
    if (!Array.isArray(agentTools)) {
      return {
        ok: false,
        error: '无法读取 executor 的 Agent 工具配置，不能安全派发办公交付任务',
      };
    }
    allowedTools = OFFICE_DEFAULT_TOOLS.filter(name => agentTools.includes(name));
    if (!allowedTools.includes('office_generate')) {
      return {
        ok: false,
        error: 'executor 的 Agent 配置未启用 office_generate，无法派发办公交付任务',
      };
    }
  }
  // 办公交付任务必须保留 office_generate。显式收窄把它排除时直接拒绝，
  // 避免创建一个注定以 office_delivery_missing 失败的任务。
  // 不传 allowedTools 时由运行层按任务类型优先保留（manifest.prioritizeTaskTools）。
  if (
    args.taskType === OFFICE_TASK_TYPE &&
    Array.isArray(allowedTools) &&
    !allowedTools.includes('office_generate')
  ) {
    return {
      ok: false,
      error: 'office.file.generate 任务必须保留 office_generate 工具；请从 allowedTools 中移除该收窄，或显式包含 office_generate',
    };
  }
  return {
    ok: true,
    args: {
      botId,
      taskType: args.taskType,
      goal,
      ...(context ? { context } : {}),
      ...(allowedTools ? { allowedTools } : {}),
      ...(expectedDeliverables ? { expectedDeliverables } : {}),
    },
  };
}

const definition = Object.freeze({
  name: 'delegate_to_bot',
  description:
    '把一个明确的任务派发给已注册的小 Agent（researcher / executor / memory / reviewer）。' +
    `可派发的 botId 与任务类型：${TASK_TYPE_GUIDE}。` +
    '调用时必须同一次给全 botId、taskType、goal。' +
    '用户明确要求「派给子代理 / 让代理去做 / 交给别的 Agent」时，直接按任务类型选择最合适的 botId' +
    '（联网调研、资料整理 → researcher；执行操作、写文件 → executor）并立即调用，' +
    (OFFICE_ENABLED
      ? '需要交付文档或表格文件 → executor，taskType 用 office.file.generate；' +
        '该类型的交付契约（必须产出 office.bundle.v1）由服务端强制注入，' +
        '任务必须真的写出文件才算完成，模型口头声称不算，也不需要再传 expectedDeliverables。'
      : '') +
    '不要反问用户选哪个 Agent，更不要声称自己「没有子代理工具」；' +
    '只有用户完全没提代理、你也判断不了该不该派发时，才先向用户确认。' +
    '不会在当前轮同步返回执行结果，' +
    '任务完成后结果会自动写入当前会话；需要确认进度时用 get_bot_task_status(taskId) 查询，不要编造任务状态。' +
    '长期记忆的查询与写入由主控 Agent 自己用 memory_search / memory_remember 完成，不要用此工具处理记忆。',
  parameters: Object.freeze({
    type: 'object',
    properties: Object.freeze({
      botId: Object.freeze({
        type: 'string',
        description: '目标 Agent 的 botId：researcher / executor / memory / reviewer',
      }),
      taskType: Object.freeze({
        type: 'string',
        description:
          `任务类型；必须是目标 Agent 受理的类型。可选值：${TASK_TYPE_GUIDE}。` +
          (OFFICE_ENABLED
            ? '需要交付文件时用 executor 的 office.file.generate（服务端已固定交付契约）。'
            : ''),
      }),
      expectedDeliverables: Object.freeze({
        type: 'array',
        items: Object.freeze({ type: 'string' }),
        maxItems: DELIVERABLES_MAX,
        description: OFFICE_ENABLED
          ? '可选：声明本任务必须交付的产物 kind，例如 ["office.bundle.v1"]。' +
            '声明后任务完成前必须存在对应产物并复核文件字节，不能只靠模型回复声称已生成。'
          : '可选：声明本任务必须交付的产物 kind（当前未启用办公文件交付能力）。',
      }),
      goal: Object.freeze({
        type: 'string',
        description: '要目标 Agent 完成的目标',
        maxLength: GOAL_MAX,
      }),
      context: Object.freeze({
        type: 'string',
        description: '主控认为任务所需的最小上下文；不要把整段对话复制进来',
        maxLength: CONTEXT_MAX,
      }),
      allowedTools: Object.freeze({
        type: 'array',
        items: Object.freeze({ type: 'string' }),
        maxItems: ALLOWED_TOOLS_MAX,
        description:
          '可选：进一步收窄本任务可用的工具（须在目标 Agent 白名单内）。' +
          (OFFICE_ENABLED
            ? '省略时办公任务默认使用 office_generate + 只读检索工具；收窄后目标 Agent 只能用列出的工具，office.file.generate 任务必须包含 office_generate。'
            : ''),
      }),
    }),
    required: Object.freeze(['botId', 'taskType', 'goal']),
  }),
  timeoutMs: 5000,
  readOnly: false,
  risk: 'reversible_write',
  validate,
  async handler(args, context) {
    const checked = validate(args);
    if (!checked.ok) {
      return { ok: false, code: 'invalid_args', error: checked.error };
    }
    // 使用校验后的规范参数：botId/goal 已 trim，allowedTools 已去重。
    const normalized = checked.args;
    const hasBoundTaskContext = Boolean(
      context && context.taskId && context.taskType
    );
    const sourceText = context && typeof context.userText === 'string' ? context.userText : '';
    const sourceIntent = deliveryGuard.detectDeliveryIntent(sourceText);
    if (!hasBoundTaskContext && deliveryGuard.isFileExecutionForbidden(sourceText)) {
      return {
        ok: false,
        code: 'file_execution_not_requested',
        error: '本轮原文仅为能力咨询、说明或明确暂不执行；不得创建后台任务。',
      };
    }
    if (
      !hasBoundTaskContext &&
      normalized.taskType === OFFICE_TASK_TYPE &&
      sourceIntent.officeDeliveryRequested !== true
    ) {
      return {
        ok: false,
        code: 'office_delivery_not_requested',
        error: '本轮原文没有明确要求生成或转换办公文件，不得派发办公交付任务。',
      };
    }
    const target = getManifest(normalized.botId);
    const mainSessionId =
      context && typeof context.sessionId === 'string' ? context.sessionId.trim() : '';
    if (!mainSessionId || !mainSessions.getSession(mainSessionId)) {
      return {
        ok: false,
        code: 'session_required',
        error: '派发任务需要当前主控会话',
      };
    }

    // 兼容适配器：工具 schema 与成功返回形状保持不变，创建/排队统一走编排入口。
    const fromOfficeChat = normalized.taskType === OFFICE_TASK_TYPE && Boolean(context.chatModel);
    const idempotencyKey = fromOfficeChat && context.userMessageId
      ? 'office-chat-' + createHash('sha256')
        .update(JSON.stringify([mainSessionId, context.userMessageId]))
        .digest('hex')
      : null;
    try {
      const { task, idempotent, approval } = orchestrator.orchestrate(
        {
          agentId: normalized.botId,
          capability: normalized.taskType,
          taskType: normalized.taskType,
          goal: normalized.goal,
          context: normalized.context || '',
          expectedDeliverables: normalized.expectedDeliverables || null,
          allowedTools: normalized.allowedTools || null,
          // 父会话同时是委派任务的记忆 scope；Bot session 只承载执行轨迹。
          parentSessionId: mainSessionId,
          parentMessageId: context.userMessageId || null,
          parentUserText: context.userText || '',
          // 记忆归属用户由运行时注入的可信身份决定（Worker 按用户级读记忆）。
          parentUserId: context.userId || null,
          chatModel: fromOfficeChat ? context.chatModel : null,
          idempotencyKey,
        },
        { source: 'delegate_to_bot' }
      );

      return {
        ok: true,
        taskId: task.taskId,
        botId: task.botId,
        taskType: task.taskType,
        expectedDeliverables: task.expectedDeliverables || null,
        status: task.status,
        sessionId: task.sessionId,
        parentSessionId: mainSessionId,
        routeId: task.route ? task.route.routeId : null,
        path: task.route ? task.route.path : null,
        idempotent: idempotent === true,
        resultPending: true,
        // W3：写入型任务在派发阶段就停在 waiting_approval；模型必须告诉用户
        // 去批准，不能把“已提交”说成“已执行”。
        approvalRequired: Boolean(approval),
        approvalId: approval ? approval.approvalId : task.writeApprovalId || null,
        summary: approval
          ? `已创建 ${target.displayName}（${target.botId}）写入任务，等待用户批准后才会执行。`
          : fromOfficeChat
            ? '任务已进入后台，结果会自动回到当前对话。请自然回应，文件未验证前不要说已经做好。'
            : `已提交给 ${target.displayName}（${target.botId}），状态与结果可从任务页或当前会话接收。`,
      };
    } catch (error) {
      if (error && typeof error.code === 'string' && TOOL_ERROR_CODES[error.code]) {
        return {
          ok: false,
          code: TOOL_ERROR_CODES[error.code],
          error: error.message || '派发任务失败',
        };
      }
      throw error;
    }
  },
});

module.exports = { definition, validate };
