/**
 * P2 工作区命令执行工具回归（代码工作区 C 方案 §5.6）。
 *
 * 口径：
 *  a) 默认不注册：未设 BLUEBIRD_WORKSPACE_EXEC_ALLOW 时注册面没有 workspace_exec；
 *  b) 白名单：设置后注册，非白名单命令一律 workspace_exec_not_allowed；
 *  c) 参数拒绝：绝对路径 / `..` / 空字节 → workspace_exec_arg_denied；
 *  d) cwd 锁根：`..` → workspace_path_outside；指向文件 → workspace_not_a_directory；
 *  e) 快乐路径：node -e 输出可读、exitCode=0；
 *  f) 非零退出码不算工具失败；
 *  g) 超时杀进程树，返回结构化 workspace_exec_timeout；
 *  h) 大输出截断（头 6KB + 尾 2KB），stdout 不被打满；
 *  i) 环境变量清洗：子进程拿不到 BLUEBIRD_* / DEEPSEEK_API_KEY / BLUEBIRD_API_TOKEN；
 *  j) 无 shell：`;`、`&&`、`>` 原样作为参数传给子进程，不被 shell 解释；
 *  k) 主聊 pending：只建记录不启动进程，confirm 后才执行，reject 不执行；
 *  l) 任务侧未授权 → confirmation_required，不启动进程；
 *  m) 任务侧授权（tools:['workspace_exec']）→ 执行；
 *  n) 监控：事件只含命令名/相对路径/字节数，不含 stdout。
 *
 * 测试只用临时目录（BLUEBIRD_DATA_DIR 指向 mkdtemp），不碰真实 server/data。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const express = require('express');
const test = require('node:test');
const assert = require('node:assert');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-workspace-exec-'));
const DATA_DIR = path.join(TMP, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

// ---- 环境隔离（必须在 require 任何服务端模块之前） ----
process.env.BLUEBIRD_DATA_DIR = DATA_DIR;
process.env.BLUEBIRD_WORKSPACE_DIR = path.join(DATA_DIR, 'workspace');
process.env.BLUEBIRD_WORKSPACE_TOOLS = '1';
process.env.BLUEBIRD_WORKSPACE_AUTO_CONFIRM = '0';
process.env.BLUEBIRD_WORKSPACE_EXEC_ALLOW = 'node';
process.env.BLUEBIRD_AGENT_TOOLS = '1';
process.env.BLUEBIRD_MONITORING = '1';
process.env.DEEPSEEK_API_KEY = 'sk-should-not-leak';
process.env.BLUEBIRD_API_TOKEN = 'token-should-not-leak';

const toolWorkspace = require('../server/tool-workspace');
const workspaceExec = require('../server/tool-workspace-exec');
const agentRuntime = require('../server/agent-runtime');
const workspacePending = require('../server/workspace-pending');
const monitoring = require('../server/monitoring');
const { getInstanceUserId } = require('../server/user-scope');
const { createMemoryRouter } = require('../server/routes/memory');

monitoring.initMonitoring({ dataDir: path.join(TMP, 'monitoring') });

const WS_ROOT = toolWorkspace.WORKSPACE_ROOT;

function wsPath(rel) {
  return path.join(WS_ROOT, rel);
}

/** 直接走执行体（绕过 validate / 注册面），用于覆盖执行期校验。 */
function exec(args) {
  return workspaceExec.executeConfirmedExec({ command: 'node', args: [], cwd: '.', ...args });
}

function readEvents() {
  return monitoring
    .getEvents({ from: 0, to: Date.now(), limit: 2000 })
    .items.filter(item => item.event_name === 'workspace.op.completed');
}

/** 运行层的副作用账本桩：任务侧调用必须带这个形状（同 agent-write-approval 测试）。 */
function sideEffectStub() {
  return {
    splitOverride: args => ({ args, override: null }),
    before: () => ({ mode: 'execute' }),
    after: () => {},
  };
}

