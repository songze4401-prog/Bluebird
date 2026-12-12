'use strict';

/**
 * 普通文件上传（server/uploads.js 的 saveFile / getFileMeta / readFileBuffer）验证。
 *
 * 覆盖：
 *   - 文本文件落盘 + 提取内容预览
 *   - 超长文本截断、二进制/扩展名说谎不提取预览
 *   - 大小上限、空内容、非法 dataURL 拒绝
 *   - UUID 目录结构与扩展名白名单（路径遍历无从下手）
 *   - 未知 id / 非法 id 一律返回 null，不泄露磁盘路径
 *
 * 数据目录在 require 之前指向临时目录：uploads.js 的 DATA_DIR 是模块加载期
 * 解析一次，必须先设置环境变量。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-file-uploads-'));
process.env.BLUEBIRD_DATA_DIR = TMP_ROOT;

const test = require('node:test');
const assert = require('node:assert');

const {
  UploadError,
  MAX_FILE_BYTES,
  saveFile,
  getFileMeta,
  readFileBuffer,
} = require('../server/uploads');

const FILES_ROOT = path.join(TMP_ROOT, 'uploads', 'files');

/** 本地时区的年月目录（服务端按本地时间分组，不能用 UTC 的 toISOString）。 */
function currentMonthDir() {
  const now = new Date();
  return path.join(FILES_ROOT, `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`);
}

function dataUrlFor(buffer, mime = 'text/plain') {
  return `data:${mime};base64,${buffer.toString('base64')}`;
}

function expectUploadError(status, run) {
  assert.throws(run, (error) => {
    assert.ok(error instanceof UploadError, '应抛出 UploadError');
    assert.equal(error.status, status);
    return true;
  });
}

test('文本文件：保留扩展名、按 UUID 落盘并提取内容预览', () => {
  const meta = saveFile({
    dataUrl: dataUrlFor(Buffer.from('第一行\n第二行\n')),
    name: '笔记.md',
  });

  assert.match(meta.id, /^[0-9a-f-]{36}$/);
  assert.equal(meta.name, '笔记.md');
  assert.equal(meta.mime, 'text/plain');
  assert.equal(meta.size, Buffer.byteLength('第一行\n第二行\n'));
  assert.equal(meta.textPreview, '第一行\n第二行');
  assert.ok(!('file' in meta), '对外元信息不应包含内部相对路径');

  // 落盘结构：uploads/files/YYYY-MM/<uuid>.md
  const monthDir = currentMonthDir();
  const stored = path.join(monthDir, `${meta.id}.md`);
  assert.ok(fs.existsSync(stored), '文件应落在按月的 UUID 路径下');
  assert.equal(fs.readFileSync(stored, 'utf8'), '第一行\n第二行\n');

  // 元信息索引同样登记
  const index = JSON.parse(fs.readFileSync(path.join(TMP_ROOT, 'uploads', 'files.json'), 'utf8'));
  assert.ok(index.files.some((item) => item.id === meta.id));
});

test('超长文本截断到 6000 字并标记 textTruncated', () => {
  const long = 'a'.repeat(6000) + 'b'.repeat(1000);
  const meta = saveFile({ dataUrl: dataUrlFor(Buffer.from(long)), name: 'long.txt' });

  assert.equal(meta.textPreview.length, 6000);
  assert.equal(meta.textTruncated, true);
});

test('二进制文件不提取预览；扩展名说谎（含 NUL）同样放弃预览', () => {
  const pdf = saveFile({
    dataUrl: dataUrlFor(Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0x01]), 'application/pdf'),
    name: '报告.pdf',
  });
  assert.equal(pdf.textPreview, undefined);
  assert.equal(pdf.mime, 'application/pdf');

  const liar = saveFile({
    dataUrl: dataUrlFor(Buffer.from('hello\u0000world', 'utf8')),
    name: 'fake.txt',
  });
  assert.equal(liar.textPreview, undefined);
});

test('超过 10MB 拒绝（413），空内容与非法 dataURL 拒绝（400）', () => {
  assert.equal(MAX_FILE_BYTES, 10 * 1024 * 1024);
  expectUploadError(413, () =>
    saveFile({
      dataUrl: dataUrlFor(Buffer.alloc(MAX_FILE_BYTES + 1)),
      name: 'big.bin',
    })
  );

  expectUploadError(400, () => saveFile({ dataUrl: dataUrlFor(Buffer.alloc(0)), name: 'empty.txt' }));
  expectUploadError(400, () => saveFile({ dataUrl: 'not-a-data-url', name: 'x.txt' }));
  expectUploadError(400, () => saveFile({ dataUrl: '', name: 'x.txt' }));
});

test('未登记扩展名按 bin 存，文件名只保留 basename 并截断', () => {
  const meta = saveFile({
    dataUrl: dataUrlFor(Buffer.from('abc')),
    name: `../../evil.${'x'.repeat(20)}`,
  });

  // 扩展名超长（>8 位）不在白名单 → bin；路径穿越字符被 basename 剥掉。
  assert.ok(meta.name.endsWith('xxxxx'), '展示名保留原文件名尾部');
  assert.equal(meta.name.includes('/'), false);
  assert.equal(meta.name.includes('..'), false);

  const longName = saveFile({
    dataUrl: dataUrlFor(Buffer.from('abc')),
    name: `${'名'.repeat(200)}.txt`,
  });
  assert.equal(longName.name.length, 120);

  const stored = fs
    .readdirSync(currentMonthDir())
    .filter((name) => name.startsWith(meta.id));
  assert.equal(stored.length, 1);
  assert.ok(stored[0].endsWith('.bin'), '未知扩展名一律存成 .bin');
});

test('未知 id / 非法 id 返回 null，读取字节与上传一致', () => {
  const payload = Buffer.from('二进制内容\u0000tail');
  const meta = saveFile({ dataUrl: dataUrlFor(payload, 'application/octet-stream'), name: 'blob.dat' });

  assert.deepEqual(readFileBuffer(meta.id), payload);
  assert.equal(getFileMeta(meta.id).size, payload.length);

  assert.equal(getFileMeta('00000000-0000-4000-8000-000000000000'), null);
  assert.equal(getFileMeta('../../etc/passwd'), null);
  assert.equal(readFileBuffer('not-a-uuid'), null);
});

test('文件被物理删除后一律按不存在处理', () => {
  const meta = saveFile({ dataUrl: dataUrlFor(Buffer.from('tmp')), name: 'tmp.txt' });
  const monthDir = currentMonthDir();

  fs.unlinkSync(path.join(monthDir, `${meta.id}.txt`));

  assert.equal(getFileMeta(meta.id), null);
  assert.equal(readFileBuffer(meta.id), null);
});

test.after(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});
