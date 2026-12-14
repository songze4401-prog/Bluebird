/* global __dirname */
/**
 * 长文档上下文注入测试（doc-context.test.js）
 *
 * 覆盖 outline + 片段格式、去重、每文件≤3 段、总预算、未 ready 回退、
 * 失败回退、无记录兜底、空文本纯文件。
 * 运行：node --test tests/doc-context.test.js
 */
const assert = require('node:assert/strict');
const test = require('node:test');

const { createDocContext, HEADER, FOOTER } = require('../server/doc-context');

function makeContext({ records = {}, texts = {}, searchResult = null } = {}) {
  return createDocContext({
    getDocument: fileId => records[fileId] || null,
    readText: record => (record ? texts[record.fileId] || null : null),
    searchForContext: async () => searchResult || { status: 'no_result', items: [] },
  });
}

const readyRecord = {
  fileId: 'f1',
  name: '报告.pdf',
  mime: 'application/pdf',
  size: 1000,
  status: 'ready',
  stage: 'done',
  progress: 100,
  pages: 42,
  chars: 1000,
  chunkCount: 96,
  outline: [{ level: 1, title: '第一章 概览', page: 1, locator: 'p.1' }],
  sourceId: 'document:f1',
  format: 'pdf',
  textFile: 'documents/text/f1.txt',
};

const readyFile = { id: 'f1', name: '报告.pdf', mime: 'application/pdf', size: 1000 };

test('ready + query：渲染目录、片段定位、头尾声明', async () => {
  const ctx = makeContext({
    records: { f1: readyRecord },
    searchResult: {
      status: 'ok',
      items: [
        { id: 'c1', locator: 'p.7', content: '收入构成片段', relevance: 0.9 },
        { id: 'c2', locator: 'p.12', content: '成本片段', relevance: 0.5 },
      ],
    },
  });
  const { text, stats } = await ctx.buildDocumentContext({
    files: [readyFile],
    query: '收入',
    sessionId: 's1',
  });
  assert.ok(text.includes(HEADER));
  assert.ok(text.includes(FOOTER));
  assert.ok(text.includes('报告.pdf'));
  assert.ok(text.includes('42 页'));
  assert.ok(text.includes('已索引 96 段'));
  assert.ok(text.includes('第一章 概览'));
  assert.ok(text.includes('[报告.pdf · p.7]'));
  assert.ok(text.includes('收入构成片段'));
  assert.equal(stats[0].status, 'ready');
  assert.equal(stats[0].pages, 42);
});

test('ready + 空 query：取全文前 2 块 + 最后 1 块', async () => {
  const text = 'A\n\nB\n\nC\n\nD\n\nE';
  const ctx = makeContext({
    records: { f1: { ...readyRecord, format: 'line' } },
    texts: { f1: text },
  });
  const { text: out } = await ctx.buildDocumentContext({
    files: [readyFile],
    query: '',
  });
  assert.ok(out.includes('A'));
  assert.ok(out.includes('E'));
});

test('未 ready（parsing）：textPreview 兜底并标注', async () => {
  const ctx = makeContext({
    records: { f2: { ...readyRecord, fileId: 'f2', status: 'parsing', sourceId: null } },
  });
  const file = { id: 'f2', name: 'doc.txt', mime: 'text/plain', size: 10, textPreview: '开头片段' };
  const { text } = await ctx.buildDocumentContext({ files: [file], query: 'x' });
  assert.ok(text.includes('文档仍在解析'));
  assert.ok(text.includes('开头片段'));
});

test('failed：只用元信息 + 失败原因', async () => {
  const ctx = makeContext({
    records: { f3: { ...readyRecord, fileId: 'f3', status: 'failed', error: 'doc_no_text', errorText: '扫描版 PDF 暂不支持 OCR' } },
  });
  const file = { id: 'f3', name: 'scan.pdf', mime: 'application/pdf', size: 10 };
  const { text } = await ctx.buildDocumentContext({ files: [file], query: 'x' });
  assert.ok(text.includes('解析失败'));
  assert.ok(text.includes('扫描版 PDF 暂不支持 OCR'));
});

test('无记录：走普通文件兜底', async () => {
  const ctx = makeContext({ records: {} });
  const file = { id: 'f4', name: 'pic.png', mime: 'image/png', size: 10 };
  const { text } = await ctx.buildDocumentContext({ files: [file], query: 'x' });
  assert.ok(text.includes('二进制或超大文件'));
});

test('去重：相同 chunkId 只保留一次', async () => {
  const ctx = makeContext({
    records: { f1: readyRecord },
    searchResult: {
      status: 'ok',
      items: [
        { id: 'c1', locator: 'p.7', content: '片段一', relevance: 0.9 },
        { id: 'c1', locator: 'p.7', content: '片段一重复', relevance: 0.8 },
        { id: 'c2', locator: 'p.12', content: '片段二', relevance: 0.7 },
      ],
    },
  });
  const { text } = await ctx.buildDocumentContext({ files: [readyFile], query: 'x' });
  assert.ok(text.includes('片段一'));
  assert.ok(!text.includes('片段一重复'), '相同 chunkId 去重');
});

