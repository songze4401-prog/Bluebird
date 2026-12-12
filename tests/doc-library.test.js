/* global __dirname */
/**
 * 文档库测试（doc-library.test.js）
 *
 * 覆盖入队→parsing→ready 状态推进、进度与原子写、启动恢复、reparse、
 * 删除清理（记录 + 文本 + 检索 source）、失败与索引降级。
 * 运行：node --test tests/doc-library.test.js
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');

const { createDocLibrary } = require('../server/doc-library');

function makeLibrary({ extract, ingest, remove } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-doclib-'));
  const removed = [];
  const lib = createDocLibrary({
    dataDir,
    readFileBuffer: () => Buffer.from('fake file content'),
    getFileMeta: id => ({ id, name: `${id}.txt`, mime: 'text/plain', size: 100 }),
    extractDocument: extract || (async ({ ext }) => ({
      ok: true,
      text: `内容 for ${ext}`,
      pages: 1,
      outline: [{ level: 1, title: 'T', page: 1, locator: 'p.1' }],
      truncated: false,
      format: 'line',
    })),
    ingestDocumentText: ingest || (async ({ fileId }) => ({
      ok: true,
      sourceId: `document:${fileId}`,
      chunkCount: 3,
    })),
    removeSource: sourceId => { removed.push(sourceId); },
  });
  return { lib, dataDir, removed };
}

async function waitForStatus(lib, fileId, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rec = lib.getDocument(fileId);
    if (rec && (rec.status === 'ready' || rec.status === 'failed')) return rec;
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error(`timeout waiting for ${fileId}: ${JSON.stringify(lib.getDocument(fileId))}`);
}

test('入队→parsing→ready：状态推进与派生字段落盘', async () => {
  const { lib, dataDir } = makeLibrary();
  const enq = lib.enqueue('file-1');
  assert.equal(enq.ok, true);
  assert.equal(enq.document.status, 'queued');
  const rec = await waitForStatus(lib, 'file-1');
  assert.equal(rec.status, 'ready');
  assert.equal(rec.stage, 'done');
  assert.equal(rec.progress, 100);
  assert.equal(rec.chunkCount, 3);
  assert.equal(rec.sourceId, 'document:file-1');
  assert.ok(rec.textFile, '记录 textFile 路径');
  assert.ok(fs.existsSync(path.join(dataDir, rec.textFile)), '归一化文本已落盘');
});

test('解析失败：状态 failed 且带错误码', async () => {
  const { lib } = makeLibrary({
    extract: async () => ({ ok: false, errorCode: 'doc_no_text', error: '扫描版 PDF 暂不支持 OCR' }),
  });
  lib.enqueue('file-fail');
  const rec = await waitForStatus(lib, 'file-fail');
  assert.equal(rec.status, 'failed');
  assert.equal(rec.error, 'doc_no_text');
});

test('索引写失败：文档仍 ready，chunkCount 为 0 且记 indexError', async () => {
  const { lib } = makeLibrary({
    ingest: async () => ({ ok: false, errorCode: 'index_unavailable' }),
  });
  lib.enqueue('file-idx');
  const rec = await waitForStatus(lib, 'file-idx');
  assert.equal(rec.status, 'ready');
  assert.equal(rec.chunkCount, 0);
  assert.equal(rec.indexError, 'index_unavailable');
});

test('reparse：重置为 queued 后重新解析到 ready', async () => {
  const { lib } = makeLibrary();
  lib.enqueue('file-reparse');
  await waitForStatus(lib, 'file-reparse');
  const rep = lib.reparse('file-reparse');
  assert.equal(rep.ok, true);
  assert.equal(rep.document.status, 'queued');
  const rec = await waitForStatus(lib, 'file-reparse');
  assert.equal(rec.status, 'ready');
});

test('删除：清理记录、文本、检索 source', async () => {
  const { lib, dataDir, removed } = makeLibrary();
  lib.enqueue('file-del');
  const rec = await waitForStatus(lib, 'file-del');
  assert.equal(rec.sourceId, 'document:file-del');
  const absText = path.join(dataDir, rec.textFile);
  assert.ok(fs.existsSync(absText), '文本存在');
  const result = lib.remove('file-del');
  assert.equal(result.ok, true);
  assert.equal(lib.getDocument('file-del'), null);
  assert.ok(!fs.existsSync(absText), '文本已删除');
  assert.ok(removed.includes('document:file-del'), 'removeSource 被调用');
});

test('启动恢复：parsing 记录重置为 queued 重新入队', async () => {
  const { lib } = makeLibrary();
  lib.enqueue('file-rec');
  await waitForStatus(lib, 'file-rec');
  // 模拟进程被杀：手动把状态改成 parsing
  lib._records['file-rec'].status = 'parsing';
  lib._records['file-rec'].stage = 'extract';
  const recovered = lib.recover();
  assert.ok(recovered >= 1, 'recover 返回恢复数量');
  const rec = await waitForStatus(lib, 'file-rec');
  assert.equal(rec.status, 'ready');
});

test('文档库上限：超出 MAX_DOCS 淘汰最旧派生数据', async () => {
  process.env.BLUEBIRD_DOC_MAX_DOCS = '2';
  delete require.cache[require.resolve('../server/doc-config')];
  delete require.cache[require.resolve('../server/doc-library')];
  const { createDocLibrary: create2 } = require('../server/doc-library');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-doclib-cap-'));
  const removed = [];
  const lib = create2({
    dataDir,
    readFileBuffer: () => Buffer.from('x'),
    getFileMeta: id => ({ id, name: `${id}.txt`, mime: 'text/plain', size: 1 }),
    extractDocument: async () => ({ ok: true, text: 't', pages: 1, outline: [], truncated: false, format: 'line' }),
    ingestDocumentText: async ({ fileId }) => ({ ok: true, sourceId: `document:${fileId}`, chunkCount: 1 }),
    removeSource: s => { removed.push(s); },
  });
  lib.enqueue('d1');
  await waitForStatus(lib, 'd1');
  lib.enqueue('d2');
  await waitForStatus(lib, 'd2');
  // 第三条触发淘汰：d1 最旧，派生数据被清理
  lib.enqueue('d3');
  await waitForStatus(lib, 'd3');
  assert.equal(lib.getDocument('d1'), null, '最旧记录被淘汰');
  assert.ok(lib.getDocument('d2'));
  assert.ok(lib.getDocument('d3'));
  assert.ok(removed.includes('document:d1'), '淘汰时清理检索 source');
  process.env.BLUEBIRD_DOC_MAX_DOCS = '200';
  delete require.cache[require.resolve('../server/doc-config')];
  delete require.cache[require.resolve('../server/doc-library')];
});
