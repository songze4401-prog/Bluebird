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
