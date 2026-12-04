/**
 * 检索增强基座测试：跨形式别名、同日刷屏折叠、召回有效性账本。
 * 三个能力都由 env 开关控制，默认关闭；本文件在 require 前打开。
 * 运行：node --test tests/retrieval-additions.test.js
 */
const assert = require('node:assert/strict');
const test = require('node:test');

process.env.BLUEBIRD_RETRIEVAL_ALIASES = '1';
process.env.BLUEBIRD_RETRIEVAL_SPAM_FOLD = '1';
process.env.BLUEBIRD_RETRIEVAL_RECALL_LEDGER = '1';

const { expandAliases } = require('../server/retrieval/aliases');
const { createLexicalIndex } = require('../server/retrieval/lexical');
const ledger = require('../server/retrieval/recall-ledger');

function chunk(id, content, createdAt, sourceId = 's1') {
  return {
    chunkId: id,
    content,
    title: '',
    locator: '',
    sourceId,
    createdAt,
    metadata: {},
  };
}

test('别名只做等价对齐，不合并相近标识符', () => {
  const aliases = expandAliases('2025-05-12 500ms v1.2.3 err_code_4012');
  assert.ok(aliases.includes('2025年5月12日'));
  assert.ok(aliases.includes('0.5s'));
  assert.ok(aliases.includes('1.2.3'));
  assert.ok(!aliases.includes('err_code_4013'));
});

test('英文日期与中文日期都能生成 ISO 别名', () => {
  assert.ok(expandAliases('May 12, 2025').includes('2025-05-12'));
  assert.ok(expandAliases('2025年5月12日').includes('2025-05-12'));
});

test('词法索引能用 500ms 命中 0.5s 的原文', () => {
  const index = createLexicalIndex();
  index.rebuild([chunk('c1', '上次超时是 0.5s 的问题', '2026-12-01T10:00:00.000Z')]);
  const results = index.search('500ms');
  assert.ok(results.some(item => item.chunkId === 'c1'));
});

test('同一天重复内容按对数降权，跨天不降权', () => {
  const index = createLexicalIndex();
  index.rebuild([
    chunk('c1', 'raretoken 同一段日志', '2026-12-01T10:00:00.000Z'),
    chunk('c2', 'raretoken 同一段日志', '2026-12-01T11:00:00.000Z'),
    chunk('c3', 'raretoken 同一段日志', '2026-12-02T10:00:00.000Z'),
    chunk('c4', 'raretoken 另一段日志', '2026-12-01T12:00:00.000Z'),
  ]);
  const scores = new Map(index.search('raretoken').map(item => [item.chunkId, item.score]));
  assert.ok(scores.get('c3') > scores.get('c1'), '跨天副本不应被折叠');
  assert.ok(scores.get('c4') > scores.get('c1'), '不同内容不应被折叠');
});

test('召回账本能算出“注入→被引用”的有用率', () => {
  ledger.record('s1', 'req-1', [
    { id: 'm1', content: '用户喜欢喝冰红茶' },
    { id: 'm2', content: '项目使用 Node 22' },
  ]);
  const outcome = ledger.observe('s1', '好的，用户喜欢喝冰红茶这件事我记下了。');
  assert.equal(outcome.total, 2);
  assert.equal(outcome.matched, 1);
  const snapshot = ledger.stats();
  assert.equal(snapshot.injectedItems, 2);
  assert.equal(snapshot.anchoredItems, 1);
  assert.equal(snapshot.usefulRate, 0.5);
});
