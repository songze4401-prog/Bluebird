/**
 * 云岫 Bluebird — 记忆观察台账（Phase 2 最小闭环）
 *
 * 覆盖验收点：
 *   1. observe/weigh：尝试次数与独立会话数正确累计（同会话不去重、跨会话去重）
 *   2. 隐私边界：台账文件只含内容哈希，绝不出现正文/原话
 *   3. 上限：500 条封顶，超出按 lastSeenAt 淘汰最旧
 *   4. 损坏隔离：坏 JSON → 隔离为 .corrupt-<ts> + 回退空台账（与 memory 同策略）
 *   5. 集成：拒写仅入 hash 台账；安全低置信候选进入 pending 并可逐步晋升
 *   6. 来源、敏感性、会话隔离，以及撤回/删除后的墓碑防复活
 *
 * 隔离：BLUEBIRD_DATA_DIR 指向临时目录，不读写 server/data 的真实数据。
 *
 * 运行：node tests/memory-observation-ledger.test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');

const origLog = console.log;
console.log = () => {};

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-obs-ledger-'));
process.env.BLUEBIRD_DATA_DIR = TMP_DIR;
process.env.MEMORY_ENABLED = 'true';

const ledger = require(path.join(__dirname, '..', 'server', 'memory-observation-ledger.js'));
const memory = require(path.join(__dirname, '..', 'server', 'memory.js'));
const { getInstanceUserId } = require(path.join(__dirname, '..', 'server', 'user-scope.js'));
const {
  withExplicitMemoryExtractionDefaults,
} = require('./helpers/explicit-memory-extraction-client');

const MEMORY_FILE = path.join(TMP_DIR, 'memory.json');
const USER = getInstanceUserId();

function seed(items) {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  fs.writeFileSync(MEMORY_FILE, JSON.stringify(items, null, 2), 'utf8');
  memory.loadMemories();
}

/** 造一个可控的假 client，按给定内容返回补全 */
function fakeClient(replyContent) {
  return withExplicitMemoryExtractionDefaults({
    chat: {
      completions: {
        create: async () => ({
          choices: [{ message: { content: replyContent } }],
        }),
      },
    },
  });
}

function validReply(overrides = {}) {
  return JSON.stringify({
    content: '用户叫宋泽',
    type: 'identity',
    keywords: ['名字', '宋泽'],
    confidence: 0.95,
    sourceQuote: '我叫宋泽',
    ...overrides,
  });
}

function processReply(reply, text, sessionId, messageId, userId = USER) {
  const options = { messageId };
  if (userId) options.userId = userId;
  return memory.processMemory(fakeClient(reply), text, sessionId, options);
}

before(() => {
  seed([]);
});

after(async () => {
  await ledger.flushForTests();
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
  console.log = origLog;
});

// ------------------------------------------------ 1 & 2

test('observe/weigh：尝试次数累计，独立会话数按会话去重', () => {
  const first = ledger.observe({ content: '用户喝咖啡只喝美式', sessionId: 'sess_a', reason: 'low_confidence', confidence: 0.5 });
  assert.equal(first.attempts, 1);
  assert.equal(first.independentSessions, 1);

  const second = ledger.observe({ content: '用户喝咖啡只喝美式', sessionId: 'sess_a', reason: 'low_confidence', confidence: 0.55 });
  assert.equal(second.attempts, 2, '同会话重复观察累计 attempts');
  assert.equal(second.independentSessions, 1, '同会话不增加独立会话数');

  const third = ledger.observe({ content: '用户喝咖啡只喝美式', sessionId: 'sess_b', reason: 'low_confidence', confidence: 0.6 });
  assert.equal(third.attempts, 3);
  assert.equal(third.independentSessions, 2, '跨会话观察增加独立会话数');
});

test('隐私边界：台账文件只含内容哈希，绝不出现正文', async () => {
  const secret = '用户喝咖啡只喝美式';
  await ledger.flushForTests();
  const fileText = fs.readFileSync(ledger.LEDGER_FILE, 'utf8');

  assert.ok(fileText.includes('"observations"'), '台账文件应存在');
  assert.equal(
    fileText.includes(secret),
    false,
    '正文绝不能出现在台账文件里——只允许内容哈希'
  );
  assert.match(fileText, /"attempts": 3/, '观测计数应已落盘');
});

// ------------------------------------------------ 3

