import React, { useEffect, useState } from 'react';
import { Image, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import Svg, { Defs, LinearGradient, Rect, Stop } from 'react-native-svg';

import { V9Icon, type V9IconName } from '../../assets/icons';
import { V9Wallpaper } from '../../components/primitives/Wallpaper';
import { SettingsCard, SettingsPage, SettingsRow, SettingsToggle } from '../../components/settings/SettingsPrimitives';
import type { V9FontSize, V9WallpaperId } from '../../theme';
import type { V9DeviceSource, V9DeviceView } from '../../backend/types';
import { useV9 } from '../../V9Provider';

export function SkillsPage({ onBack }: { onBack: () => void }) {
  const { showToast } = useV9();
  const [skills, setSkills] = useState([
    { id: 'memory-retrieval', label: '记忆检索', icon: 'memory' as V9IconName, enabled: true },
    { id: 'workspace-read', label: '工作区读取', icon: 'file' as V9IconName, enabled: true },
    { id: 'skill-loading', label: '技能加载', icon: 'grid' as V9IconName, enabled: true },
  ]);
  return (
    <SettingsPage testID="settings:skills:screen" title="技能" onBack={onBack}>
      <SettingsCard testID="settings:skills:card">
        {skills.map((skill, index) => (
          <View key={skill.id} style={index > 0 ? styles.bordered : undefined}>
            <SettingsRow testID={`settings:skills:row:${skill.id}`} label={skill.label} icon={skill.icon} right={<SettingsToggle testID={`settings:skills:toggle:${skill.id}`} label={`切换${skill.label}`} value={skill.enabled} onChange={() => {
              const next = !skill.enabled;
              setSkills((previous) => previous.map((item) => item.id === skill.id ? { ...item, enabled: next } : item));
              showToast(next ? '技能已启用' : '技能已停用');
            }} />} />
          </View>
        ))}
      </SettingsCard>
    </SettingsPage>
  );
}

/** 头像入口：直接打开系统相册，选完回调新 URI；失败给 toast，不跳转页面。 */
async function pickAvatarImage(
  onPicked: (uri: string) => void,
  showToast: (message: string) => void
) {
  try {
    const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!permission.granted) {
      showToast('需要相册权限才能选择头像');
      return;
    }
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      allowsEditing: true,
      aspect: [1, 1],
      quality: 0.8,
    });
    if (result.canceled) return;
    const uri = result.assets?.[0]?.uri;
    if (!uri) return;
    onPicked(uri);
    showToast('头像已更新');
  } catch {
    showToast('选择头像失败，请重试');
  }
}

export function ProfilePage({
  onBack,
  onOpenAvatar,
  onSaved,
  avatarUri,
  onAvatarPicked,
}: {
  onBack: () => void;
  onOpenAvatar: () => void;
  onSaved: () => void;
  avatarUri?: string | null;
  onAvatarPicked?: (uri: string) => void;
}) {
  const { colors, showToast } = useV9();
  const [name, setName] = useState('bluebrid');
  const [prompt, setPrompt] = useState('');
  return (
    <SettingsPage testID="settings:profile:screen" title="编辑" onBack={onBack}>
      <View style={styles.avatarHero}>
        <Pressable
          testID="settings:profile:avatar"
          accessibilityRole="button"
          accessibilityLabel="更换人格头像"
          onPress={() => {
            if (onAvatarPicked) void pickAvatarImage(onAvatarPicked, showToast);
            else onOpenAvatar();
          }}
          style={styles.avatar}
        >
          {avatarUri ? (
            <Image testID="settings:profile:avatar-image" source={{ uri: avatarUri }} style={styles.avatarImage} />
          ) : (
            <View style={styles.avatarMain}><V9Icon name="plus" size={36} color="#151715" /></View>
          )}
          <View testID="settings:profile:avatar-badge" style={styles.avatarBadge}><V9Icon name="image" size={16} color="#151715" /></View>
        </Pressable>
      </View>
      <SettingsCard testID="settings:profile:custom-card" style={styles.formCard}>
        <Text style={[styles.formTitle, { color: colors.ink }]}>自定义</Text>
        <Text style={[styles.formLabel, { color: colors.ink }]}>名字</Text>
        <TextInput testID="settings:profile:name" accessibilityLabel="名字" value={name} onChangeText={setName} maxLength={40} placeholder="给 TA 起个名字" placeholderTextColor={colors.mut} style={[styles.input, { color: colors.ink, backgroundColor: colors.bg, borderColor: colors.line }]} />
        <Text style={[styles.promptHint, { color: colors.ink }]}>写下 TA 的性格、说话方式、互动偏好和边界。留空时使用默认人格。</Text>
        <TextInput testID="settings:profile:prompt" accessibilityLabel="人格说明" value={prompt} onChangeText={setPrompt} maxLength={4000} multiline placeholder="例如：你是一个克制、温暖、先给结论的助手……" placeholderTextColor={colors.mut} style={[styles.prompt, { color: colors.ink, backgroundColor: colors.bg, borderColor: colors.line }]} />
        <Text testID="settings:profile:prompt-count" style={[styles.counter, { color: colors.ink }]}>{prompt.length}/4000</Text>
      </SettingsCard>
      <Pressable testID="settings:profile:save" accessibilityRole="button" onPress={() => { showToast('自定义人格已保存'); onSaved(); }} style={[styles.primaryButton, { backgroundColor: colors.card }]}><Text style={[styles.primaryText, { color: colors.on }]}>保存编辑</Text></Pressable>
    </SettingsPage>
  );
}

