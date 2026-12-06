/**
 * 视频流水线（P0）：阶段推进、失败隔离、部分交付、取消。
 * ffmpeg 与模型都用桩，验证的是流水线的错误边界，不是解码/推理质量。
 */
const os = require('os');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-video-pipeline-'));
process.env.BLUEBIRD_DATA_DIR = TMP;

const { runPipeline, mergeTimeline, mergeUsage } = require('../server/video/pipeline');
const { CONFIG } = require('../server/video/config');
const { VideoError } = require('../server/video/errors');

const SMALL = Object.freeze({
  ...CONFIG,
  maxDurationSec: 60,
  frameBatchSize: 2,
  maxFrames: 4,
  frameMinIntervalSec: 1,
});

function frames(count) {
  return Array.from({ length: count }, (_, index) => ({
    atSec: index + 1,
    path: path.join(TMP, `frame-${index}.jpg`),
    bytes: 10,
  }));
}

function baseProbe(durationSec = 10) {
  return async () => ({
    durationSec,
    width: 640,
    height: 360,
    videoCodec: 'h264',
    hasAudio: false,
    formatName: 'mp4',
  });
}

function baseExtract(list = frames(4), failures = []) {
  return async () => ({ frames: list, failures });
}

test('成功路径：阶段按序上报，时间线有序返回', async () => {
  const stages = [];
  const output = await runPipeline({
    uploadPath: path.join(TMP, 'input.mp4'),
    workDir: path.join(TMP, 'work'),
    config: SMALL,
    onStage: (stage, info) => stages.push({ stage, info }),
    deps: {
      probe: baseProbe(10),
      extractFrames: baseExtract(),
      analyzeFrames: async ({ frames: batch }) => ({
        events: [
          { start: batch[0].atSec, end: batch[0].atSec + 1, text: `事件${batch[0].atSec}`, confidence: 0.8 },
        ],
        usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
      }),
    },
  });

  assert.equal(output.partial, false);
  assert.equal(output.timeline.length, 2);
  assert.deepEqual(output.timeline.map(item => item.text), ['事件1', '事件3']);
  assert.deepEqual(output.frames, { extracted: 4, planned: 4 });
  assert.deepEqual(output.batches, { total: 2, completed: 2 });
  assert.deepEqual(output.usage, { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 });

  const names = stages.map(item => item.stage);
  assert.ok(names.includes('probing'));
  assert.ok(names.includes('extracting'));
  assert.ok(names.includes('analyzing'));
  assert.ok(names.includes('indexing'));
  assert.equal(names[names.length - 1], 'indexing');
});

test('超长视频在探测后直接失败，不进入抽帧', async () => {
  let extracted = false;
  await assert.rejects(
    () =>
      runPipeline({
        uploadPath: path.join(TMP, 'long.mp4'),
        workDir: path.join(TMP, 'work-long'),
        config: SMALL,
        deps: {
          probe: baseProbe(61),
          extractFrames: async () => {
            extracted = true;
            return { frames: [], failures: [] };
          },
          analyzeFrames: async () => ({ events: [] }),
        },
      }),
    error => error.code === 'video_too_long' && error.status === 413
  );
  assert.equal(extracted, false);
});

test('一帧都没抽出来时整体失败，不把空时间线当成功', async () => {
  await assert.rejects(
    () =>
      runPipeline({
        uploadPath: path.join(TMP, 'blank.mp4'),
        workDir: path.join(TMP, 'work-blank'),
        config: SMALL,
        deps: {
          probe: baseProbe(10),
          extractFrames: baseExtract([], [{ atSec: 1, code: 'ffmpeg_failed', detail: '' }]),
          analyzeFrames: async () => ({ events: [] }),
        },
      }),
    error => error.code === 'video_extract_failed' && error.status === 415
  );
});

test('单批失败只记 failures，不把失败文字写进时间线', async () => {
  let call = 0;
  const output = await runPipeline({
    uploadPath: path.join(TMP, 'partial.mp4'),
    workDir: path.join(TMP, 'work-partial'),
    config: SMALL,
    deps: {
      probe: baseProbe(10),
      extractFrames: baseExtract(),
      analyzeFrames: async ({ frames: batch }) => {
        call += 1;
        if (call === 2) throw new VideoError('video_model_failed', '模型失败', 502, 'server');
        return {
          events: [
            { start: batch[0].atSec, end: batch[0].atSec + 1, text: '正常事件', confidence: 0.7 },
          ],
        };
      },
    },
  });

  assert.equal(output.partial, true);
  assert.equal(output.timeline.length, 1);
  assert.equal(output.timeline[0].text, '正常事件');
  assert.equal(output.failures.length, 1);
  assert.equal(output.failures[0].stage, 'analyze');
  assert.equal(output.failures[0].batch, 1);
  assert.equal(output.batches.completed, 2);
  assert.ok(!output.timeline.some(item => item.text.includes('失败')));
});

