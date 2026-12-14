/* global require, process, Buffer, __dirname */
/**
 * 阶段 5C 验收 P2-1 / P2-2：办公制作任务的原消息关联与历史交付分页。
 *
 * P2-1：
 *   - 制作入口（POST /agent-tasks，taskType=office.file.generate）必须落盘一条
 *     真实的用户消息，并把 parentMessageId 写进任务记录；
 *   - 同一个幂等键重试只得到同一条消息、同一个任务；
 *   - 显式指定的原消息必须是本会话里的用户消息，否则 400，且不留任务；
 *   - 刷新/历史分页后仍能按 parentMessageId 找到原消息。
 *
 * P2-2：
 *   - GET /agent-tasks 支持 taskType 服务端过滤与 cursor 游标分页；
 *   - 不靠把 limit 调大：逐页翻完仍能拿到最早的历史交付任务；
 *   - 非法游标显式 400，不静默从头开始。
 *
 * P1（二次验收）：
 *   - 办公任务按业务指纹区分「同键同请求」与「同键不同请求」：同请求复用，
 *     不同请求 409 office_idempotency_conflict；
 *   - 冲突判定先于消息落盘，任何冲突都不产生孤立消息；
 *   - 普通 Agent 任务的幂等语义保持不变（同键仍复用原任务）。
 *
 * 任务创建后由 Worker 异步执行；本文件只关心「创建时的持久化事实」，
 * 不等待任务终态，因此不需要模型桩。
 */
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-office-links-'));
const SERVER = path.join(__dirname, '..', 'server');

process.env.BLUEBIRD_DATA_DIR = TMP;
process.env.BLUEBIRD_WORKSPACE_DIR = path.join(TMP, 'workspace');
process.env.BLUEBIRD_API_TOKEN = 'office-links-token';
process.env.PORT = '0';
process.env.DEEPSEEK_API_KEY = '';
process.env.MEMORY_ENABLED = 'false';
process.env.BLUEBIRD_CORE_MEMORY = '0';
process.env.BLUEBIRD_AGENT_TOOLS = '1';
process.env.BLUEBIRD_OFFICE_TOOLS = '1';
process.env.BLUEBIRD_MONITORING = '0';
process.env.BLUEBIRD_TURN_RECEIPTS = '0';
process.env.BLUEBIRD_WORKSPACE_TOOLS = '';

const sessions = require(path.join(SERVER, 'sessions'));
const tasks = require(path.join(SERVER, 'agents/tasks'));
const apiConfigs = require(path.join(SERVER, 'api-configs'));
const agentConfig = require(path.join(SERVER, 'agents/config'));
const credentials = require(path.join(SERVER, 'agents/credentials'));

// 派发要求 Agent 已配置可用模型；这里只配一个指向本地死端口的桩。
// 本文件不等待任务终态，Worker 连接失败不影响「创建时的持久化事实」。
const added = apiConfigs.addModelProvider({
  name: 'Office Links Stub',
  baseUrl: 'http://127.0.0.1:1/v1',
  apiKey: 'unused',
  models: [
    {
      id: 'office-links-model',
      name: 'Office Links Model',
      capabilities: { tools: true, vision: false },
    },
  ],
});
agentConfig.updateConfig('executor', {
  enabled: true,
  modelProfile: {
    providerId: added.provider.id,
    modelId: 'office-links-model',
    temperature: 0.2,
    maxTokens: 256,
    timeoutMs: 5000,
  },
});
const credential = credentials.putCredential({
  botId: 'executor',
  providerId: added.provider.id,
  apiKey: 'links-stub-key',
});
agentConfig.setCredentialId('executor', credential.credentialId);

let server;
let base;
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

function httpRequest(method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const headers = { Authorization: 'Bearer office-links-token' };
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
            /* 非 JSON 响应 */
          }
          resolve({ status: res.statusCode, json, text: buffer.toString('utf8') });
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

function officeTaskBody(sessionId, key, overrides = {}) {
  return {
    agentId: 'executor',
    taskType: 'office.file.generate',
    goal: '整理会议纪要与行动项',
    context: '交付要求：一次生成 1 个文件。\n1. 会议纪要.md（md）',
    parentSessionId: sessionId,
    parentUserText: `制作文件：整理会议纪要与行动项\n交付文件：会议纪要.md`,
    idempotencyKey: key,
    ...overrides,
  };
}

