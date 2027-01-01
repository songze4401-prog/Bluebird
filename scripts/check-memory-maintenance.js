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
const sessionId = sessions.createSession({ userId }).id;
const boundary = Date.parse('2026-12-31T20:00:00Z');
const createdAt = new Date(boundary - 8 * 3600000).toISOString();
const msg = (id, content) => ({ id, content, role: 'user', createdAt });
const read = day => sessions.diary.readDay({ day, userId, sessionId });

test('04:00 China time closes previous day, including year rollover', () => {
  assert.equal(new Date(cutoff(boundary)).toISOString(), '2026-12-31T16:00:00.000Z');
  assert.equal(cutoff(boundary) - cutoff(boundary - 1), 86400000);
});

test('sensitive, opt-out, assistant, question, temporary preference', () => {
  for (const text of ['记住我的密码是123', '记住token=abc', '今天不要记录我', '今天干啥？']) {
    assert.equal(extract(msg('a', text)), null);
  }
  assert.equal(extract({ ...msg('a', '今天去了北京'), role: 'assistant' }), null);
  assert.equal(extract(msg('a', '记住我最近喜欢茶')).preference, false);
});

test('same run coalesces, filters owner and time, preference is pending only', async () => {
  const other = sessions.createSession({ userId: 'other' }).id;
  sessions.appendMessages(other, [msg('x', '今天搬家')]);
  sessions.appendMessages(sessionId, [
    msg('a', '今天完成了日记存储'),
    msg('b', '记住，我喜欢喝美式咖啡'),
    { ...msg('c', '今天整理项目'), createdAt: new Date(boundary).toISOString() },
  ]);
  const first = runDaily(boundary);
  assert.equal(first, runDaily(boundary));
  assert.deepEqual(await first, { written: 2, pending: 1, failed: 0 });
  assert.equal(read('2026-12-31').length, 2);
  assert.deepEqual(read('2027-01-01'), []);
  assert.deepEqual(sessions.diary.readDay({ userId: 'other', sessionId: other, day: '2026-12-31' }), []);
  assert.deepEqual(memory.getMemories(), []);
  const pending = memory.getPendingMemoriesForUser(userId);
  assert.equal(pending[0].pendingReason, 'diary_preference');
  assert.equal(pending[0].contributions[0].messageId, 'b');
  assert.equal((await runDaily(boundary + 100)).skipped, true);
});

test('interrupted pass resumes without rewriting successful entries', async () => {
  sessions.appendMessages(sessionId, [{ ...msg('d', '今天参加考试'), createdAt: new Date(boundary).toISOString() }]);
  const put = sessions.diary.put;
  const calls = [];
  sessions.diary.put = args => {
    calls.push(args.messageId);
    if (args.messageId === 'd' && calls.length === 2) throw new Error('disk');
    return put(args);
  };
  try {
    const later = boundary + 86400000 * 2;
    assert.equal((await runDaily(later)).failed, 1);
    delete require.cache[require.resolve('../server/memory-maintenance')];
    assert.equal((await require('../server/memory-maintenance').runDaily(later)).written, 1);
    assert.deepEqual(calls, ['c', 'd', 'd']);
  } finally { sessions.diary.put = put; }
});

test('clear only daily suggestions', async () => {
  await memory.clearSessionMemories(sessionId, userId, { diaryPendingOnly: true });
  assert.deepEqual(memory.getPendingMemoriesForUser(userId), []);
});

test('blocked memory bypasses all daily writes', async () => {
  const enabled = memory.MEMORY_ENABLED;
  try {
    memory.MEMORY_ENABLED = false;
    assert.deepEqual(await runDaily(boundary + 4 * 86400000), { skipped: true });
  } finally { memory.MEMORY_ENABLED = enabled; }
});

test('a stale snapshot cannot replace a newer message', () => {
  const old = msg('a', '今天完成了日记存储');
  const messages = sessions.getMessages(sessionId);
  messages[0].content = 'edited';
  assert.ok(sessions.replaceMessages(sessionId, messages));
  assert.throws(() => sessions.diary.put({
    userId, sessionId, messageId: 'a', text: old.content, expectedSource: old,
  }), /source changed/);
});

test('nightly retry never overwrites a curated entry', () => {
  const source = sessions.getMessages(sessionId)[0];
  const key = { userId, sessionId, messageId: source.id };
  sessions.diary.put({ ...key, text: 'curated' });
  const result = sessions.diary.put({ ...key, expectedSource: source, text: 'generated' });
  assert.equal(result.existing, true);
  assert.equal(read(result.day).find(e => e.messageId === source.id).text, 'curated');
});

test('sensitive daily sources are not copied into either layer', () => {
  for (const text of [
    '今天体检查出高血压', '记住，我对花生过敏', '今天确诊了抑郁症',
    '今天我在人民路１２３号', '今天在31.123456,121.45678等你',
    '记住我的护 照号是G12345678', '今天换了驾驶证', '记住我的生 日是五月一日',
    '今天是我女儿的生日', '今天去复诊', '今天的生日派对', '记住我的出生日期',
  ]) assert.equal(extract(msg('privacy', text)), null);
  assert.ok(extract(msg('safe', '今天完成日记回归测试')));
});

test('committed clear/delete return success and deferred cleanup is ID scoped', async () => {
  const express = require('express');
  const app = express();
  const { createSessionsRouter } = require('../server/routes/sessions');
  const noop = () => {};
  app.use(createSessionsRouter({
    requireAuth: (_req, _res, next) => next(),
    resolveSessionId: req => req.query.id, auditAction: noop, clearGuardError: noop,
    releaseOrphanAttachments: noop, storeUnavailable: res => res.sendStatus(503),
  }));
  const server = app.listen(0, '127.0.0.1');
  await require('events').once(server, 'listening');
  const clear = memory.clearSessionMemories;
  const pending = memory.getPendingMemoriesForUser;
  let id;
  try {
    memory.getPendingMemoriesForUser = () => [{
      id: 'old', pendingReason: 'diary_preference', contributions: [{ sessionId: id }],
    }];
    memory.clearSessionMemories = async () => { throw new Error('disk full'); };
    for (const method of ['POST', 'DELETE']) {
      id = sessions.createSession({ userId }).id;
      sessions.appendMessages(id, [msg('old', 'hello')]);
      const route = method === 'POST' ? '/history/clear?id=' : '/sessions/';
      const response = await fetch('http://127.0.0.1:' + server.address().port + route + id, { method });
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.ok, true);
      assert.equal(body.diaryCleanup, 'pending');
      assert.deepEqual(sessions.getMessages(id), method === 'POST' ? [] : null);
    }
    const calls = [];
    memory.clearSessionMemories = async (_id, _owner, options) => calls.push(options.pendingIds);
    await require('../server/diary-pending-cleanup').retry();
    await require('../server/diary-pending-cleanup').retry();
    assert.deepEqual(calls, [['old'], ['old']]);
  } finally {
    server.close();
    memory.clearSessionMemories = clear;
    memory.getPendingMemoriesForUser = pending;
  }
});
