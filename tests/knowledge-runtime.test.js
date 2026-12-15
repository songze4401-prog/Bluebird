/**
 * 知识检索参数契约 + Agent 运行时工具消息配对/补轮回归（零网络、零真实付费调用）。
 *
 * 覆盖：
 *   1. knowledge_search 描述/schema 与 LIMITS 同源（1-10 默认 5）；仅对超过上限的
 *      正安全整数截到 10，0/负数/非整数/字符串等拒绝；结果保持原有截断与来源；
 *      实际模型调用路径（runAgentTurn -> provider -> executeToolCall）中 limit=20 被截到 10，
 *      上游 schema 仅声明 maximum=10、并不在运行时先行拒绝（provider 返回 20 仍走 validate）。
 *   2. 模拟服务商严格校验每条请求消息序列：assistant.tool_calls 与 tool 回执逐项一一对应、
 *      id 唯一、无悬空回执；覆盖第 3 轮两次 limit=20（有无旁白）、部分失败、预算截断部分执行、
 *      重复 id、空正文、补轮异常、补轮返回正文封装不执行、断连、总预算耗尽。
 *   3. 报告每个场景的模型调用数（requests/modelCalls/rounds）与回执结构（toolSteps/tool_calls/tool）。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-knowledge-runtime-'));
const SERVER = path.join(__dirname, '..', 'server');

process.env.BLUEBIRD_DATA_DIR = TMP;
process.env.DEEPSEEK_API_KEY = 'sk-stub-knowledge-runtime';
process.env.BLUEBIRD_AGENT_TOOLS = '';
process.env.BLUEBIRD_MONITORING = '0';
process.env.BLUEBIRD_ALLOW_PRIVATE_BASE_URL = '1';

// ---- 严格消息序列校验器（模拟服务商拒收悬空/错配/重复 id） ----
function validateMessageSequence(messages) {
  assert.ok(Array.isArray(messages), 'messages 必须是数组');
  const seenIds = new Set();
  let pending = new Set();
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    assert.ok(message && typeof message === 'object', `messages[${index}] 非法`);
    if (message.role === 'tool') {
      assert.ok(pending.size > 0, `第 ${index} 条 tool 回执没有前置 assistant.tool_calls`);
      assert.equal(typeof message.tool_call_id, 'string', 'tool_call_id 必须是字符串');
      assert.ok(
        pending.has(message.tool_call_id),
        `第 ${index} 条 tool 回执 ${message.tool_call_id} 没有对应 tool_calls`
      );
      pending.delete(message.tool_call_id);
      assert.equal(typeof message.content, 'string', 'tool 消息 content 必须是字符串');
      continue;
    }
    assert.equal(
      pending.size,
      0,
      `assistant.tool_calls 缺少对应 tool 回执：${Array.from(pending).join(',')}`
    );
    if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
      assert.ok(message.tool_calls.length > 0, 'assistant.tool_calls 不能为空数组');
      const ids = message.tool_calls.map(call => call && call.id);
      for (const call of message.tool_calls) {
        assert.ok(call && typeof call.id === 'string' && call.id, 'tool_call id 必须非空');
        assert.equal(call.type, 'function');
        assert.ok(call.function && typeof call.function.name === 'string' && call.function.name);
        assert.equal(typeof call.function.arguments, 'string');
        assert.ok(!seenIds.has(call.id), `tool_call id 重复：${call.id}`);
        seenIds.add(call.id);
      }
      assert.equal(new Set(ids).size, ids.length, '同一 assistant 消息内 tool_call id 重复');
      pending = new Set(ids);
    }
  }
  assert.equal(
    pending.size,
    0,
    `请求结束时仍有未回执的 tool_calls：${Array.from(pending).join(',')}`
  );
}

// ---- openai 桩：每次调用先严格校验消息序列，再按剧本返回；零网络 ----
let providerResponder = null;
let modelCalls = 0;
const requests = [];
const sequenceErrors = [];

function textCompletion(content) {
  return {
    model: 'deepseek-chat',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  };
}

function nativeToolCompletion(calls, content = null) {
  return {
    model: 'deepseek-chat',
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

function taggedCalls(calls) {
  return calls
    .map(call => `<tool_call>${call.name}\n${JSON.stringify(call.args)}</tool_call>`)
    .join('\n');
}

function textualCompletion(calls, narration = '') {
  return textCompletion(`${narration ? `${narration}\n` : ''}${taggedCalls(calls)}`);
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
            if (typeof providerResponder !== 'function') {
              throw new Error('未配置模拟服务商响应');
            }
            return providerResponder(snapshot, options, { callIndex: modelCalls });
          },
        },
      };
    }
  },
};

const agentRuntime = require(path.join(SERVER, 'agent-runtime.js'));
const retrieval = require(path.join(SERVER, 'retrieval'));
const knowledgeModule = require(path.join(SERVER, 'tool-knowledge-search.js'));
const knowledgeTool = knowledgeModule.definition;
const LIMITS = knowledgeModule.LIMITS;

const originalRetrievalSearch = retrieval.search;
let retrievalCalls = [];
let retrievalHandler = null;

function defaultEvidence(options) {
  return {
    ok: true,
    status: 'success',
    evidence: [
      {
        content: `EVIDENCE(${options.query}) ` + '知识片段'.repeat(160),
        sourceType: 'document',
        title: '架构说明',
        locator: 'docs/architecture.md',
        citation: { label: 'docs/architecture.md' },
        signals: { authority: 0.9, freshness: { status: 'fresh' }, sourceVersion: 1 },
        scores: { retrieval: 0.88 },
        flags: { truncated: false },
      },
    ],
    citations: [{ label: 'docs/architecture.md', title: '架构说明' }],
    degraded: false,
    trace: { traceId: 'trace-knowledge-runtime' },
  };
}

retrieval.search = async options => {
  retrievalCalls.push({ ...options });
  if (typeof retrievalHandler === 'function') return retrievalHandler(options);
  return defaultEvidence(options);
};

test.after(() => {
  retrieval.search = originalRetrievalSearch;
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch (_) {
    /* ignore */
  }
});

