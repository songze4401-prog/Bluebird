'use strict';

/**
 * 通话专用工具：取消当前会话派发的子 Agent 任务。
 *
 * 只在通话白名单里暴露（callOnly），普通 /chat 的默认策略不包含它，
 * 因此不会改变日常聊天的工具集合。
 */

function validate(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, error: '参数必须是 JSON 对象' };
  }
  const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
  if (!taskId) return { ok: false, error: '缺少必填参数 taskId' };
  return { ok: true, args: { taskId } };
}

const definition = Object.freeze({
  name: 'cancel_bot_task',
  description:
    '取消当前会话派发的子 Agent 任务（真中断）。只能取消本会话通过 delegate_to_bot 创建的任务；' +
    '用户说「算了 / 不用了 / 别查了」时使用。',
  parameters: Object.freeze({
    type: 'object',
    properties: Object.freeze({
      taskId: Object.freeze({ type: 'string', description: '要取消的 taskId' }),
    }),
    required: Object.freeze(['taskId']),
  }),
  timeoutMs: 3000,
  readOnly: false,
  risk: 'reversible_write',
  callOnly: true,
  validate,
  handler(args, context) {
    const checked = validate(args);
    if (!checked.ok) return { ok: false, code: 'invalid_args', error: checked.error };

    const sessionId =
      context && typeof context.sessionId === 'string' ? context.sessionId.trim() : '';
    const getTask = context && typeof context.getTask === 'function' ? context.getTask : null;
    if (!sessionId) return { ok: false, code: 'session_required', error: '取消失败：缺少当前会话' };
    if (!getTask) {
      return { ok: false, code: 'task_lookup_unavailable', error: '取消失败：任务查询不可用' };
    }

    const task = getTask(checked.args.taskId);
    if (!task || task.parentSessionId !== sessionId) {
      return { ok: false, code: 'task_not_found', error: '任务不存在或不属于当前会话' };
    }

    try {
      const callTools = context && context.callTools;
      if (!callTools || typeof callTools.cancelTask !== 'function') {
        return { ok: false, code: 'tool_unavailable', error: '取消失败：运行时未注入取消能力' };
      }
      callTools.cancelTask(checked.args.taskId);
      return {
        ok: true,
        taskId: checked.args.taskId,
        status: 'cancelled',
        summary: `已取消任务 ${checked.args.taskId}`,
      };
    } catch (error) {
      return {
        ok: false,
        code: (error && error.code) || 'cancel_failed',
        error: (error && error.message) || '取消任务失败',
      };
    }
  },
});

module.exports = { definition, validate };
