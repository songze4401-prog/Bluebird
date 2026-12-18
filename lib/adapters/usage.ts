/**
 * 用量数据源：统一从只读 /monitoring/traces 聚合。
 *
 * 为什么不用 /monitoring/models：它读的是内存指标，默认只保留 24 小时且服务重启清零，
 * 无法支撑 7 天窗口；调用链会落盘并在保留期内跨重启存在，是现有监控里唯一的长窗口来源。
 * Token 只累计供应商返回的 usage，缺失的调用链只计数、绝不估算或补 0。
 */
import type {
  V9UsageBarView,
  V9UsageModelView,
  V9UsageRange,
  V9UsageSnapshot,
  V9UsageSource,
} from '../../app/v9/backend/types';
import { apiFetch } from '../api/client';
import { API_PATHS } from '../api/endpoints';

import { isLive } from './live';
import { prettyModelName } from './models';

const DAY_MS = 24 * 60 * 60 * 1000;
// 后端 store 每页硬上限 200 条；默认最多保留 2000 条调用链，扫 10 页即可覆盖。
const PAGE_LIMIT = 200;
const MAX_PAGES = 10;
const MULTI_MODEL_ID = '__multi__';
const UNKNOWN_MODEL_ID = '__unknown__';

interface RawUsageTrace {
  trace_id?: string;
  started_at?: string;
  model?: {
    calls?: number;
    total_tokens?: number | null;
    model_ids?: string[];
  };
}

interface RawUsageTraces {
  ok?: boolean;
  reason?: string;
  items?: RawUsageTrace[];
  total?: number;
  hasMore?: boolean;
  nextCursor?: string | null;
}

interface UsageBucket {
  key: string;
  label: string;
  start: number;
  end: number;
}