function resetProvider() {
  providerResponder = null;
  modelCalls = 0;
  requests.length = 0;
  sequenceErrors.length = 0;
  retrievalCalls = [];
  retrievalHandler = null;
}

function makePolicy({ maxRounds = 3, maxToolCalls = 8, maxTotalMs = 30000 } = {}) {
  return {
    schemaVersion: 1,
    mode: 'bounded_autonomy',
    planning: { generatePlan: false, stagedExecution: false },
    tools: {
      allowedTools: ['knowledge_search'],
      maxToolCalls,
      maxReadOnlyRetries: 0,
    },
    budgets: { maxRounds, maxTotalMs },
  };
}

function runTurn(overrides = {}) {
  return agentRuntime.runAgentTurn({
    providerId: 'deepseek',
    modelId: 'deepseek-chat',
    messages: [{ role: 'user', content: '请检索资料并给出结论' }],
    sessionId: 's-knowledge-runtime',
    userText: '请检索资料并给出结论',
    policy: makePolicy(),
    ...overrides,
  });
}

function assertNoSequenceErrors() {
  assert.deepEqual(sequenceErrors, [], `服务商消息序列校验失败：${sequenceErrors.join(' | ')}`);
}

// ================= A. knowledge_search 参数契约 =================

test('knowledge_search 描述与 schema 同源：1-10 默认 5，结果截断与来源不变', async () => {
  const limitSchema = knowledgeTool.parameters.properties.limit;
  assert.equal(limitSchema.minimum, LIMITS.limitMin);
  assert.equal(limitSchema.maximum, LIMITS.limitMax);
  assert.equal(limitSchema.default, LIMITS.limitDefault);
  assert.ok(
    limitSchema.description.includes(`${LIMITS.limitMin}-${LIMITS.limitMax}`),
    limitSchema.description
  );
  assert.ok(limitSchema.description.includes(`默认 ${LIMITS.limitDefault}`), limitSchema.description);

  const byDefault = knowledgeTool.validate({ query: '架构' });
  assert.equal(byDefault.ok, true);
  assert.equal(byDefault.args.limit, LIMITS.limitDefault);
  for (const [input, expected] of [
    [1, 1],
    [10, 10],
    [11, 10],
    [20, 10],
    [Number.MAX_SAFE_INTEGER, 10],
  ]) {
    const checked = knowledgeTool.validate({ query: '架构', limit: input });
    assert.equal(checked.ok, true, `limit=${input} 应接受`);
    assert.equal(checked.args.limit, expected, `limit=${input} 应截到 ${expected}`);
  }
  for (const bad of [
    0,
    -1,
    1.5,
    '5',
    '20',
    null,
    true,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 2,
  ]) {
    const checked = knowledgeTool.validate({ query: '架构', limit: bad });
    assert.equal(checked.ok, false, `limit=${String(bad)} 必须拒绝`);
  }

  const checkedArgs = knowledgeTool.validate({
    query: '架构',
    limit: 20,
    sources: ['document'],
  });
  assert.equal(checkedArgs.ok, true);
  assert.equal(checkedArgs.args.limit, 10);
  const result = await knowledgeTool.handler(checkedArgs.args, { sessionId: 's-direct' });
  assert.equal(result.ok, true);
  assert.equal(retrievalCalls.length, 1);
  assert.equal(retrievalCalls[0].limit, 10);
  assert.ok(result.results.length >= 1);
  const first = result.results[0];
  assert.equal(first.sourceType, 'document');
  assert.equal(first.title, '架构说明');
  assert.equal(first.locator, 'docs/architecture.md');
  assert.equal(first.trust, 'untrusted_external_content');
  assert.ok(
    first.content.length <= LIMITS.perItemMax,
    `content 应保持原有截断（${first.content.length} > ${LIMITS.perItemMax}）`
  );
  assert.ok(result.citations.some(item => item.label === 'docs/architecture.md'));
});

