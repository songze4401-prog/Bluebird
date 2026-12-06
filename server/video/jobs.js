'use strict';

/* global process, Buffer */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { DATA_DIR } = require('../data-dir');
const { writeFileAtomicSync } = require('../atomic-write');
const { CONFIG } = require('./config');
const { VideoError } = require('./errors');
const { validateVideoFile } = require('./media');
const defaultArtifactStore = require('../agents/artifact-store');
const defaultPipeline = require('./pipeline');
const defaultAnswer = require('./answer');
const defaultFfmpeg = require('./ffmpeg');
const defaultVision = require('./vision');
const quota = require('./quota');

/**
 * 视频任务存储与串行队列（P0）。
 *
 * 为什么不用 Agent 任务表：一次视频分析是「ffmpeg 长任务 + 多轮视觉调用」的
 * 异构流水线，不是 Agent 的工具循环。塞进任务表会污染 Agent 的状态机与审批语义。
 * 但落盘、清理、鉴权、模型网关、产物存储全部复用 Bluebird 现有设施，不另造一套。
 *
 * 持久化：
 *   <DATA_DIR>/video/jobs.json          任务表（原子写）
 *   <DATA_DIR>/video/uploads/<id>.<ext> 上传原件（终态即删）
 *   <DATA_DIR>/video/work/<id>/         抽帧工作目录（终态即删）
 * 时间线正文进 artifact-store，任务表只存引用——结果不整块堆在任务记录里。
 */

const VIDEO_ROOT = path.join(DATA_DIR, 'video');
const STORE_FILE = path.join(VIDEO_ROOT, 'jobs.json');
const ASKS_FILE = path.join(VIDEO_ROOT, 'asks.json');
const UPLOAD_DIR = path.join(VIDEO_ROOT, 'uploads');
const WORK_ROOT = path.join(VIDEO_ROOT, 'work');

const STORE_VERSION = 1;
const ASK_STORE_VERSION = 1;
const ACTIVE_STATUSES = Object.freeze([
  'queued',
  'probing',
  'extracting',
  'analyzing',
  'indexing',
]);
const TERMINAL_STATUSES = Object.freeze(['done', 'failed', 'cancelled']);
const STAGE_ORDER = Object.freeze(['queued', 'probing', 'extracting', 'analyzing', 'indexing']);

let state = null;
let asksState = null;
let queue = [];
let running = null;
let shuttingDown = false;
let pipelineRunner = defaultPipeline.runPipeline;
let askRunner = defaultAnswer.answerQuestion;
let artifactStore = defaultArtifactStore;
// P2 深度扫描依赖：抽帧、视觉分析、二次问答，测试可逐项替换
function createDeepDeps() {
  return {
    extractFrames: (...args) => defaultFfmpeg.extractFrames(...args),
    analyzeFrames: (...args) => defaultVision.analyzeFrames(...args),
    answerQuestion: (...args) => defaultAnswer.answerQuestion(...args),
  };
}

let deepDeps = createDeepDeps();
// 追问上限按「已落盘 + 进行中」计算，避免并发请求同时通过检查
const pendingAsks = new Map();

function nowIso() {
  return new Date().toISOString();
}

function isTerminal(status) {
  return TERMINAL_STATUSES.includes(status);
}

function isActive(status) {
  return ACTIVE_STATUSES.includes(status);
}

function ensureDirs() {
  fs.mkdirSync(VIDEO_ROOT, { recursive: true });
  fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  fs.mkdirSync(WORK_ROOT, { recursive: true });
}

function emptyState() {
  return { version: STORE_VERSION, jobs: {} };
}

function load(force = false) {
  if (state && !force) return state;
  ensureDirs();
  let parsed = null;
  try {
    parsed = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
  } catch (error) {
    if (!error || error.code !== 'ENOENT') {
      console.error('[video] 任务表读取失败，按空表启动：', error && error.message);
    }
  }
  if (!parsed || parsed.version !== STORE_VERSION || typeof parsed.jobs !== 'object') {
    state = emptyState();
  } else {
    state = { version: STORE_VERSION, jobs: parsed.jobs };
  }
  return state;
}

function save() {
  ensureDirs();
  const payload = JSON.stringify({ version: STORE_VERSION, jobs: state.jobs }, null, 2);
  // 原子写：崩溃时任务表要么是旧内容要么是新内容，不会出现半截 JSON
  writeFileAtomicSync(STORE_FILE, payload);
}

function update(job, patch) {
  Object.assign(job, patch, { updatedAt: nowIso() });
  save();
}

