/* global require, process, Buffer, __dirname */
/**
 * 阶段 5B：办公交付全链路（派发 → 生成 → 提交 → 领取）。
 *
 * 覆盖任务书 §7 的 5B 验收条件：
 *   - 真实派发：主控调生产派发工具（与 /chat 里模型调用的同一份 handler）建任务；
 *   - 真实执行：Bot Runtime 用本地 stub Provider 跑两轮（office_generate → 正文结论）；
 *   - 真实提交：清单作为唯一产物 office.bundle.v1 进入既有 Artifact Commit 协议；
 *   - 真实领取：列表 / 预览 / 下载 / 另存四个 HTTP 接口；
 *   - 一致性与恢复：同规格幂等复用、异规格冲突、跨任务 fileId 404、取消不交付、
 *     提交后字节缺失 → unavailable、确认中断 → confirming（纯函数判定）。
 *
 * 隔离纪律：BLUEBIRD_DATA_DIR 与 BLUEBIRD_WORKSPACE_DIR 在 require server/ 之前
 * 指向临时目录；模型调用一律打到本地 stub，不产生真实费用。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');
const test = require('node:test');
const assert = require('node:assert');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-office-delivery-'));
const WORKSPACE = path.join(TMP, 'workspace');
fs.mkdirSync(WORKSPACE, { recursive: true });

process.env.BLUEBIRD_DATA_DIR = TMP;
process.env.BLUEBIRD_WORKSPACE_DIR = WORKSPACE;
process.env.DEEPSEEK_API_KEY = '';
process.env.MEMORY_ENABLED = 'false';
process.env.BLUEBIRD_AGENT_TOOLS = '';
process.env.BLUEBIRD_MONITORING = '0';
process.env.BLUEBIRD_ALLOW_PRIVATE_BASE_URL = '1';
process.env.BLUEBIRD_OFFICE_TOOLS = '1';
process.env.BLUEBIRD_TURN_RECEIPTS = '0';

let providerServer;
let apiServer;
let apiBase;
let providerId;
const heldResponses = new Set();

function json(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function completion(content, toolCalls = null) {
  return {
    id: `chatcmpl-office-${Date.now()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: 'office-test-model',
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: toolCalls ? null : content,
          ...(toolCalls ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: toolCalls ? 'tool_calls' : 'stop',
      },
    ],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };
}

function officeCall(marker) {
  const files =
    marker === 'BIG'
      ? [
          {
            format: 'csv',
            name: '大表.csv',
            columns: ['序号', '事项'],
            rows: Array.from({ length: 150 }, (_, index) => [index + 1, `事项 ${index + 1}`]),
          },
          {
            format: 'md',
            name: '长文.md',
            text: `# 长文\n${'填充内容'.repeat(20000)}`,
          },
        ]
      : [
          {
            format: 'md',
            name: '会议纪要.md',
            text: '# 会议纪要\n\n确认周五交付。\n',
          },
          {
            format: 'csv',
            name: '行动项.csv',
            columns: ['事项', '负责人'],
            rows: [
              ['交付', '小王'],
              ['补测试', '小李'],
            ],
          },
        ];
  return {
    id: `call_office_${marker}`,
    type: 'function',
    function: { name: 'office_generate', arguments: JSON.stringify({ files }) },
  };
}

let tasks;
let runtime;
let dispatchTool;
let apiConfigs;
let agentConfig;
let credentials;
let mainSessions;
let agentRuntime;
let officeService;
let blobStore;
let officeRoutes;

function waitForTask(taskId, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  return (async () => {
    while (Date.now() < deadline) {
      const task = tasks.getTask(taskId);
      if (task && tasks.isTerminalStatus(task.status)) return task;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    return tasks.getTask(taskId);
  })();
}

function request(method, urlPath, body = null, { auth = true } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === null ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const headers = {};
    if (auth) headers.Authorization = 'Bearer office-test-token';
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(payload.length);
    }
    const req = http.request(
      `${apiBase}${urlPath}`,
      { method, headers },
      res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          let parsed = null;
          try {
            parsed = JSON.parse(buffer.toString('utf8'));
          } catch (_) {
            parsed = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, body: parsed, buffer });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test.before(async () => {
  providerServer = http.createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      json(res, 404, { error: 'not_found' });
      return;
    }
    let body = '';
    req.on('data', chunk => {
      body += chunk;
    });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      const messages = parsed.messages || [];
      const toolNames = Array.isArray(parsed.tools)
        ? parsed.tools.map(item => item.function && item.function.name).filter(Boolean)
        : [];
      const hasToolResult = messages.some(message => message.role === 'tool');
      // 标记可能出现在目标里，而末条消息在工具轮次是 tool 结果——整段扫描。
      const allText = messages.map(message => String(message.content || '')).join('\n');
      const marker = allText.includes('OFFICE_BIG')
        ? 'BIG'
        : allText.includes('OFFICE_FAIL_AFTER')
          ? 'FAIL_AFTER'
          : allText.includes('OFFICE_SKIP')
            ? 'SKIP'
            : allText.includes('OFFICE_BADARGS')
              ? 'BADARGS'
              : allText.includes('OFFICE_FAIL')
                ? 'FAIL'
                : allText.includes('OFFICE_HANG')
                  ? 'HANG'
                  : 'E2E';

      // 工具已经生成、随后模型调用失败：模拟「文件已准备但任务没完成」的崩溃窗口。
      if (marker === 'FAIL_AFTER' && hasToolResult) {
        json(res, 500, { error: 'provider_failed_after_tool' });
        return;
      }
      if (marker === 'FAIL') {
        json(res, 500, { error: 'provider_failed' });
        return;
      }
      if (marker === 'HANG') {
        // 挂住不返回：让任务停在运行中，供取消用例在真实执行期打断。
        heldResponses.add(res);
        res.on('close', () => heldResponses.delete(res));
        return;
      }
      // P1 复现：模型跳过工具 / 传错参数，随后用文本声称「已生成」。
      if (marker === 'SKIP') {
        json(res, 200, completion('已经生成好了（实际没有调用任何工具）'));
        return;
      }
      if (marker === 'BADARGS') {
        if (toolNames.includes('office_generate') && !hasToolResult) {
          json(res, 200, completion(null, [
            {
              id: 'call_bad_args',
              type: 'function',
              function: {
                name: 'office_generate',
                arguments: JSON.stringify({ files: [{ format: 'docx', name: '错误.docx' }] }),
              },
            },
          ]));
          return;
        }
        json(res, 200, completion('已经生成好了（工具参数其实被拒绝了）'));
        return;
      }
      if (toolNames.includes('office_generate') && !hasToolResult) {
        json(res, 200, completion(null, [officeCall(marker)]));
        return;
      }
      json(res, 200, completion(`已生成交付文件：${marker}`));
    });
  });
  await new Promise(resolve => providerServer.listen(0, '127.0.0.1', resolve));
  const providerBase = `http://127.0.0.1:${providerServer.address().port}/v1`;

  const express = require('express');
  const { createAgentRouter } = require('../server/agents/routes');
  officeRoutes = require('../server/routes/office-files');
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use(
    createAgentRouter({
      requireAuth: (req, res, next) => {
        if (req.headers.authorization !== 'Bearer office-test-token') {
          return res.status(401).json({ error: 'unauthorized', code: 'unauthorized' });
        }
        return next();
      },
    })
  );
  app.use(
    officeRoutes.createOfficeFilesRouter({
      requireAuth: (req, res, next) => {
        if (req.headers.authorization !== 'Bearer office-test-token') {
          return res.status(401).json({ error: 'unauthorized', code: 'unauthorized' });
        }
        return next();
      },
    })
  );
  apiServer = http.createServer(app);
  await new Promise(resolve => apiServer.listen(0, '127.0.0.1', resolve));
  apiBase = `http://127.0.0.1:${apiServer.address().port}`;

  apiConfigs = require('../server/api-configs');
  agentConfig = require('../server/agents/config');
  credentials = require('../server/agents/credentials');
  tasks = require('../server/agents/tasks');
  runtime = require('../server/agents/runtime');
  mainSessions = require('../server/sessions');
  agentRuntime = require('../server/agent-runtime');
  officeService = require('../server/office/service');
  blobStore = require('../server/office/blob-store');
  dispatchTool = require('../server/tool-dispatch-bot').definition;

  const added = apiConfigs.addModelProvider({
    name: 'Office Test Provider',
    baseUrl: providerBase,
    apiKey: 'global-not-used',
    models: [
      {
        id: 'office-test-model',
        name: 'Office Test Model',
        capabilities: { tools: true, vision: false },
      },
    ],
  });
  assert.ok(added.provider, JSON.stringify(added));
  providerId = added.provider.id;
  agentConfig.updateConfig('executor', {
    enabled: true,
    modelProfile: {
      providerId,
      modelId: 'office-test-model',
      temperature: 0.2,
      maxTokens: 256,
      timeoutMs: 20000,
    },
  });
  const credential = credentials.putCredential({
    botId: 'executor',
    providerId,
    apiKey: 'office-test-key',
  });
  agentConfig.setCredentialId('executor', credential.credentialId);
});

test.after(async () => {
  for (const res of heldResponses) {
    try {
      res.destroy();
    } catch (_) {
      /* ignore */
    }
  }
  if (apiServer) await new Promise(resolve => apiServer.close(resolve));
  if (providerServer) await new Promise(resolve => providerServer.close(resolve));
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch (_) {
    /* ignore */
  }
});

