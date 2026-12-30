/* global require, process, Buffer, __dirname */
/**
 * 阶段 5B：真实聊天入口到文件领取的端到端验证。
 *
 * 从 POST /chat 开始（不是直接调派发 handler）：
 *   主控模型 tool_call(delegate_to_bot) → 真实 Router/Task Store 建任务
 *   → executor 模型 tool_call(office_generate) → 清单提交 → 任务 completed
 *   → HTTP 列表 / 下载。
 *
 * 同时验证任务与原会话、原消息 ID 的绑定（parentSessionId / parentMessageId）。
 * 模型调用用 openai 模块级 stub，零真实网络/费用；其余全走生产代码。
 */
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const assert = require('node:assert');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-office-chat-'));
const SERVER = path.join(__dirname, '..', 'server');

process.env.BLUEBIRD_DATA_DIR = TMP;
process.env.BLUEBIRD_WORKSPACE_DIR = path.join(TMP, 'workspace');
process.env.BLUEBIRD_API_TOKEN = 'office-chat-token';
process.env.PORT = '0';
process.env.DEEPSEEK_API_KEY = 'sk-office-chat-stub';
process.env.MEMORY_ENABLED = 'false';
process.env.BLUEBIRD_CORE_MEMORY = '0';
process.env.BLUEBIRD_AGENT_TOOLS = '1';
process.env.BLUEBIRD_OFFICE_TOOLS = '1';
// PDF 交付专项：开关与引擎路径按 6D2A 的测试约定启用；渲染字节由样例渲染器
// 提供（本机无 LibreOffice），但提交/下载/深校验仍走真实 PDF.js 解析。
const FAKE_SOFFICE = path.join(TMP, 'soffice.com');
fs.writeFileSync(FAKE_SOFFICE, '');
fs.mkdirSync(path.join(TMP, 'fonts'), { recursive: true });
process.env.BLUEBIRD_OFFICE_PDF = '1';
process.env.BLUEBIRD_OFFICE_SOFFICE = FAKE_SOFFICE;
process.env.BLUEBIRD_OFFICE_PREVIEW_FONTS = path.join(TMP, 'fonts');
process.env.BLUEBIRD_MONITORING = '0';
process.env.BLUEBIRD_ALLOW_PRIVATE_BASE_URL = '1';
process.env.BLUEBIRD_TURN_RECEIPTS = '0';

const stubCalls = [];
// 主场景为 office；反例场景由测试主体切换，验证真实 /chat 的 delivery 不冒认。
let stubMode = 'office';
// 三审时序屏障：用 Promise 精确控制“主控回复”与“任务终态”的先后，禁止 sleep。
let mainReplyGate = null;
let executorGate = null;
let mainFileName = '会议纪要.md';
// P1/P3 场景状态：lazy_pdf 用于「先检索、只回文字 → 纠偏后派发 PDF」；
// deny_tools 用于「工具已成功但正文全盘否认」。
let lazyDispatched = false;
let lazyFinalGate = null;
let lastDelegateArgs = null;
let knowledgeSearchUsed = false;
const PDF_SAMPLE = fs.readFileSync(
  path.join(__dirname, '..', 'docs', 'samples', 'office-pdf', 'minutes.pdf')
);

function barrier() {
  let markEntered, allowRelease;
  const entered = new Promise(resolve => { markEntered = resolve; });
  const released = new Promise(resolve => { allowRelease = resolve; });
  return { entered, released, mark: () => markEntered(), release: () => allowRelease() };
}

