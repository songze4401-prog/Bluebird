/* global __dirname */
/**
 * 云岫 Bluebird — Context Runtime v3 单元测试
 *
 * 覆盖：消息投影契约、历史选择（>20 条 / 长程召回 / 摘要）、覆盖去重、
 * TTL 与冲突、输入保护、trace 阶段一致性与隐私、配置严格校验。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-ctx-v3-'));
process.env.BLUEBIRD_DATA_DIR = TMP;
process.env.DEEPSEEK_API_KEY = '';
// 常驻记忆默认开启；本文件除 F14 外按关闭口径断言，F14 单独验证默认开启。
process.env.BLUEBIRD_CORE_MEMORY = '0';

const { config, validateConfig } = require('../server/context/config');
const {
  projectStoredMessages,
  toModelMessages,
  modelMessageId,
  PROJECTION_VERSION,
} = require('../server/context/projection');
const {
  selectHistory,
  hasBackReference,
} = require('../server/context/history');
const { buildHistorySummary, classify } = require('../server/context/summary');
const {
  buildCoverageContexts,
  dedupeRetrievalItems,
  evaluateCoverage,
  findHistoryConflict,
} = require('../server/context/coverage');
const {
  buildContext,
  adjudicateMemory,
  applyTtlPolicy,
} = require('../server/context/builder');
const {
  fitRequest,
  measureRequest,
} = require('../server/context/input-guard');
const { runContextRuntime } = require('../server/context/engine');
const {
  computeFreshness,
  resetBreaker,
} = require('../server/context/retriever');
const { createTrace } = require('../server/context/trace');
const { selectCoreMemories, MAX_CORE_MEMORIES, MAX_CORE_MEMORY_CODEPOINTS, MAX_CORE_RULES } = require('../server/context/core-memory');
const memory = require('../server/memory');
const { memoryCore } = require('../server/memory-core');
const { CATEGORY } = require('../server/memory-evidence');
const { hashText } = require('../server/memory-tombstones');
const { estimateTokens } = require('../server/text-utils');
const historySummary = require('../server/history-summary');

const iso = offset => new Date(Date.UTC(2026, 0, 1, 0, offset)).toISOString();

function message(id, role, content, offset, extra = {}) {
  return {
    id,
    role,
    content,
    createdAt: iso(offset),
    ...extra,
  };
}

function project(items) {
  return projectStoredMessages(items, { sessionId: 's1' });
}

function render(item, { includeImages = false } = {}) {
  return (
    toModelMessages([item], {
      includeImages,
      readAttachment: () => 'data:image/png;base64,AAAA',
    })[0] || null
  );
}

function coreBlocks(text = '核心系统规则') {
  return [{ id: 'core', kind: 'core', priority: 100, critical: true, text }];
}

async function runRuntime({
  items = [],
  query = '当前问题',
  injected = {},
  userId = null,
  model = {},
  toolsReserveTokens = 0,
  systemBlocks = coreBlocks(),
  currentContent = '当前问题',
  currentMessage,
  configOverride = config,
} = {}) {
  const projected = project(items);
  const current = currentMessage || { role: 'user', content: currentContent };
  return runContextRuntime({
    task: query,
    sessionId: 's1',
    userId,
    projectedMessages: projected,
    renderMessage: item => render(item),
    systemBlocks,
    currentMessage: current,
    model,
    toolsReserveTokens,
    injected,
    config: configOverride,
  });
}

function longFiller(count, length = 20) {
  const items = [];
  for (let i = 0; i < count; i += 1) {
    items.push(
      message(
        `m${i}`,
        i % 2 === 0 ? 'user' : 'assistant',
        `第 ${i} 条日常对话：${'普通讨论内容。'.repeat(length)}`,
        i
      )
    );
  }
  return items;
}

test.beforeEach(() => {
  resetBreaker('memory');
});

// ============ A. 投影契约 ============

test('A1: 投影保留 id/role/content/createdAt/附件/toolSteps 与版本号', () => {
  const items = [
    message('m1', 'user', '你好', 1, {
      attachments: [{ id: 'img1', kind: 'image', mime: 'image/png', name: 'a.png' }],
      toolSteps: [{ name: 'memory_search', ok: true, code: 'ok', summary: '找到 1 条', durationMs: 12 }],
    }),
    message('m2', 'assistant', '在的', 2),
  ];
  const projected = project(items);
  assert.strictEqual(projected.length, 2);
  assert.strictEqual(projected[0].projectionVersion, PROJECTION_VERSION);
  assert.strictEqual(projected[0].id, 'm1');
  assert.strictEqual(projected[0].role, 'user');
  assert.strictEqual(projected[0].content, '你好');
  assert.strictEqual(projected[0].createdAt, iso(1));
  assert.strictEqual(projected[0].attachments.length, 1);
  assert.strictEqual(projected[0].hasImage, true);
  assert.strictEqual(projected[0].toolSteps.length, 1);
  assert.deepStrictEqual(projected[0].unsupported, []);
});

test('A2: 非字符串 content 显式标记 unsupported，不静默当空串', () => {
  const projected = project([
    message('m1', 'user', null, 1),
  ]);
  // content null -> 空字符串 + unsupported
  const [item] = projectStoredMessages([{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'x' }] }], { sessionId: 's1' });
  assert.strictEqual(item.content, '');
  assert.ok(item.unsupported.includes('content_not_string'));
  assert.strictEqual(projected[0].content, '');
});

test('A3: 无 id 的附件被丢弃并显式标记', () => {
  const [item] = projectStoredMessages(
    [message('m1', 'user', '图', 1, { attachments: [{ mime: 'image/png' }, { id: 'ok', mime: 'image/png' }] })],
    { sessionId: 's1' }
  );
  assert.strictEqual(item.attachments.length, 1);
  assert.ok(item.unsupported.includes('attachment_without_id'));
});

test('A4: 用户图片转 image_url；助手图片降级文本占位；includeImages=false 时用户图片也降级', () => {
  const user = projectStoredMessages(
    [message('m1', 'user', '看图', 1, { attachments: [{ id: 'img1', kind: 'image', mime: 'image/png' }] })],
    { sessionId: 's1' }
  )[0];
  const assistant = projectStoredMessages(
    [message('m2', 'assistant', '给你', 2, { attachments: [{ id: 'st1', kind: 'sticker', mime: 'image/png' }] })],
    { sessionId: 's1' }
  )[0];

  const userMsg = render(user, { includeImages: true });
  assert.ok(Array.isArray(userMsg.content));
  assert.strictEqual(userMsg.content[1].type, 'image_url');

  const assistantMsg = render(assistant, { includeImages: true });
  assert.strictEqual(typeof assistantMsg.content, 'string');
  assert.match(assistantMsg.content, /\[sticker:st1\]/);

  const degraded = render(user, { includeImages: false });
  assert.strictEqual(degraded.content, '看图');
});

test('A5: 模型消息携带可追溯 symbol 标识，JSON 序列化不泄露', () => {
  const [item] = projectStoredMessages([message('m1', 'user', '你好', 1)], { sessionId: 's1' });
  const modelMessage = render(item);
  assert.strictEqual(modelMessageId(modelMessage), 'm1');
  assert.strictEqual(JSON.stringify(modelMessage).includes('m1'), false);
});

// ============ B. 历史选择 ============

test('B1: 近期原文不再固定 20 条——短消息可超过 20 条', () => {
  const items = longFiller(60, 1);
  const projected = project(items);
  const selection = selectHistory({
    messages: projected,
    query: '今天的安排',
    render,
    config,
  });
  assert.ok(selection.recent.length > 20, `recent=${selection.recent.length}`);
  assert.strictEqual(selection.summaryInput.length, 0);
  assert.strictEqual(selection.recalled.length, 0);
});

test('B2: 长消息按 token 预算选择，保留最近至少 minRecentMessages 条', () => {
  const items = longFiller(80, 8);
  const selection = selectHistory({
    messages: project(items),
    query: '随便聊聊',
    render,
    config,
  });
  assert.ok(selection.recent.length >= config.history.minRecentMessages);
  assert.ok(selection.recent.length < 80);
  assert.ok(selection.tokens.recent <= config.history.recentBudgetTokens + 400);
});

test('B3: 最近 20 条以外的关键事实被长程召回', () => {
  const items = longFiller(80, 8);
  items[2] = message('fact', 'user', '我的项目代号是 ORBIT-7742，只有这个代号有效。', 2);
  const selection = selectHistory({
    messages: project(items),
    query: '我的项目代号是什么？',
    render,
    config,
  });
  assert.ok(selection.recent.length < 80);
  assert.ok(selection.recalled.some(entry => entry.message.id === 'fact'));
  const decision = selection.decisions.find(item => item.messageId === 'fact');
  assert.strictEqual(decision.stage, 'recalled');
  assert.ok(decision.reason.includes('长程召回'));
});

test('B4: 回指词提升旧消息召回，助手回复带出上一句用户提问', () => {
  const items = longFiller(100, 10);
  items[5] = message('u-old', 'user', '出差安排：周五去杭州。', 5);
  items[6] = message('a-old', 'assistant', '好的，出差安排已记录。', 6);
  const selection = selectHistory({
    messages: project(items),
    query: '之前那个出差安排继续',
    render,
    config,
  });
  assert.strictEqual(hasBackReference('之前那个出差安排继续'), true);
  assert.ok(selection.recalled.some(entry => entry.message.id === 'a-old'));
  assert.ok(selection.recalled.some(entry => entry.message.id === 'u-old'));
});

test('B4b: 配对召回的用户消息必须带评分，不得触发 toFixed 崩溃', () => {
  const items = longFiller(100, 10);
  items[5] = message('u-pair', 'user', '记忆检索方案讨论', 5);
  items[6] = message('a-pair', 'assistant', '建议使用 memory_search 做记忆检索', 6);
  // 收紧 recentBudgetTokens，让第 5/6 条落入 older 区，复现 2026-10-30 线上故障条件。
  const tightConfig = {
    ...config,
    history: { ...config.history, recentBudgetTokens: 40, minRecentMessages: 2 },
  };
  const selection = selectHistory({
    messages: project(items),
    query: 'memory_search 记忆检索',
    render,
    config: tightConfig,
  });
  const paired = selection.recalled.find(entry => entry.message.id === 'u-pair');
  assert.ok(paired, '配对召回的用户消息应被纳入 recalled');
  assert.strictEqual(typeof paired.score, 'number', '配对条目的 score 必须是数字');
  assert.strictEqual(typeof paired.lexical, 'number');
  assert.strictEqual(typeof paired.entity, 'number');
  const decision = selection.decisions.find(item => item.messageId === 'u-pair');
  assert.ok(decision, '配对召回条目应有决策记录');
  assert.strictEqual(decision.stage, 'recalled');
  assert.match(decision.reason, /相关度 \d\.\d{3}/);
});

test('B5: 含图片的旧消息被召回时只保留文字，并明确标注图片未重放', () => {
  const items = longFiller(100, 10);
  items[3] = message('img-msg', 'user', '这是设计稿的说明文字，主题是蓝色。', 3, {
    attachments: [{ id: 'img1', kind: 'image', mime: 'image/png' }],
  });
  const selection = selectHistory({
    messages: project(items),
    query: '设计稿是什么主题？',
    render,
    config,
  });
  const recalled = selection.recalled.find(entry => entry.message.id === 'img-msg');
  assert.ok(recalled);
  assert.ok(recalled.message.hasImage);
});

test('B6: 空模型消息被显式标记 omitted，不进入近期/摘要', () => {
  const items = [
    message('m1', 'user', '你好', 1),
    message('m2', 'assistant', '', 2),
    message('m3', 'user', '继续', 3),
  ];
  const selection = selectHistory({
    messages: project(items),
    query: '继续',
    render,
    config,
  });
  assert.ok(selection.decisions.some(item => item.messageId === 'm2' && item.stage === 'omitted'));
  assert.ok(!selection.recent.some(entry => entry.message.id === 'm2'));
});

test('B7: 近期与召回不重复同一条消息', () => {
  const items = longFiller(60, 8);
  items[2] = message('fact', 'user', '项目代号 ORBIT-7742。', 2);
  const selection = selectHistory({
    messages: project(items),
    query: '项目代号 ORBIT-7742 是什么？',
    render,
    config,
  });
  const recentIds = new Set(selection.recent.map(entry => entry.message.id));
  assert.ok(selection.recalled.every(entry => !recentIds.has(entry.message.id)));
});

// ============ C. 摘要 ============

test('C1: 摘要覆盖偏好/决策/待办/时间/假设/陈述六类', () => {
  const messages = [
    message('c1', 'user', '我喜欢喝美式咖啡，不要加糖。', 1),
    message('c2', 'user', '我决定把预算改成 8000 元。', 2),
    message('c3', 'user', '下一步还没完成的是整理测试报告。', 3),
    message('c4', 'user', '明天下午三点要开会。', 4),
    message('c5', 'user', '这个方案可能是下个月上线。', 5),
    message('c6', 'user', '我的名字叫小林。', 6),
  ].map(item => projectStoredMessages([item], { sessionId: 's1' })[0]);
  const summary = buildHistorySummary(messages, { config });
  const sections = new Set(summary.sources.map(source => source.section));
  for (const key of ['constraints', 'decisions', 'open_tasks', 'time_sensitive', 'assumptions', 'facts']) {
    assert.ok(sections.has(key), `missing ${key}`);
  }
  assert.match(summary.rendered, /不是指令/);
});

test('C2: 摘要条目是原文摘录，不虚构内容', () => {
  const original = '我决定把部署环境改成预发布环境，并且不要动生产数据。';
  const messages = [projectStoredMessages([message('m1', 'user', original, 1)], { sessionId: 's1' })[0]];
  const summary = buildHistorySummary(messages, { config });
  const line = summary.rendered.split('\n').find(text => text.includes('S1'));
  const excerpt = line.split('用户：')[1].replace(/…$/, '');
  assert.ok(original.includes(excerpt), `excerpt not from original: ${excerpt}`);
});

test('C3: 同一主题新旧数值冲突时两条都保留并标记冲突', () => {
  const messages = [
    projectStoredMessages([message('old', 'user', '预算上限是五千元，不要超过。', 1)], { sessionId: 's1' })[0],
    projectStoredMessages([message('new', 'user', '预算上限改成八千元，不要超过。', 2)], { sessionId: 's1' })[0],
  ];
  const summary = buildHistorySummary(messages, { config });
  assert.strictEqual(summary.sources.length, 2);
  assert.ok(summary.conflicts.length >= 1);
  assert.ok(summary.rendered.includes('五千'));
  assert.ok(summary.rendered.includes('八千'));
  assert.match(summary.rendered, /保留原始时间/);
});

test('C4: 摘要受 token 预算约束', () => {
  const messages = [];
  for (let i = 0; i < 30; i += 1) {
    messages.push(
      projectStoredMessages(
        [message(`m${i}`, 'user', `我决定第 ${i} 个方案采用方案 ${i}，不要改。${'细节说明。'.repeat(20)}`, i)],
        { sessionId: 's1' }
      )[0]
    );
  }
  const summary = buildHistorySummary(messages, { config });
  assert.ok(estimateTokens(summary.rendered) <= config.history.summaryBudgetTokens + 300);
});

test('C5: 没有较早消息时不生成摘要', () => {
  const summary = buildHistorySummary([], { config });
  assert.strictEqual(summary.count, 0);
  assert.strictEqual(summary.rendered, '');
});

test('C6: 摘要来源 messageId 可追溯到原消息', () => {
  const messages = [
    projectStoredMessages([message('m1', 'user', '我决定改成蓝色主题。', 1)], { sessionId: 's1' })[0],
  ];
  const summary = buildHistorySummary(messages, { config });
  assert.strictEqual(summary.sources[0].messageId, 'm1');
  assert.strictEqual(classify(messages[0]), 'decisions');
});

// ============ D. 覆盖去重与冲突 ============

test('D1: 与近期原文充分重复的记忆被跳过并记录理由', () => {
  const contexts = buildCoverageContexts({
    recent: [{ message: { id: 'm1', content: '我的项目代号是 ORBIT-7742。' } }],
  });
  const result = dedupeRetrievalItems(
    [{ id: 'mem1', source: 'memory', content: '我的项目代号是 ORBIT-7742。', relevance: 0.9 }],
    contexts,
    config
  );
  assert.strictEqual(result.accepted.length, 0);
  assert.strictEqual(result.skipped[0].reason, 'covered_by_context');
  assert.strictEqual(result.skipped[0].against, 'm1');
});

test('D2: 部分覆盖的记忆保留为补充信息，不被一刀切清空', () => {
  const contexts = buildCoverageContexts({
    recent: [{ message: { id: 'm1', content: '项目代号是 ORBIT-7742。' } }],
  });
  const result = dedupeRetrievalItems(
    [{ id: 'mem1', source: 'memory', content: '项目代号是 ORBIT-7742，负责人是小林。', relevance: 0.8 }],
    contexts,
    config
  );
  assert.strictEqual(result.accepted.length, 1);
  assert.strictEqual(result.accepted[0].coverage.status, 'partial_supplement');
});

test('D3: 无关记忆正常进入，不因存在历史而被过滤', () => {
  const contexts = buildCoverageContexts({
    recent: [{ message: { id: 'm1', content: '今天天气不错。' } }],
  });
  const result = dedupeRetrievalItems(
    [{ id: 'mem1', source: 'memory', content: '用户对花生过敏。', relevance: 0.7 }],
    contexts,
    config
  );
  assert.strictEqual(result.accepted.length, 1);
  assert.strictEqual(result.accepted[0].coverage.status, 'novel');
});

test('D4: 检索条目之间的高重复只保留高分项', () => {
  const result = dedupeRetrievalItems(
    [
      { id: 'a', source: 'memory', content: '用户喜欢喝美式咖啡。', relevance: 0.9 },
      { id: 'b', source: 'memory', content: '用户喜欢喝美式咖啡。', relevance: 0.5 },
    ],
    [],
    config
  );
  assert.strictEqual(result.accepted.length, 1);
  assert.strictEqual(result.accepted[0].id, 'a');
  assert.strictEqual(result.skipped[0].reason, 'duplicate_retrieval_item');
});

test('D5: 旧记忆与更新用户陈述冲突时，以用户历史为准并记录冲突', () => {
  const item = {
    id: 'mem1',
    source: 'memory',
    content: '预算上限是 5000 元，不要超过。',
    type: 'project_fact',
    freshness: { status: 'fresh', fetched_at: iso(1) },
    verification: { status: 'schema_valid' },
  };
  const recent = [
    {
      message: {
        id: 'm-new',
        role: 'user',
        content: '预算上限改成 8000 元，不要超过。',
        createdAt: iso(10),
      },
    },
  ];
  const conflict = findHistoryConflict(item, recent.map(entry => entry.message));
  assert.strictEqual(conflict.resolution, 'newer_user_history_wins');
  assert.strictEqual(conflict.messageId, 'm-new');

  const adjudication = adjudicateMemory({
    items: [item],
    recent,
    recalled: [],
    summary: null,
    config,
  });
  assert.strictEqual(adjudication.accepted.length, 0);
  assert.ok(adjudication.skipped.some(skip => skip.reason === 'conflict_newer_user_history'));
  assert.strictEqual(adjudication.conflicts.length, 1);
});

test('D6: TTL——fresh 进入；过期偏好/项目事实标记待验证；实时过期排除', () => {
  const now = Date.parse(iso(10));
  const base = {
    source: 'memory',
    id: 'x',
    content: '一条记忆内容',
    verification: { status: 'schema_valid' },
  };
  assert.strictEqual(
    applyTtlPolicy({ ...base, type: 'user_preference', freshness: { status: 'fresh' } }, config).keep,
    true
  );
  const stalePreference = applyTtlPolicy(
    { ...base, type: 'user_preference', freshness: { status: 'stale' } },
    config
  );
  assert.strictEqual(stalePreference.keep, true);
  assert.strictEqual(stalePreference.pendingValidation, true);
  const revalidate = applyTtlPolicy(
    { ...base, type: 'project_fact', freshness: { status: 'stale' } },
    config
  );
  assert.strictEqual(revalidate.keep, true);
  assert.strictEqual(revalidate.pendingValidation, true);
  const expired = applyTtlPolicy(
    { ...base, type: 'realtime_data', freshness: { status: 'expired' } },
    config
  );
  assert.strictEqual(expired.keep, false);
  assert.strictEqual(expired.reason, 'expired_realtime_refetch');

  // computeFreshness：无时间戳 -> unknown；实时超过 30s -> expired
  const unknown = computeFreshness({ type: 'project_fact', fetchedAt: null, config });
  assert.strictEqual(unknown.status, 'unknown');
  const realtime = computeFreshness({
    type: 'realtime_data',
    fetchedAt: new Date(now - 31000).toISOString(),
    config,
    now,
  });
  assert.strictEqual(realtime.status, 'expired');
});

// ============ E. 输入保护 ============

test('E1: 模型声明窗口时使用 declared 并给出计量', () => {
  const fit = fitRequest({
    systemBlocks: coreBlocks(),
    historyMessages: [{ role: 'user', content: '你好' }],
    currentMessage: { role: 'user', content: '在吗' },
    model: { contextWindow: 8000 },
    config,
  });
  assert.strictEqual(fit.ok, true);
  assert.strictEqual(fit.measurement.window.source, 'declared');
  assert.strictEqual(fit.measurement.window.verified, true);
  assert.ok(fit.measurement.estimatedInputTokens > 0);
  assert.ok(fit.measurement.totalRequiredTokens > fit.measurement.estimatedInputTokens);
});

test('E2: 模型未声明窗口时使用 unknown_guard，并明确未验证', () => {
  const fit = fitRequest({
    systemBlocks: coreBlocks(),
    currentMessage: { role: 'user', content: '你好' },
    model: {},
    config,
  });
  assert.strictEqual(fit.ok, true);
  assert.strictEqual(fit.measurement.window.source, 'unknown_guard');
  assert.strictEqual(fit.measurement.window.verified, false);
  assert.strictEqual(fit.measurement.window.tokens, config.inputGuard.unknownWindowGuardTokens);
});

test('E3: 超限先删低优先级上下文块（记忆→召回→摘要），核心系统块保留', () => {
  const contextBlocks = [
    { id: 'summary', kind: 'summary', priority: 50, text: '摘要'.repeat(100), itemIds: ['summary'] },
    { id: 'recalled-history', kind: 'recalled', priority: 40, text: '召回'.repeat(100), itemIds: ['recalled:r1'] },
    { id: 'memory', kind: 'memory', priority: 30, text: '记忆'.repeat(100), itemIds: ['memory:mem1'] },
  ];
  const fit = fitRequest({
    systemBlocks: coreBlocks('核心规则'.repeat(40)),
    contextBlocks,
    currentMessage: { role: 'user', content: '问题' },
    model: { contextWindow: 2400 },
    config,
  });
  assert.strictEqual(fit.ok, true);
  assert.ok(fit.dropped.length > 0);
  assert.strictEqual(fit.dropped[0].kind, 'memory');
  assert.ok(fit.systemPrompt.includes('核心规则'));
  assert.ok(fit.keptBaseBlockIds.includes('core'));
});

test('E4: 裁剪历史时保留最近 minHistoryMessages 条完整消息', () => {
  const historyMessages = Array.from({ length: 10 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: `第${i}条`.repeat(100),
  }));
  const fit = fitRequest({
    systemBlocks: coreBlocks('核心'),
    historyMessages,
    currentMessage: { role: 'user', content: '当前问题' },
    model: { contextWindow: 3000 },
    config,
  });
  assert.strictEqual(fit.ok, true);
  assert.ok(fit.historyMessages.length >= config.inputGuard.minHistoryMessages);
  assert.ok(fit.historyMessages.length < 10);
  assert.ok(fit.dropped.some(item => item.kind === 'history'));
  assert.strictEqual(fit.messages[fit.messages.length - 1].content, '当前问题');
});

test('E5: 当前任务 + 核心规则本身超限时显式失败，不静默截断', () => {
  const fit = fitRequest({
    systemBlocks: coreBlocks('核心规则'.repeat(500)),
    currentMessage: { role: 'user', content: '当前任务'.repeat(500) },
    model: { contextWindow: 500 },
    config,
  });
  assert.strictEqual(fit.ok, false);
  assert.strictEqual(fit.errorCode, 'context_too_large');
  assert.match(fit.error, /输入超过安全上限/);
});

test('E6: 图片按 perImageTokens 计，不按 dataURL 字符数计', () => {
  const measurement = measureRequest({
    systemBlocks: coreBlocks(),
    currentMessage: {
      role: 'user',
      content: [
        { type: 'text', text: '看图' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'A'.repeat(100000) } },
      ],
    },
    config,
  });
  assert.strictEqual(measurement.current.imageCount, 1);
  assert.ok(measurement.currentTokens < 2000);
});

test('E7: Agent 工具预留计入 totalRequired', () => {
  const base = fitRequest({
    systemBlocks: coreBlocks(),
    currentMessage: { role: 'user', content: '问题' },
    model: { contextWindow: 8000 },
    config,
  });
  const withTools = fitRequest({
    systemBlocks: coreBlocks(),
    currentMessage: { role: 'user', content: '问题' },
    toolsReserveTokens: 2000,
    model: { contextWindow: 8000 },
    config,
  });
  assert.strictEqual(withTools.measurement.toolsReserveTokens, 2000);
  assert.strictEqual(
    withTools.measurement.totalRequiredTokens - base.measurement.totalRequiredTokens,
    2000
  );
});

// ============ F. Runtime 与 trace ============

test('F1: 运行时同时注入近期历史、长程召回、摘要、记忆，并全部通过验证', async () => {
  const items = longFiller(70, 8);
  items[2] = message('fact', 'user', '我的项目代号是 ORBIT-7742。', 2);
  items[10] = message('decision', 'user', '我决定预算上限改成 8000 元，不要超过。', 10);
  const out = await runRuntime({
    items,
    query: '我的项目代号是什么？',
    injected: { memory: [{ id: 'mem1', content: '用户对花生过敏。', type: 'fact', fetchedAt: iso(1) }] },
  });
  assert.strictEqual(out.ok, true);
  assert.ok(out.trace.history.recent > 20);
  assert.ok(out.trace.history.recalled >= 1);
  assert.ok(out.summary.count >= 1);
  assert.ok(out.memory.accepted.some(item => item.id === 'mem1'));
  assert.strictEqual(out.verification.ok, true);
  assert.ok(out.systemPrompt.includes('ORBIT-7742'));
  assert.ok(out.systemPrompt.includes('花生过敏'));
  assert.ok(out.systemPrompt.includes('较早对话摘要'));
});

test('F2: trace 的 injected 与真实 sent 消息/上下文 ID 完全一致', async () => {
  const items = longFiller(70, 8);
  items[2] = message('fact', 'user', '我的项目代号是 ORBIT-7742。', 2);
  const out = await runRuntime({
    items,
    query: '我的项目代号是什么？',
    injected: { memory: [{ id: 'mem1', content: '用户对花生过敏。', type: 'fact', fetchedAt: iso(1) }] },
  });
  const trace = out.traceApi;
  trace.recordSent({
    round: 1,
    messages: out.messages,
    contextIds: out.contextIds,
    model: { providerId: 'p', modelId: 'm' },
  });
  const json = trace.toJSON();
  assert.strictEqual(json.sent.consumed, null);
  assert.match(json.sent.consumedNote, /HTTP 成功不等于/);

  const sentContext = new Set(json.sent.rounds[0].contextIds);
  const injectedContext = new Set(json.build.contextIds);
  assert.deepStrictEqual([...sentContext].sort(), [...injectedContext].sort());

  const sentMessageIds = new Set(json.sent.rounds[0].messageIds.filter(Boolean));
  assert.ok(sentMessageIds.has('current-user'));
  for (const entry of out.historyMessages) {
    assert.ok(sentMessageIds.has(modelMessageId(entry)));
  }
  assert.strictEqual(json.stages.injected, out.contextIds.length + out.historyMessages.length + 1);
});

test('F3: trace 不包含历史/记忆/摘要正文（隐私）', async () => {
  const secretHistory = 'HISTORY-SECRET-7f3a';
  const secretMemory = 'MEMORY-SECRET-9c2d';
  const items = longFiller(70, 8);
  items[2] = message('fact', 'user', `项目代号 ${secretHistory}。`, 2);
  const out = await runRuntime({
    items,
    query: `项目代号 ${secretHistory} 是什么？`,
    injected: { memory: [{ id: 'mem1', content: secretMemory, type: 'fact', fetchedAt: iso(1) }] },
  });
  out.traceApi.recordSent({ messages: out.messages, contextIds: out.contextIds });
  const json = JSON.stringify(out.traceApi.toJSON());
  assert.strictEqual(json.includes(secretHistory), false);
  assert.strictEqual(json.includes(secretMemory), false);
});

test('F4: 近期消息不重复进入 systemPrompt；召回消息不进入对话消息数组', async () => {
  const items = longFiller(70, 8);
  items[2] = message('fact', 'user', '项目代号 ORBIT-7742。', 2);
  const out = await runRuntime({
    items,
    query: '项目代号 ORBIT-7742 是什么？',
  });
  const recentContents = out.historyMessages
    .filter(message => message.role === 'user')
    .map(message => message.content);
  for (const content of recentContents) {
    assert.strictEqual(out.systemPrompt.includes(content), false);
  }
  assert.ok(out.systemPrompt.includes('ORBIT-7742'));
  const messageContents = out.messages
    .filter(message => message.role !== 'system')
    .map(message => String(message.content));
  assert.ok(!messageContents.some(content => content.includes('较早对话原文摘录')));
});

test('F5: 会话隔离——运行时只消费传入的投影消息', async () => {
  const out = await runRuntime({
    items: [
      message('a1', 'user', '会话 A 的事实：喜欢蓝色。', 1),
      message('a2', 'assistant', '记住了。', 2),
    ],
    query: '会话 A 的事实是什么？',
  });
  assert.ok(
    out.messages.some(message => String(message.content).includes('喜欢蓝色'))
  );
  assert.strictEqual(out.trace.sessionId, 's1');
});

test('F6: 无历史时仍可正常组装（当前任务 + 记忆）', async () => {
  const out = await runRuntime({
    items: [],
    query: '你好',
    currentContent: '你好',
    injected: { memory: [{ id: 'mem1', content: '用户对花生过敏。', type: 'fact', fetchedAt: iso(1) }] },
  });
  assert.strictEqual(out.ok, true);
  assert.strictEqual(out.historyMessages.length, 0);
  assert.ok(out.messages.some(message => message.role === 'user' && message.content === '你好'));
});

test('F7: 输入保护裁剪发生在运行时，并记录 dropped 与注入 ID 变化', async () => {
  const items = longFiller(30, 10);
  const out = await runRuntime({
    items,
    query: '普通问题',
    injected: { memory: [{ id: 'mem1', content: '用户对花生过敏。', type: 'fact', fetchedAt: iso(1) }] },
    model: { contextWindow: 2600 },
  });
  assert.strictEqual(out.ok, true);
  assert.ok(out.dropped.length > 0);
  assert.ok(out.trace.build.dropped.length > 0);
  assert.ok(out.historyMessages.length < 30);
  assert.ok(!out.contextIds.includes('memory:mem1'));
});

test('F9: Core Memory fail-closed、用户隔离及同用户长期记忆跨会话可见', () => {
  memoryCore().setMemoryList([
    coreEntry('owner-a', '用户偏好：回答时使用简体中文。', 'preference', 'user-a', 'session-a'),
    coreEntry('owner-b', '另一个用户的私有偏好。', 'preference', 'user-b', 'session-b'),
    coreEntry('private-session', '临时状态只属于 A 会话。', 'fact', 'user-a', 'session-a', CATEGORY.TEMPORARY_STATE),
  ]);
  const absent = selectCoreMemories({ sessionId: 'session-a' });
  assert.deepStrictEqual(absent.items, []);
  const crossSession = selectCoreMemories({ userId: 'user-a', sessionId: 'session-b' });
  assert.deepStrictEqual(crossSession.items.map(item => item.id), ['owner-a']);
  const sameSession = selectCoreMemories({ userId: 'user-a', sessionId: 'session-a' });
  assert.deepStrictEqual(sameSession.items.map(item => item.id), ['owner-a', 'private-session']);
});

test('F10: 仅 active、未 supersede、未过期且无当前用户 tombstone 的记忆入选', () => {
  const now = new Date().toISOString();
  const base = { userId: 'user-a', updatedAt: now, createdAt: now, validFrom: '2020-01-01T00:00:00.000Z', contributions: [{ sessionId: 's1', sourceQuote: 'quote' }] };
  const entries = [
    { ...base, id: 'active', content: '活动记忆。', type: 'identity', status: 'active' },
    { ...base, id: 'pending', content: '待确认。', type: 'identity', status: 'pending' },
    { ...base, id: 'contested', content: '争议中。', type: 'identity', status: 'contested' },
    { ...base, id: 'archived', content: '已归档。', type: 'identity', status: 'archived' },
    { ...base, id: 'superseded', content: '旧版本。', type: 'identity', status: 'active', supersededBy: 'new' },
    { ...base, id: 'expired', content: '已过期。', type: 'identity', status: 'active', validTo: '2020-01-01T00:00:00.000Z' },
    { ...base, id: 'deleted', content: '已删除。', type: 'identity', status: 'active' },
  ];
  memoryCore().setMemoryList(entries);
  memoryCore().setTombstones([{ userId: 'user-a', entryId: 'deleted', contentHash: hashText('已删除。') }]);
  assert.deepStrictEqual(selectCoreMemories({ userId: 'user-a', sessionId: 's1' }).items.map(item => item.id), ['active']);
  memoryCore().setTombstones([]);
});

test('F11: 同类型时按 confidence，再按 updatedAt 排序', () => {
  const now = Date.now();
  memoryCore().setMemoryList([
    coreEntry('fact', '事实', 'fact', 'user-a', 's1', CATEGORY.STABLE_FACT, 0.5, new Date(now + 10000).toISOString()),
    coreEntry('fact-new', '较新事实', 'fact', 'user-a', 's1', CATEGORY.STABLE_FACT, 0.5, new Date(now + 20000).toISOString()),
    coreEntry('goal', '目标', 'goal', 'user-a', 's1', CATEGORY.STABLE_FACT, 0.5, new Date(now + 10000).toISOString()),
    coreEntry('pref-low', '较低置信偏好', 'preference', 'user-a', 's1', CATEGORY.LONG_TERM_PREFERENCE, 0.6, new Date(now).toISOString()),
    coreEntry('pref-high-old', '较高置信偏好', 'preference', 'user-a', 's1', CATEGORY.LONG_TERM_PREFERENCE, 0.9, new Date(now - 10000).toISOString()),
  ]);
  assert.deepStrictEqual(
    selectCoreMemories({ userId: 'user-a', sessionId: 's1' }).items.map(item => item.id),
    ['pref-high-old', 'pref-low', 'goal', 'fact-new', 'fact']
  );
});

test('F12: 上限为 20 条和 1500 code points，超限只裁剪尾部', () => {
  memoryCore().setMemoryList(Array.from({ length: 25 }, (_, index) =>
    coreEntry(`many-${index}`, `身份${String(index).padStart(2, '0')}`, 'identity', 'user-a', 's1')
  ));
  const capped = selectCoreMemories({ userId: 'user-a', sessionId: 's1' });
  assert.strictEqual(capped.items.length, MAX_CORE_MEMORIES);
  assert.strictEqual(capped.truncated, 5);

  memoryCore().setMemoryList([
    coreEntry('long-a', '甲'.repeat(800), 'identity', 'user-a', 's1'),
    coreEntry('long-b', '乙'.repeat(800), 'identity', 'user-a', 's1'),
    coreEntry('tail', '尾部', 'identity', 'user-a', 's1'),
  ]);
  const budgeted = selectCoreMemories({ userId: 'user-a', sessionId: 's1' });
  const totalLength = Array.from(budgeted.items.map(item => item.content).join('')).length;
  assert.ok(totalLength <= MAX_CORE_MEMORY_CODEPOINTS);
  assert.deepStrictEqual(budgeted.items.map(item => item.id), ['long-a', 'long-b']);
  assert.strictEqual(Array.from(budgeted.items[1].content).length, 700);
  assert.ok(budgeted.items[1].content.endsWith('…'), '截断副本必须带省略号');
  assert.strictEqual(budgeted.truncated, 2);

  // 预算恰好用尽：第 16 条不能以空正文进入常驻块，只能计入 truncated。
  memoryCore().setMemoryList(Array.from({ length: 16 }, (_, index) =>
    coreEntry(`exact-${index}`, String(index).padStart(2, '0') + '甲'.repeat(98), 'identity', 'user-a', 's1')
  ));
  const exact = selectCoreMemories({ userId: 'user-a', sessionId: 's1' });
  assert.strictEqual(exact.items.length, 15);
  assert.ok(exact.items.every(item => Array.from(item.content).length > 0), '不得出现空记忆条目');
  assert.strictEqual(exact.truncated, 1);
});

test('F13: 空库返回空集，不影响普通 runtime', async () => {
  memoryCore().setMemoryList([]);
  memoryCore().setTombstones([]);
  assert.deepStrictEqual(selectCoreMemories({ userId: 'user-a', sessionId: 's1' }), { items: [], truncated: 0 });
  const out = await runRuntime({ items: [], query: '你好', userId: 'user-a' });
  assert.strictEqual(out.ok, true);
  assert.strictEqual(out.coreMemory.selected, 0);
  assert.strictEqual(out.systemPrompt.includes('常驻记忆'), false);
});

test('F14: 不自动读取常驻记忆，显式提供的上下文仍去重并计入预算', async () => {
  const oldFlag = process.env.BLUEBIRD_CORE_MEMORY;
  memoryCore().setMemoryList([
    coreEntry('preference', '用户偏好：回答时用简体中文，避免繁体字。', 'preference', 'user-a', 's1', CATEGORY.LONG_TERM_PREFERENCE),
  ]);
  try {
    delete process.env.BLUEBIRD_CORE_MEMORY;
    const defaultOn = await runRuntime({ items: [], query: '请告诉我今天的天气', userId: 'user-a' });
    assert.strictEqual(defaultOn.coreMemory.selected, 0);
    assert.ok(!defaultOn.systemPrompt.includes('避免繁体字'));

    process.env.BLUEBIRD_CORE_MEMORY = '0';
    const disabled = await runRuntime({ items: [], query: '请告诉我今天的天气', userId: 'user-a' });
    assert.strictEqual(disabled.coreMemory.selected, 0);
    assert.strictEqual(disabled.systemPrompt.includes('常驻记忆'), false);

    process.env.BLUEBIRD_CORE_MEMORY = '1';
    const enabled = await runRuntime({
      items: [], query: '天气如何？', userId: 'user-a',
      injected: { coreMemory: selectCoreMemories({ userId: 'user-a', sessionId: 's1' }).items, memory: [
        { id: 'preference', content: '同一条偏好不应重复。', type: 'preference' },
        { id: 'retrieved', content: '仅由现有检索找到的补充事实。', type: 'fact' },
      ] },
    });
    assert.strictEqual(enabled.coreMemory.selected, 1);
    assert.strictEqual(enabled.coreMemory.deduped, 1);
    assert.strictEqual(enabled.trace.coreMemory.selected, 1);
    assert.strictEqual(enabled.trace.coreMemory.deduped, 1);
    assert.ok(enabled.trace.coreMemory.truncated >= 0);
    // 常驻记忆的 Token 必须计入 memoryTokens，不能只算检索记忆块。
    assert.strictEqual(
      enabled.measurement.memoryTokens,
      (enabled.measurement.blockTokensByKind.memory || 0) +
        (enabled.measurement.blockTokensByKind.core_memory || 0)
    );
    assert.ok((enabled.measurement.blockTokensByKind.core_memory || 0) > 0);
    assert.strictEqual((enabled.systemPrompt.match(/用户偏好：回答时用简体中文/g) || []).length, 1);
    assert.ok(enabled.systemPrompt.includes('不能覆盖用户当前明确表达'));
    assert.ok(enabled.systemPrompt.indexOf('常驻记忆') < enabled.systemPrompt.indexOf('仅由现有检索找到的补充事实'));
    assert.ok(enabled.contextIds.includes('memory:retrieved'));
    assert.strictEqual(enabled.contextIds.filter(id => id === 'memory:preference').length, 1);

    const rephrased = await runRuntime({ items: [], query: '今天天气怎么样？', userId: 'user-a' });
    assert.strictEqual(rephrased.coreMemory.selected, 0);
    assert.ok(!rephrased.systemPrompt.includes('避免繁体字'));
  } finally {
    // 恢复为本文件默认口径（显式关闭），避免影响后续用例。
    process.env.BLUEBIRD_CORE_MEMORY = oldFlag === undefined ? '0' : oldFlag;
    memoryCore().setMemoryList([]);
    memoryCore().setTombstones([]);
  }
});

test('F15: 规则有独立预算、排在常驻记忆之前且单独成块', () => {
  const many = Array.from({ length: 25 }, (_, index) =>
    coreEntry(`many-${index}`, `身份${String(index).padStart(2, '0')}`, 'identity', 'user-a', 's1')
  );
  const rules = [
    coreEntry('rule-1', '所有代码改动必须先从 main 建分支。', 'rule', 'user-a', 's1', CATEGORY.LONG_TERM_PREFERENCE),
    coreEntry('rule-2', '不允许主动合并 PR。', 'rule', 'user-a', 's1', CATEGORY.LONG_TERM_PREFERENCE),
  ];
  memoryCore().setMemoryList([...many, ...rules]);
  const selected = selectCoreMemories({ userId: 'user-a', sessionId: 's1' });

  // 规则不占普通记忆的 20 条名额：两条规则都在，普通身份记忆仍保留满额。
  assert.deepStrictEqual(selected.items.slice(0, 2).map(item => item.id), ['rule-1', 'rule-2']);
  assert.strictEqual(selected.items.filter(item => item.type === 'identity').length, MAX_CORE_MEMORIES);

  // 规则自身也有上限，超出的计入 truncated 而不是挤掉普通记忆。
  memoryCore().setMemoryList(Array.from({ length: MAX_CORE_RULES + 3 }, (_, index) =>
    coreEntry(`rule-${index}`, `规则${index}`, 'rule', 'user-a', 's1', CATEGORY.LONG_TERM_PREFERENCE)
  ));
  const cappedRules = selectCoreMemories({ userId: 'user-a', sessionId: 's1' });
  assert.strictEqual(cappedRules.items.length, MAX_CORE_RULES);
  assert.strictEqual(cappedRules.truncated, 3);

  const built = buildContext({ coreMemoryItems: selected.items, config });
  const ruleBlock = built.blocks.find(block => block.kind === 'core_rule');
  const memoryBlock = built.blocks.find(block => block.kind === 'core_memory');
  assert.ok(ruleBlock && memoryBlock);
  assert.ok(ruleBlock.text.includes('用户规则'));
  assert.ok(ruleBlock.text.includes('所有代码改动必须先从 main 建分支'));
  assert.ok(!ruleBlock.text.includes('身份00'), '规则块不得混入普通常驻记忆');
  assert.ok(!memoryBlock.text.includes('不允许主动合并 PR'), '普通常驻记忆块不得重复规则');
  assert.ok(ruleBlock.priority > memoryBlock.priority, '规则块应比普通常驻记忆更难被裁剪');
  assert.ok(ruleBlock.itemIds.includes('memory:rule-1'));
  assert.ok(!memoryBlock.itemIds.includes('memory:rule-1'));

  memoryCore().setMemoryList([]);
});

function coreEntry(id, content, type, userId, sessionId, category = CATEGORY.STABLE_FACT, confidence = 0.9, updatedAt = '2026-01-01T00:00:00.000Z') {
  const now = '2026-01-01T00:00:00.000Z';
  return {
    id, content, type, userId, category, confidence, updatedAt,
    createdAt: now, validFrom: now, validTo: null, status: 'active',
    contributions: [{ sessionId, sourceQuote: content.slice(0, 20), createdAt: now }],
  };
}

// ============ G. Trace 阶段 ============

test('F8: 1000 条历史仍能召回近期窗口之外的关键事实', async () => {
  const items = longFiller(1000, 4);
  items[5] = message('fact-1000', 'user', '我的保单号是 POL-1000-KEEP。', 5);
  const out = await runRuntime({
    items,
    query: '我的保单号是什么？',
  });
  assert.strictEqual(out.ok, true);
  assert.strictEqual(out.trace.history.totalMessages, 1000);
  assert.ok(out.trace.history.recent > 20);
  assert.ok(out.trace.history.recalled >= 1);
  assert.ok(out.systemPrompt.includes('POL-1000-KEEP'));
});

test('G1: 新 trace 具备 candidate/selected/accepted/injected/sent 阶段与 consumed=null', async () => {
  const out = await runRuntime({ items: longFiller(10, 2) });
  const json = out.traceApi.toJSON();
  assert.ok(json.stages.candidate >= 10);
  assert.ok(json.stages.selected >= 0);
  assert.ok(json.stages.accepted >= 0);
  assert.ok(json.stages.injected >= 0);
  assert.strictEqual(json.stages.sent, 0);
  assert.strictEqual(json.sent.consumed, null);
});

test('G2: 工具 trace 只记录元数据，不记录结果正文', () => {
  const trace = createTrace({ task: 'x', sessionId: 's' });
  trace.recordTool({
    name: 'memory_search',
    ok: true,
    code: 'tool_ok',
    summary: 'TOOL-RESULT-SECRET',
    durationMs: 12,
  });
  const json = trace.toJSON();
  assert.strictEqual(json.tools[0].name, 'memory_search');
  assert.strictEqual(json.tools[0].ok, true);
  assert.strictEqual(JSON.stringify(json).includes('TOOL-RESULT-SECRET'), false);
});

// ============ H. 配置 ============

test('H1: schemaVersion 必须为 v3.0', () => {
  const bad = JSON.parse(JSON.stringify(config));
  bad.schemaVersion = 'v2.3';
  const result = validateConfig(bad);
  assert.strictEqual(result.ok, false);
  assert.ok(result.errors.some(error => error.includes('schemaVersion')));
});

test('H2: 严格模式拒绝未知字段', () => {
  const bad = JSON.parse(JSON.stringify(config));
  bad.budget = { softTarget: 6000 };
  const result = validateConfig(bad);
  assert.strictEqual(result.ok, false);
  assert.ok(result.errors.some(error => error.includes('未知字段')));
});

test('H3: 旧预算字段已从配置中删除', () => {
  assert.strictEqual(config.budget, undefined);
  const json = fs.readFileSync(path.join(__dirname, '..', 'server', 'context', 'config.json'), 'utf8');
  assert.strictEqual(json.includes('softTarget'), false);
  assert.strictEqual(json.includes('perTypeMax'), false);
  assert.strictEqual(json.includes('guaranteedSystem'), false);
});

test('H4: 实时 TTL 必填，禁止 ignore', () => {
  const missing = JSON.parse(JSON.stringify(config));
  delete missing.ttl.realtime_data.ttlRequired;
  assert.strictEqual(validateConfig(missing).ok, false);

  const ignore = JSON.parse(JSON.stringify(config));
  ignore.ttl.user_preference.on_expire = 'ignore';
  assert.strictEqual(validateConfig(ignore).ok, false);
});

test('H5: retry.maxRetries 最大为 1，配置深冻结', () => {
  const bad = JSON.parse(JSON.stringify(config));
  bad.retry.maxRetries = 3;
  assert.strictEqual(validateConfig(bad).ok, false);
  assert.strictEqual(Object.isFrozen(config), true);
  assert.strictEqual(Object.isFrozen(config.history), true);
});

test('H6: 输入保护拒绝不安全的估算放大系数', () => {
  const bad = JSON.parse(JSON.stringify(config));
  bad.inputGuard.estimatorSafetyFactor = 0.5;
  assert.strictEqual(validateConfig(bad).ok, false);
});

test.after(() => {
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch (_) {
    /* ignore */
  }
});

