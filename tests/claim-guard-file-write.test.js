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
const {
  TOOL_GROUPS,
  detectNoReceiptClaim,
  detectClaimMismatch,
} = require('../server/claim-guard');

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

  const delegatedReply = '任务已派发给执行器。';
  assert.equal(
    detectClaimMismatch(delegatedReply, steps, { userText: '请处理' }).toolGroup,
    'delegation'
  );
  assert.equal(
    detectClaimMismatch(delegatedReply, steps, {
      userText: '请处理',
      orchestrationDispatched: true,
    }),
    null
  );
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

test('P0-3：5 个已注册工具都进入 TOOL_GROUPS', () => {
  for (const name of [
    'knowledge_search',
    'web_search',
    'web_fetch',
    'load_skill',
    'get_bot_task_status',
  ]) {
    assert.ok(TOOL_GROUPS[name], name);
  }
  assert.deepEqual(TOOL_GROUPS.web_search, TOOL_GROUPS.knowledge_search);
  assert.deepEqual(TOOL_GROUPS.web_fetch, { group: 'search', operation: 'fetch' });
  assert.deepEqual(TOOL_GROUPS.load_skill, { group: 'skill', operation: 'read' });
  assert.deepEqual(TOOL_GROUPS.get_bot_task_status, {
    group: 'task',
    operation: 'status',
  });
});

test('P0-3：声称完成但无回执能被 detectNoReceiptClaim 识别', () => {
  const cases = [
    ['我已经搜索过了。', 'search', 'search'],
    ['网页已抓取。', 'search', 'fetch'],
    ['技能已读取。', 'skill', 'read'],
    ['任务状态已查询。', 'task', 'status'],
  ];
  for (const [reply, group, operation] of cases) {
    const verdict = detectNoReceiptClaim(reply, { userText: '' });
    assert.ok(verdict, reply);
    assert.equal(verdict.toolGroup, group, reply);
    assert.equal(verdict.toolOperation, operation, reply);
  }
});

test('P0-3：5 个工具的失败回执与完成声明都能对账', () => {
  const cases = [
    ['knowledge_search', '我已经搜索过了。'],
    ['web_search', '我已经搜索过了。'],
    ['web_fetch', '网页已抓取。'],
    ['load_skill', '技能已读取。'],
    ['get_bot_task_status', '任务状态已查询。'],
  ];
  for (const [name, reply] of cases) {
    const verdict = detectClaimMismatch(reply, [{ name, ok: false }], {
      userText: '',
    });
    assert.ok(verdict, name);
    assert.equal(verdict.aType, 'success_claim', name);
    assert.deepEqual(verdict.toolNames, [name], name);
  }
});
