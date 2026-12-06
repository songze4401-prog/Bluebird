/* global __dirname, Buffer */
/**
 * P1 追问的任务层：完成态校验、次数上限、并发上限、用户隔离、记录清理。
 * 模型与产物库都用桩；时间线由流水线桩写入产物桩。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-video-ask-jobs-'));
process.env.BLUEBIRD_DATA_DIR = TMP;
process.env.BLUEBIRD_VIDEO_ASK_PER_JOB = '2';
process.env.DEEPSEEK_API_KEY = '';

const jobs = require('../server/video/jobs');

const VIDEO_DIR = path.join(TMP, 'video');
const control = { behavior: 'ok', askMode: 'ok', askDelay: 0, askCalls: 0 };

const artifacts = { contents: new Map(), orphaned: [] };

const artifactStub = {
  persist(input) {
    const id = `art-${input.runId}`;
    artifacts.contents.set(id, { id, version: 1, kind: input.kind, content: input.content });
    return { id, version: 1, kind: input.kind };
  },
  confirmRefs() {
    return [];
  },
  readContent(id) {
    const item = artifacts.contents.get(id);
    if (!item) {
      const error = new Error('产物不存在');
      error.code = 'artifact_not_found';
      throw error;
    }
    return item;
  },
  markOrphan(id, options) {
    artifacts.orphaned.push({ id, options });
    return { id };
  },
};

const TIMELINE = [
  { start: 12, end: 18, text: '一个人走到桌边拿起杯子喝水', confidence: 0.9 },
  { start: 24, end: 30, text: '两人在画面右侧交谈', confidence: 0.7 },
];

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

function cancelledError() {
  const error = new Error('cancelled');
  error.code = 'video_cancelled';
  return error;
}

async function stubPipeline({ signal, onStage }) {
  onStage('probing');
  onStage('extracting', { frames: 2, durationSec: 30 });
  onStage('analyzing', { frames: 2, batches: 1, batchesDone: 0 });
  if (control.behavior === 'hang') {
    await new Promise((resolve, reject) => {
      const fail = () => reject(cancelledError());
      if (signal && signal.aborted) return fail();
      if (signal) signal.addEventListener('abort', fail, { once: true });
    });
  }
  onStage('analyzing', { frames: 2, batches: 1, batchesDone: 1 });
  onStage('indexing', { events: 2 });
  return {
    timeline: TIMELINE,
    partial: false,
    failures: [],
    meta: { durationSec: 30, width: 640, height: 360, hasAudio: false },
    usage: null,
    frames: { extracted: 2, planned: 2 },
    batches: { total: 1, completed: 1 },
  };
}

async function stubAsk({ timeline }) {
  control.askCalls += 1;
  if (control.askDelay) await delay(control.askDelay);
  if (control.askMode === 'fail') {
    const error = new Error('模型失败');
    error.code = 'video_model_failed';
    throw error;
  }
  const first = timeline[0];
  return {
    answer: '第 12 到 18 秒，一个人拿起杯子喝水。',
    citations: [{ start: first.start, end: first.end, text: first.text }],
    verified: true,
    windows: [first],
    model: 'stub-ask',
    usage: null,
  };
}

function mp4Head() {
  const buf = Buffer.alloc(32);
  buf.writeUInt32BE(24, 0);
  buf.write('ftyp', 4, 'latin1');
  buf.write('isom', 8, 'latin1');
  return buf;
}

function makeUpload() {
  fs.mkdirSync(jobs.UPLOAD_DIR, { recursive: true });
  const full = jobs.uploadPathFor(`upload-${Math.random().toString(16).slice(2)}`, 'mp4');
  fs.writeFileSync(full, mp4Head());
  return full;
}

function create(userId = 'u1') {
  return jobs.createJob({
    userId,
    uploadPath: makeUpload(),
    uploadBytes: 32,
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
  jobs._setAskRunnerForTests(stubAsk);
  jobs._setArtifactStoreForTests(artifactStub);
  control.behavior = 'ok';
  control.askMode = 'ok';
  control.askDelay = 0;
  control.askCalls = 0;
  artifacts.contents = new Map();
  artifacts.orphaned = [];
}

async function teardown() {
  jobs.shutdown();
  await delay(60);
  reset();
}

test.beforeEach(() => reset());
test.afterEach(() => teardown());

test('任务未完成时拒绝追问', async () => {
  control.behavior = 'hang';
  const created = create();
  await waitFor(() => jobs.getJob(created.id).status === 'analyzing');
  await assert.rejects(
    () => jobs.ask(created.id, 'u1', '谁拿起了杯子'),
    error => error.code === 'video_job_not_done' && error.status === 409
  );
  jobs.cancel(created.id, 'u1');
});

test('完成的任务可追问，回答带原始时间引用并落盘', async () => {
  const created = await doneJob();
  const record = await jobs.ask(created.id, 'u1', '谁拿起了杯子');

  assert.equal(record.answer, '第 12 到 18 秒，一个人拿起杯子喝水。');
  assert.equal(record.verified, true);
  assert.equal(record.citations[0].start, 12);
  assert.equal(record.windowsUsed, 1);
  assert.equal(typeof record.id, 'string');

  const listed = jobs.listAsks(created.id, 'u1');
  assert.equal(listed.length, 1);
  const stored = JSON.parse(fs.readFileSync(jobs.ASKS_FILE, 'utf8'));
  assert.equal(stored.asks[created.id].length, 1);
  assert.equal(stored.asks[created.id][0].question, '谁拿起了杯子');
});

test('追问次数上限：达到上限后返回 429', async () => {
  const created = await doneJob();
  await jobs.ask(created.id, 'u1', '谁拿起了杯子');
  await jobs.ask(created.id, 'u1', '两人在做什么');
  await assert.rejects(
    () => jobs.ask(created.id, 'u1', '再问一次'),
    error => error.code === 'video_ask_limit' && error.status === 429
  );
  assert.equal(control.askCalls, 2);
});

test('并发追问同样受上限约束，不能绕过计数', async () => {
  const created = await doneJob();
  control.askDelay = 80;

  const results = await Promise.allSettled([
    jobs.ask(created.id, 'u1', '谁拿起了杯子'),
    jobs.ask(created.id, 'u1', '两人在做什么'),
    jobs.ask(created.id, 'u1', '第三问'),
  ]);

  const fulfilled = results.filter(item => item.status === 'fulfilled');
  const rejected = results.filter(item => item.status === 'rejected');
  assert.equal(fulfilled.length, 2);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.code, 'video_ask_limit');
});

test('用户隔离：别人的任务追问返回 404', async () => {
  const created = await doneJob('u1');
  await assert.rejects(
    () => jobs.ask(created.id, 'u2', '谁拿起了杯子'),
    error => error.code === 'video_job_not_found' && error.status === 404
  );
  assert.throws(
    () => jobs.listAsks(created.id, 'u2'),
    error => error.code === 'video_job_not_found'
  );
});

test('产物正文不可读时给出确定错误，不返回空答案', async () => {
  const created = await doneJob();
  jobs._setArtifactStoreForTests({
    ...artifactStub,
    readContent() {
      const error = new Error('正文缺失');
      error.code = 'artifact_content_missing';
      throw error;
    },
  });
  await assert.rejects(
    () => jobs.ask(created.id, 'u1', '谁拿起了杯子'),
    error => error.code === 'video_result_unavailable' && error.status === 500
  );
});

test('模型失败原样冒泡为 video_model_failed，不写入追问记录', async () => {
  const created = await doneJob();
  control.askMode = 'fail';
  await assert.rejects(
    () => jobs.ask(created.id, 'u1', '谁拿起了杯子'),
    error => error.code === 'video_model_failed'
  );
  assert.equal(jobs.listAsks(created.id, 'u1').length, 0);
});

test('删除任务时追问记录一并清理', async () => {
  const created = await doneJob();
  await jobs.ask(created.id, 'u1', '谁拿起了杯子');
  assert.equal(jobs.listAsks(created.id, 'u1').length, 1);

  jobs.remove(created.id, 'u1');
  const stored = JSON.parse(fs.readFileSync(jobs.ASKS_FILE, 'utf8'));
  assert.equal(stored.asks[created.id], undefined);
});

test('读取时间线：完成态返回事件，未完成与越权分别 409 / 404', async () => {
  control.behavior = 'hang';
  const running = create();
  await waitFor(() => jobs.getJob(running.id).status === 'analyzing');
  assert.throws(
    () => jobs.getTimeline(running.id, 'u1'),
    error => error.code === 'video_job_not_done' && error.status === 409
  );
  jobs.cancel(running.id, 'u1');
  await waitFor(() => jobs.getJob(running.id).status === 'cancelled');

  control.behavior = 'ok';
  const created = await doneJob();
  const result = jobs.getTimeline(created.id, 'u1');
  assert.equal(result.timeline.length, 2);
  assert.equal(result.timeline[0].start, 12);
  assert.equal(result.partial, false);
  assert.equal(result.meta.durationSec, 30);
  assert.equal(result.failureCount, 0);

  assert.throws(
    () => jobs.getTimeline(created.id, 'u2'),
    error => error.code === 'video_job_not_found' && error.status === 404
  );
});

test('追问进行中任务被删除时，不把历史写回已删除任务', async () => {
  const created = await doneJob();
  control.askDelay = 80;
  const pending = jobs.ask(created.id, 'u1', '谁拿起了杯子');

  await delay(20);
  assert.equal(jobs.remove(created.id, 'u1'), true);

  const record = await pending;
  assert.equal(typeof record.id, 'string');
  const stored = fs.existsSync(jobs.ASKS_FILE)
    ? JSON.parse(fs.readFileSync(jobs.ASKS_FILE, 'utf8'))
    : { asks: {} };
  assert.equal(stored.asks[created.id], undefined);
});

test('启动恢复会清理已不存在任务的追问记录', async () => {
  fs.mkdirSync(VIDEO_DIR, { recursive: true });
  fs.writeFileSync(
    jobs.ASKS_FILE,
    JSON.stringify({
      version: 1,
      asks: {
        ghost: [{ id: 'a1', question: '旧问题', answer: '旧答案', citations: [] }],
      },
    })
  );
  jobs._resetForTests();
  jobs._setPipelineForTests(stubPipeline);
  jobs._setAskRunnerForTests(stubAsk);
  jobs._setArtifactStoreForTests(artifactStub);

  const recovered = jobs.recover();
  assert.equal(recovered.prunedAsks, 1);
  const stored = JSON.parse(fs.readFileSync(jobs.ASKS_FILE, 'utf8'));
  assert.deepEqual(stored.asks, {});
});
