'use strict';

/**
 * 聊天幂等键（server/idempotency.js）验证。
 *
 * 隔离：所有读写都在 os.tmpdir() 下新建的临时目录，绝不触碰真实 server/data。
 * 必须在 require 之前设置 BLUEBIRD_DATA_DIR —— data-dir 与 idempotency 都在
 * 模块加载期解析数据目录。
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-idem-'));
process.env.BLUEBIRD_DATA_DIR = tmpDir;

const idem = require('../server/idempotency');

test.after(() => {
  idem.reset();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('归一化幂等键：去空格、拒绝空值/超长/控制字符', () => {
  assert.equal(idem.normalizeKey('  abc-123  '), 'abc-123');
  assert.equal(idem.normalizeKey(null), null);
  assert.equal(idem.normalizeKey(42), null);
  assert.equal(idem.normalizeKey('   '), null);
  assert.equal(idem.normalizeKey('a'.repeat(idem.LIMITS.keyMax + 1)), null);
  assert.equal(idem.normalizeKey('bad\nkey'), null);
});

test('指纹区分会话、正文与附件，相同输入稳定', () => {
  const base = { sessionId: 's1', userText: '你好', attachmentIds: ['a1'] };
  assert.equal(idem.fingerprint(base), idem.fingerprint({ ...base }));
  assert.notEqual(idem.fingerprint(base), idem.fingerprint({ ...base, sessionId: 's2' }));
  assert.notEqual(idem.fingerprint(base), idem.fingerprint({ ...base, userText: '你好呀' }));
  assert.notEqual(idem.fingerprint(base), idem.fingerprint({ ...base, attachmentIds: ['a2'] }));
});

test('未提供键时始终 miss，不影响老客户端', () => {
  assert.deepEqual(idem.check(null, 'fp'), { state: 'miss' });
  const tx = idem.begin(null);
  idem.complete(null, 'fp', { reply: 'x' });
  assert.deepEqual(idem.check(null, 'fp'), { state: 'miss' });
  tx.settle({ reply: 'x' });
});

test('首次完成后命中缓存，返回同一个完整响应体', () => {
  idem.reset();
  const key = 'key-hit';
  const fp = idem.fingerprint({ sessionId: 's1', userText: '你好' });
  const body = {
    reply: '第一次的回复',
    assistantMessageId: 'm-a1',
    voice: { url: '/voice/audio?path=abc' },
    model: 'deepseek-chat',
  };

  assert.equal(idem.check(key, fp).state, 'miss');
  const tx = idem.begin(key, fp);
  idem.complete(key, fp, body, { sessionId: 's1' });
  tx.settle(body);

  const hit = idem.check(key, fp);
  assert.equal(hit.state, 'hit');
  assert.strictEqual(hit.body, body);
  assert.equal(hit.body.voice.url, '/voice/audio?path=abc');
  assert.equal(idem.stats().inFlight, 0);
});

test('同键不同指纹报冲突', () => {
  idem.reset();
  const key = 'key-conflict';
  const fp1 = idem.fingerprint({ sessionId: 's1', userText: '甲' });
  const fp2 = idem.fingerprint({ sessionId: 's1', userText: '乙' });
  const tx = idem.begin(key, fp1);
  assert.equal(idem.check(key, fp2).state, 'conflict');
  idem.complete(key, fp1, { reply: '甲' }, { sessionId: 's1' });
  tx.settle({ reply: '甲' });

  const conflict = idem.check(key, fp2);
  assert.equal(conflict.state, 'conflict');
});

test('在途请求：重复方等待同一个结果，不再调模型', async () => {
  idem.reset();
  const key = 'key-inflight';
  const fp = idem.fingerprint({ sessionId: 's1', userText: '慢请求' });
  const tx = idem.begin(key, fp);
  const body = { reply: '只有一次' };

  const waiting = idem.check(key, fp);
  assert.equal(waiting.state, 'in_flight');

  idem.complete(key, fp, body, { sessionId: 's1' });
  tx.settle(body);

  assert.deepEqual(await waiting.promise, body);
  assert.equal(idem.check(key, fp).state, 'hit');
});

test('失败不缓存：同一个键可以重试', () => {
  idem.reset();
  const key = 'key-fail';
  const fp = idem.fingerprint({ sessionId: 's1', userText: '会失败' });
  const tx = idem.begin(key, fp);
  tx.reject(new Error('模型调用失败'));

  assert.equal(idem.check(key, fp).state, 'miss');
  // 失败后可以重新开始同键请求。
  const retry = idem.begin(key, fp);
  idem.complete(key, fp, { reply: '重试成功' }, { sessionId: 's1' });
  retry.settle({ reply: '重试成功' });
  assert.equal(idem.check(key, fp).state, 'hit');
});

test('未落盘/客户端断开（skipCache）不写缓存，同键可重试', () => {
  idem.reset();
  const key = 'key-ghost';
  const fp = idem.fingerprint({ sessionId: 's1', userText: '幽灵回复' });

  for (const reason of ['clientGone', 'notPersisted']) {
    const tx = idem.begin(key, fp);
    idem.complete(
      key,
      fp,
      { reply: '用户没收到/磁盘里没有', persisted: reason === 'notPersisted' ? false : true },
      { sessionId: 's1', skipCache: true }
    );
    tx.settle({ reply: 'done' });
    assert.equal(idem.check(key, fp).state, 'miss', reason);
  }

  const retry = idem.begin(key, fp);
  idem.complete(key, fp, { reply: '真正落盘', persisted: true }, { sessionId: 's1' });
  retry.settle({ reply: '真正落盘' });
  assert.equal(idem.check(key, fp).state, 'hit');
});

test('响应持久化到数据目录，可由独立进程读取', () => {
  idem.reset();
  const key = 'key-persist';
  const fp = idem.fingerprint({ sessionId: 's9', userText: '落盘' });
  const tx = idem.begin(key, fp);
  idem.complete(key, fp, { reply: '写进文件' }, { sessionId: 's9' });
  tx.settle({ reply: '写进文件' });

  const raw = fs.readFileSync(idem.STORE_FILE, 'utf8');
  const parsed = JSON.parse(raw);
  assert.equal(parsed.entries[key].fingerprint, fp);
  assert.equal(parsed.entries[key].sessionId, 's9');
  assert.equal(parsed.entries[key].body.reply, '写进文件');
});