// ---- 轻量 HTTP：挂 memory 路由的 confirm/reject（与 ops 测试同口径） ----
const receiptSink = [];
const summarizedResults = [];
const app = express();
app.use(express.json());
app.use(
  createMemoryRouter({
    requireAuth: (_req, _res, next) => next(),
    resolveUserId: () => getInstanceUserId(),
    auditAction: () => {},
    clearGuardError: () => ({ ok: true }),
    // 确认真实执行后必须把回执写回会话；这里用内存桩验证注入路径。
    appendSessionMessages: (sessionId, messages) => {
      receiptSink.push({ sessionId, messages });
      return messages;
    },
    getSessionMessages: () => [],
    summarizeWorkspaceResult: async ({ record, result }) => {
      summarizedResults.push({
        op: record.op,
        summaryInput: workspacePending.buildConfirmSummaryInput(result),
      });
      return '命令已完成，操作结果已整理。';
    },
  })
);

let httpServer = null;
let BASE = '';

async function req(route, options = {}) {
  const { method = 'GET', body } = options;
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${BASE}${route}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (_) {
    /* 非 JSON 响应 */
  }
  return { status: res.status, json, text };
}

test.before(async () => {
  await new Promise(resolve => {
    httpServer = app.listen(0, '127.0.0.1', resolve);
  });
  BASE = `http://127.0.0.1:${httpServer.address().port}`;
});

test.after(async () => {
  try {
    if (httpServer && typeof httpServer.closeAllConnections === 'function') {
      httpServer.closeAllConnections();
    }
  } catch (_) {
    // 忽略关闭异常
  }
  await new Promise(resolve => (httpServer ? httpServer.close(resolve) : resolve()));
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch (_) {
    // 临时目录清理失败不影响结论
  }
});

test('a. 默认不注册：未设 BLUEBIRD_WORKSPACE_EXEC_ALLOW 时没有 workspace_exec', () => {
  const runtimePath = JSON.stringify(path.join(__dirname, '..', 'server', 'agent-runtime.js'));
  const outPath = path.join(TMP, 'exec-registered.json');
  const script = `
    process.env.BLUEBIRD_DATA_DIR = process.env.CHILD_TMP;
    process.env.BLUEBIRD_WORKSPACE_TOOLS = '1';
    process.env.BLUEBIRD_MONITORING = '0';
    process.env.BLUEBIRD_AGENT_TOOLS = '1';
    const fs = require('fs');
    const rt = require(${runtimePath});
    const names = rt.listToolMetadata().map(item => item.name);
    fs.writeFileSync(process.env.CHILD_OUT, JSON.stringify(names.filter(n => n.startsWith('workspace_'))));
  `;
  const baseEnv = { ...process.env, CHILD_TMP: path.join(TMP, 'child-env'), CHILD_OUT: outPath };
  delete baseEnv.BLUEBIRD_WORKSPACE_EXEC_ALLOW;
  execFileSync(process.execPath, ['-e', script], { env: baseEnv, encoding: 'utf8' });
  const off = JSON.parse(fs.readFileSync(outPath, 'utf8'));
  assert.equal(off.includes('workspace_exec'), false, '未设白名单时不得注册 workspace_exec');
  assert.ok(off.includes('workspace_edit'), '其余工作区工具仍应注册');
});

test('b. 白名单：设置后注册，非白名单命令被拒', async () => {
  const metadata = agentRuntime.listToolMetadata();
  const meta = metadata.find(item => item.name === 'workspace_exec');
  assert.ok(meta, '设置白名单后必须注册 workspace_exec');
  assert.equal(meta.readOnly, false);
  assert.equal(meta.risk, 'high_risk');

  const denied = await exec({ command: 'python', args: ['-c', 'print(1)'] });
  assert.equal(denied.code, 'workspace_exec_not_allowed');
});

test('c. 参数拒绝：绝对路径 / .. / 空字节', async () => {
  const absolute = await exec({ args: ['/etc/passwd'] });
  assert.equal(absolute.code, 'workspace_exec_arg_denied');

  const parent = await exec({ args: ['../x'] });
  assert.equal(parent.code, 'workspace_exec_arg_denied');

  const nul = await exec({ args: ['a\0b'] });
  assert.equal(nul.code, 'workspace_exec_arg_denied');
});

