/* global __dirname, Buffer */
/**
 * ffmpeg/ffprobe 封装（P0）。
 *
 * 不依赖宿主安装 ffmpeg：测试写一个 .js 假二进制，由 runProcess 用当前 node
 * 直接执行——这也顺带验证了「.js 二进制走 node」这条部署形态。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-video-ffmpeg-'));
process.env.BLUEBIRD_DATA_DIR = TMP;

const ffmpeg = require('../server/video/ffmpeg');
const { CONFIG } = require('../server/video/config');

const FAKE = path.join(TMP, 'fake-ffmpeg.js');

fs.writeFileSync(
  FAKE,
  `const fs = require('fs');
const args = process.argv.slice(2);
const mode = process.env.FAKE_FFMPEG_MODE || 'ok';

if (mode === 'hang') {
  setInterval(() => {}, 1000);
  return;
}

if (args.some(arg => String(arg).includes('showinfo'))) {
  if (mode === 'scene-fail') {
    process.stderr.write('scene detection failed');
    process.exit(1);
  }
  if (mode === 'scene-none') {
    process.stderr.write('[Parsed_showinfo_1 @ 0x1] n:0 pts:-1 pts_time:0 config in time_base\\n');
    process.exit(0);
  }
  process.stderr.write('[Parsed_showinfo_1 @ 0x1] n:0 pts:120 pts_time:6.0 fmt:yuv420p\\n');
  process.stderr.write('[Parsed_showinfo_1 @ 0x1] n:1 pts:250 pts_time:12.5 fmt:yuv420p\\n');
  process.exit(0);
}

if (args.includes('-print_format')) {
  if (mode === 'fail') {
    process.stderr.write('Invalid data found when processing input');
    process.exit(1);
  }
  if (mode === 'novideo') {
    process.stdout.write(JSON.stringify({
      format: { duration: '9.0', format_name: 'mp3' },
      streams: [{ codec_type: 'audio', codec_name: 'mp3' }],
    }));
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({
    format: { duration: '12.5', format_name: 'mov,mp4,m4a' },
    streams: [
      { codec_type: 'video', codec_name: 'h264', width: 1280, height: 720 },
      { codec_type: 'audio', codec_name: 'aac' },
    ],
  }));
  process.exit(0);
}

const target = args[args.length - 1];
if (mode === 'frame-fail') {
  process.stderr.write('frame extraction failed');
  process.exit(1);
}
if (mode === 'frame-mixed' && /frame-000[13]\\.jpg$/.test(target)) {
  process.stderr.write('bad frame');
  process.exit(1);
}
fs.writeFileSync(target, Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x01, 0x02]));
`,
  'utf8'
);

const input = path.join(TMP, 'input.mp4');
fs.writeFileSync(input, Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]));

function setMode(mode) {
  process.env.FAKE_FFMPEG_MODE = mode || 'ok';
}

test.beforeEach(() => setMode('ok'));
test.after(() => {
  delete process.env.FAKE_FFMPEG_MODE;
});

test('probe 解析时长、分辨率与音轨', async () => {
  const meta = await ffmpeg.probe({ input, binary: FAKE });
  assert.equal(meta.durationSec, 12.5);
  assert.equal(meta.width, 1280);
  assert.equal(meta.height, 720);
  assert.equal(meta.videoCodec, 'h264');
  assert.equal(meta.hasAudio, true);
});

test('probe 遇到无视频流直接 415', async () => {
  setMode('novideo');
  await assert.rejects(
    () => ffmpeg.probe({ input, binary: FAKE }),
    error => error.code === 'video_no_video_stream' && error.status === 415
  );
});

test('probe 遇到解码失败返回 video_probe_failed 且带 stderr 摘要', async () => {
  setMode('fail');
  await assert.rejects(
    () => ffmpeg.probe({ input, binary: FAKE }),
    error =>
      error.code === 'video_probe_failed' &&
      error.status === 415 &&
      error.detail.includes('Invalid data')
  );
});

test('二进制不存在时返回 video_ffmpeg_missing，而不是未捕获异常', async () => {
  await assert.rejects(
    () => ffmpeg.probe({ input, binary: path.join(TMP, 'no-such-ffprobe') }),
    error => error.code === 'video_ffmpeg_missing' && error.status === 500
  );
});

test('probe 超时会杀掉挂住的进程并返回 video_probe_timeout', async () => {
  setMode('hang');
  const started = Date.now();
  await assert.rejects(
    () => ffmpeg.probe({ input, binary: FAKE, timeoutMs: 300 }),
    error => error.code === 'video_probe_timeout' && error.status === 504
  );
  assert.ok(Date.now() - started < 5000, '超时必须在期限附近结束');
});

test('取消信号会终止 ffmpeg 并返回 video_cancelled', async () => {
  setMode('hang');
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 50);
  await assert.rejects(
    () => ffmpeg.probe({ input, binary: FAKE, signal: controller.signal }),
    error => error.code === 'video_cancelled' && error.status === 499
  );
});

test('extractFrames 按时间点落盘并按时间排序', async () => {
  const outDir = path.join(TMP, 'frames-ok');
  const result = await ffmpeg.extractFrames({
    input,
    outDir,
    timestamps: [8, 2, 5],
    binary: FAKE,
    concurrency: 2,
  });
  assert.equal(result.failures.length, 0);
  assert.deepEqual(result.frames.map(item => item.atSec), [2, 5, 8]);
  for (const frame of result.frames) {
    assert.ok(frame.bytes > 0);
    assert.ok(fs.existsSync(frame.path));
  }
});

test('单帧失败只进 failures，不终止整批', async () => {
  setMode('frame-mixed');
  const outDir = path.join(TMP, 'frames-mixed');
  const result = await ffmpeg.extractFrames({
    input,
    outDir,
    timestamps: [1, 2, 3, 4],
    binary: FAKE,
    concurrency: 1,
  });
  assert.equal(result.frames.length, 2);
  assert.equal(result.failures.length, 2);
  assert.ok(result.failures.every(item => item.code === 'ffmpeg_failed'));
});

test('全部抽帧失败时返回空 frames 与完整 failures', async () => {
  setMode('frame-fail');
  const outDir = path.join(TMP, 'frames-fail');
  const result = await ffmpeg.extractFrames({
    input,
    outDir,
    timestamps: [1, 2],
    binary: FAKE,
  });
  assert.equal(result.frames.length, 0);
  assert.equal(result.failures.length, 2);
});

test('detectScenes 解析 pts_time，去重并升序', async () => {
  const scenes = await ffmpeg.detectScenes({ input, binary: FAKE });
  assert.deepEqual(scenes, [6, 12.5]);
});

test('detectScenes 无有效时间返回空数组，失败返回确定性错误码', async () => {
  setMode('scene-none');
  assert.deepEqual(await ffmpeg.detectScenes({ input, binary: FAKE }), []);

  setMode('scene-fail');
  await assert.rejects(
    () => ffmpeg.detectScenes({ input, binary: FAKE }),
    error => error.code === 'video_scene_failed' && error.status === 500
  );
});

test('resolveBinary 优先环境变量，否则回落命令名', () => {
  assert.equal(ffmpeg.resolveBinary('ffmpeg', '/custom/ffmpeg'), '/custom/ffmpeg');
  assert.equal(ffmpeg.resolveBinary('ffprobe'), CONFIG.ffprobePath || 'ffprobe');
});
