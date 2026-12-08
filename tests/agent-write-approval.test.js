/**
 * W3 委派写入的任务级授权测试。
 *
 * 用临时数据目录，不触碰真实 server/data；runtime.runTask 在审批执行测试里
 * 被替换为记录器，避免真的调用模型。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-w3-'));
process.env.BLUEBIRD_DATA_DIR = dataDir;
process.env.BLUEBIRD_WORKSPACE_DIR = path.join(dataDir, 'workspace');
process.env.BLUEBIRD_WORKSPACE_TOOLS = '1';
process.env.BLUEBIRD_AGENT_TOOLS = '1';
process.env.BLUEBIRD_CLAIM_GUARD = '0';
// W3 审批闸门口径：自动确认关闭，委派写入才走人工审批。
process.env.BLUEBIRD_WORKSPACE_AUTO_CONFIRM = '0';
// P2：命令执行工具默认不注册，这里显式开白名单（只放 node），
// 用于验证「未授权 → confirmation_required / 授权后执行」。
process.env.BLUEBIRD_WORKSPACE_EXEC_ALLOW = 'node';
fs.mkdirSync(process.env.BLUEBIRD_WORKSPACE_DIR, { recursive: true });

const tasks = require('../server/agents/tasks');
const approvals = require('../server/agents/approvals');
const sessions = require('../server/agents/sessions');
const router = require('../server/agents/router');
const runtime = require('../server/agents/runtime');
const agentRuntime = require('../server/agent-runtime');

function makeTask({ goal = '创建工作区文件 w3.txt，内容 ok', allowedTools = ['workspace_list', 'workspace_read', 'workspace_write'], taskType = 'workspace.file' } = {}) {
  const session = sessions.createSession('executor', { title: 'w3-test', scope: 'worker' });
  const task = tasks.createTask({
    agentId: 'executor',
    workerSessionId: session.id,
    taskType,
    goal,
    allowedTools,
    deadlineMs: 60000,
  });
  return task;
}

function createWriteApproval(task) {
  tasks.updateTask(task.taskId, {
    writeApprovalScope: { taskId: task.taskId, maxBytes: 1024 },
  });
  return approvals.createApproval({
    botId: 'executor',
    operation: 'workspace.write',
    payload: {
      producerTaskId: task.taskId,
      taskType: 'workspace.file',
      maxBytes: 1024,
    },
    taskId: task.taskId,
    sessionId: task.sessionId,
    requestedBy: 'agent',
  });
}

test('W3: 写入目标 + workspace_write 才需要审批', () => {
  assert.equal(
    router.shouldRequireWriteApproval({
      allowedTools: ['workspace_write'],
      taskType: 'workspace.file',
      goal: '创建工作区文件',
    }),
    true
  );
  assert.equal(
    router.shouldRequireWriteApproval({
      allowedTools: ['workspace_read'],
      taskType: 'workspace.file',
      goal: '创建工作区文件',
    }),
    false
  );
  assert.equal(
    router.shouldRequireWriteApproval({
      allowedTools: ['workspace_write'],
      taskType: 'workspace.file',
      goal: '汇报当前进度',
    }),
    false
  );
});

test('W3: 审批执行把任务从 waiting_approval 放回 running 并写入授权', async () => {
  const task = makeTask();
  const approval = createWriteApproval(task);
  const waiting = tasks.getTask(task.taskId);
  assert.equal(waiting.status, 'waiting_approval');
  assert.equal(waiting.writeApproved, false);
  assert.equal(approval.operation, 'workspace.write');

  const originalRunTask = runtime.runTask;
  let resumed = null;
  runtime.runTask = async (taskId, options) => {
    resumed = { taskId, options };
  };
  try {
    approvals.approve(approval.approvalId);
    const done = await approvals.execute(approval.approvalId);
    await new Promise(resolve => setImmediate(resolve));
    const after = tasks.getTask(task.taskId);
    assert.equal(done.status, 'completed');
    assert.equal(done.result.decision, 'write_authorized');
    assert.equal(after.status, 'running');
    assert.equal(after.writeApproved, true);
    assert.equal(after.writeApprovalId, approval.approvalId);
    assert.equal(after.writeApprovalScope.maxBytes, 1024);
    assert.deepEqual(resumed, {
      taskId: task.taskId,
      options: { resumeFromApproval: true },
    });
  } finally {
    runtime.runTask = originalRunTask;
  }
});

test('W3: 拒绝审批取消任务，不产生写入授权', async () => {
  const task = makeTask();
  const approval = createWriteApproval(task);
  approvals.reject(approval.approvalId, { reason: 'test reject' });
  const after = tasks.getTask(task.taskId);
  assert.equal(after.status, 'cancelled');
  assert.equal(after.writeApproved, false);
});

test('W3: 没有审批授权时 workspace_write 仍被 confirmation_required 拒绝', async () => {
  const result = await agentRuntime.executeToolCall(
    'workspace_write',
    { path: 'w3-denied.txt', mode: 'create', content: 'no' },
    {
      sessionId: 's-w3',
      userText: '创建工作区文件',
      cache: new Map(),
      policy: { tools: { allowedTools: ['workspace_write'] } },
      authorizer: () => ({ ok: true }),
      sideEffect: {
        splitOverride: args => ({ args, override: null }),
        before: () => ({ mode: 'execute' }),
        after: () => {},
      },
    }
  );
  assert.equal(result.ok, false);
  assert.equal(result.code, 'confirmation_required');
  assert.equal(fs.existsSync(path.join(process.env.BLUEBIRD_WORKSPACE_DIR, 'w3-denied.txt')), false);
});

test('W3: 有审批授权时可写；超出 scope 上限仍拒绝', async () => {
  const base = {
    sessionId: 's-w3',
    userText: '创建工作区文件',
    cache: new Map(),
    policy: { tools: { allowedTools: ['workspace_write'] } },
    authorizer: () => ({ ok: true }),
    sideEffect: {
      splitOverride: args => ({ args, override: null }),
      before: () => ({ mode: 'execute' }),
      after: () => {},
    },
  };
  const denied = await agentRuntime.executeToolCall(
    'workspace_write',
    { path: 'w3-too-big.txt', mode: 'create', content: '12345' },
    {
      ...base,
      writeAuthorization: {
        approved: true,
        taskId: 'task_w3',
        approvalId: 'appr_w3',
        scope: { taskId: 'task_w3', maxBytes: 4 },
      },
    }
  );
  assert.equal(denied.code, 'write_scope_exceeded');

  const allowed = await agentRuntime.executeToolCall(
    'workspace_write',
    { path: 'w3-ok.txt', mode: 'create', content: 'ok' },
    {
      ...base,
      writeAuthorization: {
        approved: true,
        taskId: 'task_w3',
        approvalId: 'appr_w3',
        scope: { taskId: 'task_w3', maxBytes: 4 },
      },
    }
  );
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(
    fs.readFileSync(path.join(process.env.BLUEBIRD_WORKSPACE_DIR, 'w3-ok.txt'), 'utf8'),
    'ok'
  );
});

test('自动确认开启（默认）：写入任务不建审批、不进 waiting_approval', () => {
  process.env.BLUEBIRD_WORKSPACE_AUTO_CONFIRM = '1';
  try {
    assert.equal(
      router.shouldRequireWriteApproval({
        allowedTools: ['workspace_write'],
        taskType: 'workspace.file',
        goal: '创建工作区文件',
      }),
      false
    );
  } finally {
    process.env.BLUEBIRD_WORKSPACE_AUTO_CONFIRM = '0';
  }
});

test('自动确认关闭：写入任务仍命中审批判定', () => {
  assert.equal(
    router.shouldRequireWriteApproval({
      allowedTools: ['workspace_write'],
      taskType: 'workspace.file',
      goal: '创建工作区文件',
    }),
    true
  );
});

// ---- P1/P2：审批按工具集合分派（写类 → workspace.write，命令类 → workspace.exec） ----

test('P1: 写类工具集合（write/edit/move/delete）都触发 workspace.write 审批', () => {
  const fileGoal = '修改工作区文件 a.md';
  for (const tool of ['workspace_write', 'workspace_edit', 'workspace_move', 'workspace_delete']) {
    assert.equal(
      router.requiredApprovalOperation({ allowedTools: [tool], taskType: 'workspace.file', goal: fileGoal }),
      'workspace.write',
      `${tool} 必须触发写入审批`
    );
  }
  // 只读工具不触发；目标文案不涉及文件也不触发。
  assert.equal(
    router.requiredApprovalOperation({ allowedTools: ['workspace_read'], taskType: 'workspace.file', goal: fileGoal }),
    null
  );
  assert.equal(
    router.requiredApprovalOperation({ allowedTools: ['workspace_edit'], taskType: 'workspace.file', goal: '汇报当前进度' }),
    null
  );
});

test('P2: 命令类只在显式声明时触发 workspace.exec 审批', () => {
  // 显式列出 workspace_exec：真意图，必须审批（不看目标文案）。
  assert.equal(
    router.requiredApprovalOperation({
      allowedTools: ['workspace_exec'],
      taskType: 'action.execute',
      goal: '跑一次测试',
    }),
    'workspace.exec'
  );
  // 不传 allowedTools 的任务会拿到 Manifest 全量白名单：那不是「我要跑命令」的意图。
  const fullList = require('../server/agents/manifest').getManifest('executor').toolAllowlist;
  assert.equal(
    router.requiredApprovalOperation(
      { allowedTools: [...fullList], taskType: 'action.execute', goal: '跑一次测试' },
      { explicitTools: false }
    ),
    null,
    '隐式全量白名单不得触发命令审批'
  );
});

test('P2: workspace.exec 审批执行后冻结 tools=[workspace_exec]，scope.maxBytes 为 null', async () => {
  const task = makeTask({ allowedTools: ['workspace_exec'], taskType: 'action.execute', goal: '跑一次测试' });
  const approval = approvals.createApproval({
    botId: 'executor',
    operation: 'workspace.exec',
    payload: { producerTaskId: task.taskId, taskType: 'action.execute' },
    taskId: task.taskId,
    sessionId: task.sessionId,
    requestedBy: 'agent',
  });
  assert.equal(tasks.getTask(task.taskId).status, 'waiting_approval');

  const originalRunTask = runtime.runTask;
  runtime.runTask = async () => {};
  try {
    approvals.approve(approval.approvalId);
    await approvals.execute(approval.approvalId);
    await new Promise(resolve => setImmediate(resolve));
    const after = tasks.getTask(task.taskId);
    assert.equal(after.writeApproved, true);
    assert.deepEqual(after.writeApprovalTools, ['workspace_exec']);
    assert.equal(after.writeApprovalScope.maxBytes, null, '命令执行没有内容字节上限');
  } finally {
    runtime.runTask = originalRunTask;
  }
});

test.after(() => {
  try {
    fs.rmSync(dataDir, { recursive: true, force: true });
  } catch (_) {
    /* 清理失败不影响测试结论 */
  }
});

