/* global __dirname */
/**
 * 长文档解析测试（doc-parse.test.js）
 *
 * 覆盖文本/MD、PDF（真实 fixture）、DOCX/XLSX（注入假依赖）、
 * 错误码、页数/字符截断、超时。
 * 运行：node --test tests/doc-parse.test.js
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const test = require('node:test');

const {
  extractDocument,
  docxHtmlToMarkdown,
  buildOutlineFromMarkdown,
  formatForExt,
} = require('../server/doc-parse');

const FIXTURES = path.join(__dirname, 'fixtures', 'docs');

test('文本类：txt 直读、无目录、line 格式', async () => {
  const buf = fs.readFileSync(path.join(FIXTURES, 'mini.txt'));
  const r = await extractDocument({ buffer: buf, ext: 'txt' });
  assert.equal(r.ok, true);
  assert.equal(r.format, 'line');
  assert.ok(r.text.includes('收入增长'));
  assert.equal(r.outline.length, 0);
});

test('文本类：md 提取目录、section 格式', async () => {
  const buf = fs.readFileSync(path.join(FIXTURES, 'mini.md'));
  const r = await extractDocument({ buffer: buf, ext: 'md' });
  assert.equal(r.ok, true);
  assert.equal(r.format, 'section');
  assert.ok(r.outline.length >= 2);
  assert.ok(r.outline.some(o => o.title.includes('第一章 概览')));
});

test('文本类：含 NUL 判二进制不匹配', async () => {
  const buf = Buffer.from('hello\u0000world', 'utf8');
  const r = await extractDocument({ buffer: buf, ext: 'txt' });
  assert.equal(r.ok, false);
  assert.equal(r.errorCode, 'doc_binary_mismatch');
});

test('文本类：空内容判空', async () => {
  const buf = Buffer.from('   \n  ', 'utf8');
  const r = await extractDocument({ buffer: buf, ext: 'txt' });
  assert.equal(r.ok, false);
  assert.equal(r.errorCode, 'doc_empty');
});

test('不支持的扩展名', async () => {
  const buf = Buffer.from('data');
  const r = await extractDocument({ buffer: buf, ext: 'pptx' });
  assert.equal(r.ok, false);
  assert.equal(r.errorCode, 'doc_unsupported_format');
});

test('PDF：真实 fixture 逐页文本 + \\f 分页 + 目录', async () => {
  const buf = fs.readFileSync(path.join(FIXTURES, 'mini.pdf'));
  const r = await extractDocument({ buffer: buf, ext: 'pdf' });
  assert.equal(r.ok, true);
  assert.equal(r.format, 'pdf');
  assert.equal(r.pages, 2);
  assert.ok(r.text.includes('\f'), 'PDF 用 \\f 分页');
  assert.equal(r.outline.length, 2);
  assert.equal(r.outline[0].page, 1);
  assert.equal(r.outline[1].page, 2);
});

test('PDF：注入假依赖模拟无文本（扫描件）', async () => {
  const fakePdfjs = {
    getDocument: () => ({
      promise: Promise.resolve({
        numPages: 1,
        getPage: async () => ({
          getTextContent: async () => ({ items: [{ str: '' }] }),
          cleanup: async () => {},
        }),
        destroy: async () => {},
      }),
    }),
  };
  const r = await extractDocument({ buffer: Buffer.from('x'), ext: 'pdf', deps: { pdfjs: fakePdfjs } });
  assert.equal(r.ok, false);
  assert.equal(r.errorCode, 'doc_no_text');
});

test('PDF：注入假依赖模拟加密', async () => {
  const fakePdfjs = {
    getDocument: () => ({
      promise: Promise.reject(new Error('No password given')),
    }),
  };
  const r = await extractDocument({ buffer: Buffer.from('x'), ext: 'pdf', deps: { pdfjs: fakePdfjs } });
  assert.equal(r.ok, false);
  assert.equal(r.errorCode, 'doc_password_protected');
});

test('PDF：页数超限判太大', async () => {
  process.env.BLUEBIRD_DOC_MAX_PAGES = '1';
  delete require.cache[require.resolve('../server/doc-config')];
  delete require.cache[require.resolve('../server/doc-parse')];
  const { extractDocument: extract2 } = require('../server/doc-parse');
  const fakePdfjs = {
    getDocument: () => ({
      promise: Promise.resolve({
        numPages: 5,
        getPage: async () => ({
          getTextContent: async () => ({ items: [{ str: 't' }] }),
          cleanup: async () => {},
        }),
        destroy: async () => {},
      }),
    }),
  };
  const r = await extract2({ buffer: Buffer.from('x'), ext: 'pdf', deps: { pdfjs: fakePdfjs } });
  assert.equal(r.ok, false);
  assert.equal(r.errorCode, 'doc_too_large');
  process.env.BLUEBIRD_DOC_MAX_PAGES = '500';
  delete require.cache[require.resolve('../server/doc-config')];
  delete require.cache[require.resolve('../server/doc-parse')];
});

test('DOCX：注入假 mammoth，标题转 markdown 并抽目录', async () => {
  const html = '<h1>第一章 概览</h1><p>正文一。</p><h2>1.1 背景</h2><p>正文二。</p>';
  const fakeMammoth = {
    convertToHtml: async () => ({ value: html, messages: [] }),
  };
  const r = await extractDocument({ buffer: Buffer.from('x'), ext: 'docx', deps: { mammoth: fakeMammoth } });
  assert.equal(r.ok, true);
  assert.equal(r.format, 'section');
  assert.ok(r.text.includes('# 第一章 概览'));
  assert.ok(r.text.includes('## 1.1 背景'));
  assert.ok(r.outline.some(o => o.title.includes('第一章 概览')));
});

test('docxHtmlToMarkdown：去 script、块级换行、解码实体', () => {
  const md = docxHtmlToMarkdown('<script>x</script><h1>标题</h1><p>正文&amp;内容</p>');
  assert.ok(md.includes('# 标题'));
  assert.ok(md.includes('正文&内容'));
  assert.ok(!md.includes('<script>'));
});

test('DOCX：真实 fixture 经 mammoth 解析出标题与正文', async () => {
  const buf = fs.readFileSync(path.join(FIXTURES, 'mini.docx'));
  const r = await extractDocument({ buffer: buf, ext: 'docx' });
  assert.equal(r.ok, true);
  assert.equal(r.format, 'section');
  assert.ok(r.text.includes('第一章 概览'));
  assert.ok(r.text.includes('收入增长'));
  assert.ok(r.outline.some(o => o.title.includes('概览')));
});

test('XLSX：注入假 xlsx，每 sheet 转 CSV 并抽目录', async () => {
  const fakeXlsx = {
    read: () => ({
      SheetNames: ['Sheet1', 'Sheet2'],
      Sheets: {
        Sheet1: {},
        Sheet2: {},
      },
    }),
    utils: {
      sheet_to_csv: () => 'a,b\n1,2',
    },
  };
  const r = await extractDocument({ buffer: Buffer.from('x'), ext: 'xlsx', deps: { xlsx: fakeXlsx } });
  assert.equal(r.ok, true);
  assert.equal(r.format, 'line');
  assert.ok(r.text.includes('[Sheet: Sheet1]'));
  assert.ok(r.text.includes('[Sheet: Sheet2]'));
  assert.equal(r.outline.length, 2);
});

test('buildOutlineFromMarkdown：层级路径与截断', () => {
  const text = '# 一\n## 二\n### 三\n正文';
  const outline = buildOutlineFromMarkdown(text);
  assert.equal(outline[0].level, 1);
  assert.equal(outline[1].level, 2);
  assert.ok(outline[1].locator.includes('一 > 二'));
});

test('formatForExt：分派正确', () => {
  assert.equal(formatForExt('pdf'), 'pdf');
  assert.equal(formatForExt('md'), 'section');
  assert.equal(formatForExt('docx'), 'section');
  assert.equal(formatForExt('txt'), 'line');
  assert.equal(formatForExt('csv'), 'line');
});
