/// <reference types="jest" />

import {
  agentStepLabel,
  applyToolStreamEvent,
  formatStepDuration,
  pendingSteps,
  stepsOverview,
  toAgentSteps,
} from '../../app/v9/data/agent-steps';

describe('agent-steps 数据层', () => {
  it('toAgentSteps 只保留合法步骤并归一 durationMs', () => {
    expect(toAgentSteps(undefined)).toBeUndefined();
    expect(toAgentSteps([])).toBeUndefined();
    expect(toAgentSteps('not-an-array')).toBeUndefined();

    const steps = toAgentSteps([
      { name: 'web_search', ok: true, summary: '找到 8 条结果', durationMs: 820 },
      { name: '', ok: true, summary: '无名步骤' },
      null,
      { ok: true, summary: '缺 name' },
      { name: 'workspace_read', ok: false, summary: 42, durationMs: -3 },
    ]);

    expect(steps).toEqual([
      { name: 'web_search', ok: true, summary: '找到 8 条结果', durationMs: 820 },
      { name: 'workspace_read', ok: false, summary: '', durationMs: 0 },
    ]);
  });

  it('未知工具保留原始标识，不隐藏', () => {
    expect(agentStepLabel('web_search')).toBe('搜索网页');
    expect(agentStepLabel('delegate_to_bot')).toBe('派发子代理');
    expect(agentStepLabel('system_info')).toBe('查看系统信息');
    expect(agentStepLabel('brand_new_tool')).toBe('brand_new_tool');
  });

  it('tool_start / tool_end 按 callId 配对并计算耗时', () => {
    let steps = applyToolStreamEvent([], {
      type: 'tool_start',
      name: 'web_search',
      callId: 'c1',
    }, 1000);

    expect(steps).toHaveLength(1);
    expect(steps[0]).toMatchObject({ name: 'web_search', running: true, ok: false });

    // 重复的 start 不新增第二条。
    steps = applyToolStreamEvent(steps, {
      type: 'tool_start',
      name: 'web_search',
      callId: 'c1',
    }, 1100);
    expect(steps).toHaveLength(1);

    steps = applyToolStreamEvent(steps, {
      type: 'tool_end',
      name: 'web_search',
      callId: 'c1',
      ok: true,
      summary: '找到 8 条结果',
    }, 1820);

    expect(steps[0]).toMatchObject({
      ok: true,
      summary: '找到 8 条结果',
      running: false,
      durationMs: 820,
    });
  });

  it('tool_end 先到（丢帧）时补一条已完成记录', () => {
    const steps = applyToolStreamEvent([], {
      type: 'tool_end',
      name: 'workspace_read',
      callId: 'ghost',
      ok: false,
      summary: '文件不存在',
    });

    expect(steps).toEqual([
      {
        callId: 'ghost',
        name: 'workspace_read',
        ok: false,
        summary: '文件不存在',
      },
    ]);
  });

  it('stepsOverview 统计失败、待确认、进行中与总耗时', () => {
    const overview = stepsOverview([
      { name: 'a', ok: true, summary: '', durationMs: 120, running: false },
      { name: 'b', ok: false, summary: '', durationMs: 80, running: false },
      { name: 'c', ok: false, summary: '', running: true },
      {
        name: 'd',
        ok: true,
        summary: '',
        pendingConfirmation: { id: 'p1', path: 'notes.md', mode: 'create', bytes: 12 },
      },
    ]);

    expect(overview).toEqual({
      total: 4,
      failed: 1,
      pending: 1,
      running: 1,
      durationMs: 200,
    });
  });

  it('toAgentSteps 保留等待确认的写操作元数据', () => {
    const steps = toAgentSteps([
      {
        name: 'workspace_write',
        ok: true,
        summary: '等待确认写入',
        pendingConfirmation: { id: 'p1', path: 'notes/today.md', mode: 'create', bytes: 2100 },
      },
    ]);

    expect(steps?.[0].pendingConfirmation).toEqual({
      id: 'p1',
      path: 'notes/today.md',
      mode: 'create',
      bytes: 2100,
    });
  });

  it('按量级格式化耗时', () => {
    expect(formatStepDuration(820)).toBe('820ms');
    expect(formatStepDuration(1200)).toBe('1.2s');
    expect(formatStepDuration(65_000)).toBe('1m 05s');
    expect(formatStepDuration(Number.NaN)).toBe('');
  });
});

describe('待确认步骤（P3）', () => {
  it('toAgentSteps 解析 op 与 resolved；老记录缺 op 时不编造字段', () => {
    const steps = toAgentSteps([
      {
        name: 'workspace_edit',
        ok: false,
        summary: '',
        pendingConfirmation: { id: 'wsw_a', op: 'edit', path: 'a.md', mode: 'edit', bytes: 12 },
        resolved: 'confirmed',
      },
      {
        name: 'workspace_write',
        ok: false,
        summary: '',
        pendingConfirmation: { id: 'wsw_b', path: 'b.md', mode: 'create', bytes: 3 },
      },
      {
        name: 'workspace_delete',
        ok: false,
        summary: '',
        pendingConfirmation: { id: 'wsw_c', op: 'delete', path: 'c.md', mode: 'soft_delete', bytes: 0 },
        resolved: 'bogus',
      },
    ]);

    expect(steps?.[0].pendingConfirmation?.op).toBe('edit');
    expect(steps?.[0].resolved).toBe('confirmed');
    expect(steps?.[1].pendingConfirmation && 'op' in steps[1].pendingConfirmation).toBe(false);
    expect(steps?.[1].resolved).toBeUndefined();
    expect(steps?.[2].resolved).toBeUndefined();
  });

  it('stepsOverview 不把已解决的待确认步骤计入 pending', () => {
    const steps = toAgentSteps([
      { name: 'workspace_edit', ok: false, summary: '', pendingConfirmation: { id: 'w1', path: 'a.md', mode: 'edit', bytes: 1 } },
      {
        name: 'workspace_move',
        ok: false,
        summary: '',
        pendingConfirmation: { id: 'w2', path: 'b.md', mode: 'move', bytes: 0 },
        resolved: 'rejected',
      },
    ])!;

    expect(stepsOverview(steps).pending).toBe(1);
  });

  it('pendingSteps 只返回未解决且不在运行的待确认步骤', () => {
    const steps = toAgentSteps([
      { name: 'workspace_edit', ok: false, summary: '', pendingConfirmation: { id: 'w1', path: 'a.md', mode: 'edit', bytes: 1 } },
      {
        name: 'workspace_move',
        ok: false,
        summary: '',
        pendingConfirmation: { id: 'w2', path: 'b.md', mode: 'move', bytes: 0 },
        resolved: 'confirmed',
      },
      { name: 'workspace_read', ok: true, summary: '读取' },
    ])!;

    expect(pendingSteps(steps).map((step) => step.pendingConfirmation?.id)).toEqual(['w1']);
  });
});
