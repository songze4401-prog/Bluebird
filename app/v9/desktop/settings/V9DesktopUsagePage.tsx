import React, { useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { V9Icon } from '../../assets/icons';
import type {
  V9UsageBarView,
  V9UsageModelView,
  V9UsageRange,
  V9UsageSnapshot,
  V9UsageSource,
} from '../../backend/types';
import { SettingsSegment } from '../../components/settings/SettingsPrimitives';
import { useV9 } from '../../V9Provider';
import { V9SettingsGroup, V9SettingsPageHead } from './V9DesktopSettingsShell';

/**
 * 设置 → 用量：概览数字 + Token 趋势 + 按模型分布。
 * 有 usageSource 时读只读监控（/monitoring/traces），否则回落演示数据。
 * 监控保留 7 天调用链、更长的窗口后端会直接 400，所以不提供 30 天/全部。
 */

const RANGES = [
  { id: '24h', label: '24 小时' },
  { id: '7d', label: '7 天' },
] as const;

const CHART_HEIGHT = 132;

/** 本地时钟 HH:MM；非法或缺失返回「—」。v9 不跨层引用 lib，格式化留在本页。 */
function formatClock(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return '—';
  return date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
}

/** 演示数据的模型占比：合计 100%。 */
const MODEL_SPLIT = [
  { id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash', share: 0.62 },
  { id: 'qwen-max', name: 'Qwen3-Max', share: 0.23 },
  { id: 'deepseek-r1', name: 'DeepSeek R1', share: 0.15 },
] as const;

/** 确定性起伏：正弦叠加一点锯齿，看起来像真实用量而不是随机噪声。 */
function wave(index: number, seed: number): number {
  return 0.5 + 0.42 * Math.sin(index * 0.8 + seed) + 0.08 * Math.sin(index * 2.3 + seed * 1.7);
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2).replace(/\.?0+$/, '')}M`;
  if (value >= 1000) return `${(value / 1000).toFixed(0)}K`;
  return String(Math.round(value));
}

function demoModels(totalTokens: number): V9UsageModelView[] {
  return MODEL_SPLIT.map((model) => ({
    id: model.id,
    name: model.name,
    tokens: Math.round(totalTokens * model.share),
    share: model.share,
  }));
}

function demoUsage(range: V9UsageRange): V9UsageSnapshot {
  const now = new Date();
  const generatedAt = now.toISOString();

  if (range === '24h') {
    // 24 个小时桶：白天有量、深夜归零，比纯随机更像真实曲线。
    const start = new Date(now);
    start.setMinutes(0, 0, 0);
    start.setHours(start.getHours() - 23);
    const bars: V9UsageBarView[] = Array.from({ length: 24 }, (_, index) => {
      const point = new Date(start);
      point.setHours(start.getHours() + index);
      const hour = point.getHours();
      const active = hour >= 9 && hour <= 22;
      return {
        key: `h-${index}`,
        label: `${pad2(hour)}:00`,
        tokens: active ? Math.round((2.4 + wave(index, 1.3) * 9.6) * 1000) : 0,
      };
    });
    const totalTokens = bars.reduce((sum, bar) => sum + bar.tokens, 0);
    const peak = bars.reduce<V9UsageBarView | null>(
      (best, bar) => (bar.tokens > 0 && (!best || bar.tokens > best.tokens) ? bar : best),
      null
    );
    return {
      generatedAt,
      granularity: 'hour',
      bars,
      axis: [bars[0].label, bars[Math.floor(bars.length / 2)].label, bars[bars.length - 1].label],
      totalTokens,
      requests: Math.round(totalTokens / 520),
      activeDays: 1,
      activeTotalDays: 2,
      streakDays: 1,
      peak,
      models: demoModels(totalTokens),
      tracesWithUsage: bars.filter((bar) => bar.tokens > 0).length,
      tracesScanned: bars.length,
      tracesTotal: bars.length,
      truncated: false,
      usageMissing: 0,
      disabled: false,
    };
  }

  const bars: V9UsageBarView[] = Array.from({ length: 7 }, (_, index) => {
    const day = new Date(now);
    day.setDate(day.getDate() - (6 - index));
    return {
      key: `d-${index}`,
      label: `${day.getMonth() + 1}/${day.getDate()}`,
      tokens: Math.round((46 + wave(index, 0.4) * 96) * 1000),
    };
  });
  const totalTokens = bars.reduce((sum, bar) => sum + bar.tokens, 0);
  const peak = bars.reduce<V9UsageBarView | null>(
    (best, bar) => (bar.tokens > 0 && (!best || bar.tokens > best.tokens) ? bar : best),
    null
  );
  return {
    generatedAt,
    granularity: 'day',
    bars,
    axis: [bars[0].label, bars[Math.floor(bars.length / 2)].label, bars[bars.length - 1].label],
    totalTokens,
    requests: Math.round(totalTokens / 520),
    activeDays: 7,
    activeTotalDays: 7,
    streakDays: 5,
    peak,
    models: demoModels(totalTokens),
    tracesWithUsage: bars.length,
    tracesScanned: bars.length,
    tracesTotal: bars.length,
    truncated: false,
    usageMissing: 0,
    disabled: false,
  };
}

/**
 * 浅色模式下柱状图不再是灰阶：用主题蓝做主色，柱越高颜色越实，
 * 峰值柱直接给实色。深色仍用 ink 灰白，保持原来的克制感。
 */
function lightBarColor(ratio: number, isPeak: boolean): string {
  if (isPeak) return '#3566a8';
  const strength = 0.34 + Math.min(1, Math.max(0, ratio)) * 0.4;
  return `rgba(53, 102, 168, ${strength.toFixed(2)})`;
}

export function V9DesktopUsagePage({ usageSource }: { usageSource?: V9UsageSource }) {
  const { colors, resolvedTheme } = useV9();
  const live = Boolean(usageSource);
  const [range, setRange] = useState<V9UsageRange>('7d');
  const [snapshot, setSnapshot] = useState<V9UsageSnapshot | null>(null);
  const [loading, setLoading] = useState(live);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    if (!usageSource) return undefined;
    let alive = true;
    usageSource
      .loadUsage(range)
      .then((next) => {
        if (alive) setSnapshot(next);
      })
      .catch((reason: unknown) => {
        if (alive) setError(reason instanceof Error ? reason.message : '用量数据读取失败');
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [usageSource, range, reloadKey]);

  const demo = useMemo(() => demoUsage(range), [range]);
  const view = live ? snapshot : demo;
  const maxTokens = view?.peak?.tokens ?? 0;

  const stats = view
    ? [
        {
          id: 'tokens',
          label: 'Token 总用量',
          // 全是缺失样本时显示「—」，不能把「没有 usage」写成 0。
          value:
            view.totalTokens === 0 && view.usageMissing > 0
              ? '—'
              : formatTokens(view.totalTokens),
          unit: 'tokens',
          note: live
            ? `来自 ${view.tracesWithUsage} 条调用链`
            : `较上期 +${range === '24h' ? '4.6' : '12.4'}%`,
          positive: !live,
        },
        {
          id: 'requests',
          label: '请求次数',
          value: view.requests.toLocaleString('zh-CN'),
          unit: '次',
          note: view.models.length > 0 ? `覆盖 ${view.models.length} 个模型` : '窗口内没有模型调用',
          positive: false,
        },
        {
          id: 'days',
          label: '活跃天数',
          value: String(view.activeDays),
          unit: `/${view.activeTotalDays} 天`,
          note: `最长连续 ${view.streakDays} 天`,
          positive: false,
        },
      ]
    : [
        { id: 'tokens', label: 'Token 总用量', value: '—', unit: '', note: '', positive: false },
        { id: 'requests', label: '请求次数', value: '—', unit: '', note: '', positive: false },
        { id: 'days', label: '活跃天数', value: '—', unit: '', note: '', positive: false },
      ];

  const dataTag = live ? (loading ? '读取中' : snapshot ? '实时数据' : '读取失败') : '演示数据';

  const changeRange = (next: V9UsageRange) => {
    if (next === range) return;
    setRange(next);
    if (live) {
      setLoading(true);
      setError(null);
    }
  };

  const refresh = () => {
    if (!live) return;
    setLoading(true);
    setError(null);
    setReloadKey((key) => key + 1);
  };

  const footnote = !live
    ? '当前为演示数据，接入后端监控后自动替换。'
    : snapshot
      ? [
          `数据来自监控保留的调用链，更新于 ${formatClock(snapshot.generatedAt)}`,
          snapshot.disabled ? '监控未开启（BLUEBIRD_MONITORING=0）' : '',
          snapshot.truncated ? '已按监控保留上限截断' : '',
          snapshot.usageMissing > 0
            ? `${snapshot.usageMissing} 条调用未返回 usage，未计入 Token`
            : '',
        ]
          .filter(Boolean)
          .join(' · ')
      : error
        ? `读取失败：${error}`
        : '正在读取监控数据…';

  return (
    <ScrollView
      testID="settings:usage:screen"
      style={styles.scroll}
      contentContainerStyle={styles.scrollContent}
      showsVerticalScrollIndicator={false}
    >
      <V9SettingsPageHead title="用量" subtitle="Token 消耗与调用趋势" />

      <View style={styles.toolbar}>
        <Text
          testID="settings:usage:sample"
          style={[styles.sampleChip, { color: colors.mut, backgroundColor: colors.soft }]}
        >
          {dataTag}
        </Text>
        <View style={styles.toolbarRight}>
          <SettingsSegment
            testID="settings:usage:range"
            options={RANGES}
            value={range}
            onChange={changeRange}
            width={148}
          />
          {live ? (
            <Pressable
              testID="settings:usage:refresh"
              accessibilityRole="button"
              accessibilityLabel="刷新用量"
              onPress={refresh}
              style={styles.refreshIcon}
            >
              <V9Icon name="refresh" size={18} color={colors.ink} />
            </Pressable>
          ) : null}
        </View>
      </View>

      <V9SettingsGroup label="概览">
        <View style={styles.statsRow}>
          {stats.map((stat, index) => (
            <View
              key={stat.id}
              testID={`settings:usage:stat:${stat.id}`}
              style={[
                styles.statTile,
                index > 0 && { borderLeftWidth: 1, borderLeftColor: colors.line },
              ]}
            >
              <Text style={[styles.statLabel, { color: colors.mut }]}>{stat.label}</Text>
              <View style={styles.statValueRow}>
                <Text style={[styles.statValue, { color: colors.ink }]}>{stat.value}</Text>
                {stat.unit ? (
                  <Text style={[styles.statUnit, { color: colors.mut }]}>{stat.unit}</Text>
                ) : null}
              </View>
              {stat.note ? (
                <Text style={[styles.statNote, { color: stat.positive ? colors.up : colors.mut }]}>
                  {stat.note}
                </Text>
              ) : null}
            </View>
          ))}
        </View>
      </V9SettingsGroup>

      <V9SettingsGroup label="Token 用量趋势">
        <View style={styles.chartCard}>
          <View style={styles.chartHead}>
            <Text style={[styles.chartHint, { color: colors.mut }]}>
              {view ? (view.granularity === 'hour' ? '按小时汇总' : '按天汇总') : '正在读取监控…'}
            </Text>
            <Text style={[styles.chartHint, { color: colors.mut }]}>
              {view
                ? view.peak
                  ? `峰值 ${formatTokens(view.peak.tokens)} · ${view.peak.label}`
                  : '窗口内没有 Token 样本'
                : ''}
            </Text>
          </View>

          <View testID="settings:usage:chart" style={styles.chart}>
            {view ? (
              view.bars.map((bar) => {
                const ratio = maxTokens > 0 ? bar.tokens / maxTokens : 0;
                const isPeak = bar.tokens > 0 && bar.tokens === maxTokens;
                return (
                  <View key={bar.key} style={styles.barSlot}>
                    <View
                      style={[
                        styles.bar,
                        {
                          height: bar.tokens > 0 ? Math.max(4, Math.round(ratio * CHART_HEIGHT)) : 0,
                          backgroundColor:
                            resolvedTheme === 'light' ? lightBarColor(ratio, isPeak) : colors.ink,
                          opacity: resolvedTheme === 'light' ? 1 : isPeak ? 0.92 : 0.55,
                        },
                      ]}
                    />
                  </View>
                );
              })
            ) : (
              <View style={styles.chartEmpty}>
                <Text style={[styles.chartEmptyText, { color: colors.mut }]}>
                  {error ? '读取失败' : '正在读取监控…'}
                </Text>
              </View>
            )}
          </View>
          <View style={[styles.axisRule, { backgroundColor: colors.line }]} />
          <View style={styles.axisRow}>
            {(view?.axis ?? []).map((label, index) => (
              <Text
                key={`${label}-${index}`}
                style={[
                  styles.axisLabel,
                  { color: colors.mut },
                  index === 0 && styles.axisLabelStart,
                  index === (view?.axis.length ?? 0) - 1 && styles.axisLabelEnd,
                ]}
              >
                {label}
              </Text>
            ))}
          </View>
        </View>
      </V9SettingsGroup>

      <V9SettingsGroup label="按模型分布">
        {view && view.models.length > 0 ? (
          view.models.map((model, index) => (
            <View
              key={model.id}
              testID={`settings:usage:model:${model.id}`}
              style={[
                styles.modelRow,
                index > 0 && { borderTopWidth: 1, borderTopColor: colors.line },
              ]}
            >
              <View style={styles.modelHead}>
                <Text style={[styles.modelName, { color: colors.ink }]} numberOfLines={1}>
                  {model.name}
                </Text>
                <Text style={[styles.modelTokens, { color: colors.mut }]}>
                  {formatTokens(model.tokens)}
                </Text>
                <Text style={[styles.modelShare, { color: colors.ink }]}>
                  {Math.round(model.share * 100)}%
                </Text>
              </View>
              <View style={[styles.modelTrack, { backgroundColor: colors.soft }]}>
                <View
                  style={[
                    styles.modelFill,
                    {
                      width: `${Math.round(model.share * 100)}%`,
                      // 浅色跟趋势柱同一支主题蓝，占比越高越实；深色仍用 ink 灰白。
                      backgroundColor:
                        resolvedTheme === 'light'
                          ? `rgba(53, 102, 168, ${(0.92 - index * 0.16).toFixed(2)})`
                          : colors.ink,
                      opacity: resolvedTheme === 'light' ? 1 : 0.85 - index * 0.18,
                    },
                  ]}
                />
              </View>
            </View>
          ))
        ) : (
          <View style={styles.emptyRow}>
            <Text style={[styles.emptyText, { color: colors.mut }]}>
              {live && loading && !snapshot ? '正在读取监控…' : '窗口内没有模型调用'}
            </Text>
          </View>
        )}
      </V9SettingsGroup>

      <Text testID="settings:usage:footnote" style={[styles.footnote, { color: colors.mut }]}>
        {footnote}
      </Text>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: {
    flex: 1,
    minHeight: 0,
  },
  scrollContent: {
    paddingBottom: 64,
  },
  toolbar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 16,
  },
  toolbarRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  refreshIcon: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
  },
  sampleChip: {
    overflow: 'hidden',
    borderRadius: 999,
    paddingHorizontal: 9,
    paddingVertical: 4,
    fontSize: 10.5,
    fontWeight: '600',
  },
  statsRow: {
    flexDirection: 'row',
  },
  statTile: {
    flex: 1,
    minWidth: 0,
    paddingHorizontal: 18,
    paddingVertical: 16,
  },
  statLabel: {
    fontSize: 11,
    fontWeight: '500',
  },
  statValueRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: 5,
    marginTop: 8,
  },
  statValue: {
    fontSize: 24,
    fontWeight: '700',
    letterSpacing: -0.6,
  },
  statUnit: {
    fontSize: 10.5,
  },
  statNote: {
    marginTop: 6,
    fontSize: 10.5,
  },
  chartCard: {
    paddingHorizontal: 16,
    paddingTop: 14,
    paddingBottom: 12,
  },
  chartHead: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 12,
  },
  chartHint: {
    fontSize: 10.5,
  },
  chart: {
    height: CHART_HEIGHT,
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 3,
  },
  chartEmpty: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  chartEmptyText: {
    fontSize: 11,
  },
  barSlot: {
    flex: 1,
    minWidth: 0,
    alignItems: 'center',
    justifyContent: 'flex-end',
  },
  bar: {
    width: '62%',
    maxWidth: 40,
    borderRadius: 3,
  },
  axisRule: {
    height: StyleSheet.hairlineWidth,
    marginTop: 8,
  },
  axisRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 7,
  },
  axisLabel: {
    fontSize: 10,
  },
  axisLabelStart: {
    textAlign: 'left',
  },
  axisLabelEnd: {
    textAlign: 'right',
  },
  modelRow: {
    paddingHorizontal: 16,
    paddingVertical: 13,
    gap: 9,
  },
  modelHead: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  modelName: {
    flex: 1,
    minWidth: 0,
    fontSize: 12.5,
    fontWeight: '500',
  },
  modelTokens: {
    fontSize: 11,
  },
  modelShare: {
    width: 38,
    textAlign: 'right',
    fontSize: 12,
    fontWeight: '600',
  },
  modelTrack: {
    height: 6,
    borderRadius: 3,
    overflow: 'hidden',
  },
  modelFill: {
    height: '100%',
    borderRadius: 3,
  },
  emptyRow: {
    paddingHorizontal: 16,
    paddingVertical: 20,
  },
  emptyText: {
    fontSize: 11,
  },
  footnote: {
    marginTop: 2,
    fontSize: 10.5,
    textAlign: 'center',
  },
});
