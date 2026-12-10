/* global process */
/**
 * 通话结束与待提示（P3）：/call/end、/call/pending 与通话台账。
 *
 * 只验边界与归属：台账写入、播报过的任务不再提示、「已提示到哪」的推进、
 * 挂断不取消任务。任务用桩，不碰真实数据与语音。
 */
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert');
const express = require('express');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-call-end-'));
process.env.BLUEBIRD_DATA_DIR = TMP;

const { createCallRouter } = require('../server/routes/call');
const { createCallLedger } = require('../server/call-ledger');

const LEDGER_FILE = path.join(TMP, 'call-ledger.json');
const T0 = Date.parse('2026-12-10T10:00:00.000Z');
const at = seconds => new Date(T0 + seconds * 1000).toISOString();

function makeTasks() {
  return {
    done: {
      taskId: 'done',
      parentSessionId: 's1',
      status: 'completed',
      goal: '查天气',
      completedAt: at(5),
      result: { summary: '明天北京晴' },
    },
    failed: {
      taskId: 'failed',
      parentSessionId: 's1',
      status: 'failed',
      goal: '写文件',
      updatedAt: at(8),
      errorCode: 'approval_rejected',
      result: null,
    },
    running: {
      taskId: 'running',
      parentSessionId: 's1',
      status: 'running',
      goal: '还在跑',
      updatedAt: at(9),
      result: null,
    },
    before: {
      taskId: 'before',
      parentSessionId: 's1',
      status: 'completed',
      goal: '通话开始前就完成了',
      completedAt: at(-30),
      result: { summary: '不该被算进来' },
    },
    otherSession: {
      taskId: 'otherSession',
      parentSessionId: 's2',
      status: 'completed',
      goal: '别人的任务',
      completedAt: at(6),
      result: { summary: '不该被这个会话听到' },
    },
  };
}

const cancelCalls = [];
const tasks = makeTasks();

const deps = {
  // 需要显式带 Bearer：401 分支要真能走到。
  requireAuth: (req, res, next) => {
    const header = String(req.headers.authorization || '');
    if (!header.startsWith('Bearer ')) {
      res.status(401).json({ error: '未授权', code: 'unauthorized' });
      return;
    }
    next();
  },
  auditAction: () => {},
  resolveCallModel: () => ({ providerId: 'p', modelId: 'q' }),
  prepareChatRequest: async () => ({}),
  prepareTurn: () => ({}),
  executeTurn: async () => ({}),
  sanitizeReply: (_, reply) => reply,
  completeChatTurn: () => ({ reply: '', replies: [], persisted: false }),
  updateMessageVoice: () => {},
  idempotency: {
    check: () => ({ state: 'new' }),
    begin: () => ({ settle: () => {}, reject: () => {} }),
    complete: () => {},
  },
  tasks: {
    getTask: id => tasks[id] || null,
    listTasksScoped: ({ parentSessionId = null } = {}) =>
      Object.values(tasks)
        .filter(task => !parentSessionId || task.parentSessionId === parentSessionId)
        .sort((a, b) => String(a.completedAt || '').localeCompare(String(b.completedAt || ''))),
    cancelTask: id => {
      cancelCalls.push(id);
      return { ok: true };
    },
  },
  voiceConfig: { getConfig: () => ({ apiKey: 'k', enabled: false, mode: 'off' }) },
  voiceTts: { synthesize: async () => ({ url: '/voice/audio/x.wav' }) },
  voiceAsr: { MAX_BYTES: 1024 * 1024, transcribe: async () => ({ text: '你好' }) },
  classifyError: error => ({
    status: error.status || 500,
    error: error.message,
    code: error.code || 'call_failed',
  }),
  callLedger: null,
};

let server;
let base;
let ledger;

const auth = { authorization: 'Bearer ok', 'content-type': 'application/json' };