test('d. cwd 锁根：.. 越界与指向文件都被拒', async () => {
  const outside = await exec({ args: ['-e', 'console.log(1)'], cwd: '..' });
  assert.equal(outside.code, 'workspace_path_outside');

  fs.writeFileSync(wsPath('not-a-dir.md'), 'x');
  const notDir = await exec({ args: ['-e', 'console.log(1)'], cwd: 'not-a-dir.md' });
  assert.equal(notDir.code, 'workspace_not_a_directory');
});

test('e. 快乐路径：node -e 输出可读、退出码 0', async () => {
  const result = await exec({ args: ['-e', 'console.log(1)'] });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout.trim(), '1');
  assert.equal(result.truncated, false);
});

test('f. 非零退出码不算工具失败', async () => {
  const result = await exec({ args: ['-e', 'process.exit(3)'] });
  assert.equal(result.ok, true);
  assert.equal(result.exitCode, 3);
});

test('g. 超时杀进程树：返回 workspace_exec_timeout 且不拖满超时', async () => {
  const startedAt = Date.now();
  const result = await exec({ args: ['-e', 'setTimeout(()=>{}, 10000)'], timeoutMs: 1000 });
  const elapsed = Date.now() - startedAt;
  assert.equal(result.code, 'workspace_exec_timeout');
  assert.ok(elapsed < 5000, `超时必须在 5s 内返回，实际 ${elapsed}ms`);
});

test('h. 大输出截断：truncated 且长度受限', async () => {
  const result = await exec({ args: ['-e', "process.stdout.write('x'.repeat(200000))"] });
  assert.equal(result.ok, true);
  assert.equal(result.truncated, true);
  assert.ok(result.stdout.length < 9000, `截断后长度应远小于 200KB，实际 ${result.stdout.length}`);
  assert.ok(result.stdout.includes('已截断'), '必须带截断提示');
});

test('i. 环境变量清洗：子进程拿不到密钥类变量', async () => {
  const result = await exec({ args: ['-e', 'console.log(JSON.stringify(process.env))'] });
  assert.equal(result.ok, true);
  assert.equal(result.stdout.includes('BLUEBIRD_'), false, '不得继承任何 BLUEBIRD_*');
  assert.equal(result.stdout.includes('DEEPSEEK_API_KEY'), false);
  assert.equal(result.stdout.includes('token-should-not-leak'), false);
  assert.ok(result.stdout.includes('production'), '必须强制 NODE_ENV=production');
});

test('j. 无 shell：; && > 原样作为参数传给子进程', async () => {
  const result = await exec({
    args: ['-e', 'console.log(process.argv.slice(1).join("|"))', 'a;b', 'c&&d', 'e>f'],
  });
  assert.equal(result.ok, true);
  assert.equal(result.stdout.trim(), 'a;b|c&&d|e>f');
});