interface UsageWindow {
  from: Date;
  to: Date;
  granularity: 'hour' | 'day';
  buckets: UsageBucket[];
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function dayKey(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

/**
 * 窗口按本地整点/自然日对齐：轴标是完整日期或整点，
 * 首尾不会出现只覆盖半天的柱子（半天柱最容易让用户误读成用量骤降）。
 */
export function buildUsageWindow(range: V9UsageRange, nowMs: number): UsageWindow {
  const to = new Date(nowMs);

  if (range === '24h') {
    const start = new Date(nowMs);
    start.setMinutes(0, 0, 0);
    start.setHours(start.getHours() - 23);
    const buckets = Array.from({ length: 24 }, (_, index) => {
      const bucketStart = new Date(start);
      bucketStart.setHours(start.getHours() + index);
      const bucketEnd = new Date(bucketStart);
      bucketEnd.setHours(bucketStart.getHours() + 1);
      return {
        key: `${dayKey(bucketStart)} ${pad2(bucketStart.getHours())}`,
        label: `${pad2(bucketStart.getHours())}:00`,
        start: bucketStart.getTime(),
        end: bucketEnd.getTime(),
      };
    });
    return { from: start, to, granularity: 'hour', buckets };
  }

  const start = new Date(nowMs);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - 6);
  const buckets = Array.from({ length: 7 }, (_, index) => {
    const bucketStart = new Date(start);
    bucketStart.setDate(start.getDate() + index);
    const bucketEnd = new Date(bucketStart);
    bucketEnd.setDate(bucketStart.getDate() + 1);
    return {
      key: dayKey(bucketStart),
      label: `${bucketStart.getMonth() + 1}/${bucketStart.getDate()}`,
      start: bucketStart.getTime(),
      end: bucketEnd.getTime(),
    };
  });
  return { from: start, to, granularity: 'day', buckets };
}

/** 最长连续天数：只认真实有模型调用的自然日。 */
function longestStreak(keys: Iterable<string>): number {
  const days = [...keys]
    .map((key) => new Date(`${key}T00:00:00`).getTime())
    .filter((value) => Number.isFinite(value))
    .sort((a, b) => a - b);
  let best = 0;
  let run = 0;
  let previous: number | null = null;
  for (const day of days) {
    run = previous !== null && Math.round((day - previous) / DAY_MS) === 1 ? run + 1 : 1;
    previous = day;
    best = Math.max(best, run);
  }
  return best;
}

function trimModelRows(rows: V9UsageModelView[], totalTokens: number): V9UsageModelView[] {
  const MAX_ROWS = 6;
  if (rows.length <= MAX_ROWS) return rows;
  const visible = rows.slice(0, MAX_ROWS - 1);
  const rest = rows.slice(MAX_ROWS - 1);
  const restTokens = rest.reduce((sum, row) => sum + row.tokens, 0);
  visible.push({
    id: 'other',
    name: `其他 ${rest.length} 个`,
    tokens: restTokens,
    share: totalTokens > 0 ? restTokens / totalTokens : 0,
  });
  return visible;
}

/** 纯映射：调用链 → 用量页视图；空值语义与监控页一致（无样本不写 0）。 */
export function toUsageSnapshot(
  traces: RawUsageTrace[],
  range: V9UsageRange,
  nowMs: number,
  extras: { total: number; truncated: boolean; disabled: boolean; generatedAt: string }
): V9UsageSnapshot {
  const win = buildUsageWindow(range, nowMs);
  const bars: V9UsageBarView[] = win.buckets.map((bucket) => ({
    key: bucket.key,
    label: bucket.label,
    tokens: 0,
  }));

  const modelTokens = new Map<string, number>();
  const activeDayKeys = new Set<string>();
  let totalTokens = 0;
  let requests = 0;
  let usageMissing = 0;
  let tracesWithUsage = 0;

  for (const trace of traces) {
    const calls = Number(trace.model?.calls) || 0;
    if (calls <= 0) continue;
    requests += calls;

    const started = Date.parse(trace.started_at || '');
    if (!Number.isFinite(started)) continue;
    const startedDate = new Date(started);
    activeDayKeys.add(dayKey(startedDate));

    const tokens = trace.model?.total_tokens;
    if (typeof tokens !== 'number' || !Number.isFinite(tokens)) {
      // usage 缺失：只计一次「未返回」，不把 0 混进 Token 曲线。
      usageMissing += 1;
      continue;
    }

    tracesWithUsage += 1;
    totalTokens += tokens;

    const bucketIndex = win.buckets.findIndex(
      (bucket) => started >= bucket.start && started < bucket.end
    );
    if (bucketIndex >= 0) bars[bucketIndex].tokens += tokens;

    const modelIds = (trace.model?.model_ids ?? []).filter((id) => Boolean(id));
    const modelKey =
      modelIds.length === 1 ? modelIds[0] : modelIds.length === 0 ? UNKNOWN_MODEL_ID : MULTI_MODEL_ID;
    modelTokens.set(modelKey, (modelTokens.get(modelKey) ?? 0) + tokens);
  }

  const models = [...modelTokens.entries()]
    .filter(([, tokens]) => tokens > 0)
    .map(([id, tokens]) => ({
      id,
      name:
        id === MULTI_MODEL_ID
          ? '多模型调用'
          : id === UNKNOWN_MODEL_ID
            ? '未知模型'
            : prettyModelName(id) || id,
      tokens,
      share: totalTokens > 0 ? tokens / totalTokens : 0,
    }))
    .sort((a, b) => b.tokens - a.tokens);

  const peak = bars.reduce<V9UsageBarView | null>(
    (best, bar) => (bar.tokens > 0 && (!best || bar.tokens > best.tokens) ? bar : best),
    null
  );
  const activeTotalDays = new Set(
    win.buckets.map((bucket) => dayKey(new Date(bucket.start)))
  ).size;

  return {
    generatedAt: extras.generatedAt,
    granularity: win.granularity,
    bars,
    axis: [bars[0].label, bars[Math.floor(bars.length / 2)].label, bars[bars.length - 1].label],
    totalTokens,
    requests,
    activeDays: activeDayKeys.size,
    activeTotalDays,
    streakDays: longestStreak(activeDayKeys),
    peak,
    models: trimModelRows(models, totalTokens),
    tracesWithUsage,
    tracesScanned: traces.length,
    tracesTotal: extras.total,
    truncated: extras.truncated,
    usageMissing,
    disabled: extras.disabled,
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

export function createUsageSource(): V9UsageSource | undefined {
  if (!isLive()) return undefined;

  return {
    async loadUsage(range) {
      const now = Date.now();
      const win = buildUsageWindow(range, now);
      const fromIso = win.from.toISOString();
      const toIso = new Date(now).toISOString();

      const traces: RawUsageTrace[] = [];
      let cursor: string | null = null;
      let total = 0;
      let truncated = false;
      let disabled = false;

      for (let page = 0; page < MAX_PAGES; page += 1) {
        const payload: RawUsageTraces = await readJson<RawUsageTraces>(
          await apiFetch(
            API_PATHS.monitoringTraces({
              from: fromIso,
              to: toIso,
              limit: PAGE_LIMIT,
              ...(cursor ? { cursor } : {}),
            })
          ),
          '读取用量数据失败'
        );

        if (payload.ok === false) {
          if (payload.reason === 'disabled') {
            // disabled 与「没有样本」要分开：监控关闭时页面必须说未开启。
            disabled = true;
            total = 0;
            break;
          }
          throw new Error('读取监控调用链失败');
        }

        traces.push(...(payload.items ?? []));
        total = Number(payload.total) || traces.length;
        if (!payload.hasMore || !payload.nextCursor) break;
        cursor = payload.nextCursor;
        if (page === MAX_PAGES - 1) truncated = true;
      }

      // 总条数大于已扫描条数：超出扫描上限，更早的调用链没有计入。
      if (total > traces.length) truncated = true;

      return toUsageSnapshot(traces, range, now, {
        total,
        truncated,
        disabled,
        generatedAt: new Date(now).toISOString(),
      });
    },
  };
}
