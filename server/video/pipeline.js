'use strict';

const { CONFIG, frameTimestamps } = require('./config');
const { VideoError } = require('./errors');
const ffmpeg = require('./ffmpeg');
const vision = require('./vision');
const { shotTimestamps } = require('./sampling');

/**
 * 单次视频任务的执行流水线（P0 只做画面线，不含音频）。
 *
 *   probing → extracting → analyzing → indexing
 *
 * 设计边界：
 * - 阶段推进通过 onStage 回调上报，流水线本身不碰任务存储；
 * - 单批模型失败不污染时间线：失败段不进 timeline，只进 failures，
 *   否则后续问答会把“这一段分析失败”当成视频内容；
 * - 全部批次失败才整体失败；部分成功按 partial 交付，不假装完整。
 */

function chunk(items, size) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** 时间线去重与裁剪：同一文本、时间高度重叠的条目只保留置信度最高的一条。 */
function mergeTimeline(events, { maxEvents } = {}) {
  const list = Array.isArray(events) ? events : [];
  const sorted = [...list].sort((a, b) => a.start - b.start || a.end - b.end);
  const kept = [];

  for (const item of sorted) {
    const duplicate = kept.find(
      prev =>
        prev.text === item.text &&
        Math.abs(prev.start - item.start) < 2 &&
        Math.abs(prev.end - item.end) < 2
    );
    if (duplicate) {
      const prevScore = duplicate.confidence === null ? -1 : duplicate.confidence;
      const nextScore = item.confidence === null ? -1 : item.confidence;
      if (nextScore > prevScore) Object.assign(duplicate, item);
      continue;
    }
    kept.push({ ...item });
  }

  const limit = Number.isFinite(maxEvents) ? maxEvents : CONFIG.maxTimelineEvents;
  return kept.slice(0, limit);
}

function mergeUsage(items) {
  const total = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  let seen = false;
  for (const usage of items) {
    if (!usage || typeof usage !== 'object') continue;
    for (const key of Object.keys(total)) {
      const value = Number(usage[key]);
      if (Number.isFinite(value)) {
        total[key] += value;
        seen = true;
      }
    }
  }
  return seen ? total : null;
}

/**
 * 跑完一次流水线。
 *
 * @param {object} input
 * @param {string} input.uploadPath 上传文件绝对路径
 * @param {string} input.workDir 抽帧工作目录
 * @param {AbortSignal} input.signal 取消信号
 * @param {(stage:string, info?:object)=>void} [input.onStage]
 * @returns {Promise<{timeline:Array, partial:boolean, failures:Array, meta:object}>}
 */