async function dispatchTask(
  goal,
  allowedTools = ['office_generate'],
  expectedDeliverables = null,
  taskType = 'action.execute'
) {
  const main = mainSessions.createSession({ title: '办公交付主控' });
  const result = await dispatchTool.handler(
    {
      botId: 'executor',
      taskType,
      goal,
      ...(allowedTools ? { allowedTools } : {}),
      ...(expectedDeliverables ? { expectedDeliverables } : {}),
    },
    {
      sessionId: main.id,
      userText: goal,
      userMessageId: `msg_${Date.now()}`,
    }
  );
  assert.equal(result.ok, true, JSON.stringify(result));
  return { taskId: result.taskId, sessionId: main.id };
}

function officeRefs(task) {
  const refs = task.result && Array.isArray(task.result.artifacts) ? task.result.artifacts : [];
  return refs.filter(ref => ref && ref.kind === officeService.KIND);
}

// ---------------------------------------------------------------- 工具与开关

test('工具注册受 BLUEBIRD_OFFICE_TOOLS 控制，且标记为 callOnly（主聊看不到）', () => {
  const names = agentRuntime.listToolMetadata({ includeCallOnly: true }).map(item => item.name);
  assert.ok(names.includes('office_generate'), '开关打开时应已注册');
  const mainChatNames = agentRuntime.listToolMetadata().map(item => item.name);
  assert.equal(mainChatNames.includes('office_generate'), false, 'callOnly 不应出现在默认清单');

  // 开关关闭的进程里根本不注册（用户入口保持关闭）。
  const script = [
    "process.env.BLUEBIRD_OFFICE_TOOLS = '';",
    `const rt = require(${JSON.stringify(path.join(ROOT, 'server/agent-runtime.js'))});`,
    'console.log(JSON.stringify(rt.listToolMetadata({ includeCallOnly: true }).map(t => t.name)));',
  ].join('');
  const child = spawnSync(process.execPath, ['-e', script], {
    env: { ...process.env, BLUEBIRD_OFFICE_TOOLS: '', BLUEBIRD_DATA_DIR: TMP },
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, child.stderr);
  // 子进程会先打印模块日志，最后一行才是我们要的 JSON。
  const offNames = JSON.parse(child.stdout.trim().split('\n').pop());
  assert.equal(offNames.includes('office_generate'), false);
});

test('工具参数校验复用 5A 规格规则，且拒绝非任务上下文', async () => {
  const tool = require('../server/tool-office-generate').definition;
  assert.equal(tool.validate({ files: [] }).ok, false);
  assert.equal(tool.validate({ files: [{ format: 'docx', name: 'x.docx' }] }).ok, false);
  assert.equal(
    tool.validate({ files: [{ format: 'md', name: '纪要.txt', text: 'x' }] }).ok,
    false,
    '扩展名必须与格式一致'
  );
  const ok = tool.validate({ files: [{ format: 'md', name: '纪要.md', text: 'x' }] });
  assert.equal(ok.ok, true);
  assert.deepEqual(Object.keys(ok.args.files[0]).sort(), ['format', 'name', 'text']);

  const rejected = await tool.handler({ files: [{ format: 'md', name: 'a.md', text: 'x' }] }, {});
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'office_task_context_required');
});