const MOCK_DEVICES: V9DeviceView[] = [
  {
    id: 'mock-device',
    name: 'SK-20260226TTFJ',
    model: '',
    system: '',
    appVersion: '',
    status: 'online',
    statusLabel: '在线',
    lastSeenAt: null,
    lastSeenLabel: '',
    isCurrent: true,
  },
];

function deviceStatusColor(status: V9DeviceView['status']) {
  if (status === 'background') return '#b7791f';
  if (status === 'offline') return '#8a8f8a';
  return '#2f7d50';
}

export function DevicesPage({ onBack, deviceSource }: { onBack: () => void; deviceSource?: V9DeviceSource }) {
  const { colors } = useV9();
  const [menuOpen, setMenuOpen] = useState(false);
  const [devices, setDevices] = useState<V9DeviceView[]>(deviceSource ? [] : MOCK_DEVICES);
  const [loading, setLoading] = useState(Boolean(deviceSource));

  // 注入真实数据源时异步加载；失败时显示本机降级项，未注入时保持冻结 mock。
  useEffect(() => {
    if (!deviceSource) return;

    let cancelled = false;

    deviceSource.list()
      .then((list) => {
        if (cancelled) return;
        setDevices(list.length ? list : MOCK_DEVICES);
      })
      .catch(async () => {
        try {
          const local = deviceSource.local ? await deviceSource.local() : null;
          if (!cancelled) {
            setDevices(local ? [{ ...local, notice: '设备服务暂不可用' }] : MOCK_DEVICES);
          }
        } catch {
          if (!cancelled) setDevices(MOCK_DEVICES);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [deviceSource]);

  return (
    <SettingsPage testID="settings:devices:screen" title="设备" onBack={onBack}>
      <SettingsCard testID="settings:devices:card" style={styles.deviceCard}>
        {devices.map((device, index) => {
          const meta = [
            device.model,
            device.system,
            device.appVersion ? `v${device.appVersion}` : '',
          ].filter(Boolean).join(' · ');

          return (
            <View
              key={device.id}
              testID={device.isCurrent ? 'settings:devices:row' : `settings:devices:row:${device.id}`}
              style={[styles.deviceRow, index > 0 && { borderTopWidth: 1, borderTopColor: colors.line }]}
            >
              <View style={[styles.deviceIcon, { backgroundColor: colors.soft }]}>
                <V9Icon name="desktop" size={20} color={colors.ink} />
              </View>
              <View style={styles.deviceMain}>
                <View style={styles.deviceNameRow}>
                  <Text style={[styles.deviceName, { color: colors.ink }]} numberOfLines={1}>{device.name}</Text>
                  {device.isCurrent && <Text style={[styles.currentBadge, { color: colors.ink, backgroundColor: colors.soft }]}>本机</Text>}
                </View>
                {!!meta && <Text style={[styles.deviceMeta, { color: colors.ink }]} numberOfLines={1}>{meta}</Text>}
                <View style={styles.deviceStateRow}>
                  <View style={[styles.deviceDot, { backgroundColor: deviceStatusColor(device.status) }]} />
                  <Text testID={`settings:devices:status:${device.id}`} style={[styles.deviceState, { color: colors.ink }]}>
                    {device.statusLabel}{device.lastSeenLabel ? ` · ${device.lastSeenLabel}` : ''}
                  </Text>
                </View>
                {device.notice ? <Text style={styles.deviceNotice}>{device.notice}</Text> : null}
              </View>
              {device.isCurrent && (
                <Pressable testID="settings:devices:menu" accessibilityRole="button" accessibilityLabel="设备更多操作" onPress={() => setMenuOpen((open) => !open)} style={[styles.more, { backgroundColor: colors.surface, borderColor: colors.line }]}>
                  <V9Icon name="menu-lines" size={20} color={colors.ink} />
                </Pressable>
              )}
              {device.isCurrent && menuOpen && (
                <Pressable testID="settings:devices:logout" accessibilityRole="button" onPress={() => setMenuOpen(false)} style={styles.popover}>
                  <View style={styles.deviceWarn}><Text style={styles.deviceWarnText}>!</Text></View>
                  <Text style={styles.deleteText}>退出设备（暂未启用）</Text>
                </Pressable>
              )}
            </View>
          );
        })}
        {loading && <Text style={[styles.deviceMeta, styles.deviceLoading, { color: colors.ink }]}>检查中…</Text>}
        {!loading && devices.length === 0 && <Text style={[styles.deviceMeta, styles.deviceLoading, { color: colors.ink }]}>暂无设备</Text>}
      </SettingsCard>
    </SettingsPage>
  );
}

export function WallpaperPage({ onBack }: { onBack: () => void }) {
  const { colors, wallpaper, setWallpaper } = useV9();
  const options: { id: V9WallpaperId; label: string }[] = [
    { id: 'default', label: '默认' },
    { id: 'deep', label: '蓝色光晕' },
    { id: 'light', label: '冰蓝' },
  ];
  return (
    <SettingsPage testID="settings:wallpaper:screen" title="壁纸" onBack={onBack}>
      <View style={styles.wallpaperGrid}>
        {options.map((option) => (
          <Pressable key={option.id} testID={`settings:wallpaper:${option.id}`} accessibilityRole="button" accessibilityLabel={`壁纸：${option.label}`} accessibilityState={{ selected: wallpaper === option.id }} onPress={() => setWallpaper(option.id)} style={styles.wallpaperOption}>
            <View style={[styles.wallpaperPreview, wallpaper === option.id && styles.selected]}>
              {option.id === 'default' ? (
                <Svg width="100%" height="100%">
                  <Defs>
                    <LinearGradient id="wallpaper-default-preview" x1="0%" y1="0%" x2="100%" y2="100%">
                      <Stop offset="49%" stopColor="#f4f6fa" />
                      <Stop offset="51%" stopColor="#17171a" />
                    </LinearGradient>
                  </Defs>
                  <Rect width="100%" height="100%" fill="url(#wallpaper-default-preview)" />
                </Svg>
              ) : (
                <V9Wallpaper id={option.id} testID={`settings:wallpaper:preview-${option.id}`} />
              )}
              {wallpaper === option.id && <View style={styles.wallpaperCheck}><V9Icon name="check" size={13} color="#ffffff" /></View>}
            </View>
            <Text style={[styles.wallpaperName, { color: colors.ink }]}>{option.label}</Text>
          </Pressable>
        ))}
      </View>
    </SettingsPage>
  );
}

export function AvatarPage({
  onBack,
  avatarUri,
  onAvatarPicked,
}: {
  onBack: () => void;
  avatarUri?: string | null;
  onAvatarPicked?: (uri: string) => void;
}) {
  const { colors, showToast } = useV9();
  const presets = ['用', '蓝', '鸟', 'AI', '🌙', '☀️', '🌿', '🪶'];
  const [selected, setSelected] = useState('用');
  return (
    <SettingsPage testID="settings:avatar:screen" title="更换头像" onBack={onBack}>
      <View style={styles.avatarGrid}>
        {avatarUri ? (
          <View testID="settings:avatar:current" style={[styles.avatarPreset, { backgroundColor: colors.surface, borderColor: colors.ink }]}>
            <Image source={{ uri: avatarUri }} style={styles.avatarImage} />
          </View>
        ) : null}
        {presets.map((preset, index) => (
          <Pressable key={preset} testID={`settings:avatar:preset-${index}`} accessibilityRole="button" accessibilityState={{ selected: selected === preset }} onPress={() => setSelected(preset)} style={[styles.avatarPreset, { backgroundColor: colors.surface, borderColor: selected === preset ? colors.ink : colors.line }]}>
            <Text style={styles.avatarPresetText}>{preset}</Text>
          </Pressable>
        ))}
      </View>
      <Pressable
        testID="settings:avatar:upload"
        accessibilityRole="button"
        onPress={() => {
          if (onAvatarPicked) void pickAvatarImage(onAvatarPicked, showToast);
          else showToast('头像已更换');
        }}
        style={[styles.uploadCard, styles.avatarUpload, { backgroundColor: colors.surface }]}
      >
        <View style={[styles.uploadIcon, { backgroundColor: colors.soft }]}><V9Icon name="upload" size={18} color={colors.ink} /></View>
        <Text style={[styles.uploadText, { color: colors.ink }]}>从本机选择图片</Text>
        <V9Icon name="chevron" size={18} color={colors.ink} />
      </Pressable>
    </SettingsPage>
  );
}

export function AccountPage({ onBack }: { onBack: () => void }) {
  const { colors, showToast } = useV9();
  const [selected, setSelected] = useState('local');
  return (
    <SettingsPage testID="settings:account:screen" title="账号" onBack={onBack}>
      <SettingsCard testID="settings:account:card">
        {[{ id: 'local', name: '用户账号', sub: '当前设备', badge: '本' }, { id: 'workspace', name: '工作区账号', sub: '团队协作', badge: '工' }].map((account) => (
          <Pressable key={account.id} testID={`settings:account:row:${account.id}`} accessibilityRole="button" accessibilityState={{ selected: selected === account.id }} onPress={() => { setSelected(account.id); showToast(`已切换到${account.name}`); }} style={styles.accountRow}>
            <View style={[styles.accountBadge, { backgroundColor: colors.soft }]}><Text style={styles.accountBadgeText}>{account.badge}</Text></View>
            <View style={styles.accountMain}><Text style={[styles.accountName, { color: colors.ink }]}>{account.name}</Text><Text style={[styles.accountSub, { color: colors.ink }]}>{account.sub}</Text></View>
            {selected === account.id && <V9Icon name="check" size={18} color={colors.ink} />}
          </Pressable>
        ))}
      </SettingsCard>
    </SettingsPage>
  );
}

export function LanguagePage({ onBack }: { onBack: () => void }) {
  const { colors, showToast } = useV9();
  const [selected, setSelected] = useState('zh-cn');
  const options = [{ id: 'zh-cn', label: '简体中文' }, { id: 'en', label: 'English' }, { id: 'ja', label: '日本語' }];
  return (
    <SettingsPage testID="settings:language:screen" title="语言" onBack={onBack}>
      <SettingsCard testID="settings:language:card">
        {options.map((option) => (
          <Pressable key={option.id} testID={`settings:language:row:${option.id}`} accessibilityRole="button" accessibilityState={{ selected: selected === option.id }} onPress={() => { setSelected(option.id); showToast('语言偏好已更新'); }} style={styles.choiceRow}>
            <Text style={[styles.choiceBadge, { color: colors.ink }]}>文</Text>
            <Text style={[styles.choiceText, { color: colors.ink }]}>{option.label}</Text>
            {selected === option.id && <V9Icon name="check" size={18} color={colors.ink} />}
          </Pressable>
        ))}
      </SettingsCard>
    </SettingsPage>
  );
}

export function FontSizePage({ onBack }: { onBack: () => void }) {
  const { colors, fontSize, setFontSize, showToast } = useV9();
  const options: { id: V9FontSize; label: string }[] = [{ id: 'small', label: '小' }, { id: 'standard', label: '标准' }, { id: 'large', label: '大' }];
  return (
    <SettingsPage testID="settings:font-size:screen" title="字号" onBack={onBack}>
      <SettingsCard testID="settings:font-size:card">
        {options.map((option) => (
          <Pressable key={option.id} testID={`settings:font-size:row:${option.id}`} accessibilityRole="button" accessibilityState={{ selected: fontSize === option.id }} onPress={() => { setFontSize(option.id); showToast('字号已更新'); }} style={styles.choiceRow}>
            <Text style={[styles.choiceBadge, { color: colors.ink }]}>字</Text>
            <Text style={[styles.choiceText, { color: colors.ink }]}>{option.label}</Text>
            {fontSize === option.id && <V9Icon name="check" size={18} color={colors.ink} />}
          </Pressable>
        ))}
      </SettingsCard>
    </SettingsPage>
  );
}

export function AboutPage({ onBack }: { onBack: () => void }) {
  const { colors } = useV9();
  return (
    <SettingsPage testID="settings:about:screen" title="关于" onBack={onBack}>
      <View testID="settings:about:card" style={styles.aboutCard}>
        <View style={styles.aboutMark}><V9Icon name="bird" size={30} color="#ffffff" /></View>
        <Text style={[styles.aboutTitle, { color: colors.ink }]}>Bluebird v9</Text>
        <Text style={[styles.aboutText, { color: '#5f635d' }]}>个人 AI 助手</Text>
        <Text style={[styles.aboutText, { color: '#5f635d' }]}>V9 界面概念</Text>
        <Text style={[styles.aboutText, { color: '#5f635d' }]}>数据保存在本机</Text>
      </View>
    </SettingsPage>
  );
}

const styles = StyleSheet.create({
  bordered: { borderTopWidth: 1, borderTopColor: 'rgba(21,23,21,.09)' },
  avatarHero: { alignItems: 'center', paddingTop: 10, paddingBottom: 22 },
  avatar: { width: 96, height: 96, borderRadius: 48, backgroundColor: 'rgba(255,255,255,0.7)', alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: 'rgba(16,40,68,0.08)' },
  avatarMain: { alignItems: 'center', justifyContent: 'center' },
  avatarImage: { width: '100%', height: '100%', borderRadius: 48 },
  avatarBadge: { position: 'absolute', right: -2, bottom: -2, width: 30, height: 30, borderRadius: 10, backgroundColor: 'rgba(255,255,255,0.7)', alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: 'rgba(16,40,68,0.08)' },
  formCard: { padding: 16, marginBottom: 20, borderRadius: 20 },
  formTitle: { marginBottom: 8, fontSize: 16, fontWeight: '700' },
  formLabel: { marginBottom: 7, fontSize: 11, fontWeight: '700' },
  input: { minHeight: 44, paddingHorizontal: 12, paddingVertical: 11, borderWidth: 1, borderRadius: 12, fontSize: 13 },
  promptHint: { marginBottom: 12, fontSize: 11, lineHeight: 18 },
  prompt: { minHeight: 180, padding: 12, borderWidth: 1, borderRadius: 14, fontSize: 13, lineHeight: 21, textAlignVertical: 'top' },
  counter: { alignSelf: 'flex-end', marginTop: 10, fontSize: 10 },
  primaryButton: { minHeight: 46, alignItems: 'center', justifyContent: 'center', marginTop: 18, borderRadius: 12 },
  primaryText: { fontSize: 13, fontWeight: '700' },
  deviceCard: { position: 'relative' },
  deviceRow: { minHeight: 72, flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12 },
  deviceIcon: { width: 34, height: 34, alignItems: 'center', justifyContent: 'center', borderRadius: 11 },
  deviceMain: { flex: 1, gap: 5 },
  deviceNameRow: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  deviceName: { flexShrink: 1, fontSize: 14, fontWeight: '700' },
  currentBadge: { overflow: 'hidden', borderRadius: 999, paddingHorizontal: 6, paddingVertical: 2, fontSize: 9, fontWeight: '700' },
  deviceMeta: { fontSize: 10 },
  deviceNotice: { fontSize: 9, color: '#b7791f' },
  deviceLoading: { paddingHorizontal: 12, paddingBottom: 12 },
  deviceStateRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  deviceState: { fontSize: 10 },
  deviceDot: { width: 7, height: 7, borderRadius: 3.5, backgroundColor: '#2f7d50' },
  more: { width: 38, height: 38, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderRadius: 12, shadowColor: '#151715', shadowOpacity: 0.07, shadowRadius: 18, shadowOffset: { width: 0, height: 7 }, elevation: 6 },
  popover: { position: 'absolute', top: 60, right: 10, minWidth: 154, minHeight: 42, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 10, paddingHorizontal: 14, paddingVertical: 12, borderWidth: 1, borderColor: 'rgba(16,40,68,0.08)', borderRadius: 14, backgroundColor: 'rgba(255,255,255,0.7)', zIndex: 9, shadowColor: '#151715', shadowOpacity: 0.12, shadowRadius: 28, shadowOffset: { width: 0, height: 10 }, elevation: 10 },
  deviceWarn: { width: 26, height: 26, borderRadius: 13, backgroundColor: '#fdecec', alignItems: 'center', justifyContent: 'center' },
  deviceWarnText: { fontSize: 14, fontWeight: '800', color: '#d64545' },
  deleteText: { fontSize: 12, fontWeight: '700', color: '#d64545' },
  wallpaperGrid: { flexDirection: 'row', gap: 12 },
  wallpaperOption: { flex: 1, minWidth: 0 },
  // 用户要求竖向 9:16 预览块（HTML 冻结模板原为 1.45:1）。
  wallpaperPreview: { aspectRatio: 9 / 16, overflow: 'hidden', borderRadius: 14, position: 'relative' },
  selected: { borderWidth: 2, borderColor: '#151715' },
  wallpaperCheck: { position: 'absolute', top: 7, right: 7, width: 22, height: 22, borderRadius: 11, backgroundColor: '#151715', alignItems: 'center', justifyContent: 'center' },
  wallpaperName: { marginTop: 8, fontSize: 11, fontWeight: '600', color: '#151715', textAlign: 'center' },
  uploadCard: { minHeight: 58, flexDirection: 'row', alignItems: 'center', gap: 11, marginTop: 18, paddingHorizontal: 14, borderWidth: 1.5, borderStyle: 'dashed', borderColor: '#c7c7c7', borderRadius: 14, backgroundColor: 'rgba(255,255,255,0.7)' },
  uploadIcon: { width: 32, height: 32, alignItems: 'center', justifyContent: 'center', borderRadius: 10, backgroundColor: 'rgba(16,40,68,0.055)' },
  uploadText: { flex: 1, fontSize: 13, fontWeight: '700' },
  avatarGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10 },
  avatarUpload: { marginTop: 16 },
  avatarPreset: { width: '22.8%', aspectRatio: 1, alignItems: 'center', justifyContent: 'center', borderRadius: 16, borderWidth: 1 },
  avatarPresetText: { fontSize: 24, fontWeight: '800', color: '#151715' },
  accountRow: { minHeight: 64, flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12, borderBottomWidth: 1, borderBottomColor: 'rgba(16,40,68,0.08)' },
  accountBadge: { width: 34, height: 34, alignItems: 'center', justifyContent: 'center', borderRadius: 11 },
  accountBadgeText: { fontSize: 12, fontWeight: '800', color: '#151715' },
  accountMain: { flex: 1, gap: 4 },
  accountName: { fontSize: 13, fontWeight: '700' },
  accountSub: { fontSize: 10 },
  choiceRow: { minHeight: 52, flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12, borderBottomWidth: 1, borderBottomColor: 'rgba(16,40,68,0.08)' },
  choiceBadge: { width: 28, height: 28, borderRadius: 9, backgroundColor: 'rgba(16,40,68,0.055)', textAlign: 'center', lineHeight: 28, fontSize: 11, fontWeight: '700' },
  choiceText: { flex: 1, fontSize: 13 },
  aboutCard: { alignItems: 'center', paddingHorizontal: 20, paddingVertical: 28, borderRadius: 18, backgroundColor: 'rgba(255,255,255,0.7)' },
  aboutMark: { width: 58, height: 58, borderRadius: 18, backgroundColor: '#151715', alignItems: 'center', justifyContent: 'center' },
  aboutTitle: { marginTop: 16, marginBottom: 5, fontSize: 20, fontWeight: '800' },
  aboutText: { fontSize: 11, lineHeight: 17 },
});