function completion(content, toolCalls = null) {
  return {
    model: 'office-chat-model',
    choices: [
      {
        message: {
          role: 'assistant',
          content: toolCalls ? null : content,
          ...(toolCalls ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: toolCalls ? 'tool_calls' : 'stop',
      },
    ],
  };
}

function streamCompletion(content, toolCalls = null) {
  const pieces = [];
  if (Array.isArray(toolCalls)) {
    toolCalls.forEach((call, index) => {
      pieces.push({
        delta: {
          tool_calls: [{
            index,
            id: call.id,
            type: 'function',
            function: call.function,
          }],
        },
      });
    });
  } else if (typeof content === 'string' && content) {
    pieces.push({ delta: { content } });
  }
  const finishReason = Array.isArray(toolCalls) ? 'tool_calls' : 'stop';
  return (async function* emit() {
    for (const piece of pieces) {
      yield { model: 'office-chat-model', choices: [{ index: 0, ...piece, finish_reason: null }] };
    }
    yield { model: 'office-chat-model', choices: [{ index: 0, delta: {}, finish_reason: finishReason }] };
  })();
}

// 在 require server/index 之前替换 openai 模块（与现有 context-engine-e2e 同法）。
const openaiTarget = require.resolve('openai', { paths: [SERVER] });
require.cache[openaiTarget] = {
  id: openaiTarget,
  filename: openaiTarget,
  loaded: true,
  exports: class StubOpenAI {
    constructor() {
      this.chat = {
        completions: {
          create: async args => {
            stubCalls.push(args);
            const messages = Array.isArray(args.messages) ? args.messages : [];
            const system = String(messages[0]?.content || '');
            if (system.includes('长期记忆提取器')) {
              return completion('{}');
            }
            const toolNames = (args.tools || [])
              .map(item => item.function && item.function.name)
              .filter(Boolean);
            const hasToolResult = messages.some(message => message.role === 'tool');
            if (messages.at(-1)?.content === '现在聊聊周末计划。') {
              return completion('好啊，我们可以聊聊周末计划。');
            }

            if (stubMode === 'lazy_pdf' && toolNames.includes('delegate_to_bot')) {
              const corrected = messages.some(
                message =>
                  message.role === 'user' && String(message.content || '').includes('【交付检查】')
              );
              if (lazyDispatched) {
                if (lazyFinalGate) {
                  const gate = lazyFinalGate;
                  lazyFinalGate = null;
                  gate.mark();
                  await gate.released;
                }
                return completion(
                  '大纲已经整理好：蓝鸟项目按调研、联调、验收三阶段推进，关键结论已写入 PDF。'
                );
              }
              if (corrected) {
                lazyDispatched = true;
                lastDelegateArgs = {
                  botId: 'executor',
                  taskType: 'office.file.generate',
                  goal: '生成《内容大纲.pdf》：以 PDF 格式交付蓝鸟项目内容大纲',
                  context:
                    '材料要点：蓝鸟项目分调研、联调、验收三阶段推进；关键结论来自本轮 knowledge_search。',
                };
                return completion(null, [
                  {
                    id: 'call_lazy_delegate',
                    type: 'function',
                    function: {
                      name: 'delegate_to_bot',
                      arguments: JSON.stringify(lastDelegateArgs),
                    },
                  },
                ]);
              }
              if (!hasToolResult) {
                knowledgeSearchUsed = true;
                return completion(null, [
                  {
                    id: 'call_lazy_search',
                    type: 'function',
                    function: {
                      name: 'knowledge_search',
                      arguments: JSON.stringify({ query: '蓝鸟项目 内容大纲' }),
                    },
                  },
                ]);
              }
              return completion('已整理大纲要点：蓝鸟项目分三个阶段推进。先给你文字版。');
            }

            if (stubMode === 'deny_tools' && toolNames.includes('delegate_to_bot')) {
              if (!hasToolResult) {
                knowledgeSearchUsed = true;
                return completion(null, [
                  {
                    id: 'call_deny_search',
                    type: 'function',
                    function: {
                      name: 'knowledge_search',
                      arguments: JSON.stringify({ query: '内容大纲' }),
                    },
                  },
                ]);
              }
              return completion('本轮没有执行任何工具，也未生成任何文件。');
            }

            if (toolNames.includes('office_generate')) {
              // executor（Action Bot）的工具轮次
              if (!hasToolResult) {
                if (stubMode === 'consult_direct_misdispatch') {
                  return completion(null, [
                    {
                      id: 'call_consult_direct_office',
                      type: 'function',
                      function: {
                        name: 'office_generate',
                        arguments: JSON.stringify({ files: [] }),
                      },
                    },
                  ]);
                }
                if (executorGate) {
                  const gate = executorGate;
                  executorGate = null;
                  gate.mark();
                  await gate.released;
                }
                if (stubMode === 'lazy_pdf') {
                  return completion(null, [
                    {
                      id: 'call_lazy_pdf',
                      type: 'function',
                      function: {
                        name: 'office_generate',
                        arguments: JSON.stringify({
                          files: [
                            {
                              format: 'pdf',
                              name: '内容大纲.pdf',
                              template: 'minutes',
                              document: {
                                version: 1,
                                title: '内容大纲',
                                blocks: [
                                  { type: 'heading', level: 1, text: '内容大纲' },
                                  {
                                    type: 'paragraph',
                                    runs: [{ text: '蓝鸟项目分调研、联调、验收三阶段推进。' }],
                                  },
                                ],
                              },
                            },
                          ],
                        }),
                      },
                    },
                  ]);
                }
                return completion(null, [
                  {
                    id: 'call_chat_office',
                    type: 'function',
                    function: {
                      name: 'office_generate',
                      arguments: JSON.stringify({
                        files: [
                          { format: 'md', name: mainFileName, text: '# 会议纪要\n聊天入口派发。\n' },
                          {
                            format: 'csv',
                            name: '行动项.csv',
                            columns: ['事项', '负责人'],
                            rows: [['整理纪要', '小王']],
                          },
                        ],
                      }),
                    },
                  },
                ]);
              }
              return completion('已生成会议纪要与行动项表，可在任务里领取。');
            }

            if (toolNames.includes('delegate_to_bot')) {
              // 主控轮次：必须先派发，不能自己生成文件
              if (!hasToolResult) {
                if (stubMode === 'consult_delegate_misdispatch') {
                  const call = {
                    id: 'call_consult_delegate_office',
                    type: 'function',
                    function: {
                      name: 'delegate_to_bot',
                      arguments: JSON.stringify({
                        botId: 'executor',
                        taskType: 'office.file.generate',
                        goal: '生成PDF文件',
                        allowedTools: ['office_generate'],
                      }),
                    },
                  };
                  return args.stream
                    ? streamCompletion(null, [call])
                    : completion(null, [call]);
                }
                if (stubMode === 'unrelated_delegate') {
                  return completion(null, [
                    {
                      id: 'call_chat_delegate_unrelated',
                      type: 'function',
                      function: {
                        name: 'delegate_to_bot',
                        arguments: JSON.stringify({
                          botId: 'researcher',
                          taskType: 'research.analyze',
                          goal: '只做资料总结，不生成附件',
                        }),
                      },
                    },
                  ]);
                }
                if (stubMode === 'failed_delegate') {
                  return completion(null, [
                    {
                      id: 'call_chat_delegate_invalid',
                      type: 'function',
                      function: {
                        name: 'delegate_to_bot',
                        arguments: JSON.stringify({
                          botId: 'executor',
                          taskType: 'not.a.supported.task',
                          goal: '派发一个会被服务端拒绝的任务',
                        }),
                      },
                    },
                  ]);
                }
                const call = {
                    id: 'call_chat_delegate',
                    type: 'function',
                    function: {
                      name: 'delegate_to_bot',
                      arguments: JSON.stringify({
                        botId: 'executor',
                        // P1 回归：模型遗漏 expectedDeliverables。交付契约必须由
                        // 服务端按任务类型注入，不能靠模型自觉，也不做文本推断。
                        taskType: 'office.file.generate',
                        goal: '整理成会议纪要，再给我一份行动项表',
                        allowedTools: ['office_generate'],
                      }),
                    },
                };
                if (stubMode === 'office_background') {
                  return completion(null, [
                    call,
                    {
                      ...call,
                      id: 'call_chat_delegate_retry',
                      function: {
                        ...call.function,
                        arguments: JSON.stringify({
                          ...JSON.parse(call.function.arguments),
                          goal: '整理会议纪要和行动项，以同一组文件交付',
                        }),
                      },
                    },
                  ]);
                }
                return completion(null, [call]);
              }
              if (mainReplyGate) {
                const gate = mainReplyGate;
                mainReplyGate = null;
                gate.mark();
                await gate.released;
              }
              if (stubMode === 'consult_delegate_misdispatch') {
                const reply = '可以生成 PDF 文档；如果你需要生成，请告诉我具体内容。';
                return args.stream ? streamCompletion(reply) : completion(reply);
              }
              return completion('已经派发给执行 Agent，任务完成后会把结果发回本会话。');
            }

            return completion('已收到。');
          },
        },
      };
    }
  },
};

const apiConfigs = require(path.join(SERVER, 'api-configs'));
const agentConfig = require(path.join(SERVER, 'agents/config'));
const credentials = require(path.join(SERVER, 'agents/credentials'));
const tasks = require(path.join(SERVER, 'agents/tasks'));
const sessions = require(path.join(SERVER, 'sessions'));
const officeService = require(path.join(SERVER, 'office/service'));
const officeGenerateTool = require(path.join(SERVER, 'tool-office-generate')).definition;
const agentRuntime = require(path.join(SERVER, 'agent-runtime'));
const agentPolicy = require(path.join(SERVER, 'agent-policy'));
const blobStore = require(path.join(SERVER, 'office/blob-store'));
const officeRenderers = require(path.join(SERVER, 'office/renderers'));

// 本机没有 LibreOffice：只把 PDF 渲染字节换成仓库样例；清单校验、提交、
// 下载与 PDF.js 深解析仍走真实实现，报告中会注明这一替换。
const renderSamplePdf = (file, sink) => {
  sink.write(PDF_SAMPLE);
  return { bytes: PDF_SAMPLE.length };
};
officeRenderers.IMPLEMENTATIONS.pdf.render = renderSamplePdf;
officeRenderers.IMPLEMENTATIONS.pdf.renderAsync = async (file, sink) => renderSamplePdf(file, sink);

// 桩模型不联网：随便给一个本地 baseUrl，openai 已被替换。
const added = apiConfigs.addModelProvider({
  name: 'Office Chat Stub',
  baseUrl: 'http://127.0.0.1:1/v1',
  apiKey: 'unused',
  models: [
    {
      id: 'office-chat-model',
      name: 'Office Chat Model',
      capabilities: { tools: true, vision: false },
    },
  ],
});
assert.ok(added.provider);
agentConfig.updateConfig('executor', {
  enabled: true,
  modelProfile: {
    providerId: added.provider.id,
    modelId: 'office-chat-model',
    temperature: 0.2,
    maxTokens: 256,
    timeoutMs: 20000,
  },
});
const credential = credentials.putCredential({
  botId: 'executor',
  providerId: added.provider.id,
  apiKey: 'chat-stub-key',
});
agentConfig.setCredentialId('executor', credential.credentialId);
// 无关派发反例用真实 researcher 任务，避免“因为 stub 未配置而失败”误判成无关派发。
agentConfig.updateConfig('researcher', {
  enabled: true,
  modelProfile: {
    providerId: added.provider.id,
    modelId: 'office-chat-model',
    temperature: 0.2,
    maxTokens: 256,
    timeoutMs: 20000,
  },
});
const researcherCredential = credentials.putCredential({
  botId: 'researcher',
  providerId: added.provider.id,
  apiKey: 'chat-stub-key',
});
agentConfig.setCredentialId('researcher', researcherCredential.credentialId);

let server;
let base;
let sessionId;
let userMessageId;
let taskId;
let passed = 0;
let failed = 0;
const failures = [];

function check(name, cond, extra = '') {
  if (cond) {
    passed += 1;
    console.log(`  ✔ ${name}`);
  } else {
    failed += 1;
    failures.push(name + (extra ? ` — ${extra}` : ''));
    console.log(`  ✖ ${name}${extra ? ` — ${extra}` : ''}`);
  }
}

// P2：用无 keep-alive 的 http.request 取代 fetch。undici 的 keep-alive 连接
// 会在进程退出阶段留下待关闭句柄，Windows（Node 24）上触发 UV_HANDLE_CLOSING 崩溃；
// agent:false 让每个请求用完即关，退出时没有残留网络句柄。
function httpRequest(method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const headers = { Authorization: 'Bearer office-chat-token' };
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(payload.length);
    }
    const req = http.request(
      `${base}${urlPath}`,
      { method, headers, agent: false },
      res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          let json = null;
          try {
            json = JSON.parse(buffer.toString('utf8'));
          } catch (_) {
            /* SSE / binary */
          }
          resolve({ status: res.statusCode, json, text: buffer.toString('utf8'), buffer });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function post(urlPath, body) {
  return httpRequest('POST', urlPath, body);
}

function get(urlPath) {
  return httpRequest('GET', urlPath);
}

function parseSseDone(text) {
  for (const event of String(text || '').split(/\r?\n\r?\n/)) {
    const dataLine = event.split(/\r?\n/).find(line => line.startsWith('data: '));
    if (!dataLine) continue;
    try {
      const payload = JSON.parse(dataLine.slice(6));
      if (payload && payload.type === 'done') return payload;
    } catch (_) {
      /* Ignore non-JSON SSE frames. */
    }
  }
  return null;
}

async function waitForTerminal(id, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const task = tasks.getTask(id);
    if (task && tasks.isTerminalStatus(task.status)) return task;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return tasks.getTask(id);
}

async function waitForTerminalByBarrier(id, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const task = tasks.getTask(id);
    if (task && tasks.isTerminalStatus(task.status)) return task;
    await new Promise(resolve => setImmediate(resolve));
  }
  return tasks.getTask(id);
}

/**
 * 真实 /chat 时序场景。timing=main-first 时先放主控回复、任务仍未终态；
 * timing=task-first 时先放执行器工具调用，等任务终态后再放主控回复。
 */
async function runChatScenario({ label, mode = 'office', fileName = '会议纪要.md', timing, message = '请生成办公文件附件：会议纪要.md 和 行动项.csv' }) {
  stubMode = mode;
  mainFileName = fileName;
  const replyGate = barrier();
  const executeGate = barrier();
  mainReplyGate = replyGate;
  executorGate = executeGate;

  const created = await post('/sessions', { title: `office-chat-${label}` });
  const scenarioSessionId = created.json && created.json.session ? created.json.session.id : null;
  const chatPromise = post('/chat', {
    sessionId: scenarioSessionId,
    message,
    ...(mode === 'office_background' ? { providerId: 'deepseek', modelId: 'deepseek-flash' } : {}),
  });
  await replyGate.entered;
  const scoped = tasks.listTasksScoped({ parentSessionId: scenarioSessionId });
  const scenarioTaskId = scoped.length ? scoped[0].taskId : null;
  let statusBeforeReply = scenarioTaskId ? tasks.getTask(scenarioTaskId) : null;
  let overlappingChat = null;

  if (timing === 'main-first') {
    statusBeforeReply = scenarioTaskId ? tasks.getTask(scenarioTaskId) : null;
    replyGate.release();
    try {
      if (mode === 'office_background') {
        await chatPromise;
        await executeGate.entered;
        const response = await post('/chat', {
          sessionId: scenarioSessionId,
          message: '现在聊聊周末计划。',
          providerId: 'deepseek',
          modelId: 'deepseek-flash',
        });
        overlappingChat = { response, taskStatus: tasks.getTask(scenarioTaskId)?.status };
      }
    } finally {
      executeGate.release();
    }
  } else {
    await executeGate.entered;
    executeGate.release();
    if (scenarioTaskId) statusBeforeReply = await waitForTerminalByBarrier(scenarioTaskId);
    replyGate.release();
  }

  const chat = await chatPromise;
  const finalTask = scenarioTaskId ? await waitForTerminalByBarrier(scenarioTaskId) : null;
  stubMode = 'office';
  mainFileName = '会议纪要.md';
  return {
    chat,
    sessionId: scenarioSessionId,
    taskId: scenarioTaskId,
    scopedTasks: scoped,
    statusBeforeReply,
    finalTask,
    overlappingChat,
  };
}

async function main() {
  const { app } = require(path.join(SERVER, 'index.js'));
  server = await new Promise(resolve => {
    const instance = app.listen(0, () => resolve(instance));
  });
  base = `http://127.0.0.1:${server.address().port}`;

  // 能力开关信息（阶段 5C）：客户端入口显隐的唯一依据，不读环境变量。
  const meta = await fetch(`${base}/`).then((res) => res.json());
  check('GET / 暴露服务端能力开关', meta && typeof meta.capabilities === 'object');
  check('officeTools 开关为 true（BLUEBIRD_OFFICE_TOOLS=1）', meta?.capabilities?.officeTools === true);

  // ---- 0. 纯能力咨询：即使模型误派办公任务，流式与非流式都必须零任务、零产物 ----
  const consultCases = [
    { text: '你现在能生成PDF吗', streaming: false },
    { text: '你能生成PDF吗，先别动手', streaming: true },
    { text: '你会做Excel吗', streaming: false },
    { text: 'PDF怎么生成', streaming: true },
    { text: '只问能不能做PPT，不要生成', streaming: false },
  ];
  for (let index = 0; index < consultCases.length; index += 1) {
    const item = consultCases[index];
    const consultSession = await post('/sessions', { title: `office-consult-${index + 1}` });
    const consultSessionId = consultSession.json?.session?.id || null;
    stubMode = 'consult_delegate_misdispatch';
    const response = await post(item.streaming ? '/chat/stream' : '/chat', {
      sessionId: consultSessionId,
      message: item.text,
    });
    const chatResult = item.streaming ? parseSseDone(response.text) : response.json;
    const consultTasks = tasks.listTasksScoped({ parentSessionId: consultSessionId });
    check(
      `咨询回归 ${index + 1}（${item.streaming ? '流式' : '非流式'}）不创建后台任务`,
      !!consultSessionId && response.status === 200 && consultTasks.length === 0,
      JSON.stringify({ status: response.status, tasks: consultTasks.length, text: response.text.slice(-300) })
    );
    check(
      `咨询回归 ${index + 1} 未触发缺交付纠偏并正常回答`,
      !!chatResult &&
        typeof chatResult.reply === 'string' &&
        chatResult.reply.includes('可以生成 PDF') &&
        chatResult.delivery?.required !== true &&
        !JSON.stringify(chatResult).includes('office_delivery_missing'),
      JSON.stringify(chatResult && {
        reply: chatResult.reply,
        delivery: chatResult.delivery,
      })
    );
  }
  stubMode = 'consult_direct_misdispatch';
  const directRuntimeResults = [];
  const directRuntimePolicy = agentPolicy.getPolicy();
  directRuntimePolicy.tools.allowedTools = ['office_generate'];
  const directRuntime = await agentRuntime.runAgentTurn({
    providerId: added.provider.id,
    modelId: 'office-chat-model',
    messages: [{ role: 'user', content: '你能生成PDF吗，先别动手' }],
    sessionId: 'office-consult-direct-runtime',
    userText: '你能生成PDF吗，先别动手',
    policy: directRuntimePolicy,
    onToolResult: result => directRuntimeResults.push(result),
  });
  check(
    'runtime 直接 office_generate 误调在工具执行前被阻断，且不启用文件交付预算',
    directRuntimeResults.length === 1 &&
      directRuntimeResults[0].ok === false &&
      directRuntimeResults[0].result?.code === 'file_execution_not_requested' &&
      directRuntime.delivery?.required !== true &&
      directRuntime.tier === 'standard' &&
      directRuntime.budget?.tier === 'standard',
    JSON.stringify({
      results: directRuntimeResults,
      delivery: directRuntime.delivery,
      tier: directRuntime.tier,
      budgetTier: directRuntime.budget?.tier,
    })
  );
  const directHandlerResult = await officeGenerateTool.handler(
    { files: [] },
    {
      userText: '你能生成PDF吗，先别动手',
      taskType: 'action.execute',
      taskId: 'consult-direct-handler-no-artifact',
    }
  );
  check(
    'office_generate handler 原文复核拒绝咨询轮直接生成',
    directHandlerResult.code === 'file_execution_not_requested' &&
      !officeService.manifestForTask('consult-direct-handler-no-artifact'),
    JSON.stringify(directHandlerResult)
  );
  stubMode = 'office';

  // ---- 1. /chat 真实入口：主控调用派发工具，任务与原会话/原消息绑定 ----
  // 三审时序 A：任务先完成后主控回复，HTTP 必须如实报告 delivered。
  const mainScenario = await runChatScenario({ label: 'e2e', timing: 'task-first' });
  const chat = mainScenario.chat;
  sessionId = mainScenario.sessionId;
  const scoped = mainScenario.scopedTasks;
  const createdTask = scoped[0];
  taskId = mainScenario.taskId;
  check('创建原会话', !!sessionId);
  check('拿到 sessionId', !!sessionId);
  check('/chat 返回 200', chat.status === 200, chat.text.slice(0, 300));
  check(
    '任务先完成时序：回复前任务已 completed',
    !!mainScenario.statusBeforeReply && mainScenario.statusBeforeReply.status === 'completed',
    mainScenario.statusBeforeReply && mainScenario.statusBeforeReply.status
  );
  check('回复为字符串', !!chat.json && typeof chat.json.reply === 'string');
  const chatDelivery = chat.json && chat.json.delivery ? chat.json.delivery : null;

  const delegateCalls = stubCalls.filter(call =>
    (call.tools || []).some(tool => tool.function && tool.function.name === 'delegate_to_bot')
  );
  check('主控请求里出现 delegate_to_bot（不是直接调 handler）', delegateCalls.length >= 1);
  check(
    '执行者请求里出现 office_generate',
    stubCalls.some(call =>
      (call.tools || []).some(tool => tool.function && tool.function.name === 'office_generate')
    )
  );

  check('任务带原会话归属', scoped.length >= 1);
  check(
    '任务类型为办公交付（office.file.generate）',
    !!createdTask && createdTask.taskType === 'office.file.generate'
  );
  check('任务 parentSessionId = 原会话', !!createdTask && createdTask.parentSessionId === sessionId);
  console.log(`[office-chat-delivery] ${JSON.stringify({
    kind: chatDelivery && chatDelivery.kind,
    state: chatDelivery && chatDelivery.state,
    delivered: chatDelivery && chatDelivery.delivered,
    office: chatDelivery && chatDelivery.office,
    actualTaskId: taskId,
  })}`);
  check(
    '任务先完成后回复：HTTP delivered 且钉住真实任务 ID 与版本',
    !!chatDelivery &&
      chatDelivery.kind === 'officeAttachment' &&
      chatDelivery.state === 'delivered' &&
      chatDelivery.delivered === true &&
      !!chatDelivery.office &&
      chatDelivery.office.taskId === taskId &&
      Number.isInteger(chatDelivery.office.version),
    JSON.stringify(chatDelivery)
  );
  check(
    '交付契约由服务端按任务类型注入并持久化（模型未声明）',
    !!createdTask &&
      JSON.stringify(createdTask.expectedDeliverables) === JSON.stringify(['office.bundle.v1'])
  );

  const history = sessions.getMessages(sessionId) || [];
  const userMessage = history.find(
    message => message.role === 'user' && String(message.content).includes('会议纪要')
  );
  userMessageId = userMessage ? userMessage.id : null;
  check('原会话里有这条用户消息', !!userMessage);
  check('任务 parentMessageId = 原消息 ID', !!createdTask && createdTask.parentMessageId === userMessageId);

  // ---- 2. executor 完成任务，清单以唯一产物进入既有提交协议 ----
  const task = mainScenario.finalTask;
  check('任务 completed', !!task && task.status === 'completed', task ? String(task.errorCode) : 'no task');
  check(
    '交付契约在终态仍保留',
    !!task && JSON.stringify(task.expectedDeliverables) === JSON.stringify(['office.bundle.v1'])
  );
  const refs = task && task.result && Array.isArray(task.result.artifacts)
    ? task.result.artifacts.filter(ref => ref.kind === officeService.KIND)
    : [];
  check('result.artifacts 里恰好一份 office.bundle.v1', refs.length === 1, JSON.stringify(refs));
  check('产物引用钉住 version', refs.length === 1 && Number.isInteger(refs[0].version) && refs[0].version >= 1);

  // ---- 3. HTTP 下载 ----
  if (taskId) {
    const list = await get(`/agent-tasks/${taskId}/office-files`);
    check('列表接口 ready', list.status === 200 && list.json.deliveryState === 'ready', JSON.stringify(list.json));
    check('列表给出 2 个文件', !!list.json && list.json.fileCount === 2);

    const manifest = officeService.manifestForTask(taskId);
    const csv = manifest ? manifest.files.find(file => file.format === 'csv') : null;
    if (csv) {
      const download = await get(`/agent-tasks/${taskId}/office-files/${csv.fileId}/download`);
      check('下载返回 200', download.status === 200, String(download.status));
      check('下载字节哈希与清单一致', blobStore.sha256Hex(download.buffer) === csv.sha256);
      check('CSV 保留 BOM', deepEqual([...download.buffer.subarray(0, 3)], [0xef, 0xbb, 0xbf]));
    } else {
      check('清单里有 CSV', false);
      check('下载返回 200', false);
      check('下载字节哈希与清单一致', false);
      check('CSV 保留 BOM', false);
    }
  } else {
    for (const name of ['列表接口 ready', '列表给出 2 个文件', '下载返回 200', '下载字节哈希与清单一致', 'CSV 保留 BOM']) {
      check(name, false, 'no task');
    }
  }

  // ---- 4. 结果回传原会话 ----
  const finalHistory = sessions.getMessages(sessionId) || [];
  check(
    '原会话收到带任务 ID 的结果回执',
    finalHistory.some(
      message => message.role === 'assistant' && String(message.content).includes(String(taskId))
    )
  );

  // ---- 4b. 三审时序对照：主控先回 / 任务先失败 ----
  let mainFirst;
  agentConfig.setCredentialId('executor', null);
  try {
    mainFirst = await runChatScenario({ label: 'main-first', timing: 'main-first', mode: 'office_background' });
  } finally {
    agentConfig.setCredentialId('executor', credential.credentialId);
  }
  const mainFirstDelivery = mainFirst.chat.json && mainFirst.chat.json.delivery;
  console.log(`[office-chat-main-first] ${JSON.stringify({
    statusBeforeReply: mainFirst.statusBeforeReply && mainFirst.statusBeforeReply.status,
    state: mainFirstDelivery && mainFirstDelivery.state,
    office: mainFirstDelivery && mainFirstDelivery.office,
  })}`);
  check(
    '主控先回复时任务仍未终态',
    !!mainFirst.statusBeforeReply && !tasks.isTerminalStatus(mainFirst.statusBeforeReply.status),
    mainFirst.statusBeforeReply && mainFirst.statusBeforeReply.status
  );
  check(
    '主控先回复只算 dispatched_pending',
    !!mainFirstDelivery &&
      mainFirstDelivery.state === 'dispatched_pending' &&
      mainFirstDelivery.delivered === false &&
      !!mainFirstDelivery.office &&
      mainFirstDelivery.office.taskId === mainFirst.taskId &&
      mainFirstDelivery.office.resultPending === true,
    JSON.stringify(mainFirstDelivery)
  );
  check(
    '主控先回复时使用自然的接单文案',
    String(mainFirst.chat.json.reply) === '知道了，我来处理，做好了发在这里。',
    mainFirst.chat.json.reply
  );
  check(
    '同一条聊天消息重复委派只创建一项办公任务',
    mainFirst.scopedTasks.length === 1 &&
      mainFirst.chat.json.toolSteps.filter(step => step.name === 'delegate_to_bot' && step.ok).length === 2
  );
  check(
    '后台执行未放行时，同模型可完成下一条聊天',
    mainFirst.overlappingChat?.taskStatus === 'running' &&
      mainFirst.overlappingChat.response.status === 200 &&
      mainFirst.overlappingChat.response.json?.reply.includes('周末计划')
  );
  check(
    '未配置执行器独立凭证时后台仍使用派单当轮的聊天模型',
    mainFirst.finalTask?.result?.model?.modelId === 'deepseek-flash' &&
      mainFirst.finalTask.result.model.providerId === 'deepseek'
  );
  check(
    '自然多格式指令识别同源 PDF 和独立 Excel',
    require(path.join(SERVER, 'agent-delivery-guard'))
      .detectDeliveryIntent('做项目周会纪要，给我 Word 和同源 PDF，再给我一份独立的 Excel 行动项清单。')
      .officeFormats.join(',') === 'word,pdf,excel'
  );

  const failedFirst = await runChatScenario({
    label: 'task-failed',
    timing: 'task-first',
    fileName: '会议纪要.invalid',
  });
  const failedDelivery = failedFirst.chat.json && failedFirst.chat.json.delivery;
  console.log(`[office-chat-failed-first] ${JSON.stringify({
    statusBeforeReply: failedFirst.statusBeforeReply && failedFirst.statusBeforeReply.status,
    errorCode: failedFirst.statusBeforeReply && failedFirst.statusBeforeReply.errorCode,
    state: failedDelivery && failedDelivery.state,
    office: failedDelivery && failedDelivery.office,
    failedCodes: failedDelivery && failedDelivery.failedCodes,
  })}`);
  check(
    '任务先失败时序：回复前任务已 failed',
    !!failedFirst.statusBeforeReply &&
      failedFirst.statusBeforeReply.status === 'failed' &&
      failedFirst.statusBeforeReply.errorCode === 'office_delivery_missing',
    JSON.stringify(failedFirst.statusBeforeReply && failedFirst.statusBeforeReply.errorCode)
  );
  check(
    '任务终态失败不再报告等待交付',
    !!failedDelivery &&
      failedDelivery.state === 'failed' &&
      failedDelivery.delivered === false &&
      !!failedDelivery.office &&
      failedDelivery.office.taskId === failedFirst.taskId &&
      failedDelivery.office.resultPending === false,
    JSON.stringify(failedDelivery)
  );
  check(
    '任务失败给出正确失败码',
    Array.isArray(failedDelivery.failedCodes) &&
      failedDelivery.failedCodes.includes('office_delivery_missing'),
    JSON.stringify(failedDelivery && failedDelivery.failedCodes)
  );
  check(
    '任务失败回复不承诺稍后交付',
    !String(failedFirst.chat.json.reply).includes('任务完成后会把结果发回本会话') &&
      !String(failedFirst.chat.json.reply).includes('已经生成'),
    failedFirst.chat.json.reply
  );

  // ---- 5. 真实 /chat 反例：无关派发与失败派发都不能冒认办公交付 ----
  async function runDeliveryScenario(label, mode) {
    stubMode = mode;
    const scenarioSession = await post('/sessions', { title: `office-chat-${label}` });
    const scenarioSessionId =
      scenarioSession.json && scenarioSession.json.session ? scenarioSession.json.session.id : null;
    const scenarioChat = await post('/chat', {
      sessionId: scenarioSessionId,
      message: '请生成办公文件附件：会议纪要.md 和 行动项.csv',
    });
    const scopedTasks = tasks.listTasksScoped({ parentSessionId: scenarioSessionId });
    if (scopedTasks.length) await waitForTerminal(scopedTasks[0].taskId);
    stubMode = 'office';
    return {
      delivery: scenarioChat.json && scenarioChat.json.delivery ? scenarioChat.json.delivery : null,
      scopedTasks,
    };
  }

  const unrelatedScenario = await runDeliveryScenario('unrelated', 'unrelated_delegate');
  check(
    '真实 /chat 无关派发仍判无关',
    !!unrelatedScenario.delivery &&
      unrelatedScenario.delivery.state === 'dispatched_unrelated' &&
      unrelatedScenario.delivery.delivered === false &&
      !unrelatedScenario.delivery.office &&
      unrelatedScenario.scopedTasks.length === 1 &&
      unrelatedScenario.scopedTasks[0].taskType === 'research.analyze',
    JSON.stringify(unrelatedScenario.delivery)
  );

  const failedScenario = await runDeliveryScenario('failed', 'failed_delegate');
  check(
    '真实 /chat 失败派发不算等待交付',
    !!failedScenario.delivery &&
      failedScenario.delivery.state === 'failed' &&
      failedScenario.delivery.delivered === false &&
      !failedScenario.delivery.office &&
      failedScenario.scopedTasks.length === 0 &&
      Array.isArray(failedScenario.delivery.failedCodes) &&
      failedScenario.delivery.failedCodes.includes('invalid_params'),
    JSON.stringify(failedScenario.delivery)
  );

  // ---- 5b. 办公派发工具收窄 fail-closed ----
  const dispatchTool = require(path.join(SERVER, 'tool-dispatch-bot.js'));
  const restrictedDelegate = dispatchTool.validate({
    botId: 'executor',
    taskType: 'office.file.generate',
    goal: '生成 PDF 大纲',
    allowedTools: ['workspace_write'],
  });
  check(
    '显式收窄丢失 office_generate 的办公派发被拒绝',
    restrictedDelegate.ok === false && /office_generate/.test(restrictedDelegate.error || ''),
    JSON.stringify(restrictedDelegate)
  );
  const unrestrictedDelegate = dispatchTool.validate({
    botId: 'executor',
    taskType: 'office.file.generate',
    goal: '生成 PDF 大纲',
  });
  check(
    '未显式收窄的办公派发仍被接受（服务端优先保留工具）',
    unrestrictedDelegate.ok === true &&
      Array.isArray(unrestrictedDelegate.args.allowedTools) &&
      unrestrictedDelegate.args.allowedTools.includes('office_generate') &&
      !unrestrictedDelegate.args.allowedTools.includes('workspace_write'),
    JSON.stringify(unrestrictedDelegate)
  );

  // ---- 5c. 默认工具按 Agent 实际配置与 Manifest 取交集（架构复核 P1） ----
  agentConfig.updateConfig('executor', { toolAllowlist: ['office_generate', 'workspace_read'] });
  const partialDefault = dispatchTool.validate({
    botId: 'executor',
    taskType: 'office.file.generate',
    goal: '生成 PDF 大纲',
  });
  check(
    '部分只读工具启用时默认只申请交集工具',
    partialDefault.ok === true &&
      JSON.stringify(partialDefault.args.allowedTools) ===
        JSON.stringify(['office_generate', 'workspace_read']),
    JSON.stringify(partialDefault)
  );

  agentConfig.updateConfig('executor', { toolAllowlist: ['office_generate'] });
  const onlyOfficeDefault = dispatchTool.validate({
    botId: 'executor',
    taskType: 'office.file.generate',
    goal: '生成 PDF 大纲',
  });
  check(
    '只启用 office_generate 时默认派发仅含该工具',
    onlyOfficeDefault.ok === true &&
      JSON.stringify(onlyOfficeDefault.args.allowedTools) === JSON.stringify(['office_generate']),
    JSON.stringify(onlyOfficeDefault)
  );
  const escalatedDelegate = dispatchTool.validate({
    botId: 'executor',
    taskType: 'office.file.generate',
    goal: '生成 PDF 大纲',
    allowedTools: ['office_generate', 'workspace_write'],
  });
  check(
    '显式申请未启用工具（越权）被拒绝',
    escalatedDelegate.ok === false && /能力范围/.test(escalatedDelegate.error || ''),
    JSON.stringify(escalatedDelegate)
  );

  agentConfig.updateConfig('executor', { toolAllowlist: ['workspace_read'] });
  const missingOfficeDelegate = dispatchTool.validate({
    botId: 'executor',
    taskType: 'office.file.generate',
    goal: '生成 PDF 大纲',
  });
  check(
    '必需工具未启用时清楚拒绝派发',
    missingOfficeDelegate.ok === false &&
      /office_generate/.test(missingOfficeDelegate.error || ''),
    JSON.stringify(missingOfficeDelegate)
  );

  // 后续 PDF 场景在「只启用 office_generate」的真实配置下执行，
  // 验证默认派发仍能完成任务并领取 PDF。
  agentConfig.updateConfig('executor', { toolAllowlist: ['office_generate'] });

  // ---- 6. P1：格式交付识别 + 「先检索、只回文字」纠偏后派发 PDF ----
  stubMode = 'lazy_pdf';
  lazyDispatched = false;
  lastDelegateArgs = null;
  knowledgeSearchUsed = false;
  const lazyGate = barrier();
  lazyFinalGate = lazyGate;
  const lazySession = await post('/sessions', { title: 'office-chat-lazy-pdf' });
  const lazySessionId = lazySession.json && lazySession.json.session ? lazySession.json.session.id : null;
  const lazyStartIndex = stubCalls.length;
  const lazyChatPromise = post('/chat', {
    sessionId: lazySessionId,
    message: '总结一份内容大纲，以PDF的格式给我',
  });
  await lazyGate.entered;
  const lazyScoped = tasks.listTasksScoped({ parentSessionId: lazySessionId });
  check(
    '纠偏后只创建一个办公任务（不重复派发）',
    lazyScoped.length === 1 && lazyScoped[0].taskType === 'office.file.generate',
    JSON.stringify(lazyScoped.map(item => item.taskType))
  );
  const lazyTask = lazyScoped.length ? await waitForTerminal(lazyScoped[0].taskId) : null;
  check(
    '纠偏派发的任务最终 completed（任务 ready）',
    !!lazyTask && lazyTask.status === 'completed',
    JSON.stringify({ status: lazyTask && lazyTask.status, errorCode: lazyTask && lazyTask.errorCode })
  );
  lazyGate.release();
  const lazyChat = await lazyChatPromise;
  stubMode = 'office';
  check('原句先检索：本轮确实调用了 knowledge_search', knowledgeSearchUsed === true);
  const lazyCalls = stubCalls.slice(lazyStartIndex);
  const correctionCall = lazyCalls.find(call =>
    (call.messages || []).some(
      message =>
        message.role === 'user' && String(message.content || '').includes('【交付检查】')
    )
  );
  check(
    '纠偏轮向模型暴露 delegate_to_bot（工具可见）',
    !!correctionCall &&
      (correctionCall.tools || []).some(
        tool => tool.function && tool.function.name === 'delegate_to_bot'
      )
  );
  const correctionText = String(
    (correctionCall && (correctionCall.messages || []).find(
      message =>
        message.role === 'user' && String(message.content || '').includes('【交付检查】')
    ) || {}).content || ''
  );
  check(
    '纠偏指令包含用户原话、PDF 格式与执行器派发要求',
    correctionText.includes('总结一份内容大纲') &&
      correctionText.includes('PDF') &&
      correctionText.includes('delegate_to_bot') &&
      correctionText.includes('office.file.generate'),
    correctionText.slice(0, 160)
  );
  check(
    '派发 goal/context 带格式与材料要点（非空目标）',
    !!lastDelegateArgs &&
      lastDelegateArgs.goal.includes('PDF') &&
      String(lastDelegateArgs.context || '').includes('蓝鸟项目') &&
      String(lastDelegateArgs.context || '').includes('knowledge_search'),
    JSON.stringify(lastDelegateArgs)
  );
  const executorOfficeCall = lazyCalls.find(call =>
    (call.tools || []).some(tool => tool.function && tool.function.name === 'office_generate')
  );
  check(
    '执行器收到办公交付约束（禁止 workspace_write 冒充）',
    !!executorOfficeCall &&
      (executorOfficeCall.messages || []).some(
        message =>
          message.role === 'system' &&
          String(message.content || '').includes('禁止用 workspace_write')
      ),
    JSON.stringify((executorOfficeCall && executorOfficeCall.messages || []).map(m => m.role))
  );
  const lazyDelivery = lazyChat.json && lazyChat.json.delivery ? lazyChat.json.delivery : null;
  check(
    'PDF 交付状态 delivered 并钉住任务与版本',
    !!lazyDelivery &&
      lazyDelivery.kind === 'officeAttachment' &&
      lazyDelivery.state === 'delivered' &&
      lazyDelivery.delivered === true &&
      !!lazyDelivery.office &&
      lazyDelivery.office.taskId === (lazyTask && lazyTask.taskId) &&
      Number.isInteger(lazyDelivery.office.version),
    JSON.stringify(lazyDelivery)
  );
  check(
    '最终正文包含材料特有内容',
    String(lazyChat.json && lazyChat.json.reply).includes('蓝鸟项目'),
    String(lazyChat.json && lazyChat.json.reply).slice(0, 160)
  );
  if (lazyTask) {
    const pdfList = await get(`/agent-tasks/${lazyTask.taskId}/office-files`);
    check(
      'PDF 列表 ready 且只有一个文件',
      pdfList.status === 200 &&
        pdfList.json &&
        pdfList.json.deliveryState === 'ready' &&
        pdfList.json.fileCount === 1,
      JSON.stringify(pdfList.json)
    );
    const pdfManifest = officeService.manifestForTask(lazyTask.taskId);
    const pdfFile = pdfManifest && pdfManifest.files && pdfManifest.files[0] ? pdfManifest.files[0] : null;
    check('清单格式为 PDF', !!pdfFile && pdfFile.format === 'pdf', pdfFile && pdfFile.format);
    if (pdfFile) {
      const pdfDownload = await get(
        `/agent-tasks/${lazyTask.taskId}/office-files/${pdfFile.fileId}/download`
      );
      check(
        'PDF 下载 200 且字节哈希与清单一致',
        pdfDownload.status === 200 &&
          blobStore.sha256Hex(pdfDownload.buffer) === pdfFile.sha256,
        String(pdfDownload.status)
      );
      check(
        'PDF 文件头有效',
        pdfDownload.buffer.subarray(0, 5).toString('ascii') === '%PDF-'
      );
      let pdfParsed = false;
      try {
        await officeRenderers.verifyDeep('pdf', pdfDownload.buffer);
        pdfParsed = true;
      } catch (_) {
        pdfParsed = false;
      }
      check('PDF 通过真实 PDF.js 深校验（可解析）', pdfParsed === true);
    } else {
      check('PDF 下载 200 且字节哈希与清单一致', false, 'no pdf file');
      check('PDF 文件头有效', false, 'no pdf file');
      check('PDF 通过真实 PDF.js 深校验（可解析）', false, 'no pdf file');
    }
  } else {
    for (const name of [
      'PDF 列表 ready 且只有一个文件',
      '清单格式为 PDF',
      'PDF 下载 200 且字节哈希与清单一致',
      'PDF 文件头有效',
      'PDF 通过真实 PDF.js 深校验（可解析）',
    ]) {
      check(name, false, 'no task');
    }
  }

  const wrongFormat = await runChatScenario({
    label: 'wrong-format-after-dispatch',
    timing: 'main-first',
    message: '读取 Word 文件，整理成 PDF 发我，不要生成 Word',
  });
  check('聊天先返回时任务已派发', wrongFormat.chat.json?.delivery?.state === 'dispatched_pending');
  const wrongFiles = await get(`/agent-tasks/${wrongFormat.taskId}/office-files`);
  check('派发后生成了错误格式也不能完成交付',
    wrongFormat.finalTask?.status === 'failed' &&
    wrongFormat.finalTask?.errorCode === 'office_format_mismatch' &&
    wrongFiles.json?.deliveryState === 'empty',
    JSON.stringify({ status: wrongFormat.finalTask?.status, code: wrongFormat.finalTask?.errorCode })
  );

  // ---- 7. P3：真实 /chat 有成功工具但正文全盘否认 ----
  stubMode = 'deny_tools';
  const denySession = await post('/sessions', { title: 'office-chat-deny-tools' });
  const denySessionId = denySession.json && denySession.json.session ? denySession.json.session.id : null;
  const denyChat = await post('/chat', {
    sessionId: denySessionId,
    message: '整理一份内容大纲，用 PDF 格式给我',
  });
  stubMode = 'office';
  const denyReply = String(denyChat.json && denyChat.json.reply ? denyChat.json.reply : '');
  check('正文否认工具时原文保留（不做全局替换）', denyReply.includes('没有执行任何工具'));
  check(
    '回复前置【工具回执】并列出真实工具名',
    denyReply.includes('【工具回执】') && denyReply.includes('knowledge_search'),
    denyReply.slice(0, 160)
  );
  check(
    '回执事实说明办公附件尚未生成/未派发',
    denyReply.includes('未派发') || denyReply.includes('尚未生成'),
    denyReply.slice(0, 160)
  );
  check(
    '否认场景不会凭空创建任务',
    tasks.listTasksScoped({ parentSessionId: denySessionId }).length === 0
  );
  const denyDelivery = denyChat.json && denyChat.json.delivery ? denyChat.json.delivery : null;
  check(
    '否认场景交付状态为未完成',
    !!denyDelivery && denyDelivery.state === 'missing' && denyDelivery.delivered === false,
    JSON.stringify(denyDelivery)
  );

  // P2：退出顺序必须是「断开连接 → 服务关闭 → 等异步状态写盘落定 → 清理临时
  // 目录 → 退出」。顺序错了会出现两类问题：
  //   1. keep-alive 连接未关闭 → Windows（Node 24）上 UV_HANDLE_CLOSING 崩溃；
  //   2. 先删临时目录 → state-cache 的 setImmediate 异步写盘失败（写盘噪声日志）。
  try {
    if (server && typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    if (server) await new Promise(resolve => server.close(resolve));
  } catch (_) {
    /* ignore */
  }
  // 让 state-cache 的 setImmediate 写盘（agent-throttle / circuit-breaker 等）先落定。
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setTimeout(resolve, 120));
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch (_) {
    /* ignore */
  }
  console.log(`\n结果：${passed} 通过，${failed} 失败`);
  for (const item of failures) console.log(`  ✖ ${item}`);
  // server/index 启动了若干常驻定时器（提醒/队列/视频清理），测试收尾显式退出。
  process.exit(failed ? 1 : 0);
}

function deepEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

main().catch(error => {
  console.error('chat e2e runner error:', error);
  process.exit(1);
});