test('工具结果不含内部键（blobKey/哈希/路径/下载地址），只报已准备与数量', async () => {
  const tool = require('../server/tool-office-generate').definition;
  const taskId = 'task_tool_shape';
  const result = await tool.handler(
    { files: [{ format: 'md', name: '形状.md', text: '内容' }] },
    { taskId, signal: null }
  );
  assert.equal(result.ok, true);
  assert.equal(result.prepared, true);
  assert.equal(result.fileCount, 1);
  const serialized = JSON.stringify(result);
  for (const forbidden of ['blobKey', 'sha256', 'office-files', 'downloadUrl', 'previewUrl']) {
    assert.equal(serialized.includes(forbidden), false, `工具结果不应包含 ${forbidden}`);
  }
});

test('同任务同规格复用同一组文件；不同规格 409 冲突', async () => {
  const tool = require('../server/tool-office-generate').definition;
  const taskId = 'task_tool_idempotent';
  const files = [{ format: 'csv', name: '幂等.csv', columns: ['a'], rows: [['1']] }];
  const first = await tool.handler({ files }, { taskId });
  const second = await tool.handler({ files }, { taskId });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(second.reused, true);
  assert.equal(second.groupKey, first.groupKey);

  const conflict = await tool.handler(
    { files: [{ format: 'csv', name: '幂等.csv', columns: ['a'], rows: [['2']] }] },
    { taskId }
  );
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'office_request_conflict');

  const groups = fs
    .readdirSync(blobStore.ROOT_DIR, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name === first.groupKey);
  assert.equal(groups.length, 1, '同一任务只应有一组文件');
});

