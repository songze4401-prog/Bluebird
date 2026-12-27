import React from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';

import { V9Icon, type V9IconName } from '../../assets/icons';
import { SettingsCard, SettingsPage } from '../../components/settings/SettingsPrimitives';
import { createDarkStyleSheet, useLegacyStyles } from '../../components/settings/legacyStyles';
import { isV9DesktopLayout } from '../../desktop/detect';
import type { V9Connection } from '../../data/settings-mock';
import { useV9 } from '../../V9Provider';

// 应用类连接固定在第一栏：按 id 归类而不是按固定下标切片，
// 后续新增连接或调整顺序不会把邮箱挤到系统栏里。
const APP_CONNECTION_IDS = new Set(['wechat', 'github', 'qqmail', 'gmail']);

export function ConnectionsPage({
  onBack,
  connections,
  onOpen,
  onToggle,
  onAdd,
  busyId = null,
  onOpenServer,
  serverConfigured = false,
  serverLabel,
}: {
  onBack: () => void;
  connections: V9Connection[];
  onOpen: (id: V9Connection['id']) => void;
  onToggle: (id: V9Connection['id']) => void;
  onAdd: () => void;
  onOpenServer?: () => void;
  serverConfigured?: boolean;
  serverLabel?: string;
  /** 正在请求系统权限的连接：对应行显示「连接中…」并禁止重复点击。 */
  busyId?: V9Connection['id'] | null;
}) {
  const styles = useStyles();
  const desktop = isV9DesktopLayout();
  const { colors } = useV9();
  const apps = connections.filter((connection) => APP_CONNECTION_IDS.has(connection.id));
  // 系统权限是手机端的能力（日历/短信/定位/通讯录/文件）。电脑端这些权限
  // 走不到也没法申请，整栏直接不显示，免得给出一排点了没反应的入口。
  const system = desktop ? [] : connections.filter((connection) => !APP_CONNECTION_IDS.has(connection.id));

  return (
    <SettingsPage
      testID="settings:connections:screen"
      title="连接"
      subtitle={desktop ? '微信、GitHub、邮箱' : '微信、GitHub、邮箱与系统权限'}
      onBack={onBack}
      right={<Pressable testID="settings:connections:add" accessibilityRole="button" accessibilityLabel="添加连接" onPress={onAdd} style={styles.add}><V9Icon name="plus" size={20} color={colors.ink} /></Pressable>}
    >
      {desktop && <Text style={[styles.desktopGroupLabel, { color: colors.mut }]}>应用</Text>}
      {Platform.OS === 'android' && onOpenServer && (
        <>
          <Text style={[styles.desktopGroupLabel, { color: colors.mut }]}>Bluebird 后端</Text>
          <SettingsCard testID="settings:connections:server-card" style={styles.card}>
            <Pressable
              testID="settings:connections:server"
              accessibilityRole="button"
              onPress={onOpenServer}
              style={[styles.row, { borderBottomColor: colors.line }]}
            >
              <View style={[styles.brand, { backgroundColor: colors.soft }]}><V9Icon name="connect" size={20} color={colors.ink} /></View>
              <View style={styles.rowText}>
                <Text style={[styles.name, { color: colors.ink }]}>服务器连接</Text>
                <Text style={[styles.description, { color: colors.ink }]}>配置远程 Bluebird API 地址与访问令牌</Text>
                <Text style={[styles.state, { color: colors.ink }]}>{serverConfigured ? serverLabel || '已保存' : '未配置'}</Text>
              </View>
              <Text style={[styles.connectText, { color: colors.ink }]}>设置</Text>
            </Pressable>
          </SettingsCard>
        </>
      )}
      <SettingsCard testID="settings:connections:apps-card" style={styles.card}>
        {apps.map((connection) => (
          <ConnectionRow key={connection.id} connection={connection} onOpen={() => onOpen(connection.id)} onToggle={() => onToggle(connection.id)} busy={busyId === connection.id} />
        ))}
      </SettingsCard>
      {system.length > 0 && (
        <>
          {desktop && <Text style={[styles.desktopGroupLabel, { color: colors.mut }]}>系统权限</Text>}
          <SettingsCard testID="settings:connections:system-card" style={styles.card}>
            {system.map((connection) => (
              <ConnectionRow key={connection.id} connection={connection} onOpen={() => onOpen(connection.id)} onToggle={() => onToggle(connection.id)} busy={busyId === connection.id} />
            ))}
          </SettingsCard>
        </>
      )}
    </SettingsPage>
  );
}