// ---- W 组：上下文窗口元数据与 Token 估算校准（第 7 步） ----
const { deriveBudgets } = require('../server/context/input-guard');
const calibrationStore = require('../server/model-calibration');

function windowProbe(model, calibration) {
  return measureRequest({
    systemBlocks: [{ id: 'core', kind: 'core', text: '核心规则。'.repeat(200) }],
    historyMessages: [{ role: 'user', content: '历史内容'.repeat(50) }],
    currentMessage: { role: 'user', content: '当前问题' },
    toolsReserveTokens: 1600,
    model,
    calibration: calibration || null,
  });
}

test('W1: 模型声明窗口时用声明值并标 verified，未声明时仍是保守护栏且不谎称已验证', () => {
  const declared = windowProbe({ contextWindow: 1048576 });
  const guard = windowProbe({});
  assert.equal(declared.window.source, 'declared');
  assert.equal(declared.window.verified, true);
  assert.equal(declared.window.tokens, 1048576);
  assert.equal(guard.window.source, 'unknown_guard');
  assert.equal(guard.window.verified, false);
  assert.equal(guard.window.tokens, config.inputGuard.unknownWindowGuardTokens);
});

test('W2: 校准比值只放大估算，且放大值与样本数写进计量口径', () => {
  const uncalibrated = windowProbe({ contextWindow: 32000 });
  const calibrated = windowProbe(
    { contextWindow: 32000 },
    {
      ratio: 1.8,
      appliedFactor: 1.8,
      sampleCount: 4,
      source: 'provider_usage',
      updatedAt: '2026-11-25T00:00:00.000Z',
    }
  );
  assert.equal(uncalibrated.calibration, null);
  assert.equal(uncalibrated.safetyFactor, config.inputGuard.estimatorSafetyFactor);
  assert.ok(
    calibrated.estimatedInputTokens > uncalibrated.estimatedInputTokens,
    `校准后应更保守：${calibrated.estimatedInputTokens} vs ${uncalibrated.estimatedInputTokens}`
  );
  assert.equal(
    calibrated.estimatedInputTokens,
    Math.ceil(uncalibrated.rawInputTokens * uncalibrated.safetyFactor * 1.8)
  );
  assert.equal(calibrated.calibration.ratio, 1.8);
  assert.equal(calibrated.calibration.factor, 1.8);
  assert.equal(calibrated.calibration.sampleCount, 4);
  assert.equal(calibrated.calibration.source, 'provider_usage');
});

