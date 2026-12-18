/**
 * 系统监控数据源：把只读 /monitoring/* 的返回映射成系统页可直接渲染的视图。
 *
 * 这里只做取数与纯映射：所有格式化函数单独导出，单测不需要起服务。
 * 空值语义严格跟随后端契约：没有样本显示「—」/「无样本」，绝不写成 0 或 100%。
 */
import type {
  V9MonitoringAlertView,
  V9MonitoringCardView,
  V9MonitoringHealthStatus,
  V9MonitoringRange,
  V9MonitoringSnapshot,
  V9MonitoringSource,
  V9MonitoringStorageRowView,
  V9MonitoringTraceDetailView,
  V9MonitoringTraceStageView,
  V9MonitoringTraceView,
  V9MonitoringTrendView,
} from '../../app/v9/backend/types';
import { apiFetch } from '../api/client';
import { API_PATHS } from '../api/endpoints';

import { isLive } from './live';

// 7 天正好等于后端 maxQueryRangeHours 默认上限（168h），不能再多算 1ms。
const RANGE_MS: Record<V9MonitoringRange, number> = {
  '1h': 60 * 60 * 1000,
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
};

// 趋势图三条线：与页面图例「HTTP / 模型 / 工具」一一对应。
const TREND_SERIES = [
  { id: 'http', name: 'http_requests_total', label: 'HTTP' },
  { id: 'model', name: 'model_requests_total', label: '模型' },
  { id: 'tool', name: 'tool_calls_total', label: '工具' },
] as const;

const HEALTH_REASON_LABEL: Record<string, string> = {
  monitoring_write_failures: '监控写盘失败',
  monitoring_events_dropped_or_invalid: '事件被丢弃或非法',
  monitoring_metric_or_alert_errors: '指标/告警计算异常',
  monitoring_not_initialized: '监控未初始化',
};

const STATE_LABEL: Record<string, string> = {
  ok: '正常',
  degraded: '降级',
  no_data: '无数据',
  disabled: '已关闭',
};

const TRACE_STATUS_LABEL: Record<string, string> = {
  success: '成功',
  partial_success: '部分成功',
  failed: '失败',
  timeout: '超时',
  cancelled: '取消',
  denied: '拒绝',
  skipped: '跳过',
  no_result: '无结果',
  needs_confirmation: '待确认',
  unknown: '未知',
};

type RawPrimary = { label?: string; value?: unknown; unit?: string };
type RawCardMetric = { label?: string; value?: unknown; unit?: string; approximate?: boolean };
type RawCard = {
  key?: string;
  title?: string;
  data_status?: string;
  primary?: RawPrimary;
  metrics?: RawCardMetric[];
};

type RawOverview = {
  ok?: boolean;
  data_status?: string;
  cards?: RawCard[];
  alerts?: { firing?: number };
};

type RawMetricSeries = { name?: string; points?: { ts?: string; count?: number }[] };
type RawMetrics = { ok?: boolean; series?: RawMetricSeries[] };

type RawTrace = {
  trace_id?: string;
  name?: string;
  started_at?: string;
  duration_ms?: number | null;
  status?: string;
  model?: { model_ids?: string[]; total_tokens?: number | null; calls?: number; rounds?: number };
  tools?: { executed?: number; succeeded?: number; failed?: number };
  stages?: Record<string, number | null>;
};

type RawTraces = { ok?: boolean; items?: RawTrace[]; total?: number };

type RawAlert = {
  alert_id?: string;
  rule_id?: string;
  rule_name?: string;
  severity?: string;
  status?: string;
  triggered_at?: string;
};

type RawAlerts = { ok?: boolean; items?: RawAlert[]; total?: number };

type RawHealth = {
  status?: string;
  reasons?: string[];
  generated_at?: string;
  storage?: {
    retained_events?: number;
    retained_traces?: number;
    retained_alerts?: number;
  };
  counters?: { write_failures?: number; queue_dropped?: number };
  backup?: { exists?: boolean; last_success_at?: string | null; restore_drill?: string | null };
  alerting?: { notifications?: { configured?: boolean } };
};

type RawTraceDetail = { ok?: boolean; trace?: RawTrace; events?: unknown[] };

