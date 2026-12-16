import React, { useEffect, useState } from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import Svg, { Line, Polyline, Text as SvgText } from 'react-native-svg';
import { memorySharedStyles } from './memorySharedStyles';

import { V9Icon, type V9IconName } from '../../assets/icons';
import { SettingsCard, SettingsPage, SettingsRow, SettingsSegment, SettingsToggle } from '../../components/settings/SettingsPrimitives';
import { createDarkStyleSheet, useLegacyStyles } from '../../components/settings/legacyStyles';
import { isV9DesktopLayout } from '../../desktop/detect';
import { V9_ALERTS, V9_METRICS, V9_STORAGE, V9_TRACES } from '../../data/settings-mock';
import type {
  V9MonitoringAlertView,
  V9MonitoringRange,
  V9MonitoringSnapshot,
  V9MonitoringSource,
  V9MonitoringStorageRowView,
  V9MonitoringTraceDetailView,
  V9MonitoringTraceView,
  V9MonitoringTrendView,
} from '../../backend/types';
import { useV9 } from '../../V9Provider';

const RANGES = [{ id: '1h', label: '1小时' }, { id: '24h', label: '24小时' }, { id: '7d', label: '7天' }] as const;

/** 总览卡片图标：live 用后端 key，mock 用本地 id，两套都覆盖。 */
const CARD_ICONS: Record<string, V9IconName> = {
  'agent-tasks': 'system',
  'model-token': 'chat',
  memory: 'memory',
  'context-history': 'file',
  tools: 'grid',
  'api-stream': 'connect',
  'persistence-backup': 'file',
  'monitor-self': 'activity',
  agent: 'system',
  model: 'chat',
  context: 'file',
  http: 'connect',
  persistence: 'file',
  monitoring: 'activity',
};

const TREND_COLORS = { http: '#5786fe', model: '#6950ef', tool: '#2f7d50' } as const;

// 没有 live 源时的演示趋势：点数形状与旧版写死折线一致，仍然明确标注「示例数据」。
const MOCK_TREND: V9MonitoringTrendView = {
  series: [
    { id: 'http', label: 'HTTP', points: [4, 6, 5, 9, 8, 12, 11, 15, 14] },
    { id: 'model', label: '模型', points: [2, 3, 2, 5, 4, 7, 6, 9, 8] },
    { id: 'tool', label: '工具', points: [1, 2, 1, 3, 2, 4, 3, 6, 5] },
  ],
  fromLabel: '14:00',
  midLabel: '14:15',
  toLabel: '14:30',
  max: 15,
};

const EMPTY_TREND: V9MonitoringTrendView = {
  series: [],
  fromLabel: '—',
  midLabel: '—',
  toLabel: '—',
  max: 1,
};

type DashboardCard = {
  id: string;
  title: string;
  value: string;
  unit: string;
  dataStatus?: 'ok' | 'no_data' | 'disabled';
  metrics: { label: string; value: string }[];
};

const MOCK_CARDS: DashboardCard[] = V9_METRICS.map((metric) => ({
  id: metric.id,
  title: metric.title,
  value: metric.value,
  unit: metric.unit,
  metrics: metric.metrics.map(([label, value]) => ({ label, value })),
}));

const MOCK_TRACES: V9MonitoringTraceView[] = V9_TRACES.map((trace) => ({
  id: trace.id,
  model: trace.model,
  status: trace.id === 'tr_c93f4a17' ? 'failed' : 'success',
  warn: trace.id === 'tr_c93f4a17',
  timeLabel: trace.time,
  durationLabel: trace.duration,
  tokensLabel: trace.tokens === '未知' ? '未知' : `${trace.tokens} tokens`,
}));

const MOCK_ALERTS: V9MonitoringAlertView[] = V9_ALERTS.map((alert) => ({
  id: alert.id,
  level: alert.level,
  code: alert.code,
  source: alert.source,
  timeLabel: alert.time,
}));

const MOCK_STORAGE: V9MonitoringStorageRowView[] = V9_STORAGE.map((row) => ({
  id: row.id,
  label: row.label,
  value: row.value,
}));