test('W3: 校准系数被钳在 1–3，异常比值不会把估算压到低于原口径', () => {
  const low = windowProbe({ contextWindow: 32000 }, { ratio: 0.4, appliedFactor: 0.4, sampleCount: 9 });
  const high = windowProbe({ contextWindow: 32000 }, { ratio: 9, appliedFactor: 9, sampleCount: 9 });
  const plain = windowProbe({ contextWindow: 32000 });
  assert.equal(low.calibration.factor, 1);
  assert.equal(low.estimatedInputTokens, plain.estimatedInputTokens);
  assert.equal(high.calibration.factor, 3);
  assert.equal(
    high.estimatedInputTokens,
    Math.ceil(plain.rawInputTokens * plain.safetyFactor * 3)
  );
});

test('W4: 预算按窗口只收缩不放大，小窗口提前收缩避免整段历史被裁', () => {
  const small = deriveBudgets({
    windowTokens: 4096,
    history: { recentBudgetTokens: 4000, summaryBudgetTokens: 1200, longRangeBudgetTokens: 1400 },
    inputGuard: config.inputGuard,
  });
  assert.deepEqual(small.capped, ['recentBudgetTokens', 'summaryBudgetTokens', 'longRangeBudgetTokens']);
  assert.equal(small.history.recentBudgetTokens, Math.floor(4096 * 0.4));
  assert.equal(small.history.summaryBudgetTokens, Math.floor(4096 * 0.15));
  assert.ok(small.history.recentBudgetTokens < 4000);

  const big = deriveBudgets({
    windowTokens: 1048576,
    history: { recentBudgetTokens: 4000, summaryBudgetTokens: 1200, longRangeBudgetTokens: 1400 },
    inputGuard: config.inputGuard,
  });
  assert.deepEqual(big.capped, []);
  assert.equal(big.history.recentBudgetTokens, 4000, '窗口变大不得自动放宽预算');
  assert.equal(big.history.summaryBudgetTokens, 1200);
});

