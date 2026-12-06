'use strict';

/* global process, Buffer */

const fs = require('fs');
const path = require('path');
const { CONFIG } = require('./config');
const { VideoError } = require('./errors');
const { runProcess } = require('./process-runner');

/**
 * ffmpeg / ffprobe 封装。
 *
 * 不做 shell 拼接：全部参数以数组传给 spawn，路径里有什么字符都不会变成命令。
 * 二进制解析顺序：环境变量显式指定 → PATH 里的 ffmpeg/ffprobe。
 * 测试可以指向一个 .js 假二进制：以当前 node 进程执行，避免依赖宿主安装 ffmpeg。
 */

function resolveBinary(kind, override = '') {
  const explicit =
    override ||
    (kind === 'ffprobe' ? CONFIG.ffprobePath : CONFIG.ffmpegPath);
  if (explicit && String(explicit).trim()) return String(explicit).trim();
  return kind;
}

/** 统一 spawn 形态：.js 假二进制用当前 node 执行，其余按原样执行。 */
function spawnSpec(binary, args) {
  if (/\.js$/i.test(binary)) {
    return { command: process.execPath, args: [binary, ...args] };
  }
  return { command: binary, args };
}

function normalizeNumber(value) {
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

/**
 * 探测媒体信息。返回 {durationSec, width, height, videoCodec, hasAudio, formatName}。
 * 无视频流直接 415：纯音频文件不该进入抽帧流程。
 */
async function probe({
  input,
  signal = null,
  timeoutMs = CONFIG.probeTimeoutMs,
  binary = '',
} = {}) {
  if (!input) throw new VideoError('video_input_missing', '缺少输入文件', 400);
  const spec = spawnSpec(resolveBinary('ffprobe', binary), [
    '-v',
    'error',
    '-print_format',
    'json',
    '-show_format',
    '-show_streams',
    input,
  ]);

  const result = await runProcess({
    ...spec,
    timeoutMs,
    signal,
    maxOutputBytes: 4 * 1024 * 1024,
    errorOnTimeout: 'video_probe_timeout',
    timeoutMessage: '视频探测超时',
  });

  if (result.code !== 0) {
    throw new VideoError(
      'video_probe_failed',
      '视频无法解析（文件损坏或编码不受支持）',
      415,
      String(result.stderr || '').slice(-300)
    );
  }

  let payload;
  try {
    payload = JSON.parse(result.stdout);
  } catch (_) {
    throw new VideoError('video_probe_failed', '视频探测结果无法解析', 502);
  }

  const streams = Array.isArray(payload && payload.streams) ? payload.streams : [];
  const videoStream = streams.find(item => item && item.codec_type === 'video');
  if (!videoStream) {
    throw new VideoError('video_no_video_stream', '文件不含视频流', 415);
  }

  const format = payload && payload.format ? payload.format : {};
  const durationSec =
    normalizeNumber(format.duration) || normalizeNumber(videoStream.duration) || 0;

  if (!(durationSec > 0)) {
    throw new VideoError('video_probe_failed', '无法读取视频时长', 415);
  }

  return {
    durationSec: Number(durationSec.toFixed(3)),
    width: normalizeNumber(videoStream.width) || 0,
    height: normalizeNumber(videoStream.height) || 0,
    videoCodec: videoStream.codec_name || null,
    hasAudio: streams.some(item => item && item.codec_type === 'audio'),
    formatName: format.format_name || null,
  };
}

async function limitedMap(items, limit, worker, signal) {
  const results = new Array(items.length);
  let cursor = 0;

  async function run() {
    while (cursor < items.length) {
      if (signal && signal.aborted) throw new VideoError('video_cancelled', '任务已取消', 499);
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index], index);
    }
  }

  const workers = [];
  const width = Math.max(1, Math.min(limit, items.length));
  for (let i = 0; i < width; i += 1) workers.push(run());
  await Promise.all(workers);
  return results;
}

/**
 * 按时间点抽帧。每帧一次 ffmpeg（-ss 前置定位，快且不读全片）。
 *
 * 单帧失败不终止整批：返回 {frames, failures}，由流水线决定 partial 还是整体失败。
 * 缩放上限 768 宽：视觉 token 与画质的分界点，原始 4K 帧既贵又无额外信息。
 */
