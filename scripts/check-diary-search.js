'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const root = fs.mkdtempSync(path.join(require('os').tmpdir(), 'bb-search-'));
process.env.BLUEBIRD_DATA_DIR = root;
process.env.MEMORY_ENABLED = 'true';
after(() => fs.rmSync(root, { recursive: true, force: true }));
const sessions = require('../server/sessions');
const { range } = require('../server/diary-retrieval');
const { definition, LIMITS } = require('../server/tool-memory-search');
const userId = 'reader';
const dayFrom = '2027-01-01';
const params = { mode: 'diary', dayFrom, query: '*' };

function seed(owner, text, time = '2026-12-31T16:01:00Z', role = 'user') {
  const sessionId = sessions.createSession({ userId: owner }).id;
  sessions.appendMessages(sessionId, [{ id: 'm', content: text, role, createdAt: time }]);
  sessions.diary.put({ userId: owner, sessionId, messageId: 'm', text });
  return sessionId;
}
function search(args = {}, ctx = { userId }) {
  const checked = definition.validate({ ...params, ...args });
  assert.equal(checked.ok, true);
  return definition.handler(checked.args, ctx);
}

test('relative days use UTC+8, validate real days and inclusive range', () => {
  assert.equal(range({ dayFrom: 'yesterday' }, Date.parse('2026-12-31T16:00:00Z')).dayFrom, '2026-12-31');
  assert.equal(range({ dayFrom, dayTo: '2027-01-31' }).dayTo, '2027-01-31');
  for (const extra of [{ dayFrom: '2027-02-29' }, { dayFrom: '../' },
    { dayTo: '2027-02-01' }, { dayTo: '2026-12-31' }, { statuses: ['pending'] }, { mode: 'current' }]) {
    assert.equal(definition.validate({ ...params, ...extra }).ok, false);
  }
});

test('owner comes from runtime, not args. assistant notes are excluded', async () => {
  seed('other', 'private');
  seed(userId, 'hallucinated', undefined, 'assistant');
  const source = seed(userId, '昨天 规划 蓝鸟');
  seed(userId, '另一件事', '2026-12-31T15:59:59Z');
  assert.equal((await search({ userId }, {})).ok, false);
  const out = await search({ userId: 'other' });
  assert.deepEqual(out.results.map(r => r.sessionId), [source]);
  assert.equal(out.results[0].day, dayFrom);
  assert.equal(out.results[0].content, '昨天 规划 蓝鸟');
  assert.equal(out.results[0].eventAt, null);
  assert.equal((await search({ query: '蓝鸟 规划' })).total, 1);
  assert.equal((await search({ dayFrom: '2026-12-31', dayTo: dayFrom })).total, 2);
});

test('abort and source withdrawal while scanning', async () => {
  const id = seed(userId, 'recall-test');
  const pending = search({ query: 'recall-test' });
  sessions.replaceMessages(id, []);
  assert.deepEqual((await pending).results, []);
  const controller = new AbortController();
  controller.abort();
  assert.equal((await search({}, { userId, signal: controller.signal })).code, 'aborted');
});

test('content length, token, row and newline limits', async () => {
  for (let i = 0; i < 12; i++) seed(userId, 'LIMIT\n' + '鸟'.repeat(500));
  const out = await search({ query: 'LIMIT', limit: 10 });
  assert.equal(out.total, 12);
  assert.ok(out.results.length > 0 && out.results.length <= 10 && out.truncated);
  assert.ok(out.estimatedTokens <= LIMITS.maxTokens);
  assert.ok(out.results.every(r => !r.content.includes('\n') && r.content.length <= LIMITS.perItemMax));
  assert.ok(out.results.reduce((n, r) => n + r.content.length, 0) <= LIMITS.totalMax);
});

test('a withdrawn source cannot be recovered from an oversized tool payload', async () => {
  const out = await search({ query: 'LIMIT', limit: 10 });
  const { TOOL_RESULT_MAX } = require('../server/tool-result-message');
  assert.ok(Array.from(JSON.stringify(out)).length <= TOOL_RESULT_MAX);
  const id = out.results[0].sessionId;
  sessions.deleteSession(id);
  const next = await search({ query: 'LIMIT', limit: 10 });
  assert.ok(next.results.every(e => e.sessionId !== id));
});

test('disabled memory blocks diary access before scanning', async () => {
  const memory = require('../server/memory');
  const previous = memory.MEMORY_ENABLED;
  try {
    memory.MEMORY_ENABLED = false;
    delete require.cache[require.resolve('../server/tool-memory-search')];
    const gated = require('../server/tool-memory-search').definition;
    const out = await gated.handler(params, { userId });
    assert.equal(out.reason, 'memory_disabled');
    assert.deepEqual(out.results, []);
  } finally {
    memory.MEMORY_ENABLED = previous;
    delete require.cache[require.resolve('../server/tool-memory-search')];
  }
});
