/* global process */
/**
 * P2 纯函数：深度窗口选择、局部采样时间点、粗细时间线合并。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-video-deep-'));
process.env.BLUEBIRD_DATA_DIR = TMP;

const answer = require('../server/video/answer');

const TIMELINE = [
  { start: 0, end: 6, text: '空荡的街道', confidence: 0.6 },
  { start: 12, end: 18, text: '一个人拿起杯子喝水', confidence: 0.9 },
  { start: 24, end: 30, text: '两人在右侧交谈', confidence: 0.7 },
];

test('深度窗口只针对具体问题，总结类问题不做全片加密', () => {
  const specific = answer.selectDeepWindows(TIMELINE, '谁拿起了杯子');
  assert.equal(specific.length, 1);
  assert.equal(specific[0].start, 12);

  assert.deepEqual(answer.selectDeepWindows(TIMELINE, '视频整体讲了什么'), []);
  assert.deepEqual(answer.selectDeepWindows([], '谁拿起了杯子'), []);
});

test('时间提示可定位深度窗口，即便文本没有命中', () => {
  const windows = answer.selectDeepWindows(TIMELINE, '第 25 秒发生了什么', { durationSec: 40 });
  assert.ok(windows.length >= 1);
  assert.ok(windows.some(item => item.start === 24));
});

test('局部采样覆盖窗口前后留白并按数量均分', () => {
  const timestamps = answer.buildDeepTimestamps([{ start: 12, end: 18 }], {
    durationSec: 30,
    framesPerWindow: 4,
    padSec: 2,
  });
  assert.deepEqual(timestamps, [11.25, 13.75, 16.25, 18.75]);
});

test('采样时间点按时长截断、跨窗口去重并升序', () => {
  const timestamps = answer.buildDeepTimestamps(
    [
      { start: 2, end: 4 },
      { start: 4, end: 6 },
    ],
    { durationSec: 5, framesPerWindow: 3, padSec: 2 }
  );
  assert.ok(timestamps.every(item => item >= 0 && item <= 5));
  assert.deepEqual([...timestamps].sort((a, b) => a - b), timestamps);
  assert.equal(new Set(timestamps.map(item => item.toFixed(2))).size, timestamps.length);
});

test('合并时窗口内改用高密事件，窗口外保留原时间线', () => {
  const merged = answer.mergeTimelineWithDense(
    TIMELINE,
    [{ start: 14, end: 15.5, text: '杯子被举起', confidence: 0.95 }],
    { windows: [{ start: 12, end: 18 }], maxEvents: 10 }
  );
  assert.equal(merged.length, 3);
  assert.deepEqual(merged.map(item => item.text), ['空荡的街道', '杯子被举起', '两人在右侧交谈']);
  assert.ok(!merged.some(item => item.text === '一个人拿起杯子喝水'));
});

test('合并结果按时间排序并受总条数上限约束', () => {
  const base = [
    { start: 30, end: 31, text: '后段', confidence: null },
    { start: 1, end: 2, text: '前段', confidence: null },
  ];
  const dense = [
    { start: 10, end: 11, text: '细-1', confidence: null },
    { start: 12, end: 13, text: '细-2', confidence: null },
    { start: 14, end: 15, text: '细-3', confidence: null },
  ];
  const merged = answer.mergeTimelineWithDense(base, dense, {
    windows: [{ start: 9, end: 16 }],
    maxEvents: 3,
  });
  assert.equal(merged.length, 3);
  for (let i = 1; i < merged.length; i += 1) assert.ok(merged[i].start >= merged[i - 1].start);
});

test('空窗口不产生采样点', () => {
  assert.deepEqual(answer.buildDeepTimestamps([], { framesPerWindow: 4 }), []);
  assert.deepEqual(answer.buildDeepTimestamps([{ start: 5, end: 5 }], { framesPerWindow: 4 }), []);
});
