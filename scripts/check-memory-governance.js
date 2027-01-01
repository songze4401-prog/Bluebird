'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const root = fs.mkdtempSync(path.join(require('os').tmpdir(), 'bb-maint-'));
process.env.BLUEBIRD_DATA_DIR = root;
process.env.BLUEBIRD_USER_ID = 'tester';
process.env.MEMORY_ENABLED = 'true';
after(() => fs.rmSync(root, { recursive: true, force: true }));
const sessions = require('../server/sessions');
const memory = require('../server/memory');
const { cutoff, runDaily, extract } = require('../server/memory-maintenance');
const userId = 'tester';
const { definition } = require('../server/tool-memory-remember');
const { assertion } = require('../server/memory-assertion');
const { govern } = require('../server/memory-governance');
const day = 86400000;
const end = cutoff(Date.now());
const sessionId = sessions.createSession({ userId }).id;
const text = '我喜欢喝奶茶';
function post(id, content, offset) {
  sessions.appendMessages(sessionId, [{ id, role: 'user', content,
    createdAt: new Date(end + offset).toISOString() }]);
}
function remember(id, userText, content) {
  const { args } = definition.validate({ content, type: 'preference', confidence: 0.69 });
  return definition.handler(args, { sessionId, userId, userText, userMessageId: id });
}

test('explicit short statement works without keywords, same canonical evidence promoted', async () => {
  const content = '用户喜欢喝奶茶';
  post('a', text, -3000);
  post('b', '记一下，' + text, -2000);
  assert.equal((await remember('a', text, content)).pending, true);
  const result = await remember('b', '记一下，' + text, content);
  assert.equal(result.deliveryState, 'applied', JSON.stringify(result));
  const rows = memory.getMemoriesForUser(userId, { includePending: true });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'active');
  assert.equal(rows[0].contributions.length, 2);
});

test('nightly discovery with live independent dates, same day dedup, expiration', async () => {
  const preference = '我喜欢打羽毛球';
  post('1', preference, -4000);
  post('2', preference, -3000);
  post('3', '我平时用平板电脑', -1000);
  post('4', preference, 1000);
  await runDaily(end + 5 * 3600000);
  const pending = () => memory.getPendingMemoriesForUser(userId);
  assert.equal(pending().length, 2, JSON.stringify(pending()));
  await runDaily(end + day + 5 * 3600000);
  assert.equal(pending().length, 1);
  const active = memory.getMemories().find(r => r.content === preference);
  assert.equal(active.contributions.length, 3);
  await govern(userId, end + 34 * day);
  assert.equal(pending().length, 0);
  assert.ok(memory.getMemoriesForUser(userId, { includeArchived: true })
    .some(r => r.status === 'archived' && r.content === '我平时用平板电脑'));
});

test('negative cases and diary-only context', () => {
  for (const raw of ['我可能喜欢喝茶', '不要记我喜欢奶茶', '记一下，我喜欢茶吗？',
    '记一下，我喜欢的密码是abc', '今天我喜欢茶', '他说我喜欢茶', '如果我喜欢茶']) {
    assert.equal(assertion(raw), null);
  }
  assert.ok(extract({ role: 'user', content: '最近在准备警察考试' }));
  assert.equal(assertion('最近在准备警察考试'), null);
});

test('a withdrawn source or another owner cannot corroborate an observation', async () => {
  const value = '我喜欢骑自行车';
  post('r1', value, -2 * day);
  post('r2', value, -1000);
  await remember('r1', value, '用户喜欢骑自行车');
  await remember('r2', value, '用户喜欢骑自行车');
  const otherId = sessions.createSession({ userId: 'other' }).id;
  sessions.appendMessages(otherId, [{ role: 'user', id: 'r1', content: value,
    createdAt: new Date(end - 2 * day).toISOString() }]);
  sessions.replaceMessages(sessionId, sessions.getMessages(sessionId).filter(m => m.id !== 'r1'));
  await govern(userId, end);
  assert.equal(memory.getMemories().some(r => r.content.includes('自行车')), false);
  assert.equal(memory.getPendingMemoriesForUser(userId).filter(r => r.content.includes('自行车')).length, 1);
});

test('contradictory observations stay unresolved even with repeated evidence', async () => {
  for (const [index, value] of ['我喜欢跳舞', '我不喜欢跳舞'].entries()) {
    for (const n of [1, 2]) {
      const id = 'dance-' + index + n;
      post(id, value, -n * day);
      await remember(id, value, value);
    }
  }
  await govern(userId, end);
  assert.equal(memory.getPendingMemoriesForUser(userId).filter(r => r.content.includes('跳舞')).length, 2);
  assert.equal(memory.getMemories().some(r => r.content.includes('跳舞')), false);
});

test('explicit grounded assistant name succeeds without keyword padding', async () => {
  const userText = '记住，以后你叫白鸟';
  post('name', userText, -3000);
  const { args } = definition.validate({ content: '助手叫白鸟', type: 'fact' });
  const result = await definition.handler(args, { sessionId, userId, userText, userMessageId: 'name' });
  assert.equal(result.deliveryState, 'applied', JSON.stringify(result));
});
