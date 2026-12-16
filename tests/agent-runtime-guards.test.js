/**
 * 审计 P2 遗留项的运行时守卫：
 *   - P2-05：轮次上限按本次 policy 的 maxRounds 判定（不是全局 MAX_ROUNDS）；
 *   - P2-06：一次请求里连续调用工具时，外部 AbortSignal 上不留累积监听器；
 *   - P2-04：任务的 deadlineMs 在运行时真的被执行（到期收敛成 timed_out）。
 *
 * 隔离保证：落盘全部指向系统临时目录；模型走注入的桩，不请求外部服务。
 * 运行：node --test tests/agent-runtime-guards.test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { getEventListeners } = require('events');
const test = require('node:test');
const assert = require('node:assert');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-runtime-guards-'));
const SERVER = path.join(__dirname, '..', 'server');

process.env.BLUEBIRD_DATA_DIR = TMP;
process.env.MEMORY_ENABLED = 'true';
process.env.DEEPSEEK_API_KEY = 'stub-key-runtime-guards';
process.env.BLUEBIRD_AGENT_TOOLS = '';
process.env.BLUEBIRD_MONITORING = '0';
process.env.BLUEBIRD_ALLOW_PRIVATE_BASE_URL = '1';
// 全局硬上限拉到 5：只有这样，policy 里的 maxRounds=2 才可能被区分出来。
process.env.BLUEBIRD_AGENT_MAX_ROUNDS = '5';

// ---- 模型桩：可返回文本、工具调用，或挂起直到被 abort ----
let modelResponder = null;

function abortError() {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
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
          create: (body, options) => {
            const responder = modelResponder || (() => textCompletion('（无响应）'));
            return Promise.resolve(responder(body, options));
          },
        },
      };
    }
  },
};

function textCompletion(content) {
  return {
    model: 'stub-model',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  };
}

function toolCallCompletion(name, args) {
  return {
    model: 'stub-model',
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: `call_${name}`,
              type: 'function',
              function: { name, arguments: JSON.stringify(args) },
            },
          ],
        },
        finish_reason: 'tool_calls',
      },
    ],
  };
}

// 挂起直到 signal 被中止：用来证明任务 deadline 真的能打断上游模型调用。
function hangingCompletion(options) {
  return new Promise((resolve, reject) => {
    const signal = options && options.signal;

    if (!signal) {
      reject(new Error('模型调用没有收到 abort 信号'));
      return;
    }

    if (signal.aborted) {
      reject(abortError());
      return;
    }

    signal.addEventListener('abort', () => reject(abortError()), { once: true });
  });
}

const agentRuntime = require(path.join(SERVER, 'agent-runtime.js'));
const { parseTextualToolCalls, stripToolProtocolText } = require(
  path.join(SERVER, 'textual-tool-calls.js')
);
const { auditTaskClaims } = require(path.join(SERVER, 'task-claim-guard.js'));

// 每次探针调用记录 seq：正文封装解析出的调用必须真的执行到 handler。
const probeSeqs = [];

agentRuntime.registerTool({
  name: 'guard_probe',
  description: '守卫探针：记录一次调用并返回固定结果',
  parameters: {
    type: 'object',
    properties: { seq: { type: 'number' } },
  },
  validate: args => ({ ok: true, args: args && typeof args === 'object' ? args : {} }),
  handler: async args => {
    probeSeqs.push(args && args.seq);
    return {
      ok: true,
      summary: 'probe',
      seq: args && args.seq,
    };
  },
  readOnly: true,
  risk: 'read',
  timeoutMs: 2000,
});

// 校验必败的探针：复现「模型漏传必填参数」时工具返回内部错误文案的场景。
agentRuntime.registerTool({
  name: 'guard_fail_probe',
  description: '守卫探针：缺少 id 参数时校验失败',
  parameters: {
    type: 'object',
    properties: { id: { type: 'string' } },
  },
  validate: args => {
    const id = args && typeof args.id === 'string' ? args.id.trim() : '';
    if (!id) return { ok: false, error: '缺少必填参数 id' };
    return { ok: true, args: { id } };
  },
  handler: async args => ({ ok: true, summary: `probe ${args.id}` }),
  readOnly: true,
  risk: 'read',
  timeoutMs: 2000,
});

// 与线上观测到的形态一致（全角 ｜）。也用于构造半角变体。
function dsmlEnvelope(calls, bar = '｜｜') {
  const lines = [`<${bar}DSML${bar} calls>`];
  for (const call of calls) {
    lines.push(`<${bar}DSML${bar} invoke name="${call.name}">`);
    for (const [key, value] of Object.entries(call.args || {})) {
      lines.push(
        `<${bar}DSML${bar} parameter name="${key}" string="true">${String(value)}</${bar}DSML${bar} parameter>`
      );
    }
    lines.push(`</${bar}DSML${bar} invoke>`);
  }
  lines.push(`</${bar}DSML${bar} calls>`);
  return lines.join('\n');
}

function policyWith(budgets = {}) {
  return {
    schemaVersion: 1,
    mode: 'bounded_autonomy',
    planning: { generatePlan: false, stagedExecution: false },
    tools: {
      allowedTools: ['guard_probe'],
      maxToolCalls: 8,
      maxReadOnlyRetries: 0,
    },
    budgets: {
      maxRounds: 2,
      maxTotalMs: 30000,
      ...budgets,
    },
  };
}

function abortListenerCount(signal) {
  return getEventListeners(signal, 'abort').length;
}

test('P2-05：轮次上限按 policy 的 maxRounds 判定，不用全局 MAX_ROUNDS', async () => {
  modelResponder = body => {
    const hasToolResult = (body.messages || []).some(m => m.role === 'tool');
    return hasToolResult
      ? textCompletion('已完成。')
      : toolCallCompletion('guard_probe', { seq: 1 });
  };

  const outcome = await agentRuntime.runAgentTurn({
    messages: [{ role: 'user', content: '跑一次探针' }],
    sessionId: 's-guard',
    policy: policyWith({ maxRounds: 2 }),
  });

  assert.equal(outcome.rounds, 2, `实际轮次 ${outcome.rounds}`);
  assert.equal(outcome.maxRounds, 2, `实际上限 ${outcome.maxRounds}`);
  assert.equal(
    outcome.reachedMaxRounds,
    true,
    '按 policy 的 maxRounds=2 跑满两轮，应判定为到达轮次上限'
  );
});

// ---- 正文工具调用封装（DSML）：只认严格结构，解析结果必须真执行 ----

test('正文工具调用封装：严格解析、兼容半角分隔符，残缺封装一律拒绝', () => {
  assert.equal(parseTextualToolCalls('普通模型回复'), null);
  assert.equal(parseTextualToolCalls(''), null);
  assert.equal(parseTextualToolCalls(null), null);

  const fullWidth = parseTextualToolCalls(
    `提交如下：\n\n${dsmlEnvelope([{ name: 'guard_probe', args: { seq: 3 } }])}\n\n以上。`
  );
  assert.ok(fullWidth, '完整封装应被解析');
  assert.equal(fullWidth.text, '提交如下：\n\n\n\n以上。');
  assert.equal(fullWidth.calls.length, 1);
  assert.equal(fullWidth.calls[0].function.name, 'guard_probe');
  assert.deepEqual(JSON.parse(fullWidth.calls[0].function.arguments), { seq: '3' });

  const halfWidth = parseTextualToolCalls(
    dsmlEnvelope([{ name: 'guard_probe', args: { seq: 4 } }], '||')
  );
  assert.ok(halfWidth, '半角分隔符同样应被解析');
  assert.equal(halfWidth.calls.length, 1);

  // 残缺：只有开标签 / 只有外层没有 invoke / 没闭合 —— 一律 null，不改写正文。
  assert.equal(parseTextualToolCalls('<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="x">'), null);
  assert.equal(parseTextualToolCalls('<｜｜DSML｜｜ calls>\n</｜｜DSML｜｜ calls>'), null);
  assert.equal(
    parseTextualToolCalls(
      '<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="guard_probe">\n</｜｜DSML｜｜ calls>'
    ),
    null
  );

  // 2026-11-22 真机形态：<tool_call> 标签 + 首行函数名 + JSON 正文。
  const tagged = parseTextualToolCalls(
    '<tool_call>guard_probe\n{"seq": 9}</tool_call>'
  );
  assert.ok(tagged, '<tool_call> 形态应被解析');
  assert.equal(tagged.calls.length, 1);
  assert.equal(tagged.calls[0].function.name, 'guard_probe');
  assert.deepEqual(JSON.parse(tagged.calls[0].function.arguments), { seq: 9 });
  assert.equal(tagged.text, '');

  const taggedWrapped = parseTextualToolCalls(
    '先记一下。\n<tool_calls><tool_call>guard_probe\n{"seq": 10}</tool_call></tool_calls>'
  );
  assert.ok(taggedWrapped, '<tool_calls> 外层包裹应被解析');
  assert.equal(taggedWrapped.calls.length, 1);
  assert.equal(taggedWrapped.text, '先记一下。');

  assert.equal(
    parseTextualToolCalls('<tool_call>guard_probe\nnot-json</tool_call>'),
    null,
    'JSON 正文不合法时不得猜测'
  );
  assert.equal(
    stripToolProtocolText('前面 <tool_call>bad</tool_call> 后面'),
    '前面 后面',
    '无法解析的协议块也不得原样交付'
  );
});

test('正文工具调用封装：末轮不下发 tools 仍执行解析出的调用，回复不含标记', async () => {
  probeSeqs.length = 0;
  let finalRequest = null;

  modelResponder = body => {
    const hasToolResult = (body.messages || []).some(m => m.role === 'tool');
    if (!hasToolResult) return toolCallCompletion('guard_probe', { seq: 1 });

    finalRequest = body;
    return textCompletion(
      `检索完成，下面提交候选记忆。\n\n${dsmlEnvelope([
        { name: 'guard_probe', args: { seq: 2 } },
      ])}`
    );
  };

  const outcome = await agentRuntime.runAgentTurn({
    messages: [{ role: 'user', content: '先检索再提交' }],
    sessionId: 's-textual-final',
    policy: policyWith({ maxRounds: 2 }),
  });

  assert.equal(outcome.rounds, 2);
  assert.ok(finalRequest, '应捕获到末轮请求');
  assert.equal(finalRequest.tools, undefined, '末轮不得下发 tools');
  assert.deepEqual(probeSeqs, [1, 2], '末轮正文封装里的调用必须真的执行');
  assert.equal(outcome.toolSteps.length, 2, '两次探针都应记入 toolSteps');
  assert.equal(outcome.rawReply, '检索完成，下面提交候选记忆。');
  assert.ok(!outcome.rawReply.includes('DSML'), '交付正文不得残留封装标记');
});

test('正文工具调用封装：末轮只有调用没有正文时，给出明确说明而不是空回复', async () => {
  probeSeqs.length = 0;

  modelResponder = body => {
    const hasToolResult = (body.messages || []).some(m => m.role === 'tool');
    if (!hasToolResult) return toolCallCompletion('guard_probe', { seq: 21 });

    // 末轮正文只有封装、没有一句人话：解析后必须执行，且不能交出空回复。
    return textCompletion(dsmlEnvelope([{ name: 'guard_probe', args: { seq: 22 } }]));
  };

  const outcome = await agentRuntime.runAgentTurn({
    messages: [{ role: 'user', content: '写一句想对我说的话' }],
    sessionId: 's-textual-final-empty',
    policy: policyWith({ maxRounds: 2 }),
  });

  assert.deepEqual(probeSeqs, [21, 22], '末轮封装里的调用必须真的执行');
  // 不再用裸工具摘要（如「找到 8 条网络结果」）冒充回复。
  assert.match(outcome.rawReply, /本轮执行了 guard_probe、guard_probe/);
  assert.match(outcome.rawReply, /没有生成结论/);
});

test('正文工具调用封装：结论补轮的消息链合法（末轮回执必有 assistant.tool_calls）', async () => {
  probeSeqs.length = 0;
  let conclusionRequest = null;

  modelResponder = body => {
    const messages = body.messages || [];
    const isConclusionRetry = messages.some(
      m => m.role === 'user' && String(m.content).includes('不要再调用任何工具')
    );
    if (isConclusionRetry) {
      conclusionRequest = body;
      return textCompletion('搜索完成，结论：今天有 8 条 AI 新闻。');
    }
    const hasToolResult = messages.some(m => m.role === 'tool');
    if (!hasToolResult) return toolCallCompletion('guard_probe', { seq: 41 });
    // 末轮只有封装、没有正文，触发结论补轮。
    return textCompletion(dsmlEnvelope([{ name: 'guard_probe', args: { seq: 42 } }]));
  };

  const outcome = await agentRuntime.runAgentTurn({
    messages: [{ role: 'user', content: '查一下今天的 AI 新闻' }],
    sessionId: 's-textual-final-conclusion',
    policy: policyWith({ maxRounds: 2 }),
  });

  assert.ok(conclusionRequest, '末轮无正文时应发起结论补轮');
  const seenToolCalls = new Set();
  for (const message of conclusionRequest.messages) {
    if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) seenToolCalls.add(call.id);
    }
    if (message.role === 'tool') {
      // DeepSeek 实测：悬空 tool 回执会让补轮直接 400，用户只剩工具回执兜底。
      assert.ok(
        seenToolCalls.has(message.tool_call_id),
        `tool 回执 ${message.tool_call_id} 之前必须有对应的 assistant.tool_calls`
      );
    }
  }
  assert.equal(outcome.rawReply, '搜索完成，结论：今天有 8 条 AI 新闻。');
});

test('正文工具调用封装：末轮只有失败的调用时，不得把工具校验错误当成助手回复', async () => {
  probeSeqs.length = 0;

  modelResponder = body => {
    const hasToolResult = (body.messages || []).some(m => m.role === 'tool');
    if (!hasToolResult) return toolCallCompletion('guard_probe', { seq: 31 });

    // 末轮只吐一个漏了必填参数的封装调用，没有一句人话。
    return textCompletion(dsmlEnvelope([{ name: 'guard_fail_probe', args: {} }]));
  };

  const policy = policyWith({ maxRounds: 2 });
  policy.tools.allowedTools = ['guard_probe', 'guard_fail_probe'];

  const outcome = await agentRuntime.runAgentTurn({
    messages: [{ role: 'user', content: '让他写' }],
    sessionId: 's-textual-final-failed',
    policy,
  });

  assert.deepEqual(probeSeqs, [31], '末轮封装里的调用必须真的执行');
  assert.equal(outcome.toolSteps.at(-1).ok, false, '失败的调用仍要记入 toolSteps');
  assert.ok(
    outcome.toolSteps.at(-1).summary.includes('缺少必填参数'),
    '工具轨迹保留原始错误，便于排查'
  );
  assert.equal(
    outcome.rawReply,
    '本轮执行了 guard_probe、guard_fail_probe（失败），但最后一步失败。请重试或让我继续。'
  );
  assert.ok(
    !outcome.rawReply.includes('缺少必填参数'),
    '助手回复不得透传工具内部校验文案'
  );
});

test('正文工具调用封装：普通轮次解析后照常进入下一轮并回传工具结果', async () => {
  probeSeqs.length = 0;
  let secondRequest = null;

  modelResponder = body => {
    const hasToolResult = (body.messages || []).some(m => m.role === 'tool');
    if (!hasToolResult) {
      return textCompletion(`先查一下。\n\n${dsmlEnvelope([
        { name: 'guard_probe', args: { seq: 7 } },
      ])}`);
    }
    secondRequest = body;
    return textCompletion('已写入。');
  };

  const outcome = await agentRuntime.runAgentTurn({
    messages: [{ role: 'user', content: '查完再写' }],
    sessionId: 's-textual-normal',
    policy: policyWith({ maxRounds: 3 }),
  });

  assert.equal(outcome.rounds, 2);
  assert.deepEqual(probeSeqs, [7]);
  assert.equal(outcome.rawReply, '已写入。');
  assert.ok(
    secondRequest && secondRequest.messages.some(m => m.role === 'tool'),
    '下一轮请求应包含 tool 结果消息'
  );
});

test('正文工具调用封装：<tool_call> 标签形态必须真执行，交付正文不残留协议文本', async () => {
  probeSeqs.length = 0;
  let secondRequest = null;

  modelResponder = body => {
    const hasToolResult = (body.messages || []).some(m => m.role === 'tool');
    if (!hasToolResult) {
      return textCompletion(
        '记一下。\n<tool_call>guard_probe\n{"seq": 11}</tool_call>'
      );
    }
    secondRequest = body;
    return textCompletion('记好了。');
  };

  const outcome = await agentRuntime.runAgentTurn({
    messages: [{ role: 'user', content: '记一下' }],
    sessionId: 's-textual-tag',
    policy: policyWith({ maxRounds: 3 }),
  });

  assert.deepEqual(probeSeqs, [11], '标签形态的调用必须真的执行');
  assert.equal(outcome.rawReply, '记好了。');
  assert.ok(!outcome.rawReply.includes('tool_call'), '交付正文不得残留协议标记');
  assert.ok(
    secondRequest && secondRequest.messages.some(m => m.role === 'tool'),
    '下一轮请求应包含 tool 结果消息'
  );
});

// ---- 回复里的任务声明核对：不许把编造的任务 ID / 排队状态当事实交付 ----

test('任务声明核对：未知任务 ID 替换为「不存在」并追加系统校验说明', () => {
  const reply =
    '扔了，返回了任务 ID：`task_4c6f4dbb-18a4-4d8d-9a53-9d5f6b0e2a71`，状态 queued。';
  const out = auditTaskClaims(reply, {
    lookupTask: () => null,
    listSessionTasks: () => [],
    dispatchedThisTurn: false,
  });

  assert.equal(out.violations[0].kind, 'unknown_task_id');
  assert.ok(!out.reply.includes('task_4c6f4dbb'), '未知 ID 不得原样交付');
  assert.ok(out.reply.includes('task_（不存在）'));
  assert.ok(out.reply.includes('系统校验'));
});

test('任务声明核对：已知任务 ID 原样保留；无据排队声明才追加说明', () => {
  const known = 'task_aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const okReply = `任务 ${known} 已进入队列。`;
  const ok = auditTaskClaims(okReply, {
    lookupTask: id => (id === known ? { status: 'queued' } : null),
    listSessionTasks: () => [],
    dispatchedThisTurn: false,
  });
  assert.deepEqual(ok.violations, []);
  assert.equal(ok.reply, okReply);

  const now = Date.parse('2026-11-07T16:36:00Z');

  // 会话里既无活跃任务、也无 10 分钟内新任务：排队声明无据。
  const stale = auditTaskClaims('队列里是个 queued，没转 completed。', {
    lookupTask: () => null,
    listSessionTasks: () => [],
    dispatchedThisTurn: false,
    now,
  });
  assert.equal(stale.violations[0].kind, 'dispatch_without_task');
  assert.ok(stale.reply.includes('系统校验'));

  // 会话里有正在跑的任务：不误报。
  const benign = auditTaskClaims('队列里是个 queued。', {
    lookupTask: () => null,
    listSessionTasks: () => [{ status: 'running', createdAt: '2026-11-07T16:30:00Z' }],
    dispatchedThisTurn: false,
    now,
  });
  assert.deepEqual(benign.violations, []);

  // 本轮真的派发了：即便任务尚未写入列表，也不追加说明。
  const justDispatched = auditTaskClaims('已派发，状态 queued。', {
    lookupTask: () => null,
    listSessionTasks: () => [],
    dispatchedThisTurn: true,
    now,
  });
  assert.deepEqual(justDispatched.violations, []);
});

test('P2-06：连续工具调用不会在外部 AbortSignal 上累积监听器', async () => {
  const controller = new AbortController();
  const cache = new Map();

  for (let i = 0; i < 15; i += 1) {
    const result = await agentRuntime.executeToolCall(
      'guard_probe',
      { seq: i },
      {
        sessionId: 's-guard',
        userText: '探针',
        cache,
        abortSignal: controller.signal,
      }
    );
    assert.equal(result.ok, true);
  }

  assert.equal(
    abortListenerCount(controller.signal),
    0,
    `外部信号上仍有 ${abortListenerCount(controller.signal)} 个 abort 监听器`
  );
});

test('P2-06：外部信号已中止时，工具调用立即返回而不挂监听器', async () => {
  const controller = new AbortController();
  controller.abort();

  const result = await agentRuntime.executeToolCall(
    'guard_probe',
    { seq: 99 },
    {
      sessionId: 's-guard',
      userText: '探针',
      cache: new Map(),
      abortSignal: controller.signal,
    }
  );

  assert.ok(result, '应返回结构化结果而不是抛异常');
  assert.equal(abortListenerCount(controller.signal), 0);
});

// ---- P2-04：任务 deadlineMs 在运行时被执行 ----

const BOT_KEY = 'guard-bot-key-1234567890';
const GLOBAL_KEY = 'global-key-must-not-be-used';

test.before(async () => {
  const apiConfigs = require(path.join(SERVER, 'api-configs.js'));
  const config = require(path.join(SERVER, 'agents', 'config.js'));
  const credentials = require(path.join(SERVER, 'agents', 'credentials.js'));

  const added = apiConfigs.addModelProvider({
    name: 'Guard Test Provider',
    baseUrl: 'http://127.0.0.1:65535/v1',
    apiKey: GLOBAL_KEY,
    models: [
      {
        id: 'guard-test-model',
        name: 'Guard Test Model',
        capabilities: { tools: true, vision: false },
      },
    ],
  });
  assert.ok(added.provider, `provider setup failed: ${JSON.stringify(added)}`);

  config.updateConfig('memory', {
    enabled: true,
    modelProfile: {
      providerId: added.provider.id,
      modelId: 'guard-test-model',
      temperature: 0.2,
      maxTokens: 512,
      timeoutMs: 60000,
    },
  });

  const credential = credentials.putCredential({
    botId: 'memory',
    providerId: added.provider.id,
    apiKey: BOT_KEY,
  });
  config.setCredentialId('memory', credential.credentialId);
});

test.after(async () => {
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch (_) {
    /* ignore */
  }
});