test('上限：500 条封顶，超出按 lastSeenAt 淘汰最旧', () => {
  const oldestKey = ledger.observationKey('上限淘汰占位 000');
  ledger.observe({ content: '上限淘汰占位 000', sessionId: 'cap_old', reason: 'low_confidence', confidence: 0.5 });

  for (let i = 1; i <= ledger.LEDGER_MAX_ENTRIES; i++) {
    ledger.observe({
      content: `上限淘汰占位 ${String(i).padStart(4, '0')}`,
      sessionId: `cap_${i}`,
      reason: 'low_confidence',
      confidence: 0.5,
    });
  }

  assert.equal(ledger.observationCount(), ledger.LEDGER_MAX_ENTRIES, '封顶 500 条');
  assert.equal(ledger.weigh(oldestKey).attempts, 0, '最旧的观测被淘汰');
});

// ------------------------------------------------ 4

test('损坏隔离：坏 JSON 隔离为 .corrupt-<ts> 并回退空台账', async () => {
  // 先触发一次加载/落盘，再人为写坏文件并清缓存——下一次读取走 corruption 契约
  ledger.observe({ content: '损坏隔离探针', sessionId: 'corrupt_probe', reason: 'low_confidence', confidence: 0.5 });
  await ledger.flushForTests();
  fs.writeFileSync(ledger.LEDGER_FILE, '{ 这不是 JSON', 'utf8');
  ledger.reloadForTests();

  const rows = ledger.getObservations();
  assert.deepEqual(rows, [], '损坏后台账回退为空');

  const corrupted = fs
    .readdirSync(TMP_DIR)
    .find(name => name.startsWith('memory-observation-ledger.json.corrupt-'));
  assert.ok(corrupted, `损坏文件应被隔离改名，实际目录：${fs.readdirSync(TMP_DIR).join(',')}`);

  // 隔离后台账可继续工作（下一次 observe 重写合法文件）
  const again = ledger.observe({ content: '损坏隔离探针', sessionId: 'corrupt_probe', reason: 'low_confidence', confidence: 0.5 });
  assert.equal(again.attempts, 1, '隔离后从空台账重新计数');
  assert.equal(ledger.observationCount(), 1);
  await ledger.flushForTests();
});

// ------------------------------------------------ 5

test('集成：processMemory 的 low_confidence 拒写自动入台账并跨会话累计', async () => {
  seed([]);
  // 0.5 低于稳定事实的候选保留底线——经安全接地后记入低置信度拒写台账。
  const reply = validReply({ confidence: 0.5 });
  const key = ledger.observationKey('用户叫宋泽');

  assert.equal(ledger.weigh(key).attempts, 0, '集成前台账应为空');

  const first = await memory.processMemory(fakeClient(reply), '我叫宋泽', 'integ_sess_a');
  assert.equal(first.written, false, '低置信候选不直接写入');
  assert.equal(first.reason, 'low_confidence');
  assert.equal(ledger.weigh(key).attempts, 1, '拒写自动记入台账');
  assert.equal(ledger.weigh(key).independentSessions, 1);

  await memory.processMemory(fakeClient(reply), '我叫宋泽', 'integ_sess_a');
  assert.equal(ledger.weigh(key).attempts, 2, '同会话累计 attempts');

  const third = await memory.processMemory(fakeClient(reply), '我叫宋泽', 'integ_sess_b');
  assert.equal(third.written, false, '台账本身不改变决策语义（晋升留待评审）');
  assert.equal(ledger.weigh(key).independentSessions, 2, '跨会话独立支持被累计');
  assert.deepEqual(memory.getMemories(), [], '全程不产生正式记忆');
});

test('低置信直述：安全校验后暂存为不可检索候选并保留来源', async () => {
  seed([]);
  const reply = validReply({ confidence: 0.7 });
  const result = await processReply(
    reply,
    '我叫宋泽',
    'low-confidence-a',
    'msg-low-confidence-a'
  );

  assert.equal(result.written, false);
  assert.equal(result.status, 'pending');
  assert.equal(result.reason, 'low_confidence_candidate');

  const [saved] = memory.getMemories({ includePending: true });
  assert.equal(saved.id, result.id);
  assert.equal(saved.status, 'pending');
  assert.equal(saved.pendingReason, 'low_confidence_candidate');
  assert.equal(saved.provenance, 'user_asserted');
  assert.equal(saved.category, 'stable_fact');
  assert.equal(saved.evidence.modelConfidence, 0.7);
  assert.equal(saved.evidence.independentSessions, 1);
  assert.equal(saved.userId, USER);
  assert.equal(saved.contributions[0].sessionId, 'low-confidence-a');
  assert.equal(saved.contributions[0].messageId, 'msg-low-confidence-a');
  assert.equal(saved.contributions[0].sourceQuote, '我叫宋泽');
  assert.deepEqual(memory.getMemories(), [], 'pending 不进入普通有效记忆');

  await ledger.flushForTests();
  const ledgerText = fs.readFileSync(ledger.LEDGER_FILE, 'utf8');
  assert.equal(ledgerText.includes('用户叫宋泽'), false);
  assert.equal(ledgerText.includes('我叫宋泽'), false);
});