test('取消信号在生成途中生效（office_cancelled）', async () => {
  const tool = require('../server/tool-office-generate').definition;
  const controller = new AbortController();
  controller.abort();
  const result = await tool.handler(
    { files: [{ format: 'md', name: '取消.md', text: '内容' }] },
    { taskId: 'task_tool_cancel', signal: controller.signal }
  );
  assert.equal(result.ok, false);
  assert.equal(result.code, 'office_cancelled');
  assert.equal(blobStore.readPrepared(blobStore.groupKeyFor('task_tool_cancel')), null);
});

// ---------------------------------------------------------------- 端到端

let e2eTaskId = null;
let e2eManifest = null;

test('真实派发 → 任务执行 → 清单提交：任务完成且只有一份 office.bundle.v1', async () => {
  const { taskId } = await dispatchTask('OFFICE_E2E 整理成会议纪要，再给我一份行动项表');
  const task = await waitForTask(taskId);
  assert.equal(task.status, 'completed', JSON.stringify(task.lastErrorCode));
  e2eTaskId = taskId;

  const refs = officeRefs(task);
  assert.equal(refs.length, 1, '一份清单承载全部文件');
  assert.ok(Number.isInteger(refs[0].version) && refs[0].version >= 1);
  assert.ok(
    task.result.artifacts.some(ref => ref.kind === 'message'),
    '既有 message 产物仍在（未改变提交协议）'
  );

  e2eManifest = officeService.manifestForTask(taskId);
  assert.equal(e2eManifest.files.length, 2);
});

test('列表接口：ready 状态 + 文件摘要 + 可预览标记', async () => {
  const res = await request('GET', `/agent-tasks/${e2eTaskId}/office-files`);
  assert.equal(res.status, 200);
  assert.equal(res.body.deliveryState, 'ready');
  assert.equal(res.body.fileCount, 2);
  assert.equal(res.body.status, 'completed');
  const names = res.body.files.map(file => file.name);
  assert.deepEqual(names, ['会议纪要.md', '行动项.csv']);
  assert.ok(res.body.files.every(file => file.previewable === true));
  const serialized = JSON.stringify(res.body);
  assert.equal(serialized.includes('blobKey'), false);
  assert.equal(serialized.includes('sha256'), false);
});