async function extractFrames({
  input,
  outDir,
  timestamps = [],
  signal = null,
  concurrency = CONFIG.extractConcurrency,
  timeoutMs = CONFIG.frameTimeoutMs,
  binary = '',
} = {}) {
  if (!input || !outDir) {
    throw new VideoError('video_input_missing', '缺少输入文件或输出目录', 400);
  }
  fs.mkdirSync(outDir, { recursive: true });

  const frames = [];
  const failures = [];
  const resolved = resolveBinary('ffmpeg', binary);

  await limitedMap(
    timestamps,
    concurrency,
    async (atSec, index) => {
      const name = `frame-${String(index).padStart(4, '0')}.jpg`;
      const target = path.join(outDir, name);
      const spec = spawnSpec(resolved, [
        '-hide_banner',
        '-loglevel',
        'error',
        '-ss',
        String(atSec),
        '-i',
        input,
        '-frames:v',
        '1',
        '-vf',
        'scale=min(768\\,iw):-2',
        '-q:v',
        '3',
        '-y',
        target,
      ]);

      try {
        const result = await runProcess({
          ...spec,
          timeoutMs,
          signal,
          maxOutputBytes: 1024 * 1024,
          errorOnTimeout: 'video_frame_timeout',
          timeoutMessage: '抽帧超时',
        });
        const stat = fs.existsSync(target) ? fs.statSync(target) : null;
        if (result.code !== 0 || !stat || stat.size === 0) {
          failures.push({
            atSec,
            code: result.code === 0 ? 'empty_frame' : 'ffmpeg_failed',
            detail: String(result.stderr || '').slice(-200),
          });
          return;
        }
        frames.push({ atSec, path: target, bytes: stat.size });
      } catch (error) {
        if (error && error.code === 'video_cancelled') throw error;
        failures.push({
          atSec,
          code: (error && error.code) || 'frame_failed',
          detail: (error && error.detail) || '',
        });
      }
    },
    signal
  );

  frames.sort((a, b) => a.atSec - b.atSec);
  failures.sort((a, b) => a.atSec - b.atSec);
  return { frames, failures };
}

/**
 * 探测镜头边界（ffmpeg scene 分数）。
 *
 * 用 `select='gt(scene,阈值)',showinfo` 跑一遍空输出，从 showinfo 行里取
 * pts_time。只解析明确的时间字段，不猜帧号；解析失败按空结果处理，
 * 由调用方退回均匀抽帧。
 */
async function detectScenes({
  input,
  signal = null,
  timeoutMs = CONFIG.sceneTimeoutMs,
  threshold = CONFIG.sceneThreshold,
  maxScenes = 400,
  binary = '',
} = {}) {
  if (!input) throw new VideoError('video_input_missing', '缺少输入文件', 400);
  const spec = spawnSpec(resolveBinary('ffmpeg', binary), [
    '-hide_banner',
    '-i',
    input,
    '-vf',
    `select='gt(scene,${threshold})',showinfo`,
    '-an',
    '-f',
    'null',
    '-',
  ]);

  const result = await runProcess({
    ...spec,
    timeoutMs,
    signal,
    maxOutputBytes: 8 * 1024 * 1024,
    errorOnTimeout: 'video_scene_timeout',
    timeoutMessage: '镜头检测超时',
  });

  if (result.code !== 0) {
    throw new VideoError(
      'video_scene_failed',
      '镜头检测失败',
      500,
      String(result.stderr || '').slice(-200)
    );
  }

  const times = [];
  const text = `${result.stdout}\n${result.stderr}`;
  for (const match of text.matchAll(/pts_time:([0-9]+(?:\.[0-9]+)?)/g)) {
    const value = Number(match[1]);
    if (!Number.isFinite(value) || value <= 0) continue;
    times.push(Number(value.toFixed(3)));
  }

  return [...new Set(times)].sort((a, b) => a - b).slice(0, Math.max(1, maxScenes));
}

module.exports = {
  resolveBinary,
  spawnSpec,
  probe,
  extractFrames,
  detectScenes,
};
