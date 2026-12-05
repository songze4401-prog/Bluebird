/**
 * 任务与审批数据源（任务页：进行中 / 已完成 / 待审批）。
 *
 * 两个页面共用 Agent 名称表：任务与审批都只拿到 botId，展示名要靠 `/agents` 补齐。
 * 名称表拉取失败时回退 botId，不影响列表渲染。
 */
import type {
  V9AgentResultEvent,
  V9ApprovalSource,
  V9ApprovalView,
  V9TaskSource,
  V9TaskView,
} from '../../app/v9/backend/types';
import { API_BASE, apiFetch } from '../api/client';
import { API_PATHS } from '../api/endpoints';
import { API_TOKEN } from '../constants';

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

type RawResultEvent = {
  type?: string;
  taskId?: string;
  status?: string;
  errorCode?: string;
  result?: { summary?: unknown } | null;
};

/**
 * 把 /agent-results/stream 的一帧解析成任务页事件（纯函数，可单测）。
 * 服务端在首次建连时先发 snapshot（results 数组），之后逐条发 result /
 * delivery_failed。snapshot 展开成多条；`: ping` 心跳与坏帧返回空数组。
 */
export function parseResultFrame(payload: unknown): V9AgentResultEvent[] {
  const data = payload as {
    type?: string;
    results?: RawResultEvent[];
    taskId?: string;
    status?: string;
    errorCode?: string;
    result?: { summary?: unknown } | null;
  } | null;
  if (!data || typeof data !== 'object') return [];

  const fromRaw = (item: RawResultEvent): V9AgentResultEvent | null => {
    if (!item || typeof item.taskId !== 'string' || !item.taskId) return null;
    if (item.type === 'delivery_failed') {
      return {
        type: 'delivery_failed',
        taskId: item.taskId,
        ...(typeof item.errorCode === 'string' ? { errorCode: item.errorCode } : {}),
      };
    }
    if (item.type === 'result') {
      const summary = item.result && typeof item.result.summary === 'string'
        ? item.result.summary
        : undefined;
      return {
        type: 'result',
        taskId: item.taskId,
        ...(typeof item.status === 'string' ? { status: item.status } : {}),
        ...(summary ? { summary } : {}),
      };
    }
    return null;
  };

  if (data.type === 'snapshot') {
    return (data.results ?? [])
      .map(fromRaw)
      .filter((event): event is V9AgentResultEvent => event !== null);
  }

  const single = fromRaw(data as RawResultEvent);
  return single ? [single] : [];
}

/**
 * 订阅子 Agent 结果 SSE。
 *
 * 用 fetch + ReadableStream 而非 EventSource：/agent-results/stream 需要
 * Bearer 鉴权头，EventSource 无法自定义 header。
 * 断线后指数退避重连（1s → 2s → 4s → 上限 15s）；重连时服务端会重发 snapshot，
 * 由任务页按 taskId 覆盖，天然幂等。signal abort 后彻底停止。
 */
export async function subscribeAgentResults(
  sessionId: string,
  onEvent: (events: V9AgentResultEvent[]) => void,
  signal: AbortSignal
): Promise<void> {
  let delay = 1000;

  while (!signal.aborted) {
    try {
      const response = await fetch(`${API_BASE}${API_PATHS.agentResultsStream(sessionId)}`, {
        headers: { Authorization: `Bearer ${API_TOKEN ?? ''}` },
        signal,
      });
      if (!response.ok || !response.body) throw new Error('结果流连接失败');

      delay = 1000; // 连上后重置退避
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';

      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        // SSE 帧以空行分隔；只处理 data: 行。
        let boundary: number;
        while ((boundary = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const line = frame.split('\n').find((part) => part.startsWith('data: '));
          if (!line) continue; // ': ping' 心跳
          try {
            const events = parseResultFrame(JSON.parse(line.slice(6)));
            if (events.length) onEvent(events);
          } catch (_) {
            /* 坏帧跳过，不影响后续 */
          }
        }
      }
    } catch (_) {
      if (signal.aborted) return;
    }

    if (signal.aborted) return;
    await new Promise((resolve) => setTimeout(resolve, delay));
    delay = Math.min(delay * 2, 15_000);
  }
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
    // 任务页订阅结果流：sessionId 取服务端最近会话，与聊天页一致。
    async subscribeResults(onEvent, signal) {
      const response = await apiFetch(API_PATHS.sessions);
      const payload: unknown = await response.json();
      const rows = (payload as { sessions?: { id?: string }[] })?.sessions ?? [];
      const sessionId = rows.find((row) => typeof row.id === 'string' && row.id)?.id;
      if (!sessionId || signal.aborted) return;
      await subscribeAgentResults(sessionId, onEvent, signal);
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