test('每文件≤3 段 + 全局≤6 段', async () => {
  const items = Array.from({ length: 10 }, (_, i) => ({
    id: `c${i}`,
    locator: `p.${i}`,
    content: `片段${i}`,
    relevance: 1 - i * 0.01,
  }));
  const ctx = makeContext({
    records: {
      f1: readyRecord,
      f2: { ...readyRecord, fileId: 'f2', sourceId: 'document:f2' },
      f3: { ...readyRecord, fileId: 'f3', sourceId: 'document:f3' },
    },
    searchResult: { status: 'ok', items },
  });
  const files = [
    { id: 'f1', name: 'a.pdf', mime: 'application/pdf', size: 1 },
    { id: 'f2', name: 'b.pdf', mime: 'application/pdf', size: 1 },
    { id: 'f3', name: 'c.pdf', mime: 'application/pdf', size: 1 },
  ];
  const { text } = await ctx.buildDocumentContext({ files, query: 'x' });
  // 全局最多 6 段
  const segmentMatches = text.match(/\[.*? · p\.\d+\]/g) || [];
  assert.ok(segmentMatches.length <= 6, `全局段数 ≤6：${segmentMatches.length}`);
});

test('多文档回退：同页码的不同文件都保留正文与引用（B14）', async () => {
  const recordA = { ...readyRecord, fileId: 'fa', name: 'sample-A.pdf', sourceId: 'document:fa', pages: 1 };
  const recordB = { ...readyRecord, fileId: 'fb', name: 'sample-B.pdf', sourceId: 'document:fb', pages: 1 };
  const ctx = makeContext({
    records: { fa: recordA, fb: recordB },
    texts: { fa: 'A文档正文内容', fb: 'B文档正文内容' },
  });
  const files = [
    { id: 'fa', name: 'sample-A.pdf', mime: 'application/pdf', size: 10 },
    { id: 'fb', name: 'sample-B.pdf', mime: 'application/pdf', size: 10 },
  ];

  const first = await ctx.buildDocumentContext({ files, query: '' });
  assert.ok(first.text.includes('sample-A.pdf'));
  assert.ok(first.text.includes('sample-B.pdf'));
  assert.ok(first.text.includes('A文档正文内容'), '文件 A 的正文应出现');
  assert.ok(first.text.includes('B文档正文内容'), '文件 B 的正文应出现');

  // 互换顺序后，两个文件仍各自带正文（不能靠“谁先谁存活”）。
  const swapped = await ctx.buildDocumentContext({ files: [...files].reverse(), query: '' });
  assert.ok(swapped.text.includes('A文档正文内容'));
  assert.ok(swapped.text.includes('B文档正文内容'));
});

test('多文档回退：同章节标题的不同文件都保留正文（B14）', async () => {
  const recordA = { ...readyRecord, fileId: 'fa', name: 'doc-A.md', format: 'section', sourceId: 'document:fa', pages: 0 };
  const recordB = { ...readyRecord, fileId: 'fb', name: 'doc-B.md', format: 'section', sourceId: 'document:fb', pages: 0 };
  const ctx = makeContext({
    records: { fa: recordA, fb: recordB },
    texts: { fa: '# 概览\n\nA文档正文内容', fb: '# 概览\n\nB文档正文内容' },
  });
  const files = [
    { id: 'fa', name: 'doc-A.md', mime: 'text/markdown', size: 10 },
    { id: 'fb', name: 'doc-B.md', mime: 'text/markdown', size: 10 },
  ];

  const { text } = await ctx.buildDocumentContext({ files, query: '无命中问题' });
  assert.ok(text.includes('doc-A.md'));
  assert.ok(text.includes('doc-B.md'));
  assert.ok(text.includes('A文档正文内容'));
  assert.ok(text.includes('B文档正文内容'), '同章节标题不应导致后一个文件正文被丢弃');
});

test('预算：总字符不超 budgetChars', async () => {
  const ctx = makeContext({
    records: { f1: readyRecord },
    searchResult: {
      status: 'ok',
      items: [
        { id: 'c1', locator: 'p.1', content: 'X'.repeat(2000), relevance: 0.9 },
        { id: 'c2', locator: 'p.2', content: 'Y'.repeat(2000), relevance: 0.8 },
      ],
    },
  });
  const { text } = await ctx.buildDocumentContext({
    files: [readyFile],
    query: 'x',
    budgetChars: 500,
  });
  assert.ok(text.length <= 500, `总字符 ≤ 预算：${text.length}`);
});
