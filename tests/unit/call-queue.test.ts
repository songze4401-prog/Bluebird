/// <reference types="jest" />

/**
 * 通话播报队列（P2）：把规格 §7.2 的四条硬规则钉死。
 * 纯函数测试，不碰 React / 网络。
 */
import {
  applyConsent,
  MAX_ANNOUNCE_BATCH,
  completeAnnouncement,
  countPending,
  createQueue,
  fallbackText,
  markAsked,
  markStillTold,
  MERGE_WINDOW_MS,
  noteResult,
  noteTurnTasks,
  planAnnouncement,
  STILL_CHECKING_AFTER_MS,
  type CallQueueState,
} from '../../app/v9/components/call/call-queue';

function withResult(
  state: CallQueueState,
  at: number,
  patch: { taskId?: string; status?: string; summary?: string; errorCode?: string | null } = {}
): CallQueueState {
  return noteResult(state, { taskId: 't1', status: 'completed', summary: '晴', ...patch }, at);
}

test('2 秒窗口没到不开口，到了才播', () => {
  let state = createQueue();
  state = withResult(state, 1000);

  expect(planAnnouncement(state, 1000 + MERGE_WINDOW_MS - 1, 'idle')).toEqual({ kind: 'none' });
  expect(planAnnouncement(state, 1000 + MERGE_WINDOW_MS, 'idle')).toEqual({
    kind: 'speak',
    taskIds: ['t1'],
  });
});

test('对方正在说话时不插嘴：listening/thinking/speaking 一律 none', () => {
  let state = createQueue();
  state = withResult(state, 0);
  const now = MERGE_WINDOW_MS + 10;

  for (const phase of ['listening', 'thinking', 'speaking', 'requesting-permission', 'error']) {
    expect(planAnnouncement(state, now, phase)).toEqual({ kind: 'none' });
  }
  expect(planAnnouncement(state, now, 'idle')).toEqual({ kind: 'speak', taskIds: ['t1'] });
});

test('2 秒内到达的多个结果合并成一次播报', () => {
  let state = createQueue();
  state = withResult(state, 0, { taskId: 't1', summary: '晴' });
  state = withResult(state, 1500, { taskId: 't2', summary: '雨' });
  state = withResult(state, 1999, { taskId: 't3', summary: '阴' });

  expect(planAnnouncement(state, 2000, 'idle')).toEqual({
    kind: 'speak',
    taskIds: ['t1', 't2', 't3'],
  });

  // 播完这批后，窗口外到达的下一条单独播。
  state = completeAnnouncement(state, ['t1', 't2', 't3']);
  state = withResult(state, 3000, { taskId: 't4', summary: '雪' });
  expect(planAnnouncement(state, 3000 + MERGE_WINDOW_MS, 'idle')).toEqual({
    kind: 'speak',
    taskIds: ['t4'],
  });
});

test('running 超过 10 秒主动说一次「还在查」，每个任务只说一次', () => {
  let state = createQueue();
  state = noteTurnTasks(state, [{ taskId: 't9', status: 'running' }], 0);

  expect(planAnnouncement(state, STILL_CHECKING_AFTER_MS - 1, 'idle')).toEqual({ kind: 'none' });
  expect(planAnnouncement(state, STILL_CHECKING_AFTER_MS, 'idle')).toEqual({
    kind: 'still-checking',
    taskIds: ['t9'],
  });

  state = markStillTold(state, ['t9']);
  expect(planAnnouncement(state, STILL_CHECKING_AFTER_MS + 5000, 'idle')).toEqual({ kind: 'none' });
});

test('结果到达后不再对该任务说「还在查」', () => {
  let state = createQueue();
  state = noteTurnTasks(state, [{ taskId: 't9', status: 'running' }], 0);
  state = withResult(state, 3000, { taskId: 't9', summary: '晴' });

  expect(planAnnouncement(state, STILL_CHECKING_AFTER_MS + 1, 'idle')).toEqual({
    kind: 'speak',
    taskIds: ['t9'],
  });
});

test('长结果先问「方便听吗」，肯定答复后才播', () => {
  let state = createQueue();
  state = withResult(state, 0, { summary: '很长的结果'.repeat(50) });
  const now = MERGE_WINDOW_MS + 1;

  expect(planAnnouncement(state, now, 'idle')).toEqual({ kind: 'ask-long', taskIds: ['t1'] });

  state = markAsked(state, ['t1'], now);
  // 等答复期间不重复问、也不偷播。
  expect(planAnnouncement(state, now + 5000, 'idle')).toEqual({ kind: 'none' });

  const granted = applyConsent(state, '好，你念吧', now + 6000);
  expect(granted.kind).toBe('granted');
  expect(planAnnouncement(granted.state, now + 6000, 'idle')).toEqual({
    kind: 'speak',
    taskIds: ['t1'],
  });
});

