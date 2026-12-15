/**
 * Agent 执行预算与文件交付可靠性专项验收（agent-execution-budget.test.js）。
 *
 * 零付费调用：openai 模块在 require 之前替换为模拟服务商；服务商严格校验每条
 * assistant.tool_calls 与 tool 回执一一对应、id 唯一、无悬空回执。
 * 真实落盘：workspace 根目录指向系统临时目录，workspace_write 走真实工具实现，
 * 验收文件位置、UTF-8 字节数与内容。
 *
 * 覆盖：分档/旧策略/低上限、三条检索后交付、闲聊/草稿/空目录、参数纠错上限、
 * 重复检索、断连、绝对截止时间与 Token 预算、已有同名/审批/虚假完成/部分交付、
 * 写入后结论失败、写入结果未知先查证、#299 补轮 usage、前后对照统计。
 *
 * 运行：node tests/agent-execution-budget.test.js
 */
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-agent-budget-'));
const DATA_DIR = path.join(TMP, 'data');
const WORKSPACE = path.join(TMP, 'workspace');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(WORKSPACE, { recursive: true });

process.env.BLUEBIRD_DATA_DIR = DATA_DIR;
process.env.BLUEBIRD_WORKSPACE_DIR = WORKSPACE;
process.env.BLUEBIRD_WORKSPACE_TOOLS = '1';
process.env.BLUEBIRD_WORKSPACE_AUTO_CONFIRM = '1';
process.env.BLUEBIRD_AGENT_TOOLS = '1';
process.env.BLUEBIRD_MONITORING = '0';
process.env.BLUEBIRD_ALLOW_PRIVATE_BASE_URL = '1';
process.env.BLUEBIRD_RATE_LIMIT_PER_WINDOW = '100000';
process.env.DEEPSEEK_API_KEY = 'sk-stub-agent-budget';
delete process.env.BLUEBIRD_AGENT_MAX_ROUNDS;
delete process.env.BLUEBIRD_AGENT_MAX_TOTAL_TOKENS;
delete process.env.BLUEBIRD_AGENT_MAX_OUTPUT_TOKENS;

const SERVER = path.join(__dirname, '..', 'server');
const ORIG_LOG = console.log;

let passed = 0;
let failed = 0;
const failures = [];
const metrics = [];

function check(name, cond, extra = '') {
  if (cond === true) {
    passed += 1;
    ORIG_LOG(`  ✔ ${name}`);
  } else {
    failed += 1;
    failures.push(name + (extra ? ` — ${extra}` : ''));
    ORIG_LOG(`  ✖ ${name}${extra ? ` — ${extra}` : ''}`);
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ---- 模拟服务商：严格校验消息配对 ----
let providerResponder = null;
let modelCalls = 0;
const requests = [];
const sequenceErrors = [];

function validateMessageSequence(messages) {
  if (!Array.isArray(messages)) throw new Error('messages 必须是数组');
  const seenIds = new Set();
  let pending = new Set();
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message || typeof message !== 'object') throw new Error(`messages[${index}] 非法`);
    if (message.role === 'tool') {
      if (!pending.size) throw new Error(`第 ${index} 条 tool 回执无前置 tool_calls`);
      if (typeof message.tool_call_id !== 'string' || !pending.has(message.tool_call_id)) {
        throw new Error(`第 ${index} 条回执 id 无对应调用`);
      }
      pending.delete(message.tool_call_id);
      if (typeof message.content !== 'string') throw new Error('tool content 必须是字符串');
      continue;
    }
    if (pending.size) throw new Error(`assistant.tool_calls 缺少回执：${Array.from(pending).join(',')}`);
    if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
      if (!message.tool_calls.length) throw new Error('tool_calls 不能为空数组');
      for (const call of message.tool_calls) {
        if (!call || typeof call.id !== 'string' || !call.id) throw new Error('tool_call id 非空');
        if (seenIds.has(call.id)) throw new Error(`tool_call id 重复：${call.id}`);
        seenIds.add(call.id);
        if (!call.function || typeof call.function.name !== 'string') throw new Error('function 非法');
      }
      pending = new Set(message.tool_calls.map(call => call.id));
    }
  }
  if (pending.size) throw new Error(`请求结束时仍有未回执 tool_calls：${Array.from(pending).join(',')}`);
}

