/* global process */
/**
 * P3 配额：按用户按天计数、超限 429、跨天重置、损坏文件降级。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-video-quota-'));
process.env.BLUEBIRD_DATA_DIR = TMP;
process.env.BLUEBIRD_VIDEO_QUOTA_JOBS_PER_DAY = '2';
process.env.BLUEBIRD_VIDEO_QUOTA_UPLOAD_BYTES_PER_DAY = '2097152';
process.env.BLUEBIRD_VIDEO_QUOTA_ASKS_PER_DAY = '3';
process.env.BLUEBIRD_VIDEO_QUOTA_DEEP_PER_DAY = '1';

const quota = require('../server/video/quota');

const DAY1 = Date.parse('2026-12-06T08:00:00Z');
const DAY2 = Date.parse('2026-12-07T08:00:00Z');

function reset(now = DAY1) {
  fs.rmSync(path.dirname(quota.QUOTA_FILE), { recursive: true, force: true });
  quota._resetForTests({ now: () => now });
}

test.beforeEach(() => reset());

test('初始快照为零用量，限额来自配置', () => {
  const snapshot = quota.snapshot('u1');
  assert.equal(snapshot.day, '2026-12-06');
  assert.deepEqual(snapshot.used, { jobs: 0, bytes: 0, asks: 0, deep: 0 });
  assert.deepEqual(snapshot.limits, { jobs: 2, bytes: 2097152, asks: 3, deep: 1 });
});

test('记账后余额减少，跨用户互不影响', () => {
  quota.check('u1', { jobs: 1 });
  quota.consume('u1', { jobs: 1, bytes: 40 });
  assert.deepEqual(quota.snapshot('u1').used, { jobs: 1, bytes: 40, asks: 0, deep: 0 });
  assert.deepEqual(quota.snapshot('u2').used, { jobs: 0, bytes: 0, asks: 0, deep: 0 });

  quota.check('u1', { jobs: 1 });
  assert.throws(
    () => quota.check('u1', { jobs: 2 }),
    error => error.code === 'video_quota_exceeded' && error.status === 429 && error.detail === 'jobs:1/2'
  );
});

test('上传流量超限按字节维度拒绝', () => {
  quota.consume('u1', { bytes: 1572864 });
  assert.throws(
    () => quota.check('u1', { bytes: 1048576 }),
    error => error.code === 'video_quota_exceeded' && error.detail === 'bytes:1572864/2097152'
  );
  quota.check('u1', { bytes: 524288 });
});

test('追问与深度重采样分别计数，深度 0 配额直接拒绝', () => {
  quota.consume('u1', { asks: 3 });
  assert.throws(
    () => quota.check('u1', { asks: 1 }),
    error => error.detail === 'asks:3/3'
  );

  quota.consume('u2', { deep: 1 });
  assert.throws(
    () => quota.check('u2', { deep: 1 }),
    error => error.detail === 'deep:1/1'
  );
});

test('跨天自动重置，不保留昨天用量', () => {
  reset(DAY1);
  quota.consume('u1', { jobs: 2, bytes: 2097152 });
  assert.equal(quota.snapshot('u1').used.jobs, 2);

  quota._setNowForTests(() => DAY2);
  const snapshot = quota.snapshot('u1');
  assert.equal(snapshot.day, '2026-12-07');
  assert.deepEqual(snapshot.used, { jobs: 0, bytes: 0, asks: 0, deep: 0 });
  quota.check('u1', { jobs: 1 });
});

test('配额文件损坏时按零用量启动，不阻断检查', () => {
  fs.mkdirSync(path.dirname(quota.QUOTA_FILE), { recursive: true });
  fs.writeFileSync(quota.QUOTA_FILE, '{broken json');
  quota._resetForTests({ now: () => DAY1 });
  assert.deepEqual(quota.snapshot('u1').used, { jobs: 0, bytes: 0, asks: 0, deep: 0 });
  quota.check('u1', { jobs: 1 });
});

test('落盘后重启仍延续当天用量', () => {
  quota.consume('u3', { asks: 2 });
  quota._resetForTests({ now: () => DAY1 });
  assert.equal(quota.snapshot('u3').used.asks, 2);
});
