/**
 * 用量适配层单测：只验证纯映射与空值语义，不启动服务。
 *
 * 重点：usage 缺失时不能把 0 混进 Token 总量；多模型链路不拆分、不估算；
 * 24 小时窗口必须正好 24 个整点桶，7 天窗口必须 7 个自然日桶。
 */
import { buildUsageWindow, toUsageSnapshot } from '../../lib/adapters/usage';

const NOW = new Date(2026, 11, 15, 12, 0, 0).getTime();

function iso(year: number, month: number, day: number, hour = 10): string {
  return new Date(year, month - 1, day, hour, 0, 0).toISOString();
}

function snapshot(traces: Parameters<typeof toUsageSnapshot>[0], range: '24h' | '7d' = '7d') {
  return toUsageSnapshot(traces, range, NOW, {
    total: traces.length,
    truncated: false,
    disabled: false,
    generatedAt: new Date(NOW).toISOString(),
  });
}

describe('buildUsageWindow', () => {
  it('24 小时是 24 个整点桶，7 天是 7 个自然日桶', () => {
    const hour = buildUsageWindow('24h', NOW);
    expect(hour.granularity).toBe('hour');
    expect(hour.buckets).toHaveLength(24);
    expect(hour.buckets[0].label).toMatch(/^\d{2}:00$/);
    expect(hour.buckets[23].label).toBe('12:00');

    const day = buildUsageWindow('7d', NOW);
    expect(day.granularity).toBe('day');
    expect(day.buckets).toHaveLength(7);
    expect(day.buckets[6].label).toBe('12/15');
    // 从 12/9 零点整开始，首日不会是半天。
    expect(day.buckets[0].label).toBe('12/9');
    expect(new Date(day.from).getHours()).toBe(0);
  });
});

describe('toUsageSnapshot', () => {
  const traces = [
    {
      trace_id: 'tr_1',
      started_at: iso(2026, 12, 10),
      model: { calls: 2, total_tokens: 1200, model_ids: ['deepseek-flash'] },
    },
    {
      trace_id: 'tr_2',
      started_at: iso(2026, 12, 12),
      model: { calls: 1, total_tokens: 800, model_ids: ['deepseek-flash', 'xing'] },
    },
    {
      trace_id: 'tr_3',
      started_at: iso(2026, 12, 12),
      model: { calls: 1, total_tokens: null, model_ids: ['deepseek-flash'] },
    },
    // HTTP 链路：没有模型调用，不参与用量统计。
    {
      trace_id: 'tr_4',
      started_at: iso(2026, 12, 12),
      model: { calls: 0, total_tokens: null, model_ids: [] },
    },
  ];

  it('Token 按天落到对应柱子，HTTP 链路被跳过', () => {
    const view = snapshot(traces);
    expect(view.bars).toHaveLength(7);
    expect(view.bars.map((bar) => bar.tokens)).toEqual([0, 1200, 0, 800, 0, 0, 0]);
    expect(view.totalTokens).toBe(2000);
    expect(view.requests).toBe(4);
    expect(view.peak?.label).toBe('12/10');
    expect(view.tracesScanned).toBe(4);
    expect(view.tracesWithUsage).toBe(2);
  });

  it('usage 缺失只计数，不把 0 记进 Token 曲线', () => {
    const view = snapshot(traces);
    expect(view.usageMissing).toBe(1);
    expect(view.totalTokens).toBe(2000);
    // 缺失的调用链仍算活跃与请求，只是没有 Token。
    expect(view.activeDays).toBe(2);
    expect(view.activeTotalDays).toBe(7);
  });

  it('多模型链路单独成行，不拆分到具体模型', () => {
    const view = snapshot(traces);
    const byId = Object.fromEntries(view.models.map((model) => [model.id, model]));
    expect(byId['deepseek-flash'].tokens).toBe(1200);
    expect(byId['__multi__'].tokens).toBe(800);
    expect(byId['deepseek-flash'].share).toBeCloseTo(0.6);
    expect(byId['__multi__'].share).toBeCloseTo(0.4);
    expect(view.models.reduce((sum, model) => sum + model.share, 0)).toBeCloseTo(1);
  });

  it('没有调用链时全部为 0 / 空，不伪造峰值', () => {
    const view = snapshot([]);
    expect(view.totalTokens).toBe(0);
    expect(view.peak).toBeNull();
    expect(view.models).toEqual([]);
    expect(view.activeDays).toBe(0);
  });

  it('监控关闭时保留 disabled 标记，页面据此提示未开启', () => {
    const view = toUsageSnapshot([], '7d', NOW, {
      total: 0,
      truncated: false,
      disabled: true,
      generatedAt: new Date(NOW).toISOString(),
    });
    expect(view.disabled).toBe(true);
    expect(view.requests).toBe(0);
  });
});