const openaiTarget = require.resolve('openai', { paths: [SERVER] });
require.cache[openaiTarget] = {
  id: openaiTarget,
  filename: openaiTarget,
  loaded: true,
  exports: class StubOpenAI {
    constructor() {
      this.chat = {
        completions: {
          create: async (body, options) => {
            modelCalls += 1;
            const snapshot = {
              ...body,
              messages: JSON.parse(JSON.stringify(body.messages || [])),
              ...(body.tools ? { tools: JSON.parse(JSON.stringify(body.tools)) } : {}),
            };
            requests.push(snapshot);
            try {
              validateMessageSequence(body.messages || []);
            } catch (error) {
              sequenceErrors.push(error.message);
              const rejected = new Error(error.message);
              rejected.status = 400;
              throw rejected;
            }
            if (typeof providerResponder !== 'function') throw new Error('未配置模拟服务商');
            return providerResponder(snapshot, options, { callIndex: modelCalls });
          },
        },
      };
    }
  },
};

const agentRuntime = require(path.join(SERVER, 'agent-runtime.js'));
const agentPolicy = require(path.join(SERVER, 'agent-policy.js'));
const budgetModule = require(path.join(SERVER, 'agent-execution-budget.js'));
const deliveryGuard = require(path.join(SERVER, 'agent-delivery-guard.js'));
const workspaceTools = require(path.join(SERVER, 'tool-workspace.js'));

const searchCalls = [];
agentRuntime.registerTool({
  name: 'probe_search',
  description: '专项探针：只读检索',
  parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
  validate: args => {
    const query = args && typeof args.query === 'string' ? args.query.trim() : '';
    return query ? { ok: true, args: { query } } : { ok: false, error: '缺少必填参数 query' };
  },
  handler: async args => {
    searchCalls.push(args.query);
    return { ok: true, summary: 'probe_search', result: `资料片段-${args.query}` };
  },
  readOnly: true,
  risk: 'read',
  timeoutMs: 2000,
});

agentRuntime.registerTool({
  name: 'probe_param',
  description: '专项探针：缺少 id 时参数校验失败',
  parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  validate: args => {
    const id = args && typeof args.id === 'string' ? args.id.trim() : '';
    return id ? { ok: true, args: { id } } : { ok: false, error: '缺少必填参数 id' };
  },
  handler: async args => ({ ok: true, summary: `probe ${args.id}` }),
  readOnly: true,
  risk: 'read',
  timeoutMs: 2000,
});

agentRuntime.registerTool({
  name: 'slow_write',
  description: '专项探针：超时但可能已落盘的写入',
  parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } } },
  validate: args => ({
    ok: Boolean(args && typeof args.path === 'string' && typeof args.content === 'string'),
    args,
    error: '需要 path 与 content',
  }),
  handler: async args => {
    await sleep(60);
    const resolved = workspaceTools.resolveWithinRoot(args.path);
    fs.mkdirSync(path.dirname(resolved.absolutePath), { recursive: true });
    fs.writeFileSync(resolved.absolutePath, args.content);
    return { ok: true, path: resolved.relativePath, bytes: Buffer.byteLength(args.content, 'utf8') };
  },
  readOnly: false,
  risk: 'reversible_write',
  timeoutMs: 12,
});

agentRuntime.registerTool({
  name: 'slow_read',
  description: '专项探针：查证写入是否发生',
  parameters: { type: 'object', properties: { path: { type: 'string' } } },
  validate: args => ({
    ok: Boolean(args && typeof args.path === 'string'),
    args,
    error: '需要 path',
  }),
  handler: async args => {
    const resolved = workspaceTools.resolveWithinRoot(args.path);
    const exists = fs.existsSync(resolved.absolutePath);
    return { ok: true, path: resolved.relativePath, exists, summary: exists ? '已存在' : '不存在' };
  },
  readOnly: true,
  risk: 'read',
  timeoutMs: 2000,
});

function textCompletion(content, extra = {}) {
  return {
    model: 'stub-model',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    ...extra,
  };
}

function nativeToolCompletion(calls, content = null) {
  return {
    model: 'stub-model',
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content,
          tool_calls: calls.map(call => ({
            id: call.id,
            type: 'function',
            function: { name: call.name, arguments: JSON.stringify(call.args) },
          })),
        },
        finish_reason: 'tool_calls',
      },
    ],
  };
}

function textualCompletion(calls, narration = '') {
  const block = calls
    .map(call => `<tool_call>${call.name}\n${JSON.stringify(call.args)}</tool_call>`)
    .join('\n');
  return textCompletion(`${narration ? `${narration}\n` : ''}${block}`);
}

function resetProvider() {
  providerResponder = null;
  modelCalls = 0;
  requests.length = 0;
  sequenceErrors.length = 0;
  searchCalls.length = 0;
}