async function waitForTask(tasks, taskId, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const task = tasks.getTask(taskId);
    if (task && tasks.isTerminalStatus(task.status)) return task;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return tasks.getTask(taskId);
}

test('P2-04：任务超过 deadlineMs 后收敛为 timed_out', async () => {
  const tasks = require(path.join(SERVER, 'agents', 'tasks.js'));
  const runtime = require(path.join(SERVER, 'agents', 'runtime.js'));

  modelResponder = (body, options) => hangingCompletion(options);

  const task = tasks.createTask({
    botId: 'memory',
    taskType: 'memory.search',
    goal: '检索一条不存在的记忆',
    allowedTools: ['workspace_list'],
    deadlineMs: 5000,
  });

  const startedAt = Date.now();
  runtime.startTask(task.taskId);
  const finished = await waitForTask(tasks, task.taskId, 20000);
  const elapsed = Date.now() - startedAt;

  assert.equal(finished.status, 'timed_out', `实际状态 ${finished.status}`);
  assert.equal(
    finished.errorCode,
    'deadline_exceeded',
    `实际错误码 ${finished.errorCode}`
  );
  assert.ok(elapsed >= 4500, `不应早于 deadline 结束，实际 ${elapsed}ms`);
  assert.ok(elapsed < 15000, `应贴着 deadline 结束，实际 ${elapsed}ms`);
});