const MOCK_DETAIL_STAGES = [
  { key: 'candidate', label: '候选 candidate', value: '10' },
  { key: 'selected', label: '选中 selected', value: '8' },
  { key: 'accepted', label: '接受 accepted', value: '6' },
  { key: 'injected', label: '注入 injected', value: '5' },
  { key: 'sent', label: '发送 sent', value: '4' },
  { key: 'consumed', label: '消费 consumed', value: '未知' },
];

/** 趋势折线：x 固定 20..290，y 20..110；三条线共用同一个 max。 */
function trendPolyline(points: number[], max: number): string {
  if (points.length === 0) return '';
  const step = points.length > 1 ? 270 / (points.length - 1) : 0;
  return points
    .map((value, index) => {
      const x = 20 + index * step;
      const y = 110 - (max > 0 ? (Math.max(0, value) / max) * 90 : 0);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
}

function mockDetail(traceId: string, timeLabel: string, model: string): V9MonitoringTraceDetailView {
  return {
    id: traceId,
    model,
    timeLabel,
    statusLabel: '成功',
    warn: false,
    durationLabel: '2.4s',
    tokensLabel: '1.2k tokens',
    toolsLabel: '1 / 1 成功',
    stages: MOCK_DETAIL_STAGES,
    note: 'consumed 不由后端推断，HTTP 成功不代表模型已消费上下文。',
  };
}

export function SystemPage({
  onBack,
  notify = true,
  onToggleNotify,
  monitoringSource,
}: {
  onBack: () => void;
  notify?: boolean;
  onToggleNotify?: () => void;
  /** 真实监控数据源；为空时整页回落演示数据并标注「示例数据」。 */
  monitoringSource?: V9MonitoringSource;
}) {
  const styles = useStyles();
  const { colors } = useV9();
  const live = Boolean(monitoringSource);
  const [range, setRange] = useState<V9MonitoringRange>('1h');
  const [snapshot, setSnapshot] = useState<V9MonitoringSnapshot | null>(null);
  const [loading, setLoading] = useState(live);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  // 演示模式下的刷新只用本地时间，避免伪造数据。
  const [mockUpdated, setMockUpdated] = useState('14:32:08');
  const [traceId, setTraceId] = useState<string | null>(null);
  const [detail, setDetail] = useState<V9MonitoringTraceDetailView | null>(null);
  const [detailState, setDetailState] = useState<'idle' | 'loading' | 'missing'>('idle');

  useEffect(() => {
    if (Platform.OS !== 'web' || !traceId) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setTraceId(null);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [traceId]);

  // 区间切换与手动刷新走同一条取数路径；卸载/切换时丢弃旧结果。
  // loading/error 只在用户动作里置位，effect 内部只接收异步结果（避免级联渲染）。
  useEffect(() => {
    if (!monitoringSource) return undefined;
    let alive = true;
    monitoringSource
      .loadSnapshot(range)
      .then((next) => {
        if (alive) setSnapshot(next);
      })
      .catch((reason: unknown) => {
        if (alive) setError(reason instanceof Error ? reason.message : '监控数据读取失败');
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [monitoringSource, range, reloadKey]);

  useEffect(() => {
    if (!monitoringSource || !traceId) return undefined;
    let alive = true;
    monitoringSource
      .loadTraceDetail(traceId)
      .then((view) => {
        if (!alive) return;
        setDetail(view);
        setDetailState(view ? 'idle' : 'missing');
      })
      .catch(() => {
        if (!alive) return;
        setDetail(null);
        setDetailState('missing');
      });
    return () => {
      alive = false;
    };
  }, [monitoringSource, traceId]);

  const refresh = () => {
    if (live) {
      setLoading(true);
      setError(null);
      setReloadKey((key) => key + 1);
      return;
    }
    setMockUpdated(new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }));
  };

  const changeRange = (next: V9MonitoringRange) => {
    if (next === range) return;
    setRange(next);
    if (live) {
      setLoading(true);
      setError(null);
    }
  };

  const openTrace = (id: string) => {
    if (live) {
      setDetail(null);
      setDetailState('loading');
    }
    setTraceId(id);
  };

  const cards = live ? snapshot?.cards ?? [] : MOCK_CARDS;
  const trend = live ? snapshot?.trend ?? EMPTY_TREND : MOCK_TREND;
  const traces = live ? snapshot?.traces ?? [] : MOCK_TRACES;
  const alerts = live ? snapshot?.alerts ?? [] : MOCK_ALERTS;
  const storage = live ? snapshot?.storage ?? [] : MOCK_STORAGE;
  const firingAlerts = snapshot?.firingAlerts ?? 0;
  const tracesTotal = snapshot?.tracesTotal ?? traces.length;

  const healthLabel = live
    ? loading && !snapshot
      ? '正在读取监控…'
      : error && !snapshot
        ? '监控数据读取失败'
        : snapshot?.statusLabel ?? '暂无监控数据'
    : '系统运行正常';
  const healthNote = live
    ? loading && !snapshot
      ? '连接 /monitoring/health'
      : error && !snapshot
        ? `${error} · 点右上角刷新重试`
        : snapshot?.statusNote ?? ''
    : `数据采集中 · 更新于 ${mockUpdated}`;
  const healthTone = live
    ? error && !snapshot
      ? 'warn'
      : snapshot?.status === 'ok'
        ? 'up'
        : snapshot?.status === 'degraded'
          ? 'warn'
          : 'mut'
    : 'up';
  const healthColor = healthTone === 'up' ? colors.up : healthTone === 'warn' ? colors.warn : colors.mut;
  const dataTag = live ? (snapshot ? '实时数据' : loading ? '读取中' : '读取失败') : '示例数据';

  const detailView: V9MonitoringTraceDetailView | null = live
    ? detail
    : traceId
      ? (() => {
          const trace = MOCK_TRACES.find((item) => item.id === traceId);
          return mockDetail(traceId, trace?.timeLabel ?? '14:32', trace?.model ?? 'DeepSeek Chat');
        })()
      : null;

  const traceOverlay = traceId ? (
    <>
      <Pressable testID="settings:system:trace-scrim" accessibilityRole="button" accessibilityLabel="关闭弹层" onPress={() => setTraceId(null)} style={styles.scrim} />
      <View testID="settings:system:trace-detail" accessibilityRole="alert" style={styles.sheet}>
        <View style={styles.grab} />
        <View style={styles.sheetHead}><Text style={styles.sheetTitle}>调用链详情</Text><Pressable accessibilityRole="button" accessibilityLabel="关闭" onPress={() => setTraceId(null)} style={styles.close}><V9Icon name="close" size={16} color={colors.ink} /></Pressable></View>
        <View style={styles.sheetBody}>
          {live && detailState !== 'idle' ? (
            <View style={styles.privacyRow}>
              <V9Icon name="activity" size={16} color={colors.ink} />
              <Text style={styles.privacy}>
                {detailState === 'loading' ? '正在读取调用链…' : '该调用链已超出保留期或读取失败。'}
              </Text>
            </View>
          ) : detailView ? (
            <>
              <View style={styles.traceHero}>
                <View style={[styles.statusDot, detailView.warn && styles.statusDotWarn]} />
                <View><Text style={styles.traceModel}>{detailView.model}</Text><Text style={styles.memoryMeta}>{detailView.id} · {detailView.timeLabel}</Text></View>
              </View>
              <View style={styles.traceGrid}>
                <View style={styles.traceMetric}><Text style={styles.memoryMeta}>状态</Text><Text style={styles.traceModel}>{detailView.statusLabel}</Text></View>
                <View style={styles.traceMetric}><Text style={styles.memoryMeta}>总耗时</Text><Text style={styles.traceModel}>{detailView.durationLabel}</Text></View>
                <View style={styles.traceMetric}><Text style={styles.memoryMeta}>Token 用量</Text><Text style={styles.traceModel}>{detailView.tokensLabel}</Text></View>
                <View style={styles.traceMetric}><Text style={styles.memoryMeta}>工具调用</Text><Text style={styles.traceModel}>{detailView.toolsLabel}</Text></View>
              </View>
              <Text style={styles.settingLabel}>上下文阶段</Text>
              <View style={styles.stageList}>
                {detailView.stages.map((stage, index) => (
                  <View key={stage.key} testID={`settings:system:stage:${index}`} style={styles.stageRow}>
                    <Text style={styles.stageText}>{stage.label}</Text>
                    <Text style={styles.stageValue}>{stage.value}</Text>
                  </View>
                ))}
              </View>
              <View style={styles.privacyRow}><V9Icon name="system" size={16} color={colors.ink} /><Text style={styles.privacy}>{detailView.note}</Text></View>
            </>
          ) : null}
        </View>
      </View>
    </>
  ) : null;

  return (
    <SettingsPage testID="settings:system:screen" title="系统" subtitle="运行状态、调用链与告警" onBack={onBack} overlay={traceOverlay}>
      {isV9DesktopLayout() && onToggleNotify ? (
        <SettingsCard testID="settings:system:notify-card" style={styles.notifyCard}>
          <SettingsRow
            testID="settings:notify"
            label="通知"
            icon="bell"
            right={<SettingsToggle testID="settings:notify:toggle" label="通知" value={notify} onChange={onToggleNotify} />}
          />
        </SettingsCard>
      ) : null}
      <SettingsCard testID="settings:system:health" style={styles.healthCard}>
        <View style={styles.healthIcon}><V9Icon name="activity" size={22} color={healthColor} /></View>
        <View style={styles.healthMain}><Text style={styles.healthTitle}>{healthLabel}</Text><Text style={styles.healthSub}>{healthNote}</Text></View>
        <Text style={styles.sample}>{dataTag}</Text>
      </SettingsCard>
      <View style={styles.monitorToolbar}>
        <View style={styles.rangeWrap}>
        <SettingsSegment testID="settings:system:range" options={RANGES} value={range} onChange={changeRange} width={180} />
        </View>
        <Pressable testID="settings:system:refresh" accessibilityRole="button" accessibilityLabel="刷新监控" onPress={refresh} style={styles.refreshIcon}><V9Icon name="refresh" size={20} color={colors.ink} /></Pressable>
      </View>
      <View style={styles.metricGrid}>
        {cards.map((card) => (
          <SettingsCard key={card.id} testID={`settings:system:metric:${card.id}`} style={styles.metricCard}>
            <View style={styles.metricHead}>
              <V9Icon name={CARD_ICONS[card.id] ?? 'system'} size={16} color={colors.ink} />
              <Text style={styles.metricTitle}>{card.title}</Text>
              {card.dataStatus === 'no_data' ? <Text style={styles.sample}>无样本</Text> : null}
            </View>
            <View style={styles.metricValueRow}><Text style={styles.metricValue}>{card.value}</Text><Text style={styles.metricUnit}>{card.unit}</Text></View>
            <View style={styles.metricMetrics}>{card.metrics.slice(0, 5).map((metric) => <View key={metric.label} style={styles.metricLineRow}><Text style={styles.metricLine}>{metric.label}</Text><Text style={styles.metricLineValue}>{metric.value}</Text></View>)}</View>
          </SettingsCard>
        ))}
      </View>
      <SettingsCard testID="settings:system:trend" style={styles.trendCard}>
        <View style={styles.trendHead}><Text style={styles.cardTitle}>请求趋势</Text><Text style={styles.rangeLabel}>{RANGES.find((item) => item.id === range)?.label}</Text></View>
        <View style={styles.legend}><Text style={styles.legendText}>● HTTP</Text><Text style={styles.legendText}>● 模型</Text><Text style={styles.legendText}>● 工具</Text></View>
        <Svg width="100%" height="120" viewBox="0 0 300 120">
          <Line x1="20" y1="20" x2="290" y2="20" stroke="#efefec" />
          <Line x1="20" y1="50" x2="290" y2="50" stroke="#efefec" />
          <Line x1="20" y1="80" x2="290" y2="80" stroke="#efefec" />
          <Line x1="20" y1="110" x2="290" y2="110" stroke="#efefec" />
          {trend.series.map((series) => (
            <Polyline key={series.id} points={trendPolyline(series.points, trend.max)} fill="none" stroke={TREND_COLORS[series.id]} strokeWidth="2.5" />
          ))}
          <SvgText x="20" y="119" fontSize="8" fill="#9a9d97">{trend.fromLabel}</SvgText>
          <SvgText x="132" y="119" fontSize="8" fill="#9a9d97">{trend.midLabel}</SvgText>
          <SvgText x="246" y="119" fontSize="8" fill="#9a9d97">{trend.toLabel}</SvgText>
        </Svg>
      </SettingsCard>
      <SettingsCard testID="settings:system:traces-card" style={styles.memoryList}>
        <View style={styles.monitorCardHead}><Text style={styles.cardTitle}>最近调用链</Text><Text style={styles.rangeLabel}>{tracesTotal} 条</Text></View>
        {traces.length === 0 ? (
          <Text testID="settings:system:traces-empty" style={[styles.memoryMeta, styles.emptyRow]}>窗口内没有调用链</Text>
        ) : (
          traces.map((trace) => (
            <Pressable key={trace.id} testID={`settings:system:trace:${trace.id}`} accessibilityRole="button" onPress={() => openTrace(trace.id)} style={styles.traceRow}>
              <View style={[styles.statusDot, trace.warn && styles.statusDotWarn]} />
              <View style={styles.traceMain}><Text style={styles.traceModel}>{trace.model}</Text><Text style={styles.memoryMeta}>{trace.id} · {trace.timeLabel}</Text></View>
              <View style={styles.traceMeta}><Text style={styles.traceDuration}>{trace.durationLabel}</Text><Text style={styles.memoryMeta}>{trace.tokensLabel}</Text></View>
              <V9Icon name="chevron" size={16} color={colors.ink} />
            </Pressable>
          ))
        )}
      </SettingsCard>
      <SettingsCard testID="settings:system:alerts-card" style={styles.memoryList}>
        <View style={styles.monitorCardHead}><Text style={styles.cardTitle}>事件与告警</Text><Text style={styles.rangeLabel}>活跃告警 {firingAlerts}</Text></View>
        {alerts.length === 0 ? (
          <Text testID="settings:system:alerts-empty" style={[styles.memoryMeta, styles.emptyRow]}>窗口内没有告警</Text>
        ) : (
          alerts.slice(0, 5).map((alert) => (
            <View key={alert.id} testID={`settings:system:alert:${alert.id}`} style={styles.alertRow}>
              <Text style={styles.alertLevel}>{alert.level}</Text>
              <View style={styles.traceMain}><Text style={styles.traceId}>{alert.code}</Text><Text style={styles.memoryMeta}>{alert.source}</Text></View>
              <Text style={styles.memoryMeta}>{alert.timeLabel}</Text>
            </View>
          ))
        )}
      </SettingsCard>
      <SettingsCard testID="settings:system:storage-card" style={styles.memoryList}>
        <View style={styles.monitorCardHead}><Text style={styles.cardTitle}>存储与备份</Text><Text style={styles.rangeLabel}>只读</Text></View>
        {storage.map((row) => <SettingsRow key={row.id} testID={`settings:system:storage:${row.id}`} label={row.label} value={row.value} />)}
      </SettingsCard>
    </SettingsPage>
  );
}

const lightStyles = { ...memorySharedStyles, ...StyleSheet.create({
  summaryCard: { padding: 16, marginBottom: 14 },
  memoryList: { marginBottom: 14 },
  badges: { flexDirection: 'row', gap: 6, marginTop: 9 },
  writeContent: { marginTop: 6, fontSize: 12, lineHeight: 18, color: '#151715' },
  feedbackCard: { marginTop: 14 },
  feedbackRow: { minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12, borderBottomWidth: 1, borderBottomColor: 'rgba(16,40,68,0.08)' },
  detailActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 7, marginTop: 18 },
  correction: { minHeight: 44, marginTop: 14, paddingHorizontal: 12, borderWidth: 1, borderColor: 'rgba(16,40,68,0.08)', borderRadius: 10 },
  refreshIcon: { width: 38, height: 38, alignItems: 'center', justifyContent: 'center' },
  healthCard: { padding: 16, marginBottom: 14, flexDirection: 'row', alignItems: 'center', gap: 12, borderRadius: 16 },
  // 「常规」页删除后，通知开关收到系统页顶部。
  notifyCard: { marginBottom: 14 },
  healthIcon: { width: 42, height: 42, alignItems: 'center', justifyContent: 'center', borderRadius: 13, backgroundColor: '#e8f5ec' },
  healthMain: { flex: 1, gap: 5 },
  healthTitle: { fontSize: 14, fontWeight: '700', color: '#151715' },
  healthSub: { fontSize: 10, color: '#151715' },
  monitorToolbar: { flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 16 },
  rangeWrap: { flex: 1, minWidth: 0 },
  metricGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginBottom: 16 },
  metricCard: { width: '46%', padding: 14, borderRadius: 16 },
  metricHead: { flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 12 },
  metricTitle: { fontSize: 10, fontWeight: '700', color: '#151715' },
  metricValueRow: { flexDirection: 'row', alignItems: 'baseline', gap: 5, marginBottom: 10 },
  metricValue: { fontSize: 22, fontWeight: '800', letterSpacing: -0.88, color: '#151715' },
  metricUnit: { fontSize: 9, color: '#151715' },
  metricMetrics: { marginTop: 0 },
  metricLineRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 5 },
  metricLine: { fontSize: 9, color: '#151715' },
  metricLineValue: { fontSize: 9, fontWeight: '700', color: '#151715' },
  trendCard: { padding: 16, marginBottom: 16, borderRadius: 16 },
  trendHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  rangeLabel: { fontSize: 9, color: '#151715' },
  legend: { flexDirection: 'row', gap: 12 },
  legendText: { fontSize: 9, color: '#151715' },
  chart: { height: 100, flexDirection: 'row', alignItems: 'flex-end', gap: 6, marginTop: 12 },
  bar: { flex: 1, borderRadius: 4, backgroundColor: '#3566a8' },
  sectionLabel: { marginTop: 18, marginBottom: 7, marginLeft: 2, fontSize: 10, fontWeight: '700', color: '#151715' },
  monitorCardHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 14, paddingTop: 14, paddingBottom: 8 },
  statusDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: '#2f7d50' },
  statusDotWarn: { backgroundColor: '#8a5d18' },
  traceRow: { minHeight: 60, flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12, borderBottomWidth: 1, borderBottomColor: 'rgba(16,40,68,0.08)' },
  traceMain: { flex: 1, gap: 4 },
  traceModel: { fontSize: 12, fontWeight: '700', color: '#151715' },
  traceId: { fontSize: 12, fontWeight: '700', color: '#151715' },
  traceMeta: { alignItems: 'flex-end', gap: 4 },
  traceDuration: { fontSize: 11, fontWeight: '700', color: '#151715' },
  traceHero: { flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 14, padding: 14, borderRadius: 14, backgroundColor: 'rgba(16,40,68,0.055)' },
  traceGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginBottom: 14 },
  traceMetric: { width: '48.5%', padding: 12, borderRadius: 12, backgroundColor: '#ffffff', shadowColor: '#151715', shadowOpacity: 0.07, shadowRadius: 18, shadowOffset: { width: 0, height: 7 }, elevation: 6 },
  settingLabel: { marginBottom: 8, fontSize: 10, fontWeight: '700', color: '#151715' },
  stageValue: { fontSize: 12, fontWeight: '700', color: '#151715' },
  alertRow: { minHeight: 56, flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12, borderBottomWidth: 1, borderBottomColor: 'rgba(16,40,68,0.08)' },
  alertLevel: { paddingHorizontal: 6, paddingVertical: 3, borderRadius: 6, backgroundColor: 'rgba(16,40,68,0.055)', fontSize: 8, fontWeight: '800', color: '#151715' },
  privacyRow: { marginTop: 14, flexDirection: 'row', alignItems: 'flex-start', gap: 8, paddingHorizontal: 14, paddingVertical: 12, borderRadius: 12, backgroundColor: 'rgba(16,40,68,0.055)' },
  privacy: { flex: 1, fontSize: 9, lineHeight: 14, color: '#151715' },
  stageList: { gap: 8 },
  stageRow: { minHeight: 38, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12, paddingHorizontal: 12, paddingVertical: 10, borderRadius: 10, backgroundColor: 'rgba(16,40,68,0.055)' },
  stageText: { flex: 1, fontSize: 11, color: '#151715' },
  emptyRow: { paddingHorizontal: 14, paddingVertical: 16 },
}) };

const darkStyles = createDarkStyleSheet(lightStyles);
function useStyles() {
  return useLegacyStyles(lightStyles, darkStyles);
}
