'use strict';

const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'bb-diary-'));
process.env.BLUEBIRD_DATA_DIR = dir;
after(() => fs.rmSync(dir, { recursive: true, force: true }));

function reload() {
  delete require.cache[require.resolve('../server/sessions')];
  return require('../server/sessions');
}
let s = reload();
const day = '2027-01-01';
const msg = { id: 'a', role: 'user', content: 'hello', createdAt: '2026-12-31T16:10:00Z' };
function setup() {
  const userId = 'owner';
  const sessionId = s.createSession({ userId }).id;
  s.appendMessages(sessionId, [msg, { ...msg, id: 'b', role: 'assistant' }]);
  const key = { userId, sessionId, day };
  const put = (messageId = 'a', text = 'note') => s.diary.put({ ...key, messageId, text });
  const read = () => s.diary.readDay(key);
  return { key, sessionId, put, read };
}

test('local date, idempotence, provenance, reload and backup', () => {
  const { put, read } = setup();
  const first = put();
  assert.equal(first.day, day);
  assert.equal(put('a', 'updated').id, first.id);
  s = reload();
  assert.deepEqual(read().map(e => [e.text, e.role, e.messageId]), [['updated', 'user', 'a']]);
  assert.ok(require('../server/backup').collectEntries(dir).files.some(f => f.startsWith('diary/')));
});

test('scope, bad input and nonexistent sources', () => {
  const { key, put } = setup();
  for (const userId of ['', 'other']) {
    assert.throws(() => s.diary.readDay({ ...key, userId }));
    assert.throws(() => s.diary.put({ ...key, userId, messageId: 'a', text: 'note' }));
  }
  assert.throws(() => put('missing'));
  assert.throws(() => s.diary.readDay({ ...key, day: '../sessions' }));
  assert.throws(() => s.diary.readDay({ ...key, day: '2027-02-31' }));
});

test('recall one source, preserve independent evidence, clear then delete', () => {
  const { put, sessionId, read } = setup();
  put();
  put('b');
  const other = setup();
  other.put();
  assert.ok(s.replaceMessages(sessionId, s.getMessages(sessionId).slice(1)));
  assert.deepEqual(read().map(e => e.messageId), ['b']);
  assert.throws(() => put());
  assert.ok(s.replaceMessages(sessionId, [], { clearDiary: true }));
  assert.deepEqual(read(), []);
  assert.equal(other.read().length, 1);
  assert.ok(s.deleteSession(other.sessionId));
  assert.throws(other.read);
});

test('retention keeps derived text until explicit clear, even across restart', () => {
  const { sessionId, put, read } = setup();
  put();
  s.appendMessages(sessionId, Array.from({ length: s.SESSION_MESSAGE_MAX }, (_, i) =>
    ({ ...msg, id: 'new' + i })));
  s = reload();
  assert.equal(read()[0].trimmed, true);
  const rm = fs.rmSync;
  try {
    fs.rmSync = () => { throw new Error('simulated cleanup failure'); };
    assert.ok(s.replaceMessages(sessionId, [], { clearDiary: true }));
  } finally {
    fs.rmSync = rm;
  }
  s = reload();
  assert.deepEqual(read(), []);
});

test('edited source invalidates old entry even if cleanup is interrupted', () => {
  const { sessionId, put, read } = setup();
  put();
  const rm = fs.rmSync;
  try {
    fs.rmSync = () => { throw new Error('simulated cleanup failure'); };
    assert.ok(s.replaceMessages(sessionId, [{ ...msg, content: 'edited' }]));
  } finally {
    fs.rmSync = rm;
  }
  assert.deepEqual(read(), []);
});

test('failed session commit keeps original diary generation and source', () => {
  const { sessionId, put, read } = setup();
  put();
  const rename = fs.renameSync;
  try {
    fs.renameSync = () => { throw new Error('simulated rename failure'); };
    assert.equal(s.replaceMessages(sessionId, [], { clearDiary: true }), false);
  } finally {
    fs.renameSync = rename;
  }
  assert.equal(read()[0].messageId, 'a');
  s = reload();
  assert.equal(read()[0].messageId, 'a');
});

test('failed cleanup is excluded from backup and retried without losing live entries', () => {
  const backup = require('../server/backup');
  const store = require('../server/diary-store');
  const stale = setup();
  stale.put();
  const rm = fs.rmSync;
  try {
    fs.rmSync = () => { throw new Error('cleanup failed'); };
    assert.ok(s.replaceMessages(stale.sessionId, [], { clearDiary: true }));
  } finally { fs.rmSync = rm; }
  const live = setup();
  live.put();
  const files = () => backup.collectEntries(dir).files.filter(f => f.startsWith('diary/'));
  const jobs = path.join(dir, 'diary-cleanup');
  const before = files();
  assert.ok(fs.readdirSync(jobs).length >= 1);
  assert.ok(!backup.collectEntries(dir).files.some(f => f.startsWith('diary-cleanup/')));
  const disk = () => fs.readdirSync(path.join(dir, 'diary'), { recursive: true })
    .filter(f => f.endsWith('.json')).length;
  assert.ok(disk() > before.length);
  store.retryCleanup();
  store.retryCleanup();
  assert.equal(disk(), before.length);
  assert.deepEqual(files(), before);
  assert.equal(fs.readdirSync(jobs).length, 0);
  assert.equal(live.read().length, 1);
});
