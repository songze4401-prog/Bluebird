/* global process */
/**
 * 通话提示词与任务摘要（P1）：纯函数，固定摘要上限、排序与进度文案。
 */
const test = require('node:test');
const assert = require('node:assert');

const {
  buildTaskBlock,
  progressText,
  summarizeTasks,
  truncate,
  isTerminalStatus,
} = require('../server/call-prompt');

test('任务摘要只含未终态任务，按创建时间升序，goal 截断', () => {
  const block = buildTaskBlock([
    { taskId: 't3', status: 'completed', goal: '已完成', createdAt: '2026-12-10T03:00:00Z' },
    { taskId: 't2', status: 'running', goal: '查一下明天北京的天气以及空气质量指数，并整理成一段可以直接朗读的播报稿给用户，最后再补一句穿衣建议', createdAt: '2026-12-10T02:00:00Z' },
    { taskId: 't1', status: 'waiting_approval', goal: '写文件', createdAt: '2026-12-10T01:00:00Z' },
  ]);
  assert.ok(!block.includes('t3'));
  const lines = block.split('\n');
  assert.ok(lines[1].startsWith('- t1｜'));
  assert.ok(lines[2].startsWith('- t2｜'));
  assert.ok(lines[2].includes('…'));
  assert.equal(isTerminalStatus('completed'), true);
  assert.equal(isTerminalStatus('running'), false);
});

test('无任务时不追加任务块', () => {
  assert.equal(buildTaskBlock([]), '');
  assert.equal(buildTaskBlock([{ taskId: 'x', status: 'failed', goal: 'x' }]), '');
});

test('摘要最多 10 条', () => {
  const tasks = Array.from({ length: 15 }, (_, index) => ({
    taskId: `t${index}`,
    status: 'running',
    goal: `任务${index}`,
    createdAt: `2026-12-10T00:${String(index).padStart(2, '0')}:00Z`,
  }));
  const block = buildTaskBlock(tasks);
  assert.equal(block.split('\n').length - 1, 10);
});

test('进度文案：等待确认、排队、运行中的轮次与工具次数', () => {
  assert.equal(progressText({ status: 'waiting_approval' }), '等你确认');
  assert.equal(progressText({ status: 'queued' }), '排队中');
  assert.equal(
    progressText({ status: 'running', checkpoint: { round: 3, phase: '检索' } }),
    '已查 3 轮，当前 检索'
  );
  assert.equal(
    progressText({ status: 'running', checkpoint: { toolCalls: 2 } }),
    '正在处理（已执行 2 次工具）'
  );
  assert.equal(progressText({ status: 'running' }), '正在处理');
  assert.equal(progressText({ status: 'failed' }), '失败');
});

test('对外任务视图最多 5 条且不含内部字段', () => {
  const tasks = Array.from({ length: 8 }, (_, index) => ({
    taskId: `t${index}`,
    status: 'running',
    goal: `任务${index}`,
    checkpoint: { secret: 'x' },
  }));
  const out = summarizeTasks(tasks);
  assert.equal(out.length, 5);
  assert.deepEqual(Object.keys(out[0]).sort(), ['goal', 'status', 'taskId']);
  assert.equal(truncate('一二三四五', 3), '一二三…');
});
