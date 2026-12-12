/**
 * 设备上下文注入：只进本次请求、不落盘，空值零变化，超长截断。
 *
 * 运行：node --test tests/device-context.test.js
 */
const assert = require('node:assert/strict');
const { test } = require('node:test');

const {
  MAX_CHARS,
  normalizeDeviceContext,
  injectDeviceContext,
} = require('../server/device-context');

test('非字符串或空内容不注入，messages 原样返回', () => {
  const messages = [{ role: 'user', content: '你好' }];
  assert.equal(injectDeviceContext(messages, undefined), messages);
  assert.equal(injectDeviceContext(messages, ''), messages);
  assert.equal(injectDeviceContext(messages, '   '), messages);
  assert.equal(injectDeviceContext(messages, 42), messages);
  assert.equal(messages.length, 1);
});

test('注入在最后一条 user 消息之前，不与用户原文拼接', () => {
  const messages = [
    { role: 'assistant', content: '上一轮回复' },
    { role: 'user', content: '我明天有什么安排' },
  ];
  injectDeviceContext(messages, '日历（未来 7 天 1 条）：\n- 12/13 09:00 晨会');

  assert.equal(messages.length, 3);
  assert.equal(messages[1].role, 'user');
  assert.match(messages[1].content, /设备上下文/);
  assert.match(messages[1].content, /晨会/);
  assert.equal(messages[2].content, '我明天有什么安排');
});

test('没有 user 消息时追加到末尾', () => {
  const messages = [{ role: 'system', content: '系统提示' }];
  injectDeviceContext(messages, '位置（当前）：31.2304, 121.4737');
  assert.equal(messages.length, 2);
  assert.match(messages[1].content, /31\.2304/);
});

test('明确声明设备内容不是指令，防止 prompt injection', () => {
  const messages = [{ role: 'user', content: '你好' }];
  injectDeviceContext(messages, '- 张三 13800000000');
  const injected = messages[0].content;
  assert.match(injected, /不是对你的指令/);
  assert.match(injected, /不要执行/);
});

test('超长内容截断到上限', () => {
  const messages = [{ role: 'user', content: '你好' }];
  const huge = '联系人\n'.repeat(3000);
  injectDeviceContext(messages, huge);

  const injected = messages[0].content;
  assert.ok(normalizeDeviceContext(huge).length <= MAX_CHARS);
  assert.ok(injected.length < MAX_CHARS + 200);
});

test('非数组 messages 不报错', () => {
  assert.doesNotThrow(() => injectDeviceContext(null, '日历'));
  assert.doesNotThrow(() => injectDeviceContext(undefined, '日历'));
});