/** 千分位整数：1,248。 */
export function formatInteger(value: number): string {
  if (!Number.isFinite(value)) return '—';
  return String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/** 耗时：1000ms 以下按毫秒，以上换成秒（保留一位）。 */
export function formatDuration(value: number): string {
  if (!Number.isFinite(value) || value < 0) return '—';
  if (value < 1000) return `${Math.round(value)}ms`;
  return `${(value / 1000).toFixed(1).replace(/\.0$/, '')}s`;
}

/** Token 数：≥1M 用 M，≥1000 用 K，与输入卡上下文面板同一套口径。 */
export function formatTokenCount(value: number): string {
  if (!Number.isFinite(value) || value < 0) return '—';
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
  if (value >= 1000) return `${(value / 1000).toFixed(1).replace(/\.0$/, '')}K`;
  return String(Math.round(value));
}

/** 本地时钟 HH:MM；非法或缺失返回「—」。 */
export function formatClock(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return '—';
  return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
}

/** 本地时间 MM-DD HH:MM：备份时间这类跨天信息用。 */
export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return '—';
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const clock = date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  return `${month}-${day} ${clock}`;
}

function formatShortDate(iso: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return '—';
  return `${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

/** 卡片主值的单位文案（后端 unit 是机器枚举，页面要中文）。 */
export function monitoringUnitLabel(unit: string): string {
  switch (unit) {
    case 'tasks':
      return '个任务';
    case 'requests':
      return '次请求';
    case 'calls':
      return '次调用';
    case 'writes':
      return '次写入';
    case 'searches':
      return '次检索';
    case 'builds':
      return '次构建';
    case 'connections':
      return '条连接';
    case 'events':
      return '个事件';
    case 'alerts':
      return '条告警';
    case 'state':
      return '状态';
    default:
      return '';
  }
}

/**
 * 指标值格式化：null 一律「—」；ratio 是 0..1 的小数，转百分比。
 * 数组值（如五阶段计数）用斜杠连接。
 */
export function formatMonitoringValue(value: unknown, unit: string): string {
  if (value === null || value === undefined) return '—';
  if (Array.isArray(value)) {
    return value.map((item) => (typeof item === 'number' ? String(item) : '—')).join('/');
  }
  if (typeof value === 'string') {
    if (unit === 'timestamp') return formatDateTime(value);
    if (unit === 'state') return STATE_LABEL[value] ?? value;
    return value;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  if (unit === 'ratio') return `${(value * 100).toFixed(1).replace(/\.0$/, '')}%`;
  if (unit === 'ms') return formatDuration(value);
  if (unit === 'tokens') return formatTokenCount(value);
  if (unit === 'timestamp') return value > 0 ? formatDateTime(new Date(value).toISOString()) : '—';
  return formatInteger(value);
}

/** 健康头：ok / degraded / no_data / disabled 四种状态各有一句明确文案。 */
export function toHealthHead(health: RawHealth | null): {
  status: V9MonitoringHealthStatus;
  statusLabel: string;
  statusNote: string;
  updatedLabel: string;
} {
  const raw = health?.status;
  const status: V9MonitoringHealthStatus =
    raw === 'ok' || raw === 'degraded' || raw === 'no_data' || raw === 'disabled' ? raw : 'disabled';
  const updatedLabel = formatClock(health?.generated_at);
  const reasons = (health?.reasons ?? []).map((reason) => HEALTH_REASON_LABEL[reason] ?? reason);

  if (status === 'ok') {
    return {
      status,
      statusLabel: '系统运行正常',
      statusNote: `数据采集中 · 更新于 ${updatedLabel}`,
      updatedLabel,
    };
  }
  if (status === 'degraded') {
    return {
      status,
      statusLabel: '系统降级运行',
      statusNote: `${reasons.join('、') || '监控自检异常'} · 更新于 ${updatedLabel}`,
      updatedLabel,
    };
  }
  if (status === 'no_data') {
    return {
      status,
      statusLabel: '暂无监控数据',
      statusNote: `窗口内还没有样本 · 更新于 ${updatedLabel}`,
      updatedLabel,
    };
  }
  return {
    status,
    statusLabel: '监控未开启',
    statusNote: 'BLUEBIRD_MONITORING=0 时监控关闭，不能显示为健康',
    updatedLabel,
  };
}

/** 总览 8 张卡：key 直接做 testID，data_status 决定是否标「无样本」。 */
export function toMonitoringCards(overview: RawOverview | null): V9MonitoringCardView[] {
  return (overview?.cards ?? []).map((card) => {
    const unit = card.primary?.unit ?? '';
    const dataStatus =
      card.data_status === 'ok' ? 'ok' : card.data_status === 'disabled' ? 'disabled' : 'no_data';
    return {
      id: card.key ?? 'card',
      title: card.title ?? '未命名',
      dataStatus,
      value: formatMonitoringValue(card.primary?.value, unit),
      unit: monitoringUnitLabel(unit),
      metrics: (card.metrics ?? []).map((metric) => ({
        label: metric.label ?? '',
        value: formatMonitoringValue(metric.value, metric.unit ?? ''),
        approximate: metric.approximate === true,
      })),
    };
  });
}

function trendAxis(range: V9MonitoringRange, now: number): { from: string; mid: string; to: string } {
  if (range === '7d') {
    return {
      from: formatShortDate(new Date(now - RANGE_MS[range]).toISOString()),
      mid: formatShortDate(new Date(now - RANGE_MS[range] / 2).toISOString()),
      to: formatShortDate(new Date(now).toISOString()),
    };
  }
  return {
    from: formatClock(new Date(now - RANGE_MS[range]).toISOString()),
    mid: formatClock(new Date(now - RANGE_MS[range] / 2).toISOString()),
    to: formatClock(new Date(now).toISOString()),
  };
}

/** 趋势：三条序列共享纵轴上限，避免各自缩放造成误读。 */
export function toTrendView(raw: RawMetrics | null, range: V9MonitoringRange, now: number): V9MonitoringTrendView {
  const series = TREND_SERIES.map((target) => {
    const found = (raw?.series ?? []).find((item) => item.name === target.name);
    const points = (found?.points ?? []).map((point) => Math.max(0, Number(point.count) || 0));
    return { id: target.id, label: target.label, points };
  });
  const max = Math.max(1, ...series.map((item) => Math.max(0, ...item.points)));
  const axis = trendAxis(range, now);
  return { series, fromLabel: axis.from, midLabel: axis.mid, toLabel: axis.to, max };
}

export function toTraceView(item: RawTrace): V9MonitoringTraceView {
  const modelIds = item.model?.model_ids ?? [];
  const rawName = item.name || '';
  // 没有模型 id 的链路是纯 HTTP 请求（包含监控查询自身），统一显示成「HTTP 请求」。
  const model =
    modelIds.length > 0
      ? modelIds.join(' / ')
      : rawName === 'request' || rawName.startsWith('http')
        ? 'HTTP 请求'
        : rawName || '请求';
  const status = item.status || 'unknown';
  const tokens = item.model?.total_tokens;
  return {
    id: item.trace_id || '',
    model,
    status,
    warn: status !== 'success',
    timeLabel: formatClock(item.started_at),
    durationLabel:
      item.duration_ms === null || item.duration_ms === undefined ? '进行中' : formatDuration(item.duration_ms),
    tokensLabel: typeof tokens === 'number' ? `${formatTokenCount(tokens)} tokens` : '未知',
  };
}

export function toAlertView(item: RawAlert): V9MonitoringAlertView {
  const code = item.rule_id || item.alert_id || 'alert';
  const status = item.status === 'resolved' ? 'resolved' : 'firing';
  return {
    id: item.alert_id || code,
    level: item.severity || 'INFO',
    code,
    source: item.rule_name ? `${status} · ${item.rule_name}` : status,
    timeLabel: formatClock(item.triggered_at),
  };
}

/** 存储与备份 6 行：与 /monitoring/health 的保留量、计数器、备份状态一一对应。 */
export function toStorageRows(health: RawHealth | null): V9MonitoringStorageRowView[] {
  const storage = health?.storage ?? {};
  const counters = health?.counters ?? {};
  const backup = health?.backup ?? {};
  const drill = backup.restore_drill;
  return [
    { id: 'events', label: '保留事件', value: formatInteger(storage.retained_events ?? 0) },
    { id: 'traces', label: '保留调用链', value: formatInteger(storage.retained_traces ?? 0) },
    { id: 'write-failures', label: '写盘失败', value: formatInteger(counters.write_failures ?? 0) },
    { id: 'queue-drops', label: '队列丢弃', value: formatInteger(counters.queue_dropped ?? 0) },
    {
      id: 'backup',
      label: '最近备份成功',
      value: backup.last_success_at ? formatDateTime(backup.last_success_at) : '未配置',
    },
    {
      id: 'restore-drill',
      label: '恢复演练',
      value: !drill || drill === 'unknown' ? '未知' : drill,
    },
  ];
}

/** 调用链详情：六个阶段 + 顶部四项指标，全部来自同一份 trace 记录。 */
export function toTraceDetailView(payload: RawTraceDetail | null): V9MonitoringTraceDetailView | null {
  const trace = payload?.trace;
  if (!payload?.ok || !trace) return null;

  const stagesValue = (key: string) => {
    const value = trace.stages ? trace.stages[key] : null;
    return typeof value === 'number' ? String(value) : '—';
  };
  const stages: V9MonitoringTraceStageView[] = [
    { key: 'candidate', label: '候选 candidate', value: stagesValue('candidate') },
    { key: 'selected', label: '选中 selected', value: stagesValue('selected') },
    { key: 'accepted', label: '接受 accepted', value: stagesValue('accepted') },
    { key: 'injected', label: '注入 injected', value: stagesValue('injected') },
    { key: 'sent', label: '发送 sent', value: stagesValue('sent') },
    // 消费量不由后端推断，固定文案，绝不显示成 0。
    { key: 'consumed', label: '消费 consumed', value: '未采集' },
  ];

  const modelIds = trace.model?.model_ids ?? [];
  const traceName = trace.name || '';
  const tools = trace.tools ?? {};
  const executed = tools.executed ?? 0;
  const succeeded = tools.succeeded ?? 0;
  const tokens = trace.model?.total_tokens;

  return {
    id: trace.trace_id || '',
    model:
      modelIds.length > 0
        ? modelIds.join(' / ')
        : traceName === 'request' || traceName.startsWith('http')
          ? 'HTTP 请求'
          : traceName || '请求',
    timeLabel: formatClock(trace.started_at),
    statusLabel: TRACE_STATUS_LABEL[trace.status || 'unknown'] ?? trace.status ?? '未知',
    warn: trace.status !== 'success',
    durationLabel:
      trace.duration_ms === null || trace.duration_ms === undefined ? '进行中' : formatDuration(trace.duration_ms),
    tokensLabel: typeof tokens === 'number' ? `${formatTokenCount(tokens)} tokens` : '未知',
    toolsLabel: executed > 0 ? `${succeeded} / ${executed} 成功` : '未调用',
    stages,
    note: 'consumed 不由后端推断，HTTP 成功不代表模型已消费上下文。',
  };
}

async function readJson<T>(response: Response, fallback: string): Promise<T> {
  if (!response.ok) {
    const payload: unknown = await response.json().catch(() => null);
    const message = (payload as { error?: string })?.error || fallback;
    throw new Error(message);
  }
  return (await response.json()) as T;
}

export function createMonitoringSource(): V9MonitoringSource | undefined {
  if (!isLive()) return undefined;

  return {
    async loadSnapshot(range) {
      const to = Date.now();
      const from = to - RANGE_MS[range];
      const fromIso = new Date(from).toISOString();
      const toIso = new Date(to).toISOString();

      const [overview, metrics, traces, alerts, health] = await Promise.all([
        apiFetch(API_PATHS.monitoringOverview(fromIso, toIso)).then((response) =>
          readJson<RawOverview>(response, '读取监控总览失败')
        ),
        apiFetch(
          API_PATHS.monitoringMetrics(fromIso, toIso, TREND_SERIES.map((item) => item.name))
        ).then((response) => readJson<RawMetrics>(response, '读取指标趋势失败')),
        apiFetch(API_PATHS.monitoringTraces({ from: fromIso, to: toIso, limit: 5 })).then((response) =>
          readJson<RawTraces>(response, '读取调用链失败')
        ),
        apiFetch(API_PATHS.monitoringAlerts).then((response) =>
          readJson<RawAlerts>(response, '读取告警失败')
        ),
        apiFetch(API_PATHS.monitoringHealth).then((response) =>
          readJson<RawHealth>(response, '读取监控健康失败')
        ),
      ]);

      const head = toHealthHead(health);
      const snapshot: V9MonitoringSnapshot = {
        generatedAt: new Date(to).toISOString(),
        updatedLabel: head.updatedLabel,
        status: head.status,
        statusLabel: head.statusLabel,
        statusNote: head.statusNote,
        sample: false,
        cards: toMonitoringCards(overview),
        trend: toTrendView(metrics, range, to),
        traces: (traces.items ?? []).map(toTraceView),
        tracesTotal: Number(traces.total) || 0,
        alerts: (alerts.items ?? []).map(toAlertView),
        firingAlerts: Number(overview.alerts?.firing) || 0,
        storage: toStorageRows(health),
      };
      return snapshot;
    },

    async loadTraceDetail(traceId) {
      const response = await apiFetch(API_PATHS.monitoringTrace(traceId));
      // 超出保留期：返回 null，让页面提示「已过期」而不是渲染空壳。
      if (response.status === 404) return null;
      const payload = await readJson<RawTraceDetail>(response, '读取调用链详情失败');
      return toTraceDetailView(payload);
    },
  };
}
