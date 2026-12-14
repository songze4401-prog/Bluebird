/* global require, process, Buffer, __dirname */
/**
 * 阶段 6B：DOCX 端到端交付（真实任务链路 + 重启后可领取）。
 *
 * 链路：POST /agent-tasks（outputPlan: docx + 模板）
 *   → 真实 Router / Task Store → executor 模型（openai 模块级 stub）调用 office_generate
 *   → Worker 渲染 DOCX → 清单提交 → 任务 completed
 *   → HTTP 列表 / 摘要预览 / 下载 / 另存工作区 → 释放单实例锁 → 新进程重启后再下载。
 *
 * 模型是 stub（零真实网络/费用），其余全部走生产代码；下载 SHA-256 与重启后一致。
 */
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-office-docx-e2e-'));
const SERVER = path.join(__dirname, '..', 'server');

process.env.BLUEBIRD_DATA_DIR = TMP;
process.env.BLUEBIRD_WORKSPACE_DIR = path.join(TMP, 'workspace');
process.env.BLUEBIRD_API_TOKEN = 'office-docx-token';
process.env.PORT = '0';
process.env.DEEPSEEK_API_KEY = 'sk-office-docx-stub';
process.env.MEMORY_ENABLED = 'false';
process.env.BLUEBIRD_CORE_MEMORY = '0';
process.env.BLUEBIRD_AGENT_TOOLS = '1';
process.env.BLUEBIRD_OFFICE_TOOLS = '1';
process.env.BLUEBIRD_OFFICE_DOCX = '1';
process.env.BLUEBIRD_MONITORING = '0';
process.env.BLUEBIRD_TURN_RECEIPTS = '0';
process.env.BLUEBIRD_ALLOW_PRIVATE_BASE_URL = '1';

const DOCUMENT = {
  version: 1,
  title: '项目周会纪要',
  blocks: [
    { type: 'heading', level: 1, text: '会议决定' },
    { type: 'paragraph', runs: [{ text: '周五前交付联调版本。', bold: true }] },
    { type: 'numberedList', items: ['完成接口联调', '提交验收材料'] },
    {
      type: 'table',
      columns: ['事项', '负责人', '截止'],
      rows: [
        ['联调', '小王', '2026-12-18'],
        ['验收', '小李', '2026-12-19'],
      ],
    },
    { type: 'pageBreak' },
    { type: 'heading', level: 2, text: '后续安排' },
    { type: 'paragraph', text: '下周一复盘，确认遗留问题。' },
  ],
};