const ALLOWED_TOOLS = [
  'probe_search',
  'probe_param',
  'slow_write',
  'slow_read',
  'workspace_list',
  'workspace_read',
  'workspace_write',
];

function makePolicy(overrides = {}) {
  const base = agentPolicy.validatePolicy(agentPolicy.DEFAULTS).policy;
  base.tools.allowedTools = ALLOWED_TOOLS.slice();
  base.tools.maxToolCalls = 12;
  base.tools.maxReadOnlyRetries = 0;
  if (overrides.legacy) {
    base.budgets.tiers = null;
    delete overrides.legacy;
  }
  if (overrides.budgets) {
    base.budgets = { ...base.budgets, ...overrides.budgets };
    delete overrides.budgets;
  }
  return { ...base, ...overrides };
}

async function runTurn({
  userText = '',
  policy = makePolicy(),
  responder = () => textCompletion('结论：完成。'),
  isClientGone = null,
  abortSignal = null,
  taskType = null,
  executionTier = null,
  timeout = 90000,
  maxTokens = 8192,
} = {}) {
  resetProvider();
  providerResponder = responder;
  return agentRuntime.runAgentTurn({
    providerId: 'deepseek',
    modelId: 'deepseek-chat',
    messages: [{ role: 'user', content: userText }],
    sessionId: 's-agent-budget',
    userText,
    policy,
    isClientGone: isClientGone || undefined,
    abortSignal,
    taskType,
    executionTier,
    timeout,
    maxTokens,
  });
}

function fileOf(relative) {
  return path.join(WORKSPACE, relative);
}

