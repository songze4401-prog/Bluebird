/**
 * Claim Guard：读邮件数据声明 与 提醒承诺 的无回执校验。
 *
 * 回归场景（2026-12-03 实测，deepseek-flash / V4.1 Flash）：
 *  - "回信22分钟前到的" 被戳穿后承认"22分钟是我编的"
 *  - "凌晨两点多收到一封空信" 照抄聊天语境不看真实时间
 *  - "好，13:55叫你喝水" 没输出 [remind:] 标签，被追问才说"忘了带标签"
 *
 * Claim Guard 原本只校验写操作（mail_send / workspace_write / memory_remember），
 * mail_read/list/search 和提醒标签都没进校验。
 *
 * 运行：node --test tests/claim-guard-read-reminder.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  detectNoReceiptClaim,
  detectClaimMismatch,
  detectUnbackedReminderClaim,
} = require('../server/claim-guard');

test('读邮件零回执：带具体时刻/相对时间的邮件声明被识别', () => {
  for (const text of [
    '22分钟前到的',
    '回信22分钟前到的',
    '对方的回信是05:49:50到的',
    '凌晨两点多收到一封空信',
    '3月5日来的邮件',
  ]) {
    const verdict = detectNoReceiptClaim(text, { userText: '看看邮件' });
    assert.equal(verdict && verdict.toolGroup, 'email', text);
    assert.equal(verdict && verdict.toolOperation, 'read', text);
  }
});

test('读邮件：普通表述与否定表述不误伤', () => {
  for (const text of [
    '我看了邮件',
    '邮件还没到',
    '这封是深夜的一封空信',
    '没有查到回信',
  ]) {
    assert.equal(detectNoReceiptClaim(text, { userText: '看看邮件' }), null, text);
  }
});

test('混合工具轮：只发了邮件没读邮件，声称读到时间仍算无回执', () => {
  const reply = '邮件发了。回信22分钟前到的。';
  const steps = [{ name: 'mail_send', ok: true }];
  const verdict = detectClaimMismatch(reply, steps, { userText: '发邮件并看回信' });
  assert.ok(verdict, '应识别为无读回执');
  assert.equal(verdict.toolGroup, 'email');
  assert.equal(verdict.toolOperation, 'read');
  assert.equal(verdict.bType, 'no_receipt');
});

test('有成功 mail_read 回执时不误报', () => {
  const reply = '回信22分钟前到的。';
  const steps = [{ name: 'mail_read', ok: true }];
  assert.equal(detectClaimMismatch(reply, steps, { userText: '看看邮件' }), null);
});

test('提醒承诺：无标签时识别，有标签时放行', () => {
  for (const text of [
    '好，13:55叫你喝水。',
    '下午三点提醒我开会',
    '到时提醒你',
    '9点叫你',
  ]) {
    assert.equal(detectUnbackedReminderClaim(text, 0), true, text);
  }
  assert.equal(detectUnbackedReminderClaim('好，13:55叫你喝水。', 1), false);
});

test('提醒承诺：无时间/无承诺/无标签都不误伤', () => {
  for (const text of [
    '下午三点见',
    '提醒我一下这件事',
    '普通回复',
    '',
    // 泛指忠告不是到点提醒：宾语紧接「给」，不是「提醒你」。
    '那就不聊题了。晚上十点多，我先把最实用的一条提醒给你：这个点就别再喝咖啡了；不然你会像上次熬到两点还盯着进度条那样，明天整个人都是空的。',
  ]) {
    assert.equal(detectUnbackedReminderClaim(text, 0), false, text);
  }
});
