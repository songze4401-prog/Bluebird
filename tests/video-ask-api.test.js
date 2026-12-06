/* global Buffer, process */
/**
 * P1 追问路由：JSON body 解析、完成态校验、上限、审计。
 * 真实 http 请求；模型与产物为桩。
 */
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert');
const express = require('express');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-video-ask-api-'));
process.env.BLUEBIRD_DATA_DIR = TMP;
process.env.BLUEBIRD_VIDEO_ASK_PER_JOB = '1';
process.env.DEEPSEEK_API_KEY = '';

const jobs = require('../server/video/jobs');
const { createVideoRouter } = require('../server/routes/video');
const { CONFIG } = require('../server/video/config');

const AUDIT = [];
const control = { behavior: 'ok' };
const contents = new Map();

const artifactStub = {
  persist(input) {
    const id = `art-${input.runId}`;
    contents.set(id, { id, version: 1, kind: input.kind, content: input.content });
    return { id, version: 1, kind: input.kind };
  },
  confirmRefs: () => [],
  readContent(id) {
    const item = contents.get(id);
    if (!item) {
      const error = new Error('missing');
      error.code = 'artifact_not_found';
      throw error;
    }
    return item;
  },
  markOrphan: () => ({}),
};

async function stubPipeline({ signal, onStage }) {
  onStage('probing');
  onStage('extracting', { frames: 2, durationSec: 20 });
  onStage('analyzing', { frames: 2, batches: 1, batchesDone: 0 });
  if (control.behavior === 'hang') {
    await new Promise((resolve, reject) => {
      const fail = () => {
        const error = new Error('cancelled');
        error.code = 'video_cancelled';
        reject(error);
      };
      if (signal && signal.aborted) return fail();
      if (signal) signal.addEventListener('abort', fail, { once: true });
    });
  }
  onStage('analyzing', { frames: 2, batches: 1, batchesDone: 1 });
  onStage('indexing', { events: 1 });
  return {
    timeline: [{ start: 8, end: 14, text: '一个人推开门走进房间', confidence: 0.9 }],
    partial: false,
    failures: [],
    meta: { durationSec: 20, width: 640, height: 360, hasAudio: false },
    usage: null,
    frames: { extracted: 2, planned: 2 },
    batches: { total: 1, completed: 1 },
  };
}

async function stubAsk({ timeline }) {
  return {
    answer: '第 8 到 14 秒，一个人推开门走进房间。',
    citations: [{ start: timeline[0].start, end: timeline[0].end, text: timeline[0].text }],
    verified: true,
    windows: [timeline[0]],
    model: 'stub-ask',
    usage: null,
  };
}

async function stubDeepExtract({ timestamps, outDir }) {
  fs.mkdirSync(outDir, { recursive: true });
  return {
    frames: timestamps.map((atSec, index) => ({
      atSec,
      path: path.join(outDir, `deep-${index}.jpg`),
      bytes: 8,
    })),
    failures: [],
  };
}

async function stubDeepAnalyze() {
  return {
    events: [{ start: 9, end: 10.5, text: '门被推开，一个人走进来', confidence: 0.95 }],
    usage: null,
  };
}

async function stubDeepAnswer() {
  return {
    answer: '第 9 到 10.5 秒，门被推开，一个人走进来。',
    citations: [{ start: 9, end: 10.5, text: '门被推开，一个人走进来' }],
    verified: true,
    windows: [{ start: 9, end: 10.5 }],
    model: 'stub-deep',
    usage: null,
  };
}

let server;
let base;

function mp4Body() {
  const buf = Buffer.alloc(96);
  buf.writeUInt32BE(24, 0);
  buf.write('ftyp', 4, 'latin1');
  buf.write('isom', 8, 'latin1');
  return buf;
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function waitFor(check, { timeout = 5000, interval = 20 } = {}) {
  const started = Date.now();
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() - started > timeout) throw new Error('waitFor 超时');
    await delay(interval);
  }
}

async function upload(user = 'u1') {
  const res = await fetch(`${base}/video/jobs`, {
    method: 'POST',
    headers: { 'content-type': 'video/mp4', 'x-user': user },
    body: mp4Body(),
  });
  assert.equal(res.status, 202);
  return (await res.json()).job;
}

async function askJob(id, question, user = 'u1') {
  const res = await fetch(`${base}/video/jobs/${id}/ask`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-user': user },
    body: JSON.stringify({ question }),
  });
  const payload = await res.json().catch(() => ({}));
  return { status: res.status, payload };
}

