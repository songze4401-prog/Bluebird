/**
 * 任务与审批数据源（任务页：进行中 / 已完成 / 待审批）。
 *
 * 两个页面共用 Agent 名称表：任务与审批都只拿到 botId，展示名要靠 `/agents` 补齐。
 * 名称表拉取失败时回退 botId，不影响列表渲染。
 */
import type {
  V9ApprovalSource,
  V9ApprovalView,
  V9TaskSource,
  V9TaskView,
} from '../../app/v9/backend/types';
import { apiFetch } from '../api/client';
import { API_PATHS } from '../api/endpoints';

import { agentBadge, formatChatTime } from './format';
import { isLive } from './live';

export const TASK_ACTIVE_STATUS = new Set([
  'queued',
  'accepted',
  'running',
  'waiting_approval',
  'retrying',
]);

export const TASK_STATUS_LABEL: Record<string, string> = {
  queued: '排队中',
  accepted: '已接单',
  running: '执行中',
  waiting_approval: '等你审批',
  retrying: '重试中',
  recovery: '待恢复',
  completed: '结果已回传',
  failed: '失败',
  cancelled: '已取消',
  timed_out: '超时',
};

export const APPROVAL_LABEL: Record<string, string> = {
  'workspace.write': '工作区写入',
  'review.escalate': '审校升级',
  'agent.improvement': '改进发布',
};

export type LiveTask = {
  taskId?: string;
  goal?: string;
  taskType?: string;
  botId?: string;
  status?: string;
};

export type LiveApproval = {
  approvalId?: string;
  botId?: string;
  taskId?: string;
  operation?: string;
  payload?: { path?: string; verdict?: string } | null;
  requestedAt?: string;
  status?: string;
};

export async function loadAgentNames(): Promise<Record<string, string>> {
  try {
    const response = await apiFetch(API_PATHS.agents);
    const payload = (await response.json()) as {
      agents?: { botId?: string; displayName?: string }[];
    };
    const map: Record<string, string> = {};
    for (const row of payload.agents ?? []) {
      if (row?.botId) map[row.botId] = row.displayName || row.botId;
    }
    return map;
  } catch {
    return {};
  }
}

export async function loadTasks(): Promise<LiveTask[]> {
  const response = await apiFetch(API_PATHS.agentTasksAll());
  const payload = (await response.json()) as { tasks?: LiveTask[] };
  return payload.tasks ?? [];
}

/** 标题取目标首行，超过 42 字截断；没有目标时退回任务类型。 */
export function toTaskView(task: LiveTask, names: Record<string, string>): V9TaskView {
  const botId = task.botId ?? '';
  const agent = names[botId] || botId || 'Agent';
  const goal = String(task.goal || '').split('\n')[0].trim();
  const title = goal
    ? goal.length > 42
      ? `${goal.slice(0, 42)}…`
      : goal
    : task.taskType || '任务';
  return {
    id: task.taskId ?? '',
    title,
    agent,
    badge: agentBadge(agent),
    status: TASK_STATUS_LABEL[task.status ?? ''] ?? (task.status ?? ''),
  };
}

/** 审批标题：有路径时拼上路径，否则只用操作名。 */
export function toApprovalView(
  approval: LiveApproval,
  names: Record<string, string>
): V9ApprovalView {
  const botId = approval.botId ?? '';
  const agent = names[botId] || botId || 'Agent';
  const label = APPROVAL_LABEL[approval.operation ?? ''] || approval.operation || '待审批操作';
  const path =
    approval.payload && typeof approval.payload.path === 'string' ? approval.payload.path : '';
  const time = formatChatTime(approval.requestedAt ?? '');
  return {
    id: approval.approvalId ?? '',
    title: path ? `${label}：${path}` : label,
    agent,
    badge: agentBadge(agent),
    meta: time ? `${agent} · ${time}` : agent,
  };
}

export function createTaskSource(): V9TaskSource | undefined {
  if (!isLive()) return undefined;
  return {
    async listActive() {
      const [names, tasks] = await Promise.all([loadAgentNames(), loadTasks()]);
      return tasks
        .filter((task) => TASK_ACTIVE_STATUS.has(String(task.status)))
        .map((task) => toTaskView(task, names));
    },
    async listDone() {
      const [names, tasks] = await Promise.all([loadAgentNames(), loadTasks()]);
      return tasks
        .filter((task) => !TASK_ACTIVE_STATUS.has(String(task.status)))
        .map((task) => toTaskView(task, names));
    },
    async cancel(id) {
      await apiFetch(API_PATHS.agentTaskCancel(id), { method: 'POST' });
    },
  };
}

export function createApprovalSource(): V9ApprovalSource | undefined {
  if (!isLive()) return undefined;
  return {
    async listPending() {
      const names = await loadAgentNames();
      const botIds = Object.keys(names);
      if (botIds.length === 0) return [];
      const groups = await Promise.all(
        botIds.map(async (botId) => {
          try {
            const response = await apiFetch(API_PATHS.agentApprovals(botId, 20));
            const payload = (await response.json()) as { approvals?: LiveApproval[] };
            return (payload.approvals ?? [])
              .filter((item) => item?.status === 'pending')
              .map((item) => ({ ...item, botId: item.botId || botId }));
          } catch {
            return [];
          }
        })
      );
      return groups.flat().map((item) => toApprovalView(item, names));
    },
    async decide(id, action) {
      const path =
        action === 'approve' ? API_PATHS.agentApprovalApprove(id) : API_PATHS.agentApprovalReject(id);
      await apiFetch(path, {
        method: 'POST',
        body: JSON.stringify({ reason: action === 'approve' ? '在任务页同意' : '在任务页拒绝' }),
      });
    },
  };
}