test.before(async () => {
  ledger = createCallLedger({ file: LEDGER_FILE, now: () => T0 + 100 * 1000 });
  deps.callLedger = ledger;
  const app = express();
  app.use(express.json());
  app.use('/call', createCallRouter(deps));
  server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

test.after(async () => {
  await new Promise(resolve => server.close(resolve));
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('台账：touch 只记第一次起点，重复调用不把窗口往后推', () => {
  const fresh = createCallLedger({ file: path.join(TMP, 'touch.json'), now: () => T0 });
  fresh.touch({ sessionId: 's1', callId: 'c-touch', at: T0 });
  const again = fresh.touch({ sessionId: 's1', callId: 'c-touch', at: T0 + 60 * 1000 });
  assert.equal(again.sessionId, 's1');
  assert.equal(Date.parse(again.startedAt), T0);
});

test('台账：只算本会话、通话开始后完成、且没播报过的结果', () => {
  ledger.reset();
  ledger.touch({ sessionId: 's1', callId: 'c1', at: T0 });

  const all = Object.values(makeTasks());
  const first = ledger.pending({ sessionId: 's1', tasks: all });
  assert.equal(first.count, 2, '只该有 done 与 failed');
  assert.deepEqual(
    first.items.map(item => item.taskId).sort(),
    ['done', 'failed']
  );

  // 播报过的不再算。
  ledger.markAnnounced({ sessionId: 's1', callId: 'c1', taskIds: ['done'] });
  const afterAnnounce = ledger.pending({ sessionId: 's1', tasks: all });
  assert.equal(afterAnnounce.count, 1);
  assert.equal(afterAnnounce.items[0].taskId, 'failed');

  // 别的会话没有通话记录 → 0，不能串台。
  assert.equal(ledger.pending({ sessionId: 's2', tasks: all }).count, 0);
});

test('台账：ack 之后不再提示同一条，但之后新完成的结果仍要提示', () => {
  ledger.reset();
  ledger.touch({ sessionId: 's1', callId: 'c2', at: T0 });
  const all = Object.values(makeTasks());

  const first = ledger.pending({ sessionId: 's1', tasks: all });
  assert.equal(first.count, 2);

  ledger.ack({ sessionId: 's1', callId: 'c2', until: first.lastFinishedAtMs });
  assert.equal(ledger.pending({ sessionId: 's1', tasks: all }).count, 0, '已提示过的不再重复');

  // 之后又完成一个：只提示这一条。
  all.push({
    taskId: 'later',
    parentSessionId: 's1',
    status: 'completed',
    goal: '挂断后才完成',
    completedAt: at(120),
    result: { summary: '这个要提示' },
  });
  const next = ledger.pending({ sessionId: 's1', tasks: all });
  assert.equal(next.count, 1);
  assert.equal(next.items[0].taskId, 'later');
});

test('台账：损坏的台账文件当空处理，不让接口 500', () => {
  const broken = path.join(TMP, 'broken.json');
  fs.writeFileSync(broken, '{"version":1,"calls":');
  const fresh = createCallLedger({ file: broken, now: () => T0 });
  const result = fresh.pending({ sessionId: 's1', tasks: [] });
  assert.equal(result.count, 0);
  assert.equal(result.callId, null);
});

test('台账：待提示条目最多 10 条，count 仍报真实总数', () => {
  const fresh = createCallLedger({ file: path.join(TMP, 'many.json'), now: () => T0 });
  fresh.touch({ sessionId: 's1', callId: 'c-many', at: T0 });
  const many = Array.from({ length: 13 }, (_, index) => ({
    taskId: `t${index}`,
    parentSessionId: 's1',
    status: 'completed',
    goal: `任务 ${index}`,
    completedAt: at(index + 1),
    result: { summary: `结果 ${index}` },
  }));
  const result = fresh.pending({ sessionId: 's1', tasks: many });
  assert.equal(result.count, 13);
  assert.equal(result.items.length, 10);
});

test('GET /call/pending：缺 sessionId → 400；无鉴权 → 401', async () => {
  const missing = await fetch(`${base}/call/pending`, { headers: auth });
  assert.equal(missing.status, 400);
  assert.equal((await missing.json()).code, 'call_session_required');

  const noAuth = await fetch(`${base}/call/pending?sessionId=s1`);
  assert.equal(noAuth.status, 401);
});

test('POST /call/end：缺 sessionId → 400', async () => {
  const res = await fetch(`${base}/call/end`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ callId: 'c1' }),
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).code, 'call_session_required');
});

test('POST /call/end：记结束时间、回欠着的条数、不取消任务', async () => {
  ledger.reset();
  ledger.touch({ sessionId: 's1', callId: 'c-end', at: T0 });
  cancelCalls.length = 0;

  const res = await fetch(`${base}/call/end`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ sessionId: 's1', callId: 'c-end' }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.callId, 'c-end');
  assert.ok(body.endedAt, '要点上结束时间');
  assert.equal(body.pendingResults, 2, '只有 done 与 failed 是「通话开始后完成的终态」');
  assert.equal(cancelCalls.length, 0, '挂断不取消任何任务');
});