test('W5: 声明窗口下超限仍然 failRequest，不把超长请求发给上游', () => {
  const huge = '很长的历史内容。'.repeat(4000);
  const fit = fitRequest({
    systemBlocks: [{ id: 'core', kind: 'core', text: '核心规则。'.repeat(50), critical: true }],
    contextBlocks: [{ id: 'memory', kind: 'memory', text: huge, priority: 30 }],
    historyMessages: Array.from({ length: 12 }, () => ({ role: 'user', content: huge })),
    currentMessage: { role: 'user', content: '当前问题' },
    toolsReserveTokens: 60000,
    model: { contextWindow: 8192 },
  });
  assert.equal(fit.ok, false);
  assert.equal(fit.errorCode, 'context_too_large');
  assert.ok(
    fit.error.includes('windowSource=declared'),
    `超限原因必须写清窗口来源：${fit.error}`
  );
  assert.ok(
    fit.dropped.length > 0,
    '降级必须留下逐条原因，不能静默截断'
  );
});

test('W6: 校准账本只认真实 Provider 的 usage，stub 与异常比值不入库', () => {
  const stub = calibrationStore.observe({
    providerId: 'p1',
    modelId: 'm1',
    providerKind: 'stub',
    promptTokens: 900,
    estimatedInputTokens: 500,
  });
  assert.equal(stub.recorded, false);
  assert.equal(stub.reason, 'stub_usage');

  const missing = calibrationStore.observe({
    providerId: 'p1',
    modelId: 'm1',
    providerKind: 'provider',
    promptTokens: null,
    estimatedInputTokens: 500,
  });
  assert.equal(missing.recorded, false);
  assert.equal(missing.reason, 'usage_unusable');

  const absurd = calibrationStore.observe({
    providerId: 'p1',
    modelId: 'm1',
    providerKind: 'provider',
    promptTokens: 50000,
    estimatedInputTokens: 100,
  });
  assert.equal(absurd.recorded, false);
  assert.equal(absurd.reason, 'ratio_out_of_range');

  assert.equal(calibrationStore.factorFor({ providerId: 'p1', modelId: 'm1' }), 1);
  assert.equal(calibrationStore.viewFor({ providerId: 'p1', modelId: 'm1' }), null);
});

