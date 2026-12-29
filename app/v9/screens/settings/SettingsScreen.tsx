import React, { useCallback, useEffect, useState } from 'react';
import { Alert, Linking, Pressable, StyleSheet, Text, View } from 'react-native';

import { ConnectionDetailPage, ConnectionsPage } from './ConnectionPages';
import { MemoryPage } from './MemoryPage';
import { VoicePage } from './VoicePage';
import { WechatClawBotPage } from './WechatPage';
import { ServerConnectionPage } from './ServerConnectionPage';
import type { V9AgentPolicyConfig, V9AgentPolicySource, V9AppInfoSource, V9DeviceSource, V9MemorySource, V9ModelSource, V9MonitoringSource, V9ProfileSource, V9SavedServerConnection, V9ServerConnectionSource, V9UsageSource, V9VoiceSource, V9WechatSource, V9WechatStatus } from '../../backend/types';
import { SystemPage } from './MemorySystemPages';
import { CustomModelPage, ModelPage, SearchMcpPage } from './ModelPages';
import {
  AboutPage,
  AccountPage,
  AvatarPage,
  DevicesPage,
  FontSizePage,
  LanguagePage,
  ProfilePage,
  SkillsPage,
} from './PersonalPages';
import { SettingsCard, SettingsPage, SettingsRow, SettingsSegment, SettingsToggle } from '../../components/settings/SettingsPrimitives';
import { isV9DesktopLayout } from '../../desktop/detect';
import { V9DesktopSettingsShell } from '../../desktop/settings/V9DesktopSettingsShell';
import { V9DesktopAccountPage, V9DesktopAppearancePage } from '../../desktop/settings/V9DesktopSettingsPages';
import { V9DesktopMemoryPage } from '../../desktop/settings/V9DesktopMemoryPage';
import { V9DesktopUsagePage } from '../../desktop/settings/V9DesktopUsagePage';
import { V9_CONNECTIONS, type V9Connection, type V9ConnectionId, type V9SettingsSection } from '../../data/settings-mock';
import {
  DEVICE_KIND_BY_CONNECTION,
  connectDevice,
  loadDeviceConnections,
  saveDeviceConnections,
  type DeviceConnections,
  type DeviceKind,
} from '../../device-context';
import { V9_GLASS, V9_ACCENTS } from '../../theme';
import { useV9 } from '../../V9Provider';

type Section = V9SettingsSection | 'main';

function deviceKindOf(id: V9ConnectionId): DeviceKind | null {
  return DEVICE_KIND_BY_CONNECTION[id as keyof typeof DEVICE_KIND_BY_CONNECTION] || null;
}

// 系统权限弹窗在个别机型/系统版本上可能一直不回调；超时按失败处理，
// 避免按钮永久停在无反馈状态。
const CONNECT_TIMEOUT_MS = 15_000;

