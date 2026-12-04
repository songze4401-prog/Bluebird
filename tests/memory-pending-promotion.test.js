/**
 * 待确认候选的「明确保存意图」晋升回归（C 方案）。
 *
 * 规则：模型用 memory_remember 写入时，若服务端从当前用户消息识别到明确
 * 保存意图（detectExplicitMemoryIntent），且候选正文确实接地到这条消息，
 * 匹配的 user_save_intent_required pending 可晋升为 active；其余情况仍待确认。
 *
 * 隔离：BLUEBIRD_DATA_DIR 指向临时目录，不碰真实数据。
 * 运行：node --test tests/memory-pending-promotion.test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-memory-promotion-'));
process.env.BLUEBIRD_DATA_DIR = TMP;
process.env.MEMORY_ENABLED = 'true';

const memory = require('../server/memory');
const tool = require('../server/tool-memory-remember');

const USER = 'local-owner';

function pendingItem(overrides = {}) {
  const now = new Date().toISOString();
  return {
    id: 'mem-pending-drink',
    status: 'pending',
    content: '用户喜欢喝冰红茶',
    type: 'preference',
    keywords: ['冰红茶', '饮品'],
    confidence: 0.95,
    validFrom: now,
    validTo: null,
    supersededBy: null,
    contributions: [],
    createdAt: now,
    updatedAt: now,
    sourceType: 'agent',
    provenance: 'agent_observed',
    category: 'long_term_preference',
    persistentIntent: false,
    uncertainty: null,
    explicitCorrection: false,
    observedAt: now,
    evidence: null,
    policyVersion: 'p2.evidence-1',
    decisionVersion: 'decision-v1',
    intent: 'auto',
    explicitMemoryIntent: false,
    contentGrounded: false,
    targetId: null,
    eventAt: null,
    condition: null,
    requiresConfirmation: true,
    confirmationReason: 'user_save_intent_required',
    pendingReason: 'user_save_intent_required',
    pendingAt: now,
    userId: USER,
    ...overrides,
  };
}

function seed(items) {
  fs.writeFileSync(
    path.join(TMP, 'memory.json'),
    JSON.stringify(items, null, 2),
    'utf8'
  );
  memory.loadMemories();
}

function remember(content, userText, extra = {}) {
  return tool.definition.handler(
    {
      content,
      type: extra.type || 'preference',
      confidence: extra.confidence === undefined ? 0.95 : extra.confidence,
      keywords: extra.keywords || ['冰红茶'],
    },
    {
      sessionId: 's-a',
      userId: USER,
      userText,
      ...(extra.context || {}),
    }
  );
}

test('明确说“记住”且复述内容：待确认晋升为确定记忆', async () => {
  seed([pendingItem()]);
  const out = await remember('用户喜欢喝冰红茶', '记住，我喜欢喝冰红茶');

  assert.equal(out.ok, true);
  assert.equal(out.status, 'active');
  assert.equal(out.deliveryState, 'applied');

  const stored = memory.getMemories().find(item => item.id === 'mem-pending-drink');
  assert.ok(stored, '晋升后应能在有效记忆中读到');
  assert.equal(stored.status, 'active');
  assert.equal(stored.lastDecision.reason, 'explicit_user_confirmation');
  assert.equal(stored.evidence.promotion, 'explicit_user_confirmation');
  assert.equal(memory.getPendingMemories().length, 0);
});

test('没有明确保存意图：保持待确认', async () => {
  seed([pendingItem()]);
  const out = await remember('用户喜欢喝冰红茶', '我喜欢喝冰红茶');

  assert.equal(out.ok, true);
  assert.equal(out.pending, true);
  assert.equal(out.deliveryState, 'pending');

  const stored = memory.getPendingMemories().find(item => item.id === 'mem-pending-drink');
  assert.ok(stored);
  assert.equal(stored.status, 'pending');
});

test('明确保存但内容接地不到原候选：原候选不动', async () => {
  seed([pendingItem()]);
  const out = await remember('用户生日是4月24日', '记住，我生日是4月24日', {
    type: 'identity',
    confidence: 0.99,
    keywords: ['生日'],
  });

  assert.equal(out.ok, true);
  assert.equal(out.status, 'active');

  const stillPending = memory.getPendingMemories().find(item => item.id === 'mem-pending-drink');
  assert.ok(stillPending, '冰红茶候选不应被生日写入晋升');
  assert.equal(stillPending.status, 'pending');
});

test('否定式“别记住”：不触发晋升', async () => {
  seed([pendingItem()]);
  await remember('用户喜欢喝冰红茶', '别记住我喜欢喝冰红茶');

  const stored = memory.getPendingMemories().find(item => item.id === 'mem-pending-drink');
  assert.ok(stored);
  assert.equal(stored.status, 'pending');
});

test('改写类 pending（mutation_requires_confirmation）：仍需用户确认', async () => {
  seed([
    pendingItem({
      pendingReason: 'mutation_requires_confirmation',
      pendingTargetId: 'mem-active-1',
      pendingMutation: 'update',
    }),
  ]);
  await remember('用户喜欢喝冰红茶', '记住，我喜欢喝冰红茶');

  const stored = memory.getPendingMemories().find(item => item.id === 'mem-pending-drink');
  assert.ok(stored, '改写类待确认不应被自动转正');
  assert.equal(stored.status, 'pending');
});

test('跨用户候选：不晋升', async () => {
  seed([pendingItem({ userId: 'other-user' })]);
  await remember('用户喜欢喝冰红茶', '记住，我喜欢喝冰红茶');

  const stored = memory.getPendingMemories().find(item => item.id === 'mem-pending-drink');
  assert.ok(stored);
  assert.equal(stored.status, 'pending');
});
