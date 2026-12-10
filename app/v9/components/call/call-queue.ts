/**
 * 通话播报队列（纯函数）。
 *
 * 规格 §7.2 的四条硬规则都在这里，UI 只负责「按返回的计划去播」：
 * 1. 不插嘴：只有 `idle`（没人说话、没在播）才允许开口；
 * 2. 合并：同一次开口只播「第一个结果到达后 2 秒内到齐」的那一批；
 * 3. 还在查：任务 running 超过 10 秒且空闲，主动说一次，每个任务只一次；
 * 4. 长结果先问：summary 超过 200 字，先问「现在方便听吗」，肯定答复后才播。
 * 失败 / 超时 / 取消一律入队，P2 不允许结果静默消失。
 */

export const MERGE_WINDOW_MS = 2000;
export const STILL_CHECKING_AFTER_MS = 10_000;
export const LONG_RESULT_CHARS = 200;
/** 队列上限：一次通话里积压太多就不再涨，避免内存和播报节奏失控。 */
export const MAX_PENDING = 20;
/** 单次播报最多合并多少条（与服务端 call-announce 的上限一致）。 */
export const MAX_ANNOUNCE_BATCH = 4;
/** 长结果最多问两次；第二次还没听清就直接播，避免一直卡着。 */
export const MAX_ASK_TIMES = 2;

const TERMINAL_STATUSES = new Set([
  'completed',
  'failed',
  'cancelled',
  'timed_out',
  'recovery',
]);

export interface QueuedResult {
  taskId: string;
  status: string;
  summary: string;
  errorCode: string | null;
  /** 入队时间（毫秒），合并窗口与「等满 2 秒」都靠它。 */
  arrivalAt: number;
  /** 用户已经明确说「可以听」。 */
  asked: boolean;
  /** 已经问过几次「方便听吗」。 */
  askCount: number;
}

export interface CallQueueState {
  pending: QueuedResult[];
  /** taskId → 客户端首次看到 running 的时间，用于 10 秒判断。 */
  runningSince: Record<string, number>;
  /** 已经说过「还在查」的任务。 */
  stillTold: Record<string, true>;
  /** 正在等用户答复的长结果任务；有值时不再安排新的播报。 */
  awaitingConsentFor: string | null;
}

export type CallQueuePlan =
  | { kind: 'none' }
  | { kind: 'still-checking'; taskIds: string[] }
  | { kind: 'ask-long'; taskIds: string[] }
  | { kind: 'speak'; taskIds: string[] };

export interface ConsentOutcome {
  kind: 'none' | 'granted' | 'declined';
  state: CallQueueState;
}

export function createQueue(): CallQueueState {
  return {
    pending: [],
    runningSince: {},
    stillTold: {},
    awaitingConsentFor: null,
  };
}

function charCount(text: string): number {
  return Array.from(String(text || '')).length;
}

/** 只有空闲才算「可以开口」；listening / thinking / speaking 一律不插嘴。 */
export function isFreePhase(phase: string): boolean {
  return phase === 'idle';
}

/**
 * 记录本轮派出去的任务：未终态的开始计时（用于「还在查」），终态的清理计时。
 * 客户端只能从 /call/turn 的响应里知道任务存在，所以计时起点是本轮响应时刻，
 * 比真实创建时间略晚，属可接受的近似。
 */
export function noteTurnTasks(
  state: CallQueueState,
  tasks: { taskId?: string; status?: string }[] | null | undefined,
  now: number
): CallQueueState {
  const runningSince = { ...state.runningSince };
  for (const task of Array.isArray(tasks) ? tasks : []) {
    const id = String(task && task.taskId ? task.taskId : '').trim();
    if (!id) continue;
    const status = String((task && task.status) || '');
    if (TERMINAL_STATUSES.has(status)) {
      delete runningSince[id];
      continue;
    }
    if (!(id in runningSince)) runningSince[id] = now;
  }
  return { ...state, runningSince };
}

/** 结果事件入队；同一任务重复推送（SSE 重连 snapshot）按最新一条覆盖。 */
export function noteResult(
  state: CallQueueState,
  input: { taskId?: string; status?: string; summary?: string; errorCode?: string | null },
  now: number
): CallQueueState {
  const id = String((input && input.taskId) || '').trim();
  if (!id) return state;

  const prev = state.pending.find(item => item.taskId === id);
  const entry: QueuedResult = {
    taskId: id,
    status: String((input && input.status) || ''),
    summary: typeof (input && input.summary) === 'string' ? (input.summary as string) : '',
    errorCode: (input && input.errorCode) || null,
    arrivalAt: now,
    asked: prev ? prev.asked : false,
    askCount: prev ? prev.askCount : 0,
  };

  const pending = [...state.pending.filter(item => item.taskId !== id), entry]
    .sort((a, b) => a.arrivalAt - b.arrivalAt)
    .slice(-MAX_PENDING);

  const runningSince = { ...state.runningSince };
  delete runningSince[id];

  return { ...state, pending, runningSince };
}