test('委派意图识别：必须同时出现动作与受理方，否定与词面相似不误判', () => {
  const { requiresDelegation } = require(path.join(SERVER, 'tool-postcondition'));
  const cases = [
    ['把「Bluebird 流式实现要点」派给研究员去调研。', true],
    ['让 executor 跑一下迁移脚本', true],
    ['这个交给子 agent 处理', true],
    ['委派给 reviewer 审一遍', true],
    ['转交给 researcher 就行', true],
    ['这个不用派给研究员，你自己给结论就行。', false],
    ['别交给研究员，我自己来看。', false],
    ['解释一下派生类是什么意思。', false],
    ['帮我记住这件事。', false],
    ['让我想想这段代码怎么改。', false],
    ['', false],
  ];
  for (const [text, expected] of cases) {
    assert.equal(
      requiresDelegation(text),
      expected,
      `「${text}」应判定为 ${expected}`
    );
  }
  assert.equal(requiresDelegation(null), false);
  assert.equal(requiresDelegation(undefined), false);
});

// ---- M 组：交付前协议文本清洗（第 8 步） ----
const { looksLikeToolProtocol } = require(path.join(SERVER, 'textual-tool-calls'));

function nl(parts) {
  return parts.join('\n');
}

test('M1: 完整的 <tool_call> 块被剥离，前后正文保留', () => {
  const input = nl([
    '好的，我记一下。',
    '<tool_call>memory_remember',
    '{"content":"林舟喜欢 Python"}',
    '</tool_call>',
  ]);
  const out = stripToolProtocolText(input);
  assert.equal(looksLikeToolProtocol(input), true);
  assert.ok(!out.includes('tool_call'), out);
  assert.ok(!out.includes('林舟喜欢 Python'), out);
  assert.ok(out.includes('好的，我记一下。'), out);
});