test('预览接口：md 纯文本、csv 结构化表格', async () => {
  const md = e2eManifest.files.find(file => file.format === 'md');
  const csv = e2eManifest.files.find(file => file.format === 'csv');

  const mdRes = await request(
    'GET',
    `/agent-tasks/${e2eTaskId}/office-files/${md.fileId}/preview`
  );
  assert.equal(mdRes.status, 200);
  assert.equal(mdRes.body.kind, 'text');
  assert.equal(mdRes.body.truncated, false);
  assert.ok(mdRes.body.text.includes('确认周五交付'));

  const csvRes = await request(
    'GET',
    `/agent-tasks/${e2eTaskId}/office-files/${csv.fileId}/preview`
  );
  assert.equal(csvRes.status, 200);
  assert.equal(csvRes.body.kind, 'table');
  assert.deepEqual(csvRes.body.columns, ['事项', '负责人']);
  assert.deepEqual(csvRes.body.rows[0], ['交付', '小王']);
  assert.equal(csvRes.body.truncated, false);
});

test('下载接口：字节与清单哈希一致，文件名/类型/长度正确', async () => {
  const csv = e2eManifest.files.find(file => file.format === 'csv');
  const res = await request(
    'GET',
    `/agent-tasks/${e2eTaskId}/office-files/${csv.fileId}/download`
  );
  assert.equal(res.status, 200);
  assert.equal(res.headers['content-type'], 'text/csv; charset=utf-8');
  assert.equal(Number(res.headers['content-length']), csv.sizeBytes);
  assert.ok(String(res.headers['content-disposition']).includes('filename*=UTF-8'));
  assert.equal(blobStore.sha256Hex(res.buffer), csv.sha256);
  assert.deepEqual([...res.buffer.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'CSV 应保留 BOM');
});

test('另存工作区：新建副本、原文件不变、重试幂等、同名异内容 409', async () => {
  const md = e2eManifest.files.find(file => file.format === 'md');
  // 另存不隐式建目录：用户在文件页先有「交付」文件夹，这里先建好。
  fs.mkdirSync(path.join(WORKSPACE, '交付'), { recursive: true });
  const url = `/agent-tasks/${e2eTaskId}/office-files/${md.fileId}/save-to-workspace`;

  const first = await request('POST', url, { directory: '交付', name: '纪要副本.md' });
  assert.equal(first.status, 201, JSON.stringify(first.body));
  const savedPath = path.join(WORKSPACE, first.body.path);
  assert.ok(fs.existsSync(savedPath));
  assert.equal(blobStore.sha256Hex(fs.readFileSync(savedPath)), md.sha256);

  // 修改副本不影响原件
  fs.writeFileSync(savedPath, '副本被改过', 'utf8');
  const download = await request(
    'GET',
    `/agent-tasks/${e2eTaskId}/office-files/${md.fileId}/download`
  );
  assert.equal(blobStore.sha256Hex(download.buffer), md.sha256, '原件必须不变');

  // 同名异内容：重试时目标已被改成别的字节 → 409，绝不覆盖
  const conflict = await request('POST', url, { directory: '交付', name: '纪要副本.md' });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, 'office_save_conflict');
  assert.equal(fs.readFileSync(savedPath, 'utf8'), '副本被改过');

  // 同名同内容：另存到另一个名字后重试 → 幂等返回同一副本
  const target = await request('POST', url, { directory: '交付', name: '幂等.md' });
  assert.equal(target.status, 201);
  const retry = await request('POST', url, { directory: '交付', name: '幂等.md' });
  assert.equal(retry.status, 200);
  assert.equal(retry.body.idempotent, true);
  assert.equal(retry.body.path, target.body.path);
});

