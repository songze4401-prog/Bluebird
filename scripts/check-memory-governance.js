'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const root = fs.mkdtempSync(path.join(require('os').tmpdir(), 'bb-maint-'));
const memoryFile = path.join(root, 'memory.json');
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

test('public /history/recall removes only the owner source; foreign evidence cannot promote it', async () => {
  const value = '我喜欢骑自行车';
  const content = '用户喜欢骑自行车';
  const ownId = 'governance-recall-owner';
  const ownSession = sessions.createSession({ userId }).id;
  const ownAt = new Date(end - 2 * day).toISOString();
  sessions.appendMessages(ownSession, [
    { id: ownId, role: 'user', content: value, createdAt: ownAt },
    { id: 'governance-recall-assistant', role: 'assistant', content: '明白。',
      createdAt: new Date(end - 2 * day + 1000).toISOString() },
  ]);
  const { args } = definition.validate({ content, type: 'preference', confidence: 0.69 });
  const created = await definition.handler(args, {
    sessionId: ownSession, userId, userText: value, userMessageId: ownId,
  });
  assert.equal(created.pending, true, JSON.stringify(created));

  const foreignId = 'governance-recall-foreign';
  const foreignSession = sessions.createSession({ userId: 'other' }).id;
  const foreignAt = new Date(end - day).toISOString();
  sessions.appendMessages(foreignSession, [{ id: foreignId, role: 'user', content: value,
    createdAt: foreignAt }]);
  const disk = JSON.parse(fs.readFileSync(memoryFile, 'utf8'));
  const row = disk.find(item => item.content === content && item.userId === userId);
  assert.ok(row, 'expected the owner pending memory to be persisted');
  row.contributions.push({ sessionId: foreignSession, messageId: foreignId,
    sourceQuote: value, createdAt: foreignAt, sourceType: 'user' });
  fs.writeFileSync(memoryFile, JSON.stringify(disk, null, 2));
  memory.loadMemories();

  const express = require('express');
  const { once } = require('node:events');
  const { createSessionsRouter } = require('../server/routes/sessions');
  const app = express();
  app.use(express.json());
  app.use(createSessionsRouter({
    requireAuth: (_req, _res, next) => next(),
    resolveSessionId: req => req.body && req.body.sessionId,
    auditAction: () => {},
    storeUnavailable: (res, message) => res.status(503).json({ error: message }),
    clearGuardError: () => {},
    releaseOrphanAttachments: () => {},
  }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const api = async body => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/history/recall`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  try {
    const recalled = await api({ sessionId: ownSession, messageId: ownId });
    assert.equal(recalled.status, 200, JSON.stringify(recalled.body));
    assert.equal(recalled.body.ok, true);
    assert.deepEqual(recalled.body.removedIds, [ownId, 'governance-recall-assistant']);
    assert.equal(recalled.body.memory.removedContributions, 1);
    assert.equal(recalled.body.memory.consistent, true);
    assert.deepEqual(sessions.getMessages(ownSession), []);

    await govern(userId, end);
    const remaining = memory.getPendingMemoriesForUser(userId).find(item => item.content === content);
    assert.ok(remaining, 'foreign evidence must not promote or remove the owner row');
    assert.equal(remaining.status, 'pending');
    assert.deepEqual(remaining.contributions.map(item => item.sessionId), [foreignSession]);
    assert.equal(memory.getMemories().some(item => item.content === content), false);

    const denied = await api({ sessionId: foreignSession, messageId: foreignId });
    assert.equal(denied.status, 404);
    assert.deepEqual(sessions.getMessages(foreignSession).map(item => item.id), [foreignId]);
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test('legacy flat pending memory is hydrated and remains pending without verifiable message identity', async () => {
  const value = '我喜欢拍胶片';
  const content = '用户喜欢拍胶片';
  const legacySession = sessions.createSession({ userId }).id;
  const legacyAt = new Date(end - 2 * day).toISOString();
  sessions.appendMessages(legacySession, [{ id: 'legacy-source', role: 'user', content: value,
    createdAt: legacyAt }]);
  const disk = JSON.parse(fs.readFileSync(memoryFile, 'utf8'));
  disk.push({ content, type: 'preference', confidence: 0.69, status: 'pending',
    pendingReason: 'diary_preference', provenance: 'user_asserted', sourceQuote: value,
    sessionId: legacySession, createdAt: legacyAt, updatedAt: legacyAt });
  fs.writeFileSync(memoryFile, JSON.stringify(disk, null, 2));
  memory.loadMemories();

  const legacy = memory.getPendingMemoriesForUser(userId).find(item => item.content === content);
  assert.ok(legacy);
  assert.ok(legacy.id);
  assert.equal(legacy.userId, userId);
  assert.equal(legacy.contributions.length, 1);
  assert.equal(legacy.contributions[0].sessionId, legacySession);
  assert.equal(legacy.contributions[0].sourceQuote, value);
  assert.equal(legacy.contributions[0].messageId, undefined);

  await govern(userId, end);
  const after = memory.getPendingMemoriesForUser(userId).find(item => item.content === content);
  assert.ok(after);
  assert.equal(after.status, 'pending');
  assert.equal(after.pendingReason, 'diary_preference');
  assert.equal(memory.getMemories().some(item => item.content === content), false);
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