function ConnectionRow({ connection, onOpen, onToggle, busy = false }: { connection: V9Connection; onOpen: () => void; onToggle: () => void; busy?: boolean }) {
  const styles = useStyles();
  const { colors, resolvedTheme } = useV9();
  const iconTone = connection.id === 'github' || connection.id === 'qqmail' || connection.id === 'gmail'
    ? connection.id
    : 'system';
  const tone = CONNECTION_ICON_STYLES[iconTone];
  // 桌面深色下品牌色只剩近黑的字色，换成主题色才看得见；QQ/谷歌邮箱保留品牌色。
  const toneOnDark = isV9DesktopLayout() && resolvedTheme === 'dark' && (iconTone === 'github' || iconTone === 'system');
  const label = busy ? '连接中…' : connection.connected ? '断开' : '连接';
  return (
    <View style={[styles.row, { borderBottomColor: colors.line }]}>
      <Pressable testID={`settings:connections:row:${connection.id}`} accessibilityRole="button" onPress={onOpen} style={styles.rowMain}>
        <View style={[styles.brand, { backgroundColor: toneOnDark ? colors.soft : tone.backgroundColor }]}><V9Icon name={connection.icon as V9IconName} size={20} color={toneOnDark ? colors.ink : tone.color} /></View>
        <View style={styles.rowText}>
          <Text style={[styles.name, { color: colors.ink }]}>{connection.name}</Text>
          <Text style={[styles.description, { color: colors.ink }]}>{connection.shortDescription}</Text>
          <Text style={[styles.state, { color: colors.ink }]}>{connection.connected ? connection.account : '未连接'}</Text>
        </View>
        {connection.connected && <View testID={`settings:connections:dot:${connection.id}`} style={styles.dot} />}
      </Pressable>
      <Pressable
        testID={`settings:connections:toggle:${connection.id}`}
        accessibilityRole="button"
        accessibilityState={{ disabled: busy, busy }}
        // 胶囊本身较窄，补一点命中区域，避免只能点中文字。
        hitSlop={6}
        disabled={busy}
        onPress={onToggle}
        style={[styles.connect, connection.connected && styles.connectSmall, { backgroundColor: connection.connected ? colors.soft : colors.card }]}
      >
        <Text style={[styles.connectText, { color: connection.connected ? colors.ink : colors.on }]}>{label}</Text>
      </Pressable>
    </View>
  );
}

const CONNECTION_ICON_STYLES = {
  github: { backgroundColor: 'rgba(16,40,68,0.055)', color: '#151715' },
  qqmail: { backgroundColor: '#e8f1ff', color: '#1677ff' },
  gmail: { backgroundColor: '#fdecea', color: '#ea4335' },
  system: { backgroundColor: '#eef0f4', color: '#151715' },
} as const;