// ---- P1 追问记录 ----
// 独立小表：追问量级远小于任务表，但仍不应把答案正文塞进 jobs.json
// （每次阶段变更都会重写整表）。按任务上限裁剪，删除任务时一并清理。
function loadAsks(force = false) {
  if (asksState && !force) return asksState;
  let parsed = null;
  try {
    parsed = JSON.parse(fs.readFileSync(ASKS_FILE, 'utf8'));
  } catch (error) {
    if (!error || error.code !== 'ENOENT') {
      console.error('[video] 追问表读取失败，按空表启动：', error && error.message);
    }
  }
  if (!parsed || parsed.version !== ASK_STORE_VERSION || typeof parsed.asks !== 'object') {
    asksState = { version: ASK_STORE_VERSION, asks: {} };
  } else {
    asksState = { version: ASK_STORE_VERSION, asks: parsed.asks };
  }
  return asksState;
}

function saveAsks() {
  ensureDirs();
  const payload = JSON.stringify(
    { version: ASK_STORE_VERSION, asks: asksState.asks },
    null,
    2
  );
  writeFileAtomicSync(ASKS_FILE, payload);
}

function pruneAsks() {
  const live = new Set(Object.keys(state.jobs));
  let removed = 0;
  for (const jobId of Object.keys(asksState.asks)) {
    if (live.has(jobId)) continue;
    delete asksState.asks[jobId];
    removed += 1;
  }
  if (removed) saveAsks();
  return removed;
}

function removePath(target) {
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch (error) {
    console.error('[video] 清理失败：', target, error && error.message);
  }
}

function pruneOverflow() {
  const all = Object.values(state.jobs);
  const terminal = all
    .filter(job => isTerminal(job.status))
    .sort((a, b) => String(a.updatedAt).localeCompare(String(b.updatedAt)));
  const activeCount = all.length - terminal.length;
  const budget = Math.max(0, CONFIG.maxStoredJobs - activeCount);
  const overflow = terminal.length - budget;
  if (overflow <= 0) return 0;
  for (const job of terminal.slice(0, overflow)) delete state.jobs[job.id];
  return overflow;
}

function publicView(job) {
  if (!job) return null;
  return {
    id: job.id,
    status: job.status,
    stage: job.stage,
    cancelRequested: job.cancelRequested === true,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    startedAt: job.startedAt || null,
    finishedAt: job.finishedAt || null,
    upload: {
      bytes: job.uploadBytes,
      container: job.container,
      mime: job.mime,
      name: job.uploadName || null,
    },
    meta: job.meta || null,
    progress: job.progress,
    result: job.result || null,
    // P2：原件是否仍在保留期内（可做深度重采样）
    sourceAvailable: job.status === 'done' && job.sourceAvailable !== false,
    sourceRetainedAt: job.sourceRetainedAt || null,
    error: job.error || null,
  };
}

function uploadPathFor(id, ext = 'bin') {
  const safeExt = String(ext || 'bin').replace(/[^a-z0-9]/gi, '').slice(0, 8) || 'bin';
  return path.join(UPLOAD_DIR, `${id}.${safeExt}`);
}

function workDirFor(id) {
  return path.join(WORK_ROOT, id);
}

/**
 * 登记一个已完成上传校验的任务并入队。
 * 调用方必须先自行落盘并校验容器（路由层做流式写入 + 魔数校验）。
 */
function createJob({
  userId,
  uploadPath,
  uploadBytes,
  container,
  mime,
  name = null,
  providerId = null,
  modelId = null,
} = {}) {
  load();
  if (!uploadPath) throw new VideoError('video_upload_missing', '缺少上传文件', 400);

  const owner = String(userId || 'default').slice(0, 120);
  // P3：日配额先于入队预检；超限直接 429，不写任务表
  quota.check(owner, { jobs: 1, bytes: Number(uploadBytes) || 0 });

  const activeCount = Object.values(state.jobs).filter(job => isActive(job.status)).length;
  if (activeCount >= CONFIG.maxQueued) {
    throw new VideoError(
      'video_queue_full',
      '视频任务队列已满，请稍后再试',
      429,
      `${activeCount}/${CONFIG.maxQueued}`
    );
  }

  const id = crypto.randomUUID();
  const at = nowIso();
  const job = {
    id,
    userId: owner,
    status: 'queued',
    stage: 'queued',
    cancelRequested: false,
    createdAt: at,
    updatedAt: at,
    startedAt: null,
    finishedAt: null,
    uploadPath,
    uploadBytes: Number(uploadBytes) || 0,
    uploadName: name ? String(name).slice(0, 120) : null,
    container: container || null,
    mime: mime || null,
    providerId: providerId || null,
    modelId: modelId || null,
    meta: null,
    progress: { frames: 0, framesExtracted: 0, batches: 0, batchesDone: 0 },
    result: null,
    error: null,
  };

  state.jobs[id] = job;
  save();
  quota.consume(owner, { jobs: 1, bytes: Number(uploadBytes) || 0 });
  queue.push(id);
  setImmediate(pump);
  return publicView(job);
}