test('M2: 未闭合的 <tool_call> 尾部被剥离', () => {
  const input = nl([
    '收到，我来处理。',
    '<tool_call>memory_remember',
    '{"content":"半截调用',
  ]);
  const out = stripToolProtocolText(input);
  assert.equal(looksLikeToolProtocol(input), true);
  assert.ok(!out.includes('tool_call'), out);
  assert.ok(!out.includes('半截调用'), out);
  assert.ok(out.includes('收到，我来处理。'), out);
});

test('M3: 未闭合的 DSML 封装尾部被剥离', () => {
  const open = '<｜｜DSML｜｜ calls>';
  const invoke = '<｜｜DSML｜｜ invoke name="memory_remember">';
  const input = nl(['我这就记。', open, invoke, 'parameter name="content"']);
  const out = stripToolProtocolText(input);
  assert.equal(looksLikeToolProtocol(input), true);
  assert.ok(!out.includes('DSML'), out);
  assert.ok(out.includes('我这就记。'), out);
});

test('M4: 内部候选标记被剥离，普通方括号与 markdown 链接不误伤', () => {
  const input = nl([
    '[memory_remember 候选] 林舟喜欢 Python。',
    '参考 [年糕](/img/niangao.png) 和 [重要] 提醒。',
  ]);
  const out = stripToolProtocolText(input);
  assert.ok(!out.includes('memory_remember 候选'), out);
  assert.ok(out.includes('林舟喜欢 Python。'), out);
  assert.ok(out.includes('[年糕](/img/niangao.png)'), out);
  assert.ok(out.includes('[重要] 提醒。'), out);
});

