/* global __dirname, Buffer, process */
/**
 * P3 配额与任务层接线：任务数/流量/追问/深度分别拦截；统计与配额快照。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-video-quota-jobs-'));
process.env.BLUEBIRD_DATA_DIR = TMP;
process.env.BLUEBIRD_VIDEO_QUOTA_JOBS_PER_DAY = '3';
process.env.BLUEBIRD_VIDEO_QUOTA_UPLOAD_BYTES_PER_DAY = '2097152';
process.env.BLUEBIRD_VIDEO_QUOTA_ASKS_PER_DAY = '2';
process.env.BLUEBIRD_VIDEO_QUOTA_DEEP_PER_DAY = '1';
process.env.DEEPSEEK_API_KEY = '';

const jobs = require('../server/video/jobs');
const quota = require('../server/video/quota');

const VIDEO_DIR = path.join(TMP, 'video');

const artifacts = { contents: new Map() };
const artifactStub = {
  persist(input) {
    const id = `art-${input.runId}`;
    artifacts.contents.set(id, { id, version: 1, kind: input.kind, content: input.content });
    return { id, version: 1, kind: input.kind };
  },
  confirmRefs: () => [],
  readContent(id) {
    const item = artifacts.contents.get(id);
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

async function baseAsk() {
  return {
    answer: '答案',
    citations: [{ start: 2, end: 4, text: '事件' }],
    verified: true,
    windows: [{ start: 2, end: 4, text: '事件' }],
    usage: null,
  };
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

function create(userId = 'u1', bytes = 32) {
  fs.mkdirSync(jobs.UPLOAD_DIR, { recursive: true });
  const uploadPath = jobs.uploadPathFor(`upload-${Math.random().toString(16).slice(2)}`, 'mp4');
  fs.writeFileSync(uploadPath, Buffer.alloc(bytes));
  return jobs.createJob({
    userId,
    uploadPath,
    uploadBytes: bytes,
    container: 'mp4',
    mime: 'video/mp4',
  });
}

async function doneJob(userId = 'u1') {
  const created = create(userId);
  await waitFor(() => jobs.getJob(created.id).status === 'done');
  return created;
}

function reset() {
  fs.rmSync(VIDEO_DIR, { recursive: true, force: true });
  jobs._resetForTests();
  jobs._setPipelineForTests(stubPipeline);
  jobs._setAskRunnerForTests(baseAsk);
  jobs._setArtifactStoreForTests(artifactStub);
  artifacts.contents = new Map();
}

async function teardown() {
  jobs.shutdown();
  await delay(50);
  reset();
}

test.beforeEach(() => reset());
test.afterEach(() => teardown());

test('任务数配额：超过每日上限拒绝入队', () => {
  create();
  create();
  create();
  assert.throws(
    () => create(),
    error =>
      error.code === 'video_quota_exceeded' &&
      error.status === 429 &&
      error.detail === 'jobs:3/3'
  );
  assert.equal(quota.snapshot('u1').used.jobs, 3);
});

test('上传流量配额：按字节累计，超限拒绝', () => {
  create('u1', 1572864);
  assert.throws(
    () => create('u1', 1572864),
    error => error.code === 'video_quota_exceeded' && error.detail.startsWith('bytes:')
  );
});

test('追问日配额：到上限后不再进入模型调用', async () => {
  const created = await doneJob();
  quota.consume('u1', { asks: 2 });
  await assert.rejects(
    () => jobs.ask(created.id, 'u1', '谁出现了'),
    error => error.code === 'video_quota_exceeded' && error.detail === 'asks:2/2'
  );
});

test('深度配额：深度次数用完后普通追问仍可用，深度请求被拒', async () => {
  const created = await doneJob();
  quota.consume('u1', { deep: 1 });

  await assert.rejects(
    () => jobs.ask(created.id, 'u1', '谁出现了', { deep: true }),
    error => error.code === 'video_quota_exceeded' && error.detail === 'deep:1/1'
  );

  const plain = await jobs.ask(created.id, 'u1', '谁出现了');
  assert.equal(plain.answer, '答案');
});

test('统计按用户聚合，失败码与平均耗时口径固定', async () => {
  const created = await doneJob('u1');
  const job = jobs.getJob(created.id);
  assert.ok(job.finishedAt);

  const stats = jobs.statsForUser('u1');
  assert.equal(stats.total, 1);
  assert.deepEqual(stats.byStatus, { done: 1 });
  assert.equal(stats.uploadBytes, 32);
  assert.equal(stats.failureCodes.length, 0);
  assert.ok(Number.isFinite(stats.avgProcessingMs));
  assert.ok(stats.lastCreatedAt);

  assert.deepEqual(jobs.statsForUser('u2'), {
    total: 0,
    byStatus: {},
    uploadBytes: 0,
    failureCodes: [],
    avgProcessingMs: null,
    lastCreatedAt: null,
  });
});

test('配额快照返回当天用量与限额，供接口直接暴露', async () => {
  await doneJob();
  const snapshot = jobs.getQuota('u1');
  assert.equal(snapshot.used.jobs, 1);
  assert.equal(snapshot.used.bytes, 32);
  assert.equal(snapshot.limits.jobs, 3);
  assert.equal(snapshot.limits.deep, 1);
});