function getJob(id) {
  load();
  const job = state.jobs[String(id || '')];
  return job || null;
}

function getForUser(id, userId) {
  const job = getJob(id);
  if (!job) return null;
  if (String(job.userId) !== String(userId || 'default')) return null;
  return job;
}

function listForUser(userId, { limit = 20 } = {}) {
  load();
  const owner = String(userId || 'default');
  return Object.values(state.jobs)
    .filter(job => String(job.userId) === owner)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(0, Math.max(1, Math.min(100, limit)))
    .map(publicView);
}

function cleanupJobFiles(job) {
  if (job.uploadPath) removePath(job.uploadPath);
  removePath(workDirFor(job.id));
}

function finalize(job, status, extra = {}) {
  if (isTerminal(job.status) && !extra.force) return;
  job.status = status;
  job.finishedAt = nowIso();
  job.cancelRequested = false;
  if (extra.error) job.error = extra.error;
  if (extra.result) job.result = extra.result;
  if (extra.meta) job.meta = extra.meta;
  job.updatedAt = job.finishedAt;

  // P2：完成态按保留策略保留原件，供「按需重抽帧」回到原片重采样；
  // 失败/取消仍立即删除。保留受 TTL 与总容量双重约束（见 pruneRetainedSources）。
  const keepSource = status === 'done' && CONFIG.sourceTtlMs > 0;
  if (keepSource) {
    job.sourceAvailable = true;
    job.sourceRetainedAt = job.finishedAt;
    removePath(workDirFor(job.id));
  } else {
    cleanupJobFiles(job);
    job.sourceAvailable = false;
    job.sourceRemovedAt = job.finishedAt;
  }
  save();
  if (keepSource) pruneRetainedSources();
  pruneOverflow();
  save();
}

function persistTimeline(job, output) {
  const taskId = `video_job:${job.id}`;
  const content = {
    version: 1,
    jobId: job.id,
    generatedAt: nowIso(),
    container: job.container,
    meta: output.meta,
    timeline: output.timeline,
    partial: output.partial,
    failures: output.failures,
    frames: output.frames,
    batches: output.batches,
    sampling: output.sampling || null,
    usage: output.usage,
  };

  let artifact;
  try {
    artifact = artifactStore.persist({
      kind: 'video_timeline',
      content,
      taskId,
      runId: job.id,
    });
    // 显式确认引用：否则产物永远停在 pending-commit，最终被 TTL 扫成 orphan
    artifactStore.confirmRefs([{ id: artifact.id, version: artifact.version }], {
      taskId,
      runId: job.id,
    });
  } catch (error) {
    throw new VideoError(
      'video_persist_failed',
      '视频分析结果落盘失败',
      500,
      (error && error.code) || ''
    );
  }

  return { id: artifact.id, version: artifact.version, kind: artifact.kind };
}

function requeue(job) {
  job.status = 'queued';
  job.stage = 'queued';
  job.cancelRequested = false;
  job.progress = { frames: 0, framesExtracted: 0, batches: 0, batchesDone: 0 };
  job.updatedAt = nowIso();
  queue.push(job.id);
  save();
}