test('跨任务 fileId 不能串用（A 的 fileId 在 B 下 404）', async () => {
  const { taskId: otherTask } = await dispatchTask('OFFICE_E2E 第二份交付');
  const other = await waitForTask(otherTask);
  assert.equal(other.status, 'completed');
  const otherManifest = officeService.manifestForTask(otherTask);
  const foreignFile = otherManifest.files[0].fileId;
  const ownFile = e2eManifest.files[0].fileId;

  assert.notEqual(foreignFile, ownFile);
  const cross = await request(
    'GET',
    `/agent-tasks/${e2eTaskId}/office-files/${foreignFile}/download`
  );
  assert.equal(cross.status, 404);
  assert.equal(cross.body.code, 'office_file_not_found');

  const missingTask = await request('GET', '/agent-tasks/task_not_exists/office-files');
  assert.equal(missingTask.status, 404);
  assert.equal(missingTask.body.code, 'task_not_found');
});

test('鉴权：无 Bearer 一律 401（文件 ID 不授予访问权）', async () => {
  const res = await request('GET', `/agent-tasks/${e2eTaskId}/office-files`, null, {
    auth: false,
  });
  assert.equal(res.status, 401);
});

test('预览截断：CSV 100 行 / 30 列上限，长文本 64 KiB 上限', async () => {
  const { taskId } = await dispatchTask('OFFICE_BIG 生成大表与长文');
  const task = await waitForTask(taskId);
  assert.equal(task.status, 'completed');
  const manifest = officeService.manifestForTask(taskId);
  const csv = manifest.files.find(file => file.format === 'csv');
  const md = manifest.files.find(file => file.format === 'md');

  const csvPreview = await request(
    'GET',
    `/agent-tasks/${taskId}/office-files/${csv.fileId}/preview`
  );
  assert.equal(csvPreview.status, 200);
  assert.equal(csvPreview.body.rows.length, 100);
  assert.equal(csvPreview.body.truncated, true);
  assert.ok(csvPreview.body.rowCount >= 100);

  const mdPreview = await request(
    'GET',
    `/agent-tasks/${taskId}/office-files/${md.fileId}/preview`
  );
  assert.equal(mdPreview.status, 200);
  assert.equal(mdPreview.body.truncated, true);
  assert.ok(Buffer.byteLength(mdPreview.body.text, 'utf8') <= 64 * 1024);
  assert.equal(mdPreview.body.text.includes('\uFFFD'), false, '不得劈开多字节字符');
});

test('任务失败：不提交清单，列表为空（文件准备不等于任务完成）', async () => {
  const { taskId } = await dispatchTask('OFFICE_FAIL 生成会失败的文件');
  const task = await waitForTask(taskId);
  assert.equal(task.status, 'failed');
  assert.equal(officeRefs(task).length, 0);

  const res = await request('GET', `/agent-tasks/${taskId}/office-files`);
  assert.equal(res.status, 200);
  assert.equal(res.body.deliveryState, 'empty');
  assert.equal(res.body.fileCount, 0);
});

test('取消任务：运行期取消后不交付文件', async () => {
  const { taskId } = await dispatchTask('OFFICE_HANG 取消测试');
  // 等任务真正进入运行（stub 挂住不返回），再取消。
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const current = tasks.getTask(taskId);
    if (current && current.status === 'running') break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  const cancelled = runtime.cancelTask(taskId);
  assert.ok(cancelled);
  const task = await waitForTask(taskId);
  assert.equal(task.status, 'cancelled');
  assert.equal(officeRefs(task).length, 0);
  const res = await request('GET', `/agent-tasks/${taskId}/office-files`);
  assert.equal(res.body.deliveryState, 'empty');
});