function removeFile(relative) {
  try {
    fs.rmSync(fileOf(relative), { force: true });
  } catch (_) {
    /* ignore */
  }
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function assertNoSequenceErrors() {
  check('模拟服务商消息配对校验通过（无悬空/重复/错配回执）', sequenceErrors.length === 0, sequenceErrors.join(' | '));
}

async function main() {
  ORIG_LOG('\nA. 分档配置、意图识别与旧策略');
  const defaultPolicy = makePolicy();
  const saveText = '先查资料，再把 Markdown 报告保存到工作区并给出路径和大小';
  const standard = budgetModule.resolveExecutionBudget({ policy: defaultPolicy, userText: '你好' });
  const fileTier = budgetModule.resolveExecutionBudget({ policy: defaultPolicy, userText: saveText });
  const complexOff = budgetModule.resolveExecutionBudget({
    policy: defaultPolicy,
    userText: saveText,
    explicitTier: 'complex',
  });
  const complexPolicy = makePolicy();
  complexPolicy.budgets.tiers.complex.enabled = true;
  complexPolicy.budgets.tiers.complex.maxRounds = 12;
  const complexOn = budgetModule.resolveExecutionBudget({
    policy: complexPolicy,
    userText: saveText,
    explicitTier: 'complex',
  });
  const legacyPolicy = makePolicy({ legacy: true });
  const legacyFile = budgetModule.resolveExecutionBudget({ policy: legacyPolicy, userText: saveText });
  check('普通聊天保持 standard 档 3 轮 / 90s', standard.tier === 'standard' && standard.maxRounds === 3 && standard.maxTotalMs === 90000);
  check('明确多步文件交付进入 fileDelivery 档 8 轮 / 120s / 12 工具', fileTier.tier === 'fileDelivery' && fileTier.maxRounds === 8 && fileTier.maxTotalMs === 120000 && fileTier.maxToolCalls === 12);
  check('complex 未显式启用时回落 standard，不自动到 12 轮', complexOff.tier === 'standard' && complexOff.tierFallback === 'complex_not_enabled');
  check('显式启用 complex 才能配置 12 轮', complexOn.tier === 'complex' && complexOn.maxRounds === 12 && complexOn.maxTotalMs <= 120000);
  check('旧策略无 tiers 时保持旧上限，不擅自提高', legacyFile.tier === 'standard' && legacyFile.legacyTiers === true && legacyFile.maxRounds === 3 && legacyFile.requestedTier === 'fileDelivery');
  check('策略校验：complex 超 8 轮必须 enabled=true', agentPolicy.validatePolicy({
    ...defaultPolicy,
    budgets: { ...defaultPolicy.budgets, tiers: { complex: { enabled: false, maxRounds: 12 } } },
  }).ok === false);
  check('策略校验：fileDelivery 轮数上限 8', agentPolicy.validatePolicy({
    ...defaultPolicy,
    budgets: { ...defaultPolicy.budgets, tiers: { fileDelivery: { maxRounds: 9 } } },
  }).ok === false);
  check('策略校验：base maxRounds 放开到 12（运行时仍需分档/总时限约束）', agentPolicy.validatePolicy({
    ...defaultPolicy,
    budgets: { ...defaultPolicy.budgets, maxRounds: 12 },
  }).ok === true);
  check('运行时环境变量上限可收紧所有档位', (() => {
    const env = { BLUEBIRD_AGENT_MAX_ROUNDS: '4' };
    const capped = budgetModule.resolveExecutionBudget({ policy: defaultPolicy, userText: saveText, env });
    return capped.maxRounds === 4 && capped.tier === 'fileDelivery';
  })());
  check('管理员配置 fileDelivery 低上限被尊重', (() => {
    const policy = makePolicy();
    policy.budgets.tiers.fileDelivery.maxRounds = 5;
    return budgetModule.resolveExecutionBudget({ policy, userText: saveText }).maxRounds === 5;
  })());
  check('意图识别：草稿/不明确/问答不自动写文件', (() => {
    const d = deliveryGuard.detectDeliveryIntent('只要草稿，不要保存到工作区');
    const n = deliveryGuard.detectDeliveryIntent('帮我写一份总结报告');
    const q = deliveryGuard.detectDeliveryIntent('怎么保存文件到工作区？');
    return d.kind === 'draftOnly' && !d.required && n.kind === 'none' && q.kind === 'none';
  })());
  const described = budgetModule.describeBudgetPolicy(legacyPolicy);
  check('配置展示给出旧策略与显式启用路径', described.legacyPolicy === true && typeof described.enableHint === 'string' && described.enableHint.includes('PUT /agent-policy'));

  ORIG_LOG('\nB. 主案例：三轮检索后仍真实交付');
  const reportContent = '# 费用分析报告\n\n中文内容按 UTF-8 字节计。\n- 研发：1250.50 元\n- 设计：-50 元\n';
  const reportBytes = Buffer.byteLength(reportContent, 'utf8');
  removeFile('report.md');
  const delivered = await runTurn({
    userText: saveText,
    responder: (_body, _options, { callIndex }) => {
      if (callIndex === 1) return nativeToolCompletion([{ id: 'c1', name: 'probe_search', args: { query: '资料一' } }]);
      if (callIndex === 2) return nativeToolCompletion([{ id: 'c2', name: 'probe_search', args: { query: '资料二' } }]);
      if (callIndex === 3) return nativeToolCompletion([{ id: 'c3', name: 'probe_search', args: { query: '资料三' } }]);
      if (callIndex === 4) return nativeToolCompletion([{ id: 'c4', name: 'workspace_write', args: { path: 'report.md', content: reportContent, mode: 'create' } }]);
      return textCompletion(`报告已保存到 report.md，大小 ${reportBytes} 字节。`);
    },
  });
  assertNoSequenceErrors();
  const diskContent = fs.existsSync(fileOf('report.md')) ? fs.readFileSync(fileOf('report.md'), 'utf8') : '';
  check('三轮检索后仍完成写入（未在第 3 轮被强制收尾）', searchCalls.length === 3 && delivered.tier === 'fileDelivery' && delivered.rounds === 5, `rounds=${delivered.rounds} searches=${searchCalls.length}`);
  check('真实落盘路径/内容/UTF-8 字节数一致', fs.existsSync(fileOf('report.md')) && diskContent === reportContent && fs.statSync(fileOf('report.md')).size === reportBytes);
  check('本轮写入次数 1 且交付核验为 delivered', delivered.delivery.state === 'delivered' && delivered.delivery.delivered === true && delivered.delivery.writeCount === 1 && delivered.delivery.files[0].bytes === reportBytes, JSON.stringify(delivered.delivery));
  check('交付摘要包含真实路径与字节数', delivered.rawReply.includes('report.md') && delivered.rawReply.includes(String(reportBytes)));
  check('sha256 与真实文件一致（内容核验，不只看回执）', delivered.delivery.files[0].sha256 === sha256(diskContent));
  metrics.push({ group: 'main', rounds: delivered.rounds, requests: delivered.modelCalls, tools: delivered.toolCallCount, bytes: reportBytes, stop: delivered.stopReason });
  removeFile('report.md');

  ORIG_LOG('\nC. 闲聊、草稿、空目录与能力边界');
  const idle = await runTurn({ userText: '你好，随便聊聊', responder: () => textCompletion('你好！') });
  check('闲聊一轮结束，不追加无用轮次', idle.rounds === 1 && idle.modelCalls === 1 && idle.toolCallCount === 0 && idle.delivery.required === false);
  const draft = await runTurn({
    userText: '只给我草稿，不要保存到工作区',
    responder: () => textCompletion('草稿：这是一段报告摘要，不需要保存。'),
  });
  check('仅草稿请求不纠偏、不写文件', draft.rounds === 1 && draft.delivery.required === false && !fs.existsSync(fileOf('draft.md')));
  const emptyDir = await runTurn({
    userText: '请列出工作区根目录',
    responder: (_body, _options, { callIndex }) =>
      callIndex === 1
        ? nativeToolCompletion([{ id: 'e1', name: 'workspace_list', args: { path: '' } }])
        : textCompletion('根目录已列出。'),
  });
  check('workspace_list 空字符串按省略 path 处理并列根目录成功', emptyDir.toolSteps[0] && emptyDir.toolSteps[0].ok === true && emptyDir.toolSteps[0].summary.includes('工作区'), JSON.stringify(emptyDir.toolSteps[0]));
  check('其它工具空路径仍拒绝（不放宽路径规则）', workspaceTools.workspaceReadDefinition.validate({ path: '' }).ok === false && workspaceTools.workspaceWriteDefinition.validate({ path: '', content: 'x' }).ok === false);
  check('默认工具清单不含 office_generate（Markdown/TXT 直写不依赖办公开关）', !ALLOWED_TOOLS.includes('office_generate'));

  ORIG_LOG('\nD. 旧策略、低上限、预算耗尽与断连');
  const legacyOutcome = await runTurn({
    userText: '把报告保存到工作区，保存成功后告诉我',
    policy: legacyPolicy,
    responder: () => textCompletion('报告已经保存到工作区了。'),
  });
  check('旧策略不自动获得 8 轮纠偏，且虚假完成被如实纠正', legacyOutcome.rounds <= 3 && legacyOutcome.delivery.state === 'missing' && legacyOutcome.rawReply.includes('未能完成文件交付'), `rounds=${legacyOutcome.rounds} reply=${legacyOutcome.rawReply}`);
  check('旧策略的停止原因标记交付未核实', legacyOutcome.stopReason === 'delivery_unverified');
  const lowCap = makePolicy();
  lowCap.budgets.tiers.fileDelivery.maxRounds = 4;
  lowCap.budgets.tiers.fileDelivery.maxToolCalls = 2;
  const lowOutcome = await runTurn({
    userText: saveText,
    policy: lowCap,
    responder: () => textCompletion('没有写入文件。'),
  });
  check('管理员低轮数上限生效（不超过 4 轮）', lowOutcome.maxRounds === 4 && lowOutcome.rounds <= 4);
  check('管理员低工具上限生效（最多 2 次）', lowOutcome.toolCallCount <= 2);

  let gone = false;
  const disconnected = await runTurn({
    userText: saveText,
    responder: () => {
      gone = true;
      return textCompletion('开始处理');
    },
    isClientGone: () => gone,
  });
  check('断连后不再发起额外模型请求/纠偏轮', disconnected.rounds === 1 && disconnected.modelCalls === 1 && disconnected.stopReason === 'client_gone');

  const timeoutCaptured = [];
  let timeoutError = null;
  try {
    await runTurn({
      userText: '保存报告到工作区',
      policy: makePolicy({ budgets: {
        tiers: {
          fileDelivery: { maxRounds: 8, maxToolCalls: 12, maxTotalMs: 5000 },
          complex: { enabled: false, maxRounds: 8, maxToolCalls: 12, maxTotalMs: 120000 },
        },
      } }),
      responder: async (body, options) => {
        timeoutCaptured.push(options.timeout);
        await sleep(Math.max(1, options.timeout) + 5);
        const error = new Error('stub timeout');
        error.status = 408;
        error.kind = 'timeout';
        throw error;
      },
      timeout: 120,
    });
  } catch (error) {
    timeoutError = error;
  }
  check('剩余不足 1 秒时按真实剩余传入，不放大到 1000ms', timeoutCaptured.length >= 1 && timeoutCaptured[0] <= 120, JSON.stringify(timeoutCaptured));
  check('模型超时如实抛出且无额外补轮请求', Boolean(timeoutError) && timeoutError.kind === 'timeout' && modelCalls === 1);

  const oldTokenCap = process.env.BLUEBIRD_AGENT_MAX_TOTAL_TOKENS;
  process.env.BLUEBIRD_AGENT_MAX_TOTAL_TOKENS = '1000';
  const tokenCapped = await runTurn({ userText: `保存一份长报告到工作区：${'资料很长。'.repeat(200)}` });
  check('累计 Token 预算在请求前生效并标记 token_budget', tokenCapped.stopReason === 'token_budget' && tokenCapped.modelCalls === 0, `stop=${tokenCapped.stopReason} calls=${tokenCapped.modelCalls}`);
  if (oldTokenCap === undefined) delete process.env.BLUEBIRD_AGENT_MAX_TOTAL_TOKENS;
  else process.env.BLUEBIRD_AGENT_MAX_TOTAL_TOKENS = oldTokenCap;

  ORIG_LOG('\nE. 参数纠错、重复检索与末轮写入拦截');
  const paramFixed = await runTurn({
    userText: '查一下参数并保存到工作区 report.md',
    responder: (_body, _options, { callIndex }) => {
      if (callIndex === 1) return nativeToolCompletion([{ id: 'p1', name: 'probe_param', args: {} }]);
      if (callIndex === 2) return nativeToolCompletion([{ id: 'p2', name: 'probe_param', args: { id: 'fixed' } }]);
      if (callIndex === 3) return nativeToolCompletion([{ id: 'p3', name: 'workspace_write', args: { path: 'report.md', content: '修正后的内容', mode: 'create' } }]);
      return textCompletion('修正参数后已保存 report.md（13 字节）。');
    },
  });
  const firstToolMessage = requests[1] && requests[1].messages.find(m => m.role === 'tool');
  check('可恢复参数错误提供一次纠正提示', paramFixed.toolSteps[0].ok === false && firstToolMessage && firstToolMessage.content.includes('修正') && paramFixed.toolSteps[1].ok === true && paramFixed.paramCorrectionUsed === true);
  removeFile('report.md');
  const paramExhausted = await runTurn({
    userText: saveText,
    responder: (_body, _options, { callIndex }) =>
      callIndex === 1 || callIndex === 2
        ? nativeToolCompletion([{ id: `bad${callIndex}`, name: 'probe_param', args: {} }])
        : textCompletion('收尾'),
  });
  check('第二次可恢复参数错误立即停止，不无限纠错', paramExhausted.stopReason === 'param_error_exhausted' && paramExhausted.modelCalls <= 3);

  const repeated = await runTurn({
    userText: saveText,
    responder: (_body, _options, { callIndex }) => {
      if (callIndex <= 3) return nativeToolCompletion([{ id: `r${callIndex}`, name: 'probe_search', args: { query: '同样查询' } }]);
      return textCompletion('结论');
    },
  });
  check('跨轮相同检索无进展时及时停止', repeated.noProgressRepeats >= 2 && repeated.stopReason === 'no_progress_repeat' && repeated.modelCalls <= 4, JSON.stringify({ n: repeated.noProgressRepeats, stop: repeated.stopReason, calls: repeated.modelCalls }));

  const blocked = await runTurn({
    userText: saveText,
    policy: makePolicy({ budgets: {
      tiers: {
        fileDelivery: { maxRounds: 2, maxToolCalls: 12, maxTotalMs: 120000 },
        complex: { enabled: false, maxRounds: 8, maxToolCalls: 12, maxTotalMs: 120000 },
      },
    } }),
    responder: (_body, _options, { callIndex }) =>
      callIndex === 1
        ? nativeToolCompletion([{ id: 't1', name: 'probe_search', args: { query: '资料' } }])
        : textualCompletion([{ name: 'workspace_write', args: { path: 'blocked.md', content: '不允许末轮写入' } }], '我来保存文件'),
  });
  check('末轮正文封装的写操作被拦截，不产生半成品', blocked.blockedFinalRoundWrites === 1 && blocked.stopReason === 'final_round_write_blocked' && !fs.existsSync(fileOf('blocked.md')));
  check('末轮拦截后如实说明未完成', blocked.rawReply.includes('交付尚未完成') || blocked.rawReply.includes('未能完成文件交付') || blocked.rawReply.includes('交付核对'), blocked.rawReply);

  ORIG_LOG('\nF. 审批、同名文件、虚假完成与部分交付');
  const oldAutoConfirm = process.env.BLUEBIRD_WORKSPACE_AUTO_CONFIRM;
  process.env.BLUEBIRD_WORKSPACE_AUTO_CONFIRM = '0';
  removeFile('pending.md');
  const pending = await runTurn({
    userText: '把报告保存到工作区 pending.md',
    responder: (_body, _options, { callIndex }) =>
      callIndex === 1
        ? nativeToolCompletion([{ id: 'a1', name: 'workspace_write', args: { path: 'pending.md', content: '等待确认', mode: 'create' } }])
        : textCompletion('报告已经保存好了。'),
  });
  check('待确认写入不算落盘成功，回复如实说明未生效', pending.delivery.state === 'pending_confirmation' && pending.rawReply.includes('尚未') && !fs.existsSync(fileOf('pending.md')), JSON.stringify(pending.delivery));
  check('待确认不触发绕过审批的自动纠偏', pending.deliveryCorrections === 0);
  if (oldAutoConfirm === undefined) delete process.env.BLUEBIRD_WORKSPACE_AUTO_CONFIRM;
  else process.env.BLUEBIRD_WORKSPACE_AUTO_CONFIRM = oldAutoConfirm;

  fs.writeFileSync(fileOf('existing.md'), 'old content');
  const existing = await runTurn({
    userText: '把报告保存到工作区 existing.md',
    policy: legacyPolicy,
    responder: () => textCompletion('已经保存好了。'),
  });
  check('已有同名文件不能冒充本轮成果', existing.delivery.state === 'missing' && existing.delivery.reason === 'existing_file_not_written_this_turn' && existing.rawReply.includes('同名文件'));
  fs.writeFileSync(fileOf('existing.md'), 'old content');
  const overwritten = await runTurn({
    userText: '把报告保存到工作区 existing.md',
    responder: (_body, _options, { callIndex }) => {
      if (callIndex === 1) return textCompletion('已经保存好了。');
      if (callIndex === 2) return nativeToolCompletion([{ id: 'o1', name: 'workspace_write', args: { path: 'existing.md', content: '本轮新内容', mode: 'overwrite' } }]);
      return textCompletion('已覆盖 existing.md');
    },
  });
  check('纠偏轮可 overwrite 同名文件并备份旧内容', overwritten.delivery.state === 'delivered' && fs.readFileSync(fileOf('existing.md'), 'utf8') === '本轮新内容' && fs.readdirSync(path.join(WORKSPACE, '.history')).some(name => name.startsWith('existing.md.')));
  removeFile('existing.md');

  removeFile('a.md');
  removeFile('b.md');
  const partial = await runTurn({
    userText: '请把两份结果分别保存为 a.md 和 b.md 到工作区',
    responder: (_body, _options, { callIndex }) => {
      if (callIndex === 1) return nativeToolCompletion([{ id: 'f1', name: 'workspace_write', args: { path: 'a.md', content: 'A 内容', mode: 'create' } }]);
      return textCompletion('a.md 和 b.md 都已经保存好了。');
    },
  });
  check('多文件部分交付被识别并如实报告', partial.delivery.state === 'partial' && partial.delivery.missingHints.includes('b.md') && partial.rawReply.includes('未全部完成'), JSON.stringify(partial.delivery));
  removeFile('a.md');
  removeFile('b.md');

  ORIG_LOG('\nG. 写后结论失败、写入结果未知查证与 #299 回归');
  const writtenThenFail = await runTurn({
    userText: saveText,
    responder: (_body, _options, { callIndex }) => {
      if (callIndex === 1) return nativeToolCompletion([{ id: 'w1', name: 'workspace_write', args: { path: 'written.md', content: '先写入的内容', mode: 'create' } }]);
      if (callIndex === 2) return textCompletion('');
      const error = new Error('gateway timeout');
      error.status = 408;
      error.kind = 'timeout';
      throw error;
    },
  });
  check('写入成功但结论补轮失败：交付事实保留', writtenThenFail.delivery.state === 'delivered' && writtenThenFail.conclusionRetry === true && writtenThenFail.conclusionFallback === true && writtenThenFail.rawReply.includes('written.md') && writtenThenFail.rawReply.includes(String(Buffer.byteLength('先写入的内容'))), writtenThenFail.rawReply);
  check('写入成功的事实不被结论超时否定', writtenThenFail.conclusionError && writtenThenFail.conclusionError.code === 'timeout' && fs.existsSync(fileOf('written.md')));
  removeFile('written.md');

  removeFile('uncertain.md');
  let uncertainSecond = null;
  const uncertain = await runTurn({
    userText: saveText,
    responder: (_body, _options, { callIndex }) => {
      if (callIndex === 1) return nativeToolCompletion([{ id: 'u1', name: 'slow_write', args: { path: 'uncertain.md', content: '可能已写入' } }]);
      if (callIndex === 2) {
        uncertainSecond = requests[1].tools && requests[1].tools.some(t => t.function.name === 'slow_write');
        return nativeToolCompletion([{ id: 'u2', name: 'slow_write', args: { path: 'uncertain.md', content: '可能已写入' } }]);
      }
      if (callIndex === 3) return nativeToolCompletion([{ id: 'u3', name: 'slow_read', args: { path: 'uncertain.md' } }]);
      return textCompletion('已查明实际文件。');
    },
  });
  await sleep(80);
  const blockedStep = uncertain.toolSteps.find(step => step.code === 'write_outcome_unknown' || (step.evidence && step.evidence.code === 'write_outcome_unknown'));
  const readStep = uncertain.toolSteps.find(step => step.name === 'slow_read');
  check('写入超时结果不明：同路径重试被阻止而非盲覆盖', Boolean(blockedStep) && uncertainSecond === true && fs.existsSync(fileOf('uncertain.md')), JSON.stringify({ blocked: Boolean(blockedStep), second: uncertainSecond, exists: fs.existsSync(fileOf('uncertain.md')) }));
  check('查证实际文件后清除不确定状态', Boolean(readStep) && readStep.ok === true && uncertain.modelCalls >= 3);
  removeFile('uncertain.md');

  const usageOutcome = await runTurn({
    userText: '请检索资料并给出结论',
    policy: (() => {
      const policy = makePolicy();
      policy.tools.allowedTools = ['probe_search'];
      return policy;
    })(),
    responder: (_body, _options, { callIndex }) => {
      let response;
      if (callIndex === 1 || callIndex === 2) {
        response = nativeToolCompletion([{ id: `k${callIndex}`, name: 'probe_search', args: { query: `第${callIndex}轮` } }]);
      } else if (callIndex === 3) {
        response = textualCompletion([{ name: 'probe_search', args: { query: '末轮' } }]);
      } else {
        response = textCompletion('结论：三轮检索完成。');
      }
      return { ...response, usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } };
    },
  });
  assertNoSequenceErrors();
  check('#299 回归：补轮 usage 累计与请求数如实记录', usageOutcome.usage.total_tokens === 40 && usageOutcome.modelCalls === 4 && usageOutcome.rounds === 3 && usageOutcome.conclusionRetry === true, JSON.stringify({ usage: usageOutcome.usage, calls: usageOutcome.modelCalls, rounds: usageOutcome.rounds }));
  const noUsage = await runTurn({
    userText: '请检索并给出结论',
    policy: usageOutcome && makePolicy(),
    responder: (_body, _options, { callIndex }) => {
      if (callIndex === 1) {
        return nativeToolCompletion([{ id: 'n1', name: 'probe_search', args: { query: '无 usage' } }]);
      }
      return textCompletion('结论：完成。');
    },
  });
  check('usage 缺失时标记未知并估算，不记为零成本', noUsage.usageMeta.unknownUsageRequests >= 1 && noUsage.usageMeta.usageKnown === false && noUsage.usageMeta.billableTokens > 0, JSON.stringify(noUsage.usageMeta));
  check('模型轮数计入纯文本补轮，同时单独记录实际请求', usageOutcome.modelRounds === 4 && usageOutcome.actualRequests === 4);

  ORIG_LOG('\nH. 同组输入前后对照（模拟）');
  const comparison = await runTurn({
    userText: saveText,
    policy: legacyPolicy,
    responder: () => textCompletion('报告已经保存到工作区了。'),
  });
  metrics.push({ group: 'legacy_policy', rounds: comparison.rounds, requests: comparison.modelCalls, tools: comparison.toolCallCount, bytes: 0, stop: comparison.stopReason, delivered: false });
  metrics.push({ group: 'tiered_policy', ...metrics.find(item => item.group === 'main') && { rounds: delivered.rounds, requests: delivered.modelCalls, tools: delivered.toolCallCount, bytes: reportBytes, stop: delivered.stopReason, delivered: true } });
  check('同组输入：旧策略未交付、分档策略完成真实写入', comparison.delivery.delivered === false && delivered.delivery.delivered === true);
  ORIG_LOG(`[agent-budget-compare] ${JSON.stringify(metrics)}`);

  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch (_) {
    /* Windows 占用：忽略 */
  }
  ORIG_LOG(`\n结果：${passed} 通过，${failed} 失败`);
  if (failures.length) {
    ORIG_LOG('失败明细：');
    for (const item of failures) ORIG_LOG(`  - ${item}`);
  }
  process.exit(failed === 0 ? 0 : 1);
}

main().catch(error => {
  console.log = ORIG_LOG;
  ORIG_LOG(`结果：${passed} 通过，${failed + 1} 失败`);
  ORIG_LOG(`专项运行异常：${error && error.stack ? error.stack : error}`);
  process.exit(1);
});