async function run(job) {
  const controller = new AbortController();
  running = { id: job.id, controller };

  update(job, { status: 'probing', stage: 'probing', startedAt: job.startedAt || nowIso() });

  try {
    const output = await pipelineRunner({
      uploadPath: job.uploadPath,
      workDir: workDirFor(job.id),
      signal: controller.signal,
      providerId: job.providerId,
      modelId: job.modelId,
      onStage: (stage, info = {}) => {
        if (isTerminal(job.status)) return;
        job.stage = stage;
        if (ACTIVE_STATUSES.includes(stage)) job.status = stage;
        if (stage === 'extracting') {
          job.progress.frames = Number(info.frames) || 0;
        }
        if (stage === 'analyzing') {
          if (Number.isFinite(Number(info.frames))) job.progress.frames = Number(info.frames);
          if (Number.isFinite(Number(info.batches))) job.progress.batches = Number(info.batches);
          if (Number.isFinite(Number(info.batchesDone))) {
            job.progress.batchesDone = Number(info.batchesDone);
          }
        }
        if (stage === 'extracting' && Number.isFinite(Number(info.durationSec))) {
          job.meta = { ...(job.meta || {}), durationSec: Number(info.durationSec) };
        }
        update(job, {});
      },
    });

    const artifact = persistTimeline(job, output);
    job.meta = output.meta;
    finalize(job, 'done', {
      result: {
        artifact,
        partial: output.partial === true,
        timelineCount: output.timeline.length,
        failureCount: output.failures.length,
        frames: output.frames,
        batches: output.batches,
        sampling: output.sampling ? output.sampling.mode : null,
      },
    });
  } catch (error) {
    if (error && error.code === 'video_cancelled') {
      if (shuttingDown) {
        requeue(job);
      } else {
        finalize(job, 'cancelled', {
          error: { code: 'video_cancelled', message: '任务已取消' },
        });
      }
    } else {
      console.error('[video] 任务失败：', job.id, error && error.code, error && error.message);
      finalize(job, 'failed', {
        error: {
          code: (error && error.code) || 'video_internal_error',
          message: (error && error.message) || '视频任务处理失败',
        },
      });
    }
  } finally {
    running = null;
    if (!shuttingDown) setImmediate(pump);
  }
}

function pump() {
  if (shuttingDown || running) return;

  let next = null;
  while (queue.length) {
    const id = queue.shift();
    const job = state.jobs[id];
    if (job && job.status === 'queued') {
      next = job;
      break;
    }
  }
  if (!next) return;
  // 不 await：队列自身在 run 的 finally 里推进
  void run(next);
}

function cancel(id, userId) {
  load();
  const job = getForUser(id, userId);
  if (!job) throw new VideoError('video_job_not_found', '视频任务不存在', 404);
  if (isTerminal(job.status)) {
    return { job: publicView(job), cancelledNow: false, alreadyTerminal: true };
  }

  if (running && running.id === job.id) {
    job.cancelRequested = true;
    job.updatedAt = nowIso();
    save();
    running.controller.abort();
    return { job: publicView(job), cancelledNow: false, cancelling: true };
  }

  queue = queue.filter(item => item !== job.id);
  finalize(job, 'cancelled', {
    error: { code: 'video_cancelled', message: '任务已取消' },
  });
  return { job: publicView(job), cancelledNow: true };
}

/**
 * P2：对指定窗口做局部高密重采样，再用更细的时间线回答同一个问题。
 *
 * 任一步失败都返回 {used:false, reason}，由调用方降级为普通时间线答案；
 * 用户取消照常向上冒泡。深度结果作为 video_deep_scan 产物单独留证。
 */