export function ConnectionDetailPage({
  connection,
  onBack,
  onToggle,
  onAdd,
  busy = false,
}: {
  connection: V9Connection;
  onBack: () => void;
  onToggle: () => void;
  onAdd: () => void;
  /** 正在请求系统权限：按钮显示「连接中…」并禁止重复点击。 */
  busy?: boolean;
}) {
  const styles = useStyles();
  const { colors, resolvedTheme } = useV9();
  const screenId = connection.id.startsWith('system-')
    ? connection.id.replace('system-', '')
    : connection.id === 'qqmail'
      ? 'qq-mail'
      : connection.id;
  const iconTone = connection.id === 'github' || connection.id === 'qqmail' || connection.id === 'gmail'
    ? connection.id
    : 'system';
  const toneOnDark = isV9DesktopLayout() && resolvedTheme === 'dark' && (iconTone === 'github' || iconTone === 'system');
  const toggleLabel = busy
    ? '连接中…'
    : connection.connected
      ? '断开连接'
      : `连接 ${connection.name}`;

  return (
    <SettingsPage
      testID={`settings:connection-${screenId}:screen`}
      title={connection.name}
      subtitle="连接详情与授权状态"
      onBack={onBack}
      right={<Pressable testID={`settings:connection-${connection.id}:add`} accessibilityRole="button" accessibilityLabel="添加连接" onPress={onAdd} style={styles.add}><V9Icon name="plus" size={20} color={colors.ink} /></Pressable>}
    >
      <View testID={`settings:connection-${connection.id}:detail`} style={styles.detailCard}>
        <View style={[styles.detailIcon, CONNECTION_ICON_STYLES[iconTone], toneOnDark && { backgroundColor: colors.soft }]}>
          <V9Icon name={connection.icon as V9IconName} size={32} color={toneOnDark ? colors.ink : CONNECTION_ICON_STYLES[iconTone].color} />
        </View>
        <Text testID={`settings:connection-${connection.id}:title`} style={styles.detailTitle}>{connection.name}</Text>
        <View testID={`settings:connection-${connection.id}:status`} style={styles.detailStatus}>
          {connection.connected ? (
            <>
              <View style={styles.connectionDot} />
              <Text style={styles.detailStatusText}>{connection.account}</Text>
            </>
          ) : (
            <Text style={styles.detailStatusText}>未连接</Text>
          )}
        </View>
        <Text testID={`settings:connection-${connection.id}:description`} style={styles.detailDescription}>{connection.description}</Text>
        <View style={styles.detailActions}>
          <Pressable
            testID={`settings:connection-${connection.id}:toggle`}
            accessibilityRole="button"
            accessibilityState={{ disabled: busy, busy }}
            disabled={busy}
            onPress={onToggle}
            style={[
              styles.detailButton,
              connection.connected
                ? { backgroundColor: colors.surface, borderColor: colors.line }
                : { backgroundColor: colors.card, borderColor: colors.card },
            ]}
          >
            <Text style={[styles.detailButtonText, { color: connection.connected ? colors.down : colors.on }]}>{toggleLabel}</Text>
          </Pressable>
        </View>
      </View>
    </SettingsPage>
  );
}

const lightStyles = StyleSheet.create({
  add: { width: 38, height: 38, alignItems: 'center', justifyContent: 'center', borderRadius: 12, backgroundColor: '#ffffff', shadowColor: '#151715', shadowOpacity: 0.07, shadowRadius: 18, shadowOffset: { width: 0, height: 7 }, elevation: 6 },
  groupLabel: { marginTop: 18, marginBottom: 7, marginLeft: 2, fontSize: 10, fontWeight: '700' },
  desktopGroupLabel: { marginTop: 14, marginBottom: 8, marginLeft: 2, fontSize: 11.5, fontWeight: '500' },
  card: { marginBottom: 12 },
  row: { minHeight: 64, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, borderBottomWidth: 1 },
  rowMain: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 10 },
  brand: { width: 34, height: 34, alignItems: 'center', justifyContent: 'center', borderRadius: 11 },
  rowText: { flex: 1, gap: 2 },
  name: { fontSize: 13, fontWeight: '700' },
  description: { fontSize: 10, color: '#151715' },
  state: { fontSize: 9, color: '#151715' },
  dot: { width: 6, height: 6, borderRadius: 3, backgroundColor: '#24a148' },
  connect: { minHeight: 30, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 12, borderRadius: 999 },
  connectSmall: { minHeight: 24, paddingHorizontal: 8 },
  connectText: { fontSize: 10, fontWeight: '700' },
  detailCard: { paddingHorizontal: 18, paddingVertical: 22, borderRadius: 18, backgroundColor: '#ffffff', alignItems: 'center', shadowColor: '#151715', shadowOpacity: 0.07, shadowRadius: 18, shadowOffset: { width: 0, height: 7 }, elevation: 6 },
  detailIcon: { width: 62, height: 62, alignItems: 'center', justifyContent: 'center', borderRadius: 19 },
  detailTitle: { marginTop: 15, marginBottom: 6, fontSize: 19, color: '#151715' },
  detailStatus: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  detailStatusText: { fontSize: 10, color: '#151715' },
  connectionDot: { width: 6, height: 6, borderRadius: 3, backgroundColor: '#24a148' },
  detailDescription: { marginTop: 16, fontSize: 12, lineHeight: 21, color: '#151715', textAlign: 'left' },
  detailActions: { width: '100%', gap: 8, marginTop: 18 },
  detailButton: { width: '100%', minHeight: 34, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 12, borderWidth: 1, borderRadius: 9 },
  detailButtonText: { fontSize: 11, fontWeight: '700' },
});

const darkStyles = createDarkStyleSheet(lightStyles);
function useStyles() {
  return useLegacyStyles(lightStyles, darkStyles);
}
