'use strict';

/**
 * 通话专用工具：对当前会话的待审批做口头放行 / 拒绝。
 *
 * 安全边界：
 * - 只能处理 sessionId 与当前会话一致的审批；
 * - 只在通话白名单暴露（callOnly），普通 /chat 不包含；
 * - 审计 actor 固定为 voice，便于区分「点按钮」与「口头确认」；
 * - 模型不得在用户未明确答复时调用——这条写在通话 system 块里，工具层不做语义判断。
 */

function validate(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, error: '参数必须是 JSON 对象' };
  }
  const approvalId =
    typeof args.approvalId === 'string' ? args.approvalId.trim() : '';
  if (!approvalId) return { ok: false, error: '缺少必填参数 approvalId' };
  if (args.decision !== 'approve' && args.decision !== 'reject') {
    return { ok: false, error: 'decision 只能是 approve 或 reject' };
  }
  return { ok: true, args: { approvalId, decision: args.decision } };
}

const definition = Object.freeze({
  name: 'decide_bot_approval',
  description:
    '对当前会话的待审批操作做放行或拒绝。只在用户明确答复后才调用；' +
    '答复含糊时先追问，不得替用户决定。',
  parameters: Object.freeze({
    type: 'object',
    properties: Object.freeze({
      approvalId: Object.freeze({ type: 'string', description: '待审批的 approvalId' }),
      decision: Object.freeze({
        type: 'string',
        enum: ['approve', 'reject'],
        description: 'approve=放行，reject=拒绝',
      }),
    }),
    required: Object.freeze(['approvalId', 'decision']),
  }),
  timeoutMs: 5000,
  readOnly: false,
  risk: 'reversible_write',
  callOnly: true,
  validate,
  handler(args, context) {
    const checked = validate(args);
    if (!checked.ok) return { ok: false, code: 'invalid_args', error: checked.error };

    const sessionId =
      context && typeof context.sessionId === 'string' ? context.sessionId.trim() : '';
    if (!sessionId) {
      return { ok: false, code: 'session_required', error: '审批失败：缺少当前会话' };
    }

    try {
      const callTools = context && context.callTools;
      if (!callTools || typeof callTools.getApproval !== 'function') {
        return { ok: false, code: 'tool_unavailable', error: '审批失败：运行时未注入审批能力' };
      }
      const approval = callTools.getApproval(checked.args.approvalId);
      if (!approval || approval.sessionId !== sessionId) {
        return { ok: false, code: 'approval_not_found', error: '审批不存在或不属于当前会话' };
      }
      if (approval.status !== 'pending') {
        return {
          ok: false,
          code: 'approval_not_pending',
          error: `审批当前状态为 ${approval.status}，不能再次裁决`,
        };
      }

      const settled =
        checked.args.decision === 'approve'
          ? callTools.approve(checked.args.approvalId, { actor: 'voice', reason: 'voice_call' })
          : callTools.reject(checked.args.approvalId, { actor: 'voice', reason: 'voice_call' });

      return {
        ok: true,
        approvalId: settled.approvalId,
        status: settled.status,
        taskId: settled.taskId || null,
        summary:
          checked.args.decision === 'approve'
            ? `已放行审批 ${settled.approvalId}`
            : `已拒绝审批 ${settled.approvalId}`,
      };
    } catch (error) {
      return {
        ok: false,
        code: (error && error.code) || 'approval_failed',
        error: (error && error.message) || '审批操作失败',
      };
    }
  },
});

module.exports = { definition, validate };