async function runDeepScan({ job, timeline, question, signal = null, askId }) {
  const durationSec =
    job.meta && Number.isFinite(job.meta.durationSec) ? job.meta.durationSec : null;

  const windows = defaultAnswer.selectDeepWindows(timeline, question, {
    limit: CONFIG.deepWindows,
    durationSec,
  });
  if (!windows.length) return { info: { used: false, reason: 'no_windows' } };

  const timestamps = defaultAnswer.buildDeepTimestamps(windows, {
    durationSec,
    framesPerWindow: CONFIG.deepFramesPerWindow,
    padSec: CONFIG.deepPadSec,
  });
  if (!timestamps.length) return { info: { used: false, reason: 'no_timestamps' } };

  const workDir = path.join(WORK_ROOT, `${job.id}-deep-${askId}`);
  try {
    const extraction = await deepDeps.extractFrames({
      input: job.uploadPath,
      outDir: workDir,
      timestamps,
      signal,
      concurrency: CONFIG.extractConcurrency,
      timeoutMs: CONFIG.frameTimeoutMs,
    });

    if (!extraction.frames.length) {
      return { info: { used: false, reason: 'no_frames', failures: extraction.failures.length } };
    }

    const events = [];
    const failures = extraction.failures.map(item => ({ stage: 'extract', ...item }));
    const batches = defaultPipeline.chunk(extraction.frames, CONFIG.frameBatchSize);

    for (const batch of batches) {
      if (signal && signal.aborted) {
        throw new VideoError('video_cancelled', '任务已取消', 499);
      }
      try {
        const analyzed = await deepDeps.analyzeFrames({
          frames: batch,
          providerId: job.providerId,
          modelId: job.modelId,
          durationSec,
          signal,
          retries: CONFIG.modelRetries,
          timeoutMs: CONFIG.modelTimeoutMs,
          maxTokens: CONFIG.modelMaxTokens,
          maxEvents: CONFIG.maxEventsPerBatch,
        });
        events.push(...analyzed.events);
      } catch (error) {
        if (error && error.code === 'video_cancelled') throw error;
        failures.push({
          stage: 'analyze',
          failCode: (error && error.code) || 'vision_failed',
        });
      }
    }

    if (!events.length) {
      return {
        info: {
          used: false,
          reason: 'no_events',
          frames: extraction.frames.length,
          failures: failures.length,
        },
        failures,
      };
    }

    const merged = defaultAnswer.mergeTimelineWithDense(timeline, events, {
      windows,
      maxEvents: CONFIG.maxTimelineEvents,
    });

    const deepAnswer = await deepDeps.answerQuestion({
      timeline: merged,
      question,
      providerId: job.providerId,
      modelId: job.modelId,
      durationSec,
      signal,
    });

    const info = {
      used: true,
      windows: windows.map(item => ({ start: item.start, end: item.end })),
      frames: extraction.frames.length,
      events: events.length,
      failures: failures.length,
      verified: deepAnswer.verified === true,
      artifact: null,
    };

    try {
      const taskId = `video_job:${job.id}`;
      const artifact = artifactStore.persist({
        kind: 'video_deep_scan',
        content: {
          version: 1,
          jobId: job.id,
          askId,
          generatedAt: nowIso(),
          question,
          windows: info.windows,
          timestamps,
          events,
          failures,
          answer: deepAnswer.answer,
          citations: deepAnswer.citations,
          verified: info.verified,
        },
        taskId,
        runId: askId,
      });
      artifactStore.confirmRefs([{ id: artifact.id, version: artifact.version }], {
        taskId,
        runId: askId,
      });
      info.artifact = { id: artifact.id, version: artifact.version, kind: artifact.kind };
    } catch (error) {
      console.error('[video] 深度扫描留证失败：', job.id, error && error.message);
    }

    return { info, deepAnswer };
  } finally {
    removePath(workDir);
  }
}

/**
 * P1+P2：基于画面时间线追问。
 *
 * 与任务执行解耦：只读已完成的产物；deep=true 时回到原件在局部窗口重采样。
 * 追问次数按「已落盘 + 进行中」双计，并发请求不能绕过上限。
 */
async function ask(id, userId, question, { signal = null, deep = false } = {}) {
  load();
  loadAsks();

  const job = getForUser(id, userId);
  if (!job) throw new VideoError('video_job_not_found', '视频任务不存在', 404);
  if (job.status !== 'done') {
    throw new VideoError('video_job_not_done', '任务尚未完成，无法追问', 409, job.status);
  }
  const artifact = job.result && job.result.artifact;
  if (!artifact || !artifact.id) {
    throw new VideoError('video_result_missing', '任务没有可用的分析结果', 409);
  }

  const text = String(question || '').trim();
  if (!text) throw new VideoError('video_question_invalid', '问题不能为空', 400);
  if (text.length > CONFIG.askMaxQuestionChars) {
    throw new VideoError(
      'video_question_invalid',
      `问题过长（上限 ${CONFIG.askMaxQuestionChars} 字）`,
      400
    );
  }

  const records = asksState.asks[job.id] || [];
  const pending = pendingAsks.get(job.id) || 0;
  if (records.length + pending >= CONFIG.askPerJob) {
    throw new VideoError(
      'video_ask_limit',
      `每个任务最多追问 ${CONFIG.askPerJob} 次`,
      429,
      `${records.length + pending}/${CONFIG.askPerJob}`
    );
  }

  // P3 日配额：普通追问与深度重采样分别计数；超限不进入模型调用
  quota.check(job.userId, deep === true ? { asks: 1, deep: 1 } : { asks: 1 });

  pendingAsks.set(job.id, pending + 1);
  try {
    let stored;
    try {
      stored = artifactStore.readContent(artifact.id, { version: artifact.version });
    } catch (error) {
      throw new VideoError(
        'video_result_unavailable',
        '分析结果不可读',
        500,
        (error && error.code) || ''
      );
    }

    const content = stored && stored.content ? stored.content : null;
    const timeline = content && Array.isArray(content.timeline) ? content.timeline : [];
    if (!timeline.length) {
      throw new VideoError('video_result_missing', '分析结果的时间线为空', 409);
    }

    const startedAt = Date.now();
    const baseResult = await askRunner({
      timeline,
      question: text,
      providerId: job.providerId,
      modelId: job.modelId,
      durationSec: job.meta && Number.isFinite(job.meta.durationSec) ? job.meta.durationSec : null,
      signal,
    });

    let result = baseResult;
    let deepInfo = null;
    if (deep === true) {
      try {
        pruneRetainedSources();
        const available =
          job.sourceAvailable !== false && job.uploadPath && fs.existsSync(job.uploadPath);
        if (!available) {
          deepInfo = { used: false, reason: 'source_unavailable' };
        } else {
          const scanned = await runDeepScan({
            job,
            timeline,
            question: text,
            signal,
            askId: crypto.randomUUID(),
          });
          deepInfo = scanned.info || null;
          if (scanned.deepAnswer) {
            // 深度答案已核实，或原答案是无结果但深度看到了内容时，采用深度答案
            const useDeep =
              scanned.deepAnswer.verified === true ||
              (baseResult.answer === defaultAnswer.NO_MATCH_ANSWER &&
                scanned.deepAnswer.answer !== defaultAnswer.NO_MATCH_ANSWER);
            if (useDeep) result = scanned.deepAnswer;
          }
        }
      } catch (error) {
        if (error && error.code === 'video_cancelled') throw error;
        deepInfo = {
          used: false,
          reason: 'deep_failed',
          code: (error && error.code) || 'video_internal_error',
        };
      }
    }

    const record = {
      id: crypto.randomUUID(),
      question: text,
      answer: result.answer,
      citations: Array.isArray(result.citations) ? result.citations : [],
      verified: result.verified === true,
      windowsUsed: Array.isArray(result.windows) ? result.windows.length : 0,
      deep: deepInfo,
      model: result.model || null,
      createdAt: nowIso(),
      durationMs: Date.now() - startedAt,
    };

    const next = (asksState.asks[job.id] || []).concat(record);
    asksState.asks[job.id] = next.slice(-CONFIG.askPerJob);
    // 追问期间任务可能被删除：不要给已删除任务重新写回历史
    if (state.jobs[job.id]) saveAsks();
    quota.consume(job.userId, deepInfo && deepInfo.used ? { asks: 1, deep: 1 } : { asks: 1 });
    return record;
  } finally {
    const left = (pendingAsks.get(job.id) || 1) - 1;
    if (left > 0) pendingAsks.set(job.id, left);
    else pendingAsks.delete(job.id);
  }
}