test('低置信直述：同会话重复不晋升，独立会话后续证据可晋升', async () => {
  seed([]);
  const first = await processReply(
    validReply({ confidence: 0.7 }),
    '我叫宋泽',
    'promotion-a',
    'msg-promotion-a1'
  );
  const sameSession = await processReply(
    validReply({ confidence: 0.72 }),
    '我叫宋泽',
    'promotion-a',
    'msg-promotion-a2'
  );

  assert.equal(first.status, 'pending');
  assert.equal(sameSession.written, false);
  assert.equal(sameSession.id, first.id);
  assert.equal(sameSession.status, 'pending');
  assert.equal(memory.getMemories({ includePending: true }).length, 1);
  assert.equal(
    memory.getMemories({ includePending: true })[0].evidence.independentSessions,
    1,
    '不同消息但同一会话不算独立支持'
  );

  const independent = await processReply(
    validReply({ confidence: 0.73 }),
    '我叫宋泽',
    'promotion-b',
    'msg-promotion-b1'
  );
  assert.equal(independent.written, true);
  assert.equal(independent.status, 'active');
  assert.equal(independent.action, 'reinforced');

  const [active] = memory.getMemories();
  assert.equal(active.id, first.id);
  assert.equal(active.provenance, 'user_asserted');
  assert.equal(active.evidence.independentSessions, 2);
  assert.equal(active.evidence.promotion, 'independent_support');
  assert.equal(active.lastDecision.action, 'reinforce');
  assert.deepEqual(
    active.contributions.map(item => item.sessionId).sort(),
    ['promotion-a', 'promotion-a', 'promotion-b']
  );
  assert.deepEqual(
    active.contributions.map(item => item.messageId).sort(),
    ['msg-promotion-a1', 'msg-promotion-a2', 'msg-promotion-b1']
  );
});

test('模型推断：独立会话累计仍保留推断标签并要求用户确认', async () => {
  seed([]);
  const inferredReply = validReply({
    content: '用户可能喜欢低维护成本方案',
    type: 'preference',
    keywords: ['维护', '方案'],
    confidence: 0.7,
    inferred: true,
    sourceQuote: '我喜欢低维护成本方案',
  });
  const first = await processReply(
    inferredReply,
    '我喜欢低维护成本方案',
    'inferred-a',
    'msg-inferred-a'
  );
  const second = await processReply(
    inferredReply,
    '我喜欢低维护成本方案',
    'inferred-b',
    'msg-inferred-b'
  );

  assert.equal(first.status, 'pending');
  assert.equal(second.written, false);
  assert.equal(second.status, 'pending');
  assert.equal(second.id, first.id);
  const [saved] = memory.getMemories({ includePending: true });
  assert.equal(saved.provenance, 'model_inferred');
  assert.equal(saved.category, 'model_inference');
  assert.equal(saved.pendingReason, 'model_inference_requires_confirmation');
  assert.equal(saved.evidence.independentSessions, 2);
  assert.deepEqual(memory.getMemories(), []);
});

