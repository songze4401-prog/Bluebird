'use strict';

/**
 * 通话模式的提示词与任务摘要（P1）。
 *
 * 只被通话端点使用；普通 /chat 不引用这里，保证通话规则不会漏进日常聊天。
 * 任务进度的翻译只依赖任务已有的 checkpoint / heartbeatAt，不新增存储字段。
 */

const CALL_TOOL_NAMES = Object.freeze([
  'delegate_to_bot',
  'get_bot_task_status',
  'cancel_bot_task',
  'decide_bot_approval',
  'memory_remember',
  'memory_search',
]);

const CALL_CORE_TEXT = `你在打电话。用户能听到你，但看不到文字。
1. 每次回复不超过 2 句话、40 字以内，口语化；不要 Markdown、列表、代码块、表情。
2. 任何查资料、读写文件、执行操作、或耗时超过几秒的事，一律用 delegate_to_bot 派给子代理；
   派完立刻回一句短确认（例如「好，我去查」），不要等结果，也不要描述你打算怎么做。
3. 你只能使用：delegate_to_bot、get_bot_task_status、cancel_bot_task、decide_bot_approval、
   memory_remember、memory_search。不要调用其它工具。
4. 用户问进度时，读下面的任务摘要或用 get_bot_task_status，不要编造状态。
5. 用户说「算了 / 不用了 / 别查了」时，用 cancel_bot_task 取消对应任务。
6. 子代理要发消息、付款、删除等高风险动作时会先停下来问你；把问题原样转达用户，
   得到明确肯定答复后才用 decide_bot_approval 放行；答复含糊就再问一次，不要替用户决定。
7. 任务结果由系统另行播报，你不需要复述。`;

const TERMINAL_STATUSES = Object.freeze([
  'completed',
  'failed',
  'cancelled',
  'timed_out',
  'recovery',
]);

const TASK_BLOCK_MAX = 10;
const GOAL_MAX_CHARS = 40;

function isTerminalStatus(status) {
  return TERMINAL_STATUSES.includes(status);
}

function truncate(text, max) {
  const chars = Array.from(String(text || ''));
  if (chars.length <= max) return chars.join('');
  return `${chars.slice(0, max).join('')}…`;
}

/** 把任务已有字段翻译成一句人话；不新增任何状态词。 */
function progressText(task) {
  if (!task) return '';
  const status = String(task.status || '');
  if (status === 'waiting_approval') return '等你确认';
  if (status === 'queued' || status === 'accepted') return '排队中';
  if (status === 'completed') return '已完成';
  if (status === 'failed') return '失败';
  if (status === 'timed_out') return '超时';
  if (status === 'cancelled') return '已取消';
  if (status === 'recovery') return '恢复中';

  const checkpoint = task.checkpoint && typeof task.checkpoint === 'object'
    ? task.checkpoint
    : {};
  const round = Number.isInteger(checkpoint.round) ? checkpoint.round : 0;
  const phase = typeof checkpoint.phase === 'string' ? checkpoint.phase.trim() : '';
  const rawCalls = checkpoint.toolCalls;
  const toolCalls = Array.isArray(rawCalls)
    ? rawCalls.length
    : Number.isInteger(rawCalls)
      ? rawCalls
      : 0;

  if (round > 0) {
    return `已查 ${round} 轮${phase ? `，当前 ${phase}` : ''}`;
  }
  if (toolCalls > 0) return `正在处理（已执行 ${toolCalls} 次工具）`;
  return '正在处理';
}

/**
 * 本会话未终态任务摘要块；没有任务时返回空字符串（调用方不追加该块）。
 * 按 createdAt 升序，最多 10 条，goal 截断到 40 字。
 */
function buildTaskBlock(tasks) {
  const list = (Array.isArray(tasks) ? tasks : [])
    .filter(task => task && task.taskId && !isTerminalStatus(task.status))
    .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')))
    .slice(0, TASK_BLOCK_MAX);

  if (!list.length) return '';

  const lines = list.map(
    task =>
      `- ${task.taskId}｜${truncate(task.goal, GOAL_MAX_CHARS)}｜${task.status}｜${progressText(task)}`
  );
  return `当前未完成任务（用户可能问起）：\n${lines.join('\n')}`;
}

/** 给 /call/turn 响应用的精简任务视图。 */
function summarizeTasks(tasks) {
  return (Array.isArray(tasks) ? tasks : []).slice(0, 5).map(task => ({
    taskId: task.taskId,
    status: task.status,
    goal: truncate(task.goal, GOAL_MAX_CHARS),
  }));
}

module.exports = {
  CALL_TOOL_NAMES,
  CALL_CORE_TEXT,
  TERMINAL_STATUSES,
  isTerminalStatus,
  progressText,
  buildTaskBlock,
  summarizeTasks,
  truncate,
};