/** 决定此刻能不能播、播什么。phase 非 idle 时永远返回 none。 */
export function planAnnouncement(
  state: CallQueueState,
  now: number,
  phase: string
): CallQueuePlan {
  if (!isFreePhase(phase)) return { kind: 'none' };
  // 正在等用户回答「方便听吗」：不安排新播报，也不重复问。
  if (state.awaitingConsentFor) return { kind: 'none' };

  const still = Object.keys(state.runningSince)
    .filter(id => !state.stillTold[id] && now - state.runningSince[id] >= STILL_CHECKING_AFTER_MS)
    .sort((a, b) => state.runningSince[a] - state.runningSince[b])
    .slice(0, 3);
  if (still.length) return { kind: 'still-checking', taskIds: still };

  if (!state.pending.length) return { kind: 'none' };

  const first = state.pending[0];
  if (now - first.arrivalAt < MERGE_WINDOW_MS) return { kind: 'none' };

  const batch = state.pending
    .filter(item => item.arrivalAt <= first.arrivalAt + MERGE_WINDOW_MS)
    // 服务端单次最多播 4 条；多出来的下一轮再播，不能「出队了却没播」。
    .slice(0, MAX_ANNOUNCE_BATCH);
  const long = batch.filter(
    item => charCount(item.summary) > LONG_RESULT_CHARS && !item.asked && item.askCount < MAX_ASK_TIMES
  );
  if (long.length) return { kind: 'ask-long', taskIds: long.map(item => item.taskId) };

  return { kind: 'speak', taskIds: batch.map(item => item.taskId) };
}

export function markStillTold(state: CallQueueState, taskIds: string[]): CallQueueState {
  const stillTold = { ...state.stillTold };
  for (const id of taskIds) stillTold[id] = true;
  return { ...state, stillTold };
}

/** 记下「已经问过方便听吗」，进入等待答复状态。 */
export function markAsked(
  state: CallQueueState,
  taskIds: string[],
  now: number
): CallQueueState {
  if (!taskIds.length) return state;
  const pending = state.pending.map(item =>
    taskIds.includes(item.taskId) ? { ...item, askCount: item.askCount + 1, arrivalAt: now } : item
  );
  return { ...state, pending, awaitingConsentFor: taskIds[0] };
}

const NEGATIVE = /(不用|不必|不需要|算了|别|不要|等会|等会儿|稍后|待会|待会儿|不方便|现在不行|没空|先不)/;
const POSITIVE = /(好|行|可以|说吧|说|方便|听吧|听|念吧|念|讲吧|讲|嗯|对|是的|没问题|ok)/i;

/** 判断用户这句话是肯定、否定还是别的。先看否定，避免「不用了，好吧」被当成肯定。 */
export function isAffirmative(text: string): boolean {
  const value = String(text || '').trim();
  if (!value) return false;
  if (NEGATIVE.test(value)) return false;
  return POSITIVE.test(value);
}

export function isNegative(text: string): boolean {
  const value = String(text || '').trim();
  if (!value) return false;
  return NEGATIVE.test(value);
}

/**
 * 处理用户对「方便听吗」的答复。
 * granted → 标记可播；declined → 直接丢弃该条（不再追问）；其它 → 解除等待，下次可再问一次。
 */
export function applyConsent(state: CallQueueState, text: string, now: number): ConsentOutcome {
  const target = state.awaitingConsentFor;
  if (!target) return { kind: 'none', state };

  if (isNegative(text)) {
    return {
      kind: 'declined',
      state: {
        ...state,
        pending: state.pending.filter(item => item.taskId !== target),
        awaitingConsentFor: null,
      },
    };
  }

  if (isAffirmative(text)) {
    return {
      kind: 'granted',
      state: {
        ...state,
        pending: state.pending.map(item =>
          item.taskId === target
            // 已获同意：把到达时间往前挪，合并窗口立刻满足，本轮结束就能播。
            ? { ...item, asked: true, arrivalAt: now - MERGE_WINDOW_MS }
            : item
        ),
        awaitingConsentFor: null,
      },
    };
  }

  // 没听清/答非所问：解除等待，留着下一轮再问（最多问两次）。
  return { kind: 'none', state: { ...state, awaitingConsentFor: null } };
}

/** 播报完成：把这些任务移出队列。 */
export function completeAnnouncement(
  state: CallQueueState,
  taskIds: string[]
): CallQueueState {
  const pending = state.pending.filter(item => !taskIds.includes(item.taskId));
  const awaitingConsentFor =
    state.awaitingConsentFor && taskIds.includes(state.awaitingConsentFor)
      ? null
      : state.awaitingConsentFor;
  return { ...state, pending, awaitingConsentFor };
}

export function countPending(state: CallQueueState): number {
  return state.pending.length;
}

function truncate(text: string, max: number): string {
  const chars = Array.from(String(text || ''));
  if (chars.length <= max) return chars.join('');
  return `${chars.slice(0, max).join('')}…`;
}

/**
 * /call/announce 失败时的兜底稿：直接朗读 summary（截断 200 字）。
 * 仍然必须给失败/超时/取消一句话，不能空。
 */
export function fallbackText(state: CallQueueState, taskIds: string[]): string {
  const items = taskIds
    .map(id => state.pending.find(item => item.taskId === id))
    .filter((item): item is QueuedResult => Boolean(item));
  if (!items.length) return '';

  const parts = items.map(item => {
    const status = item.status;
    if (status === 'completed') return item.summary || '这件事做完了';
    if (status === 'failed') return '这件事没查成';
    if (status === 'timed_out') return '这件事超时了';
    if (status === 'cancelled') return '这件事已经取消了';
    return '这件事还在查';
  });
  const text = items.length === 1 ? parts[0] : `有${items.length}件事：${parts.join('；')}`;
  return truncate(text, LONG_RESULT_CHARS);
}