test('生成后失败（崩溃窗口）：文件已落盘但无引用，重试复用同一组不多生成', async () => {
  const { taskId } = await dispatchTask('OFFICE_FAIL_AFTER 生成之后模型失败');
  const task = await waitForTask(taskId);
  assert.equal(task.status, 'failed');
  assert.equal(officeRefs(task).length, 0, '任务没完成就不提交清单');

  const list = await request('GET', `/agent-tasks/${taskId}/office-files`);
  assert.equal(list.body.deliveryState, 'empty');

  // 文件组确实落盘了，只是没有被任何清单引用（审计可见，不自动删除）
  const groupKey = blobStore.groupKeyFor(taskId);
  const audit = officeService.audit({ referencedBlobKeys: [] });
  assert.ok(
    audit.unreferenced.some(item => item.groupKey === groupKey),
    '未提交的文件组应出现在审计里'
  );

  // 同任务重试：requestHash 相同 → 复用同一组文件，不产生第二份
  const tool = require('../server/tool-office-generate').definition;
  const files = JSON.parse(officeCall('E2E').function.arguments).files;
  const retry = await tool.handler({ files }, { taskId });
  assert.equal(retry.ok, true);
  assert.equal(retry.reused, true);
  const groups = fs
    .readdirSync(blobStore.ROOT_DIR, { withFileTypes: true })
    .filter(entry => entry.isDirectory() && entry.name === groupKey);
  assert.equal(groups.length, 1);
});

test('交付状态判定：empty / confirming / unavailable / ready', () => {
  const { deliveryStateOf } = officeRoutes;
  assert.equal(deliveryStateOf({ ref: null, artifact: null }), 'empty');
  assert.equal(
    deliveryStateOf({
      ref: { kind: officeService.KIND, id: 'a', version: 1 },
      artifact: { status: 'active', commit: 'pending-commit' },
    }),
    'confirming'
  );
  assert.equal(
    deliveryStateOf({
      ref: { kind: officeService.KIND, id: 'a', version: 1 },
      artifact: { status: 'active', commit: 'committed' },
    }),
    'ready'
  );
  assert.equal(
    deliveryStateOf({
      ref: { kind: officeService.KIND, id: 'a', version: 1 },
      artifact: { status: 'invalidated', commit: 'committed' },
    }),
    'unavailable'
  );
  assert.equal(
    deliveryStateOf({ ref: { kind: officeService.KIND, id: 'a', version: 1 }, artifact: null }),
    'unavailable'
  );
});

test('提交后字节缺失：列表 unavailable，下载 409 且不返回内容', async () => {
  const md = e2eManifest.files.find(file => file.format === 'md');
  const blobPath = blobStore.blobPath(md.blobKey);
  const backup = fs.readFileSync(blobPath);
  fs.rmSync(blobPath);
  try {
    const list = await request('GET', `/agent-tasks/${e2eTaskId}/office-files`);
    assert.equal(list.status, 200);
    assert.equal(list.body.deliveryState, 'unavailable');
    assert.equal(list.body.fileCount, 0);
    assert.ok(String(list.body.message).includes('不可用'));

    const download = await request(
      'GET',
      `/agent-tasks/${e2eTaskId}/office-files/${md.fileId}/download`
    );
    assert.equal(download.status, 409);
    assert.equal(download.body.code, 'office_files_unavailable');
    assert.equal(download.buffer.length > 0 && download.buffer.toString('utf8').includes('确认周五'), false);
  } finally {
    fs.writeFileSync(blobPath, backup);
  }
});


// ---------------------------------------------------------------- P1：交付契约

test('派发时声明的 expectedDeliverables 持久化到任务记录（不与 allowedTools 混同）', async () => {
  const { taskId } = await dispatchTask(
    'OFFICE_E2E 带交付契约的任务',
    ['office_generate'],
    ['office.bundle.v1']
  );
  const created = tasks.getTask(taskId);
  assert.deepEqual(created.expectedDeliverables, ['office.bundle.v1']);
  const finished = await waitForTask(taskId);
  assert.equal(finished.status, 'completed');
  assert.deepEqual(finished.expectedDeliverables, ['office.bundle.v1']);
  assert.equal(officeRefs(finished).length, 1);

  // 普通任务（无契约）不被影响
  const plain = await dispatchTask('OFFICE_SKIP 普通整理任务', null);
  assert.equal(plain.taskId && tasks.getTask(plain.taskId).expectedDeliverables, null);
});

