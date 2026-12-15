/**
 * 云岫 Bluebird — Agent 编排模块（agent-runtime.js）
 *
 * 职责（任务书）：工具注册、参数校验、执行、结果回传、调用轮数限制、
 * 超时、去重和错误处理。**不做**聊天编排（那在 index.js 的路由里）、
 * **不做**落盘与回复清洗（那在 completeChatTurn 里）。
 *
 * 执行安全硬约束：
 * - 轮数硬上限：一次 Agent 流程最多 MAX_ROUNDS 次模型调用，末轮强制
 *   不带 tools 收尾——模型再想调用工具也没有机会，从结构上杜绝无限循环。
 *   例外：模型把调用写成正文封装（见 textual-tool-calls.js）时，末轮仍会
 *   执行解析出的调用（工具预算内）并用剩余正文收尾，不追加模型轮次；
 * - 工具超时硬边界：Promise.race + AbortController。超时即 abort 通知
 *   handler 停止后台工作并立即返回 timeout 结果，不是"停止等待"而已；
 *   handler 迟到的 resolve/reject 被显式吞掉，不会变成 unhandled rejection；
 * - 去重：同一请求内，同一工具 + 同一组规范化参数直接复用上次结果；
 * - 错误隔离：未知工具 / 参数非法 / 工具异常 / 超时全部转为结构化
 *   { ok:false, code } 结果回传给模型，由模型决定下一步，绝不崩溃聊天；
 * - 断连：每一轮模型调用前检查 isClientGone，断开后绝不发起下一轮。
 *
 * 中间轮消息（assistant tool_calls + tool 结果）只存在于请求内存，
 * 由调用方自行决定是否落盘——index.js 的约定是：绝不落盘。
 *
 * 紧急关闭开关：BLUEBIRD_AGENT_TOOLS=1 开启，其它任意值（含未设置）
 * 均为关闭，**默认关闭**。每请求经 agentToolsEnabled() 重新读取，
 * 进程内修改环境变量即时生效；状态变化打 warn 日志。
 */
const crypto = require('crypto');
const { tagModelMessage } = require('./context/projection');

const crashHook = require('./agents/crash-hook');
const failOpenPolicy = require('./agents/failopen-policy');
const circuitBreaker = require('./agents/circuit-breaker');
const { createChatCompletion } = require('./model-adapter');
const monitoring = require('./monitoring');
const memorySearchTool = require('./tool-memory-search');
const memoryRememberTool = require('./tool-memory-remember');
const knowledgeSearchTool = require('./tool-knowledge-search');
const delegateToBotTool = require('./tool-dispatch-bot');
const taskStatusTool = require('./tool-task-status');
const cancelBotTaskTool = require('./tool-cancel-bot-task');
const decideBotApprovalTool = require('./tool-decide-bot-approval');
const readToolResultTool = require('./tool-read-result');
const searchPastMessagesTool = require('./tool-search-past-messages');
const { TOOL_RESULT_MAX, buildToolMessageContent } = require('./tool-result-message');
const { truncateText } = require('./text-utils');
const { buildPolicyInstruction } = require('./agent-policy');
const { parseTextualToolCalls, stripToolProtocolText } = require('./textual-tool-calls');
const { sanitizeToolEvidence } = require('./tool-step');
const {
  requiresReadBack,
  requiresDelegation,
  preferredReadBackTool,
} = require('./tool-postcondition');
const {
  detectExplicitMemoryIntent,
  detectMemoryCorrectionIntent,
} = require('./memory-evidence');

function requiresMemoryWrite(userText) {
  return detectExplicitMemoryIntent(userText) || detectMemoryCorrectionIntent(userText);
}

// ---- 可调参数（环境变量，加载时读取；开关除外——开关每请求重读） ----
// 逐个显式读取（不用动态 process.env[name]：既让 lint 的
// expo/no-dynamic-env-var 满意，也让每个开关在代码里可 grep）。

function clampIntEnv(raw, fallback, min, max, name) {
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    console.warn(
      `[agent] ${name} 取值非法（${raw}），已回退默认 ${fallback}（允许 ${min}-${max}）`
    );
    return fallback;
  }
  return n;
}

// 一次 Agent 流程的模型调用硬上限。末轮强制无 tools 收尾，
// 因此小于 2 时工具永远不会被执行——加载时钳到 >= 2。
const MAX_ROUNDS = Math.max(
  2,
  clampIntEnv(process.env.BLUEBIRD_AGENT_MAX_ROUNDS, 3, 2, 5, 'BLUEBIRD_AGENT_MAX_ROUNDS')
);
// 未在工具定义里声明 timeoutMs 时的兜底超时。
const TOOL_TIMEOUT_DEFAULT = clampIntEnv(
  process.env.BLUEBIRD_AGENT_TOOL_TIMEOUT_MS,
  5000,
  500,
  30000,
  'BLUEBIRD_AGENT_TOOL_TIMEOUT_MS'
);
const TOOL_RISKS = new Set(['read', 'reversible_write', 'high_risk']);

// ---- 紧急关闭开关 ----

function agentToolsEnabled() {
  return process.env.BLUEBIRD_AGENT_TOOLS === '1';
}

let lastSwitchState = agentToolsEnabled();

if (lastSwitchState) {
  console.log(
    '[agent] BLUEBIRD_AGENT_TOOLS=1：Agent 工具调用已启用（每请求重新判断，进程内改环境变量即时生效）'
  );
}

function logSwitchIfChanged() {
  const now = agentToolsEnabled();
  if (now !== lastSwitchState) {
    console.warn(
      `[agent] 开关状态变化：${lastSwitchState ? '开' : '关'} -> ${now ? '开' : '关'}（即时生效，无需重启）`
    );
    lastSwitchState = now;
  }
}

// 每个聊天请求都调用一次（与是否走 Agent 路径无关）：
// 关闭期间的开关变化也要能被发现，否则 lastSwitchState 会staleness。
function noteSwitchObservation() {
  logSwitchIfChanged();
}

// ---- 工具注册表（服务端白名单） ----

const TOOL_NAME_RE = /^[a-z][a-z0-9_]{0,39}$/;
const tools = new Map();

function registerTool(definition) {
  if (!definition || typeof definition !== 'object') {
    throw new TypeError('[agent] 工具定义必须是对象');
  }

  const {
    name,
    description,
    parameters,
    validate,
    handler,
    timeoutMs,
    readOnly,
    risk,
    failOpenEligible,
    pendingConfirmation,
    callOnly,
  } = definition;

  if (!TOOL_NAME_RE.test(name || '')) {
    throw new TypeError(`[agent] 非法工具名：${name}`);
  }
  if (typeof description !== 'string' || !description.trim()) {
    throw new TypeError(`[agent] 工具缺少 description：${name}`);
  }
  if (!parameters || typeof parameters !== 'object') {
    throw new TypeError(`[agent] 工具缺少 parameters：${name}`);
  }
  if (typeof validate !== 'function') {
    throw new TypeError(`[agent] 工具缺少 validate()：${name}`);
  }
  if (typeof handler !== 'function') {
    throw new TypeError(`[agent] 工具缺少 handler()：${name}`);
  }
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    throw new TypeError(`[agent] 工具 timeoutMs 非法：${name}`);
  }
  if (readOnly !== undefined && typeof readOnly !== 'boolean') {
    throw new TypeError(`[agent] 工具 readOnly 必须是布尔值：${name}`);
  }

  const resolvedRisk =
    risk === undefined ? (readOnly === true ? 'read' : 'reversible_write') : risk;
  if (!TOOL_RISKS.has(resolvedRisk)) {
    throw new TypeError(`[agent] 工具 risk 非法：${name}`);
  }

  if (failOpenEligible !== undefined && typeof failOpenEligible !== 'boolean') {
    throw new TypeError(`[agent] 工具 failOpenEligible 必须是布尔值：${name}`);
  }
  // pendingConfirmation：主聊直连路径的「写前确认」流（任务书接法 a）——true 时
  // 高风险工具在主聊放行到 handler 创建待确认写入，其余路径仍 deny-only。
  if (pendingConfirmation !== undefined && typeof pendingConfirmation !== 'boolean') {
    throw new TypeError(`[agent] 工具 pendingConfirmation 必须是布尔值：${name}`);
  }

  // failOpenEligible：该工具是否作为"预授权动作"参与 allowlist 判定（§33）。
  // 默认 false：未登记的工具保持既有语义，不会被 allowlist 判定接管。
  tools.set(name, {
    ...definition,
    risk: resolvedRisk,
    failOpenEligible: failOpenEligible === true,
    callOnly: callOnly === true,
  });
}

function unregisterTool(name) {
  tools.delete(String(name || ''));
}

function policyAllowsTool(policy, name) {
  if (!policy) return true;
  if (policy.mode === 'answer_only') return false;
  const allowed = policy.tools && policy.tools.allowedTools;
  return allowed === null || allowed === undefined || allowed.includes(name);
}