const FENCE = '`'.repeat(3);
const CALL_OPEN = '<tool_' + 'call' + '>';
const CALL_BARE = '<tool_' + 'call';
const NL = '\n';

test('M5: 代码示例里的协议文本原样保留，不当成协议剥离', () => {
  const fenced = [
    '文档里这样写：',
    FENCE,
    '  ' + CALL_BARE + 'memory_remember',
    '  {"content":"示例"}',
    FENCE,
    '以上。',
  ].join(NL);
  const out = stripToolProtocolText(fenced);
  assert.ok(out.includes(CALL_BARE + 'memory_remember'), `围栏代码被误删：${out}`);
  assert.ok(out.includes('以上。'), out);

  const inline = `行内写法 ${'`'}${CALL_BARE}...${'`'} 只是说明。`;
  const inlineOut = stripToolProtocolText(inline);
  assert.ok(inlineOut.includes(`${'`'}${CALL_BARE}...${'`'}`), `行内代码被误删：${inlineOut}`);
  assert.ok(inlineOut.includes('只是说明。'), inlineOut);
});

test('M6: 普通尖括号、数学符号与标签说明不被误删', () => {
  const prose = '当 a<b 且 n>=1 时，容器 <div> 需要闭合；另有 1<2 的比较。';
  const out = stripToolProtocolText(prose);
  assert.equal(out, prose);
});

