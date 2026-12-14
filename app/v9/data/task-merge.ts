/**
 * 任务页合并规则（阶段 5C 验收 P1-1）。
 *
 * 任务页有两路数据：
 *   1. 查询接口（listActive / listDone）：元数据的权威来源——任务类型、标题、执行者；
 *   2. 结果 SSE（subscribeResults）：终态与结果摘要的权威来源，可能先于查询到达。
 *
 * 两路到达顺序不确定，因此按 taskId 合并，而不是「谁先到谁占坑、后来者按 ID 去重丢弃」：
 *   - SSE 先到：先用占位行展示结果，查询返回后补齐 taskType / 标题 / 执行者；
 *   - 查询先到：SSE 到达时就地覆盖状态与结果，元数据保持不变；
 *   - 重复事件：同一 taskId 只保留一行，最新事件覆盖旧事件；
 *   - 旧查询响应：不得把 SSE 已经写入的终态结果回退（避免状态倒退）。
 *
 * 这些函数是纯函数，任务页只负责把结果放进 state；规则本身可单独回归。
 */
import type { V9AgentResultEvent, V9TaskView } from '../backend/types';

/** SSE 先到达时还不知道任务元数据，用与旧实现一致的占位值。 */
const PLACEHOLDER = {
  title: '子 Agent 任务',
  agent: 'Agent',
  badge: 'AG',
} as const;

export interface LiveTaskResult {
  /** 展示用终态文案。 */
  status: string;
  /** 结果摘要（投递失败时是固定说明）。 */
  result: string;
}

/** 结果事件 → 终态文案。status 缺失时按「结果已回传」处理（旧服务端）。 */
export function liveResultOf(event: V9AgentResultEvent): LiveTaskResult {
  if (event.type === 'delivery_failed') {
    return { status: '投递失败', result: event.summary ?? '结果投递失败' };
  }
  const status =
    event.status === 'failed'
      ? '失败'
      : event.status === 'cancelled'
        ? '已取消'
        : event.status === 'timed_out'
          ? '超时'
          : '结果已回传';
  return { status, result: event.summary ?? '结果已回传' };
}

/**
 * 查询结果补齐已有行的元数据（不改状态、不改结果）。
 * 用于 listActive 与 listDone：SSE 先到留下的占位行要能拿到真实标题/执行者/任务类型。
 */
export function applyTaskMeta(previous: V9TaskView[], rows: V9TaskView[]): V9TaskView[] {
  if (rows.length === 0 || previous.length === 0) return previous;
  const byId = new Map<string, V9TaskView>();
  for (const row of rows) {
    if (row && row.id) byId.set(row.id, row);
  }
  if (byId.size === 0) return previous;

  let changed = false;
  const next = previous.map((row) => {
    const meta = byId.get(row.id);
    if (!meta) return row;
    const title = meta.title || row.title;
    const agent = meta.agent || row.agent;
    const badge = meta.badge || row.badge;
    const taskType = meta.taskType ?? row.taskType;
    if (
      title === row.title &&
      agent === row.agent &&
      badge === row.badge &&
      taskType === row.taskType
    ) {
      return row;
    }
    changed = true;
    return { ...row, title, agent, badge, taskType };
  });
  return changed ? next : previous;
}

/**
 * 查询结果并入已完成列表：
 *   - 同一 taskId 就地合并（查询提供元数据，SSE 提供终态与结果）；
 *   - 查询里没有的旧行保留（服务端分页有上限，不能因为一次查询就丢掉历史行）；
 *   - 新行追加到列表尾部。
 */
export function mergeQueryTasks(
  previous: V9TaskView[],
  rows: V9TaskView[],
  live: ReadonlyMap<string, LiveTaskResult>
): V9TaskView[] {
  if (rows.length === 0) return previous;
  const indexById = new Map<string, number>();
  previous.forEach((row, index) => indexById.set(row.id, index));

  const next = previous.slice();
  for (const row of rows) {
    if (!row || !row.id) continue;
    const index = indexById.get(row.id);
    const prev = index === undefined ? undefined : next[index];
    const liveRow = live.get(row.id);
    const merged: V9TaskView = {
      ...row,
      title: row.title || prev?.title || PLACEHOLDER.title,
      agent: row.agent || prev?.agent || PLACEHOLDER.agent,
      badge: row.badge || prev?.badge || PLACEHOLDER.badge,
      // 查询接口是任务类型的权威来源；查询没给（旧服务端）时保留已有值。
      taskType: row.taskType ?? prev?.taskType,
      // SSE 已写入的终态优先：迟到的查询响应只补元数据，不得让状态/结果倒退。
      status: liveRow?.status ?? row.status,
      result: liveRow?.result ?? prev?.result ?? row.result,
    };
    if (index === undefined) {
      indexById.set(row.id, next.length);
      next.push(merged);
    } else {
      next[index] = merged;
    }
  }
  return next;
}

/**
 * 结果事件写入已完成列表：同一 taskId 只保留一行，最新事件排到首位。
 * base 是查询或进行中列表里已知的元数据（可能为空——SSE 先于所有查询到达）。
 */
export function upsertLiveTask(
  previous: V9TaskView[],
  event: V9AgentResultEvent,
  base?: V9TaskView
): V9TaskView[] {
  if (!event.taskId) return previous;
  const existing = previous.find((row) => row.id === event.taskId);
  // 已有的真实元数据优先；占位行则让位给进行中列表里的查询结果。
  const hasRealMeta = (row?: V9TaskView) =>
    !!row && row.title !== PLACEHOLDER.title && row.agent !== PLACEHOLDER.agent;
  const meta = hasRealMeta(existing) ? existing : base ?? existing;
  const live = liveResultOf(event);
  const row: V9TaskView = {
    id: event.taskId,
    title: meta?.title ?? PLACEHOLDER.title,
    agent: meta?.agent ?? PLACEHOLDER.agent,
    badge: meta?.badge ?? PLACEHOLDER.badge,
    status: live.status,
    result: live.result,
    // SSE 只是结果通知：任务类型必须沿用查询/进行中列表里的值，
    // 否则办公交付任务的「领取文件」入口会在结果到达后消失。
    taskType: existing?.taskType ?? base?.taskType,
  };
  return [row, ...previous.filter((item) => item.id !== event.taskId)];
}