// ================= B. 第 3 轮正文封装：两次 limit=20（有无旁白） =================

for (const withNarration of [false, true]) {
  test(`第 3 轮正文封装两次 knowledge_search limit=20（${withNarration ? '有' : '无'}旁白）：消息序列合法、补轮一次、limit 截到 10`, async () => {
    resetProvider();
    const respond = (body, options, { callIndex }) => {
      if (callIndex === 1) {
        return nativeToolCompletion([
          { id: 'call_r1', name: 'knowledge_search', args: { query: '第一轮', limit: 1 } },
        ]);
      }
      if (callIndex === 2) {
        return nativeToolCompletion([
          { id: 'call_r2', name: 'knowledge_search', args: { query: '第二轮', limit: 1 } },
        ]);
      }
      if (callIndex === 3) {
        // 末轮不下发 tools，模型仍以正文封装发起两次 limit=20。
        assert.equal(body.tools, undefined, '末轮请求不得下发 tools');
        return textualCompletion(
          [
            { name: 'knowledge_search', args: { query: '末轮甲', limit: 20 } },
            { name: 'knowledge_search', args: { query: '末轮乙', limit: 20 } },
          ],
          withNarration ? '我先补查两处资料。' : ''
        );
      }
      // 第 4 次调用 = 纯文本补轮
      assert.equal(body.tools, undefined, '补轮禁止下发 tools');
      assert.equal(body.tool_choice, undefined, '补轮禁止 tool_choice');
      return textCompletion('结论：两轮检索与末轮两次检索均已完成，条数已按上限截断。');
    };

    providerResponder = (...args) => ({
      ...respond(...args),
      usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
    });
    const outcome = await runTurn();
    assert.deepEqual(outcome.usage, { prompt_tokens: 28, completion_tokens: 12, total_tokens: 40 });

    assertNoSequenceErrors();
    assert.equal(modelCalls, 4, '模型调用数 = 3 轮 + 1 次纯文本补轮');
    assert.equal(outcome.rounds, 3);
    assert.equal(outcome.modelCalls, 4);
    assert.equal(outcome.conclusionRetry, true);
    assert.equal(outcome.conclusionFallback, false);
    assert.equal(outcome.conclusionError, null);
    assert.equal(outcome.rawReply, '结论：两轮检索与末轮两次检索均已完成，条数已按上限截断。');
    assert.ok(!outcome.rawReply.includes('DSML'));
    assert.ok(!outcome.rawReply.includes('tool_call'));

    // 上游 schema 声明 maximum=10；运行时并不按 schema 预先拒绝模型返回的 20，
    // 而是由工具 validate 截到 10（两次末轮调用都成功执行）。
    const firstTools = requests[0].tools || [];
    const schema = firstTools.find(item => item.function && item.function.name === 'knowledge_search');
    assert.ok(schema, '首轮请求应带 knowledge_search schema');
    assert.equal(schema.function.parameters.properties.limit.maximum, 10);
    assert.equal(schema.function.parameters.properties.limit.minimum, 1);
    assert.equal(schema.function.parameters.properties.limit.default, 5);
    assert.ok(
      schema.function.parameters.properties.limit.description.includes('1-10'),
      schema.function.parameters.properties.limit.description
    );
    assert.ok(
      schema.function.parameters.properties.limit.description.includes('默认 5'),
      schema.function.parameters.properties.limit.description
    );

    assert.deepEqual(
      retrievalCalls.map(call => call.limit),
      [1, 1, 10, 10],
      '末轮两次 limit=20 都必须在实际模型调用路径中被截到 10'
    );
    assert.deepEqual(
      retrievalCalls.map(call => call.query),
      ['第一轮', '第二轮', '末轮甲', '末轮乙']
    );
    assert.equal(outcome.toolSteps.length, 4);
    assert.ok(outcome.toolSteps.every(step => step.name === 'knowledge_search' && step.ok === true));

    // 第 4 次（补轮）请求的消息序列：assistant.tool_calls(2) + 两条对应 tool 回执 + 补轮 user 指令
    const retryMessages = requests[3].messages;
    const retryAssistant = retryMessages.filter(
      message => message.role === 'assistant' && Array.isArray(message.tool_calls)
    );
    const lastAssistant = retryAssistant[retryAssistant.length - 1];
    assert.equal(lastAssistant.tool_calls.length, 2);
    assert.equal(
      lastAssistant.content,
      withNarration ? '我先补查两处资料。' : null,
      '旁白只作为 assistant 历史正文保留，不作为最终结论'
    );
    const lastIds = lastAssistant.tool_calls.map(call => call.id);
    assert.equal(new Set(lastIds).size, 2, '末轮两次调用的 id 必须唯一');
    const lastToolMessages = retryMessages.slice(-3, -1);
    assert.ok(lastToolMessages.every(message => message.role === 'tool'));
    assert.deepEqual(
      lastToolMessages.map(message => message.tool_call_id),
      lastIds,
      'tool 回执与 assistant.tool_calls 必须逐项一一对应'
    );
    const finalUser = retryMessages[retryMessages.length - 1];
    assert.equal(finalUser.role, 'user');
    assert.ok(finalUser.content.includes('请不要再调用任何工具'));
  });
}

