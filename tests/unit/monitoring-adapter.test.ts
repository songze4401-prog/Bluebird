/**
 * 系统监控适配层单测：只验证纯映射与空值语义，不启动服务。
 *
 * 重点覆盖「没有样本」的四种表达：null → 「—」、data_status no_data → 无样本、
 * token 缺失 → 未知、恢复演练未知 → 未知。这些是系统页最容易退化成「假 0」的地方。
 */
import {
  formatMonitoringValue,
  monitoringUnitLabel,
  toAlertView,
  toHealthHead,
  toMonitoringCards,
  toStorageRows,
  toTraceDetailView,
  toTraceView,
  toTrendView,
} from '../../lib/adapters/monitoring';

describe('formatMonitoringValue', () => {
  it('空值显示占位符而不是 0', () => {
    expect(formatMonitoringValue(null, 'ratio')).toBe('—');
    expect(formatMonitoringValue(undefined, 'tokens')).toBe('—');
  });

  it('ratio 是 0..1 小数，转成百分比', () => {
    expect(formatMonitoringValue(0.972, 'ratio')).toBe('97.2%');
    expect(formatMonitoringValue(1, 'ratio')).toBe('100%');
    expect(formatMonitoringValue(0, 'ratio')).toBe('0%');
  });

  it('耗时与 Token 走可读单位', () => {
    expect(formatMonitoringValue(850, 'ms')).toBe('850ms');
    expect(formatMonitoringValue(2400, 'ms')).toBe('2.4s');
    expect(formatMonitoringValue(1248, 'tokens')).toBe('1.2K');
    expect(formatMonitoringValue(2_000_000, 'tokens')).toBe('2M');
  });

  it('计数带千分位，数组值用斜杠连接', () => {
    expect(formatMonitoringValue(1248, 'requests')).toBe('1,248');
    expect(formatMonitoringValue([10, 8, null, 5], 'items')).toBe('10/8/—/5');
  });

  it('状态枚举翻译成中文，未知状态原样返回', () => {
    expect(formatMonitoringValue('ok', 'state')).toBe('正常');
    expect(formatMonitoringValue('degraded', 'state')).toBe('降级');
    expect(formatMonitoringValue('weird', 'state')).toBe('weird');
  });

  it('单位枚举翻译成页面文案', () => {
    expect(monitoringUnitLabel('tasks')).toBe('个任务');
    expect(monitoringUnitLabel('writes')).toBe('次写入');
    expect(monitoringUnitLabel('ratio')).toBe('');
  });
});

describe('toHealthHead', () => {
  it('ok 显示系统运行正常', () => {
    const head = toHealthHead({ status: 'ok', generated_at: '2026-12-15T02:00:00.000Z' });
    expect(head.status).toBe('ok');
    expect(head.statusLabel).toBe('系统运行正常');
    expect(head.statusNote).toContain('更新于');
  });

  it('degraded 把原因码翻成可读原因', () => {
    const head = toHealthHead({
      status: 'degraded',
      reasons: ['monitoring_write_failures'],
      generated_at: '2026-12-15T02:00:00.000Z',
    });
    expect(head.statusLabel).toBe('系统降级运行');
    expect(head.statusNote).toContain('监控写盘失败');
  });

  it('no_data 不等于健康', () => {
    const head = toHealthHead({ status: 'no_data' });
    expect(head.status).toBe('no_data');
    expect(head.statusLabel).toBe('暂无监控数据');
  });

  it('缺失或未知状态按监控关闭处理，不显示为健康', () => {
    expect(toHealthHead(null).status).toBe('disabled');
    expect(toHealthHead({ status: 'mystery' }).statusLabel).toBe('监控未开启');
  });
});

describe('toMonitoringCards', () => {
  it('按 data_status 标记无样本，单位翻译成中文', () => {
    const cards = toMonitoringCards({
      cards: [
        {
          key: 'agent',
          title: 'Agent 任务',
          data_status: 'no_data',
          primary: { label: '任务数', value: 0, unit: 'tasks' },
          metrics: [{ label: '成功率', value: null, unit: 'ratio' }],
        },
      ],
    });
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      id: 'agent',
      dataStatus: 'no_data',
      value: '0',
      unit: '个任务',
    });
    expect(cards[0].metrics[0].value).toBe('—');
  });
});