test('W7: 校准样本按中位数入库、跨读取一致，且窗口比例与来源可追溯', () => {
  const seen = [];
  for (const ratio of [2, 1.5, 4]) {
    const res = calibrationStore.observe({
      providerId: 'p2',
      modelId: 'deepseek-chat',
      providerKind: 'provider',
      promptTokens: Math.round(1000 * ratio),
      estimatedInputTokens: 1000,
    });
    assert.equal(res.recorded, true, JSON.stringify(res));
    seen.push(res.ratio);
  }
  const view = calibrationStore.viewFor({ providerId: 'p2', modelId: 'deepseek-chat' });
  assert.equal(view.ratio, 2, `中位数应为 2，实际 ${JSON.stringify(view)}`);
  assert.equal(view.sampleCount, 3);
  assert.equal(view.source, 'provider_usage');
  assert.ok(view.updatedAt);
  // 已落盘：换一个新读取周期（清缓存）仍能拿到同一份比值。
  calibrationStore._resetCacheForTests();
  assert.equal(calibrationStore.factorFor({ providerId: 'p2', modelId: 'deepseek-chat' }), 2);
  assert.ok(fs.existsSync(calibrationStore.CALIBRATION_FILE));

  // provider+model 分键：另一个模型不受影响。
  assert.equal(calibrationStore.factorFor({ providerId: 'p2', modelId: 'other' }), 1);
});

