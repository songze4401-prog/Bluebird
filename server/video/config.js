'use strict';

/* global process */

/**
 * 视频任务限额与超时。
 *
 * 全部走环境变量覆盖，但都有硬上限/下限：这些值是成本与稳定性的边界
 * （上传体积决定磁盘、抽帧数决定视觉 token、并发决定 ffmpeg 进程数），
 * 不能让一条环境变量把服务变成无界资源消耗。
 */

function intEnv(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || raw === '') return fallback;
  const value = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function floatEnv(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || raw === '') return fallback;
  const value = Number.parseFloat(String(raw));
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

const MB = 1024 * 1024;

const CONFIG = Object.freeze({
  // 单个上传硬上限 300MB（任务书口径）
  maxUploadBytes: intEnv('BLUEBIRD_VIDEO_MAX_BYTES', 300 * MB, MB, 1024 * MB),
  // 时长上限 30 分钟；超过直接失败，不进抽帧
  maxDurationSec: intEnv('BLUEBIRD_VIDEO_MAX_DURATION_SEC', 1800, 10, 4 * 3600),
  minDurationSec: 0.5,

  // 均匀抽帧上限 48 帧，每 8 帧一批（任务书口径）
  maxFrames: intEnv('BLUEBIRD_VIDEO_MAX_FRAMES', 48, 2, 96),
  frameBatchSize: intEnv('BLUEBIRD_VIDEO_BATCH_SIZE', 8, 1, 16),
  // 每帧最小时间间隔 5s：短视频不会退化成每 0.1 秒一帧地烧钱
  frameMinIntervalSec: intEnv('BLUEBIRD_VIDEO_FRAME_INTERVAL_SEC', 5, 1, 60),
  extractConcurrency: intEnv('BLUEBIRD_VIDEO_EXTRACT_CONCURRENCY', 4, 1, 8),

  probeTimeoutMs: intEnv('BLUEBIRD_VIDEO_PROBE_TIMEOUT_MS', 30000, 3000, 120000),
  frameTimeoutMs: intEnv('BLUEBIRD_VIDEO_FRAME_TIMEOUT_MS', 60000, 5000, 300000),
  modelTimeoutMs: intEnv('BLUEBIRD_VIDEO_MODEL_TIMEOUT_MS', 120000, 10000, 600000),
  modelMaxTokens: intEnv('BLUEBIRD_VIDEO_MODEL_MAX_TOKENS', 1600, 200, 4000),
  modelRetries: intEnv('BLUEBIRD_VIDEO_MODEL_RETRIES', 2, 0, 4),

  // 队列与存储边界：避免上传/任务表无限增长
  maxQueued: intEnv('BLUEBIRD_VIDEO_MAX_QUEUED', 20, 1, 200),
  maxStoredJobs: intEnv('BLUEBIRD_VIDEO_MAX_JOBS', 200, 20, 2000),
  // 进程崩溃残留的半成品上传，启动后超过该时长即回收
  staleUploadTtlMs: intEnv('BLUEBIRD_VIDEO_UPLOAD_TTL_MS', 24 * 3600 * 1000, 3600 * 1000, 7 * 24 * 3600 * 1000),

  // 单批视觉分析的事件条数与时间线总条数上限：控制 artifact 体积与后续问答成本
  maxEventsPerBatch: intEnv('BLUEBIRD_VIDEO_MAX_EVENTS_PER_BATCH', 12, 1, 40),
  maxTimelineEvents: intEnv('BLUEBIRD_VIDEO_MAX_TIMELINE_EVENTS', 200, 10, 1000),

  // P1 问答：每个任务最多追问次数、单次送入模型的时间线窗口数
  askPerJob: intEnv('BLUEBIRD_VIDEO_ASK_PER_JOB', 10, 1, 50),
  askWindows: intEnv('BLUEBIRD_VIDEO_ASK_WINDOWS', 8, 1, 20),
  askMaxQuestionChars: intEnv('BLUEBIRD_VIDEO_ASK_MAX_QUESTION_CHARS', 500, 20, 2000),
  askTimeoutMs: intEnv('BLUEBIRD_VIDEO_ASK_TIMEOUT_MS', 90000, 10000, 300000),
  askMaxTokens: intEnv('BLUEBIRD_VIDEO_ASK_MAX_TOKENS', 700, 200, 2000),

  // P2 按需重抽帧：源视频保留策略 + 局部采样密度
  // 保留是为了能回到原片重采样；0 表示回到 P0 口径（终态即删，深度追问自动降级）。
  sourceTtlMs: intEnv('BLUEBIRD_VIDEO_SOURCE_TTL_MS', 24 * 3600 * 1000, 0, 7 * 24 * 3600 * 1000),
  sourceMaxBytes: intEnv('BLUEBIRD_VIDEO_SOURCE_MAX_BYTES', 2 * 1024 * 1024 * 1024, 0, 64 * 1024 * 1024 * 1024),
  deepWindows: intEnv('BLUEBIRD_VIDEO_DEEP_WINDOWS', 2, 1, 4),
  deepFramesPerWindow: intEnv('BLUEBIRD_VIDEO_DEEP_FRAMES_PER_WINDOW', 6, 2, 20),
  deepPadSec: intEnv('BLUEBIRD_VIDEO_DEEP_PAD_SEC', 2, 0, 10),

  // P3 配额：按用户按自然日（UTC）计数，防止单用户把视觉调用与磁盘打满
  quotaJobsPerDay: intEnv('BLUEBIRD_VIDEO_QUOTA_JOBS_PER_DAY', 20, 1, 500),
  quotaUploadBytesPerDay: intEnv(
    'BLUEBIRD_VIDEO_QUOTA_UPLOAD_BYTES_PER_DAY',
    2 * 1024 * 1024 * 1024,
    MB,
    64 * 1024 * 1024 * 1024
  ),
  quotaAsksPerDay: intEnv('BLUEBIRD_VIDEO_QUOTA_ASKS_PER_DAY', 100, 1, 5000),
  quotaDeepPerDay: intEnv('BLUEBIRD_VIDEO_QUOTA_DEEP_PER_DAY', 30, 0, 1000),

  // P3 镜头切分：默认均匀抽帧，显式切到 shots 才按镜头边界采样
  sceneMode: process.env.BLUEBIRD_VIDEO_SCENE_MODE === 'shots' ? 'shots' : 'uniform',
  sceneThreshold: floatEnv('BLUEBIRD_VIDEO_SCENE_THRESHOLD', 0.3, 0.05, 0.9),
  sceneTimeoutMs: intEnv('BLUEBIRD_VIDEO_SCENE_TIMEOUT_MS', 90000, 5000, 600000),

  // ffmpeg 二进制：显式配置优先，否则依赖 PATH
  ffmpegPath: process.env.BLUEBIRD_FFMPEG_PATH || '',
  ffprobePath: process.env.BLUEBIRD_FFPROBE_PATH || '',
});

/** 按视频时长计算均匀抽帧时间点（秒）。 */
function frameTimestamps(durationSec, config = CONFIG) {
  const duration = Number(durationSec);
  if (!Number.isFinite(duration) || duration <= 0) return [];
  const byInterval = Math.ceil(duration / config.frameMinIntervalSec);
  const count = Math.min(config.maxFrames, Math.max(2, byInterval));
  const step = duration / count;
  const out = [];
  for (let i = 0; i < count; i += 1) {
    // 取区间中点，避开片头黑场与片尾字幕
    out.push(Number(((i + 0.5) * step).toFixed(3)));
  }
  return out;
}

module.exports = { CONFIG, frameTimestamps, intEnv, floatEnv };
