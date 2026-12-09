/**
 * 云岫 Bluebird — 语音元数据持久化（sessions.js）回归。
 *
 * 只验证会话存储层：voice 写入白名单、muted 更新、非法 URL 丢弃。
 * 全程使用临时 BLUEBIRD_DATA_DIR，不触碰真实 server/data。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { test, after } = require('node:test');
const assert = require('node:assert');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-voice-persist-'));
process.env.BLUEBIRD_DATA_DIR = TMP;
process.env.DEEPSEEK_API_KEY = '';

const sessions = require('../server/sessions');

const VOICE_URL = `/voice/audio/${'a'.repeat(64)}.wav`;

function newSession(title) {
  return sessions.createSession({ title });
}

after(() => {
  fs.rmSync(TMP, { recursive: true, force: true });
});

test('appendMessages 保留合法 voice', () => {
  const session = newSession('语音写入');
  const appended = sessions.appendMessages(session.id, [
    { role: 'assistant', content: '你好', voice: { url: VOICE_URL, muted: false } },
  ]);

  assert.equal(appended.length, 1);
  assert.deepEqual(appended[0].voice, { url: VOICE_URL, muted: false });
});

test('updateMessageVoice 可持久化 muted，重读仍生效', () => {
  const session = newSession('语音静音');
  const appended = sessions.appendMessages(session.id, [
    { role: 'assistant', content: '晚上好', voice: { url: VOICE_URL, muted: false } },
  ]);
  const messageId = appended[0].id;

  const updated = sessions.updateMessageVoice(session.id, messageId, { muted: true });
  assert.equal(updated.ok, true);
  assert.equal(updated.voice.muted, true);

  const reread = sessions.getMessages(session.id).find((item) => item.id === messageId);
  assert.deepEqual(reread.voice, { url: VOICE_URL, muted: true });
});

test('非法 voice URL 在写入与更新时都会被丢弃', () => {
  const session = newSession('语音校验');
  const appended = sessions.appendMessages(session.id, [
    { role: 'assistant', content: '非法地址', voice: { url: 'https://evil.example/a.wav' } },
  ]);
  assert.equal(appended[0].voice, undefined);

  const messageId = appended[0].id;
  const updated = sessions.updateMessageVoice(session.id, messageId, { muted: true });
  assert.equal(updated.ok, false);
  assert.equal(updated.reason, 'voice_missing');
});

test('没有语音的消息不能切换 muted', () => {
  const session = newSession('无语音');
  const appended = sessions.appendMessages(session.id, [
    { role: 'assistant', content: '纯文字' },
  ]);

  const updated = sessions.updateMessageVoice(session.id, appended[0].id, { muted: true });
  assert.equal(updated.ok, false);
  assert.equal(updated.reason, 'voice_missing');
});

test('不存在或非 assistant 的消息返回 not_found', () => {
  const session = newSession('不存在');
  const appended = sessions.appendMessages(session.id, [
    { role: 'user', content: '用户消息' },
  ]);

  const missing = sessions.updateMessageVoice(session.id, 'no-such-message', { muted: true });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'not_found');

  const userMessage = sessions.updateMessageVoice(session.id, appended[0].id, { muted: true });
  assert.equal(userMessage.ok, false);
  assert.equal(userMessage.reason, 'not_found');
});