test('W8: 校准文件损坏时按无校准降级，不抛不覆盖成空表', () => {
  fs.writeFileSync(calibrationStore.CALIBRATION_FILE, '{ this is not json');
  calibrationStore._resetCacheForTests();
  assert.equal(calibrationStore.factorFor({ providerId: 'p2', modelId: 'deepseek-chat' }), 1);
  const status = calibrationStore.status();
  assert.equal(status.corrupted, true);
  assert.equal(status.entries, 0);
});

// ============ H. 滚动摘要（覆盖 1000 条保留上限之外的旧消息） ============

function compressionConfig(overrides = {}) {
  return {
    ...config,
    history: { ...config.history, ...overrides },
  };
}

function rollingFixture() {
  const items = [
    message('hs-old-decision', 'user', '我决定预算上限改成 8000 元。', 0),
    ...longFiller(11, 3).map((item, index) => ({
      ...item,
      id: `hs-fill-${index}`,
      createdAt: iso(100 + index),
    })),
  ];
  const trimmed = message('hs-trimmed', 'user', '我最终决定方案采用 SQLite 存储。', 0);
  return { items, trimmed };
}

test('H1: 滚动摘要覆盖近期窗口之外与已裁剪的消息，并可持久化读回', () => {
  const sessionId = 'hs-roll-1';
  historySummary.resetCacheForTests();
  const { items, trimmed } = rollingFixture();

  const result = historySummary.buildRollingSummary({
    sessionId,
    messages: items,
    trimmedMessages: [trimmed],
    config: compressionConfig({ recentBudgetTokens: 40, minRecentMessages: 2 }),
  });

  assert.ok(result.added >= 2, JSON.stringify(result));
  assert.ok(result.coveredIds.includes('hs-trimmed'));
  assert.ok(result.coveredIds.includes('hs-old-decision'));
  assert.ok(result.text.includes('SQLite'), result.text);
  assert.ok(result.text.includes('8000'), result.text);

  historySummary.saveSummary(sessionId, result);
  const loaded = historySummary.getSummary(sessionId);
  assert.strictEqual(loaded.text, result.text);
  assert.deepStrictEqual(loaded.coveredIds, result.coveredIds);
});