test('P1 复现一：模型跳过 office_generate 只回复「已生成」→ 不得 completed', async () => {
  const { taskId } = await dispatchTask(
    'OFFICE_SKIP 只说不生成',
    ['office_generate'],
    ['office.bundle.v1']
  );
  const task = await waitForTask(taskId);
  assert.equal(task.status, 'failed', JSON.stringify({ code: task.lastErrorCode, result: task.result }));
  assert.equal(task.errorCode, 'office_delivery_missing');
  assert.equal(task.result.errorCode, 'office_delivery_missing');
  assert.equal(officeRefs(task).length, 0);
  const list = await request('GET', `/agent-tasks/${taskId}/office-files`);
  assert.equal(list.body.deliveryState, 'empty');
});

test('P1 复现二：工具参数错误后模型仍声称已生成 → 不得 completed', async () => {
  const { taskId } = await dispatchTask(
    'OFFICE_BADARGS 参数错误',
    ['office_generate'],
    ['office.bundle.v1']
  );
  const task = await waitForTask(taskId);
  assert.equal(task.status, 'failed', JSON.stringify({ code: task.lastErrorCode, result: task.result }));
  assert.equal(task.errorCode, 'office_delivery_missing');
  assert.equal(task.result.errorCode, 'office_delivery_missing');
  assert.equal(officeRefs(task).length, 0);
});

test('办公交付任务类型：契约由服务端注入，模型遗漏也不静默降级', async () => {
  // 模型只派发任务类型，不带 expectedDeliverables：契约仍然存在。
  const { taskId } = await dispatchTask(
    'OFFICE_E2E 请生成办公文件附件：会议纪要.md 和 行动项.csv',
    ['office_generate'],
    null,
    'office.file.generate'
  );
  const created = tasks.getTask(taskId);
  assert.equal(created.taskType, 'office.file.generate');
  assert.deepEqual(created.expectedDeliverables, ['office.bundle.v1']);
  const finished = await waitForTask(taskId);
  assert.equal(finished.status, 'completed', JSON.stringify(finished.errorCode));
  assert.deepEqual(finished.expectedDeliverables, ['office.bundle.v1']);
  assert.equal(officeRefs(finished).length, 1);
});

test('办公交付任务类型：错误填写契约被显式拒绝（不静默改写）', () => {
  const checked = dispatchTool.validate({
    botId: 'executor',
    taskType: 'office.file.generate',
    goal: 'x',
    expectedDeliverables: ['memory'],
  });
  assert.equal(checked.ok, false);
  assert.ok(checked.error.includes('服务端固定'));
});

test('普通任务即使 allowedTools 含 office_generate，没有交付契约也能正常完成', async () => {
  const { taskId } = await dispatchTask('OFFICE_SKIP 普通任务：只整理文字', ['office_generate'], null);
  const task = await waitForTask(taskId);
  assert.equal(task.status, 'completed');
  assert.equal(officeRefs(task).length, 0);
  assert.equal(task.result && typeof task.result.summary, 'string');
});

test('开关关闭时不推荐办公工具，且拒绝声明办公交付契约', () => {
  const script = [
    "process.env.BLUEBIRD_OFFICE_TOOLS = '';",
    `const tool = require(${JSON.stringify(path.join(ROOT, 'server/tool-dispatch-bot.js'))}).definition;`,
    `const office = require(${JSON.stringify(path.join(ROOT, 'server/tool-office-generate.js'))});`,

    "console.log(JSON.stringify({ prompt: tool.description, schema: JSON.stringify(tool.parameters), declared: tool.validate({ botId: 'executor', taskType: 'action.execute', goal: 'x', expectedDeliverables: ['office.bundle.v1'] }), registered: office.isEnabled() }));",
  ].join('');
  const child = spawnSync(process.execPath, ['-e', script], {
    env: { ...process.env, BLUEBIRD_OFFICE_TOOLS: '', BLUEBIRD_DATA_DIR: TMP },
    encoding: 'utf8',
  });
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout.trim().split('\n').pop());
  assert.equal(result.prompt.includes('office_generate'), false);
  assert.equal(result.schema.includes('office_generate'), false);
  assert.equal(result.registered, false);
  assert.equal(result.declared.ok, false);
  assert.ok(result.declared.error.includes('未启用'));
});
