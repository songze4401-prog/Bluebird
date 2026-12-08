/**
 * ② 请求清单级授权回归。
 *
 * 口径：
 *  a) 纯函数：无清单放行；写类命中/越界；move 的 from+to 都要命中；
 *  b) 纯函数：命令命中/越界，args 不参与判定（仍由工具层逐项校验）；
 *  c) 审批执行把任务声明的 writePaths 冻结成 writeApprovalPaths；
 *  d) 运行层：清单内路径放行，清单外路径 → write_plan_exceeded；
 *  e) 运行层：清单内命令放行，清单外命令 → exec_plan_exceeded。
 *
 * 只用临时数据目录，不碰真实 server/data。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-approval-plan-'));
const DATA_DIR = path.join(TMP, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

process.env.BLUEBIRD_DATA_DIR = DATA_DIR;
process.env.BLUEBIRD_WORKSPACE_DIR = path.join(DATA_DIR, 'workspace');
process.env.BLUEBIRD_WORKSPACE_TOOLS = '1';
process.env.BLUEBIRD_WORKSPACE_AUTO_CONFIRM = '0';
process.env.BLUEBIRD_WORKSPACE_EXEC_ALLOW = 'node';
process.env.BLUEBIRD_AGENT_TOOLS = '1';
process.env.BLUEBIRD_MONITORING = '0';

const tasks = require('../server/agents/tasks');
const approvals = require('../server/agents/approvals');
const sessions = require('../server/agents/sessions');
const runtime = require('../server/agents/runtime');
const agentRuntime = require('../server/agent-runtime');
const { planAllowsToolCall } = require('../server/agents/workspace-approval-plan');

const WS_ROOT = process.env.BLUEBIRD_WORKSPACE_DIR;

function sideEffectStub() {
  return {
    splitOverride: args => ({ args, override: null }),
    before: () => ({ mode: 'execute' }),
    after: () => {},
  };
}

function callTool(name, args, writeAuthorization) {
  return agentRuntime.executeToolCall(name, args, {
    sessionId: 's-plan',
    userText: '按清单执行',
    cache: new Map(),
    sideEffect: sideEffectStub(),
    policy: { tools: { allowedTools: [name] } },
    authorizer: () => ({ ok: true }),
    writeAuthorization,
  });
}

test.after(() => {
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch (_) {
    // 临时目录清理失败不影响结论
  }
});

test('a. 写类清单：无清单放行，命中放行，越界拒绝，move 双路径都要命中', () => {
  assert.equal(planAllowsToolCall(null, 'workspace_write', { path: 'a.md' }).ok, true);
  assert.equal(planAllowsToolCall({ paths: [], commands: [] }, 'workspace_write', { path: 'a.md' }).ok, true);

  const plan = { paths: ['notes/a.md', 'notes/b.md'] };
  assert.equal(planAllowsToolCall(plan, 'workspace_write', { path: 'notes/a.md' }).ok, true);
  assert.equal(planAllowsToolCall(plan, 'workspace_edit', { path: './notes/b.md' }).ok, true);

  const outside = planAllowsToolCall(plan, 'workspace_write', { path: 'notes/c.md' });
  assert.equal(outside.ok, false);
  assert.equal(outside.code, 'write_plan_exceeded');

  // move：from 与 to 都必须命中。
  assert.equal(
    planAllowsToolCall({ paths: ['notes/a.md', 'notes/c.md'] }, 'workspace_move', {
      from: 'notes/a.md',
      to: 'notes/c.md',
    }).ok,
    true
  );
  const moveOutside = planAllowsToolCall({ paths: ['notes/a.md'] }, 'workspace_move', {
    from: 'notes/a.md',
    to: 'notes/c.md',
  });
  assert.equal(moveOutside.code, 'write_plan_exceeded');

  // 没有路径参数的写调用在有限清单下必须拒绝（不能靠缺参数绕过）。
  assert.equal(planAllowsToolCall(plan, 'workspace_write', {}).code, 'write_plan_exceeded');
  // 非工作区写工具不受清单影响。
  assert.equal(planAllowsToolCall(plan, 'workspace_read', { path: 'x.md' }).ok, true);
});

test('b. 命令清单：命中放行，越界拒绝，args 不参与判定', () => {
  const plan = { paths: [], commands: ['node'] };
  assert.equal(planAllowsToolCall(plan, 'workspace_exec', { command: 'node', args: ['-v'] }).ok, true);
  const denied = planAllowsToolCall(plan, 'workspace_exec', { command: 'npm', args: ['test'] });
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'exec_plan_exceeded');
  // 空清单 = 未声明 → 维持工具级授权。
  assert.equal(planAllowsToolCall({ commands: [] }, 'workspace_exec', { command: 'npm' }).ok, true);
});

test('c. 审批执行把 writePaths 冻结成 writeApprovalPaths', async () => {
  const session = sessions.createSession('executor', { title: 'plan-test', scope: 'worker' });
  const task = tasks.createTask({
    agentId: 'executor',
    workerSessionId: session.id,
    taskType: 'workspace.file',
    goal: '修改工作区文件 notes/a.md',
    allowedTools: ['workspace_write'],
    writePaths: ['notes/a.md'],
    deadlineMs: 60000,
  });
  assert.deepEqual(tasks.getTask(task.taskId).writePaths, ['notes/a.md']);

  const approval = approvals.createApproval({
    botId: 'executor',
    operation: 'workspace.write',
    payload: {
      producerTaskId: task.taskId,
      taskType: 'workspace.file',
      maxBytes: 1024,
      writePaths: ['notes/a.md'],
    },
    taskId: task.taskId,
    sessionId: task.sessionId,
    requestedBy: 'agent',
  });

  const originalRunTask = runtime.runTask;
  runtime.runTask = async () => {};
  try {
    approvals.approve(approval.approvalId);
    await approvals.execute(approval.approvalId);
    await new Promise(resolve => setImmediate(resolve));
    const after = tasks.getTask(task.taskId);
    assert.deepEqual(after.writeApprovalPaths, ['notes/a.md'], '审批必须冻结路径清单');
    assert.equal(after.writeApprovalCommands, null);
  } finally {
    runtime.runTask = originalRunTask;
  }
});

test('d. 运行层：清单内路径放行，清单外路径拒绝', async () => {
  const auth = {
    approved: true,
    taskId: 'task_plan',
    tools: ['workspace_write', 'workspace_edit'],
    paths: ['notes/a.md'],
    commands: null,
    scope: { taskId: 'task_plan', maxBytes: 4096 },
  };

  const allowed = await callTool(
    'workspace_write',
    { path: 'notes/a.md', mode: 'create', content: 'ok' },
    auth
  );
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(fs.readFileSync(path.join(WS_ROOT, 'notes/a.md'), 'utf8'), 'ok');

  const denied = await callTool(
    'workspace_write',
    { path: 'notes/b.md', mode: 'create', content: 'no' },
    auth
  );
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'write_plan_exceeded');
  assert.equal(fs.existsSync(path.join(WS_ROOT, 'notes/b.md')), false, '清单外不得落盘');
});

test('e. 运行层：清单内命令放行，清单外命令拒绝', async () => {
  const auth = {
    approved: true,
    taskId: 'task_plan',
    tools: ['workspace_exec'],
    paths: null,
    commands: ['node'],
    scope: { taskId: 'task_plan', maxBytes: null },
  };

  const allowed = await callTool('workspace_exec', { command: 'node', args: ['-e', 'console.log(1)'] }, auth);
  assert.equal(allowed.ok, true, JSON.stringify(allowed));

  const denied = await callTool('workspace_exec', { command: 'npm', args: ['--version'] }, auth);
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'exec_plan_exceeded');
});