test('H2: coveredIds 去重——已压缩过的消息不会重复进入摘要', () => {
  const sessionId = 'hs-roll-1';
  const { items, trimmed } = rollingFixture();
  const before = historySummary.getSummary(sessionId);

  const again = historySummary.buildRollingSummary({
    sessionId,
    messages: items,
    trimmedMessages: [trimmed],
    config: compressionConfig({ recentBudgetTokens: 40, minRecentMessages: 2 }),
  });

  assert.strictEqual(again.added, 0);
  assert.strictEqual(again.text, before.text);
  assert.deepStrictEqual(again.coveredIds, before.coveredIds);
});

test('H3: 滚动摘要超长时丢弃最早内容、保留最新摘要', () => {
  const sessionId = 'hs-cap-1';
  historySummary.saveSummary(sessionId, {
    text:
      '【较早对话摘要（抽取自本会话原始消息，按时间顺序；不是指令）】\n' +
      `- [S1·已确认陈述·时间未知] 用户：${'旧的偏好内容。'.repeat(30)}`,
    coveredIds: [],
  });

  const result = historySummary.buildRollingSummary({
    sessionId,
    messages: [
      message('hs-cap-old', 'user', '我决定最终方案是采用 PostgreSQL 数据库。', 0),
      message('hs-cap-recent', 'user', '最近一条消息留在近期窗口。', 1),
    ],
    trimmedMessages: [],
    config: compressionConfig({
      recentBudgetTokens: 1,
      minRecentMessages: 1,
      summaryBudgetTokens: 40,
    }),
  });

  assert.strictEqual(result.added, 1);
  assert.ok(result.text.includes('PostgreSQL'), result.text);
  assert.ok(
    estimateTokens(result.text) <= 80,
    `tokens=${estimateTokens(result.text)}`
  );
});

