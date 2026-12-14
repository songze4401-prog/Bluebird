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
                return completion(null, [
                  {
                    id: 'call_chat_office',
                    type: 'function',
                    function: {
                      name: 'office_generate',
                      arguments: JSON.stringify({
                        files: [
                          { format: 'md', name: '会议纪要.md', text: '# 会议纪要\n聊天入口派发。\n' },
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
                return completion(null, [
                  {
                    id: 'call_chat_delegate',
                    type: 'function',
                    function: {
                      name: 'delegate_to_bot',
                      arguments: JSON.stringify({
                        botId: 'executor',
                        taskType: 'action.execute',
                        goal: '整理成会议纪要，再给我一份行动项表',
                        allowedTools: ['office_generate'],
                        expectedDeliverables: ['office.bundle.v1'],
                      }),
                    },
                  },
                ]);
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

function post(urlPath, body) {
  return fetch(`${base}${urlPath}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer office-chat-token',
    },
    body: JSON.stringify(body),
  }).then(async res => {
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (_) {
      /* SSE */
    }
    return { status: res.status, json, text };
  });
}

function get(urlPath) {
  return fetch(`${base}${urlPath}`, {
    headers: { Authorization: 'Bearer office-chat-token' },
  }).then(async res => {
    const buffer = Buffer.from(await res.arrayBuffer());
    let json = null;
    try {
      json = JSON.parse(buffer.toString('utf8'));
    } catch (_) {
      /* binary */
    }
    return { status: res.status, json, buffer };
  });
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

async function main() {
  const { app } = require(path.join(SERVER, 'index.js'));
  server = await new Promise(resolve => {
    const instance = app.listen(0, () => resolve(instance));
  });
  base = `http://127.0.0.1:${server.address().port}`;

  // ---- 1. /chat 真实入口：主控调用派发工具，任务与原会话/原消息绑定 ----
  const created = await post('/sessions', { title: 'office-chat-e2e' });
  check('创建原会话', created.status === 201 || created.status === 200, created.text.slice(0, 200));
  sessionId = created.json && created.json.session ? created.json.session.id : null;
  check('拿到 sessionId', !!sessionId);

  const chat = await post('/chat', {
    sessionId,
    message: '整理成会议纪要，再给我一份行动项表',
  });
  check('/chat 返回 200', chat.status === 200, chat.text.slice(0, 300));
  check('回复为字符串', !!chat.json && typeof chat.json.reply === 'string');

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

  const scoped = tasks.listTasksScoped({ parentSessionId: sessionId });
  check('任务带原会话归属', scoped.length >= 1);
  const createdTask = scoped[0];
  taskId = createdTask ? createdTask.taskId : null;
  check('任务 parentSessionId = 原会话', !!createdTask && createdTask.parentSessionId === sessionId);
  check(
    '派发声明的交付契约已持久化',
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
  const task = taskId ? await waitForTerminal(taskId) : null;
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

  try {
    if (server) await new Promise(resolve => server.close(resolve));
  } catch (_) {
    /* ignore */
  }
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