// 转成 OpenAI Chat Completions 的 tools 入参格式。
// 传入策略时只暴露服务端已注册且被策略允许的工具；不能靠策略注册新工具。
function listToolSpecs(policy = null) {
  const explicitlyAllowed = policy && policy.tools ? policy.tools.allowedTools : null;
  return [...tools.values()]
    .filter(def => policyAllowsTool(policy, def.name))
    // 通话专用工具只在策略显式列出时暴露；普通聊天 allowedTools=null 时不出现。
    .filter(
      def =>
        !def.callOnly ||
        (Array.isArray(explicitlyAllowed) && explicitlyAllowed.includes(def.name))
    )
    .map(def => ({
      type: 'function',
      function: {
        name: def.name,
        description: def.description,
        parameters: def.parameters,
      },
    }));
}

function listToolMetadata({ includeCallOnly = false } = {}) {
  return [...tools.values()]
    .filter(def => includeCallOnly || !def.callOnly)
    .map(def => ({
    name: def.name,
    description: def.description,
    readOnly: def.readOnly === true,
    risk: def.risk,
    timeoutMs: def.timeoutMs || TOOL_TIMEOUT_DEFAULT,
  }));
}

// 启动即注册记忆只读检索与受控写入工具。
registerTool(memorySearchTool.definition);
registerTool(memoryRememberTool.definition);
registerTool(knowledgeSearchTool.definition);
registerTool(delegateToBotTool.definition);
registerTool(taskStatusTool.definition);
registerTool(cancelBotTaskTool.definition);
registerTool(decideBotApprovalTool.definition);
registerTool(readToolResultTool.definition);
registerTool(searchPastMessagesTool.definition);
// 轮 W：web 工具（DeepSeek Tools API，与对话 provider 共用同一把钥匙）。
// 钥匙未配置则不注册——模型不声明也不派发（DSH readiness 口径）。
const webTools = require('./tool-web');
if (webTools.isConfigured()) {
  registerTool(webTools.webSearchDefinition);
  registerTool(webTools.webFetchDefinition);
}
// 任务书 2026-11-18：工作区文件工具。默认关，BLUEBIRD_WORKSPACE_TOOLS=1 才注册；
// 注册后同样受 BLUEBIRD_AGENT_TOOLS 总开关与 Agent 策略约束。
// workspace_write 标 risk:'high_risk'——运行层既有 deny-only confirmation_required
// 语义就是它的「写前确认」，在用户确认协议接上之前不会被任何路径执行。
const workspaceTools = require('./tool-workspace');
// P1：结构化操作三工具。ops 不直接依赖 tool-workspace / monitoring（二者在 SCC 圈内），
// 由这里注入同一套实现，避免新模块入圈。
const workspaceOps = require('./tool-workspace-ops');
workspaceOps.bindWorkspaceOps({
  workspace: workspaceTools,
  recordWorkspaceOp: payload => monitoring.recordWorkspaceOp(payload),
});
// P2：命令执行工具。双开关（BLUEBIRD_WORKSPACE_TOOLS + BLUEBIRD_WORKSPACE_EXEC_ALLOW），
// 默认不注册；同样用注入避免新模块进入 scc 圈。
const workspaceExec = require('./tool-workspace-exec');
workspaceExec.bindWorkspaceExec({
  workspace: workspaceTools,
  recordWorkspaceOp: payload => monitoring.recordWorkspaceOp(payload),
});
if (workspaceExec.isEnabled()) {
  registerTool(workspaceExec.workspaceExecDefinition);
}
// P4：只读 git 工具。复用 exec 的双开关；只给主聊（MEMORY_BOT_TOOLS 不含它）。
const workspaceGit = require('./tool-workspace-git');
workspaceGit.bindWorkspaceGit({ workspace: workspaceTools });
if (workspaceGit.isEnabled()) {
  registerTool(workspaceGit.workspaceGitDefinition);
}
if (workspaceTools.isEnabled()) {
  registerTool(workspaceTools.workspaceListDefinition);
  registerTool(workspaceTools.workspaceReadDefinition);
  registerTool(workspaceTools.workspaceWriteDefinition);
  registerTool(workspaceOps.workspaceEditDefinition);
  registerTool(workspaceOps.workspaceMoveDefinition);
  registerTool(workspaceOps.workspaceDeleteDefinition);
}

// 任务书 2026-11-21：技能系统。BLUEBIRD_SKILLS=1 才注册 load_skill（只读）；
// 系统提示词的技能清单块由 index.js 用同一 flag 控制；仍受 BLUEBIRD_AGENT_TOOLS 总开关约束。
const skillsTool = require('./tool-skill');
if (skillsTool.isEnabled()) {
  registerTool(skillsTool.loadSkillDefinition);
}

// 阶段 5B：办公文件生成。默认不注册（BLUEBIRD_OFFICE_TOOLS=1 才注册），
// 且登记为 callOnly：只有任务策略显式列出时才出现在模型工具清单里，
// 主控直聊（allowedTools=null）看不到它。用户入口留到 5C。
const officeGenerateTool = require('./tool-office-generate');
if (officeGenerateTool.isEnabled()) {
  registerTool(officeGenerateTool.definition);
}

// 任务书 2026-11-22：Agent Mail 工具。agently-cli 已安装才注册（isConfigured
// 探测 CLI 可执行；登录态在执行期 fail-closed→mail_not_authorized）；仍受
// BLUEBIRD_AGENT_TOOLS 总开关与 Agent 策略约束。mail_send/mail_reply 走
// reversible_write 直通——Owner 拍板：免点击确认、聊天卡片可见、口头修正
// （单用户信任模型；语义取舍见 tool-mail.js 头注）。
const mailTools = require('./tool-mail');
if (mailTools.isConfigured()) {
  for (const def of mailTools.mailDefinitions) registerTool(def);
}

// ---- 工具执行 ----

class ToolTimeoutError extends Error {}

