'use strict';

// Standalone regression with an isolated store. Run node --test scripts/check-memory-calendar.js
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'calendar-'));
process.env.BLUEBIRD_DATA_DIR = dir;
process.env.BLUEBIRD_USER_ID = 'local-owner';
process.env.BLUEBIRD_MEMORY_EVIDENCE_POLICY = 'strict';
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const memory = require('../server/memory');
const { isEffectiveAt } = require('../server/memory-lifecycle');
const { expiry, calendarView } = require('../server/memory-time');
const { groundedName } = require('../server/memory-naming');
const { classifyCategory, CATEGORY } = require('../server/memory-evidence');
const createdAt = '2026-12-10T16:22:00Z';
const event = { type: 'fact', createdAt, content: '下个月七号有个活动' };
const other = { ...event, content: '2027年1月7日（下个月七号）有一个活动，具体内容用户未说明' };

test('relative date does not slide with updates', () => {
  const exam = { type: 'goal', content: '过几天要参加警察考试', createdAt, updatedAt: '2026-12-30' };
  assert.ok(isEffectiveAt(exam, Date.parse('2026-12-12')));
  assert.ok(!isEffectiveAt(exam, Date.parse('2026-12-31')));
  assert.equal(expiry({ ...exam, validTo: '2026-12-15' }), '2026-12-15');
});

test('calendar rollover, invalid day, distinct events', () => {
  assert.equal(expiry(event), '2027-01-07T16:00:00.000Z');
  assert.equal(expiry({ ...event, createdAt: '2027-01-12', content: '下个月三十一号有个活动' }), null);
  assert.equal(calendarView([event, other]).length, 1);
  assert.equal(calendarView([event, { ...other, content: '2027年1月7日参加学校活动' }]).length, 2);
  assert.equal(calendarView([event, { ...other, userId: 'another' }]).length, 2);
});

test('one-off versus recurring', () => {
  const task = { type: 'goal', content: '用户要求总结AI相关新闻并写入工作区' };
  assert.equal(classifyCategory(task), CATEGORY.TEMPORARY_STATE);
  assert.notEqual(classifyCategory({ ...task, content: '用户要求每天总结AI新闻' }), CATEGORY.TEMPORARY_STATE);
});

test('no grounding for extra assertions, wrong name, conditional or question', () => {
  for (const text of ['你叫白鸟吗', '要是你叫白鸟', '你叫黑鸟']) {
    assert.ok(!groundedName('助手叫白鸟', text));
  }
  assert.ok(!groundedName('助手叫白鸟，用户住上海', '那以后你叫白鸟吧'));
});

function write(content, userText, messageId) {
  return memory.applyCandidate({
    type: 'relationship', content, sourceQuote: userText, confidence: 0.95,
    keywords: ['助手', content.slice(-2)],
  }, {
    sessionId: 's', userId: 'local-owner', sourceType: 'agent', actor: 'agent',
    userText, messageId, requireUserGrounding: true, requireMutationConfirmation: true,
  });
}

test('naming stays pending, confirmation replaces old name without erasing history', async () => {
  fs.writeFileSync(path.join(dir, 'memory.json'), '[]');
  memory.loadMemories();
  const first = await write('用户为助手取名白鸟', '那以后你叫白鸟吧', 'm1');
  assert.equal(first.status, 'pending', JSON.stringify(first));
  await memory.confirmPending(first.id, 'local-owner');
  const next = await write('助手叫青鸟', '以后你就叫青鸟吧', 'm2');
  assert.equal(next.status, 'pending', JSON.stringify(next));
  memory.loadMemories();
  await memory.confirmPending(next.id, 'local-owner');
  const list = memory.getMemories({ includeSuperseded: true });
  assert.equal(list.find(i => i.id === first.id)?.status, 'superseded');
  assert.equal(list.find(i => i.id === next.id)?.status, 'active');
});

test('live search collapses equivalent activities, excludes stale exam and leaves audit intact', () => {
  const now = new Date();
  const local = new Date(now.getTime() + 8 * 3600000);
  const next = new Date(Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + 1, 7));
  const date = next.getUTCFullYear() + '年' + (next.getUTCMonth() + 1) + '月7日';
  const rows = [event.content, date + '有一个活动', '过几天要参加警察考试'].map((content, i) => ({
    id: 'event-' + i, content, status: 'active', userId: 'local-owner', type: 'fact',
    keywords: ['活动', '考试'], confidence: 0.9,
    createdAt: new Date(now.getTime() - (i === 2 ? 14 * 86400000 : 0)).toISOString(),
    updatedAt: now.toISOString(),
    contributions: [{ sourceQuote: content, sessionId: 's', messageId: 'source-' + i, createdAt: now.toISOString() }],
  }));
  fs.writeFileSync(path.join(dir, 'memory.json'), JSON.stringify(rows));
  memory.loadMemories();
  const result = memory.searchMemories({ query: '活动和考试', userId: 'local-owner', sessionId: 's' });
  assert.deepEqual(result.results.map(r => r.content), [date + '有一个活动']);
  assert.equal(memory.getMemories({ includeArchived: true }).length, 3);
});