test.before(async () => {
  const app = express();
  app.use(
    '/video',
    createVideoRouter({
      requireAuth: (req, res, next) => next(),
      auditAction: (req, action) => AUDIT.push(action),
      resolveUserId: req => req.headers['x-user'] || 'u1',
      jobStore: jobs,
      limits: CONFIG,
    })
  );
  server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;

  fs.rmSync(path.join(TMP, 'video'), { recursive: true, force: true });
  jobs._resetForTests();
  jobs._setPipelineForTests(stubPipeline);
  jobs._setAskRunnerForTests(stubAsk);
  jobs._setDeepDepsForTests({
    extractFrames: stubDeepExtract,
    analyzeFrames: stubDeepAnalyze,
    answerQuestion: stubDeepAnswer,
  });
  jobs._setArtifactStoreForTests(artifactStub);
});

test.after(async () => {
  jobs.shutdown();
  await delay(50);
  await new Promise(resolve => server.close(resolve));
});

test.beforeEach(() => {
  control.behavior = 'ok';
  AUDIT.length = 0;
});

test('完成的任务可直接读取画面时间线', async () => {
  const job = await upload();
  await waitFor(() => jobs.getJob(job.id).status === 'done');

  const res = await fetch(`${base}/video/jobs/${job.id}/timeline`, {
    headers: { 'x-user': 'u1' },
  });
  assert.equal(res.status, 200);
  const payload = await res.json();
  assert.equal(payload.timeline.length, 1);
  assert.equal(payload.timeline[0].start, 8);
  assert.equal(payload.timeline[0].text, '一个人推开门走进房间');
  assert.equal(payload.partial, false);
});

test('未知任务追问 404', async () => {
  const result = await askJob('nope', '谁走进了房间');
  assert.equal(result.status, 404);
  assert.equal(result.payload.code, 'video_job_not_found');
});

test('缺少 question 与非法 JSON 分别返回 400', async () => {
  const job = await upload();
  await waitFor(() => jobs.getJob(job.id).status === 'done');

  const missing = await fetch(`${base}/video/jobs/${job.id}/ask`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-user': 'u1' },
    body: JSON.stringify({}),
  });
  assert.equal(missing.status, 400);
  assert.equal((await missing.json()).code, 'video_question_invalid');

  const broken = await fetch(`${base}/video/jobs/${job.id}/ask`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-user': 'u1' },
    body: '{not json',
  });
  assert.equal(broken.status, 400);
  assert.equal((await broken.json()).code, 'video_invalid_json');
});

test('任务未完成时追问 409', async () => {
  control.behavior = 'hang';
  const job = await upload();
  await waitFor(() => jobs.getJob(job.id).status === 'analyzing');

  const result = await askJob(job.id, '谁走进了房间');
  assert.equal(result.status, 409);
  assert.equal(result.payload.code, 'video_job_not_done');

  jobs.cancel(job.id, 'u1');
  await waitFor(() => jobs.getJob(job.id).status === 'cancelled');
});

test('完成的任务追问返回带引用的答案，并可查询历史', async () => {
  const job = await upload();
  await waitFor(() => jobs.getJob(job.id).status === 'done');

  const result = await askJob(job.id, '谁走进了房间');
  assert.equal(result.status, 200);
  assert.equal(result.payload.ok, true);
  assert.equal(result.payload.ask.verified, true);
  assert.equal(result.payload.ask.citations[0].start, 8);
  assert.ok(AUDIT.includes('video.ask'));

  const history = await fetch(`${base}/video/jobs/${job.id}/asks`, {
    headers: { 'x-user': 'u1' },
  });
  assert.equal(history.status, 200);
  const listed = await history.json();
  assert.equal(listed.asks.length, 1);
  assert.equal(listed.asks[0].question, '谁走进了房间');
});

test('deep=true 走局部重采样并返回深度信息', async () => {
  const job = await upload();
  await waitFor(() => jobs.getJob(job.id).status === 'done');

  const res = await fetch(`${base}/video/jobs/${job.id}/ask`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-user': 'u1' },
    body: JSON.stringify({ question: '谁推开了门', deep: true }),
  });
  assert.equal(res.status, 200);
  const payload = await res.json();
  assert.equal(payload.ask.deep.used, true);
  assert.equal(payload.ask.deep.verified, true);
  assert.equal(payload.ask.deep.artifact.kind, 'video_deep_scan');
  assert.ok(payload.ask.answer.includes('门被推开'));
  assert.ok(payload.ask.citations[0].start >= 9);
});

test('追问次数达到上限返回 429', async () => {
  const job = await upload();
  await waitFor(() => jobs.getJob(job.id).status === 'done');

  const first = await askJob(job.id, '谁走进了房间');
  assert.equal(first.status, 200);

  const second = await askJob(job.id, '再说一次');
  assert.equal(second.status, 429);
  assert.equal(second.payload.code, 'video_ask_limit');
});

test('用户隔离：换用户追问同一任务返回 404', async () => {
  const job = await upload('u1');
  await waitFor(() => jobs.getJob(job.id).status === 'done');

  const result = await askJob(job.id, '谁走进了房间', 'u2');
  assert.equal(result.status, 404);
});