test('POST /call/end：未知 callId 不编造条数、不落记录', async () => {
  const before = fs.readFileSync(LEDGER_FILE, 'utf8');
  const res = await fetch(`${base}/call/end`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ sessionId: 'nobody', callId: 'call_not_seen' }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.pendingResults, 0);
  assert.equal(body.callId, null);
  assert.equal(fs.readFileSync(LEDGER_FILE, 'utf8'), before, '没记录就不该写盘');
});

test('POST /call/end：拿旧 callId 来结束，不能记到最新那通电话头上', async () => {
  ledger.reset();
  ledger.touch({ sessionId: 's1', callId: 'c-live', at: T0 });

  const res = await fetch(`${base}/call/end`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ sessionId: 's1', callId: 'call_stale' }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.callId, null);
  assert.equal(body.pendingResults, 0);

  const live = ledger.pending({ sessionId: 's1', tasks: Object.values(tasks) });
  assert.equal(live.callId, 'c-live');
  assert.equal(live.endedAt, null, '真正的通话不该被旧 callId 记成已结束');
});

test('GET /call/pending：报出条数与摘要，announce 播过的被排除', async () => {
  ledger.reset();
  ledger.touch({ sessionId: 's1', callId: 'c-pend', at: T0 });

  const first = await fetch(`${base}/call/pending?sessionId=s1`, { headers: auth });
  const firstBody = await first.json();
  assert.equal(first.status, 200);
  assert.equal(firstBody.count, 2, 'running 不是终态，before 在通话开始前');
  assert.equal(firstBody.callId, 'c-pend');
  assert.ok(
    firstBody.items.every(item => item.taskId && item.summary !== undefined),
    '每条都要给 taskId 与摘要'
  );

  // 通话里播过 done → 下次不再提示它。
  const announced = await fetch(`${base}/call/announce`, {
    method: 'POST',
    headers: auth,
    body: JSON.stringify({ sessionId: 's1', callId: 'c-pend', taskIds: ['done'] }),
  });
  assert.equal(announced.status, 200);

  const afterAnnounce = await (await fetch(`${base}/call/pending?sessionId=s1`, { headers: auth })).json();
  assert.equal(afterAnnounce.count, 1);
  assert.equal(afterAnnounce.items[0].taskId, 'failed');
});

test('GET /call/pending：ack=1 之后清零，新完成的结果还会再提示', async () => {
  ledger.reset();
  ledger.touch({ sessionId: 's1', callId: 'c-ack', at: T0 });

  const acked = await fetch(`${base}/call/pending?sessionId=s1&ack=1`, { headers: auth });
  const ackedBody = await acked.json();
  assert.equal(ackedBody.count, 2, 'ack 只表示已展示，返回的仍是这次要提示的内容');

  const again = await (await fetch(`${base}/call/pending?sessionId=s1`, { headers: auth })).json();
  assert.equal(again.count, 0, '同一条结果不重复提示');

  // 挂断后又完成一个：仍然要提示，而且只提示这一条。
  tasks.later = {
    taskId: 'later',
    parentSessionId: 's1',
    status: 'completed',
    goal: '挂断后才完成',
    completedAt: at(300),
    result: { summary: '这个要提示' },
  };
  const later = await (await fetch(`${base}/call/pending?sessionId=s1`, { headers: auth })).json();
  assert.equal(later.count, 1);
  assert.equal(later.items[0].taskId, 'later');
});

test('GET /call/pending：别的会话没有通话记录 → 0', async () => {
  const res = await (await fetch(`${base}/call/pending?sessionId=s2`, { headers: auth })).json();
  assert.equal(res.count, 0);
  assert.equal(res.callId, null);
});

test('台账落盘后可被新实例读回（进程重启不丢提示）', () => {
  ledger.reset();
  ledger.touch({ sessionId: 's1', callId: 'c-disk', at: T0 });
  ledger.markAnnounced({ sessionId: 's1', callId: 'c-disk', taskIds: ['done'] });
  ledger.end({ sessionId: 's1', callId: 'c-disk', at: T0 + 90000, tasks: [] });

  const reopened = createCallLedger({ file: LEDGER_FILE, now: () => T0 + 200000 });
  const result = reopened.pending({ sessionId: 's1', tasks: Object.values(tasks) });
  assert.equal(result.callId, 'c-disk');
  assert.ok(result.count >= 1, '重开后仍能报出待提示结果');
});