test('M7: 整条只有协议文本时清洗为空，由调用方给可读兜底', () => {
  const only = [CALL_BARE + 'memory_remember', '{"content":"x"}'].join(NL);
  assert.equal(stripToolProtocolText(only), '');
  assert.equal(looksLikeToolProtocol(only), true);
  assert.equal(looksLikeToolProtocol('今天天气不错'), false);
  assert.equal(looksLikeToolProtocol(CALL_OPEN), true);
});

test('M8: 模型调用错误码前后端集合并集一致，且每个都有中文文案', () => {
  const adapterSource = fs.readFileSync(
    path.join(SERVER, 'model-adapter.js'),
    'utf8'
  );
  const statusBlock = /const ERROR_STATUS = Object\.freeze\(\{([\s\S]*?)\n\}\);/.exec(
    adapterSource
  );
  const messageBlock = /const ERROR_MESSAGE = Object\.freeze\(\{([\s\S]*?)\n\}\);/.exec(
    adapterSource
  );
  assert.ok(statusBlock && messageBlock, 'model-adapter 错误码表锚点缺失');
  const serverCodes = [...statusBlock[1].matchAll(/^\s*([a-z_]+):\s*\d+,/gm)].map(m => m[1]);
  const messageCodes = [...messageBlock[1].matchAll(/^\s*([a-z_]+):/gm)].map(m => m[1]);
  assert.deepEqual(
    serverCodes.slice().sort(),
    messageCodes.slice().sort(),
    '每个错误码都要有服务端中文文案，不能只有状态码'
  );

  const webSource = fs.readFileSync(
    path.join(SERVER, '..', 'lib', 'api', 'errors.ts'),
    'utf8'
  );
  const unionBlock = /export type ModelCallErrorCode =([\s\S]*?);/.exec(webSource);
  assert.ok(unionBlock, 'lib/api/errors.ts 的 ModelCallErrorCode 锚点缺失');
  const clientCodes = [...unionBlock[1].matchAll(/'([a-z_]+)'/g)].map(m => m[1]);
  assert.deepEqual(
    serverCodes.slice().sort(),
    clientCodes.slice().sort(),
    `前后端错误码集合不一致：server=${serverCodes.join(',')} client=${clientCodes.join(',')}`
  );

  const apiUnion = /export type ApiErrorCode =([\s\S]*?);/.exec(webSource);
  assert.ok(apiUnion, 'lib/api/errors.ts 的 ApiErrorCode 锚点缺失');
  const nonModelCodes = [...apiUnion[1].matchAll(/'([a-z_]+)'/g)].map(m => m[1]);
  const allClientCodes = new Set([...clientCodes, ...nonModelCodes]);

  const hintBlock = /const ACTION_HINTS: Partial<Record<string, string>> = \{([\s\S]*?)\n\};/.exec(
    webSource
  );
  assert.ok(hintBlock, 'ACTION_HINTS 锚点缺失');
  const hintCodes = [...hintBlock[1].matchAll(/^\s*([a-z_]+):/gm)].map(m => m[1]);
  for (const code of hintCodes) {
    assert.ok(allClientCodes.has(code), `提示表引用了未声明的错误码：${code}`);
  }
  // 用户能立刻行动的三类必须有提示文案，不能只在控制台里出现。
  for (const code of ['auth', 'model_not_found', 'cancelled']) {
    assert.ok(serverCodes.includes(code), `服务端缺少错误码：${code}`);
  }
  assert.ok(hintCodes.includes('auth') && hintCodes.includes('model_not_found'));
});