function countMessages(sessionId, messageId) {
  const history = sessions.getMessages(sessionId) || [];
  return history.filter(message => message && message.id === messageId).length;
}

async function main() {
  const { app } = require(path.join(SERVER, 'index.js'));
  server = await new Promise(resolve => {
    const instance = app.listen(0, () => resolve(instance));
  });
  base = `http://127.0.0.1:${server.address().port}`;

  const created = await post('/sessions', { title: 'office-task-links' });
  const sessionId = created.json && created.json.session ? created.json.session.id : null;
  check('创建原会话', !!sessionId, created.text.slice(0, 200));

  // ---- P2-1：制作任务落盘原消息，任务与消息双向可定位 ----
  const key = 'office-links-key-1';
  const first = await post('/agent-tasks', officeTaskBody(sessionId, key));
  check('创建办公任务返回 202', first.status === 202, first.text.slice(0, 300));
  const task = first.json && first.json.task;
  check('任务类型为 office.file.generate', !!task && task.taskType === 'office.file.generate');
  check('任务 parentSessionId = 原会话', !!task && task.parentSessionId === sessionId);
  check('任务 parentMessageId 不再为 null', !!task && !!task.parentMessageId);
  check('parentMessageId = 幂等键（客户端可预期）', !!task && task.parentMessageId === key);
  const parentMessage = first.json && first.json.parentMessage;
  check('响应带回落盘的原消息', !!parentMessage && parentMessage.id === key);
  check(
    '原消息正文是用户可见的制作需求',
    !!parentMessage && String(parentMessage.content).includes('制作文件：整理会议纪要与行动项')
  );
  const history = sessions.getMessages(sessionId) || [];
  const stored = history.find(message => message && message.id === key);
  check('原消息真实写进会话历史', !!stored && stored.role === 'user');
  check(
    '按 parentMessageId 能从历史反查任务',
    !!stored && tasks.getTask(task.taskId).parentMessageId === stored.id
  );

  // 幂等重试：不重复创建消息，也不重复创建任务
  const retry = await post('/agent-tasks', officeTaskBody(sessionId, key));
  check('重试返回 202', retry.status === 202, retry.text.slice(0, 300));
  check('重试命中同一个任务', !!retry.json && retry.json.task.taskId === task.taskId);
  check('重试不追加第二条原消息', countMessages(sessionId, key) === 1);
  const sameKeyTasks = tasks
    .allTasks()
    .filter(item => item.idempotencyKey === key && item.taskType === 'office.file.generate');
  check('幂等键只对应一个任务', sameKeyTasks.length === 1, String(sameKeyTasks.length));
  check(
    '任务持久化了业务请求指纹',
    !!task && typeof tasks.getTask(task.taskId).requestFingerprint === 'string' &&
      tasks.getTask(task.taskId).requestFingerprint.length === 64
  );

  // 同键不同需求：必须 409，且不产生新任务/新消息
  const beforeConflictTasks = tasks.allTasks().length;
  const conflict = await post(
    '/agent-tasks',
    officeTaskBody(sessionId, key, { goal: '换一个完全不同的制作需求' })
  );
  check('同键不同需求 → 409', conflict.status === 409, String(conflict.status));
  check(
    '冲突码为 office_idempotency_conflict',
    !!conflict.json && conflict.json.code === 'office_idempotency_conflict'
  );
  check('冲突返回原任务 id', !!conflict.json && conflict.json.taskId === task.taskId);
  check('冲突不新增任务', tasks.allTasks().length === beforeConflictTasks);
  check('冲突不产生孤立消息', countMessages(sessionId, key) === 1);

  // 同键、同需求、不同文件规格（名称/格式/数量）：同样 409
  const specConflict = await post(
    '/agent-tasks',
    officeTaskBody(sessionId, key, {
      context: '交付要求：一次生成 1 个文件。\n1. 行动项.csv（csv）',
      parentUserText: '制作文件：整理会议纪要与行动项\n交付文件：行动项.csv',
    })
  );
  check('同键不同文件规格 → 409', specConflict.status === 409, String(specConflict.status));
  check(
    '文件规格冲突码一致',
    !!specConflict.json && specConflict.json.code === 'office_idempotency_conflict'
  );
  check('文件规格冲突不新增任务', tasks.allTasks().length === beforeConflictTasks);
  check('文件规格冲突不产生孤立消息', countMessages(sessionId, key) === 1);

  // 同键换会话：冲突，且新会话不得留下任何消息
  const other = await post('/sessions', { title: 'office-task-links-other' });
  const otherSession = other.json && other.json.session ? other.json.session.id : null;
  check('创建第二个会话', !!otherSession);
  const crossSession = await post('/agent-tasks', officeTaskBody(otherSession, key));
  check('同键不同会话 → 409', crossSession.status === 409, String(crossSession.status));
  check(
    '跨会话冲突码一致',
    !!crossSession.json && crossSession.json.code === 'office_idempotency_conflict'
  );
  check('冲突不向新会话写消息', countMessages(otherSession, key) === 0);
  check('跨会话冲突不新增任务', tasks.allTasks().length === beforeConflictTasks);

  // 普通 Agent 任务保持原有幂等语义：同键不同 goal 仍返回原任务，不返回 409
  const normalKey = 'plain-idem-compat-1';
  const normalFirst = await post('/agent-tasks', {
    agentId: 'executor',
    taskType: 'action.execute',
    goal: '普通任务 A',
    parentSessionId: sessionId,
    parentUserText: '普通任务 A',
    idempotencyKey: normalKey,
  });
  const normalSecond = await post('/agent-tasks', {
    agentId: 'executor',
    taskType: 'action.execute',
    goal: '普通任务 B（同键不同内容）',
    parentSessionId: sessionId,
    parentUserText: '普通任务 B（同键不同内容）',
    idempotencyKey: normalKey,
  });
  check('普通任务同键仍返回 202', normalSecond.status === 202, String(normalSecond.status));
  check(
    '普通任务同键复用原任务（幂等语义不变）',
    !!normalFirst.json &&
      !!normalSecond.json &&
      normalSecond.json.task.taskId === normalFirst.json.task.taskId
  );

  // 显式复用已有用户消息：不再追加新消息
  const manual = 'user-message-manual-1';
  sessions.appendMessages(sessionId, [
    { id: manual, role: 'user', content: '这条消息是用户自己发的' },
  ]);
  const reuse = await post(
    '/agent-tasks',
    officeTaskBody(sessionId, 'office-links-key-reuse', { parentMessageId: manual })
  );
  check('复用已有用户消息返回 202', reuse.status === 202, reuse.text.slice(0, 300));
  check(
    '任务指向已有用户消息',
    !!reuse.json && reuse.json.task.parentMessageId === manual
  );
  check('复用不会重复创建消息', countMessages(sessionId, manual) === 1);

  // 原消息是 assistant 消息：拒绝，且不留下任务
  sessions.appendMessages(sessionId, [
    { id: 'assistant-message-1', role: 'assistant', content: '普通回复' },
  ]);
  const beforeInvalid = tasks.allTasks().length;
  const invalid = await post(
    '/agent-tasks',
    officeTaskBody(sessionId, 'office-links-key-invalid', {
      parentMessageId: 'assistant-message-1',
    })
  );
  check('原消息不是用户消息 → 400', invalid.status === 400, String(invalid.status));
  check(
    '拒绝码为 invalid_parent_message',
    !!invalid.json && invalid.json.code === 'invalid_parent_message'
  );
  check('拒绝后不留下任务', tasks.allTasks().length === beforeInvalid);

  // 缺少原会话：拒绝（办公任务必须可回溯到会话）
  const beforeMissing = tasks.allTasks().length;
  const missing = await post(
    '/agent-tasks',
    officeTaskBody(sessionId, 'office-links-key-missing-session', {
      parentSessionId: undefined,
    })
  );
  check('缺少 parentSessionId → 400', missing.status === 400, String(missing.status));
  check(
    '拒绝码为 parent_session_missing',
    !!missing.json && missing.json.code === 'parent_session_missing'
  );
  check('拒绝后不留下任务', tasks.allTasks().length === beforeMissing);

  // ---- P2-2：服务端按类型过滤 + 游标分页 ----
  const paged = await post('/sessions', { title: 'office-task-pages' });
  const pagedSession = paged.json && paged.json.session ? paged.json.session.id : null;
  check('创建分页会话', !!pagedSession);

  const pageKeys = ['page-1', 'page-2', 'page-3', 'page-4', 'page-5'];
  for (const pageKey of pageKeys) {
    const response = await post('/agent-tasks', officeTaskBody(pagedSession, pageKey));
    if (response.status !== 202) {
      check(`创建分页任务 ${pageKey}`, false, response.text.slice(0, 200));
    }
  }
  // 混入一个普通任务：过滤后不得出现
  const plain = await post('/agent-tasks', {
    agentId: 'executor',
    taskType: 'action.execute',
    goal: '普通整理任务',
    parentSessionId: pagedSession,
    parentUserText: '普通整理任务',
    idempotencyKey: 'plain-task-1',
  });
  check('普通任务可创建（对照组）', plain.status === 202, plain.text.slice(0, 200));

  const collected = [];
  let cursor = null;
  let pages = 0;
  let filteredOk = true;
  while (pages < 10) {
    const query = `/agent-tasks?parentSessionId=${encodeURIComponent(
      pagedSession
    )}&taskType=office.file.generate&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
    const response = await get(query);
    if (response.status !== 200 || !response.json) {
      check('分页查询返回 200', false, response.text.slice(0, 200));
      break;
    }
    const rows = response.json.tasks || [];
    pages += 1;
    if (rows.length > 2) filteredOk = false;
    for (const row of rows) {
      if (row.taskType !== 'office.file.generate') filteredOk = false;
      collected.push(row.taskId);
    }
    cursor = response.json.nextCursor;
    if (!cursor) break;
  }
  check('每页不超过 limit 且只含办公任务', filteredOk);
  check('游标翻完能拿到全部 5 条历史交付', collected.length === 5, String(collected.length));
  check('分页结果无重复', new Set(collected).size === collected.length);
  check('分页确实翻过多页（没有把 limit 调大）', pages >= 3, String(pages));

  const unfiltered = await get(
    `/agent-tasks?parentSessionId=${encodeURIComponent(pagedSession)}&limit=100`
  );
  check(
    '不带 taskType 时仍能看到普通任务（兼容既有调用方）',
    !!unfiltered.json &&
      (unfiltered.json.tasks || []).some(row => row.taskType === 'action.execute')
  );

  const badCursor = await get(
    `/agent-tasks?parentSessionId=${encodeURIComponent(
      pagedSession
    )}&taskType=office.file.generate&cursor=not-a-cursor`
  );
  check('非法游标显式 400', badCursor.status === 400, String(badCursor.status));
  check(
    '非法游标错误码为 invalid_cursor',
    !!badCursor.json && badCursor.json.code === 'invalid_cursor'
  );

  // ---- 历史分页：刷新/翻页后仍能定位最早的原消息 ----
  const seen = new Set();
  let before = null;
  let historyPages = 0;
  let hasMore = true;
  while (hasMore && historyPages < 20) {
    const query = `/history?sessionId=${encodeURIComponent(pagedSession)}&limit=2${
      before ? `&before=${encodeURIComponent(before)}` : ''
    }`;
    const response = await get(query);
    if (response.status !== 200 || !response.json) {
      check('历史分页返回 200', false, response.text.slice(0, 200));
      break;
    }
    for (const message of response.json.history || []) seen.add(message.id);
    hasMore = response.json.hasMore === true;
    before = response.json.nextCursor;
    historyPages += 1;
    if (hasMore && !before) break;
  }
  check('历史分页翻页完成', historyPages >= 2, String(historyPages));
  check('最早的原消息在翻页后仍可定位', seen.has('page-1'), String(seen.size));
  const pageOneTask = tasks.allTasks().find(item => item.idempotencyKey === 'page-1');
  check(
    '任务 → 原消息关联在分页后仍成立',
    !!pageOneTask && pageOneTask.parentMessageId === 'page-1' && seen.has(pageOneTask.parentMessageId)
  );

  try {
    if (server && typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    if (server) await new Promise(resolve => server.close(resolve));
  } catch (_) {
    /* ignore */
  }
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setTimeout(resolve, 120));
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
  console.error('office task links runner error:', error);
  process.exit(1);
});