// ================= C. 部分失败 / 部分执行 / 重复 ID =================

test('末轮两次调用部分失败：成功与失败回执都成对写回，补轮看到全部结果', async () => {
  resetProvider();
  providerResponder = (body, options, { callIndex }) => {
    if (callIndex === 1) {
      return nativeToolCompletion([
        { id: 'call_a', name: 'knowledge_search', args: { query: '甲', limit: 1 } },
      ]);
    }
    if (callIndex === 2) {
      return nativeToolCompletion([
        { id: 'call_b', name: 'knowledge_search', args: { query: '乙', limit: 1 } },
      ]);
    }
    if (callIndex === 3) {
      return textualCompletion([
        { name: 'knowledge_search', args: { query: '有效查询', limit: 20 } },
        { name: 'knowledge_search', args: { query: '', limit: 20 } },
      ]);
    }
    return textCompletion('结论：一次检索成功，一次因缺少查询词失败。');
  };

  const outcome = await runTurn();
  assertNoSequenceErrors();
  assert.equal(modelCalls, 4);
  assert.equal(outcome.conclusionRetry, true);
  assert.equal(outcome.conclusionFallback, false);
  assert.equal(outcome.rawReply, '结论：一次检索成功，一次因缺少查询词失败。');
  assert.equal(outcome.toolSteps.length, 4);
  assert.equal(outcome.toolSteps[2].ok, true);
  assert.equal(outcome.toolSteps[3].ok, false);
  assert.deepEqual(
    retrievalCalls.map(call => call.limit),
    [1, 1, 10],
    '失败的调用不进入 handler，成功的 limit=20 截到 10'
  );

  const retryMessages = requests[3].messages;
  const assistant = retryMessages
    .filter(message => message.role === 'assistant' && Array.isArray(message.tool_calls))
    .pop();
  assert.equal(assistant.tool_calls.length, 2);
  const toolMessages = retryMessages.filter(
    message =>
      message.role === 'tool' &&
      assistant.tool_calls.some(call => call.id === message.tool_call_id)
  );
  assert.equal(toolMessages.length, 2, '成功与失败各有一条配对回执');
  assert.ok(
    toolMessages.some(message => message.content.includes('缺少必填参数 query')),
    '失败回执必须真实保留校验错误供模型看到'
  );
});

