/* global __dirname, Buffer */
/**
 * 视觉分析层（P0）：提示词拼装、结构化解析、瞬态重试、取消。
 * 模型请求用注入的 request 桩，不触网；网关本身由 model-adapter 既有测试覆盖。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-video-vision-'));
process.env.BLUEBIRD_DATA_DIR = TMP;
process.env.DEEPSEEK_API_KEY = '';

const vision = require('../server/video/vision');
const { ModelCallError } = require('../server/model-adapter');

const FRAME_A = path.join(TMP, 'a.jpg');
const FRAME_B = path.join(TMP, 'b.jpg');
fs.writeFileSync(FRAME_A, Buffer.from([0xff, 0xd8, 0xff, 1]));
fs.writeFileSync(FRAME_B, Buffer.from([0xff, 0xd8, 0xff, 2]));

const FRAMES = [
  { atSec: 2.5, path: FRAME_A },
  { atSec: 7.5, path: FRAME_B },
];

function completion(content, model = 'stub-vision') {
  return {
    model,
    choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
  };
}

test('extractText 兼容字符串与 content 数组（不产生 [object Object]）', () => {
  assert.equal(vision.extractText('纯文本'), '纯文本');
  assert.equal(
    vision.extractText([{ type: 'text', text: '前半' }, { type: 'text', text: '后半' }]),
    '前半后半'
  );
  assert.equal(vision.extractText([{ type: 'image_url' }, '片段']), '片段');
  assert.equal(vision.extractText(null), '');
});

test('parseModelJson 去掉代码块与前后说明文字', () => {
  assert.deepEqual(vision.parseModelJson('{"events":[]}'), { events: [] });
  assert.deepEqual(vision.parseModelJson('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(vision.parseModelJson('结果如下：{"events":[{"start":1}]} 完毕'), {
    events: [{ start: 1 }],
  });
  assert.equal(vision.parseModelJson('没有 JSON'), null);
  assert.equal(vision.parseModelJson(''), null);
});

test('normalizeEvents 收敛时间范围、丢弃空文本、按开始时间排序', () => {
  const events = vision.normalizeEvents(
    [
      { start: 9, end: 4, text: '倒序', confidence: 2 },
      { start: 1, end: 2, text: '' },
      { start: 3, end: 5, text: '正常', confidence: -1 },
      { start: 'x', end: 2, text: '非法数字' },
    ],
    { durationSec: 6, maxEvents: 12 }
  );
  assert.equal(events.length, 2);
  assert.deepEqual(events[0], { start: 3, end: 5, text: '正常', confidence: 0 });
  assert.equal(events[1].start, 4);
  assert.equal(events[1].end, 6);
  assert.equal(events[1].confidence, 1);
});

test('analyzeFrames 把帧时间点与图片一起送进模型，并解析数组式 content', async () => {
  let seen = null;
  const result = await vision.analyzeFrames({
    frames: FRAMES,
    durationSec: 10,
    request: async payload => {
      seen = payload;
      return completion([
        {
          type: 'text',
          text: '```json\n{"events":[{"start":2,"end":4,"text":"有人推开门","confidence":0.9}]}\n```',
        },
      ]);
    },
  });

  assert.equal(seen.wantVision, true);
  assert.equal(seen.monitoringKind, 'video_frame');
  assert.equal(seen.messages.length, 2);
  const blocks = seen.messages[1].content;
  const text = blocks.find(block => block.type === 'text').text;
  assert.ok(text.includes('2.5 秒') && text.includes('7.5 秒'));
  const images = blocks.filter(block => block.type === 'image_url');
  assert.equal(images.length, 2);
  assert.ok(images[0].image_url.url.startsWith('data:image/jpeg;base64,'));

  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].text, '有人推开门');
  assert.deepEqual(result.usage, { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 });
});

test('瞬态错误会退避重试，重试成功后返回结果', async () => {
  let calls = 0;
  const waits = [];
  const result = await vision.analyzeFrames({
    frames: FRAMES,
    retries: 2,
    wait: async ms => waits.push(ms),
    request: async () => {
      calls += 1;
      if (calls === 1) throw new ModelCallError('rate_limit', '429');
      return completion('{"events":[]}');
    },
  });
  assert.equal(calls, 2);
  assert.equal(waits.length, 1);
  assert.deepEqual(result.events, []);
});

test('非瞬态错误不重试，直接归一到 video_model_failed', async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      vision.analyzeFrames({
        frames: FRAMES,
        request: async () => {
          calls += 1;
          throw new ModelCallError('auth', '401');
        },
      }),
    error =>
      error.code === 'video_model_failed' &&
      error.status === 502 &&
      error.detail.includes('auth')
  );
  assert.equal(calls, 1);
});

test('模型返回非 JSON 时给出 video_model_invalid_json，不重试', async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      vision.analyzeFrames({
        frames: FRAMES,
        request: async () => {
          calls += 1;
          return completion('我看到一个人走过画面，但不想输出 JSON。');
        },
      }),
    error => error.code === 'video_model_invalid_json' && error.status === 502
  );
  assert.equal(calls, 1);
});

test('已取消的信号不发起模型请求', async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  await assert.rejects(
    () =>
      vision.analyzeFrames({
        frames: FRAMES,
        signal: controller.signal,
        request: async () => {
          calls += 1;
          return completion({ events: [] });
        },
      }),
    error => error.code === 'video_cancelled' && error.status === 499
  );
  assert.equal(calls, 0);
});