test('k. 主聊 pending：只建记录不启动进程，confirm 后执行，reject 不执行', async () => {
  const pending = await agentRuntime.executeToolCall(
    'workspace_exec',
    { command: 'node', args: ['-e', "require('fs').writeFileSync('marker-k.txt','ok')"] },
    { cache: new Map(), sessionId: 'sess-exec', userText: '跑一下' }
  );
  assert.equal(pending.pending, true, JSON.stringify(pending));
  assert.equal(pending.op, 'exec');
  assert.equal(fs.existsSync(wsPath('marker-k.txt')), false, '建 pending 不得启动进程');

  const confirmed = await req(`/workspace/pending/${pending.confirmationId}/confirm`, {
    method: 'POST',
    body: { sessionId: 'sess-exec' },
  });
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.equal(confirmed.json.op, 'exec');
  assert.equal(fs.existsSync(wsPath('marker-k.txt')), true, 'confirm 后必须真的执行');
  assert.ok(confirmed.json.receipt, '确认响应必须带会话回执');
  assert.match(confirmed.json.receipt.id, /^workspace-result-wsw_/);
  assert.equal(confirmed.json.receipt.content, '命令已完成，操作结果已整理。');
  assert.doesNotMatch(confirmed.json.receipt.content, /退出码|marker-k|require\('fs'\)/);
  assert.deepEqual(summarizedResults.at(-1), { op: 'exec', summaryInput: { success: true } });
  const privacySentinel = workspacePending.buildConfirmSummaryInput({
    ok: false,
    path: '/private/workspace/secret.txt',
    stdout: 'private-output-sentinel@example.test',
    stderr: 'private-error-sentinel',
  });
  assert.deepEqual(privacySentinel, { success: false });
  assert.doesNotMatch(JSON.stringify(privacySentinel), /private|secret\.txt/);
  assert.ok(
    receiptSink.some(entry =>
      entry.messages.some(message => message.id === confirmed.json.receipt.id)
    ),
    '回执必须写入会话（本轮注入桩）'
  );

  const rejectedPending = await agentRuntime.executeToolCall(
    'workspace_exec',
    { command: 'node', args: ['-e', "require('fs').writeFileSync('marker-reject.txt','ok')"] },
    { cache: new Map(), sessionId: 'sess-exec', userText: '再跑一下' }
  );
  const rejected = await req(`/workspace/pending/${rejectedPending.confirmationId}/reject`, {
    method: 'POST',
    body: { sessionId: 'sess-exec' },
  });
  assert.equal(rejected.status, 200, rejected.text);
  assert.equal(fs.existsSync(wsPath('marker-reject.txt')), false, 'reject 后不得执行');
  assert.ok(rejected.json.receipt, '取消也要写回执，避免模型下一轮自动重试');
  assert.match(rejected.json.receipt.id, /^workspace-cancel-wsw_/);
  assert.equal(rejected.json.receipt.content, '操作已取消，没有执行。');
});

test('l. 任务侧未授权：confirmation_required 且不启动进程', async () => {
  const result = await agentRuntime.executeToolCall(
    'workspace_exec',
    { command: 'node', args: ['-e', "require('fs').writeFileSync('marker-l.txt','ok')"] },
    {
      cache: new Map(),
      sessionId: 'task-sess',
      userText: '任务内执行命令',
      sideEffect: sideEffectStub(),
      policy: { tools: { allowedTools: ['workspace_exec'] } },
      authorizer: () => ({ ok: true }),
    }
  );
  assert.equal(result.code, 'confirmation_required');
  assert.equal(fs.existsSync(wsPath('marker-l.txt')), false, '未授权不得启动进程');
});

test('m. 任务侧授权：writeAuthorization.tools 含 workspace_exec 时执行', async () => {
  const result = await agentRuntime.executeToolCall(
    'workspace_exec',
    { command: 'node', args: ['-e', "require('fs').writeFileSync('marker-m.txt','ok')"] },
    {
      cache: new Map(),
      sessionId: 'task-sess',
      userText: '任务内执行命令',
      sideEffect: sideEffectStub(),
      policy: { tools: { allowedTools: ['workspace_exec'] } },
      authorizer: () => ({ ok: true }),
      writeAuthorization: { approved: true, taskId: 'task_p2', tools: ['workspace_exec'] },
    }
  );
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(fs.existsSync(wsPath('marker-m.txt')), true);
});

test('n. 监控：只记命令名与字节数，不含 stdout', async () => {
  const secret = '监控机密输出甲乙丙';
  await exec({ args: ['-e', `console.log('${secret}')`] });

  const events = readEvents().filter(item => item.attributes && item.attributes.tool === 'workspace_exec');
  assert.ok(events.length > 0, '必须记录 workspace_exec 事件');
  assert.ok(events.some(item => item.attributes.mode === 'node'), 'mode 必须是命令名');
  const dump = JSON.stringify(events);
  assert.equal(dump.includes(secret), false, '事件流不得包含 stdout 内容');
});
