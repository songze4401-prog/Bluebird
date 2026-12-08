/**
 * P1 工作区结构化操作工具回归（代码工作区 C 方案 §4.7）。
 *
 * 口径：
 *  a) 注册面：三工具已注册，readOnly=false / risk=high_risk / pendingConfirmation=true；
 *  b–h) workspace_edit：唯一匹配、无匹配、多匹配、replaceAll、版本冲突、参数校验、超限；
 *  i–l) workspace_move：成功（父目录自动建）、目标已存在、源异常、目标扩展名；
 *  m–n) workspace_delete：软删除到 .trash（不真删、仍占配额）、目录/缺失拒绝；
 *  o) 主聊 pending 往返：三 op 只建记录不落盘，confirm 按 op 分派后生效，reject 不生效；
 *  p) pending v1 记录（无 op）确认时按 write 执行；
 *  q) 归属与过期：跨会话 403、跨用户 403、过期 409；
 *  r) 任务侧无授权 → confirmation_required 且磁盘无变化；
 *  s) 监控：三类 op 各记一条 workspace.op.completed，事件流搜不到文件正文。
 *
 * 测试只用临时目录（BLUEBIRD_DATA_DIR 指向 mkdtemp），不碰真实 server/data。
 * 确认路由用 createMemoryRouter 轻量挂载（不启动整个 server），避免端口与副作用。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const test = require('node:test');
const assert = require('node:assert');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-workspace-ops-'));
const DATA_DIR = path.join(TMP, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

// ---- 环境隔离（必须在 require 任何服务端模块之前） ----
process.env.BLUEBIRD_DATA_DIR = DATA_DIR;
process.env.BLUEBIRD_WORKSPACE_DIR = path.join(DATA_DIR, 'workspace');
process.env.BLUEBIRD_WORKSPACE_TOOLS = '1';
// 本文件测的是「确认往返」本身：钉死自动确认关闭，避免本机 .env 把 pending 流短路。
process.env.BLUEBIRD_WORKSPACE_AUTO_CONFIRM = '0';
process.env.BLUEBIRD_AGENT_TOOLS = '1';
process.env.BLUEBIRD_MONITORING = '1';
process.env.DEEPSEEK_API_KEY = '';

const toolWorkspace = require('../server/tool-workspace');
const workspaceOps = require('../server/tool-workspace-ops');
const agentRuntime = require('../server/agent-runtime');
const workspacePending = require('../server/workspace-pending');
const monitoring = require('../server/monitoring');
const { getInstanceUserId } = require('../server/user-scope');
const { createMemoryRouter } = require('../server/routes/memory');

monitoring.initMonitoring({ dataDir: path.join(TMP, 'monitoring') });

const WS_ROOT = toolWorkspace.WORKSPACE_ROOT;
const STORE_FILE = workspacePending.STORE_FILE;

function wsPath(rel) {
  return path.join(WS_ROOT, rel);
}

function seedFile(rel, content) {
  const full = wsPath(rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

function sha256Of(rel) {
  return crypto.createHash('sha256').update(fs.readFileSync(wsPath(rel))).digest('hex');
}

function runTool(definition, args) {
  const checked = definition.validate(args);
  if (!checked.ok) return { ok: false, code: 'validation_failed', error: checked.error };
  return definition.handler(checked.args);
}

function callTool(name, args) {
  return agentRuntime.executeToolCall(name, args, {
    cache: new Map(),
    sessionId: 'sess-p1',
    userText: '按我说的改工作区文件',
  });
}

function readEvents() {
  return monitoring
    .getEvents({ from: 0, to: Date.now(), limit: 2000 })
    .items.filter(item => item.event_name === 'workspace.op.completed');
}

// ---- 轻量 HTTP：只挂 memory 路由的 confirm/reject ----
const app = express();
app.use(express.json());
app.use(
  createMemoryRouter({
    requireAuth: (_req, _res, next) => next(),
    resolveUserId: () => getInstanceUserId(),
    auditAction: () => {},
    clearGuardError: () => ({ ok: true }),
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
    // 关闭连接失败不影响结论
  }
  await new Promise(resolve => (httpServer ? httpServer.close(resolve) : resolve()));
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch (_) {
    // 临时目录清理失败不影响结论
  }
});

// ================= 注册面 =================

test('a. 注册面：三工具已注册且为高风险待确认', () => {
  const metadata = agentRuntime.listToolMetadata();
  const names = ['workspace_edit', 'workspace_move', 'workspace_delete'];
  for (const name of names) {
    const meta = metadata.find(item => item.name === name);
    assert.ok(meta, `${name} 必须已注册`);
    assert.equal(meta.readOnly, false, `${name} 必须 readOnly=false`);
    assert.equal(meta.risk, 'high_risk', `${name} 必须 risk=high_risk`);
  }
  assert.equal(workspaceOps.workspaceEditDefinition.pendingConfirmation, true);
  assert.equal(workspaceOps.workspaceMoveDefinition.pendingConfirmation, true);
  assert.equal(workspaceOps.workspaceDeleteDefinition.pendingConfirmation, true);
});

// ================= workspace_edit =================

test('b. edit 唯一匹配：替换正确、备份进 .history、返回 sha256', async () => {
  seedFile('edit-b.md', '你好，世界\n');
  const result = await runTool(workspaceOps.workspaceEditDefinition, {
    path: 'edit-b.md',
    oldString: '世界',
    newString: 'Bluebird',
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(fs.readFileSync(wsPath('edit-b.md'), 'utf8'), '你好，Bluebird\n');
  assert.equal(result.replaced, 1);
  assert.equal(result.sha256, sha256Of('edit-b.md'));
  assert.ok(result.backup, '必须返回备份名');
  assert.equal(
    fs.readFileSync(wsPath(`.history/${result.backup}`), 'utf8'),
    '你好，世界\n',
    '备份必须是修改前的原文'
  );
});

test('c. edit 无匹配：workspace_edit_no_match 且文件与备份都不变', async () => {
  seedFile('edit-c.md', '原文内容');
  const before = fs.readdirSync(wsPath('.history')).length;
  const result = await runTool(workspaceOps.workspaceEditDefinition, {
    path: 'edit-c.md',
    oldString: '不存在的片段',
    newString: 'x',
  });
  assert.equal(result.code, 'workspace_edit_no_match');
  assert.equal(fs.readFileSync(wsPath('edit-c.md'), 'utf8'), '原文内容');
  assert.equal(fs.readdirSync(wsPath('.history')).length, before, '失败不得产生备份');
});

test('d. edit 多匹配：workspace_edit_ambiguous 且附 matches', async () => {
  seedFile('edit-d.md', 'aaa bbb aaa');
  const result = await runTool(workspaceOps.workspaceEditDefinition, {
    path: 'edit-d.md',
    oldString: 'aaa',
    newString: 'ccc',
  });
  assert.equal(result.code, 'workspace_edit_ambiguous');
  assert.equal(result.matches, 2);
  assert.equal(fs.readFileSync(wsPath('edit-d.md'), 'utf8'), 'aaa bbb aaa');
});

test('e. edit replaceAll：全部替换且 replaced 计数正确', async () => {
  seedFile('edit-e.md', 'aaa bbb aaa');
  const result = await runTool(workspaceOps.workspaceEditDefinition, {
    path: 'edit-e.md',
    oldString: 'aaa',
    newString: 'ccc',
    replaceAll: true,
  });
  assert.equal(result.ok, true);
  assert.equal(result.replaced, 2);
  assert.equal(fs.readFileSync(wsPath('edit-e.md'), 'utf8'), 'ccc bbb ccc');
});

test('f. edit 版本冲突：旧 expectedVersion → workspace_version_conflict', async () => {
  seedFile('edit-f.md', '版本一');
  const result = await runTool(workspaceOps.workspaceEditDefinition, {
    path: 'edit-f.md',
    oldString: '版本一',
    newString: '版本二',
    expectedVersion: 'a'.repeat(64),
  });
  assert.equal(result.code, 'workspace_version_conflict');
  assert.match(result.currentVersion, /^[a-f0-9]{64}$/);
  assert.equal(fs.readFileSync(wsPath('edit-f.md'), 'utf8'), '版本一');
});

test('g. edit 参数校验：四类非法输入全部被 validate 拒绝', () => {
  const def = workspaceOps.workspaceEditDefinition;
  const base = { path: 'x.md', oldString: 'a', newString: 'b' };
  assert.equal(def.validate({ ...base, oldString: '' }).ok, false, 'oldString 为空必须拒绝');
  assert.equal(def.validate({ path: 'x.md', oldString: 'a' }).ok, false, 'newString 缺失必须拒绝');
  assert.equal(def.validate({ ...base, replaceAll: 'yes' }).ok, false, 'replaceAll 非布尔必须拒绝');
  assert.equal(
    def.validate({ ...base, expectedVersion: 'zzz' }).ok,
    false,
    'expectedVersion 格式错必须拒绝'
  );
});

test('h. edit 超限：编辑后超过单文件上限 → workspace_file_too_large', async () => {
  seedFile('edit-h.md', `MARK${'A'.repeat(200 * 1024)}`);
  const result = await runTool(workspaceOps.workspaceEditDefinition, {
    path: 'edit-h.md',
    oldString: 'MARK',
    newString: 'B'.repeat(250 * 1024),
  });
  assert.equal(result.code, 'workspace_file_too_large');
  assert.equal(fs.statSync(wsPath('edit-h.md')).size, 200 * 1024 + 4, '失败不得改动文件');
});

// ================= workspace_move =================

test('i. move 成功：源消失、目标存在、父目录自动创建', async () => {
  seedFile('move-i.md', '搬家内容');
  const result = await runTool(workspaceOps.workspaceMoveDefinition, {
    from: 'move-i.md',
    to: 'deep/move-i-dst.md',
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(fs.existsSync(wsPath('move-i.md')), false);
  assert.equal(fs.readFileSync(wsPath('deep/move-i-dst.md'), 'utf8'), '搬家内容');
});

test('j. move 目标已存在：workspace_exists 且两端都不动', async () => {
  seedFile('move-j-src.md', '源');
  seedFile('move-j-dst.md', '目标');
  const result = await runTool(workspaceOps.workspaceMoveDefinition, {
    from: 'move-j-src.md',
    to: 'move-j-dst.md',
  });
  assert.equal(result.code, 'workspace_exists');
  assert.equal(fs.readFileSync(wsPath('move-j-src.md'), 'utf8'), '源');
  assert.equal(fs.readFileSync(wsPath('move-j-dst.md'), 'utf8'), '目标');
});

test('k. move 源异常：缺失 → not_found；目录 → is_a_directory', async () => {
  const missing = await runTool(workspaceOps.workspaceMoveDefinition, {
    from: 'move-k-none.md',
    to: 'move-k-dst.md',
  });
  assert.equal(missing.code, 'workspace_not_found');

  fs.mkdirSync(wsPath('move-k-dir'), { recursive: true });
  const dir = await runTool(workspaceOps.workspaceMoveDefinition, {
    from: 'move-k-dir',
    to: 'move-k-dir2',
  });
  assert.equal(dir.code, 'workspace_is_a_directory');
});

test('l. move 目标扩展名：.exe 被拒且源不动', async () => {
  seedFile('move-l.md', '保留');
  const result = await runTool(workspaceOps.workspaceMoveDefinition, {
    from: 'move-l.md',
    to: 'move-l.exe',
  });
  assert.equal(result.code, 'workspace_extension_not_allowed');
  assert.equal(fs.readFileSync(wsPath('move-l.md'), 'utf8'), '保留');
  assert.equal(fs.existsSync(wsPath('move-l.exe')), false);
});

// ================= workspace_delete =================

test('m. delete 软删除：移入 .trash、list 不显示、配额仍计入', async () => {
  const content = '要删掉的内容'.repeat(10);
  seedFile('trash-me.md', content);
  const usageBefore = toolWorkspace.workspaceUsage();

  const result = await runTool(workspaceOps.workspaceDeleteDefinition, { path: 'trash-me.md' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(fs.existsSync(wsPath('trash-me.md')), false);
  assert.match(result.trashPath, /^\.trash\/trash-me\.md\./);
  assert.equal(fs.readFileSync(wsPath(result.trashPath), 'utf8'), content);

  const listed = await runTool(toolWorkspace.workspaceListDefinition, {});
  assert.equal(listed.entries.some(entry => entry.name === '.trash'), false, 'list 不得显示 .trash');
  assert.ok(
    toolWorkspace.workspaceUsage() >= usageBefore,
    '软删除不释放配额（文件仍在 .trash 里）'
  );
});

test('n. delete 异常：目录 → is_a_directory；缺失 → not_found', async () => {
  fs.mkdirSync(wsPath('del-n-dir'), { recursive: true });
  const dir = await runTool(workspaceOps.workspaceDeleteDefinition, { path: 'del-n-dir' });
  assert.equal(dir.code, 'workspace_is_a_directory');

  const missing = await runTool(workspaceOps.workspaceDeleteDefinition, { path: 'del-n-none.md' });
  assert.equal(missing.code, 'workspace_not_found');
});

// ================= pending 往返 =================

test('o. pending 往返：三 op 只建记录，confirm 按 op 分派后生效，reject 不生效', async () => {
  // edit
  seedFile('o-edit.md', 'alpha beta');
  const editPending = await callTool('workspace_edit', {
    path: 'o-edit.md',
    oldString: 'alpha',
    newString: 'gamma',
  });
  assert.equal(editPending.pending, true, JSON.stringify(editPending));
  assert.equal(editPending.op, 'edit');
  assert.equal(fs.readFileSync(wsPath('o-edit.md'), 'utf8'), 'alpha beta', '建 pending 不得落盘');
  const editConfirm = await req(`/workspace/pending/${editPending.confirmationId}/confirm`, {
    method: 'POST',
    body: { sessionId: 'sess-p1' },
  });
  assert.equal(editConfirm.status, 200, editConfirm.text);
  assert.equal(editConfirm.json.op, 'edit');
  assert.equal(fs.readFileSync(wsPath('o-edit.md'), 'utf8'), 'gamma beta');

  // move
  seedFile('o-move.md', '移动内容');
  const movePending = await callTool('workspace_move', { from: 'o-move.md', to: 'o-moved.md' });
  assert.equal(movePending.pending, true, JSON.stringify(movePending));
  assert.equal(fs.existsSync(wsPath('o-move.md')), true, '建 pending 不得移动');
  const moveConfirm = await req(`/workspace/pending/${movePending.confirmationId}/confirm`, {
    method: 'POST',
    body: { sessionId: 'sess-p1' },
  });
  assert.equal(moveConfirm.status, 200, moveConfirm.text);
  assert.equal(moveConfirm.json.op, 'move');
  assert.equal(fs.existsSync(wsPath('o-move.md')), false);
  assert.equal(fs.readFileSync(wsPath('o-moved.md'), 'utf8'), '移动内容');

  // delete
  seedFile('o-del.md', '删除内容');
  const delPending = await callTool('workspace_delete', { path: 'o-del.md' });
  assert.equal(delPending.pending, true, JSON.stringify(delPending));
  assert.equal(fs.existsSync(wsPath('o-del.md')), true, '建 pending 不得删除');
  const delConfirm = await req(`/workspace/pending/${delPending.confirmationId}/confirm`, {
    method: 'POST',
    body: { sessionId: 'sess-p1' },
  });
  assert.equal(delConfirm.status, 200, delConfirm.text);
  assert.equal(delConfirm.json.op, 'delete');
  assert.equal(fs.existsSync(wsPath('o-del.md')), false);

  // reject：磁盘不得变化
  seedFile('o-reject.md', '不该被改');
  const rejectPending = await callTool('workspace_edit', {
    path: 'o-reject.md',
    oldString: '不该',
    newString: '已经',
  });
  assert.equal(rejectPending.pending, true);
  const rejected = await req(`/workspace/pending/${rejectPending.confirmationId}/reject`, {
    method: 'POST',
    body: { sessionId: 'sess-p1' },
  });
  assert.equal(rejected.status, 200, rejected.text);
  assert.equal(fs.readFileSync(wsPath('o-reject.md'), 'utf8'), '不该被改');
});

test('p. pending v1 兼容：无 op 字段的老记录确认时按 write 执行', async () => {
  const id = `wsw_${crypto.randomBytes(12).toString('hex')}`;
  const now = Date.now();
  fs.writeFileSync(
    STORE_FILE,
    JSON.stringify({
      schemaVersion: 1,
      pending: [
        {
          id,
          sessionId: 'sess-legacy',
          userId: null,
          path: 'legacy.md',
          mode: 'create',
          content: '老记录内容',
          bytes: Buffer.byteLength('老记录内容', 'utf8'),
          createdAt: new Date(now).toISOString(),
          expiresAt: new Date(now + 15 * 60 * 1000).toISOString(),
        },
      ],
    })
  );

  const confirmed = await req(`/workspace/pending/${id}/confirm`, {
    method: 'POST',
    body: { sessionId: 'sess-legacy' },
  });
  assert.equal(confirmed.status, 200, confirmed.text);
  assert.equal(confirmed.json.op, 'write', 'v1 记录必须按 write 分派');
  assert.equal(fs.readFileSync(wsPath('legacy.md'), 'utf8'), '老记录内容');
});

test('q. 归属与过期：跨会话 403、跨用户 403、过期 409', async () => {
  seedFile('q-owner.md', '内容');
  const crossSession = await callTool('workspace_delete', { path: 'q-owner.md' });
  const forbidden = await req(`/workspace/pending/${crossSession.confirmationId}/confirm`, {
    method: 'POST',
    body: { sessionId: 'sess-other' },
  });
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.json.code, 'workspace_pending_forbidden');

  const crossUser = workspacePending.createPendingOp({
    sessionId: 'sess-p1',
    userId: 'someone-else',
    op: 'delete',
    payload: { path: 'q-owner.md' },
  });
  const userForbidden = await req(`/workspace/pending/${crossUser.id}/confirm`, {
    method: 'POST',
    body: { sessionId: 'sess-p1' },
  });
  assert.equal(userForbidden.status, 403);
  assert.equal(userForbidden.json.code, 'workspace_pending_forbidden');

  const expiredId = `wsw_${crypto.randomBytes(12).toString('hex')}`;
  fs.writeFileSync(
    STORE_FILE,
    JSON.stringify({
      schemaVersion: 2,
      pending: [
        {
          id: expiredId,
          sessionId: 'sess-p1',
          userId: null,
          op: 'delete',
          path: 'q-owner.md',
          bytes: 0,
          createdAt: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
          expiresAt: new Date(Date.now() - 60 * 1000).toISOString(),
        },
      ],
    })
  );
  const expired = await req(`/workspace/pending/${expiredId}/confirm`, {
    method: 'POST',
    body: { sessionId: 'sess-p1' },
  });
  assert.equal(expired.status, 409);
  assert.equal(expired.json.code, 'workspace_pending_expired');
  assert.equal(fs.existsSync(wsPath('q-owner.md')), true, '过期记录不得产生副作用');
});

test('r. 任务侧无授权：三工具均 confirmation_required 且磁盘无变化', async () => {
  seedFile('r-guard.md', '原始内容');
  const cases = [
    ['workspace_edit', { path: 'r-guard.md', oldString: '原始', newString: '篡改' }],
    ['workspace_move', { from: 'r-guard.md', to: 'r-guard-moved.md' }],
    ['workspace_delete', { path: 'r-guard.md' }],
  ];
  for (const [name, args] of cases) {
    const result = await agentRuntime.executeToolCall(name, args, {
      cache: new Map(),
      sessionId: 'task-sess',
      userText: '任务内调用',
      sideEffect: true,
    });
    assert.equal(result.code, 'confirmation_required', `${name} 未授权必须拒绝`);
    assert.equal(fs.readFileSync(wsPath('r-guard.md'), 'utf8'), '原始内容', `${name} 不得产生副作用`);
    assert.equal(fs.existsSync(wsPath('r-guard-moved.md')), false);
  }
});

test('s. 监控：三类 op 各记一条事件，正文不进事件流', async () => {
  seedFile('s-edit.md', '监控机密正文甲');
  await runTool(workspaceOps.workspaceEditDefinition, {
    path: 's-edit.md',
    oldString: '机密正文甲',
    newString: '改后',
  });
  seedFile('s-move.md', '监控机密正文乙');
  await runTool(workspaceOps.workspaceMoveDefinition, { from: 's-move.md', to: 's-moved.md' });
  seedFile('s-del.md', '监控机密正文丙');
  await runTool(workspaceOps.workspaceDeleteDefinition, { path: 's-del.md' });

  const events = readEvents();
  for (const tool of ['workspace_edit', 'workspace_move', 'workspace_delete']) {
    assert.ok(events.some(item => item.attributes && item.attributes.tool === tool), `${tool} 必须有事件`);
  }
  const dump = JSON.stringify(events);
  for (const secret of ['监控机密正文甲', '监控机密正文乙', '监控机密正文丙', '改后']) {
    assert.equal(dump.includes(secret), false, `事件流不得包含正文（${secret}）`);
  }
});
