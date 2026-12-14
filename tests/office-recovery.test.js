/* global require, process, Buffer, __dirname */
/**
 * 阶段 5B：真实进程恢复验证。
 *
 * 用两个**独立子进程**分别模拟两个崩溃窗口，写完后立刻 process.exit：
 *   A. 文件已准备、清单尚未进入任务结果；
 *   B. 任务结果与产物引用已写入，产物还停在 pending-commit（未 confirmRefs）。
 *
 * 父进程（= 重启后的服务）只调用现有恢复入口 runtime.initializeTaskQueue()，
 * 不手工补确认、不重写状态。验证：
 *   - 未确认产物在恢复前不能下载；
 *   - 恢复后清单引用收敛为 committed，字节可下载且哈希一致；
 *   - 重复恢复不产生重复产物/重复文件组；
 *   - 无引用的文件组保持不可见（只审计，不自动删除）。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawnSync } = require('child_process');
const test = require('node:test');
const assert = require('node:assert');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-office-recovery-'));
process.env.BLUEBIRD_DATA_DIR = TMP;
process.env.BLUEBIRD_WORKSPACE_DIR = path.join(TMP, 'workspace');
process.env.DEEPSEEK_API_KEY = '';
process.env.BLUEBIRD_MONITORING = '0';
process.env.BLUEBIRD_OFFICE_TOOLS = '1';
process.env.BLUEBIRD_AGENT_TOOLS = '';

const express = require('express');
const officeRoutes = require('../server/routes/office-files');
const tasks = require('../server/agents/tasks');
const artifactStore = require('../server/agents/artifact-store');
const runtime = require('../server/agents/runtime');
const officeService = require('../server/office/service');
const blobStore = require('../server/office/blob-store');

const CHILD = path.join(__dirname, 'helpers', 'office-crash-child.js');
const auth = (req, res, next) => next();
const files = [
  { format: 'md', name: '恢复验证.md', text: '# 恢复验证\n确认文件随任务一起恢复。\n' },
  {
    format: 'csv',
    name: '恢复行动项.csv',
    columns: ['事项', '状态'],
    rows: [['备份', '已验证']],
  },
];

let apiServer;
let apiBase;
let prepared;
let unconfirmed;

function runChild(mode) {
  const result = spawnSync(process.execPath, [CHILD, TMP, mode], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30000,
  });
  assert.equal(result.status, 0, `${mode} 子进程失败: ${result.stderr}`);
  return JSON.parse(fs.readFileSync(path.join(TMP, `child-${mode}.json`), 'utf8'));
}

function request(method, urlPath, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = http.request(
      `${apiBase}${urlPath}`,
      {
        method,
        headers: payload
          ? { 'Content-Type': 'application/json', 'Content-Length': String(payload.length) }
          : {},
      },
      res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          let parsed = null;
          try {
            parsed = JSON.parse(buffer.toString('utf8'));
          } catch (_) {
            /* binary */
          }
          resolve({ status: res.statusCode, body: parsed, buffer });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function officeArtifactCount() {
  return artifactStore.all().filter(item => item && item.kind === officeService.KIND).length;
}

function groupCount() {
  try {
    return fs
      .readdirSync(blobStore.ROOT_DIR, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name.startsWith('grp_')).length;
  } catch (_) {
    return 0;
  }
}

test.before(() => {
  // 两个独立子进程：磁盘状态停在崩溃那一刻，进程都已退出。
  prepared = runChild('prepared');
  unconfirmed = runChild('unconfirmed');

  const app = express();
  app.use(express.json());
  app.use(officeRoutes.createOfficeFilesRouter({ requireAuth: auth }));
  apiServer = http.createServer(app);
});

test.before(async () => {
  await new Promise(resolve => apiServer.listen(0, '127.0.0.1', resolve));
  apiBase = `http://127.0.0.1:${apiServer.address().port}`;
});

test.after(async () => {
  if (apiServer) await new Promise(resolve => apiServer.close(resolve));
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch (_) {
    /* ignore */
  }
});

test('子进程确实停在两个崩溃窗口（产物 pending-commit / 文件组无引用）', () => {
  assert.equal(prepared.mode, 'prepared');
  assert.equal(unconfirmed.mode, 'unconfirmed');
  assert.equal(unconfirmed.artifactCommit, 'pending-commit');

  const taskA = tasks.getTask(prepared.taskId);
  const taskB = tasks.getTask(unconfirmed.taskId);
  assert.equal(taskA.status, 'failed');
  assert.equal(taskB.status, 'completed');
  assert.equal(
    (taskB.result.artifacts || []).filter(ref => ref.kind === officeService.KIND).length,
    1
  );
  assert.equal((taskA.result.artifacts || []).length, 0);
});