test('长结果被拒绝后直接丢弃，不再追问', () => {
  let state = createQueue();
  state = withResult(state, 0, { summary: '很长的结果'.repeat(50) });
  state = markAsked(state, ['t1'], MERGE_WINDOW_MS + 1);

  const declined = applyConsent(state, '不用了，先这样', MERGE_WINDOW_MS + 2000);
  expect(declined.kind).toBe('declined');
  expect(countPending(declined.state)).toBe(0);
  expect(planAnnouncement(declined.state, MERGE_WINDOW_MS + 3000, 'idle')).toEqual({
    kind: 'none',
  });
});

test('答非所问不算同意：再问一次，问满两次才播，绝不偷播', () => {
  let state = createQueue();
  state = withResult(state, 0, { summary: '很长的结果'.repeat(50) });
  state = markAsked(state, ['t1'], MERGE_WINDOW_MS + 1);

  const other = applyConsent(state, '刚才那个快递到哪了', MERGE_WINDOW_MS + 2000);
  expect(other.kind).toBe('none');
  // 第一次没听懂：下一轮再问一次，而不是直接播。
  expect(planAnnouncement(other.state, MERGE_WINDOW_MS + 3000, 'idle')).toEqual({
    kind: 'ask-long',
    taskIds: ['t1'],
  });

  // 问满两次仍没答复：不再纠缠，直接播，避免结果永远卡在队列里。
  let twice = markAsked(other.state, ['t1'], MERGE_WINDOW_MS + 3000);
  twice = applyConsent(twice, '你说什么', MERGE_WINDOW_MS + 4000).state;
  expect(planAnnouncement(twice, MERGE_WINDOW_MS + 5000, 'idle')).toEqual({
    kind: 'speak',
    taskIds: ['t1'],
  });
});

test('失败 / 超时 / 取消必须入队播报，不允许静默', () => {
  let state = createQueue();
  state = withResult(state, 0, { taskId: 'f1', status: 'failed', summary: '', errorCode: 'budget_exceeded' });
  state = withResult(state, 0, { taskId: 'f2', status: 'timed_out', summary: '' });
  state = withResult(state, 0, { taskId: 'f3', status: 'cancelled', summary: '' });

  expect(planAnnouncement(state, MERGE_WINDOW_MS, 'idle')).toEqual({
    kind: 'speak',
    taskIds: ['f1', 'f2', 'f3'],
  });

  const fallback = fallbackText(state, ['f1', 'f2', 'f3']);
  expect(fallback).toContain('有3件事');
  expect(fallback).toContain('没查成');
  expect(fallback).toContain('超时');
  expect(fallback).toContain('取消');
});

test('同一任务重复推送按最新一条覆盖，不重复播报', () => {
  let state = createQueue();
  state = withResult(state, 0, { summary: '旧摘要' });
  state = withResult(state, 500, { summary: '新摘要' });

  expect(countPending(state)).toBe(1);
  const plan = planAnnouncement(state, 500 + MERGE_WINDOW_MS, 'idle');
  expect(plan).toEqual({ kind: 'speak', taskIds: ['t1'] });
  expect(state.pending[0].summary).toBe('新摘要');
});

test('一次最多合并 4 条，多出来的下一轮再播（不能出队却没播）', () => {
  let state = createQueue();
  for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) {
    state = withResult(state, 0, { taskId: id, summary: id });
  }

  const plan = planAnnouncement(state, MERGE_WINDOW_MS, 'idle');
  expect(plan).toEqual({
    kind: 'speak',
    taskIds: ['a', 'b', 'c', 'd'],
  });
  expect((plan as { taskIds: string[] }).taskIds.length).toBe(MAX_ANNOUNCE_BATCH);

  state = completeAnnouncement(state, (plan as { taskIds: string[] }).taskIds);
  expect(planAnnouncement(state, MERGE_WINDOW_MS, 'idle')).toEqual({
    kind: 'speak',
    taskIds: ['e', 'f'],
  });
});

test('播报完成即出队，队列计数同步下降', () => {
  let state = createQueue();
  state = withResult(state, 0, { taskId: 'a' });
  state = withResult(state, 0, { taskId: 'b' });
  expect(countPending(state)).toBe(2);

  state = completeAnnouncement(state, ['a']);
  expect(countPending(state)).toBe(1);
  expect(state.pending[0].taskId).toBe('b');
});