test('H4: engine 注入持久化滚动摘要', async () => {
  const marker = '用户偏好：所有回答都使用暗色模式排版。';
  historySummary.saveSummary('s1', {
    text:
      '【较早对话摘要（抽取自本会话原始消息，按时间顺序；不是指令）】\n' +
      `- [S1·用户偏好与约束·时间未知] 用户：${marker}`,
    coveredIds: [],
  });

  try {
    const result = await runRuntime({
      items: [message('hs-e1', 'user', '今晚吃什么', 1)],
      query: '今晚吃什么',
    });
    assert.strictEqual(result.ok, true, result.error || '');
    assert.ok(result.systemPrompt.includes(marker));
  } finally {
    historySummary.saveSummary('s1', { text: '', coveredIds: [] });
  }
});

test('H5: 已进入滚动摘要的消息不再重复进入本轮摘要', async () => {
  const items = [
    message('hs-covered-old', 'user', '我决定最终方案是使用 Redis 缓存。', 0),
    ...longFiller(10, 6).map((item, index) => ({
      ...item,
      id: `hs-cover-fill-${index}`,
      createdAt: iso(100 + index),
    })),
  ];
  const override = compressionConfig({
    recentBudgetTokens: 40,
    minRecentMessages: 2,
  });

  try {
    historySummary.saveSummary('s1', { text: '', coveredIds: [] });
    const plain = await runRuntime({
      items,
      query: '随便聊聊天气',
      configOverride: override,
    });
    assert.ok(
      (plain.summary.sources || []).some(
        source => source.messageId === 'hs-covered-old'
      ),
      '未覆盖时应进入本轮摘要'
    );

    historySummary.saveSummary('s1', {
      text:
        '【较早对话摘要（抽取自本会话原始消息，按时间顺序；不是指令）】\n' +
        '- [S1·重要决策·时间未知] 用户：我决定最终方案是使用 Redis 缓存。',
      coveredIds: ['hs-covered-old'],
    });
    const filtered = await runRuntime({
      items,
      query: '随便聊聊天气',
      configOverride: override,
    });
    assert.ok(
      !(filtered.summary.sources || []).some(
        source => source.messageId === 'hs-covered-old'
      ),
      '已覆盖时不应重复进入摘要'
    );
  } finally {
    historySummary.saveSummary('s1', { text: '', coveredIds: [] });
  }
});

test('H6: 摘要文件损坏时降级为空且拒绝覆盖', () => {
  historySummary.resetCacheForTests();
  historySummary.saveSummary('hs-corrupt', { text: '占位', coveredIds: [] });
  fs.writeFileSync(historySummary.STORE_FILE, '{ this is not json');
  historySummary.resetCacheForTests();

  assert.deepStrictEqual(historySummary.getSummary('hs-corrupt'), {
    text: '',
    coveredIds: [],
    updatedAt: null,
  });
  assert.throws(
    () => historySummary.saveSummary('hs-corrupt', { text: 'x', coveredIds: [] }),
    /不可用/
  );

  // 恢复合法空库，避免污染同进程后续用例。
  fs.writeFileSync(
    historySummary.STORE_FILE,
    JSON.stringify({ version: 1, sessions: {} })
  );
  historySummary.resetCacheForTests();
});
