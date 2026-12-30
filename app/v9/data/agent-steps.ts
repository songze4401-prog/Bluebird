/**
 * Agent 工具步骤：服务端 toolSteps 与 SSE 工具事件的展示模型。
 *
 * 服务端落盘字段见 server/agent-runtime.js：
 *   { name, ok, summary(<=120字), durationMs, evidence?, pendingConfirmation? }
 * 前端只保留展示需要的字段：evidence 可能含完整路径/URL，不进 UI。
 */

export type V9AgentStep = {
  name: string;
  ok: boolean;
  summary: string;
  /** 落盘摘要带真实耗时；实时态在 tool_end 时按本地起止时间补算。 */
  durationMs?: number;
  /** 写操作等待用户确认；这类步骤不是失败。op 标明操作类型（缺省按 write 展示）。 */
  pendingConfirmation?: {
    id: string;
    op?: string;
    path: string;
    mode: string;
    bytes: number;
  };
  /** 用户已处理：确认执行或取消；服务端记录此时已被消费。 */
  resolved?: 'confirmed' | 'rejected';
  /** 仅实时态：这条工具还在执行，done 后由权威 toolSteps 替换。 */
  running?: boolean;
  /** 流式事件配对键，仅本地使用，不落盘。 */
  callId?: string;
  /** 实时态开始时间，仅本地使用，用于计算 tool_end 的耗时。 */
  startedAt?: number;
};

/** SSE tool_start / tool_end 的精简载荷（对应 lib/stream.ts 的 ToolStreamEvent）。 */
export type V9ToolStreamEvent =
  | { type: 'tool_start'; name: string; callId: string }
  | {
      type: 'tool_end';
      name: string;
      callId: string;
      ok: boolean;
      summary?: string;
    };

/**
 * 工具名 → 用户能看懂的动作。未知工具原样显示，不隐藏：
 * 新工具上线时宁可露出原始标识，也不能让步骤在界面上凭空消失。
 */
const TOOL_LABELS: Record<string, string> = {
  memory_search: '查看记忆',
  memory_remember: '写入记忆',
  workspace_list: '浏览工作区',
  workspace_read: '读取文件',
  workspace_write: '编辑文件',
  workspace_edit: '修改文件',
  workspace_move: '移动文件',
  workspace_delete: '删除文件',
  workspace_exec: '执行命令',
  workspace_git: '查看版本',
  system_info: '查看系统信息',
  mail_list: '查看邮件',
  mail_search: '搜索邮件',
  mail_read: '读取邮件',
  mail_send: '发送邮件',
  mail_reply: '回复邮件',
  web_search: '搜索网页',
  web_fetch: '读取网页',
  knowledge_search: '检索知识库',
  delegate_to_bot: '派发子代理',
  load_skill: '加载技能',
  get_bot_task_status: '查询任务状态',
};

export function agentStepLabel(name: string): string {
  return TOOL_LABELS[name] ?? name;
}

/**
 * 服务端 toolSteps（未知形状）→ 展示模型。
 * 非法条目直接丢弃，不猜测；空数组归一为 undefined，避免渲染空 pill。
 */
export function toAgentSteps(raw: unknown): V9AgentStep[] | undefined {
  if (!Array.isArray(raw)) return undefined;

  const steps: V9AgentStep[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const row = item as {
      name?: unknown;
      ok?: unknown;
      summary?: unknown;
      durationMs?: unknown;
      pendingConfirmation?: unknown;
      resolved?: unknown;
    };
    if (typeof row.name !== 'string' || !row.name) continue;
    const pending = row.pendingConfirmation as {
      id?: unknown;
      op?: unknown;
      path?: unknown;
      mode?: unknown;
      bytes?: unknown;
    } | null;
    steps.push({
      name: row.name,
      ok: row.ok === true,
      summary: typeof row.summary === 'string' ? row.summary : '',
      ...(typeof row.durationMs === 'number' && Number.isFinite(row.durationMs)
        ? { durationMs: Math.max(0, row.durationMs) }
        : {}),
      ...(pending && typeof pending.id === 'string' && typeof pending.path === 'string'
        ? {
            pendingConfirmation: {
              id: pending.id,
              // op 缺省不写字段：老记录按 write 展示，前端不为它编造类型。
              ...(typeof pending.op === 'string' && pending.op ? { op: pending.op } : {}),
              path: pending.path,
              mode: typeof pending.mode === 'string' ? pending.mode : '',
              bytes: typeof pending.bytes === 'number' ? pending.bytes : 0,
            },
          }
        : {}),
      ...(row.resolved === 'confirmed' || row.resolved === 'rejected'
        ? { resolved: row.resolved }
        : {}),
    });
  }

  return steps.length ? steps : undefined;
}

/**
 * 把一次 SSE 工具事件合并进实时步骤列表（纯函数）。
 * tool_end 找不到对应 start 时补一条已完成记录：工具确实跑过，
 * 不能因为丢一帧就让步骤从界面上消失。
 */
export function applyToolStreamEvent(
  previous: V9AgentStep[],
  event: V9ToolStreamEvent,
  now: number = Date.now()
): V9AgentStep[] {
  const index = previous.findIndex((step) => step.callId === event.callId);

  if (event.type === 'tool_start') {
    if (index >= 0) return previous;
    return [
      ...previous,
      {
        callId: event.callId,
        name: event.name,
        ok: false,
        summary: '',
        running: true,
        startedAt: now,
      },
    ];
  }

  const summary = typeof event.summary === 'string' ? event.summary : '';

  // 丢帧/乱序：直接补一条已完成步骤，保持顺序为到达顺序。
  if (index < 0) {
    return [
      ...previous,
      {
        callId: event.callId,
        name: event.name,
        ok: event.ok === true,
        summary,
      },
    ];
  }

  return previous.map((step, current) => {
    if (current !== index) return step;
    const durationMs =
      typeof step.startedAt === 'number'
        ? Math.max(0, now - step.startedAt)
        : step.durationMs;
    return {
      ...step,
      ok: event.ok === true,
      summary,
      running: false,
      ...(typeof durationMs === 'number' ? { durationMs } : {}),
    };
  });
}

export type V9AgentStepsOverview = {
  total: number;
  failed: number;
  pending: number;
  running: number;
  durationMs: number;
};

/** 折叠 pill 需要的聚合数据：总数、失败数、待确认数、进行中数量、总耗时。 */
export function stepsOverview(steps: V9AgentStep[]): V9AgentStepsOverview {
  let failed = 0;
  let pending = 0;
  let running = 0;
  let durationMs = 0;

  for (const step of steps) {
    if (step.running === true) running += 1;
    else if (step.pendingConfirmation && !step.resolved) pending += 1;
    else if (step.ok !== true) failed += 1;
    if (typeof step.durationMs === 'number' && Number.isFinite(step.durationMs)) {
      durationMs += Math.max(0, step.durationMs);
    }
  }

  return { total: steps.length, failed, pending, running, durationMs };
}

/** 仍待用户确认的步骤（已解决的、失败的不算）。 */
export function pendingSteps(steps: V9AgentStep[]): V9AgentStep[] {
  return steps.filter((step) => step.running !== true && !!step.pendingConfirmation && !step.resolved);
}

/** 耗时展示：820ms / 1.2s / 1m 05s。 */
export function formatStepDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
}