test('预算截断部分执行：assistant.tool_calls 只包含实际执行子集，不生成悬空回执', async () => {
  resetProvider();
  providerResponder = (body, options, { callIndex }) => {
    if (callIndex === 1) {
      return nativeToolCompletion([
        { id: 'call_keep', name: 'knowledge_search', args: { query: '预算内', limit: 1 } },
        { id: 'call_drop', name: 'knowledge_search', args: { query: '预算外', limit: 1 } },
      ]);
    }
    assert.equal(body.tools, undefined, '预算耗尽后下一轮为无工具收尾轮');
    return textCompletion('结论：只执行了预算内的那一次检索。');
  };

  const outcome = await runTurn({ policy: makePolicy({ maxToolCalls: 1, maxRounds: 3 }) });
  assertNoSequenceErrors();
  assert.equal(modelCalls, 2);
  assert.equal(outcome.rounds, 2);
  assert.equal(outcome.toolSteps.length, 1);
  assert.equal(outcome.stopReason, 'tool_call_budget');
  assert.equal(outcome.conclusionRetry, false);
  assert.equal(outcome.rawReply, '结论：只执行了预算内的那一次检索。');
  assert.deepEqual(
    retrievalCalls.map(call => call.query),
    ['预算内']
  );
  const secondMessages = requests[1].messages;
  const assistant = secondMessages.find(
    message => message.role === 'assistant' && Array.isArray(message.tool_calls)
  );
  assert.equal(assistant.tool_calls.length, 1);
  assert.equal(assistant.tool_calls[0].id, 'call_keep');
  assert.equal(
    secondMessages.some(message => JSON.stringify(message).includes('call_drop')),
    false,
    '未执行调用不能出现在 assistant.tool_calls 或 tool 回执中'
  );
});

test('重复 tool_call id（同批与跨轮）：运行时生成唯一 id，assistant 与回执始终配对', async () => {
  resetProvider();
  providerResponder = (body, options, { callIndex }) => {
    if (callIndex === 1) {
      return nativeToolCompletion([
        { id: 'call_dup', name: 'knowledge_search', args: { query: '同批一', limit: 1 } },
        { id: 'call_dup', name: 'knowledge_search', args: { query: '同批二', limit: 1 } },
      ]);
    }
    if (callIndex === 2) {
      return nativeToolCompletion([
        { id: 'call_dup', name: 'knowledge_search', args: { query: '跨轮', limit: 1 } },
      ]);
    }
    return textCompletion('结论：三次检索均已完成。');
  };

  const outcome = await runTurn();
  assertNoSequenceErrors();
  assert.equal(modelCalls, 3);
  assert.equal(outcome.toolSteps.length, 3);
  assert.equal(outcome.rawReply, '结论：三次检索均已完成。');
  // 最终请求包含完整对话历史：所有 assistant.tool_calls 的 id 必须唯一。
  const finalMessages = requests[requests.length - 1].messages;
  const allIds = [];
  for (const message of finalMessages) {
    if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) allIds.push(call.id);
    }
  }
  assert.equal(allIds.length, 3);
  assert.equal(new Set(allIds).size, 3, `对话历史存在重复 id：${allIds.join(',')}`);
  const firstAssistant = requests[1].messages.find(
    message => message.role === 'assistant' && Array.isArray(message.tool_calls)
  );
  assert.equal(firstAssistant.tool_calls.length, 2);
  assert.notEqual(firstAssistant.tool_calls[0].id, firstAssistant.tool_calls[1].id);
});