function listAsks(id, userId) {
  load();
  loadAsks();
  const job = getForUser(id, userId);
  if (!job) throw new VideoError('video_job_not_found', '视频任务不存在', 404);
  return (asksState.asks[job.id] || []).slice();
}

/**
 * 读取已完成任务的时间线（画面事件列表）。
 * P1 的识别结果既供追问使用，也应能被前端直接展示；只读产物，不触发重跑。
 */
function getTimeline(id, userId) {
  load();
  const job = getForUser(id, userId);
  if (!job) throw new VideoError('video_job_not_found', '视频任务不存在', 404);
  if (job.status !== 'done') {
    throw new VideoError('video_job_not_done', '任务尚未完成，没有时间线', 409, job.status);
  }
  const artifact = job.result && job.result.artifact;
  if (!artifact || !artifact.id) {
    throw new VideoError('video_result_missing', '任务没有可用的分析结果', 409);
  }

  let stored;
  try {
    stored = artifactStore.readContent(artifact.id, { version: artifact.version });
  } catch (error) {
    throw new VideoError(
      'video_result_unavailable',
      '分析结果不可读',
      500,
      (error && error.code) || ''
    );
  }

  const content = stored && stored.content ? stored.content : {};
  return {
    timeline: Array.isArray(content.timeline) ? content.timeline : [],
    partial: content.partial === true,
    meta: content.meta || job.meta || null,
    frames: content.frames || null,
    batches: content.batches || null,
    sampling: content.sampling || null,
    failureCount: Array.isArray(content.failures) ? content.failures.length : 0,
  };
}

function remove(id, userId) {
  load();
  loadAsks();
  const job = getForUser(id, userId);
  if (!job) throw new VideoError('video_job_not_found', '视频任务不存在', 404);
  if (!isTerminal(job.status)) {
    throw new VideoError('video_job_active', '任务仍在执行，请先取消', 409);
  }

  cleanupJobFiles(job);
  // 主产物 + 每次深度扫描产物一并标记孤儿，避免删除任务后留悬空引用
  const artifactIds = [];
  if (job.result && job.result.artifact && job.result.artifact.id) {
    artifactIds.push(job.result.artifact.id);
  }
  for (const record of asksState.asks[job.id] || []) {
    const deepArtifact = record && record.deep && record.deep.artifact;
    if (deepArtifact && deepArtifact.id) artifactIds.push(deepArtifact.id);
  }
  for (const artifactId of artifactIds) {
    try {
      artifactStore.markOrphan(artifactId, { reason: 'video_job_deleted' });
    } catch (error) {
      console.error('[video] 产物标记失败：', artifactId, error && error.message);
    }
  }
  const { [job.id]: _removed, ...rest } = state.jobs;
  state.jobs = rest;
  save();

  if (asksState.asks[job.id]) {
    delete asksState.asks[job.id];
    saveAsks();
  }
  return true;
}