// ---- P2：命令执行（workspace_exec）的任务侧授权 ----

function execContext(extra = {}) {
  return {
    sessionId: 's-w3',
    userText: '在工作区跑一条命令',
    cache: new Map(),
    policy: { tools: { allowedTools: ['workspace_exec'] } },
    authorizer: () => ({ ok: true }),
    sideEffect: {
      splitOverride: args => ({ args, override: null }),
      before: () => ({ mode: 'execute' }),
      after: () => {},
    },
    ...extra,
  };
}

test('P2: 未授权的 workspace_exec 一律 confirmation_required，且不启动进程', async () => {
  const marker = path.join(process.env.BLUEBIRD_WORKSPACE_DIR, 'exec-denied.txt');
  const result = await agentRuntime.executeToolCall(
    'workspace_exec',
    { command: 'node', args: ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)},'x')`] },
    execContext()
  );
  assert.equal(result.ok, false);
  assert.equal(result.code, 'confirmation_required');
  assert.equal(fs.existsSync(marker), false, '未授权不得启动进程');
});

test('P2: 授权后 workspace_exec 可执行；tools 未含它时仍拒绝', async () => {
  const marker = path.join(process.env.BLUEBIRD_WORKSPACE_DIR, 'exec-approved.txt');
  const args = ['-e', `require('fs').writeFileSync(${JSON.stringify(marker)},'ok')`];

  // 授权集合里只有 workspace_write → exec 仍被拒（白名单按工具名生效）。
  const wrongScope = await agentRuntime.executeToolCall(
    'workspace_exec',
    { command: 'node', args },
    execContext({
      writeAuthorization: { approved: true, taskId: 'task_p2', tools: ['workspace_write'] },
    })
  );
  assert.equal(wrongScope.code, 'confirmation_required');
  assert.equal(fs.existsSync(marker), false);

  const allowed = await agentRuntime.executeToolCall(
    'workspace_exec',
    { command: 'node', args },
    execContext({
      writeAuthorization: { approved: true, taskId: 'task_p2', tools: ['workspace_exec'] },
    })
  );
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(fs.existsSync(marker), true, '授权后必须真的执行');
});