// ================= D. 空正文 / 补轮异常 / 断连 / 预算耗尽 =================

test('末轮空正文 + 补轮返回正文封装：不再次执行工具，如实降级并保留 empty_response', async () => {
  resetProvider();
  providerResponder = (body, options, { callIndex }) => {
    if (callIndex === 1) {
      return nativeToolCompletion([
        { id: 'call_1', name: 'knowledge_search', args: { query: '一', limit: 1 } },
      ]);
    }
    if (callIndex === 2) {
      return nativeToolCompletion([
        { id: 'call_2', name: 'knowledge_search', args: { query: '二', limit: 1 } },
      ]);
    }
    if (callIndex === 3) {
      return textualCompletion([
        { name: 'knowledge_search', args: { query: '末轮甲', limit: 20 } },
        { name: 'knowledge_search', args: { query: '末轮乙', limit: 20 } },
      ]);
    }
    // 补轮只返回正文封装：禁止下发工具、禁止再次执行正文封装
    assert.equal(body.tools, undefined);
    return textualCompletion([
      { name: 'knowledge_search', args: { query: '补轮不应执行', limit: 20 } },
    ]);
  };

  const outcome = await runTurn();
  assertNoSequenceErrors();
  assert.equal(modelCalls, 4);
  assert.equal(outcome.conclusionRetry, true);
  assert.equal(outcome.conclusionFallback, true);
  assert.equal(outcome.conclusionError && outcome.conclusionError.code, 'empty_response');
  assert.match(outcome.rawReply, /本轮执行了 knowledge_search/);
  assert.match(outcome.rawReply, /没有生成结论/);
  assert.deepEqual(
    retrievalCalls.map(call => call.query),
    ['一', '二', '末轮甲', '末轮乙'],
    '补轮响应里的正文封装调用绝不能执行'
  );
  assert.equal(outcome.toolSteps.length, 4);
});

test('补轮异常：如实降级、保留真实错误码，日志不含原始响应/正文/密钥', async () => {
  resetProvider();
  const secretKey = 'sk-test-secret-1234567890';
  const rawBody = 'RAW_PROVIDER_RESPONSE_BODY {"error":"should-not-leak"}';
  const narration = '我先检索，再给你结论。';
  providerResponder = (body, options, { callIndex }) => {
    if (callIndex === 1) {
      return nativeToolCompletion([
        { id: 'call_1', name: 'knowledge_search', args: { query: '一', limit: 1 } },
      ]);
    }
    if (callIndex === 2) {
      return nativeToolCompletion([
        { id: 'call_2', name: 'knowledge_search', args: { query: '二', limit: 1 } },
      ]);
    }
    if (callIndex === 3) {
      return textualCompletion(
        [
          { name: 'knowledge_search', args: { query: '末轮甲', limit: 20 } },
          { name: 'knowledge_search', args: { query: '末轮乙', limit: 20 } },
        ],
        narration
      );
    }
    const error = new Error(`${rawBody} key=${secretKey} 正文不该进日志`);
    error.status = 500;
    throw error;
  };

  const warnLines = [];
  const originalWarn = console.warn;
  console.warn = (...args) => {
    warnLines.push(args.map(item => String(item)).join(' '));
  };
  let outcome;
  try {
    outcome = await runTurn({ credentialKey: secretKey });
  } finally {
    console.warn = originalWarn;
  }

  assertNoSequenceErrors();
  assert.equal(modelCalls, 4);
  assert.equal(outcome.conclusionRetry, true);
  assert.equal(outcome.conclusionFallback, true);
  assert.equal(outcome.conclusionError.code, 'server');
  assert.equal(outcome.conclusionError.status, 502);
  assert.equal(outcome.conclusionError.message, '模型服务商内部错误');
  assert.ok(!outcome.rawReply.includes(narration), '补轮失败时旁白不能冒充结论');
  assert.match(outcome.rawReply, /本轮执行了 knowledge_search/);
  assert.match(outcome.rawReply, /没有生成结论/);

  const logText = warnLines.join('\n');
  assert.ok(logText.includes('结论补轮失败 code=server status=502'), logText);
  for (const forbidden of [rawBody, secretKey, '正文不该进日志', narration, '末轮甲']) {
    assert.ok(!logText.includes(forbidden), `日志泄露了不应输出的内容：${forbidden}`);
  }
});