async function runPipeline({
  uploadPath,
  workDir,
  signal = null,
  onStage = () => {},
  config = CONFIG,
  providerId = null,
  modelId = null,
  deps = {},
} = {}) {
  const probe = deps.probe || ffmpeg.probe;
  const extractFrames = deps.extractFrames || ffmpeg.extractFrames;
  const analyzeFrames = deps.analyzeFrames || vision.analyzeFrames;
  const detectScenes = deps.detectScenes || ffmpeg.detectScenes;

  onStage('probing');
  const meta = await probe({ input: uploadPath, signal, timeoutMs: config.probeTimeoutMs });

  if (meta.durationSec > config.maxDurationSec) {
    throw new VideoError(
      'video_too_long',
      `视频时长超过上限（${Math.floor(config.maxDurationSec / 60)} 分钟）`,
      413
    );
  }
  if (meta.durationSec < config.minDurationSec) {
    throw new VideoError('video_too_short', '视频过短，无法分析', 415);
  }

  // P3：默认均匀抽帧；显式 sceneMode=shots 时先探测镜头边界，失败退回均匀
  let timestamps = frameTimestamps(meta.durationSec, config);
  let sampling = { mode: 'uniform', scenes: 0, fallback: null };
  if (config.sceneMode === 'shots') {
    try {
      const scenes = await detectScenes({
        input: uploadPath,
        signal,
        timeoutMs: config.sceneTimeoutMs,
        threshold: config.sceneThreshold,
      });
      const byShot = shotTimestamps(scenes, meta.durationSec, {
        maxFrames: config.maxFrames,
      });
      if (scenes.length > 0 && byShot.length >= 2) {
        timestamps = byShot;
        sampling = { mode: 'shots', scenes: scenes.length, fallback: null };
      } else {
        sampling = { mode: 'shots', scenes: scenes.length, fallback: 'too_few_shots' };
      }
    } catch (error) {
      if (error && error.code === 'video_cancelled') throw error;
      sampling = {
        mode: 'shots',
        scenes: 0,
        fallback: (error && error.code) || 'scene_failed',
      };
    }
    if (sampling.fallback) timestamps = frameTimestamps(meta.durationSec, config);
  }

  onStage('extracting', {
    frames: timestamps.length,
    durationSec: meta.durationSec,
    sampling: sampling.mode,
  });

  const extraction = await extractFrames({
    input: uploadPath,
    outDir: workDir,
    timestamps,
    signal,
    concurrency: config.extractConcurrency,
    timeoutMs: config.frameTimeoutMs,
  });

  const frames = extraction.frames;
  if (!frames.length) {
    throw new VideoError(
      'video_extract_failed',
      '无法从视频中抽取任何画面',
      415,
      extraction.failures
        .map(item => `${item.atSec}s:${item.code}`)
        .slice(0, 5)
        .join(',')
    );
  }

  const batches = chunk(frames, config.frameBatchSize);
  onStage('analyzing', { frames: frames.length, batches: batches.length });

  const events = [];
  const failures = extraction.failures.map(item => ({ stage: 'extract', ...item }));
  let completedBatches = 0;
  const usageItems = [];

  // 顺序执行：批次之间不并发，避免多批大图同时打上游（成本与限流都不可控）
  for (let index = 0; index < batches.length; index += 1) {
    if (signal && signal.aborted) {
      throw new VideoError('video_cancelled', '任务已取消', 499);
    }

    const batch = batches[index];
    try {
      const result = await analyzeFrames({
        frames: batch,
        providerId,
        modelId,
        durationSec: meta.durationSec,
        signal,
        retries: config.modelRetries,
        timeoutMs: config.modelTimeoutMs,
        maxTokens: config.modelMaxTokens,
        maxEvents: config.maxEventsPerBatch,
      });
      events.push(...result.events);
      usageItems.push(result.usage);
    } catch (error) {
      if (error && error.code === 'video_cancelled') throw error;
      failures.push({
        stage: 'analyze',
        batch: index,
        fromSec: batch[0] ? batch[0].atSec : null,
        toSec: batch[batch.length - 1] ? batch[batch.length - 1].atSec : null,
        code: (error && error.code) || 'vision_failed',
        detail: (error && error.detail) || '',
      });
    }

    completedBatches += 1;
    onStage('analyzing', {
      frames: frames.length,
      batches: batches.length,
      batchesDone: completedBatches,
    });
  }

  const analyzeFailures = failures.filter(item => item.stage === 'analyze');
  if (batches.length > 0 && analyzeFailures.length === batches.length) {
    throw new VideoError(
      'video_analysis_failed',
      '全部画面批次分析失败',
      502,
      `${analyzeFailures.length}/${batches.length}`
    );
  }

  onStage('indexing', { events: events.length });

  const timeline = mergeTimeline(events, { maxEvents: config.maxTimelineEvents });
  const partial = failures.length > 0;

  return {
    timeline,
    partial,
    failures,
    meta,
    sampling,
    usage: mergeUsage(usageItems),
    frames: { extracted: frames.length, planned: timestamps.length },
    batches: { total: batches.length, completed: completedBatches },
  };
}

module.exports = { runPipeline, mergeTimeline, mergeUsage, chunk };
