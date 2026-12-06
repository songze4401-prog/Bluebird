/* global Buffer, process */
/**
 * P3 产品化接口：控制台静态页、配额快照、统计。
 */
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert');
const express = require('express');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-video-product-api-'));
process.env.BLUEBIRD_DATA_DIR = TMP;
process.env.DEEPSEEK_API_KEY = '';

const jobs = require('../server/video/jobs');
const { createVideoRouter } = require('../server/routes/video');
const { CONFIG } = require('../server/video/config');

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

async function stubPipeline({ onStage }) {
  onStage('probing');
  onStage('extracting', { frames: 1, durationSec: 10 });
  onStage('analyzing', { frames: 1, batches: 1, batchesDone: 1 });
  onStage('indexing', { events: 1 });
  return {
    timeline: [{ start: 2, end: 4, text: '事件', confidence: 0.8 }],
    partial: false,
    failures: [],
    meta: { durationSec: 10, width: 320, height: 180, hasAudio: false },
    usage: null,
    frames: { extracted: 1, planned: 1 },
    batches: { total: 1, completed: 1 },
    sampling: { mode: 'uniform', scenes: 0, fallback: null },
  };
}

let server;
let base;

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

function mp4Body() {
  const buf = Buffer.alloc(64);
  buf.writeUInt32BE(24, 0);
  buf.write('ftyp', 4, 'latin1');
  buf.write('isom', 8, 'latin1');
  return buf;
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

test.before(async () => {
  const app = express();
  app.use(
    '/video',
    createVideoRouter({
      requireAuth: (req, res, next) => next(),
      auditAction: () => {},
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
  jobs._setArtifactStoreForTests(artifactStub);
});

test.after(async () => {
  jobs.shutdown();
  await delay(50);
  await new Promise(resolve => server.close(resolve));
});

test('控制台页面：静态 HTML、无缓存、CSP 收紧、不含令牌', async () => {
  const res = await fetch(`${base}/video/console`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/html/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.match(res.headers.get('content-security-policy'), /default-src 'none'/);

  const html = await res.text();
  assert.ok(html.includes('视频分析控制台'));
  assert.ok(html.includes('id="jobs"'));
  assert.ok(html.includes('深度重采样'));
  assert.ok(!html.includes('BLUEBIRD_API_TOKEN='));
  assert.ok(!html.includes('smoke-token'));
});

test('配额接口返回当天用量，任务创建后计数增加', async () => {
  const before = await fetch(`${base}/video/quota`, { headers: { 'x-user': 'u1' } }).then(r => r.json());
  const beforeCount = before.quota.used.jobs;
  await upload('u1');
  const after = await fetch(`${base}/video/quota`, { headers: { 'x-user': 'u1' } }).then(r => r.json());
  assert.equal(after.quota.used.jobs, beforeCount + 1);
  assert.equal(after.quota.limits.jobs, CONFIG.quotaJobsPerDay);
});

test('统计接口按用户聚合，完成后计入 done 与平均耗时', async () => {
  const job = await upload('u1');
  await waitFor(() => jobs.getJob(job.id).status === 'done');

  const res = await fetch(`${base}/video/stats`, { headers: { 'x-user': 'u1' } });
  assert.equal(res.status, 200);
  const payload = await res.json();
  assert.ok(payload.stats.total >= 1);
  assert.ok(payload.stats.byStatus.done >= 1);
  assert.ok(payload.stats.uploadBytes >= 64);
  assert.ok(Number.isFinite(payload.stats.avgProcessingMs));

  const other = await fetch(`${base}/video/stats`, { headers: { 'x-user': 'u-nobody' } }).then(r => r.json());
  assert.equal(other.stats.total, 0);
});
