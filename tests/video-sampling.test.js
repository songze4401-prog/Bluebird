/**
 * P3 镜头采样纯函数：边界清洗与镜头中点。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-video-sampling-'));
process.env.BLUEBIRD_DATA_DIR = TMP;

const { normalizeScenes, shotTimestamps } = require('../server/video/sampling');

test('镜头边界清洗：去重、排序、丢弃越界与非数字', () => {
  assert.deepEqual(normalizeScenes([12, 6, 6, -1, 0, 'x', 20, 5.5], 20), [5.5, 6, 12]);
  assert.deepEqual(normalizeScenes(null, 20), []);
});

test('按镜头中点采样', () => {
  assert.deepEqual(shotTimestamps([6, 12], 20, { maxFrames: 48 }), [3, 9, 16]);
});

test('过短镜头被跳过，不影响其他镜头', () => {
  const timestamps = shotTimestamps([1, 1.2, 10], 20, { maxFrames: 48, minShotSec: 0.5 });
  // 0-1、1-1.2 合计前段不足 0.5 的分段被跳过；有效分段为 0-1（0.5 秒中点）
  assert.ok(timestamps.length >= 1);
  assert.ok(timestamps.every(item => item > 0 && item < 20));
});

test('镜头数超过帧数上限时按时间顺序等间隔挑选', () => {
  const scenes = Array.from({ length: 20 }, (_, index) => (index + 1) * 1.5);
  const timestamps = shotTimestamps(scenes, 32, { maxFrames: 6 });
  assert.ok(timestamps.length <= 6);
  assert.equal(timestamps.length, 6);
  assert.deepEqual([...timestamps].sort((a, b) => a - b), timestamps);
});

test('无有效输入返回空数组', () => {
  assert.deepEqual(shotTimestamps([], 20), []);
  assert.deepEqual(shotTimestamps([5], 0), []);
  assert.deepEqual(shotTimestamps(null, 20), []);
});