// 稳定序列化：键排序，保证"同一组参数"在不同键序下得到同一去重键。
function stableStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys
    .map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
    .join(',')}}`;
}

function buildToolSummary(result) {
  if (typeof result.summary === 'string' && result.summary) {
    return result.summary;
  }
  return result.ok ? '执行成功' : result.error || '执行失败';
}

// 把 OpenAI 兼容流式响应收束成与一次性 completion 相同的结构；
// 文本增量实时交给 onDelta，工具调用参数只在本地累积，不发送给客户端。
async function consumeCompletionStream(stream, onDelta) {
  let content = '';
  const calls = new Map();
  let finishReason = null;
  let upstreamModel = null;
  // 工具轮的正文是过程旁白（「我先去查一下」），不能作为正式 delta 下发。
  // 首片先扣住：确认这一轮不出现 tool_calls 之后才转成实时流，之后逐片直发。
  let toolCallSeen = false;
  let firstChunkSeen = false;
  let heldText = '';
  let textForwarded = false;

  const forward = text => {
    if (typeof onDelta !== 'function' || !text) return;
    try {
      onDelta(text);
      textForwarded = true;
    } catch (_) {
      // 客户端写失败不应破坏模型流；调用方用 abortSignal 终止。
    }
  };

  for await (const chunk of stream) {
    const choice = chunk && Array.isArray(chunk.choices) ? chunk.choices[0] : null;
    if (!choice) continue;
    if (typeof chunk.model === 'string' && !upstreamModel) upstreamModel = chunk.model;
    const delta = choice.delta || {};
    if (typeof delta.content === 'string' && delta.content) {
      content += delta.content;
      if (toolCallSeen) {
        // 已判定是工具轮：后续旁白只计入本轮文本，不实时下发。
      } else if (!firstChunkSeen) {
        heldText += delta.content;
      } else {
        if (heldText) {
          forward(heldText);
          heldText = '';
        }
        forward(delta.content);
      }
    }
    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) {
      toolCallSeen = true;
      heldText = '';
      for (const part of delta.tool_calls) {
        const index = Number.isInteger(part.index) ? part.index : 0;
        const current = calls.get(index) || {
          id: '',
          type: 'function',
          function: { name: '', arguments: '' },
        };
        if (part.id && !current.id) current.id = part.id;
        if (part.function) {
          if (typeof part.function.name === 'string' && part.function.name) {
            if (!current.function.name) current.function.name = part.function.name;
            else if (current.function.name !== part.function.name) {
              current.function.name += part.function.name;
            }
          }
          if (typeof part.function.arguments === 'string') {
            current.function.arguments += part.function.arguments;
          }
        }
        calls.set(index, current);
      }
    }
    if (choice.finish_reason) finishReason = choice.finish_reason;
    firstChunkSeen = true;
  }

  // 整轮只回了一片正文（常见于短答案）：扣住的那片在此补发。
  if (!toolCallSeen && heldText) {
    forward(heldText);
    heldText = '';
  }

  const toolCalls = [...calls.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([index, call], order) => ({
      id: call.id || `stream_call_${index}_${order}`,
      type: 'function',
      function: {
        name: call.function.name,
        arguments: call.function.arguments || '{}',
      },
    }))
    .filter(call => call.function.name);

  return {
    streamed: textForwarded,
    ...(upstreamModel ? { model: upstreamModel } : {}),
    choices: [
      {
        index: 0,
        finish_reason: finishReason || (toolCalls.length ? 'tool_calls' : 'stop'),
        message: {
          role: 'assistant',
          content: content || null,
          ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
        },
      },
    ],
    usage: null,
  };
}

/**
 * 执行单个工具调用。rawArgs 为模型给的原始 arguments（已 JSON.parse，
 * parse 失败时传 null）。返回结构化结果，绝不抛出。
 *
 * context: { sessionId, userText, userMessageId, cache, abortSignal? }
 *   userText/userMessageId 供受控记忆写入工具校验来源；
 *   abortSignal 为外部中止信号（客户端断连）：尽力早停；
 *   超时（timeoutMs）仍是硬边界，两者都通过同一个 AbortController
 *   通知 handler——handler 必须在可等待点检查 signal。
 */
// ---- fail-open 执行闸门（收口 C） ----
// 风险等级由服务端工具定义推导，不接受调用方自报降级。
const FAIL_OPEN_RISK = { read: 'R0', reversible_write: 'R1', high_risk: 'R3' };
const FAIL_OPEN_SCOPE_FIELDS = [
  'taskId',
  'planId',
  'planVersion',
  'targetScope',
  'subject',
  'environment',
  'resource',
];

function failOpenDigestOf(value) {
  return crypto.createHash('sha256').update(stableStringify(value)).digest('hex');
}

/**
 * 判定一次"预授权动作"是否放行。
 * - 作用域字段缺失（含老任务没有 planId/planVersion）→ fail-closed，不当作"无计划可继续"。
 * - R2/R3 一律不放行，allowlist 命中也不放行——它们必须走审批，不因命中白名单被绕过。
 * - 判定本身写审计（含 policyVersion）；审计写失败时 evaluate 返回 allowed=false。
 */
function evaluateFailOpenScope(def, scope, paramsDigest) {
  const riskLevel = FAIL_OPEN_RISK[def.risk] || 'R3';
  const missing = FAIL_OPEN_SCOPE_FIELDS.filter(
    key => scope[key] === null || scope[key] === undefined || scope[key] === ''
  );
  if (missing.length) {
    return {
      active: true,
      ok: false,
      code: 'failopen_scope_incomplete',
      reason: 'scope_incomplete',
      missing,
      policyVersion: failOpenPolicy.currentPolicyVersion(),
    };
  }
  const verdict = failOpenPolicy.evaluate({
    tool: def.name,
    operation: String(scope.operation || 'execute'),
    paramsDigest,
    targetScope: scope.targetScope,
    // 计划版本是任务记录里冻结的版本，不是调用方现算的版本。
    planVersion: String(scope.planVersion),
    subject: scope.subject,
    environment: scope.environment,
    resource: scope.resource,
    riskLevel,
    taskId: scope.taskId,
    runId: scope.runId || null,
    traceId: scope.traceId || null,
  });
  if (verdict.allowed === true) {
    return {
      active: true,
      ok: true,
      policyId: verdict.policyId,
      policyVersion: verdict.policyVersion,
      matchedRule: verdict.matchedRule,
      traceId: verdict.traceId,
    };
  }
  return {
    active: true,
    ok: false,
    code: riskLevel === 'R2' || riskLevel === 'R3' ? 'approval_required' : 'failopen_denied',
    reason: verdict.reason,
    policyVersion: verdict.policyVersion,
    traceId: verdict.traceId,
  };
}

async function executeToolCall(name, rawArgs, context) {
  const def = tools.get(String(name || ''));
  const policy = context && context.policy ? context.policy : null;
  const toolName = String(name || '');
  const round = context && Number.isInteger(context.round) ? context.round : 1;
  const monitor = monitoring.beginToolCall({
    toolName,
    round,
    readOnly: def ? def.readOnly === true : null,
    registered: Boolean(def),
  });
  const startedAt = Date.now();

  if (!def) {
    monitor.complete({
      ok: false,
      code: 'unknown_tool',
      durationMs: 0,
      executed: false,
    });
    return { ok: false, code: 'unknown_tool', error: `未注册的工具：${name}` };
  }

  // 通话专用工具的二次防线：即使模型凭空说出名字，非通话策略也不执行。
  if (def.callOnly) {
    const allowed = policy && policy.tools ? policy.tools.allowedTools : null;
    if (!Array.isArray(allowed) || !allowed.includes(def.name)) {
      monitor.complete({
        ok: false,
        code: 'tool_not_allowed',
        durationMs: 0,
        executed: false,
      });
      return { ok: false, code: 'tool_not_allowed', error: `当前策略不允许工具：${def.name}` };
    }
  }

  // Worker 工具权限网关：任务声明的工具集合由 Worker Runtime 注入，
  // 拒绝时回调审计钩子；参数与返回内容不进入审计。
  const authorizer =
    context && typeof context.authorizer === 'function' ? context.authorizer : null;
  if (authorizer) {
    const verdict = authorizer(def.name);
    if (!verdict || verdict.ok !== true) {
      const code = (verdict && verdict.code) || 'tool_not_allowed';
      monitor.complete({
        ok: false,
        code,
        durationMs: Date.now() - startedAt,
        executed: false,
      });
      if (typeof context.onToolDenied === 'function') {
        try {
          context.onToolDenied({
            name: def.name,
            code,
            detail: (verdict && verdict.detail) || null,
            ruleId: (verdict && verdict.ruleId) || null,
            policyVersion: (verdict && verdict.policyVersion) || null,
          });
        } catch (_) {
          // 审计失败不能改变拒绝结果。
        }
      }
      return { ok: false, code, error: '当前任务不允许调用该工具' };
    }
  }

  if (policy && !policyAllowsTool(policy, def.name)) {
    monitor.complete({
      ok: false,
      code: 'policy_tool_denied',
      durationMs: Date.now() - startedAt,
      executed: false,
    });
    return {
      ok: false,
      code: 'policy_tool_denied',
      error: '当前 Agent 策略不允许该工具',
    };
  }
  // 预授权动作的 allowlist 判定接在真实执行路径上：只有在工具登记为
  // failOpenEligible 且调用方给出冻结作用域时接管，其余工具保持既有语义。
  // R2/R3 分支先判：命中白名单也不执行，仍落回审批（confirmation/approval）。
  const failOpenScope =
    def.failOpenEligible === true && context && context.failOpen ? context.failOpen : null;
  if (failOpenScope && def.risk === 'high_risk') {
    const gate = evaluateFailOpenScope(def, failOpenScope, failOpenDigestOf(rawArgs ?? null));
    monitor.complete({
      ok: false,
      code: gate.code || 'approval_required',
      durationMs: Date.now() - startedAt,
      executed: false,
    });
    return {
      ok: false,
      code: gate.code || 'approval_required',
      error: '该动作风险等级不允许 fail-open，必须走审批',
      failOpenReason: gate.reason || null,
      policyVersion: gate.policyVersion ?? null,
    };
  }
  // 任务书接法 a（2026-11-19）：声明 pendingConfirmation 且 high_risk 的工具在
  // 主聊直连路径（有 sessionId+userText 来源、无任务执行器账本）放行到 handler
  // 创建待确认写入；pendingFlow 同时决定 handler 收到的 workspacePendingFlow——
  // 非 high_risk 工具即使误声明 pendingConfirmation 也永远进不了确认流
  // （oracle 低-3）。任务执行器/无来源上下文默认 deny-only；工具显式开启
  // autoConfirm（如 workspace_write + BLUEBIRD_WORKSPACE_AUTO_CONFIRM=1）时，
  // 任务侧与主聊共用同一套直写路径，沙箱/配额/扩展名校验不变。
  const pendingFlow =
    def.pendingConfirmation === true &&
    def.risk === 'high_risk' &&
    Boolean(context && context.sessionId) &&
    Boolean(context && context.userText) &&
    !(context && context.sideEffect);
  const autoConfirmFlow =
    def.pendingConfirmation === true &&
    def.risk === 'high_risk' &&
    typeof def.autoConfirm === 'function' &&
    def.autoConfirm() === true;
  // W3：委派任务只有在 workspace.write 审批执行后才会拿到这份授权。
  // 授权只代表“该任务可在工作区内写入”，路径/扩展名/总量仍由工具层与 scope 校验。
  // P2-5：授权按工具集合生效（writeAuth.tools）；无 tools 字段时回落「仅 workspace_write」
  // 老语义，既有 agent-write-approval 测试与既有任务不受影响。
  const writeAuth = context && context.writeAuthorization;
  const authTools = writeAuth && Array.isArray(writeAuth.tools) ? writeAuth.tools : null;
  const approvedWrite = authTools
    ? authTools.includes(def.name) &&
      writeAuth.approved === true &&
      typeof writeAuth.taskId === 'string' &&
      writeAuth.taskId.length > 0
    : def.name === 'workspace_write' &&
      writeAuth &&
      writeAuth.approved === true &&
      typeof writeAuth.taskId === 'string' &&
      writeAuth.taskId.length > 0;
  if (def.risk === 'high_risk' && !pendingFlow && !autoConfirmFlow && !approvedWrite) {
    monitor.complete({
      ok: false,
      code: 'confirmation_required',
      durationMs: Date.now() - startedAt,
      executed: false,
    });
    return {
      ok: false,
      code: 'confirmation_required',
      error: '高风险工具需要后端确认，当前没有已授权的确认流程',
    };
  }
  if (approvedWrite) {
    const rawContent = rawArgs && typeof rawArgs === 'object' ? rawArgs.content : '';
    const maxBytes =
      writeAuth.scope && Number.isInteger(writeAuth.scope.maxBytes)
        ? writeAuth.scope.maxBytes
        : null;
    const bytes = Buffer.byteLength(String(rawContent || ''), 'utf8');
    if (maxBytes !== null && bytes > maxBytes) {
      monitor.complete({
        ok: false,
        code: 'write_scope_exceeded',
        durationMs: Date.now() - startedAt,
        executed: false,
      });
      return {
        ok: false,
        code: 'write_scope_exceeded',
        error: `写入超出任务授权上限（${maxBytes} 字节，本次 ${bytes} 字节）`,
      };
    }
  }

  // 显式区分只读工具与有副作用的写入工具：写入工具必须在运行层拿到
  // 当前会话与用户原话，不能只依赖模型参数或 handler 内部兜底。
  if (def.readOnly === false && (!context || !context.sessionId || !context.userText)) {
    monitor.complete({
      ok: false,
      code: 'unauthorized_write',
      durationMs: Date.now() - startedAt,
      executed: false,
    });
    return {
      ok: false,
      code: 'unauthorized_write',
      error: '写入工具缺少当前会话或用户原话，已拒绝执行',
    };
  }

  if (rawArgs === null || rawArgs === undefined) {
    monitor.complete({
      ok: false,
      code: 'invalid_params',
      durationMs: Date.now() - startedAt,
      executed: false,
    });
    return { ok: false, code: 'invalid_params', error: '工具参数不是合法 JSON' };
  }

  const validated = def.validate(rawArgs);
  if (!validated.ok) {
    monitor.complete({
      ok: false,
      code: 'invalid_params',
      durationMs: Date.now() - startedAt,
      executed: false,
    });
    return { ok: false, code: 'invalid_params', error: validated.error };
  }

  // R0/R1 预授权动作：未命中 allowlist 一律拒绝执行（handler 不被调用），
  // 命中则继续执行——判定本身已写审计，含 policyVersion。
  if (failOpenScope) {
    const gate = evaluateFailOpenScope(def, failOpenScope, failOpenDigestOf(validated.args));
    if (gate.ok !== true) {
      monitor.complete({
        ok: false,
        code: gate.code,
        durationMs: Date.now() - startedAt,
        executed: false,
      });
      if (typeof context.onToolDenied === 'function') {
        try {
          context.onToolDenied({ name: def.name, code: gate.code, reason: gate.reason || null });
        } catch (_) {
          // 审计失败不能改变拒绝结果。
        }
      }
      return {
        ok: false,
        code: gate.code,
        error: 'fail-open 判定未放行，已拒绝执行',
        failOpenReason: gate.reason || null,
        policyVersion: gate.policyVersion ?? null,
      };
    }
  }

  // P2：副作用工具的幂等闸门。只有任务执行器（有 taskId）会注入 context.sideEffect，
  // 且只对 readOnly === false 的工具生效；无副作用工具不会多出账本行。
  const sideEffect = context.sideEffect && def.readOnly === false ? context.sideEffect : null;
  // 逃生阀：显式 dedupeKeyOverride 只参与幂等键，不进入工具参数与业务语义。
  const split = sideEffect
    ? sideEffect.splitOverride(validated.args)
    : { args: validated.args, override: null };
  const toolArgs = split.args;
  let ledgerOpKey = null;

  // 同请求去重：同工具 + 同规范化参数直接复用上次结果；
  // 带显式覆盖时按覆盖值区分，允许同一请求内真正执行两次相同参数。
  const dedupeKey = `${def.name}|${stableStringify(toolArgs)}${
    split.override ? `|#${split.override}` : ''
  }`;
  if (context.cache.has(dedupeKey)) {
    const cached = { ...context.cache.get(dedupeKey), deduped: true };
    const serializedCached = JSON.stringify(cached);
    monitor.complete({
      ok: cached.ok === true,
      code: cached.code || null,
      durationMs: Date.now() - startedAt,
      deduped: true,
      executed: false,
      resultBytes: serializedCached ? serializedCached.length : 0,
      truncated: serializedCached ? serializedCached.length > TOOL_RESULT_MAX : false,
    });
    return cached;
  }

  if (sideEffect) {
    const verdict = sideEffect.before({
      toolName: def.name,
      args: toolArgs,
      override: split.override,
    });

    if (verdict.mode === 'reuse') {
      const reused = {
        ...(verdict.result && typeof verdict.result === 'object' ? verdict.result : {}),
        ok: true,
        reused: true,
        opKey: verdict.opKey,
        resultDigest: verdict.resultDigest || null,
      };
      if (verdict.resultOmitted === true) reused.resultOmitted = true;
      context.cache.set(dedupeKey, reused);
      monitor.complete({
        ok: true,
        code: null,
        durationMs: Date.now() - startedAt,
        deduped: true,
        executed: false,
        resultBytes: JSON.stringify(reused).length,
      });
      return reused;
    }

    if (verdict.mode === 'blocked') {
      // 三类拒绝的语义不同，不能共用一句"账本不可用"：
      // unknown=可能已执行、fencing=资格失效、其余=账本本身不可用。
      const fencingBlocked = String(verdict.code || '').startsWith('fencing_') ||
        verdict.code === 'stale_generation';
      const blocked = {
        ok: false,
        code: verdict.code,
        error:
          verdict.code === 'side_effect_unknown'
            ? '该副作用可能已执行，已转入 recovery 等待人工核对'
            : fencingBlocked
              ? '写入资格已失效（代次被取代或撤销），副作用已阻止执行'
              : '幂等账本不可用，副作用已阻止执行',
      };
      monitor.complete({
        ok: false,
        code: blocked.code,
        durationMs: Date.now() - startedAt,
        executed: false,
      });
      return blocked;
    }

    ledgerOpKey = verdict.opKey;
  }

  // §26 工具维度熔断：窗口内故障率过高的工具不再执行（handler 一次都不调）。
  // 位置刻意在"本轮去重复用"与"幂等账本 reuse/blocked 短路"之后、
  // 超时与副作用 begin 之前：复用已有结果不需要工具健康，
  // 而只有真的要执行才需要熔断判断。
  const toolGate = circuitBreaker.guard(
    circuitBreaker.load(),
    { kind: 'tool', targetId: def.name },
    circuitBreaker.effectivePolicy()
  );
  if (!toolGate.allowed) {
    monitor.complete({
      ok: false,
      code: 'tool_circuit_open',
      durationMs: Date.now() - startedAt,
      executed: false,
    });
    // 不写入本轮去重缓存：熔断是暂时状态，缓存它会让同一请求里的后续尝试
    // 连"上游恢复了吗"都不再问一次，把一次熔断放大成整轮不可用。
    return {
      ok: false,
      code: 'tool_circuit_open',
      error: '该工具近期连续故障，已暂时熔断，请稍后重试',
      retryAfterMs: toolGate.retryAfterMs,
      breakerPolicyVersion: circuitBreaker.BREAKER_POLICY_VERSION,
    };
  }

  // 记账只覆盖"真的执行过"的结局；参数校验/权限拒绝根本没碰到工具本体。
  const recordToolOutcome = (ok, code) => {
    try {
      circuitBreaker.record({ kind: 'tool', targetId: def.name, ok, errorCode: ok ? null : code });
    } catch (error) {
      // 记账失败不能把一次已经完成的工具调用变成失败；状态读坏时下一次判定会显式抛错。
      console.warn('[agent] 工具熔断记账失败:', String(error.message || error).slice(0, 120));
    }
  };

  const timeoutMs =
    Number.isFinite(def.timeoutMs) && def.timeoutMs > 0
      ? def.timeoutMs
      : TOOL_TIMEOUT_DEFAULT;

  const controller = new AbortController();

  // 外部中止（客户端断连）：立即传播给 handler，尽早停止后台工作。
  // 监听器必须在本次工具调用结束时摘掉：once:true 只在信号真的触发时移除，
  // 而一次请求会连续调用十几次工具，监听器会在外部信号上不断累积
  // （Node 超过 10 个监听器就告警）。
  const externalSignal = context && context.abortSignal;
  let externalAbortHandler = null;
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalAbortHandler = () => controller.abort();
      externalSignal.addEventListener('abort', externalAbortHandler, {
        once: true,
      });
    }
  }

  let timer = null;
  let timedOut = false;

  // handler 的结果 / rejection 一律先在本层归一化：
  // ① 超时前抛错 → 转结构化 tool_error，不让异常冒泡到轮次编排；
  // ② 超时后迟到的 rejection → 静默丢弃，且不打"工具执行异常"告警（避免虚假告警）。
  //    注：本结构下 Promise.race 已为两个 promise 都挂上 rejection 处理，
  //    迟到 rejection 本身不会变成 unhandled rejection（已实测验证）；
  //    这里的作用是语义清晰 + 告警静默，不是"防崩进程"。
  const handlerPromise = Promise.resolve()
    .then(() =>
      def.handler(toolArgs, {
        sessionId: context.sessionId,
        memoryScopeSessionId: context.memoryScopeSessionId || context.sessionId,
        userId: context.userId || null,
        userText: context.userText,
        userMessageId: context.userMessageId,
        // 任务绑定标识：工具据此确认自己在「已绑定任务」的上下文里执行。
        taskId: context.taskId || null,
        runId: context.runId || null,
        getTask: typeof context.getTask === 'function' ? context.getTask : null,
        // 阶段 6A：当前任务的输出计划（工具只按它校验，不读别的任务）。
        outputPlan: Array.isArray(context.outputPlan) ? context.outputPlan : null,
        // 阶段 6B：任务截止时间，工具层据此压缩转换预算。
        deadlineAt: Number.isFinite(context.deadlineAt) ? context.deadlineAt : null,
        signal: controller.signal,
        workspacePendingFlow: pendingFlow === true,
      })
    )
    .catch(error => {
      // 超时之前的真实异常按工具错误处理；超时后的迟到异常静默吞掉
      if (timedOut) return undefined;
      console.error('[agent] 工具执行异常:', def.name, error && error.message);
      return { ok: false, code: 'tool_error', error: '工具内部错误' };
    });

  const timeoutPromise = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      // 硬边界：通知 handler 停止后台工作，而不是仅停止等待
      controller.abort();
      reject(new ToolTimeoutError());
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });

  // 失败/超时结果也写缓存：任务书去重规范要求"同请求内同工具同参数直接
  // 复用上次结果"（不区分成败）。缓存的是**失败结果**（ok:false），
  // 绝不把超时的不完整结果当成成功缓存；重试需求通过换参数满足。
  const remember = result => {
    context.cache.set(dedupeKey, result);
    return result;
  };

  try {
    const result = remember(await Promise.race([handlerPromise, timeoutPromise]));
    // P5 注入点：handler 已返回、结果尚未落账本 / 未写任务结果。
    crashHook.hold('tool.after-handler');
    // P2：真正执行完才补终态；执行前 begin 已落盘，崩溃时留下 started 会被判 recovery。
    if (sideEffect && ledgerOpKey) {
      sideEffect.after({
        opKey: ledgerOpKey,
        status: result.ok === true ? 'succeeded' : 'failed',
        result,
        errorCode: result.code || null,
      });
    }
    const serialized = JSON.stringify(result);
    monitor.complete({
      ok: result.ok === true,
      code: result.code || null,
      durationMs: Date.now() - startedAt,
      deduped: result.deduped === true,
      executed: true,
      resultBytes: serialized ? serialized.length : 0,
      truncated: serialized ? serialized.length > TOOL_RESULT_MAX : false,
    });
    recordToolOutcome(result.ok === true, result.code || null);
    return result;
  } catch (error) {
    if (timedOut || error instanceof ToolTimeoutError) {
      const result = remember({
        ok: false,
        code: 'tool_timeout',
        error: `工具执行超时（>${timeoutMs}ms），已中止`,
      });
      // 超时后 handler 可能仍在后台完成副作用：不能写 failed，只能写 unknown。
      if (sideEffect && ledgerOpKey) {
        sideEffect.after({
          opKey: ledgerOpKey,
          status: 'unknown',
          errorCode: result.code,
        });
      }
      monitor.complete({
        ok: false,
        code: result.code,
        durationMs: Date.now() - startedAt,
        executed: true,
      });
      // 超时算工具健康度故障：handler 被中断本身就说明它撑不住这个负载。
      recordToolOutcome(false, result.code);
      return result;
    }
    const result = remember({ ok: false, code: 'tool_error', error: '工具内部错误' });
    if (sideEffect && ledgerOpKey) {
      sideEffect.after({ opKey: ledgerOpKey, status: 'failed', errorCode: result.code });
    }
    monitor.complete({
      ok: false,
      code: result.code,
      durationMs: Date.now() - startedAt,
      executed: true,
    });
    recordToolOutcome(false, result.code);
    return result;
  } finally {
    if (timer) clearTimeout(timer);
    if (externalAbortHandler && externalSignal) {
      externalSignal.removeEventListener('abort', externalAbortHandler);
    }
  }
}

// 模型 tool_calls 条目归一化：补齐缺失 id（tool 消息必须与之对应），
// 统一 arguments 为字符串。usedIds 用于保证同一回合内 id 唯一：
// 模型重复给出同一个 id 时为后续调用生成新 id，assistant.tool_calls 与
// tool 回执始终使用同一份归一化结果，避免服务商因重复/悬空 id 拒收。
function normalizeToolCall(call, usedIds = null) {
  let id =
    typeof call.id === 'string' && call.id && (!usedIds || !usedIds.has(call.id))
      ? call.id
      : '';
  if (!id) {
    do {
      id = `call_${crypto.randomUUID()}`;
    } while (usedIds && usedIds.has(id));
  }
  if (usedIds) usedIds.add(id);

  return {
    id,
    type: 'function',
    function: {
      name: String((call.function && call.function.name) || ''),
      arguments:
        typeof call.function === 'object' &&
        call.function &&
        typeof call.function.arguments === 'string'
          ? call.function.arguments
          : '{}',
    },
  };
}

// 结论补轮失败时保留可诊断的错误信息（只用于结果/受控日志，绝不包含密钥）。
function describeConclusionError(error, credentialKey = null) {
  const code =
    (error && (error.kind || error.code || error.name)) || 'conclusion_retry_failed';
  const status =
    error && Number.isInteger(error.status) && error.status > 0 ? error.status : null;
  let message =
    error && typeof error.message === 'string' && error.message.trim()
      ? error.message.trim()
      : '结论补轮失败';
  if (typeof credentialKey === 'string' && credentialKey) {
    message = message.split(credentialKey).join('***');
  }
  message = message.replace(/sk-[A-Za-z0-9_-]{4,}/g, 'sk-***').replace(/\s+/g, ' ').slice(0, 200);
  return {
    code: String(code),
    ...(status === null ? {} : { status }),
    message,
  };
}

/**
 * 驱动一次 Agent 回合。
 *
 * 入参：
 *   providerId / modelId   模型目标（调用方已解析）
 *   messages               基础消息（system + 历史 + 当前用户消息）
 *   temperature / maxTokens / timeout   与普通聊天一致
 *   sessionId              工具 scope 用（记忆检索按会话隔离）
 *   isClientGone           断连探针；每一轮模型调用前检查
 *   onToolEvent            工具生命周期事件回调（SSE 用）
 *
 * 返回 { rawReply, toolSteps, rounds, completion }：
 *   rawReply    最终文本（交 completeChatTurn 清洗落盘）
 *   toolSteps   工具执行摘要数组（独立字段，禁敏感内容）
 *   rounds      实际模型调用轮数
 *   completion  末轮 completion（调用方取 model 回执）；断连未调用时为 null
 */
async function runAgentTurn({
  providerId,
  modelId,
  messages,
  sessionId,
  agentId = null,
  userId = null,
  userText = '',
  userMessageId = null,
  // 阶段 5B：任务绑定。委派任务传入 taskId/runId，工具据此在「已绑定任务的
  // 执行上下文」内工作（office_generate 缺 taskId 直接拒绝）；主控直聊不传，
  // 行为完全不变。
  taskId = null,
  runId = null,
  // 阶段 6A：任务的输出计划（仅办公制作任务有值）。工具据此核对模型提交的
  // 文件集合；普通任务为 null，行为完全不变。
  outputPlan = null,
  // 阶段 6B：任务截止时间（epoch ms），工具与 Worker 共用。
  deadlineAt = null,
  // 只读任务状态查询由组合层注入，避免工具模块依赖任务业务层。
  getTask = null,
  // 通话专用动作（取消任务 / 审批裁决）；普通聊天不传，行为不变。
  callTools = null,
  // 记忆作用域与对话作用域分开：委派任务用父主控会话作为记忆 scope，
  // 但工具轨迹、任务日志仍属于 Bot 自己的 session。
  memoryScopeSessionId = null,
  temperature = 0.8,
  maxTokens = 1200,
  timeout = 90000,
  policy = null,
  isClientGone,
  abortSignal,
  onToolEvent,
  onRequest,
  onToolResult,
  toolAuthorizer = null,
  onToolDenied = null,
  // 收口 C：任务执行器注入的"预授权作用域"（含任务冻结的 planVersion）。
  // 只对登记为 failOpenEligible 的工具生效；不传时行为完全不变。
  failOpen = null,
  // P2：任务执行器的副作用幂等闸门；主控直聊不传，行为完全不变。
  sideEffect = null,
  // W3：任务级写入授权；只有 workspace.write 审批执行后由 agents/runtime 传入。
  writeAuthorization = null,
  // W4：最终汇总轮仍有 pending 步骤时，服务端强制对应工具先补齐。
  forcedToolNames = [],
  credentialKey = null,
  stream = false,
  onDelta = null,
  // 委派任务要求"正文结论"：跑满轮次却只有工具回执时，再补一轮纯文本收尾。
  // 主控直聊不传，行为完全不变。
  requireConclusion = false,
}) {
  logSwitchIfChanged();

  const activePolicy = policy && typeof policy === 'object' ? policy : null;
  const specs = listToolSpecs(activePolicy);
  // 请求内上下文：中间轮 tool_calls / tool 消息只在这里，随请求消亡，
  // 绝不写入 sessions.json（落盘由调用方只收最终消息）。
  const conversation = messages.map(message => ({ ...message }));
  // 本回合已使用的 tool_call id（含历史消息），后续归一化避免重复 id。
  const usedToolCallIds = new Set();
  for (const message of conversation) {
    if (Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) {
        if (call && typeof call.id === 'string' && call.id) usedToolCallIds.add(call.id);
      }
    }
    if (message.role === 'tool' && typeof message.tool_call_id === 'string' && message.tool_call_id) {
      usedToolCallIds.add(message.tool_call_id);
    }
  }
  const instruction = buildPolicyInstruction(activePolicy);
  const toolSteps = [];
  const cache = new Map();

  const configuredRounds =
    activePolicy && activePolicy.budgets ? activePolicy.budgets.maxRounds : null;
  const maxRounds = Number.isInteger(configuredRounds)
    ? Math.min(MAX_ROUNDS, Math.max(2, configuredRounds))
    : MAX_ROUNDS;
  const maxToolCalls =
    activePolicy && activePolicy.tools && Number.isInteger(activePolicy.tools.maxToolCalls)
      ? activePolicy.tools.maxToolCalls
      : 12;
  const maxTotalMs =
    activePolicy && activePolicy.budgets && Number.isInteger(activePolicy.budgets.maxTotalMs)
      ? activePolicy.budgets.maxTotalMs
      : 90000;
  const maxReadOnlyRetries =
    activePolicy && activePolicy.tools && Number.isInteger(activePolicy.tools.maxReadOnlyRetries)
      ? activePolicy.tools.maxReadOnlyRetries
      : 0;
  const startedAt = Date.now();

  let completion = null;
  let rawReply = '';
  let rounds = 0;
  let stopReason = null;
  let toolCallCount = 0;
  let readOnlyRetries = 0;
  let streamedLive = false;
  let consecutiveFailures = 0;
  // 是否有工具回执已写入 conversation 但模型尚未在后续请求中看到。
  let toolResultsPending = false;
  // B-06：累计本次 Run 的供应商真实 usage（每轮一次）。供应商没回 usage 时保持 null，
  // 绝不用字符数估算冒充 token 计量；累计值交给 Task 预算的 settle。
  let usageTotals = null;
  const addUsage = usage => {
    if (!usage || typeof usage !== 'object') return;
    const prompt = Number.isFinite(usage.prompt_tokens) ? usage.prompt_tokens : 0;
    const completionTokens = Number.isFinite(usage.completion_tokens)
      ? usage.completion_tokens
      : 0;
    const total = Number.isFinite(usage.total_tokens)
      ? usage.total_tokens
      : prompt + completionTokens;
    if (!total) return;
    if (!usageTotals) {
      usageTotals = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
    }
    usageTotals.prompt_tokens += prompt;
    usageTotals.completion_tokens += completionTokens;
    usageTotals.total_tokens += total;
  };

  // 执行并记录一次工具调用：循环与「强制委派」共用同一路径，
  // 保证超时、只读重试、去重、事件、toolSteps 与监控口径完全一致。
  const performToolCall = async (normalized, round) => {
    const startedAtTool = Date.now();
    const toolName = normalized.function.name;

    if (typeof onToolEvent === 'function') {
      onToolEvent({
        type: 'tool_start',
        name: toolName,
        callId: normalized.id,
      });
    }

    let rawArgs = null;
    try {
      rawArgs = JSON.parse(normalized.function.arguments || '{}');
    } catch (_) {
      rawArgs = null;
    }

    console.log(`[agent-dispatch] round=${round} name=${toolName} dispatched=true`);

    const toolContext = {
      agentId,
      sessionId,
      memoryScopeSessionId: memoryScopeSessionId || sessionId,
      userId,
      userText,
      userMessageId,
      taskId,
      runId,
      getTask,
      // 阶段 6A：只投影当前任务的计划；模型不能从别处拿到其他任务的计划。
      outputPlan: Array.isArray(outputPlan) ? outputPlan : null,
      deadlineAt: Number.isFinite(deadlineAt) ? deadlineAt : null,
      callTools,
      cache,
      abortSignal,
      policy: activePolicy,
      authorizer: toolAuthorizer,
      onToolDenied,
      round,
      sideEffect,
      failOpen,
      writeAuthorization,
    };
    let result = await executeToolCall(toolName, rawArgs, toolContext);
    toolCallCount += 1;

    const toolDef = tools.get(toolName);
    if (
      !result.ok &&
      toolDef &&
      toolDef.readOnly === true &&
      readOnlyRetries < maxReadOnlyRetries &&
      (result.code === 'tool_timeout' || result.code === 'tool_error')
    ) {
      readOnlyRetries += 1;
      result = await executeToolCall(toolName, rawArgs, {
        ...toolContext,
        cache: new Map(),
      });
    }

    if (result.ok) consecutiveFailures = 0;
    else consecutiveFailures += 1;

    const summary = buildToolSummary(result);
    const evidence = sanitizeToolEvidence(result);

    console.log(
      `[agent-tool] round=${round} name=${toolName}` +
        ` ok=${result.ok === true} code=${result.code || 'none'}` +
        ` deduped=${result.deduped === true} durationMs=${Date.now() - startedAtTool}`
    );

    if (typeof onToolEvent === 'function') {
      onToolEvent({
        type: 'tool_end',
        name: toolName,
        callId: normalized.id,
        ok: result.ok === true,
        ...(result.code ? { code: result.code } : {}),
        ...(result.deduped ? { deduped: true } : {}),
        ...(String(process.env.BLUEBIRD_RECOVERY_EVIDENCE || '1').trim() !== '0' && evidence
          ? { evidence }
          : {}),
        summary,
      });
    }

    if (typeof onToolResult === 'function') {
      try {
        onToolResult({
          name: toolName,
          callId: normalized.id,
          ok: result.ok === true,
          durationMs: Date.now() - startedAtTool,
          result,
        });
      } catch (_) {
        /* 证据回调失败不影响工具结果转发 */
      }
    }

    toolSteps.push({
      name: toolName,
      ok: result.ok === true,
      summary: truncateText(summary, 120),
      durationMs: Date.now() - startedAtTool,
      ...(evidence ? { evidence } : {}),
      // pending 确认凭据：确认行前端凭 id 调 confirm/reject；只含元数据，
      // 不含文件正文（content 留在服务端待确认存储里）。P1 起带 op，确认路由据此分派执行体。
      ...(result && result.pending === true && result.confirmationId
        ? {
            pendingConfirmation: {
              id: result.confirmationId,
              op: typeof result.op === 'string' ? result.op : 'write',
              path: result.path,
              mode: result.mode,
              bytes: result.bytes,
            },
          }
        : {}),
    });

    // 不在这里直接写入 conversation：调用方按「实际执行成功的调用」生成
    // assistant.tool_calls 后再成对追加，保证一一对应、不出现悬空回执。
    const toolMessage = tagModelMessage(
      {
        role: 'tool',
        tool_call_id: normalized.id,
        content: buildToolMessageContent(result, {
          sessionId: typeof sessionId === 'string' ? sessionId : '',
          toolName,
          callId: normalized.id,
        }),
      },
      `tool:${normalized.id}`
    );

    monitoring.recordToolResultReturned({
      toolName: normalized.function.name,
      round,
      forwarded: true,
    });

    console.log(`[agent-result] round=${round} name=${toolName} forwarded=true`);

    return { result, toolMessage };
  };

  // 执行一批工具，并把「实际执行的调用」与对应 tool 回执成对追加到 conversation。
  // 预算/断连/连续失败导致部分执行时，assistant.tool_calls 只包含真正执行的子集，
  // 未执行的调用不会出现在 assistant 消息里（避免悬空 tool_calls 或无主 tool 回执）。
  const runToolBatch = async (calls, round, assistantMessageContent = null) => {
    const executed = [];
    const toolMessages = [];
    let batchStopReason = null;
    for (const normalized of calls) {
      if (typeof isClientGone === 'function' && isClientGone()) {
        batchStopReason = 'client_gone';
        break;
      }
      if (Date.now() - startedAt > maxTotalMs) {
        batchStopReason = 'total_time_budget';
        break;
      }
      if (toolCallCount >= maxToolCalls) {
        batchStopReason = 'tool_call_budget';
        break;
      }
      const { toolMessage } = await performToolCall(normalized, round);
      executed.push(normalized);
      toolMessages.push(toolMessage);
      if (consecutiveFailures >= 2) {
        batchStopReason = 'repeated_tool_failure';
        break;
      }
    }
    if (executed.length) {
      conversation.push(
        tagModelMessage(
          {
            role: 'assistant',
            content:
              assistantMessageContent === undefined ? null : assistantMessageContent,
            tool_calls: executed,
          },
          `assistant-tool-call:${round}`
        )
      );
      conversation.push(...toolMessages);
      toolResultsPending = true;
    }
    return { executed, batchStopReason };
  };

  // 子 agent 委派由模型通过 delegate_to_bot 工具自主发起：主控不再强制派发，
  // 也不再有"记忆查询旁路"——记忆的查/写由主控直接用 memory_search/memory_remember 完成。
  if (instruction) {
    const insertAt = conversation[0] && conversation[0].role === 'system' ? 1 : 0;
    conversation.splice(insertAt, 0, {
      role: 'system',
      content: instruction,
    });
  }

  const requestSpecs = specs;

  const memoryWriteRequired = requiresMemoryWrite(userText);
  const readBackRequired = requiresReadBack(userText);
  const delegationRequired = requiresDelegation(userText);
  for (let round = 1; round <= maxRounds; round += 1) {
    if (typeof isClientGone === 'function' && isClientGone()) {
      stopReason = 'client_gone';
      break;
    }
    if (Date.now() - startedAt > maxTotalMs) {
      stopReason = 'total_time_budget';
      break;
    }

    const toolBudgetReached = toolCallCount >= maxToolCalls;
    const isFinalRound = round === maxRounds || toolBudgetReached;

    rounds = round;
    const requestToolCount = isFinalRound ? 0 : requestSpecs.length;
    const requestToolNames = isFinalRound
      ? ''
      : requestSpecs.map(spec => spec.function.name).join(',');

    // 记录实际请求元数据：不记录 messages、工具参数或用户内容。
    console.log(
      `[agent-request] round=${round}/${maxRounds} provider=${providerId}` +
        ` model=${modelId} toolCount=${requestToolCount}` +
        ` toolNames=${requestToolNames || 'none'}`
    );

    // 在真正调用提供方之前，把实际要发送的消息交给调用方记录 sent 证据。
    if (typeof onRequest === 'function') {
      try {
        onRequest({
          round,
          messages: conversation,
          toolsCount: requestToolCount,
        });
      } catch (_) {
        /* trace 回调失败不影响聊天 */
      }
    }

    const remainingMs = Math.max(1000, maxTotalMs - (Date.now() - startedAt));
    const forceMemoryTool =
      round === 1 &&
      memoryWriteRequired &&
      requestSpecs.some(spec => spec.function.name === 'memory_remember');
    const preferredReadTool =
      round === 1 && readBackRequired ? preferredReadBackTool(userText) : null;
    const forceReadTool =
      preferredReadTool &&
      requestSpecs.some(spec => spec.function.name === preferredReadTool);
    const forceDelegateTool =
      round === 1 &&
      delegationRequired &&
      requestSpecs.some(spec => spec.function.name === 'delegate_to_bot');
    // 强制优先级：记忆落库 > 委派建任务 > 指定读回工具 > W4 账本待办工具。
    const forcedLedgerTool =
      round === 1 && Array.isArray(forcedToolNames)
        ? forcedToolNames.find(name => requestSpecs.some(spec => spec.function.name === name))
        : null;
    const forcedToolName = forceMemoryTool
      ? 'memory_remember'
      : forceDelegateTool
        ? 'delegate_to_bot'
        : forceReadTool
          ? preferredReadTool
          : forcedLedgerTool
            ? forcedLedgerTool
            : null;
    // 只有「本轮之前没有工具回执」时才按 token 流下发：一旦有回执，最终正文必须
    // 先过 Claim Guard / 后置条件再发，不能把未核对的声明先推给客户端。
    const streamThisRound = stream === true && toolSteps.length === 0;
    const completionRequest = {
      providerId,
      modelId,
      messages: conversation,
      temperature,
      maxTokens,
      timeout: Math.min(timeout, remainingMs),
      monitoringRound: round,
      credentialKey,
      signal: abortSignal,
      stream: streamThisRound,
      // 末轮/预算耗尽轮强制无 tools：模型只能产出文本，从结构上终结循环。
      // requestSpecs 为空时也不下发空数组，避免部分服务商拒绝 tools: []。
      ...(!isFinalRound && requestToolCount
        ? {
            tools: requestSpecs,
            tool_choice: forcedToolName
              ? { type: 'function', function: { name: forcedToolName } }
              : round === 1 && readBackRequired
                ? 'required'
                : 'auto',
          }
        : {}),
    };
    try {
      completion = await createChatCompletion(completionRequest);
    } catch (error) {
      const errorText = `${error && error.message ? error.message : ''} ${
        error && error.detail ? error.detail : ''
      }`.toLowerCase();
      const forcedChoice =
        round === 1 &&
        (memoryWriteRequired || delegationRequired || readBackRequired) &&
        completionRequest.tool_choice !== 'auto';
      if (!forcedChoice || error.kind !== 'bad_request' || !errorText.includes('tool_choice')) {
        throw error;
      }
      console.warn('[agent] 强制 tool_choice 不被 Provider 支持，回退 auto');
      monitoring.recordEvent({
        event_name: 'agent.tool_choice_fallback',
        component: 'agent',
        status: 'success',
        // forcedToolName 为空时只可能是读回用的 tool_choice: 'required'。
        attributes: { round, tool: forcedToolName || 'any_read_tool', provider_attempt: 2 },
      });
      completion = await createChatCompletion({
        ...completionRequest,
        timeout: Math.min(
          timeout,
          Math.max(1000, maxTotalMs - (Date.now() - startedAt))
        ),
        tool_choice: 'auto',
      });
    }
    if (streamThisRound) {
      completion = await consumeCompletionStream(completion, onDelta);
      if (completion && completion.streamed) streamedLive = true;
    }
    addUsage(completion && completion.usage);
    // 本轮请求已把之前所有工具回执发给模型；之后新执行的工具才算「模型未看到」。
    toolResultsPending = false;

    const message =
      completion &&
      completion.choices &&
      completion.choices[0] &&
      completion.choices[0].message;

    const nativeToolCalls =
      message && Array.isArray(message.tool_calls) ? message.tool_calls : [];
    // 模型偶发把工具调用写成正文封装（DeepSeek 系 DSML）：只在本次运行
    // 确有工具时解析；解析出的调用与原生 tool_calls 走同一套执行闸门。
    const textual =
      !nativeToolCalls.length && requestSpecs.length > 0
        ? parseTextualToolCalls(message && message.content)
        : null;
    const toolCalls = nativeToolCalls.length
      ? nativeToolCalls
      : textual
        ? textual.calls
        : [];
    const assistantContent = textual
      ? textual.text
      : message && message.content;
    const finishReason =
      completion &&
      completion.choices &&
      completion.choices[0] &&
      completion.choices[0].finish_reason
        ? completion.choices[0].finish_reason
        : null;

    // 只记录 finish_reason 与工具调用数量；不记录模型正文或参数。
    console.log(
      `[agent-response] round=${round} provider=${providerId} model=${modelId}` +
        ` finishReason=${finishReason || 'null'} toolCalls=${toolCalls.length}`
    );

    monitoring.recordAgentRound({
      round,
      finishReason,
      toolCalls: toolCalls.length,
    });

    // F3 修复：message 可能为 undefined（服务商返回空 choices / 缺 message
    // 等畸形响应）。与普通路径的 completion.choices?.[0]?.message?.content
    // 保持一致的可选链降级——收不到内容时按"无有效内容"可控结束，
    // 不向路由层抛 TypeError。
    if (!toolCalls.length) {
      // 交付正文兜底：模型若把调用写成无法解析的协议块，也绝不原样透传。
      rawReply = stripToolProtocolText(
        typeof assistantContent === 'string' ? assistantContent : ''
      );
      if (toolBudgetReached) stopReason = 'tool_call_budget';
      break;
    }

    if (isFinalRound) {
      // 末轮本就不下发 tools。模型仍可能以正文封装明确要求调用（textual），
      // 之前会被静默当成最终文本丢掉、任务却标记 completed。这里只在工具
      // 预算内执行解析出的调用；实际执行的调用与回执成对写回 conversation，
      // 随后由统一的纯文本补轮让模型看到结果并给出结论（不追加工具轮次）。
      // 原生 tool_calls 出现在末轮仍是服务商无视约束的异常，维持只收文本。
      if (textual) {
        const normalizedCalls = toolCalls.map(call => normalizeToolCall(call, usedToolCallIds));
        const remainingToolCalls = Math.max(0, maxToolCalls - toolCallCount);
        const executable = normalizedCalls.slice(0, remainingToolCalls);
        const budgetTruncated = executable.length < normalizedCalls.length;
        const { batchStopReason } = await runToolBatch(
          executable,
          round,
          textual.text || null
        );
        if (batchStopReason) stopReason = batchStopReason;
        if (budgetTruncated && !stopReason) stopReason = 'tool_call_budget';
      }

      rawReply = stripToolProtocolText(
        typeof assistantContent === 'string' ? assistantContent : ''
      );
      if (toolBudgetReached) stopReason = 'tool_call_budget';
      break;
    }

    // F2 修复：一次归一化（并保证 id 在本回合内唯一）。assistant 消息与
    // tool 回执共用同一份归一化结果，两边 id 必然对得上号。
    const normalizedCalls = toolCalls.map(call => normalizeToolCall(call, usedToolCallIds));
    // 预算只允许执行剩余数量的调用；未执行的调用不能写进 assistant 消息，
    // 否则下一轮会缺少对应的 tool 结果，部分服务商会直接以 400 拒绝。
    const remainingToolCalls = Math.max(0, maxToolCalls - toolCallCount);
    const executableCalls = normalizedCalls.slice(0, remainingToolCalls);
    const budgetTruncated = executableCalls.length < normalizedCalls.length;

    // 正文封装解析出的调用：只把剥离后的正文写回请求，避免模型在下一轮
    // 继续模仿自己上一轮的协议包装。
    const assistantMessageContent =
      textual != null
        ? textual.text || null
        : assistantContent == null
          ? null
          : assistantContent;
    const batch = await runToolBatch(executableCalls, round, assistantMessageContent);
    let batchStopReason = batch.batchStopReason;

    if (budgetTruncated && !batchStopReason) {
      batchStopReason = 'tool_call_budget';
    }

    if (batchStopReason) {
      stopReason = batchStopReason;
      // 预算耗尽不是终点：保留一次无工具收尾轮，让模型基于已取回的工具结果
      // 生成最终答复。其它停止原因（断连、总时长、连续工具失败）仍立即结束。
      if (batchStopReason === 'tool_call_budget' && round < maxRounds) {
        continue;
      }
      break;
    }

    // 已执行完成的工具不回滚，但断连后不再消耗下一轮模型调用
    if (typeof isClientGone === 'function' && isClientGone()) {
      stopReason = 'client_gone';
      break;
    }
  }

  // 轮次上限按本次 policy 的 maxRounds 判定：循环用的就是它。拿全局
  // MAX_ROUNDS 比较，会把「按策略收敛后跑满」报成「没到轮次上限」，
  // 监控口径与真实行为对不上。
  const reachedMaxRounds = rounds >= maxRounds;
  const clientGone = typeof isClientGone === 'function' && isClientGone();
  if (clientGone && !stopReason) stopReason = 'client_gone';

  // 工具已真实执行、模型却没留下正文（典型：末轮只吐了正文封装的工具调用，
  // 或直接返回空正文），或末轮/中断前有实际工具结果但模型尚未看到。
  // 此时绝不能把整轮判成「模型没有返回有效内容」或把旁白当结论：
  // 复用现有纯文本补轮（不下发 tools、不解析/执行正文封装），最多补一次；
  // 预算耗尽/断连/补轮失败时如实降级为工具回执摘要，并保留真实错误。
  let conclusionFallback = false;
  let conclusionRetry = false;
  let conclusionError = null;
  let conclusionSkippedReason = null;
  const needsConclusionRetry =
    toolSteps.length > 0 && (!rawReply || toolResultsPending);
  if (needsConclusionRetry) {
    const lastStep = toolSteps[toolSteps.length - 1];
    const executed = toolSteps
      .map(step => `${step.name}${step.ok === true ? '' : '（失败）'}`)
      .join('、');
    const fallbackReply =
      lastStep.ok === true
        ? `本轮执行了 ${executed}，但模型没有生成结论。请重试或让我继续。`
        : `本轮执行了 ${executed}，但最后一步失败。请重试或让我继续。`;

    const remainingBudgetMs = maxTotalMs - (Date.now() - startedAt);
    if (!clientGone && remainingBudgetMs >= 1) {
      conclusionRetry = true;
      try {
        // 纯文本补轮：禁止下发工具；响应只做协议文本剥离，绝不再次执行
        // 正文封装里的工具调用。
        const forced = await createChatCompletion({
          providerId,
          modelId,
          messages: [
            ...conversation,
            {
              role: 'user',
              content:
                '上面的工具结果已取回。请不要再调用任何工具，直接用中文给出最终结论：' +
                '做到哪一步、结果是什么、有什么限制。',
            },
          ],
          temperature,
          maxTokens,
          timeout: Math.min(timeout, remainingBudgetMs),
          credentialKey,
          signal: abortSignal,
        });
        addUsage(forced && forced.usage);
        const forcedMessage =
          forced && forced.choices && forced.choices[0] && forced.choices[0].message;
        const forcedText = stripToolProtocolText(
          typeof forcedMessage?.content === 'string' ? forcedMessage.content : ''
        ).trim();
        if (forcedText) {
          rawReply = forcedText;
        } else {
          conclusionError = { code: 'empty_response', message: '结论补轮未返回正文' };
        }
      } catch (error) {
        const safe = describeConclusionError(error, credentialKey);
        conclusionError = safe;
        // 日志只输出受控错误码/状态，不输出原始服务商响应、正文或密钥。
        console.warn(
          `[agent] 结论补轮失败 code=${safe.code}${safe.status ? ` status=${safe.status}` : ''}`
        );
      }
    } else {
      conclusionSkippedReason = clientGone ? 'client_gone' : 'total_time_budget';
      if (conclusionSkippedReason === 'total_time_budget' && !stopReason) {
        stopReason = 'total_time_budget';
      }
    }

    if (!rawReply || conclusionError || conclusionSkippedReason) {
      rawReply = fallbackReply;
      conclusionFallback = true;
    }
  }

  monitoring.recordAgentRun({
    status: clientGone ? 'cancelled' : rawReply ? 'success' : 'failed',
    rounds,
    toolCount: toolSteps.length,
    maxRounds,
    reachedMaxRounds,
    clientGone,
  });

  return {
    rawReply,
    toolSteps,
    rounds,
    maxRounds,
    completion,
    stopReason,
    toolCallCount,
    readOnlyRetries,
    reachedMaxRounds,
    streamed: streamedLive,
    usage: usageTotals,
    conclusionFallback,
    conclusionRetry,
    conclusionError,
    conclusionSkippedReason,
    modelCalls: rounds + (conclusionRetry ? 1 : 0),
  };
}

function listToolRegistry() {
  return [...tools.values()]
    .filter(def => !def.callOnly)
    .map(def => ({
    name: def.name,
    description: def.description,
    read_only: def.readOnly === true,
    side_effect: def.readOnly === false,
    timeout_ms:
      Number.isFinite(def.timeoutMs) && def.timeoutMs > 0
        ? def.timeoutMs
        : TOOL_TIMEOUT_DEFAULT,
    registered: true,
  }));
}

module.exports = {
  MAX_ROUNDS,
  TOOL_TIMEOUT_DEFAULT,
  TOOL_RESULT_MAX,
  registerTool,
  unregisterTool,
  listToolSpecs,
  listToolMetadata,
  listToolRegistry,
  agentToolsEnabled,
  noteSwitchObservation,
  runAgentTurn,
  executeToolCall,
};
