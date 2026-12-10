/* global process */
/**
 * 通话专用工具的暴露边界与归属校验。
 */
const test = require('node:test');
const assert = require('node:assert');

const agentRuntime = require('../server/agent-runtime');
const callPrompt = require('../server/call-prompt');
const cancelTool = require('../server/tool-cancel-bot-task');
const decideTool = require('../server/tool-decide-bot-approval');
const statusTool = require('../server/tool-task-status');

test('普通聊天策略看不到通话专用工具；通话白名单恰好 6 个', () => {
  const chatNames = agentRuntime.listToolSpecs(null).map(spec => spec.function.name);
  assert.ok(!chatNames.includes('cancel_bot_task'));
  assert.ok(!chatNames.includes('decide_bot_approval'));

  const callNames = agentRuntime
    .listToolSpecs({
      mode: 'bounded_autonomy',
      tools: { allowedTools: [...callPrompt.CALL_TOOL_NAMES] },
    })
    .map(spec => spec.function.name)
    .sort();
  assert.deepEqual(callNames, [
    'cancel_bot_task',
    'decide_bot_approval',
    'delegate_to_bot',
    'get_bot_task_status',
    'memory_remember',
    'memory_search',
  ]);
});

test('取消工具：跨会话一律 task_not_found', () => {
  const result = cancelTool.definition.handler(
    { taskId: 't1' },
    {
      sessionId: 's1',
      getTask: () => ({ taskId: 't1', parentSessionId: 's2' }),
    }
  );
  assert.equal(result.ok, false);
  assert.equal(result.code, 'task_not_found');

  const missing = cancelTool.definition.handler({ taskId: '' }, { sessionId: 's1' });
  assert.equal(missing.code, 'invalid_args');
});

test('审批工具：不存在或不属于当前会话时拒绝', () => {
  const result = decideTool.definition.handler(
    { approvalId: 'a-missing', decision: 'approve' },
    {
      sessionId: 's1',
      callTools: {
        getApproval: () => null,
        approve: () => {},
        reject: () => {},
      },
    }
  );
  assert.equal(result.ok, false);
  assert.equal(result.code, 'approval_not_found');

  const invalid = decideTool.definition.handler(
    { approvalId: 'a1', decision: 'maybe' },
    { sessionId: 's1', callTools: { getApproval: () => null } }
  );
  assert.equal(invalid.code, 'invalid_args');
});

test('任务状态工具返回进度与终态结果摘要', () => {
  const running = statusTool.definition.handler(
    { taskId: 't1' },
    {
      sessionId: 's1',
      getTask: () => ({
        taskId: 't1',
        parentSessionId: 's1',
        status: 'running',
        goal: '查明天天气',
        createdAt: '2026-12-10T00:00:00Z',
        checkpoint: { round: 2, phase: '检索' },
      }),
    }
  );
  assert.equal(running.ok, true);
  assert.equal(running.goal, '查明天天气');
  assert.equal(running.progressText, '已查 2 轮，当前 检索');
  assert.equal(running.resultSummary, null);

  const done = statusTool.definition.handler(
    { taskId: 't2' },
    {
      sessionId: 's1',
      getTask: () => ({
        taskId: 't2',
        parentSessionId: 's1',
        status: 'completed',
        goal: '查天气',
        result: { summary: '明天晴，12 到 20 度。' },
      }),
    }
  );
  assert.equal(done.resultSummary, '明天晴，12 到 20 度。');
});
