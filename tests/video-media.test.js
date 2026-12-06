/* global __dirname, Buffer */
/**
 * 视频上传的类型判定与抽帧时间点（P0）。
 * 只测纯函数与只读文件校验，不依赖 ffmpeg 与外部模型。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-video-media-'));
process.env.BLUEBIRD_DATA_DIR = TMP;

const media = require('../server/video/media');
const { CONFIG, frameTimestamps } = require('../server/video/config');

function mp4Head(brand = 'isom') {
  const buf = Buffer.alloc(32);
  buf.writeUInt32BE(24, 0);
  buf.write('ftyp', 4, 'latin1');
  buf.write(brand, 8, 'latin1');
  return buf;
}

function webmHead(doctype = 'webm') {
  const prefix = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01]);
  const body = Buffer.from(`\x42\x82\x88${doctype}`, 'latin1');
  return Buffer.concat([prefix, body, Buffer.alloc(64)]);
}

function fileWith(name, buf) {
  const full = path.join(TMP, name);
  fs.writeFileSync(full, buf);
  return full;
}

test('mp4 与 mov 通过 ftyp brand 区分', () => {
  assert.deepEqual(media.detectContainer(mp4Head('isom')), {
    container: 'mp4',
    mime: 'video/mp4',
    ext: 'mp4',
  });
  assert.deepEqual(media.detectContainer(mp4Head('qt  ')), {
    container: 'mov',
    mime: 'video/quicktime',
    ext: 'mov',
  });
  assert.equal(media.detectContainer(mp4Head('M4A ')), null);
});

test('webm 与 mkv 通过 EBML DocType 区分', () => {
  assert.equal(media.detectContainer(webmHead('webm')).container, 'webm');
  assert.equal(media.detectContainer(webmHead('matroska')).container, 'mkv');
});

test('avi / flv / mpeg-ts 按文件头识别', () => {
  const avi = Buffer.alloc(16);
  avi.write('RIFF', 0, 'latin1');
  avi.write('AVI ', 8, 'latin1');
  assert.equal(media.detectContainer(avi).container, 'avi');

  const flv = Buffer.alloc(16);
  flv.write('FLV', 0, 'latin1');
  flv[3] = 0x01;
  assert.equal(media.detectContainer(flv).container, 'flv');

  const ts = Buffer.alloc(400);
  ts[0] = 0x47;
  ts[188] = 0x47;
  ts[376] = 0x47;
  assert.equal(media.detectContainer(ts).container, 'ts');
});

test('非视频内容与伪造 TS 同步字节都被拒绝', () => {
  assert.equal(media.detectContainer(Buffer.from('hello world, not a video')), null);
  assert.equal(media.detectContainer(Buffer.from('89504e470d0a1a0a', 'hex')), null);

  const fakeTs = Buffer.alloc(400);
  fakeTs[0] = 0x47;
  fakeTs[188] = 0x00;
  fakeTs[376] = 0x47;
  assert.equal(media.detectContainer(fakeTs), null);
});

test('validateVideoFile 返回字节数与容器，不把整段文件读进内存', () => {
  const file = fileWith('ok.mp4', mp4Head('mp42'));
  const meta = media.validateVideoFile(file, { maxUploadBytes: 1024 });
  assert.equal(meta.container, 'mp4');
  assert.equal(meta.mime, 'video/mp4');
  assert.equal(meta.bytes, 32);
});

test('空文件、超限、非视频、文件不存在分别给出确定性错误码', () => {
  const empty = fileWith('empty.mp4', Buffer.alloc(0));
  assert.throws(
    () => media.validateVideoFile(empty),
    error => error.code === 'video_upload_empty' && error.status === 400
  );

  const big = fileWith('big.mp4', mp4Head());
  assert.throws(
    () => media.validateVideoFile(big, { maxUploadBytes: 8 }),
    error => error.code === 'video_too_large' && error.status === 413
  );

  const text = fileWith('fake.mp4', Buffer.from('this is not a video at all'));
  assert.throws(
    () => media.validateVideoFile(text),
    error => error.code === 'video_unsupported_container' && error.status === 415
  );

  assert.throws(
    () => media.validateVideoFile(path.join(TMP, 'missing.mp4')),
    error => error.code === 'video_upload_missing'
  );
});

test('抽帧时间点按时长递增且不超过帧数上限', () => {
  const short = frameTimestamps(10, CONFIG);
  assert.equal(short.length, 2);
  assert.ok(short[0] > 0 && short[1] < 10);

  const long = frameTimestamps(1800, CONFIG);
  assert.equal(long.length, CONFIG.maxFrames);
  for (let i = 1; i < long.length; i += 1) {
    assert.ok(long[i] > long[i - 1]);
  }
  assert.ok(long[long.length - 1] < 1800);

  assert.deepEqual(frameTimestamps(0, CONFIG), []);
});