test('全部批次失败时整体失败', async () => {
  await assert.rejects(
    () =>
      runPipeline({
        uploadPath: path.join(TMP, 'fail.mp4'),
        workDir: path.join(TMP, 'work-fail'),
        config: SMALL,
        deps: {
          probe: baseProbe(10),
          extractFrames: baseExtract(),
          analyzeFrames: async () => {
            throw new VideoError('video_model_failed', '模型失败', 502);
          },
        },
      }),
    error => error.code === 'video_analysis_failed' && error.status === 502
  );
});

test('取消信号在批次之间生效，后续批次不再调用模型', async () => {
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(
    () =>
      runPipeline({
        uploadPath: path.join(TMP, 'cancel.mp4'),
        workDir: path.join(TMP, 'work-cancel'),
        signal: controller.signal,
        config: SMALL,
        deps: {
          probe: baseProbe(10),
          extractFrames: baseExtract(),
          analyzeFrames: async () => {
            calls += 1;
            controller.abort();
            return { events: [] };
          },
        },
      }),
    error => error.code === 'video_cancelled' && error.status === 499
  );
  assert.equal(calls, 1);
});

test('时间线合并：同文本重叠去重，保留高置信度，按上限裁剪', () => {
  const merged = mergeTimeline(
    [
      { start: 10, end: 12, text: '同一事件', confidence: 0.4 },
      { start: 10.5, end: 12.5, text: '同一事件', confidence: 0.9 },
      { start: 1, end: 2, text: '较早事件', confidence: null },
    ],
    { maxEvents: 10 }
  );
  assert.equal(merged.length, 2);
  assert.equal(merged[0].text, '较早事件');
  assert.equal(merged[1].confidence, 0.9);

  const limited = mergeTimeline(
    Array.from({ length: 5 }, (_, index) => ({
      start: index,
      end: index + 1,
      text: `事件${index}`,
      confidence: null,
    })),
    { maxEvents: 3 }
  );
  assert.equal(limited.length, 3);
});

test('镜头模式：按镜头中点抽帧并记录采样来源', async () => {
  const seen = {};
  const SHOTS = { ...SMALL, sceneMode: 'shots', sceneThreshold: 0.3 };
  const output = await runPipeline({
    uploadPath: path.join(TMP, 'shots.mp4'),
    workDir: path.join(TMP, 'work-shots'),
    config: SHOTS,
    deps: {
      probe: baseProbe(20),
      detectScenes: async () => [6, 12],
      extractFrames: async ({ timestamps }) => {
        seen.timestamps = timestamps;
        return { frames: timestamps.map(atSec => ({ atSec, path: '/tmp/x.jpg', bytes: 1 })), failures: [] };
      },
      analyzeFrames: async ({ frames: batch }) => ({
        events: [{ start: batch[0].atSec, end: batch[0].atSec + 1, text: '事件', confidence: 0.5 }],
      }),
    },
  });

  assert.deepEqual(seen.timestamps, [3, 9, 16]);
  assert.deepEqual(output.sampling, { mode: 'shots', scenes: 2, fallback: null });
  assert.equal(output.frames.planned, 3);
});

test('镜头检测失败退回均匀抽帧，并在 sampling 里标明原因', async () => {
  const seen = {};
  const SHOTS = { ...SMALL, sceneMode: 'shots' };
  const output = await runPipeline({
    uploadPath: path.join(TMP, 'shots-fail.mp4'),
    workDir: path.join(TMP, 'work-shots-fail'),
    config: SHOTS,
    deps: {
      probe: baseProbe(20),
      detectScenes: async () => {
        const error = new Error('scene failed');
        error.code = 'video_scene_failed';
        throw error;
      },
      extractFrames: async ({ timestamps }) => {
        seen.timestamps = timestamps;
        return { frames: timestamps.slice(0, 1).map(atSec => ({ atSec, path: '/tmp/x.jpg', bytes: 1 })), failures: [] };
      },
      analyzeFrames: async () => ({ events: [] }),
    },
  });

  assert.equal(output.sampling.mode, 'shots');
  assert.equal(output.sampling.fallback, 'video_scene_failed');
  // 退回均匀：6 个时间点（20 秒 / 最小间隔 1 秒，受 maxFrames=4 限制）
  assert.equal(seen.timestamps.length, 4);
});

test('usage 合并：缺失字段不参与，全缺失返回 null', () => {
  assert.deepEqual(
    mergeUsage([{ prompt_tokens: 1, completion_tokens: 2 }, null]),
    { prompt_tokens: 1, completion_tokens: 2, total_tokens: 0 }
  );
  assert.equal(mergeUsage([null, undefined]), null);
});