test('崩溃窗口 A：文件已准备但任务无引用，列表为空且字节未被授权下载', async () => {
  const list = await request('GET', `/agent-tasks/${prepared.taskId}/office-files`);
  assert.equal(list.status, 200);
  assert.equal(list.body.deliveryState, 'empty');
  assert.equal(list.body.fileCount, 0);

  const fileId = prepared.fileIds[0];
  const download = await request(
    'GET',
    `/agent-tasks/${prepared.taskId}/office-files/${fileId}/download`
  );
  // 没有已提交清单引用 → 409（文件确认中/不可用口径），不是 200，也不返回字节。
  assert.equal(download.status, 409);
  assert.equal(download.body.code, 'office_files_empty');
  assert.equal(download.buffer.length > 0 && download.buffer.toString('utf8').includes('恢复验证'), false);

  const audit = officeService.audit({ referencedBlobKeys: [] });
  assert.ok(
    audit.unreferenced.some(item => item.groupKey === prepared.groupKey),
    '无引用文件组应出现在审计里'
  );
});

test('崩溃窗口 B 恢复前：未确认产物显示「文件确认中」，下载 409 且不返回内容', async () => {
  // 重启后的进程从磁盘读到的事实：任务已 completed，产物仍 pending-commit。
  assert.equal(artifactStore.get(unconfirmed.artifactId).commit, 'pending-commit');
  const list = await request('GET', `/agent-tasks/${unconfirmed.taskId}/office-files`);
  assert.equal(list.status, 200);
  assert.equal(list.body.deliveryState, 'confirming');
  assert.ok(String(list.body.message).includes('确认中'));

  const fileId = unconfirmed.fileIds[0];
  const download = await request(
    'GET',
    `/agent-tasks/${unconfirmed.taskId}/office-files/${fileId}/download`
  );
  assert.equal(download.status, 409);
  assert.equal(download.body.code, 'office_files_confirming');
  assert.equal(download.buffer.length > 0 && download.buffer.toString('utf8').includes('恢复验证'), false);
});

test('重启执行现有恢复流程：pending-commit 收敛为 committed，清单与字节可领取', async () => {
  runtime.initializeTaskQueue();

  const stored = artifactStore.get(unconfirmed.artifactId);
  assert.equal(stored.commit, 'committed');

  const list = await request('GET', `/agent-tasks/${unconfirmed.taskId}/office-files`);
  assert.equal(list.status, 200);
  assert.equal(list.body.deliveryState, 'ready');
  assert.equal(list.body.fileCount, 2);

  for (const fileId of unconfirmed.fileIds) {
    const download = await request(
      'GET',
      `/agent-tasks/${unconfirmed.taskId}/office-files/${fileId}/download`
    );
    assert.equal(download.status, 200);
  }
  const manifest = officeService.manifestForTask(unconfirmed.taskId);
  const md = manifest.files.find(file => file.format === 'md');
  const download = await request(
    'GET',
    `/agent-tasks/${unconfirmed.taskId}/office-files/${md.fileId}/download`
  );
  assert.equal(blobStore.sha256Hex(download.buffer), md.sha256);
});

test('重复恢复不产生重复文件或重复结果', async () => {
  const artifactsBefore = officeArtifactCount();
  const groupsBefore = groupCount();
  const refsBefore = (tasks.getTask(unconfirmed.taskId).result.artifacts || []).filter(
    ref => ref.kind === officeService.KIND
  ).length;

  runtime.initializeTaskQueue();
  runtime.initializeTaskQueue();

  assert.equal(officeArtifactCount(), artifactsBefore);
  assert.equal(groupCount(), groupsBefore);
  assert.equal(
    (tasks.getTask(unconfirmed.taskId).result.artifacts || []).filter(
      ref => ref.kind === officeService.KIND
    ).length,
    refsBefore
  );

  const list = await request('GET', `/agent-tasks/${unconfirmed.taskId}/office-files`);
  assert.equal(list.body.fileCount, 2);
});

test('崩溃窗口 A 重试：复用同一组文件，不重复生成', async () => {
  const before = groupCount();
  const retry = await officeService.prepareBundle({ taskId: prepared.taskId, spec: { files } });
  assert.equal(retry.reused, true);
  assert.equal(retry.groupKey, prepared.groupKey);
  assert.equal(groupCount(), before);

  const list = await request('GET', `/agent-tasks/${prepared.taskId}/office-files`);
  assert.equal(list.body.deliveryState, 'empty', '无引用的文件组不授权下载');
});
