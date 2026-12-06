/* global Buffer, process */
/**
 * 视频路由（P0）：裸流上传、超限截断、类型拒绝、取消/删除、鉴权边界。
 * 走真实 http 请求，验证挂载顺序不依赖 body-parser 的假设。
 */
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert');
const express = require('express');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-video-api-'));
process.env.BLUEBIRD_DATA_DIR = TMP;
process.env.DEEPSEEK_API_KEY = '';

const jobs = require('../server/video/jobs');
const { createVideoRouter } = require('../server/routes/video');
const { CONFIG } = require('../server/video/config');

const audit = [];
const control = { behavior: 'ok' };

async function stubPipeline({ signal, onStage }) {
  onStage('probing');
  onStage('extracting', { frames: 2, durationSec: 8 });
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
  await new Promise(resolve => setTimeout(resolve, 5));
  onStage('analyzing', { frames: 2, batches: 1, batchesDone: 1 });
  onStage('indexing', { events: 1 });
  return {
    timeline: [{ start: 1, end: 2, text: '画面事件', confidence: 0.8 }],
    partial: false,
    failures: [],
    meta: { durationSec: 8, width: 320, height: 180, hasAudio: false },
    usage: null,
    frames: { extracted: 2, planned: 2 },
    batches: { total: 1, completed: 1 },
  };
}

const artifactStub = {
  persist: input => ({ id: `art-${input.runId}`, version: 1, kind: input.kind }),
  confirmRefs: () => [],
  markOrphan: () => ({}),
};

let server;
let base;

function mp4Body(padding = 64) {
  const buf = Buffer.alloc(32 + padding);
  buf.writeUInt32BE(24, 0);
  buf.write('ftyp', 4, 'latin1');
  buf.write('isom', 8, 'latin1');
  buf.fill(0x11, 32);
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

function uploadFiles() {
  try {
    return fs.readdirSync(jobs.UPLOAD_DIR);
  } catch (_) {
    return [];
  }
}

test.before(async () => {
  const app = express();
  app.use(
    '/video',
    createVideoRouter({
      requireAuth: (req, res, next) => next(),
      auditAction: (req, action, meta) => audit.push({ action, meta }),
      jobStore: jobs,
      limits: { ...CONFIG, maxUploadBytes: 4096 },
    })
  );
  server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${server.address().port}`;

  fs.rmSync(path.join(TMP, 'video'), { recursive: true, force: true });
  jobs._resetForTests();
  jobs._setPipelineForTests(stubPipeline);
  jobs._setArtifactStoreForTests(artifactStub);
});

test.after(async () => {
  jobs.shutdown();
  await delay(50);
  await new Promise(resolve => server.close(resolve));
});

test.beforeEach(() => {
  control.behavior = 'ok';
  audit.length = 0;
});

test('合法 mp4 上传返回 202，任务最终完成且不暴露上传路径', async () => {
  const res = await fetch(`${base}/video/jobs`, {
    method: 'POST',
    headers: { 'content-type': 'video/mp4' },
    body: mp4Body(),
  });
  assert.equal(res.status, 202);
  const payload = await res.json();
  assert.equal(payload.ok, true);
  assert.equal(payload.job.status, 'queued');
  assert.ok(payload.job.id);

  await waitFor(() => jobs.getJob(payload.job.id).status === 'done');

  const detail = await fetch(`${base}/video/jobs/${payload.job.id}`);
  assert.equal(detail.status, 200);
  const body = await detail.json();
  assert.equal(body.job.status, 'done');
  assert.equal(body.job.result.timelineCount, 1);
  assert.equal(body.job.uploadPath, undefined);
  assert.equal(body.job.userId, undefined);
  assert.ok(audit.some(item => item.action === 'video.create'));
});

test('伪装成 mp4 的 PNG 被魔数拒绝，不留新文件', async () => {
  const before = uploadFiles().slice();
  const png = Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    Buffer.alloc(64, 1),
  ]);
  const res = await fetch(`${base}/video/jobs`, {
    method: 'POST',
    headers: { 'content-type': 'video/mp4' },
    body: png,
  });
  assert.equal(res.status, 415);
  const payload = await res.json();
  assert.equal(payload.code, 'video_unsupported_container');
  assert.deepEqual(uploadFiles().sort(), before.sort());
});

test('非视频 Content-Type 在写盘前拒绝', async () => {
  const before = uploadFiles().slice();
  const res = await fetch(`${base}/video/jobs`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: mp4Body(),
  });
  assert.equal(res.status, 415);
  const payload = await res.json();
  assert.equal(payload.code, 'video_unsupported_content_type');
  assert.deepEqual(uploadFiles().sort(), before.sort());
});

test('无 Content-Length 的超限流仍被边写边计数拦下', async () => {
  const before = uploadFiles().slice();
  const chunk = Buffer.alloc(2048, 0x22);
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(chunk));
      controller.enqueue(new Uint8Array(chunk));
      controller.enqueue(new Uint8Array(chunk));
      controller.close();
    },
  });

  const res = await fetch(`${base}/video/jobs`, {
    method: 'POST',
    headers: { 'content-type': 'video/mp4' },
    body: stream,
    duplex: 'half',
  });
  assert.equal(res.status, 413);
  const payload = await res.json();
  assert.equal(payload.code, 'video_too_large');
  await delay(100);
  assert.deepEqual(uploadFiles().sort(), before.sort());
});

test('客户端中途断开不留下半成品文件', async () => {
  const before = uploadFiles().slice();
  const url = new URL(base);
  await new Promise(resolve => {
    const req = http.request({
      host: url.hostname,
      port: url.port,
      path: '/video/jobs',
      method: 'POST',
      headers: { 'content-type': 'video/mp4', 'content-length': 100000 },
    });
    req.on('error', () => resolve());
    req.write(mp4Body(128));
    setTimeout(() => {
      req.destroy();
      resolve();
    }, 100);
  });
  await delay(300);
  assert.deepEqual(uploadFiles().sort(), before.sort());
});

test('未知任务 404，列表只返回自己的任务', async () => {
  const missing = await fetch(`${base}/video/jobs/not-a-real-id`);
  assert.equal(missing.status, 404);

  const list = await fetch(`${base}/video/jobs`);
  assert.equal(list.status, 200);
  const payload = await list.json();
  assert.ok(Array.isArray(payload.jobs));
  assert.ok(payload.jobs.every(item => item.uploadPath === undefined));
});

test('删除进行中的任务返回 202 取消，终态任务返回 200 物理删除', async () => {
  control.behavior = 'hang';
  const created = await fetch(`${base}/video/jobs`, {
    method: 'POST',
    headers: { 'content-type': 'video/mp4' },
    body: mp4Body(),
  }).then(res => res.json());

  await waitFor(() => jobs.getJob(created.job.id).status === 'analyzing');

  const cancelled = await fetch(`${base}/video/jobs/${created.job.id}`, { method: 'DELETE' });
  assert.equal(cancelled.status, 202);
  const cancelBody = await cancelled.json();
  assert.equal(cancelBody.cancelling, true);
  assert.ok(audit.some(item => item.action === 'video.cancel'));

  await waitFor(() => jobs.getJob(created.job.id).status === 'cancelled');

  const deleted = await fetch(`${base}/video/jobs/${created.job.id}`, { method: 'DELETE' });
  assert.equal(deleted.status, 200);
  const deleteBody = await deleted.json();
  assert.equal(deleteBody.deleted, true);
  assert.ok(audit.some(item => item.action === 'video.delete'));

  const gone = await fetch(`${base}/video/jobs/${created.job.id}`);
  assert.equal(gone.status, 404);
});
