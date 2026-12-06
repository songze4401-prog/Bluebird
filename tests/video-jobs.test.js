/* global __dirname, Buffer, process */
/**
 * 视频任务存储与队列（P0）：串行、取消、恢复、清理、用户隔离。
 * 流水线与产物库都用桩，测试只验证任务生命周期本身；真实流水线由 pipeline 测试覆盖。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-video-jobs-'));
process.env.BLUEBIRD_DATA_DIR = TMP;
process.env.BLUEBIRD_VIDEO_MAX_QUEUED = '2';
process.env.DEEPSEEK_API_KEY = '';

const jobs = require('../server/video/jobs');

const VIDEO_DIR = path.join(TMP, 'video');

function mp4Head() {
  const buf = Buffer.alloc(32);
  buf.writeUInt32BE(24, 0);
  buf.write('ftyp', 4, 'latin1');
  buf.write('isom', 8, 'latin1');
  return buf;
}

function makeUpload(ext = 'mp4') {
  fs.mkdirSync(jobs.UPLOAD_DIR, { recursive: true });
  const fileId = `upload-${Math.random().toString(16).slice(2)}`;
  const full = jobs.uploadPathFor(fileId, ext);
  fs.writeFileSync(full, mp4Head());
  return full;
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

const control = {
  behavior: 'ok',
  calls: [],
  concurrent: 0,
  maxConcurrent: 0,
};

const artifacts = { persisted: [], confirmed: [], orphaned: [] };

const artifactStub = {
  persist(input) {
    artifacts.persisted.push(input);
    return { id: `art-${input.runId}`, version: 1, kind: input.kind };
  },
  confirmRefs(refs, meta) {
    artifacts.confirmed.push({ refs, meta });
    return [];
  },
  markOrphan(id, options) {
    artifacts.orphaned.push({ id, options });
    return { id };
  },
};

function cancelledError() {
  const error = new Error('cancelled');
  error.code = 'video_cancelled';
  return error;
}

async function stubPipeline({ signal, onStage }) {
  control.calls.push(Date.now());
  control.concurrent += 1;
  control.maxConcurrent = Math.max(control.maxConcurrent, control.concurrent);

  try {
    onStage('probing');
    onStage('extracting', { frames: 4, durationSec: 10 });
    onStage('analyzing', { frames: 4, batches: 1, batchesDone: 0 });

    if (control.behavior === 'hang') {
      await new Promise((resolve, reject) => {
        const fail = () => reject(cancelledError());
        if (signal && signal.aborted) {
          fail();
          return;
        }
        if (signal) signal.addEventListener('abort', fail, { once: true });
      });
    }

    if (control.behavior === 'fail') {
      const error = new Error('无法解析视频');
      error.code = 'video_probe_failed';
      throw error;
    }

    await delay(control.behavior === 'slow' ? 80 : 5);
    onStage('analyzing', { frames: 4, batches: 1, batchesDone: 1 });
    onStage('indexing', { events: 1 });

    return {
      timeline: [{ start: 1, end: 2, text: '有人走进画面', confidence: 0.9 }],
      partial: false,
      failures: [],
      meta: { durationSec: 10, width: 1280, height: 720, hasAudio: false },
      usage: null,
      frames: { extracted: 4, planned: 4 },
      batches: { total: 1, completed: 1 },
    };
  } finally {
    control.concurrent -= 1;
  }
}

function reset() {
  fs.rmSync(VIDEO_DIR, { recursive: true, force: true });
  jobs._resetForTests();
  jobs._setPipelineForTests(stubPipeline);
  jobs._setArtifactStoreForTests(artifactStub);
  control.behavior = 'ok';
  control.calls = [];
  control.concurrent = 0;
  control.maxConcurrent = 0;
  artifacts.persisted = [];
  artifacts.confirmed = [];
  artifacts.orphaned = [];
}

async function teardown() {
  jobs.shutdown();
  await delay(80);
  reset();
}

test.beforeEach(() => reset());
test.afterEach(() => teardown());

function create(userId = 'u1') {
  const uploadPath = makeUpload();
  return jobs.createJob({
    userId,
    uploadPath,
    uploadBytes: 32,
    container: 'mp4',
    mime: 'video/mp4',
    name: 'demo.mp4',
  });
}

test('任务完成后时间线进产物库，工作目录清理但原件按保留策略保留', async () => {
  const created = create();
  assert.equal(created.status, 'queued');

  await waitFor(() => jobs.getJob(created.id).status === 'done');
  const job = jobs.getJob(created.id);

  assert.equal(job.result.artifact.id, `art-${created.id}`);
  assert.equal(job.result.timelineCount, 1);
  // P2：完成态保留原件供按需重抽帧，工作目录仍立即清理
  assert.equal(fs.existsSync(job.uploadPath), true, '保留期内原件应保留');
  assert.equal(job.sourceAvailable, true);
  assert.equal(fs.existsSync(jobs.workDirFor(created.id)), false, '工作目录必须删除');

  assert.equal(artifacts.persisted.length, 1);
  assert.equal(artifacts.persisted[0].kind, 'video_timeline');
  assert.equal(artifacts.persisted[0].taskId, `video_job:${created.id}`);
  assert.equal(artifacts.persisted[0].content.timeline.length, 1);
  assert.equal(artifacts.confirmed.length, 1, '产物必须确认引用，不能停在 pending-commit');

  const stored = JSON.parse(fs.readFileSync(jobs.STORE_FILE, 'utf8'));
  assert.equal(stored.jobs[created.id].status, 'done');
});

test('队列串行执行：两个任务不会同时进入流水线', async () => {
  control.behavior = 'slow';
  const first = create();
  const second = create();

  await waitFor(() => jobs.getJob(first.id).status === 'done');
  await waitFor(() => jobs.getJob(second.id).status === 'done');

  assert.equal(control.maxConcurrent, 1);
  assert.equal(control.calls.length, 2);
});

test('流水线失败进入 failed，错误码保留且原件仍被清理', async () => {
  control.behavior = 'fail';
  const created = create();
  await waitFor(() => jobs.getJob(created.id).status === 'failed');
  const job = jobs.getJob(created.id);

  assert.equal(job.error.code, 'video_probe_failed');
  assert.equal(fs.existsSync(job.uploadPath), false);
  assert.equal(artifacts.persisted.length, 0);
});

test('排队中的任务可立即取消', async () => {
  control.behavior = 'hang';
  const running = create();
  const queued = create();

  await waitFor(() => jobs.getJob(running.id).status === 'analyzing');
  const outcome = jobs.cancel(queued.id, 'u1');
  assert.equal(outcome.cancelledNow, true);
  assert.equal(jobs.getJob(queued.id).status, 'cancelled');

  jobs.cancel(running.id, 'u1');
  await waitFor(() => jobs.getJob(running.id).status === 'cancelled');
});

test('运行中的任务取消后由 AbortSignal 收敛为 cancelled', async () => {
  control.behavior = 'hang';
  const created = create();
  await waitFor(() => jobs.getJob(created.id).status === 'analyzing');

  const outcome = jobs.cancel(created.id, 'u1');
  assert.equal(outcome.cancelling, true);
  assert.equal(outcome.job.cancelRequested, true);

  await waitFor(() => jobs.getJob(created.id).status === 'cancelled');
  const job = jobs.getJob(created.id);
  assert.equal(job.error.code, 'video_cancelled');
  assert.equal(fs.existsSync(job.uploadPath), false);
});

test('用户隔离：别人的任务既读不到也取消不了', async () => {
  const created = create('u1');
  await waitFor(() => jobs.getJob(created.id).status === 'done');

  assert.equal(jobs.getForUser(created.id, 'u2'), null);
  assert.deepEqual(jobs.listForUser('u2'), []);
  assert.throws(
    () => jobs.cancel(created.id, 'u2'),
    error => error.code === 'video_job_not_found'
  );
});

test('队列上限：超过 maxQueued 时拒绝新任务', async () => {
  control.behavior = 'hang';
  create();
  create();
  const uploadPath = makeUpload();
  assert.throws(
    () =>
      jobs.createJob({
        userId: 'u1',
        uploadPath,
        uploadBytes: 32,
        container: 'mp4',
        mime: 'video/mp4',
      }),
    error => error.code === 'video_queue_full' && error.status === 429
  );
  fs.rmSync(uploadPath, { force: true });
});

test('启动恢复：有原件的任务重排，丢失原件的判失败', async () => {
  const uploadPath = makeUpload();
  const missingPath = path.join(jobs.UPLOAD_DIR, 'gone.mp4');
  const at = new Date().toISOString();
  const base = {
    status: 'analyzing',
    stage: 'analyzing',
    cancelRequested: false,
    createdAt: at,
    updatedAt: at,
    startedAt: at,
    finishedAt: null,
    uploadBytes: 32,
    uploadName: null,
    container: 'mp4',
    mime: 'video/mp4',
    providerId: null,
    modelId: null,
    meta: null,
    progress: { frames: 4, framesExtracted: 4, batches: 1, batchesDone: 0 },
    result: null,
    error: null,
  };
  const state = {
    version: 1,
    jobs: {
      'job-resume': { id: 'job-resume', userId: 'u1', uploadPath, ...base },
      'job-missing': { id: 'job-missing', userId: 'u1', uploadPath: missingPath, ...base },
    },
  };
  fs.mkdirSync(VIDEO_DIR, { recursive: true });
  fs.writeFileSync(jobs.STORE_FILE, JSON.stringify(state));

  jobs._resetForTests();
  jobs._setPipelineForTests(stubPipeline);
  jobs._setArtifactStoreForTests(artifactStub);

  const recovered = jobs.recover();
  assert.equal(recovered.requeued, 1);
  assert.equal(recovered.failed, 1);
  assert.equal(jobs.getJob('job-missing').status, 'failed');
  assert.equal(jobs.getJob('job-missing').error.code, 'video_upload_missing');

  await waitFor(() => jobs.getJob('job-resume').status === 'done');
});

test('清理：超过 TTL 的游离上传被删除，新文件保留', async () => {
  fs.mkdirSync(jobs.UPLOAD_DIR, { recursive: true });
  const oldFile = path.join(jobs.UPLOAD_DIR, 'old.part');
  const newFile = path.join(jobs.UPLOAD_DIR, 'new.part');
  fs.writeFileSync(oldFile, 'x');
  fs.writeFileSync(newFile, 'x');
  const twoDaysAgo = (Date.now() - 48 * 3600 * 1000) / 1000;
  fs.utimesSync(oldFile, twoDaysAgo, twoDaysAgo);

  const result = jobs.cleanupStale({ ttlMs: 24 * 3600 * 1000, now: Date.now() });
  assert.equal(result.removedUploads, 1);
  assert.equal(fs.existsSync(oldFile), false);
  assert.equal(fs.existsSync(newFile), true);
});

test('终态任务可物理删除，保留原件与产物同步清理', async () => {
  const created = create();
  await waitFor(() => jobs.getJob(created.id).status === 'done');
  const uploadPath = jobs.getJob(created.id).uploadPath;
  assert.equal(fs.existsSync(uploadPath), true);

  assert.equal(jobs.remove(created.id, 'u1'), true);
  assert.equal(jobs.getJob(created.id), null);
  assert.equal(fs.existsSync(uploadPath), false, '删除任务必须删除保留原件');
  assert.equal(artifacts.orphaned.length, 1);
  assert.equal(artifacts.orphaned[0].id, `art-${created.id}`);
  assert.equal(artifacts.orphaned[0].options.reason, 'video_job_deleted');
});

test('执行中的任务不允许直接删除', async () => {
  control.behavior = 'hang';
  const created = create();
  await waitFor(() => jobs.getJob(created.id).status === 'analyzing');
  assert.throws(
    () => jobs.remove(created.id, 'u1'),
    error => error.code === 'video_job_active' && error.status === 409
  );
});
