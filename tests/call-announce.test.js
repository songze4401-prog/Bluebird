/* global process */
/**
 * 通话播报（P2）：播报稿生成 + /call/announce 的归属校验与降级。
 * 文字规则用纯函数固定，端点只验边界；不碰真实任务/语音。
 */
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert');
const express = require('express');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-call-announce-'));
process.env.BLUEBIRD_DATA_DIR = TMP;

const { createCallRouter } = require('../server/routes/call');
const {
  ANNOUNCE_MAX_CHARS,
  buildAnnouncement,
  reasonText,
} = require('../server/call-announce');

const state = { voiceCalls: 0 };

const TASKS = {
  t1: {
    taskId: 't1',
    parentSessionId: 's1',
    status: 'completed',
    goal: '查明天北京天气',
    errorCode: null,
    result: { summary: '明天北京晴，12 到 22 度。' },
  },
  t2: {
    taskId: 't2',
    parentSessionId: 's1',
    status: 'failed',
    goal: '把文件写到工作区',
    errorCode: 'approval_rejected',
    result: null,
  },
  t3: {
    taskId: 't3',
    parentSessionId: 'other-session',
    status: 'completed',
    goal: '别人的任务',
    errorCode: null,
    result: { summary: '不该被这个会话听到' },
  },
};

const deps = {
  requireAuth: (req, res, next) => next(),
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
    getTask: id => TASKS[id] || null,
    listTasksScoped: () => [],
  },
  voiceConfig: { getConfig: () => ({ apiKey: 'k', enabled: true, mode: 'all' }) },
  voiceTts: {
    synthesize: async text => {
      state.voiceCalls += 1;
      return { url: `/voice/audio/${text.length}.wav`, cached: false };
    },
  },
  voiceAsr: { MAX_BYTES: 1024 * 1024, transcribe: async () => ({ text: '你好' }) },
  classifyError: error => ({
    status: error.status || 500,
    error: error.message,
    code: error.code || 'call_failed',
  }),
};

let server;
let base;

test.before(async () => {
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

test('播报稿：完成态复述结果摘要，失败态给原因', () => {
  const done = buildAnnouncement([TASKS.t1]);
  assert.match(done, /查明天北京天气/);
  assert.match(done, /晴/);
  assert.ok(done.endsWith('。'));

  const failed = buildAnnouncement([TASKS.t2]);
  assert.match(failed, /没查成/);
  assert.match(failed, /没同意/);
  assert.doesNotMatch(failed, /approval_rejected/);
});

test('播报稿：超时/取消/运行中都有人话，且不出现英文错误码', () => {
  assert.match(
    buildAnnouncement([{ status: 'timed_out', goal: '整理纪要' }]),
    /没查完，超时了/
  );
  assert.match(buildAnnouncement([{ status: 'cancelled', goal: '整理纪要' }]), /已经取消了/);
  assert.match(buildAnnouncement([{ status: 'running', goal: '查快递' }]), /还在查/);
  assert.equal(reasonText('weird_code'), '出了点问题');
});

test('播报稿：多条合并成一句，并硬限制在 200 字', () => {
  const merged = buildAnnouncement([TASKS.t1, TASKS.t2]);
  assert.match(merged, /^有两件事：/);

  const long = buildAnnouncement([
    {
      status: 'completed',
      goal: '调研一个特别长的需求名称用来测试截断逻辑是否正常工作',
      result: { summary: '很长的结果'.repeat(200) },
    },
  ]);
  assert.ok(Array.from(long).length <= ANNOUNCE_MAX_CHARS, '播报稿不得超过 200 字');
  assert.ok(long.endsWith('…。'), '截断后仍要有句号');
});

test('播报稿：空结果返回空串（调用方据此报错，而不是播空白）', () => {
  assert.equal(buildAnnouncement([]), '');
  assert.equal(buildAnnouncement(null), '');
});

test('announce：本会话任务返回播报稿与语音', async () => {
  const res = await fetch(`${base}/call/announce`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 's1', callId: 'c1', taskIds: ['t1', 't2'] }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.match(body.text, /两件事/);
  assert.equal(body.count, 2);
  assert.deepEqual(body.taskIds, ['t1', 't2']);
  assert.equal(body.voice.url.includes('/voice/audio/'), true);
  assert.equal(state.voiceCalls, 1);
});

test('announce：跨会话任务一律 404，不泄露别人的结果', async () => {
  const res = await fetch(`${base}/call/announce`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 's1', taskIds: ['t3', 'missing'] }),
  });
  assert.equal(res.status, 404);
  assert.equal((await res.json()).code, 'call_task_not_found');
});

test('announce：缺 sessionId / taskIds 分别 400', async () => {
  const noSession = await fetch(`${base}/call/announce`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ taskIds: ['t1'] }),
  });
  assert.equal(noSession.status, 400);
  assert.equal((await noSession.json()).code, 'call_session_required');

  const noIds = await fetch(`${base}/call/announce`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 's1', taskIds: [] }),
  });
  assert.equal(noIds.status, 400);
  assert.equal((await noIds.json()).code, 'call_task_ids_required');
});

test('announce：TTS 失败仍返回文字稿，只标记 voiceError', async () => {
  const app = express();
  app.use(express.json());
  const broken = createCallRouter({
    ...deps,
    voiceTts: {
      synthesize: async () => {
        const error = new Error('合成挂了');
        error.code = 'voice_upstream_error';
        throw error;
      },
    },
  });
  app.use('/call', broken);
  const srv = http.createServer(app);
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const res = await fetch(`http://127.0.0.1:${srv.address().port}/call/announce`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 's1', taskIds: ['t1'] }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.voice, null);
  assert.equal(body.voiceError, 'voice_upstream_error');
  assert.match(body.text, /晴/);
  await new Promise(resolve => srv.close(resolve));
});