test('委派任务：跑满轮次且只有工具回执时，强制补一轮正文结论', async () => {
  probeSeqs.length = 0;
  let calls = 0;
  modelResponder = body => {
    calls += 1;
    // 第 1 轮真实调用工具；第 2 轮（末轮）空正文；补轮给出结论。
    if (calls === 1) return toolCallCompletion('guard_probe', { seq: 41 });
    if (calls === 2) return textCompletion('');
    return textCompletion('最终结论：文件已核对完成');
  };

  const outcome = await agentRuntime.runAgentTurn({
    messages: [{ role: 'user', content: '读文件并给结论' }],
    sessionId: 's-conclusion-retry',
    policy: policyWith({ maxRounds: 2 }),
    requireConclusion: true,
  });

  assert.equal(outcome.conclusionRetry, true);
  assert.equal(outcome.rawReply, '最终结论：文件已核对完成');
  assert.equal(outcome.conclusionFallback, false);
  assert.deepEqual(probeSeqs, [41]);
});

test('补轮仍无正文时标记 conclusionFallback，交给调用方拦截 completed', async () => {
  probeSeqs.length = 0;
  modelResponder = () => toolCallCompletion('guard_probe', { seq: 51 });

  const outcome = await agentRuntime.runAgentTurn({
    messages: [{ role: 'user', content: '读文件并给结论' }],
    sessionId: 's-conclusion-fallback',
    policy: policyWith({ maxRounds: 2 }),
    requireConclusion: true,
  });

  assert.equal(outcome.conclusionRetry, true);
  assert.equal(outcome.conclusionFallback, true);
  assert.match(outcome.rawReply, /probe/, '最后仍是工具回执摘要');
});