async function connectWithTimeout(kind: DeviceKind) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), CONNECT_TIMEOUT_MS);
  });
  try {
    return await Promise.race([connectDevice(kind), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 把持久化的设备授权状态合并进连接列表（微信/GitHub 等由各自通道维护）。 */
function applyDeviceState(list: V9Connection[], state: DeviceConnections): V9Connection[] {
  return list.map(connection => {
    const kind = deviceKindOf(connection.id);
    const stored = kind ? state[kind] : undefined;
    if (!kind || !stored) return connection;
    return {
      ...connection,
      connected: stored.connected,
      account: stored.connected ? stored.account || '已授权' : '未连接',
    };
  });
}

function AutonomySettingsPage({ onBack, source }: { onBack: () => void; source?: V9AgentPolicySource }) {
  const { colors } = useV9();
  const [policy, setPolicy] = useState<V9AgentPolicyConfig | null>(null);
  const [loading, setLoading] = useState(Boolean(source));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(source ? null : '未连接：缺少 Agent 策略数据源，设置不可读取或保存。');

  useEffect(() => {
    let active = true;
    if (!source) return () => { active = false; };
    source.get().then((value) => {
      if (!active) return;
      setPolicy(value);
      setLoading(false);
    }).catch(() => {
      if (!active) return;
      setPolicy(null);
      setLoading(false);
      setError('连接或读取不可用，无法加载自主执行策略。');
    });
    return () => { active = false; };
  }, [source]);

  async function toggleAutoRunLowRisk() {
    if (!source || !policy || loading || saving) return;
    const enabled = !policy.autonomy.autoRunLowRisk;
    const next: V9AgentPolicyConfig = { ...policy, autonomy: { ...policy.autonomy, autoRunLowRisk: enabled } };
    setSaving(true);
    setError(null);
    try {
      const saved = await source.save(next);
      if (saved.autonomy.autoRunLowRisk !== enabled) throw new Error('Policy value was not persisted');
      setPolicy(saved);
    } catch {
      setError('保存失败，当前设置未更改，请检查服务连接后重试。');
    } finally {
      setSaving(false);
    }
  }

  return (
    <SettingsPage testID="settings:autonomy:screen" title="自主执行模式" subtitle="管理低风险操作的自动执行范围。" onBack={onBack}>
      <SettingsCard testID="settings:autonomy:card" style={styles.groupCard}>
        <SettingsRow
          testID="settings:autonomy:row"
          label="低风险操作自动执行"
          right={<SettingsToggle
            testID="settings:autonomy:toggle"
            label="低风险操作自动执行"
            value={policy?.autonomy.autoRunLowRisk ?? false}
            disabled={!source || !policy || loading || saving}
            onChange={toggleAutoRunLowRisk}
          />}
        />
        <Text testID="settings:autonomy:description" style={[styles.autonomyDescription, { color: colors.mut }]}>
          开启后，低风险操作可自动执行；关闭后，低风险操作会暂停自动执行。高风险操作仍会单独请求确认。
        </Text>
        {loading && <Text testID="settings:autonomy:status" accessibilityRole="text" style={[styles.autonomyStatus, { color: colors.mut }]}>正在读取策略…</Text>}
        {saving && <Text testID="settings:autonomy:saving" accessibilityRole="text" style={[styles.autonomyStatus, { color: colors.mut }]}>正在保存…</Text>}
        {!!error && <Text testID="settings:autonomy:error" accessibilityRole="alert" style={[styles.autonomyStatus, { color: colors.down }]}>{error}</Text>}
      </SettingsCard>
    </SettingsPage>
  );
}

export function SettingsScreen({ memorySource, modelSource, profileSource, voiceSource, deviceSource, wechatSource, monitoringSource, usageSource, appInfoSource, serverConnectionSource, agentPolicySource }: { memorySource?: V9MemorySource; modelSource?: V9ModelSource; profileSource?: V9ProfileSource; voiceSource?: V9VoiceSource; deviceSource?: V9DeviceSource; wechatSource?: V9WechatSource; monitoringSource?: V9MonitoringSource; usageSource?: V9UsageSource; appInfoSource?: V9AppInfoSource; serverConnectionSource?: V9ServerConnectionSource; agentPolicySource?: V9AgentPolicySource }) {
  const {
    colors,
    resolvedTheme,
    themePreference,
    setThemePreference,
    accent,
    setAccent,
    avatarUri,
    setAvatarUri,
    profileFromChat,
    settingsSection,
    setProfileFromChat,
    setView,
    showToast,
  } = useV9();
  // 从聊天头像进入时直接落在编辑页；桌面从账号页开始（已无「常规」聚合页），手机仍从设置主页开始。
  // 桌面用户菜单可以直接指定分区（例如「外观」）。
  // 「未连接服务器」提示条直达服务器连接页：设置页直接以连接分区 + 已打开子页起步。
  const openServerConnectionDirectly = settingsSection === 'server-connection' && Boolean(serverConnectionSource);
  const initialSettingsSection: Section = settingsSection === 'server-connection' ? 'connections' : settingsSection ?? (profileFromChat ? 'profile' : (isV9DesktopLayout() ? 'account' : 'main'));
  const [section, setSection] = useState<Section>(initialSettingsSection);
  const [notify, setNotify] = useState(true);
  const [connections, setConnections] = useState<V9Connection[]>(V9_CONNECTIONS);
  const [connectionId, setConnectionId] = useState<V9ConnectionId | null>(null);
  const [serverConnectionOpen, setServerConnectionOpen] = useState(openServerConnectionDirectly);
  const [savedServer, setSavedServer] = useState<V9SavedServerConnection | null>(null);
  // 正在请求系统权限的连接 id：用于把「连接」按钮切成「连接中…」并防重复点击。
  const [connectingId, setConnectingId] = useState<V9ConnectionId | null>(null);

  const handleWechatStatus = useCallback((next: V9WechatStatus) => {
    setConnections(previous =>
      previous.map(connection =>
        connection.id === 'wechat'
          ? {
              ...connection,
              connected: next.connected,
              account: next.connected ? next.account?.botId || '已连接' : '未连接',
            }
          : connection
      )
    );
  }, []);

  // 微信连接状态以服务端为准：进入设置页时同步一次，避免列表一直显示“未连接”。
  useEffect(() => {
    if (!wechatSource) return;
    let alive = true;
    wechatSource
      .status()
      .then(next => {
        if (!alive) return;
        setConnections(previous =>
          previous.map(connection =>
            connection.id === 'wechat'
              ? {
                  ...connection,
                  connected: next.connected,
                  account: next.connected
                    ? next.account?.botId || '已连接'
                    : '未连接',
                }
              : connection
          )
        );
      })
      .catch(() => {
        // 状态读取失败时保持默认“未连接”，不阻塞设置页其他入口。
      });
    return () => {
      alive = false;
    };
  }, [wechatSource]);

  // 系统能力（日历/通讯录/位置/文件）的授权状态存在本机，进入设置页时恢复。
  useEffect(() => {
    let alive = true;
    loadDeviceConnections().then((state) => {
      if (!alive) return;
      setConnections((previous) => applyDeviceState(previous, state));
    }).catch(() => {
      // 本地状态损坏时保持默认未连接，不影响其他设置。
    });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (!serverConnectionSource || serverConnectionOpen) return;
    let alive = true;
    serverConnectionSource.getSaved().then((saved) => {
      if (alive) setSavedServer(saved);
    }).catch(() => {
      if (alive) setSavedServer(null);
    });
    return () => { alive = false; };
  }, [serverConnectionSource, serverConnectionOpen]);

  function openSection(next: Section) {
    setConnectionId(null);
    setServerConnectionOpen(false);
    setSection(next);
  }

  function back() {
    if (serverConnectionOpen) {
      setServerConnectionOpen(false);
      return;
    }
    if (connectionId) {
      setConnectionId(null);
      return;
    }
    if (section === 'custom-model') {
      setSection('model');
      return;
    }
    if (section === 'search-mcp') {
      setSection('model');
      return;
    }
    if (section === 'profile' && profileFromChat) {
      setProfileFromChat(false);
      setView('chat');
      return;
    }
    setSection('main');
  }

  async function toggleConnection(id: V9ConnectionId) {
    // 微信不能靠本地开关假装连接，统一进入真实连接页。
    if (id === 'wechat') {
      setConnectionId('wechat');
      return;
    }
    if (connectingId) return;
    const current = connections.find((connection) => connection.id === id);
    if (!current) return;

    const kind = deviceKindOf(id);
    if (!kind) {
      // GitHub / 邮箱等 OAuth 类连接尚未接入真实授权，保持原来的演示开关。
      const nextConnected = !current.connected;
      setConnections((previous) => previous.map((connection) => connection.id === id ? { ...connection, connected: nextConnected } : connection));
      showToast(`${current.name} ${nextConnected ? '已连接' : '已断开'}`);
      return;
    }

    if (current.connected) {
      // 断开只停用本地记录，不撤销系统权限——系统授权只能由用户在系统设置里收回。
      setConnections((previous) => previous.map((connection) => connection.id === id ? { ...connection, connected: false, account: '未连接' } : connection));
      const stored = await loadDeviceConnections();
      stored[kind] = { ...(stored[kind] || {}), connected: false, account: undefined };
      await saveDeviceConnections(stored);
      showToast(`${current.name} 已断开`);
      return;
    }

    // 连接 = 真请求系统权限；按钮先切到「连接中…」，权限被拒/超时都给出明确提示，
    // 绝不假装成功（系统已禁止再询问时文案会引导去系统设置）。
    setConnectingId(id);
    try {
      const result = await connectWithTimeout(kind);
      if (!result) {
        Alert.alert(`连接${current.name}失败`, '系统授权没有响应，请重试');
        return;
      }
      if (!result.ok) {
        // 连接失败要看得见：toast 一闪而过，用户会以为「点了没反应」。
        Alert.alert(
          `连接${current.name}失败`,
          result.error || '授权失败',
          result.needsSettings
            ? [
                { text: '取消', style: 'cancel' },
                { text: '去系统设置', onPress: () => { Linking.openSettings(); } },
              ]
            : [{ text: '知道了' }]
        );
        return;
      }
      setConnections((previous) => previous.map((connection) => connection.id === id ? { ...connection, connected: true, account: result.account || '已授权' } : connection));
      const stored = await loadDeviceConnections();
      stored[kind] = {
        connected: true,
        account: result.account,
        ...(result.files ? { files: result.files } : {}),
        ...(result.directoryUri !== undefined ? { directoryUri: result.directoryUri } : {}),
      };
      await saveDeviceConnections(stored);
      showToast(`${current.name} 已连接`);
    } finally {
      setConnectingId(null);
    }
  }

  // 连接详情与各设置子页：手机端直接铺满整页；桌面端嵌进全屏设置壳的内容区。
  function renderSubPage(): React.ReactNode {
    if (serverConnectionOpen && serverConnectionSource) return <ServerConnectionPage onBack={back} source={serverConnectionSource} />;
    if (connectionId === 'wechat') {
      return (
        <WechatClawBotPage
          onBack={back}
          wechatSource={wechatSource}
          onStatusChange={handleWechatStatus}
        />
      );
    }
    if (connectionId) {
      const connection = connections.find((item) => item.id === connectionId)!;
      return <ConnectionDetailPage connection={connection} onBack={back} onToggle={() => toggleConnection(connection.id)} onAdd={() => showToast('添加连接（演示）')} busy={connectingId === connection.id} />;
    }
    if (section === 'voice') return <VoicePage onBack={back} voiceSource={voiceSource} />;
    if (section === 'model') return <ModelPage onBack={back} onCustom={() => openSection('custom-model')} modelSource={modelSource} />;
    if (section === 'custom-model') return <CustomModelPage onBack={back} modelSource={modelSource} />;
    if (section === 'search-mcp') return <SearchMcpPage onBack={back} modelSource={modelSource} />;
    if (section === 'memory') return <MemoryPage onBack={back} memorySource={memorySource} profileSource={profileSource} />;
    if (section === 'autonomy') return <AutonomySettingsPage onBack={back} source={agentPolicySource} />;
    if (section === 'system') return <SystemPage onBack={back} notify={notify} onToggleNotify={() => setNotify((value) => !value)} monitoringSource={monitoringSource} />;
    if (section === 'skills') return <SkillsPage onBack={back} />;
    if (section === 'connections') return <ConnectionsPage onBack={back} connections={connections} onOpen={setConnectionId} onToggle={toggleConnection} onAdd={() => showToast('添加连接（演示）')} busyId={connectingId} onOpenServer={serverConnectionSource ? () => setServerConnectionOpen(true) : undefined} serverConfigured={savedServer?.configured ?? false} serverLabel={savedServer?.configured ? '已保存' : undefined} />;
    if (section === 'profile') return <ProfilePage onBack={back} onOpenAvatar={() => openSection('avatar')} onSaved={() => { if (!isV9DesktopLayout()) setSection('main'); }} avatarUri={avatarUri} onAvatarPicked={setAvatarUri} />;
    if (section === 'devices') return <DevicesPage onBack={back} deviceSource={deviceSource} />;
    if (section === 'avatar') return <AvatarPage onBack={back} avatarUri={avatarUri} onAvatarPicked={setAvatarUri} />;
    if (section === 'language') return <LanguagePage onBack={back} />;
    if (section === 'font-size') return <FontSizePage onBack={back} />;
    if (section === 'about') return <AboutPage onBack={back} appInfoSource={appInfoSource} />;
    return null;
  }

  if (isV9DesktopLayout()) {
    // 桌面：全屏设置壳。导航高亮跟随真实子页（自定义模型算模型、换头像算编辑）。
    const active: V9SettingsSection = section === 'custom-model'
      ? 'model'
      : section === 'server-connection'
        ? 'connections'
        : section === 'avatar'
        ? 'profile'
        : connectionId
          ? 'connections'
          : section === 'main'
            ? 'account'
            : section;
    // 桌面没有独立壁纸页：section 'wallpaper' 落到「外观」页（主题 + 强调色）。
    const content = section === 'wallpaper'
      ? <V9DesktopAppearancePage />
      : section === 'usage'
        ? <V9DesktopUsagePage usageSource={usageSource} />
        : section === 'memory'
          ? <V9DesktopMemoryPage memorySource={memorySource} profileSource={profileSource} />
          : renderSubPage() ?? <V9DesktopAccountPage />;
    return (
      <V9DesktopSettingsShell
        section={active}
        onSelect={openSection}
        onBackToApp={() => setView('chat')}
      >
        {content}
      </V9DesktopSettingsShell>
    );
  }

  // 手机端账号页保持原样；桌面端走新的账号页。
  if (section === 'account') return <AccountPage onBack={back} />;

  const subPage = renderSubPage();
  if (subPage) return subPage;

  return (
    <SettingsPage testID="settings:main-screen" title="设置">
      <Pressable testID="settings:profile-row" accessibilityRole="button" accessibilityLabel="更换头像" onPress={() => openSection('avatar')} style={styles.profileRow}>
        <View style={[styles.profileAvatar, { backgroundColor: V9_GLASS[resolvedTheme].card, borderColor: V9_GLASS[resolvedTheme].hairline }]}><Text style={[styles.profileAvatarText, { color: colors.ink }]}>用</Text></View>
        <Text style={[styles.profileName, { color: colors.ink }]}>用户</Text>
      </Pressable>

      <SettingsCard testID="settings:group-accounts" style={styles.groupCard}>
        <SettingsRow testID="settings:account" label="账号" icon="user" onPress={() => openSection('account')} />
        <SettingsRow testID="settings:notify" label="通知" icon="bell" right={<SettingsToggle testID="settings:notify:toggle" label="通知" value={notify} onChange={() => setNotify((value) => !value)} />} />
        <SettingsRow testID="settings:devices" label="设备" icon="desktop" onPress={() => openSection('devices')} />
      </SettingsCard>

      <SettingsCard testID="settings:group-model" style={styles.groupCard}>
        <SettingsRow testID="settings:voice" label="语音" icon="system" onPress={() => openSection('voice')} />
        <SettingsRow testID="settings:model" label="模型" icon="system" onPress={() => openSection('model')} />
        <SettingsRow testID="settings:search-mcp" label="搜索" icon="search" onPress={() => openSection('search-mcp')} />
        <SettingsRow testID="settings:memory" label="记忆" icon="memory" onPress={() => openSection('memory')} />
        <SettingsRow testID="settings:autonomy" label="自主执行模式" icon="system" onPress={() => openSection('autonomy')} />
        <SettingsRow testID="settings:monitoring" label="系统" icon="system" onPress={() => openSection('system')} />
        <SettingsRow testID="settings:skills" label="技能" icon="grid" onPress={() => openSection('skills')} />
        <SettingsRow testID="settings:connections" label="连接" icon="connect" onPress={() => openSection('connections')} />
      </SettingsCard>

      <SettingsCard testID="settings:group-appearance" style={styles.groupCard}>
        <SettingsRow testID="settings:theme" label="主题" icon="moon" right={<SettingsSegment testID="settings:theme:segment" options={[{ id: 'light', label: '浅色' }, { id: 'dark', label: '深色' }, { id: 'system', label: '系统' }]} value={themePreference} onChange={setThemePreference} />} />
        <View style={styles.swatches}>
          {V9_ACCENTS.map((item) => (
            <Pressable key={item.id} testID={`settings:accent-swatch:${item.id}`} accessibilityRole="button" accessibilityLabel={item.label} accessibilityState={{ selected: accent === item.id }} onPress={() => setAccent(item.id)} style={[styles.swatch, { backgroundColor: item.value }, accent === item.id && [styles.swatchActive, { borderColor: colors.ink }]]} />
          ))}
        </View>
      </SettingsCard>

      <SettingsCard testID="settings:group-personal" style={styles.groupCard}>
        <SettingsRow testID="settings:profile" label="编辑" icon="persona" onPress={() => openSection('profile')} />
        <SettingsRow testID="settings:language" label="语言" icon="globe" onPress={() => openSection('language')} />
        <SettingsRow testID="settings:font" label="字号" icon="type" onPress={() => openSection('font-size')} />
        <SettingsRow testID="settings:about" label="关于" icon="info" onPress={() => openSection('about')} />
        <SettingsRow testID="settings:logout" label="退出登录" icon="logout" danger onPress={() => showToast('已退出登录（演示）')} />
      </SettingsCard>
    </SettingsPage>
  );
}

const styles = StyleSheet.create({
  profileRow: { minHeight: 66, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 2, paddingBottom: 18 },
  profileAvatar: { width: 48, height: 48, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderRadius: 15 },
  profileAvatarText: { fontSize: 18, fontWeight: '700' },
  profileName: { fontSize: 16, fontWeight: '600' },
  groupCard: { marginBottom: 12 },
  autonomyDescription: { paddingHorizontal: 14, paddingBottom: 13, fontSize: 12, lineHeight: 18 },
  autonomyStatus: { paddingHorizontal: 14, paddingBottom: 12, fontSize: 12, lineHeight: 18 },
  swatches: { flexDirection: 'row', gap: 10, paddingHorizontal: 14, paddingVertical: 12 },
  swatch: { width: 24, height: 24, borderRadius: 12 },
  swatchActive: { borderWidth: 2 },
});
