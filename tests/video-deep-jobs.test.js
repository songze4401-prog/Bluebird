/* global __dirname, Buffer */
/**
 * P2 深度追问的任务层：原件保留/TTL/容量、局部重采样、降级、留证清理。
 * ffmpeg/视觉/二次问答全部用桩，验证调度与降级语义。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-video-deep-jobs-'));
process.env.BLUEBIRD_DATA_DIR = TMP;
process.env.BLUEBIRD_VIDEO_ASK_PER_JOB = '5';
process.env.DEEPSEEK_API_KEY = '';

const jobs = require('../server/video/jobs');
const { VideoError } = require('../server/video/errors');

const VIDEO_DIR = path.join(TMP, 'video');

const control = {
  deepMode: 'ok',
  deepTimeline: null,
  extractCalls: 0,
  analyzeCalls: 0,
  answerCalls: 0,
};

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

async function stubPipeline({ onStage }) {
  onStage('probing');
  onStage('extracting', { frames: 2, durationSec: 30 });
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

async function baseAsk() {
  return {
    answer: '第 12 到 18 秒，一个人拿起杯子喝水。',
    citations: [{ start: 12, end: 18, text: TIMELINE[0].text }],
    verified: true,
    windows: [TIMELINE[0]],
    model: 'stub-base',
    usage: null,
  };
}

async function deepExtract({ timestamps, outDir }) {
  control.extractCalls += 1;
  if (control.deepMode === 'extract-fail') {
    throw new VideoError('video_extract_failed', '抽帧失败', 415);
  }
  if (control.deepMode === 'no-frames') {
    return { frames: [], failures: [{ atSec: timestamps[0], code: 'ffmpeg_failed' }] };
  }
  fs.mkdirSync(outDir, { recursive: true });
  return {
    frames: timestamps.map((atSec, index) => ({
      atSec,
      path: path.join(outDir, `deep-${index}.jpg`),
      bytes: 10,
    })),
    failures: [],
  };
}

async function deepAnalyze({ frames }) {
  control.analyzeCalls += 1;
  if (control.deepMode === 'analyze-fail') {
    throw new VideoError('video_model_failed', '模型失败', 502);
  }
  return {
    events: [
      {
        start: frames[0].atSec,
        end: frames[frames.length - 1].atSec,
        text: '杯子被举起来，水面向镜头倾斜',
        confidence: 0.95,
      },
    ],
    usage: null,
  };
}

async function deepAnswer({ timeline }) {
  control.answerCalls += 1;
  control.deepTimeline = timeline;
  if (control.deepMode === 'unverified') {
    return { answer: '看不清', citations: [], verified: false, windows: [], usage: null };
  }
  const dense = timeline.find(item => item.text.includes('杯子被举起来'));
  return {
    answer: '第 14 到 16 秒，杯子被举了起来。',
    citations: [{ start: dense.start, end: dense.end, text: dense.text }],
    verified: true,
    windows: [dense],
    model: 'stub-deep',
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

function create(userId = 'u1') {
  fs.mkdirSync(jobs.UPLOAD_DIR, { recursive: true });
  const uploadPath = jobs.uploadPathFor(`upload-${Math.random().toString(16).slice(2)}`, 'mp4');
  fs.writeFileSync(uploadPath, mp4Head());
  return jobs.createJob({
    userId,
    uploadPath,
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

function workDirs() {
  try {
    return fs.readdirSync(jobs.WORK_ROOT);
  } catch (_) {
    return [];
  }
}

function reset() {
  fs.rmSync(VIDEO_DIR, { recursive: true, force: true });
  jobs._resetForTests();
  jobs._setPipelineForTests(stubPipeline);
  jobs._setAskRunnerForTests(baseAsk);
  jobs._setDeepDepsForTests({
    extractFrames: deepExtract,
    analyzeFrames: deepAnalyze,
    answerQuestion: deepAnswer,
  });
  jobs._setArtifactStoreForTests(artifactStub);
  control.deepMode = 'ok';
  control.deepTimeline = null;
  control.extractCalls = 0;
  control.analyzeCalls = 0;
  control.answerCalls = 0;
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

test('完成态保留原件；保留期到期后删除并标记不可用', async () => {
  const created = await doneJob();
  const job = jobs.getJob(created.id);
  assert.equal(fs.existsSync(job.uploadPath), true);
  assert.equal(job.sourceAvailable, true);

  const pruned = jobs.pruneRetainedSources({ ttlMs: 0 });
  assert.equal(pruned.removed, 1);
  assert.equal(fs.existsSync(job.uploadPath), false);
  assert.equal(jobs.getJob(created.id).sourceAvailable, false);
  assert.equal(jobs.publicView(jobs.getJob(created.id)).sourceAvailable, false);
});

test('容量上限按最旧优先逐出，剩余的仍可做深度追问', async () => {
  const first = await doneJob();
  await delay(5);
  const second = await doneJob();

  const pruned = jobs.pruneRetainedSources({ maxBytes: 40 });
  assert.equal(pruned.removed, 1);

  const available = [first, second].filter(
    item => jobs.getJob(item.id).sourceAvailable !== false
  );
  assert.equal(available.length, 1);

  const record = await jobs.ask(available[0].id, 'u1', '谁拿起了杯子', { deep: true });
  assert.equal(record.deep.used, true);
});

test('深度追问：局部重采样后答案与引用来自高密事件，并留下深度产物', async () => {
  const created = await doneJob();
  const record = await jobs.ask(created.id, 'u1', '谁拿起了杯子', { deep: true });

  assert.equal(record.deep.used, true);
  assert.ok(record.deep.frames > 0);
  assert.ok(record.deep.events > 0);
  assert.equal(record.deep.verified, true);
  assert.equal(record.answer, '第 14 到 16 秒，杯子被举了起来。');
  assert.ok(record.answer !== '第 12 到 18 秒，一个人拿起杯子喝水。');
  assert.ok(record.citations[0].text.includes('杯子被举起来'));

  assert.equal(control.extractCalls, 1);
  assert.ok(control.analyzeCalls >= 1);
  assert.equal(control.answerCalls, 1);
  assert.ok(control.deepTimeline.some(item => item.text.includes('杯子被举起来')));
  assert.ok(!control.deepTimeline.some(item => item.text.includes('一个人走到桌边')));

  assert.equal(record.deep.artifact.kind, 'video_deep_scan');
  const storedDeep = artifacts.contents.get(record.deep.artifact.id);
  assert.ok(storedDeep);
  assert.equal(storedDeep.content.kind, undefined);
  assert.equal(storedDeep.content.question, '谁拿起了杯子');
  assert.ok(Array.isArray(storedDeep.content.events));
  assert.deepEqual(workDirs(), [], '深度扫描工作目录必须清理');
});

test('原件已过期时深度追问明确降级，只返回普通时间线答案', async () => {
  const created = await doneJob();
  jobs.pruneRetainedSources({ ttlMs: 0 });

  const record = await jobs.ask(created.id, 'u1', '谁拿起了杯子', { deep: true });
  assert.equal(record.deep.used, false);
  assert.equal(record.deep.reason, 'source_unavailable');
  assert.equal(record.answer, '第 12 到 18 秒，一个人拿起杯子喝水。');
  assert.equal(control.extractCalls, 0);
});

test('抽不出帧时深度扫描降级，不影响普通答案', async () => {
  const created = await doneJob();
  control.deepMode = 'no-frames';

  const record = await jobs.ask(created.id, 'u1', '谁拿起了杯子', { deep: true });
  assert.equal(record.deep.used, false);
  assert.equal(record.deep.reason, 'no_frames');
  assert.equal(record.answer, '第 12 到 18 秒，一个人拿起杯子喝水。');
  assert.equal(control.answerCalls, 0);
});

test('视觉批次全部失败时标记 no_events 并回退普通答案', async () => {
  const created = await doneJob();
  control.deepMode = 'analyze-fail';

  const record = await jobs.ask(created.id, 'u1', '谁拿起了杯子', { deep: true });
  assert.equal(record.deep.used, false);
  assert.equal(record.deep.reason, 'no_events');
  assert.equal(record.deep.failures, 1);
  assert.equal(record.answer, '第 12 到 18 秒，一个人拿起杯子喝水。');
  assert.deepEqual(workDirs(), []);
});

test('深度扫描异常降级为 deep_failed，不把追问整体打成失败', async () => {
  const created = await doneJob();
  control.deepMode = 'extract-fail';

  const record = await jobs.ask(created.id, 'u1', '谁拿起了杯子', { deep: true });
  assert.equal(record.deep.used, false);
  assert.equal(record.deep.reason, 'deep_failed');
  assert.equal(record.deep.code, 'video_extract_failed');
  assert.equal(record.answer, '第 12 到 18 秒，一个人拿起杯子喝水。');
  assert.equal(jobs.listAsks(created.id, 'u1').length, 1);
});

test('深度答案未核实时保留原答案，不用低置信结果覆盖', async () => {
  const created = await doneJob();
  control.deepMode = 'unverified';

  const record = await jobs.ask(created.id, 'u1', '谁拿起了杯子', { deep: true });
  assert.equal(record.deep.used, true);
  assert.equal(record.deep.verified, false);
  assert.equal(record.answer, '第 12 到 18 秒，一个人拿起杯子喝水。');
  assert.equal(record.verified, true);
});

test('删除任务时深度扫描产物也标记 orphan', async () => {
  const created = await doneJob();
  const record = await jobs.ask(created.id, 'u1', '谁拿起了杯子', { deep: true });

  assert.ok(record.deep.artifact.id);
  jobs.remove(created.id, 'u1');

  const orphanedIds = artifacts.orphaned.map(item => item.id);
  assert.ok(orphanedIds.includes(`art-${created.id}`));
  assert.ok(orphanedIds.includes(record.deep.artifact.id));
});