/**
 * P2 保留策略：完成态原件按 TTL 与总容量回收。
 * - TTL：从 sourceRetainedAt 起算，超期删除；
 * - 容量：所有保留原件总量超过 sourceMaxBytes 时，从最旧的开始逐出；
 * 删除后写 sourceAvailable=false，深度追问会明确降级，不会假装能重采样。
 */
function pruneRetainedSources({
  now = Date.now(),
  ttlMs = CONFIG.sourceTtlMs,
  maxBytes = CONFIG.sourceMaxBytes,
} = {}) {
  load();
  let removed = 0;
  let freedBytes = 0;

  const drop = job => {
    let size = 0;
    try {
      size = fs.statSync(job.uploadPath).size;
    } catch (_) {
      /* 文件可能已被删除 */
    }
    removePath(job.uploadPath);
    job.sourceAvailable = false;
    job.sourceRemovedAt = nowIso();
    job.updatedAt = job.sourceRemovedAt;
    removed += 1;
    freedBytes += size;
  };

  const retained = Object.values(state.jobs).filter(
    job =>
      job.status === 'done' &&
      job.sourceAvailable !== false &&
      job.uploadPath &&
      fs.existsSync(job.uploadPath)
  );

  for (const job of retained) {
    if (ttlMs <= 0) {
      drop(job);
      continue;
    }
    const keptAt = Date.parse(job.sourceRetainedAt || job.finishedAt || job.updatedAt);
    if (!Number.isFinite(keptAt) || now - keptAt > ttlMs) drop(job);
  }

  const alive = retained
    .filter(job => job.sourceAvailable !== false && fs.existsSync(job.uploadPath))
    .map(job => {
      let size = 0;
      try {
        size = fs.statSync(job.uploadPath).size;
      } catch (_) {
        /* 已不存在 */
      }
      return {
        job,
        size,
        at: Date.parse(job.sourceRetainedAt || job.finishedAt || job.updatedAt) || 0,
      };
    })
    .sort((a, b) => a.at - b.at);

  let total = alive.reduce((sum, item) => sum + item.size, 0);
  for (const item of alive) {
    if (total <= maxBytes) break;
    drop(item.job);
    total -= item.size;
  }

  if (removed) save();
  return { removed, freedBytes };
}