function completion(content, toolCalls = null) {
  return {
    model: 'office-docx-model',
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

// 替换 openai 模块：executor 第一轮调用 office_generate（真实 DOCX 文档），
// 拿到工具结果后给出最终结论。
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
            const messages = Array.isArray(args.messages) ? args.messages : [];
            const system = String(messages[0]?.content || '');
            if (system.includes('长期记忆提取器')) return completion('{}');
            const toolNames = (args.tools || [])
              .map(item => item.function && item.function.name)
              .filter(Boolean);
            const hasToolResult = messages.some(message => message.role === 'tool');
            if (toolNames.includes('office_generate')) {
              if (!hasToolResult) {
                // P1 回归：任务要求省略模板时，模型只给内容，模板应由计划继承。
                const omitTemplate = messages.some(message =>
                  String(message.content || '').includes('省略模板')
                );
                const file = {
                  format: 'docx',
                  name: '周会纪要.docx',
                  document: DOCUMENT,
                  ...(omitTemplate ? {} : { template: 'minutes' }),
                };
                return completion(null, [
                  {
                    id: 'call_docx',
                    type: 'function',
                    function: {
                      name: 'office_generate',
                      arguments: JSON.stringify({ files: [file] }),
                    },
                  },
                ]);
              }
              return completion('已生成可编辑的 Word 会议纪要，可在任务里领取。');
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
const container = require(path.join(SERVER, 'office/docx/container'));
const singleInstance = require(path.join(SERVER, 'single-instance'));

const added = apiConfigs.addModelProvider({
  name: 'Office DOCX Stub',
  baseUrl: 'http://127.0.0.1:1/v1',
  apiKey: 'unused',
  models: [
    { id: 'office-docx-model', name: 'Office DOCX Model', capabilities: { tools: true, vision: false } },
  ],
});
agentConfig.updateConfig('executor', {
  enabled: true,
  modelProfile: {
    providerId: added.provider.id,
    modelId: 'office-docx-model',
    temperature: 0.2,
    maxTokens: 512,
    timeoutMs: 30000,
  },
});
const credential = credentials.putCredential({
  botId: 'executor',
  providerId: added.provider.id,
  apiKey: 'docx-stub-key',
});
agentConfig.setCredentialId('executor', credential.credentialId);

let server = null;
let base = null;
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

function httpRequest(method, urlPath, body, { raw = false } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const headers = { Authorization: 'Bearer office-docx-token' };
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
            /* binary */
          }
          resolve({
            status: res.statusCode,
            json,
            buffer,
            text: raw ? '' : buffer.toString('utf8'),
          });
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

function get(urlPath, options) {
  return httpRequest('GET', urlPath, undefined, options);
}

async function waitForTerminal(id, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const task = tasks.getTask(id);
    if (task && tasks.isTerminalStatus(task.status)) return task;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return tasks.getTask(id);
}

async function main() {
  const { app } = require(path.join(SERVER, 'index.js'));
  server = await new Promise(resolve => {
    const instance = app.listen(0, () => resolve(instance));
  });
  base = `http://127.0.0.1:${server.address().port}`;

  const meta = await get('/');
  check('GET / 声明 officeFormats 含 docx', Boolean(meta.json) && meta.json.capabilities.officeFormats.includes('docx'));
  check('officeTools 开关为 true', meta.json.capabilities.officeTools === true);

  const created = await post('/sessions', { title: 'office-docx-e2e' });
  const sessionId = created.json && created.json.session ? created.json.session.id : null;
  check('创建原会话', Boolean(sessionId));

  const createdTask = await post('/agent-tasks', {
    agentId: 'executor',
    taskType: 'office.file.generate',
    goal: '整理成 Word 会议纪要',
    context: '交付要求：一次生成 1 个文件。\n1. 周会纪要.docx（docx，模板 minutes）',
    parentSessionId: sessionId,
    parentUserText: '制作文件：整理成 Word 会议纪要\n交付文件：周会纪要.docx',
    idempotencyKey: 'office-docx-e2e-key',
    allowedTools: ['office_generate'],
    outputPlan: [{ name: '周会纪要.docx', format: 'docx', template: 'minutes' }],
  });
  check('创建 DOCX 任务 202', createdTask.status === 202, createdTask.text.slice(0, 300));
  const taskId = createdTask.json && createdTask.json.task ? createdTask.json.task.taskId : null;
  check('任务持久化模板', Boolean(taskId) && tasks.getTask(taskId).outputPlan[0].template === 'minutes');

  const task = await waitForTerminal(taskId);
  check('任务 completed', Boolean(task) && task.status === 'completed', task && task.status);
  check(
    '任务带 office.bundle.v1 产物引用',
    Boolean(task && task.result && task.result.artifacts.some(item => item.kind === 'office.bundle.v1'))
  );

  const list = await get(`/agent-tasks/${taskId}/office-files`);
  check('交付状态 ready', list.status === 200 && list.json.deliveryState === 'ready');
  check('清单只有一个 DOCX', list.json.fileCount === 1 && list.json.files[0].format === 'docx');
  check('DOCX MIME 正确', list.json.files[0].mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
  check('DOCX 标记为可预览（摘要）', list.json.files[0].previewable === true);
  const fileId = list.json.files[0].fileId;

  const preview = await get(`/agent-tasks/${taskId}/office-files/${fileId}/preview`);
  check('预览返回文本摘要', preview.status === 200 && preview.json.kind === 'text');
  check('摘要包含中文正文', String(preview.json.text || '').includes('项目周会纪要'));
  check('摘要标注排版以原件为准', preview.json.note === '内容摘要，排版以下载文件为准');

  const download = await get(`/agent-tasks/${taskId}/office-files/${fileId}/download`, { raw: true });
  check('下载返回 200', download.status === 200);
  check('下载字节是真实 DOCX', container.verifyDocx(download.buffer) === true);
  const sha = crypto.createHash('sha256').update(download.buffer).digest('hex');
  const second = await get(`/agent-tasks/${taskId}/office-files/${fileId}/download`, { raw: true });
  check('重复下载字节稳定', crypto.createHash('sha256').update(second.buffer).digest('hex') === sha);

  const saved = await post(`/agent-tasks/${taskId}/office-files/${fileId}/save-to-workspace`, {
    directory: 'docs',
    name: '周会纪要.docx',
  });
  check('另存工作区 201', saved.status === 201, saved.text.slice(0, 200));
  const savedPath = path.join(TMP, 'workspace', 'docs', '周会纪要.docx');
  const savedBytes = fs.readFileSync(savedPath);
  check(
    '另存副本与下载字节一致',
    crypto.createHash('sha256').update(savedBytes).digest('hex') === sha
  );

  // ---- P1 回归：模型省略 template，计划里的 report 必须被继承 ----
  const omittedTask = await post('/agent-tasks', {
    agentId: 'executor',
    taskType: 'office.file.generate',
    goal: '省略模板：整理成 Word 工作报告',
    context: '交付要求：一次生成 1 个文件。\n1. 周会纪要.docx（docx，模板 report）',
    parentSessionId: sessionId,
    parentUserText: '制作文件：整理成 Word 工作报告\n交付文件：周会纪要.docx',
    idempotencyKey: 'office-docx-e2e-key-omit',
    allowedTools: ['office_generate'],
    outputPlan: [{ name: '周会纪要.docx', format: 'docx', template: 'report' }],
  });
  check('省略模板的任务创建 202', omittedTask.status === 202, omittedTask.text.slice(0, 200));
  const omittedTaskId = omittedTask.json && omittedTask.json.task ? omittedTask.json.task.taskId : null;
  const omittedDone = await waitForTerminal(omittedTaskId);
  check('省略模板时任务 completed（不再 409）', Boolean(omittedDone) && omittedDone.status === 'completed', omittedDone && omittedDone.status);
  const omittedList = await get(`/agent-tasks/${omittedTaskId}/office-files`);
  check('省略模板时交付 ready', omittedList.status === 200 && omittedList.json.deliveryState === 'ready');
  const omittedDownload = await get(
    `/agent-tasks/${omittedTaskId}/office-files/${omittedList.json.files[0].fileId}/download`,
    { raw: true }
  );
  check('省略模板时下载真实 DOCX', omittedDownload.status === 200 && container.verifyDocx(omittedDownload.buffer) === true);
  const omittedStyles = require(path.join(SERVER, 'office/docx/zip'))
    .unzip(omittedDownload.buffer)
    .get('word/styles.xml')
    .toString('utf8');
  check('省略模板时继承 report（标题 18 pt）', omittedStyles.includes('w:sz w:val="36"'));

  // ---- 重启后可领取：释放单实例锁，新进程重新加载数据目录 ----
  try {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  } catch (_) {
    /* ignore */
  }
  singleInstance.release();

  const childScript = `
    const http = require('http');
    const crypto = require('crypto');
    const { app } = require(process.env.SERVER_DIR + '/index.js');
    const server = app.listen(0, () => {
      const port = server.address().port;
      const req = http.request({
        host: '127.0.0.1',
        port,
        path: '/agent-tasks/' + process.env.TASK_ID + '/office-files/' + process.env.FILE_ID + '/download',
        headers: { Authorization: 'Bearer ' + process.env.BLUEBIRD_API_TOKEN },
        agent: false,
      }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          console.log(JSON.stringify({
            status: res.statusCode,
            length: buffer.length,
            sha: crypto.createHash('sha256').update(buffer).digest('hex'),
          }));
          server.close();
          process.exit(0);
        });
      });
      req.on('error', error => { console.error(error); process.exit(1); });
      req.end();
    });
  `;
  const child = require('child_process').spawnSync(process.execPath, ['-e', childScript], {
    env: {
      ...process.env,
      SERVER_DIR: SERVER,
      TASK_ID: taskId,
      FILE_ID: fileId,
    },
    encoding: 'utf8',
    timeout: 30000,
  });
  let restarted = null;
  try {
    restarted = JSON.parse(String(child.stdout || '').trim().split('\n').pop());
  } catch (_) {
    restarted = null;
  }
  check('重启后仍能下载', Boolean(restarted) && restarted.status === 200, String(child.stderr || '').slice(0, 200));
  check('重启后字节与清单一致', Boolean(restarted) && restarted.sha === sha);

  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch (_) {
    /* ignore */
  }
  console.log(`\n结果：${passed} 通过，${failed} 失败`);
  for (const item of failures) console.log(`  ✖ ${item}`);
  process.exit(failed ? 1 : 0);
}

main().catch(error => {
  console.error('office docx e2e runner error:', error);
  process.exit(1);
});