test('低置信候选删除：墓碑阻止同来源重试复活', async () => {
  seed([]);
  const reply = validReply({ confidence: 0.7 });

  const withdrawalMessageId = 'msg-low-confidence-withdrawn';
  const stagedForWithdrawal = await processReply(
    reply,
    '我叫宋泽',
    'low-confidence-withdrawal',
    withdrawalMessageId
  );
  assert.equal(stagedForWithdrawal.status, 'pending');
  const withdrawn = await memory.recallMemoryBySourceQuote(
    '我叫宋泽',
    null,
    'low-confidence-withdrawal',
    withdrawalMessageId
  );
  assert.deepEqual(withdrawn, { removedEntries: 1, removedContributions: 1 });
  const withdrawalRetry = await processReply(
    reply,
    '我叫宋泽',
    'low-confidence-withdrawal',
    withdrawalMessageId
  );
  assert.equal(withdrawalRetry.reason, 'deleted_source');
  assert.deepEqual(memory.getMemories({ includePending: true }), []);

  const messageId = 'msg-low-confidence-deleted';
  const first = await processReply(
    reply,
    '我叫宋泽',
    'low-confidence-delete',
    messageId
  );
  assert.equal(first.status, 'pending');

  const deleted = await memory.deleteMemory({ id: first.id, userId: USER });
  assert.equal(deleted.removed, 1);
  const retry = await processReply(
    reply,
    '我叫宋泽',
    'low-confidence-delete',
    messageId
  );

  assert.equal(retry.written, false);
  assert.equal(retry.reason, 'deleted_source');
  assert.deepEqual(memory.getMemories({ includePending: true }), []);
  const tombstones = fs.readFileSync(
    path.join(TMP_DIR, 'memory-tombstones.json'),
    'utf8'
  );
  assert.equal(tombstones.includes('我叫宋泽'), false);
  assert.equal(tombstones.includes('用户叫宋泽'), false);
});

test('低置信候选安全边界：敏感输出或未接地原话不进 pending 与观察台账', async () => {
  seed([]);
  const sensitiveContent = '用户喜欢咖啡，联系电话 12345678901';
  const sensitive = await processReply(
    validReply({
      content: sensitiveContent,
      type: 'preference',
      keywords: ['咖啡'],
      confidence: 0.7,
      sourceQuote: '我喜欢喝咖啡',
    }),
    '我喜欢喝咖啡',
    'sensitive-low-confidence',
    'msg-sensitive-low-confidence'
  );
  assert.equal(sensitive.reason, 'sensitive_output');
  assert.equal(ledger.weigh(sensitiveContent).attempts, 0);

  const ungroundedContent = '用户喜欢喝绿茶';
  const ungrounded = await processReply(
    validReply({
      content: ungroundedContent,
      type: 'preference',
      keywords: ['绿茶'],
      confidence: 0.7,
      sourceQuote: '我喜欢喝红茶',
    }),
    '我喜欢喝绿茶',
    'ungrounded-low-confidence',
    'msg-ungrounded-low-confidence'
  );
  assert.equal(ungrounded.reason, 'quote_not_grounded');
  assert.equal(ledger.weigh(ungroundedContent).attempts, 0);
  assert.deepEqual(memory.getMemories({ includePending: true }), []);
});

test('模型推断与用户直述：不同来源证据不会被混并', async () => {
  seed([]);
  const inferred = await processReply(
    validReply({ confidence: 0.7, inferred: true }),
    '我叫宋泽',
    'provenance-inferred',
    'msg-provenance-inferred'
  );
  const direct = await processReply(
    validReply({ confidence: 0.7 }),
    '我叫宋泽',
    'provenance-direct',
    'msg-provenance-direct'
  );

  assert.equal(inferred.status, 'pending');
  assert.equal(direct.status, 'pending');
  assert.notEqual(direct.id, inferred.id);
  const pending = memory.getMemories({ includePending: true });
  assert.equal(pending.length, 2);
  assert.deepEqual(pending.map(item => item.provenance).sort(), [
    'model_inferred',
    'user_asserted',
  ]);
  assert.deepEqual(pending.map(item => item.pendingReason).sort(), [
    'low_confidence_candidate',
    'model_inference_requires_confirmation',
  ]);
  assert.deepEqual(memory.getMemories(), []);
});

test('低置信候选：已有 active 同事实时用独立会话证据增强原条目', async () => {
  seed([]);
  const existing = await processReply(
    validReply({ confidence: 0.95 }),
    '我叫宋泽',
    'existing-active-a',
    'msg-existing-active'
  );
  assert.equal(existing.status, 'active');

  const repeatedLowConfidence = await processReply(
    validReply({ confidence: 0.7 }),
    '我叫宋泽',
    'existing-active-b',
    'msg-existing-active-low'
  );
  assert.equal(repeatedLowConfidence.written, true);
  assert.equal(repeatedLowConfidence.action, 'merged');

  const saved = memory.getMemories({ includePending: true });
  assert.equal(saved.length, 1);
  assert.equal(saved[0].id, existing.id);
  assert.equal(saved[0].status, 'active');
  assert.equal(saved[0].evidence.independentSessions, 2);
});
