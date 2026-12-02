/**
 * Claim Guard：文件写入"完成态声明"但无 workspace_write 回执的识别。
 *
 * 回归场景：deepseek-flash 第一轮回复"现在写进工作区新文件"，
 * 但没有调用 workspace_write；旧正则只识别"已写入/文件已保存"，
 * 漏掉了动作在前的语序，导致嘴炮直接落盘。
 *
 * 运行：node --test tests/claim-guard-file-write.test.js
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { detectNoReceiptClaim, detectClaimMismatch } = require('../server/claim-guard');

const userText = '搜一下 2026 年的新闻，写进文件';

test('识别动作在前的写文件完成态声明', () => {
  for (const text of [
    '搜到了，都是2026年12月1日的。现在写进工作区新文件。',
    '好的，我现在写进工作区文件。',
    '这就保存到文件里。',
    '马上写入到文件中。',
    '正在存到工作区。',
  ]) {
    const verdict = detectNoReceiptClaim(text, { userText });
    assert.equal(verdict && verdict.toolGroup, 'file', text);
    assert.equal(verdict && verdict.toolOperation, 'write', text);
  }
});

test('不误伤将来时与无关回复', () => {
  for (const text of [
    '我打算写进工作区文件。',
    '我准备写进工作区。',
    '普通回复，没有文件操作。',
    '文件还没写。',
  ]) {
    assert.equal(detectNoReceiptClaim(text, { userText }), null, text);
  }
});

test('混合工具轮（只有 web_search）也算无回执', () => {
  const reply = '搜到了。现在写进工作区新文件。';
  const steps = [{ name: 'web_search', ok: true }];
  const verdict = detectClaimMismatch(reply, steps, { userText });
  assert.ok(verdict);
  assert.equal(verdict.toolGroup, 'file');
  assert.equal(verdict.bType, 'no_receipt');
});

test('有成功的 workspace_write 回执时不误报', () => {
  const reply = '搜到了。现在写进工作区新文件。';
  const steps = [
    { name: 'web_search', ok: true },
    { name: 'workspace_write', ok: true },
  ];
  const verdict = detectClaimMismatch(reply, steps, { userText });
  assert.equal(verdict, null);
});