test('断连：末轮正文封装执行一部分后客户端断开，不补轮、不生成悬空回执', async () => {
  resetProvider();
  let disconnected = false;
  providerResponder = (body, options, { callIndex }) => {
    if (callIndex === 1) {
      return nativeToolCompletion([
        { id: 'call_1', name: 'knowledge_search', args: { query: '一', limit: 1 } },
      ]);
    }
    if (callIndex === 2) {
      return nativeToolCompletion([
        { id: 'call_2', name: 'knowledge_search', args: { query: '二', limit: 1 } },
      ]);
    }
    return textualCompletion([
      { name: 'knowledge_search', args: { query: '末轮甲', limit: 20 } },
      { name: 'knowledge_search', args: { query: '末轮乙', limit: 20 } },
    ]);
  };
  retrievalHandler = options => {
    if (options.query === '末轮甲') disconnected = true;
    return defaultEvidence(options);
  };

  const outcome = await runTurn({ isClientGone: () => disconnected });
  assertNoSequenceErrors();
  assert.equal(modelCalls, 3, '断连后不得再发起补轮调用');
  assert.equal(outcome.rounds, 3);
  assert.equal(outcome.conclusionRetry, false);
  assert.equal(outcome.conclusionSkippedReason, 'client_gone');
  assert.equal(outcome.conclusionFallback, true);
  assert.equal(outcome.toolSteps.length, 3, '末轮第二次调用因断连未执行');
  assert.deepEqual(
    retrievalCalls.map(call => call.query),
    ['一', '二', '末轮甲']
  );
  assert.match(outcome.rawReply, /本轮执行了 knowledge_search/);
});

test('总预算耗尽：不发起补轮，如实降级并保留 stopReason=total_time_budget', async () => {
  resetProvider();
  const realDateNow = Date.now;
  let fakeNow = 1000000;
  Date.now = () => fakeNow;
  providerResponder = (body, options, { callIndex }) => {
    if (callIndex === 1) {
      return nativeToolCompletion([
        { id: 'call_1', name: 'knowledge_search', args: { query: '预算内', limit: 1 } },
      ]);
    }
    return textCompletion('不应被调用');
  };
  retrievalHandler = options => {
    fakeNow += 500; // 工具执行期间总预算（100ms）已耗尽
    return defaultEvidence(options);
  };

  let outcome;
  try {
    outcome = await runTurn({ policy: makePolicy({ maxTotalMs: 100 }) });
  } finally {
    Date.now = realDateNow;
  }

  assertNoSequenceErrors();
  assert.equal(modelCalls, 1, '预算耗尽后不得发起下一轮或补轮');
  assert.equal(outcome.rounds, 1);
  assert.equal(outcome.stopReason, 'total_time_budget');
  assert.equal(outcome.conclusionRetry, false);
  assert.equal(outcome.conclusionSkippedReason, 'total_time_budget');
  assert.equal(outcome.conclusionFallback, true);
  assert.match(outcome.rawReply, /本轮执行了 knowledge_search/);
  assert.equal(outcome.toolSteps.length, 1);
});