describe('toTrendView', () => {
  it('缺失的序列给空点集，三条线共用一个 max', () => {
    const view = toTrendView(
      {
        series: [
          { name: 'http_requests_total', points: [{ count: 3 }, { count: 7 }] },
          { name: 'model_requests_total', points: [{ count: 1 }, { count: 2 }] },
        ],
      },
      '1h',
      Date.parse('2026-12-15T02:00:00.000Z')
    );
    expect(view.series.map((item) => item.id)).toEqual(['http', 'model', 'tool']);
    expect(view.series[0].points).toEqual([3, 7]);
    expect(view.series[2].points).toEqual([]);
    expect(view.max).toBe(7);
    expect(view.fromLabel).toMatch(/^\d{2}:\d{2}$/);
  });

  it('7 天区间用 MM-DD 轴标', () => {
    const view = toTrendView(null, '7d', Date.parse('2026-12-15T02:00:00.000Z'));
    expect(view.toLabel).toMatch(/^\d{2}-\d{2}$/);
    expect(view.max).toBe(1);
  });
});

describe('toTraceView', () => {
  it('没有模型 id 的 HTTP 链路回落到请求名', () => {
    const trace = toTraceView({
      trace_id: 'tr_1',
      name: 'request',
      status: 'failed',
      duration_ms: 1,
      started_at: '2026-12-15T02:00:00.000Z',
      model: { model_ids: [], total_tokens: null },
    });
    expect(trace.model).toBe('HTTP 请求');
    expect(trace.warn).toBe(true);
    expect(trace.durationLabel).toBe('1ms');
    expect(trace.tokensLabel).toBe('未知');
  });

  it('监控自身的 http.request 链路同样显示为 HTTP 请求', () => {
    const trace = toTraceView({
      trace_id: 'tr_2',
      name: 'http.request',
      status: 'success',
      duration_ms: 0,
      started_at: '2026-12-15T02:00:00.000Z',
      model: { model_ids: [], total_tokens: null },
    });
    expect(trace.model).toBe('HTTP 请求');
    expect(trace.warn).toBe(false);
  });
});

describe('toStorageRows', () => {
  it('备份缺失显示未配置，恢复演练未知保持未知', () => {
    const rows = toStorageRows({
      storage: { retained_events: 15376, retained_traces: 2000 },
      counters: { write_failures: 0, queue_dropped: 3 },
      backup: { last_success_at: null, restore_drill: 'unknown' },
    });
    const byId = Object.fromEntries(rows.map((row) => [row.id, row.value]));
    expect(byId.events).toBe('15,376');
    expect(byId.traces).toBe('2,000');
    expect(byId['queue-drops']).toBe('3');
    expect(byId.backup).toBe('未配置');
    expect(byId['restore-drill']).toBe('未知');
  });
});

describe('toAlertView', () => {
  it('告警来源带状态前缀，等级用后端 severity', () => {
    const alert = toAlertView({
      alert_id: 'al_1',
      rule_id: 'core_request_failure_rate',
      rule_name: '请求失败率',
      severity: 'P1',
      status: 'firing',
      triggered_at: '2026-12-15T02:00:00.000Z',
    });
    expect(alert.level).toBe('P1');
    expect(alert.code).toBe('core_request_failure_rate');
    expect(alert.source).toContain('firing');
    expect(alert.timeLabel).toMatch(/^\d{2}:\d{2}$/);
  });
});

describe('toTraceDetailView', () => {
  it('详情缺失返回 null，由页面提示过期', () => {
    expect(toTraceDetailView(null)).toBeNull();
    expect(toTraceDetailView({ ok: false })).toBeNull();
  });

  it('consumed 固定未采集，工具调用按成功/总数展示', () => {
    const view = toTraceDetailView({
      ok: true,
      trace: {
        trace_id: 'tr_2',
        status: 'success',
        duration_ms: 1800,
        started_at: '2026-12-15T02:00:00.000Z',
        model: { model_ids: ['deepseek-v4-pro'], total_tokens: 980 },
        tools: { executed: 2, succeeded: 1 },
        stages: { candidate: 10, selected: 8, accepted: 6, injected: 5, sent: 4 },
      },
    });
    expect(view).not.toBeNull();
    expect(view?.model).toBe('deepseek-v4-pro');
    expect(view?.statusLabel).toBe('成功');
    expect(view?.toolsLabel).toBe('1 / 2 成功');
    expect(view?.tokensLabel).toBe('980 tokens');
    expect(view?.stages.find((stage) => stage.key === 'consumed')?.value).toBe('未采集');
    expect(view?.stages.find((stage) => stage.key === 'candidate')?.value).toBe('10');
  });
});
