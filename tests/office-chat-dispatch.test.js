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

            if (toolNames.includes('office_generate')) {
              // executor（Action Bot）的工具轮次
              if (!hasToolResult) {
                if (executorGate) {
                  const gate = executorGate;
                  executorGate = null;
                  gate.mark();
                  await gate.released;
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
                return completion(null, [
                  {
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
                  },
                ]);
              }
              if (mainReplyGate) {
                const gate = mainReplyGate;
                mainReplyGate = null;
                gate.mark();
                await gate.released;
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
const blobStore = require(path.join(SERVER, 'office/blob-store'));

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
async function runChatScenario({ label, mode = 'office', fileName = '会议纪要.md', timing }) {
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
    message: '请生成办公文件附件：会议纪要.md 和 行动项.csv',
  });
  await replyGate.entered;
  const scoped = tasks.listTasksScoped({ parentSessionId: scenarioSessionId });
  const scenarioTaskId = scoped.length ? scoped[0].taskId : null;
  let statusBeforeReply = scenarioTaskId ? tasks.getTask(scenarioTaskId) : null;

  if (timing === 'main-first') {
    statusBeforeReply = scenarioTaskId ? tasks.getTask(scenarioTaskId) : null;
    replyGate.release();
    executeGate.release();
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
  const mainFirst = await runChatScenario({ label: 'main-first', timing: 'main-first' });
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
    '主控先回复的文案不声称附件已生成',
    !String(mainFirst.chat.json.reply).includes('已经生成') &&
      String(mainFirst.chat.json.reply).includes('任务完成后会把结果发回本会话'),
    mainFirst.chat.json.reply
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
