/* global __dirname */
/**
 * 检索 sourceId 白/黑名单过滤测试。
 * 覆盖 §6.2：sourceIds 白名单、excludeSourceIds 黑名单、trace 计数。
 * 运行：node --test tests/retrieval-source-filter.test.js
 */
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-retrieval-filter-'));
process.env.BLUEBIRD_DATA_DIR = TMP;
process.env.MEMORY_ENABLED = 'false';
process.env.DEEPSEEK_API_KEY = '';
process.env.BLUEBIRD_AGENT_TOOLS = '';
process.env.BLUEBIRD_RETRIEVAL_ROOTS = '';

const retrieval = require('../server/retrieval');
const { splitWithOverlap } = require('../server/retrieval/text');

retrieval.initialize();

async function ingestDoc(fileId, text, format = 'line') {
  const res = await retrieval.ingestDocumentText({
    fileId,
    name: `${fileId}.txt`,
    mime: 'text/plain',
    text,
    pages: 1,
    outline: [],
    format,
  });
  assert.equal(res.ok, true, `ingest ${fileId} should succeed: ${JSON.stringify(res)}`);
  return res.sourceId;
}

test('splitWithOverlap：line 格式按行切块、带重叠、locator 为 L 起止', () => {
  const text = Array.from({ length: 40 }, (_, i) => `line ${i} 内容片段`).join('\n');
  const chunks = splitWithOverlap(text, { maxChars: 120, overlapChars: 20, format: 'line' });
  assert.ok(chunks.length > 1, '应切成多块');
  for (const c of chunks) {
    assert.ok(c.content.length <= 120, `每块 ≤ maxChars：${c.content.length}`);
    assert.match(c.locator, /^L\d+-L\d+$/, `locator 格式：${c.locator}`);
  }
  assert.ok(chunks[1].content.startsWith(chunks[0].content.slice(-20)),
    '相邻块应保留重叠');
});

test('splitWithOverlap：pdf 格式按 \\f 拆页、locator 为 p.N#cM', () => {
  const text = '第一页内容 alpha\f第二页内容 beta\f第三页内容 gamma';
  const chunks = splitWithOverlap(text, { maxChars: 1800, overlapChars: 0, format: 'pdf' });
  assert.equal(chunks.length, 3, '三页各一块');
  assert.equal(chunks[0].locator, 'p.1#c1');
  assert.equal(chunks[1].locator, 'p.2#c1');
  assert.equal(chunks[2].locator, 'p.3#c1');
  assert.equal(chunks[0].page, 1);
  assert.equal(chunks[2].page, 3);
});

test('sourceIds 白名单：只召回指定 source，其余被过滤', async () => {
  const idA = await ingestDoc('w-a', '白名单甲 报告 收入增长 第三章成本');
  const idB = await ingestDoc('w-b', '白名单乙 报告 安装指南 第五章维护');

  const onlyA = await retrieval.search({
    query: '白名单',
    sources: ['document'],
    sourceIds: [idA],
    limit: 5,
  });
  assert.equal(onlyA.ok, true);
  assert.ok(onlyA.evidence.length > 0);
  assert.ok(onlyA.evidence.every(e => e.sourceId === idA), '只应召回 A');
  assert.ok((onlyA.trace.policy.reasons.source_filtered || 0) >= 1, 'trace 记录过滤计数');

  const none = await retrieval.search({
    query: '白名单',
    sources: ['document'],
    sourceIds: ['document:nonexistent'],
    limit: 5,
  });
  assert.equal(none.evidence.length, 0, '不存在的 sourceId 不应召回任何内容');
});

test('excludeSourceIds 黑名单：命中 source 被排除并记 source_excluded', async () => {
  const idA = await ingestDoc('e-a', '排除甲 专有词 收入增长 成本控制');
  const idB = await ingestDoc('e-b', '排除乙 专有词 安装指南 故障排查');

  const excluded = await retrieval.search({
    query: '专有词',
    sources: ['document'],
    excludeSourceIds: [idA],
    limit: 5,
  });
  assert.equal(excluded.ok, true);
  assert.ok(!excluded.evidence.some(e => e.sourceId === idA), 'A 不应出现');
  assert.ok((excluded.trace.policy.reasons.source_excluded || 0) >= 1, 'trace 应记录 source_excluded');
});

test('searchForContext 透传 sourceIds/excludeSourceIds', async () => {
  const idA = await ingestDoc('c-a', '上下文甲 独有词 收入构成 细节说明');
  await ingestDoc('c-b', '上下文乙 独有词 维护说明 附录');

  const res = await retrieval.searchForContext({
    query: '独有词',
    sources: ['document'],
    sourceIds: [idA],
    limit: 3,
  });
  assert.equal(res.status, 'ok');
  assert.ok(res.items.length > 0);
  assert.ok(res.items.every(item => item.sourceType === 'document'));
});
