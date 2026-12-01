import React, { useEffect, useState } from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import Svg, { Line, Polyline, Text as SvgText } from 'react-native-svg';

import { V9Icon, type V9IconName } from '../../assets/icons';
import { SettingsCard, SettingsPage, SettingsRow, SettingsSegment } from '../../components/settings/SettingsPrimitives';
import { V9_ALERTS, V9_METRICS, V9_STORAGE, V9_TRACES } from '../../data/settings-mock';
import { V9_RADII } from '../../theme';
import { useV9 } from '../../V9Provider';

const RANGES = [{ id: '1h', label: '1小时' }, { id: '24h', label: '24小时' }, { id: '7d', label: '7天' }] as const;

export function SystemPage({ onBack }: { onBack: () => void }) {
  const { colors } = useV9();
  const [range, setRange] = useState<(typeof RANGES)[number]['id']>('1h');
  const [traceId, setTraceId] = useState<string | null>(null);
  const [updatedTime, setUpdatedTime] = useState('14:32:08');

  useEffect(() => {
    if (Platform.OS !== 'web' || !traceId) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setTraceId(null);
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [traceId]);

  const traceOverlay = traceId ? (
    <>
      <Pressable testID="settings:system:trace-scrim" accessibilityRole="button" accessibilityLabel="关闭弹层" onPress={() => setTraceId(null)} style={styles.scrim} />
      <View testID="settings:system:trace-detail" accessibilityRole="dialog" style={styles.sheet}>
        <View style={styles.grab} />
        <View style={styles.sheetHead}><Text style={styles.sheetTitle}>调用链详情</Text><Pressable accessibilityRole="button" accessibilityLabel="关闭" onPress={() => setTraceId(null)} style={styles.close}><V9Icon name="close" size={16} color="#151715" /></Pressable></View>
        <View style={styles.sheetBody}>
          <View style={styles.traceHero}><View style={styles.statusDot} /><View><Text style={styles.traceModel}>DeepSeek Chat</Text><Text style={styles.memoryMeta}>{traceId} · 14:32:06</Text></View></View>
          <View style={styles.traceGrid}><View style={styles.traceMetric}><Text style={styles.memoryMeta}>状态</Text><Text style={styles.traceModel}>成功</Text></View><View style={styles.traceMetric}><Text style={styles.memoryMeta}>总耗时</Text><Text style={styles.traceModel}>2.4s</Text></View><View style={styles.traceMetric}><Text style={styles.memoryMeta}>Token 用量</Text><Text style={styles.traceModel}>1.2k</Text></View><View style={styles.traceMetric}><Text style={styles.memoryMeta}>工具调用</Text><Text style={styles.traceModel}>1 / 1 成功</Text></View></View>
          <Text style={styles.settingLabel}>上下文阶段</Text>
          <View style={styles.stageList}>
            {[['候选 candidate', '10'], ['选中 selected', '8'], ['接受 accepted', '6'], ['注入 injected', '5'], ['发送 sent', '4'], ['消费 consumed', '未知']].map(([stage, value], index) => <View key={stage} testID={`settings:system:stage:${index}`} style={styles.stageRow}><Text style={styles.stageText}>{stage}</Text><Text style={styles.stageValue}>{value}</Text></View>)}
          </View>
          <View style={styles.privacyRow}><V9Icon name="system" size={16} color={colors.ink} /><Text style={styles.privacy}>consumed 不由后端推断，HTTP 成功不代表模型已消费上下文。</Text></View>
        </View>
      </View>
    </>
  ) : null;

  return (
    <SettingsPage testID="settings:system:screen" title="系统" onBack={onBack} overlay={traceOverlay}>
      <SettingsCard testID="settings:system:health" style={styles.healthCard}>
        <View style={styles.healthIcon}><V9Icon name="activity" size={22} color={colors.up} /></View>
        <View style={styles.healthMain}><Text style={styles.healthTitle}>系统运行正常</Text><Text style={styles.healthSub}>数据采集中 · 更新于 {updatedTime}</Text></View>
        <Text style={styles.sample}>示例数据</Text>
      </SettingsCard>
      <View style={styles.monitorToolbar}>
        <View style={styles.rangeWrap}>
        <SettingsSegment testID="settings:system:range" options={RANGES} value={range} onChange={setRange} />
        </View>
        <Pressable testID="settings:system:refresh" accessibilityRole="button" accessibilityLabel="刷新监控" onPress={() => setUpdatedTime(new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }))} style={styles.refreshIcon}><V9Icon name="refresh" size={20} color={colors.ink} /></Pressable>
      </View>
      <View style={styles.metricGrid}>
        {V9_METRICS.map((metric) => (
          <SettingsCard key={metric.id} testID={`settings:system:metric:${metric.id}`} style={styles.metricCard}>
            <View style={styles.metricHead}><V9Icon name={metric.icon as V9IconName} size={16} color={colors.ink} /><Text style={styles.metricTitle}>{metric.title}</Text></View>
            <View style={styles.metricValueRow}><Text style={styles.metricValue}>{metric.value}</Text><Text style={styles.metricUnit}>{metric.unit}</Text></View>
            <View style={styles.metricMetrics}>{metric.metrics.map(([label, value]) => <View key={label} style={styles.metricLineRow}><Text style={styles.metricLine}>{label}</Text><Text style={styles.metricLineValue}>{value}</Text></View>)}</View>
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
          <Polyline points="20,92 55,84 90,88 125,68 160,72 195,52 230,58 265,38 290,44" fill="none" stroke="#5786fe" strokeWidth="2.5" />
          <Polyline points="20,102 55,96 90,98 125,86 160,90 195,76 230,82 265,66 290,70" fill="none" stroke="#6950ef" strokeWidth="2.5" />
          <Polyline points="20,108 55,104 90,106 125,98 160,100 195,92 230,94 265,84 290,88" fill="none" stroke="#2f7d50" strokeWidth="2.5" />
          <SvgText x="20" y="119" fontSize="8" fill="#9a9d97">14:00</SvgText>
          <SvgText x="132" y="119" fontSize="8" fill="#9a9d97">14:15</SvgText>
          <SvgText x="246" y="119" fontSize="8" fill="#9a9d97">14:30</SvgText>
        </Svg>
      </SettingsCard>
      <SettingsCard testID="settings:system:traces-card" style={styles.memoryList}>
        <View style={styles.monitorCardHead}><Text style={styles.cardTitle}>最近调用链</Text><Text style={styles.rangeLabel}>3 条</Text></View>
        {V9_TRACES.map((trace) => (
          <Pressable key={trace.id} testID={`settings:system:trace:${trace.id}`} accessibilityRole="button" onPress={() => setTraceId(trace.id)} style={styles.traceRow}>
            <View style={[styles.statusDot, trace.id === 'tr_c93f4a17' && styles.statusDotWarn]} />
            <View style={styles.traceMain}><Text style={styles.traceModel}>{trace.model}</Text><Text style={styles.memoryMeta}>{trace.id} · {trace.time}</Text></View>
            <View style={styles.traceMeta}><Text style={styles.traceDuration}>{trace.duration}</Text><Text style={styles.memoryMeta}>{trace.tokens} tokens</Text></View>
            <V9Icon name="chevron" size={16} color={colors.ink} />
          </Pressable>
        ))}
      </SettingsCard>
      <SettingsCard testID="settings:system:alerts-card" style={styles.memoryList}>
        <View style={styles.monitorCardHead}><Text style={styles.cardTitle}>事件与告警</Text><Text style={styles.rangeLabel}>活跃告警 0</Text></View>
        {V9_ALERTS.map((alert) => (
          <View key={alert.id} testID={`settings:system:alert:${alert.id}`} style={styles.alertRow}>
            <Text style={styles.alertLevel}>{alert.level}</Text>
            <View style={styles.traceMain}><Text style={styles.traceId}>{alert.code}</Text><Text style={styles.memoryMeta}>{alert.source}</Text></View>
            <Text style={styles.memoryMeta}>{alert.time}</Text>
          </View>
        ))}
      </SettingsCard>
      <SettingsCard testID="settings:system:storage-card" style={styles.memoryList}>
        <View style={styles.monitorCardHead}><Text style={styles.cardTitle}>存储与备份</Text><Text style={styles.rangeLabel}>只读</Text></View>
        {V9_STORAGE.map((row) => <SettingsRow key={row.id} testID={`settings:system:storage:${row.id}`} label={row.label} value={row.value} />)}
      </SettingsCard>
    </SettingsPage>
  );
}

const FILL = { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 } as const;

const styles = StyleSheet.create({
  tabBody: { paddingTop: 14, gap: 14 },
  heroCard: { padding: 18 },
  heroTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  heroLabel: { fontSize: 11, fontWeight: '700' },
  sample: { paddingHorizontal: 8, paddingVertical: 4, borderRadius: 999, backgroundColor: '#efefec', fontSize: 9 },
  heroNumber: { marginTop: 8, fontSize: 34, fontWeight: '800', lineHeight: 38 },
  heroUnit: { marginLeft: 5, fontSize: 11, fontWeight: '700' },
  statsGrid: { flexDirection: 'row', gap: 8, marginTop: 16 },
  stat: { flex: 1, paddingVertical: 10, borderRadius: 12, backgroundColor: '#efefec', alignItems: 'center' },
  statLabel: { fontSize: 9, color: '#151715' },
  statValue: { marginTop: 4, fontSize: 17, fontWeight: '800', color: '#151715' },
  summaryCard: { padding: 16, marginBottom: 14 },
  cardTitle: { marginBottom: 8, fontSize: 14, fontWeight: '700', color: '#151715' },
  cardText: { fontSize: 12, lineHeight: 19, color: '#151715' },
  inlineActions: { flexDirection: 'row', gap: 7, marginTop: 12 },
  smallPrimary: { minHeight: 32, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 12, borderRadius: 9, backgroundColor: '#151715' },
  smallPrimaryText: { fontSize: 10, fontWeight: '700', color: '#ffffff' },
  smallButton: { minHeight: 32, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 12, borderWidth: 1, borderColor: 'rgba(21,23,21,.09)', borderRadius: 9, backgroundColor: '#ffffff' },
  smallButtonText: { fontSize: 10, fontWeight: '700', color: '#151715' },
  search: { minHeight: 42, flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, borderWidth: 1, borderColor: 'rgba(21,23,21,.09)', borderRadius: 13, backgroundColor: '#ffffff' },
  searchInput: { flex: 1, fontSize: 12 },
  filterScroll: { flexGrow: 0 },
  filterRow: { flexDirection: 'row', gap: 6 },
  filter: { minHeight: 30, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 10, borderRadius: 999, backgroundColor: '#efefec' },
  filterActive: { backgroundColor: '#151715' },
  filterText: { fontSize: 10, fontWeight: '700', color: '#151715' },
  memoryList: { marginBottom: 14 },
  memoryRow: { padding: 14, borderBottomWidth: 1, borderBottomColor: 'rgba(21,23,21,.09)' },
  memoryTop: { flexDirection: 'row', alignItems: 'flex-start', gap: 10 },
  memoryContent: { flex: 1, fontSize: 12, fontWeight: '700', lineHeight: 18, color: '#151715' },
  chevron: { fontSize: 18, lineHeight: 18, color: '#151715' },
  badges: { flexDirection: 'row', gap: 6, marginTop: 9 },
  badge: { paddingHorizontal: 7, paddingVertical: 4, borderRadius: 999, backgroundColor: '#efefec', fontSize: 9, fontWeight: '700', color: '#151715' },
  empty: { padding: 20, textAlign: 'center', fontSize: 12, color: '#151715' },
  memoryType: { fontSize: 9, fontWeight: '700', color: '#151715' },
  writeContent: { marginTop: 6, fontSize: 12, lineHeight: 18, color: '#151715' },
  memoryMeta: { marginTop: 7, fontSize: 9, color: '#151715' },
  profileCard: { marginBottom: 14 },
  profileRow: { minHeight: 50, flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12, borderBottomWidth: 1, borderBottomColor: 'rgba(21,23,21,.09)' },
  profileText: { flex: 1, fontSize: 11, lineHeight: 17, color: '#151715' },
  refresh: { minHeight: 36, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6 },
  refreshText: { fontSize: 11, fontWeight: '700', color: '#151715' },
  feedbackCard: { marginTop: 14 },
  feedbackRow: { minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12, borderBottomWidth: 1, borderBottomColor: 'rgba(21,23,21,.09)' },
  scrim: { ...FILL, zIndex: 20, backgroundColor: 'rgba(21,23,21,.36)' },
  sheet: { position: 'absolute', left: 0, right: 0, bottom: 0, height: '86%', zIndex: 21, overflow: 'hidden', borderTopLeftRadius: V9_RADII.sheet, borderTopRightRadius: V9_RADII.sheet, backgroundColor: '#ffffff' },
  grab: { width: 36, height: 4, marginTop: 10, marginBottom: 4, alignSelf: 'center', borderRadius: 2, backgroundColor: 'rgba(21,23,21,.09)' },
  sheetHead: { minHeight: 60, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 20, borderBottomWidth: 1, borderBottomColor: 'rgba(21,23,21,.09)' },
  sheetTitle: { flex: 1, fontSize: 17, color: '#151715' },
  close: { width: 38, height: 38, alignItems: 'center', justifyContent: 'center' },
  sheetBody: { flex: 1, paddingTop: 14, paddingHorizontal: 20, paddingBottom: 26 },
  detailContent: { marginTop: 8, marginBottom: 8, fontSize: 14, lineHeight: 22, color: '#151715' },
  detailActions: { flexDirection: 'row', flexWrap: 'wrap', gap: 7, marginTop: 18 },
  correction: { minHeight: 44, marginTop: 14, paddingHorizontal: 12, borderWidth: 1, borderColor: 'rgba(21,23,21,.09)', borderRadius: 10 },
  deleteText: { fontSize: 10, fontWeight: '700', color: '#b23a2f' },
  refreshIcon: { width: 38, height: 38, alignItems: 'center', justifyContent: 'center' },
  healthCard: { padding: 16, marginBottom: 14, flexDirection: 'row', alignItems: 'center', gap: 12, borderRadius: 16 },
  healthIcon: { width: 42, height: 42, alignItems: 'center', justifyContent: 'center', borderRadius: 13, backgroundColor: '#e8f5ec' },
  healthMain: { flex: 1, gap: 5 },
  healthTitle: { fontSize: 14, fontWeight: '700', color: '#151715' },
  healthSub: { fontSize: 10, color: '#151715' },
  monitorToolbar: { flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 16 },
  rangeWrap: { flex: 1, minWidth: 0 },
  metricGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginBottom: 16 },
  metricCard: { width: '48.5%', padding: 14, borderRadius: 16 },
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
  traceRow: { minHeight: 60, flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12, borderBottomWidth: 1, borderBottomColor: 'rgba(21,23,21,.09)' },
  traceMain: { flex: 1, gap: 4 },
  traceModel: { fontSize: 12, fontWeight: '700', color: '#151715' },
  traceId: { fontSize: 12, fontWeight: '700', color: '#151715' },
  traceMeta: { alignItems: 'flex-end', gap: 4 },
  traceDuration: { fontSize: 11, fontWeight: '700', color: '#151715' },
  traceHero: { flexDirection: 'row', alignItems: 'center', gap: 12, marginBottom: 14, padding: 14, borderRadius: 14, backgroundColor: '#efefec' },
  traceGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginBottom: 14 },
  traceMetric: { width: '48.5%', padding: 12, borderRadius: 12, backgroundColor: '#ffffff', shadowColor: '#151715', shadowOpacity: 0.07, shadowRadius: 18, shadowOffset: { width: 0, height: 7 }, elevation: 6 },
  settingLabel: { marginBottom: 8, fontSize: 10, fontWeight: '700', color: '#151715' },
  stageValue: { fontSize: 12, fontWeight: '700', color: '#151715' },
  alertRow: { minHeight: 56, flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12, borderBottomWidth: 1, borderBottomColor: 'rgba(21,23,21,.09)' },
  alertLevel: { paddingHorizontal: 6, paddingVertical: 3, borderRadius: 6, backgroundColor: '#efefec', fontSize: 8, fontWeight: '800', color: '#151715' },
  privacyRow: { marginTop: 14, flexDirection: 'row', alignItems: 'flex-start', gap: 8, paddingHorizontal: 14, paddingVertical: 12, borderRadius: 12, backgroundColor: '#efefec' },
  privacy: { flex: 1, fontSize: 9, lineHeight: 14, color: '#151715' },
  stageList: { gap: 8 },
  stageRow: { minHeight: 38, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12, paddingHorizontal: 12, paddingVertical: 10, borderRadius: 10, backgroundColor: '#efefec' },
  stageText: { flex: 1, fontSize: 11, color: '#151715' },
});