/** 清理崩溃残留：无任务引用的上传文件超过 TTL 即删；孤儿工作目录直接删。 */
function cleanupStale({ ttlMs = CONFIG.staleUploadTtlMs, now = Date.now() } = {}) {
  ensureDirs();
  let removedUploads = 0;
  const referenced = new Set(
    Object.values(state.jobs)
      .filter(
        job =>
          job.uploadPath &&
          (isActive(job.status) || (job.status === 'done' && job.sourceAvailable !== false))
      )
      .map(job => path.resolve(job.uploadPath))
  );

  for (const entry of fs.readdirSync(UPLOAD_DIR, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = path.join(UPLOAD_DIR, entry.name);
    if (referenced.has(path.resolve(full))) continue;
    try {
      const stat = fs.statSync(full);
      if (now - stat.mtimeMs < ttlMs) continue;
      fs.unlinkSync(full);
      removedUploads += 1;
    } catch (_) {
      /* 文件可能被并发删除 */
    }
  }

  let removedWorkDirs = 0;
  const runningId = running ? running.id : null;
  for (const entry of fs.readdirSync(WORK_ROOT, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (runningId && entry.name === runningId) continue;
    removePath(path.join(WORK_ROOT, entry.name));
    removedWorkDirs += 1;
  }

  return { removedUploads, removedWorkDirs };
}

/**
 * 启动恢复：非终态任务重新入队；上传文件没了就判失败，不留永久 queued。
 * 与 Agent 任务恢复同口径——恢复失败不得阻止服务启动，调用方负责兜底。
 */
function recover() {
  load(true);
  loadAsks(true);
  shuttingDown = false;
  queue = [];
  let requeued = 0;
  let failed = 0;

  const cleanup = cleanupStale();
  const prunedAsks = pruneAsks();
  const prunedSources = pruneRetainedSources();

  for (const job of Object.values(state.jobs)) {
    if (!isActive(job.status)) continue;
    const exists = job.uploadPath && fs.existsSync(job.uploadPath);
    if (!exists) {
      finalize(job, 'failed', {
        error: { code: 'video_upload_missing', message: '任务中断且上传文件已丢失' },
      });
      failed += 1;
      continue;
    }
    job.status = 'queued';
    job.stage = 'queued';
    job.cancelRequested = false;
    job.progress = { frames: 0, framesExtracted: 0, batches: 0, batchesDone: 0 };
    job.updatedAt = nowIso();
    queue.push(job.id);
    requeued += 1;
  }

  if (requeued) save();
  setImmediate(pump);

  return {
    requeued,
    failed,
    removedUploads: cleanup.removedUploads,
    removedWorkDirs: cleanup.removedWorkDirs,
    prunedAsks,
    prunedSources: prunedSources.removed,
  };
}

function shutdown() {
  shuttingDown = true;
  queue = [];
  if (running && running.controller) {
    running.controller.abort();
  }
}

/** P3：按用户聚合任务量与失败分布，供运维面板/配额判断使用。只读任务表，不读产物。 */
function statsForUser(userId, { topFailures = 5 } = {}) {
  load();
  const owner = String(userId || 'default');
  const list = Object.values(state.jobs).filter(job => String(job.userId) === owner);

  const byStatus = {};
  const failures = {};
  let uploadBytes = 0;
  let durationSum = 0;
  let durationCount = 0;
  let lastCreatedAt = null;

  for (const job of list) {
    byStatus[job.status] = (byStatus[job.status] || 0) + 1;
    uploadBytes += Number(job.uploadBytes) || 0;
    if (job.error && job.error.code) {
      failures[job.error.code] = (failures[job.error.code] || 0) + 1;
    }
    if (job.status === 'done' && job.startedAt && job.finishedAt) {
      const span = Date.parse(job.finishedAt) - Date.parse(job.startedAt);
      if (Number.isFinite(span) && span >= 0) {
        durationSum += span;
        durationCount += 1;
      }
    }
    if (!lastCreatedAt || String(job.createdAt) > String(lastCreatedAt)) {
      lastCreatedAt = job.createdAt || null;
    }
  }

  const failureCodes = Object.entries(failures)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, Math.max(1, Math.min(20, topFailures)))
    .map(([code, count]) => ({ code, count }));

  return {
    total: list.length,
    byStatus,
    uploadBytes,
    failureCodes,
    avgProcessingMs: durationCount ? Math.round(durationSum / durationCount) : null,
    lastCreatedAt,
  };
}

/** P3：当前用户当日配额快照。 */
function getQuota(userId) {
  return quota.snapshot(userId);
}

function resetForTests() {
  state = null;
  asksState = null;
  queue = [];
  running = null;
  shuttingDown = false;
  pipelineRunner = defaultPipeline.runPipeline;
  askRunner = defaultAnswer.answerQuestion;
  artifactStore = defaultArtifactStore;
  deepDeps = createDeepDeps();
  pendingAsks.clear();
  quota._resetForTests();
  load(true);
  loadAsks(true);
}

function setPipelineForTests(fn) {
  pipelineRunner = fn;
}

function setAskRunnerForTests(fn) {
  askRunner = fn;
}

function setDeepDepsForTests(partial) {
  deepDeps = { ...deepDeps, ...(partial || {}) };
}

function setArtifactStoreForTests(stub) {
  artifactStore = stub;
}

function getStateForTests() {
  load();
  return state;
}

module.exports = {
  STORE_FILE,
  ASKS_FILE,
  UPLOAD_DIR,
  WORK_ROOT,
  ACTIVE_STATUSES,
  TERMINAL_STATUSES,
  STAGE_ORDER,
  uploadPathFor,
  workDirFor,
  createJob,
  getJob,
  getForUser,
  listForUser,
  cancel,
  ask,
  listAsks,
  getTimeline,
  remove,
  recover,
  shutdown,
  cleanupStale,
  pruneRetainedSources,
  statsForUser,
  getQuota,
  publicView,
  validateVideoFile,
  _resetForTests: resetForTests,
  _setPipelineForTests: setPipelineForTests,
  _setAskRunnerForTests: setAskRunnerForTests,
  _setDeepDepsForTests: setDeepDepsForTests,
  _setArtifactStoreForTests: setArtifactStoreForTests,
  _getStateForTests: getStateForTests,
};
