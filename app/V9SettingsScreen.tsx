// Bluebird V9 设置页：v8 模板 settingsMain / settingsSubpage / openSettingsSection 的 RN 移植。
// 主页与 13 个子页共用同一个全屏容器，子页只切换内联内容，不叠 SheetScaffold。
// 真实模型选择与完整管理入口保留；连接、设备、技能演示状态均有明确标注。

import React, { useEffect, useRef, useState } from 'react';
import {
  Animated,
  Image,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type ScrollViewInstance,
} from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { KnobToggle } from '../components/KnobToggle';
import { MemoryCenterSheet } from '../components/MemoryCenterSheet';
import { ModelManageSheet } from '../components/ModelManageSheet';
import { MonitoringSheet } from '../components/MonitoringSheet';
import { SkillsSheet } from '../components/SkillsSheet';
import { WallpaperPicker } from '../components/WallpaperPicker';
import {
  ACCENT_LIST,
  APP_VERSION,
  AVATAR_PRESETS,
  type FontPref,
  type PageTransition,
  type ThemePref,
} from '../data/ui-contract';
import type { ModelDefaults, ModelProvider } from '../lib/types';
import { useUi, type UiStore } from './ui-state';
import { accentLum, type V7Tokens } from './ui-theme';

const ABS_FILL = {
  position: 'absolute',
  left: 0,
  right: 0,
  top: 0,
  bottom: 0,
} as const;

// 白卡在深色主题下也保持白底近黑字；只有页面本身跟随主题。
const CARD_BG = '#ffffff';
const CARD_INK = '#151715';
const CARD_SEC = '#5f5f5e';
const CARD_MUTED = '#8a8a87';
const CARD_LINE = '#ecece8';
const CARD_SOFT = '#f4f4f2';
const PAGE_ANIMATION_MS = 180;

export type SettingsSection =
  | 'model'
  | 'memory'
  | 'monitoring'
  | 'skills'
  | 'connections'
  | 'profile'
  | 'devices'
  | 'wallpaper'
  | 'avatar'
  | 'accounts'
  | 'language'
  | 'font'
  | 'about';

type SectionState = SettingsSection | 'main';
type MemoryFilter = 'all' | 'pending' | 'archived';
type ProfileTone = '简洁' | '标准' | '详细';

type DemoConnection = {
  id: string;
  name: string;
  description: string;
  detail: string;
  connected: boolean;
  account: string;
  defaultAccount: string;
  system?: boolean;
};

const SECTION_TITLES: Record<SettingsSection, string> = {
  model: '模型',
  memory: '记忆',
  monitoring: '系统',
  skills: '技能',
  connections: '连接',
  profile: '编辑',
  devices: '设备',
  wallpaper: '壁纸',
  avatar: '更换头像',
  accounts: '账号',
  language: '语言',
  font: '字号',
  about: '关于',
};

const THEME_OPTIONS: { value: ThemePref; label: string }[] = [
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
  { value: 'system', label: '系统' },
];

const TRANSITION_OPTIONS: { value: PageTransition; label: string }[] = [
  { value: 'default', label: '默认' },
  { value: 'slide', label: '平移' },
];

const LANGUAGE_OPTIONS = ['简体中文', 'English', '日本語'];
const FONT_OPTIONS: FontPref[] = ['小', '标准', '大'];
const TONE_OPTIONS: ProfileTone[] = ['简洁', '标准', '详细'];

const INITIAL_CONNECTIONS: DemoConnection[] = [
  {
    id: 'github',
    name: 'GitHub',
    description: '读取仓库、Issue 与 Pull Request',
    detail: '连接后，Bluebird 可以读取你授权的仓库信息、Issue 和 Pull Request，并在聊天中直接引用。',
    connected: true,
    account: 'songze4401',
    defaultAccount: 'songze4401',
  },
  {
    id: 'qqmail',
    name: 'QQ 邮箱',
    description: '搜索、阅读和起草邮件',
    detail: '连接后，Bluebird 可以搜索、阅读和起草邮件。发送前仍会请求你的确认。',
    connected: true,
    account: 'songze@qq.com',
    defaultAccount: 'songze@qq.com',
  },
  {
    id: 'gmail',
    name: 'Gmail',
    description: '搜索、阅读和起草邮件',
    detail: '连接后，Bluebird 可以搜索、阅读和起草 Gmail 邮件。发送前仍会请求你的确认。',
    connected: false,
    account: '',
    defaultAccount: 'songze@gmail.com',
  },
  {
    id: 'system-calendar',
    name: '日历',
    description: '读取日程与提醒',
    detail: '允许 Bluebird 读取本机日历中的日程和提醒，用于查询时间、安排任务和生成摘要。',
    connected: false,
    account: '',
    defaultAccount: '已允许',
    system: true,
  },
  {
    id: 'system-messages',
    name: '信息',
    description: '读取和发送短信',
    detail: '允许 Bluebird 读取和发送短信。发送前仍会请求你的确认。',
    connected: false,
    account: '',
    defaultAccount: '已允许',
    system: true,
  },
  {
    id: 'system-location',
    name: '位置',
    description: '获取当前位置与轨迹',
    detail: '允许 Bluebird 获取当前位置与轨迹，用于出行、提醒和本地问答。',
    connected: false,
    account: '',
    defaultAccount: '已允许',
    system: true,
  },
  {
    id: 'system-contacts',
    name: '通讯录',
    description: '读取联系人',
    detail: '允许 Bluebird 读取联系人，用于查找联系方式和整理沟通记录。',
    connected: false,
    account: '',
    defaultAccount: '已允许',
    system: true,
  },
  {
    id: 'system-files',
    name: '系统文件',
    description: '访问授权的系统文件',
    detail: '允许 Bluebird 访问你授权的系统文件，用于预览、整理和内容检索。',
    connected: false,
    account: '',
    defaultAccount: '已允许',
    system: true,
  },
];

const DEMO_SKILLS = [
  { id: 'memory', name: '记忆检索', description: '从长期记忆中查找相关信息' },
  { id: 'workspace', name: '工作区读取', description: '读取当前工作区内的文件' },
  { id: 'loader', name: '技能加载', description: '按需加载已安装的技能说明' },
];

const DEMO_MEMORIES = [
  {
    id: 'demo-preference',
    content: '先给结论，再给依据',
    icon: '先',
    status: 'active' as const,
    type: '偏好 · 已确认',
    source: '11 月 3 日',
    description: '复杂问题先说明判断和下一步。',
  },
  {
    id: 'demo-constraint',
    content: '第二版保留现有功能',
    icon: '守',
    status: 'pending' as const,
    type: '约束 · 待确认',
    source: '当前对话',
    description: '统一布局与视觉，不改变数据契约。',
  },
  {
    id: 'demo-workflow',
    content: '先看效果图，再实现',
    icon: '览',
    status: 'active' as const,
    type: '工作方式 · 已确认',
    source: '11 月 12 日',
    description: '界面改动先交付可交互预览。',
  },
];

const ARCHIVED_MEMORIES = [
  {
    id: 'archived-1',
    content: '旧项目使用每周进度汇报',
    icon: '归',
    status: 'archived' as const,
    type: '工作方式 · 已归档',
    source: '10 月 18 日',
    description: '项目结束后归档，不再参与检索。',
  },
  {
    id: 'archived-2',
    content: '默认使用英文变量名',
    icon: '⌨',
    status: 'archived' as const,
    type: '偏好 · 已归档',
    source: '9 月 6 日',
    description: '已被后续偏好取代。',
  },
];

export type V9SettingsScreenProps = {
  visible: boolean;
  onClose: () => void;
  models: ModelProvider[];
  currentModel: ModelDefaults | null;
  onSelectModel: (providerId: string, modelId: string) => Promise<boolean>;
  onDefaultsChanged?: () => void;
  initialSection?: SettingsSection | 'main';
};

export function V9SettingsScreen(props: V9SettingsScreenProps) {
  const ui = useUi();
  const insets = useSafeAreaInsets();
  const styles = createStyles(ui.tokens);
  const scrollRef = useRef<ScrollViewInstance>(null);
  const [pageProgress] = useState(() => new Animated.Value(0));

  const [section, setSection] = useState<SectionState>(props.initialSection ?? 'main');
  const [previousVisible, setPreviousVisible] = useState(props.visible);
  const [lastInitialSection, setLastInitialSection] = useState<SettingsSection | 'main'>(
    props.initialSection ?? 'main'
  );
  const [modelManageOpen, setModelManageOpen] = useState(false);
  const [memoryCenterOpen, setMemoryCenterOpen] = useState(false);
  const [monitoringOpen, setMonitoringOpen] = useState(false);
  const [skillsOpen, setSkillsOpen] = useState(false);
  const [busyModel, setBusyModel] = useState<string | null>(null);
  const [memoryFilter, setMemoryFilter] = useState<MemoryFilter>('all');
  const [demoSkills, setDemoSkills] = useState<Record<string, boolean>>({
    memory: true,
    workspace: true,
    loader: true,
  });
  const [connections, setConnections] = useState<DemoConnection[]>(() =>
    INITIAL_CONNECTIONS.map(item => ({ ...item }))
  );
  const [addingConnection, setAddingConnection] = useState(false);
  const [connectionName, setConnectionName] = useState('');
  const [selectedConnectionId, setSelectedConnectionId] = useState<string | null>(null);
  const [devicePresent, setDevicePresent] = useState(true);

  // 编辑页只保存到当前设置页本地状态；人设文本同步到 useUi 的本机 UI 状态。
  const [profileName, setProfileName] = useState(ui.user.name);
  const [profileBio, setProfileBio] = useState('把复杂的事情做得简单一点');
  const [profileTone, setProfileTone] = useState<ProfileTone>('简洁');
  const [draftName, setDraftName] = useState(ui.user.name);
  const [draftBio, setDraftBio] = useState(profileBio);
  const [draftTone, setDraftTone] = useState<ProfileTone>(profileTone);
  const [draftPrompt, setDraftPrompt] = useState(ui.persona.customPrompt);

  // 外部重新打开时回到主页，并收起完整管理入口。使用渲染期 prev 模式，避免 effect 同步 setState。
  if (previousVisible !== props.visible) {
    setPreviousVisible(props.visible);
    if (props.visible) {
      setSection(props.initialSection ?? 'main');
      setProfileName(ui.user.name);
    } else {
      setModelManageOpen(false);
      setMemoryCenterOpen(false);
      setMonitoringOpen(false);
      setSkillsOpen(false);
    }
  }

  const requestedInitialSection = props.initialSection ?? 'main';
  if (lastInitialSection !== requestedInitialSection) {
    setLastInitialSection(requestedInitialSection);
    if (props.visible) setSection(requestedInitialSection);
  }

  useEffect(() => {
    scrollRef.current?.scrollTo({ y: 0, animated: false });
    pageProgress.setValue(0);
    Animated.timing(pageProgress, {
      toValue: 1,
      duration: PAGE_ANIMATION_MS,
      useNativeDriver: true,
    }).start();
  }, [section, ui.pageTransition, pageProgress]);

  if (!props.visible) return null;

  const modelRows = props.models
    .filter(provider => provider.enabled)
    .flatMap(provider =>
      provider.models.map(model => ({
        provider,
        model,
        key: `${provider.id}:${model.id}`,
      }))
    );
  const selectedRow = modelRows.find(
    row =>
      row.provider.id === props.currentModel?.providerId &&
      row.model.id === props.currentModel?.modelId
  );
  const modelLabel = selectedRow
    ? `${selectedRow.provider.name} · ${selectedRow.model.name}`
    : props.currentModel?.modelId || ui.model;
  const connectedCount = connections.filter(item => item.connected && !item.system).length;
  const appConnections = connections
    .filter(item => !item.system)
    .sort((a, b) => Number(b.connected) - Number(a.connected));
  const systemConnections = connections
    .filter(item => item.system)
    .sort((a, b) => Number(b.connected) - Number(a.connected));
  const selectedConnection = connections.find(item => item.id === selectedConnectionId) ?? null;

  const openSection = (next: SettingsSection) => {
    if (next === 'profile') {
      setDraftName(profileName);
      setDraftBio(profileBio);
      setDraftTone(profileTone);
      setDraftPrompt(ui.persona.customPrompt);
    }
    setSection(next);
  };

  const goBack = () => {
    if (section === 'main') props.onClose();
    else setSection('main');
  };

  const selectModel = async (providerId: string, modelId: string, key: string) => {
    if (busyModel) return;
    setBusyModel(key);
    try {
      const ok = await props.onSelectModel(providerId, modelId);
      ui.toast(ok ? '默认模型已切换' : '模型切换失败，请稍后再试');
    } catch {
      ui.toast('模型切换失败，请稍后再试');
    } finally {
      setBusyModel(null);
    }
  };

  const toggleConnection = (id: string) => {
    setConnections(previous =>
      previous.map(item =>
        item.id === id
          ? {
              ...item,
              connected: !item.connected,
              account: item.connected ? '' : item.defaultAccount || `demo-${item.id}`,
            }
          : item
      )
    );
  };

  const addDemoConnection = () => {
    const name = connectionName.trim();
    if (!name) return;
    setConnections(previous => [
      ...previous,
      {
        id: `custom-${Date.now()}`,
        name,
        description: '本地演示连接',
        detail: '这是本地演示连接，不会访问第三方账号或真实数据。',
        connected: false,
        account: '',
        defaultAccount: '',
      },
    ]);
    setConnectionName('');
    setAddingConnection(false);
    ui.toast('已添加演示连接');
  };

  const pickAvatar = async () => {
    try {
      const result = await ImagePicker.launchImageLibraryAsync({
        mediaTypes: ['images'],
        quality: 0.85,
      });
      if (result.canceled) return;
      const uri = result.assets?.[0]?.uri;
      if (!uri) return;
      ui.setUserAvatar({ type: 'image', value: uri });
      ui.toast('头像已更新');
    } catch {
      ui.toast('图片选择失败');
    }
  };

  const saveProfile = () => {
    const name = draftName.trim();
    if (!name) {
      ui.toast('昵称不能为空');
      return;
    }
    setProfileName(name);
    setProfileBio(draftBio.trim());
    setProfileTone(draftTone);
    ui.setPersonaPrompt(draftPrompt);
    ui.toast('个人资料已保存到本机');
  };

  const activeMemories = ui.mems.map(item => ({
    id: `ui-${item.i}-${item.x}`,
    content: item.x,
    icon: item.i,
    status: item.p ? ('pending' as const) : ('active' as const),
    type: item.p ? '偏好 · 待确认' : '偏好 · 已确认',
    source: item.p ? '当前对话' : '本机记忆',
    description: item.p ? '确认后才会参与相关对话的检索。' : '已记住，会在相关对话中检索。',
  }));
  const visibleMemories = [...DEMO_MEMORIES, ...activeMemories, ...ARCHIVED_MEMORIES].filter(item => {
    if (memoryFilter === 'pending') return item.status === 'pending';
    if (memoryFilter === 'archived') return item.status === 'archived';
    return true;
  });

  const renderMain = () => (
    <View style={styles.pageBody} testID="settings-main">
      <Pressable
        style={styles.profileCard}
        onPress={() => openSection('avatar')}
        accessibilityRole="button"
        accessibilityLabel="更换头像"
      >
        <Avatar ui={ui} size="large" />
        <View style={styles.profileText}>
          <Text style={styles.profileName}>{profileName}</Text>
          <Text style={styles.profileMeta}>
            {profileBio || ui.user.account}
          </Text>
        </View>
        <Text style={styles.chevron}>›</Text>
      </Pressable>

      <SettingsGroup testID="settings-group-accounts" label="账号">
        <SettingRow
          label="账号"
          value={ui.user.account}
          icon="账"
          accessibilityLabel="打开账号"
          onPress={() => openSection('accounts')}
        />
        <SettingRow
          label="通知"
          icon="知"
          last
          right={
            <KnobToggle
              on={ui.ui.notify}
              onToggle={() => ui.setNotify(!ui.ui.notify)}
              label="通知"
            />
          }
        />
      </SettingsGroup>

      <SettingsGroup testID="settings-group-model" label="模型">
        <SettingRow
          label="模型"
          value={modelLabel}
          icon="模"
          accessibilityLabel="打开模型"
          onPress={() => openSection('model')}
          last
        />
      </SettingsGroup>

      <SettingsGroup testID="settings-group-capabilities" label="能力">
        <SettingRow
          label="记忆"
          value={`${ui.mems.length} 条`}
          icon="忆"
          accessibilityLabel="打开记忆"
          onPress={() => openSection('memory')}
        />
        <SettingRow
          label="系统"
          value="监控"
          icon="系"
          accessibilityLabel="打开系统"
          onPress={() => openSection('monitoring')}
        />
        <SettingRow
          label="技能"
          value="可开关"
          icon="技"
          accessibilityLabel="打开技能"
          onPress={() => openSection('skills')}
        />
        <SettingRow
          label="连接"
          value="演示"
          icon="连"
          accessibilityLabel="打开连接"
          onPress={() => openSection('connections')}
          last
        />
      </SettingsGroup>

      <SettingsGroup testID="settings-group-appearance" label="外观">
        <View style={styles.card}>
          <PreferenceBlock label="主题">
            <SegmentedControl
              options={THEME_OPTIONS}
              value={ui.ui.theme}
              onPick={ui.requestTheme}
            />
          </PreferenceBlock>
          <PreferenceBlock label="切页动效" last>
            <SegmentedControl
              options={TRANSITION_OPTIONS}
              value={ui.ui.pageTransition}
              onPick={ui.setPageTransition}
            />
          </PreferenceBlock>
          <View style={[styles.preferenceBlock, styles.preferenceBlockLast]}>
            <Text style={styles.rowLabel}>强调色</Text>
            <View style={styles.accents}>
              {ACCENT_LIST.map(item => {
                const selected = ui.ui.accent === item.c;
                return (
                  <Pressable
                    key={item.c}
                    style={[
                      styles.accentRing,
                      { borderColor: selected ? CARD_INK : 'transparent' },
                    ]}
                    onPress={() => ui.setAccent(item.c)}
                    accessibilityRole="button"
                    accessibilityLabel={`强调色：${item.n}`}
                    accessibilityState={{ selected }}
                  >
                    <View style={[styles.accentDot, { backgroundColor: item.c }]} />
                  </Pressable>
                );
              })}
            </View>
          </View>
          <SettingRow
            label="壁纸"
            value={wallpaperLabel(ui.ui.wallpaper)}
            icon="画"
            accessibilityLabel="打开壁纸"
            onPress={() => openSection('wallpaper')}
            last
          />
        </View>
      </SettingsGroup>

      <SettingsGroup testID="settings-group-personal" label="个人">
        <SettingRow
          label="编辑"
          icon="编"
          accessibilityLabel="打开编辑"
          onPress={() => openSection('profile')}
        />
        <SettingRow
          label="设备"
          value="演示"
          icon="机"
          accessibilityLabel="打开设备"
          onPress={() => openSection('devices')}
        />
        <SettingRow
          label="语言"
          value={ui.ui.language}
          icon="语"
          accessibilityLabel="打开语言"
          onPress={() => openSection('language')}
        />
        <SettingRow
          label="字号"
          value={ui.ui.font}
          icon="字"
          accessibilityLabel="打开字号"
          onPress={() => openSection('font')}
        />
        <SettingRow
          label="关于"
          icon="关"
          accessibilityLabel="打开关于"
          onPress={() => openSection('about')}
        />
        <SettingRow
          label="退出登录"
          icon="出"
          danger
          showChevron={false}
          accessibilityLabel="退出登录"
          onPress={() => {
            props.onClose();
            ui.toast('已退出登录');
          }}
          last
        />
      </SettingsGroup>

      <Text style={styles.versionFoot}>Bluebird · v{APP_VERSION}</Text>
    </View>
  );

  const renderModels = () => (
    <View style={styles.pageBody}>
      <Text style={styles.pageLead}>选择默认模型。服务商与模型列表来自真实模型配置。</Text>
      <View style={styles.card} testID="model-list">
        {modelRows.length === 0 ? (
          <Text style={styles.emptyText}>暂无可用模型</Text>
        ) : (
          modelRows.map((row, index) => {
            const selected =
              row.provider.id === props.currentModel?.providerId &&
              row.model.id === props.currentModel?.modelId;
            const capabilities = [
              row.model.capabilities.tools ? '工具' : '文本',
              row.model.capabilities.vision ? '视觉' : '',
            ]
              .filter(Boolean)
              .join(' · ');
            return (
              <Pressable
                key={row.key}
                style={[styles.optionRow, index === modelRows.length - 1 && styles.optionRowLast]}
                disabled={!row.model.enabled || busyModel !== null}
                onPress={() =>
                  void selectModel(row.provider.id, row.model.id, row.key)
                }
                accessibilityRole="button"
                accessibilityLabel={`模型：${row.provider.name} · ${row.model.name}`}
                accessibilityState={{ selected, disabled: !row.model.enabled }}
              >
                <View style={styles.agentBadge}>
                  <Text style={styles.agentBadgeText}>
                    {row.provider.name.startsWith('DeepSeek') ? 'DS' : 'AI'}
                  </Text>
                </View>
                <View style={styles.optionText}>
                  <Text style={styles.optionTitle}>{row.model.name}</Text>
                  <Text style={styles.optionSubtitle}>
                    {row.provider.name} · {capabilities}
                    {!row.model.enabled ? ' · 已停用' : ''}
                  </Text>
                </View>
                {busyModel === row.key ? (
                  <Text style={styles.optionStatus}>切换中</Text>
                ) : selected ? (
                  <Text style={styles.optionCheck}>✓</Text>
                ) : null}
              </Pressable>
            );
          })
        )}
      </View>
      <ActionButton label="打开完整模型管理" onPress={() => setModelManageOpen(true)} />
      <Text style={styles.hint}>完整管理可添加服务商、配置 API Key 和测试连接。</Text>
    </View>
  );

  const renderMemory = () => (
    <View style={styles.pageBody}>
      <View style={styles.summaryHeader}>
        <Text style={styles.sectionTitle}>记忆摘要</Text>
        <Text style={styles.demoBadge}>演示摘要</Text>
        <Text style={styles.summaryCount}>{ui.mems.length} 条本机记忆</Text>
      </View>
      <View style={styles.summaryCard}>
        <Text style={styles.summaryHeading}>协作方式</Text>
        <Text style={styles.summaryText}>
          你倾向于先明确目标与边界，再让 Bluebird 分步执行。讨论方案时希望先给结论，复杂任务则附带验证依据；界面和交付保持简洁，不需要重复解释。
        </Text>
        <View style={styles.divider} />
        <Text style={styles.summaryHeading}>项目偏好</Text>
        <Text style={styles.summaryText}>
          Bluebird 用于持续迭代个人 AI 助手。你更重视记忆管理、任务执行、文件协作和稳定的人机交互，希望每次改动都能复用现有能力，并在关键节点保留可追溯的结果。
        </Text>
      </View>

      <SegmentedControl
        options={[
          { value: 'all', label: '全部' },
          { value: 'pending', label: '待确认' },
          { value: 'archived', label: '已归档' },
        ]}
        value={memoryFilter}
        onPick={value => setMemoryFilter(value as MemoryFilter)}
      />

      <View style={styles.card} testID="memory-list">
        {visibleMemories.length === 0 ? (
          <Text style={styles.emptyText}>该分组暂无记忆</Text>
        ) : (
          visibleMemories.map((item, index) => (
            <View
              key={item.id}
              style={[styles.memoryItem, index === visibleMemories.length - 1 && styles.memoryItemLast]}
            >
              <View style={styles.memoryItemHead}>
                <Text style={styles.memoryIcon}>{item.icon}</Text>
                <Text style={styles.memoryType}>{item.type}</Text>
              </View>
              <Text style={styles.memoryContent}>{item.content}</Text>
              <Text style={styles.memoryDescription}>{item.description}</Text>
              <Text style={styles.memorySource}>{item.source}</Text>
              {'p' in item && item.p ? (
                <View style={styles.memoryActions}>
                  <ActionButton
                    label="记住"
                    compact
                    onPress={() => ui.confirmMem(ui.mems.findIndex(memory => memory.x === item.content))}
                  />
                  <ActionButton
                    label="忽略"
                    compact
                    secondary
                    onPress={() => ui.rejectMem(ui.mems.findIndex(memory => memory.x === item.content))}
                  />
                </View>
              ) : null}
            </View>
          ))
        )}
      </View>
      <ActionButton
        label="打开完整记忆中心"
        secondary
        onPress={() => setMemoryCenterOpen(true)}
      />
      <Text style={styles.hint}>完整记忆中心支持搜索、确认、归档和查看来源。</Text>
    </View>
  );

  const renderMonitoring = () => (
    <View style={styles.pageBody}>
      <InlineNotice text="以下为演示状态卡，不代表实时服务健康度。真实数据请打开系统监控。" />
      <Text style={styles.pageSectionLabel}>演示状态</Text>
      <View style={styles.card}>
        <StatusRow icon="接" label="API 连接" value="演示 · 已连接" />
        <StatusRow icon="模" label="默认模型" value={modelLabel} />
        <StatusRow icon="执" label="工具执行" value="演示 · 18 / 18" />
        <StatusRow icon="忆" label="记忆同步" value="演示 · 正常" last />
      </View>
      <ActionButton label="打开系统监控" onPress={() => setMonitoringOpen(true)} />
      <Text style={styles.hint}>系统监控提供真实总览、Traces 与 Events，只读展示。</Text>
    </View>
  );

  const renderSkills = () => (
    <View style={styles.pageBody}>
      <InlineNotice text="以下是演示开关，不会修改服务端技能。真实技能请打开完整技能管理。" />
      <Text style={styles.pageSectionLabel}>演示技能</Text>
      <View style={styles.card}>
        {DEMO_SKILLS.map((skill, index) => (
          <SettingRow
            key={skill.id}
            label={skill.name}
            value={skill.description}
            icon="技"
            last={index === DEMO_SKILLS.length - 1}
            right={
              <KnobToggle
                on={demoSkills[skill.id]}
                onToggle={() =>
                  setDemoSkills(previous => ({
                    ...previous,
                    [skill.id]: !previous[skill.id],
                  }))
                }
                label={`切换${skill.name}`}
              />
            }
          />
        ))}
      </View>
      <ActionButton label="打开完整技能管理" onPress={() => setSkillsOpen(true)} />
      <Text style={styles.hint}>完整技能管理读取真实技能清单，并保存启用状态。</Text>
    </View>
  );

  const renderConnectionRow = (item: DemoConnection, index: number, last: boolean) => (
    <View
      key={item.id}
      style={[styles.connectionRow, last && styles.connectionRowLast]}
    >
      <View
        style={[
          styles.connectionIcon,
          {
            backgroundColor:
              item.id === 'github'
                ? '#151715'
                : item.id === 'qqmail'
                  ? '#1677ff'
                  : item.id === 'gmail'
                    ? '#ea4335'
                    : CARD_SOFT,
          },
        ]}
      >
        <Text
          style={[
            styles.connectionIconText,
            { color: item.system ? CARD_INK : '#ffffff' },
          ]}
        >
          {item.name.slice(0, 1)}
        </Text>
      </View>
      <View style={styles.connectionText}>
        <Text style={styles.optionTitle}>{item.name}</Text>
        <Text style={styles.optionSubtitle}>{item.description}</Text>
        {item.connected ? (
          <View style={styles.connectionState}>
            <Text style={styles.connectionAccount}>{item.account}</Text>
            <View style={styles.connectionDot} />
          </View>
        ) : null}
      </View>
      <Pressable
        style={[styles.smallButton, item.connected && styles.smallButtonConnected, { zIndex: 1 }]}
        onPress={() => toggleConnection(item.id)}
        accessibilityRole="button"
        accessibilityLabel={`${item.connected ? '断开' : '连接'} ${item.name}`}
      >
        <Text style={[styles.smallButtonText, item.connected && { color: CARD_INK }]}>
          {item.connected ? '已连接' : '连接'}
        </Text>
      </Pressable>
      <Pressable
        style={styles.connectionHit}
        onPress={() => setSelectedConnectionId(item.id)}
        accessibilityRole="button"
        accessibilityLabel={`查看 ${item.name} 连接详情`}
      />
    </View>
  );

  const renderConnections = () => {
    if (selectedConnection) {
      return (
        <View style={styles.pageBody}>
          <ActionButton
            label="返回连接列表"
            compact
            secondary
            onPress={() => setSelectedConnectionId(null)}
          />
          <View style={styles.card}>
            <Text style={styles.pageSectionLabel}>连接详情</Text>
            <Text style={styles.optionTitle}>{selectedConnection.name}</Text>
            <Text style={styles.optionSubtitle}>{selectedConnection.detail}</Text>
            <Text style={styles.connectionAccount}>
              {selectedConnection.connected ? selectedConnection.account : '未连接'}
            </Text>
            <View style={styles.formActions}>
              <ActionButton
                label={selectedConnection.connected ? '断开连接' : `连接 ${selectedConnection.name}`}
                compact
                onPress={() => toggleConnection(selectedConnection.id)}
              />
            </View>
          </View>
        </View>
      );
    }

    return (
      <View style={styles.pageBody}>
        <InlineNotice text="演示连接不会授权、登录或访问第三方账号。" />
        <View style={styles.summaryHeader}>
          <Text style={styles.sectionTitle}>演示连接</Text>
          <Text style={styles.summaryCount}>{connectedCount} 个已连接</Text>
        </View>
        <View style={styles.card} testID="demo-connections">
          {appConnections.map((item, index) => renderConnectionRow(item, index, index === appConnections.length - 1))}
        </View>

        <View style={styles.systemCard}>
          <Text style={styles.pageSectionLabel}>手机系统</Text>
          <Text style={styles.optionSubtitle}>连接设备能力</Text>
          <View style={styles.card}>
            {systemConnections.map((item, index) => renderConnectionRow(item, index, index === systemConnections.length - 1))}
          </View>
        </View>

        {addingConnection ? (
          <View style={styles.card}>
            <TextInput
              style={styles.input}
              value={connectionName}
              onChangeText={setConnectionName}
              placeholder="连接名称"
              placeholderTextColor={CARD_MUTED}
              accessibilityLabel="演示连接名称"
              autoFocus
            />
            <View style={styles.formActions}>
              <ActionButton label="取消" compact secondary onPress={() => setAddingConnection(false)} />
              <ActionButton label="添加演示连接" compact onPress={addDemoConnection} />
            </View>
          </View>
        ) : (
          <ActionButton label="添加连接" secondary onPress={() => setAddingConnection(true)} />
        )}
      </View>
    );
  };

  const renderProfile = () => (
    <View style={styles.pageBody}>
      <Text style={styles.pageSectionLabel}>编辑个人资料</Text>
      <Pressable
        style={styles.profileCard}
        onPress={() => openSection('avatar')}
        accessibilityRole="button"
        accessibilityLabel="编辑头像"
      >
        <Avatar ui={ui} size="large" />
        <View style={styles.profileText}>
          <Text style={styles.profileName}>{draftName || '未命名'}</Text>
          <Text style={styles.profileMeta}>点击更换头像</Text>
        </View>
        <Text style={styles.chevron}>›</Text>
      </Pressable>

      <View style={styles.card}>
        <Text style={styles.fieldLabel}>昵称</Text>
        <TextInput
          style={styles.input}
          value={draftName}
          onChangeText={setDraftName}
          placeholder="输入昵称"
          placeholderTextColor={CARD_MUTED}
          accessibilityLabel="昵称"
        />
        <Text style={styles.fieldLabel}>简介</Text>
        <TextInput
          style={styles.input}
          value={draftBio}
          onChangeText={setDraftBio}
          placeholder="一句话介绍自己"
          placeholderTextColor={CARD_MUTED}
          accessibilityLabel="简介"
        />
        <Text style={styles.fieldLabel}>回复风格</Text>
        <SegmentedControl
          options={TONE_OPTIONS.map(value => ({ value, label: value }))}
          value={draftTone}
          onPick={value => setDraftTone(value as ProfileTone)}
        />
        <Text style={styles.fieldLabel}>人设</Text>
        <TextInput
          style={[styles.input, styles.textArea]}
          value={draftPrompt}
          onChangeText={setDraftPrompt}
          placeholder="写下 TA 的性格、说话方式和边界…"
          placeholderTextColor={CARD_MUTED}
          accessibilityLabel="人设"
          multiline
          maxLength={4000}
          textAlignVertical="top"
        />
        <Text style={styles.characterCount}>{draftPrompt.length}/4000</Text>
      </View>
      <ActionButton label="保存编辑" onPress={saveProfile} />
      <Text style={styles.hint}>资料保存在当前设置页；人设同步到本机 UI 状态，不写入服务端。</Text>
    </View>
  );

  const renderDevices = () => (
    <View style={styles.pageBody}>
      <InlineNotice text="演示设备列表不会连接、退出或控制真实设备。" />
      <Text style={styles.pageSectionLabel}>演示设备</Text>
      <View style={styles.card} testID="demo-devices">
        <View style={styles.deviceRow}>
          <View style={styles.deviceIcon}>
            <Text style={styles.deviceIconText}>PC</Text>
          </View>
          <View style={styles.deviceText}>
            <Text style={styles.optionTitle}>SK-20260226TTFJ</Text>
            <Text style={styles.optionSubtitle}>桌面端 · 最近活跃</Text>
            <View style={styles.deviceStateRow}>
              <View style={[styles.statusDot, !devicePresent && styles.statusDotOffline]} />
              <Text style={styles.deviceState}>
                {devicePresent ? '在线（演示）' : '已退出（演示）'}
              </Text>
            </View>
          </View>
          <Pressable
            style={styles.smallButton}
            onPress={() => setDevicePresent(value => !value)}
            accessibilityRole="button"
            accessibilityLabel={devicePresent ? '退出设备（演示）' : '重新登录设备（演示）'}
          >
            <Text style={styles.smallButtonText}>{devicePresent ? '退出' : '登录'}</Text>
          </Pressable>
        </View>
        <View style={[styles.deviceRow, styles.deviceRowLast]}>
          <View style={styles.deviceIcon}>
            <Text style={styles.deviceIconText}>本</Text>
          </View>
          <View style={styles.deviceText}>
            <Text style={styles.optionTitle}>当前设备</Text>
            <Text style={styles.optionSubtitle}>
              {devicePlatformLabel()} · v{APP_VERSION}
            </Text>
            <Text style={styles.deviceState}>仅展示本机信息</Text>
          </View>
        </View>
      </View>
    </View>
  );

  const renderWallpaper = () => (
    <View style={styles.pageBody}>
      <Text style={styles.pageSectionLabel}>壁纸预览</Text>
      <View style={styles.card}>
        <Text style={styles.rowLabel}>选择壁纸</Text>
        <WallpaperPicker />
      </View>
      <Text style={styles.hint}>壁纸选择会立即应用到全局背景。</Text>
    </View>
  );

  const renderAvatar = () => (
    <View style={styles.pageBody}>
      <View style={styles.avatarPreview}>
        <Avatar ui={ui} size="hero" />
        <Text style={styles.avatarPreviewText}>当前头像</Text>
      </View>
      <Text style={styles.pageSectionLabel}>选择预设头像</Text>
      <View style={styles.card}>
        <View style={styles.avatarGrid}>
          {AVATAR_PRESETS.map(preset => {
            const selected =
              ui.user.avatar.type === preset.t && ui.user.avatar.value === preset.v;
            return (
              <Pressable
                key={`${preset.t}-${preset.v}`}
                style={[
                  styles.avatarCell,
                  { borderColor: selected ? CARD_INK : 'transparent' },
                ]}
                onPress={() => ui.setUserAvatar({ type: preset.t, value: preset.v })}
                accessibilityRole="button"
                accessibilityLabel={`头像：${preset.v}`}
                accessibilityState={{ selected }}
              >
                <Text style={styles.avatarGlyph}>{preset.v}</Text>
              </Pressable>
            );
          })}
        </View>
      </View>
      <ActionButton label="从本机选择图片" secondary onPress={() => void pickAvatar()} />
    </View>
  );

  const renderAccounts = () => (
    <View style={styles.pageBody}>
      <Text style={styles.pageSectionLabel}>当前账号</Text>
      <View style={styles.card}>
        {ui.user.accounts.map((account, index) => {
          const selected = ui.user.account === account;
          return (
            <Pressable
              key={account}
              style={[styles.optionRow, index === ui.user.accounts.length - 1 && styles.optionRowLast]}
              onPress={() => {
                ui.switchAccount(account);
                ui.toast(`已切换账号：${account}`);
              }}
              accessibilityRole="button"
              accessibilityLabel={`切换账号：${account}`}
              accessibilityState={{ selected }}
            >
              <View style={styles.agentBadge}>
                <Text style={styles.agentBadgeText}>{account.slice(0, 1)}</Text>
              </View>
              <View style={styles.optionText}>
                <Text style={styles.optionTitle}>{account}</Text>
                <Text style={styles.optionSubtitle}>
                  {index === 0 ? '当前设备' : index === 1 ? '工作区账号' : '本机演示账号'}
                </Text>
              </View>
              {selected ? <Text style={styles.optionCheck}>✓</Text> : null}
            </Pressable>
          );
        })}
      </View>
    </View>
  );

  const renderLanguage = () => (
    <View style={styles.pageBody}>
      <Text style={styles.pageSectionLabel}>选择语言</Text>
      <View style={styles.card}>
        {LANGUAGE_OPTIONS.map((language, index) => {
          const selected = ui.ui.language === language;
          return (
            <Pressable
              key={language}
              style={[styles.optionRow, index === LANGUAGE_OPTIONS.length - 1 && styles.optionRowLast]}
              onPress={() => {
                ui.setLanguage(language);
                ui.toast('语言偏好已更新');
              }}
              accessibilityRole="button"
              accessibilityLabel={`语言：${language}`}
              accessibilityState={{ selected }}
            >
              <View style={styles.agentBadge}>
                <Text style={styles.agentBadgeText}>文</Text>
              </View>
              <Text style={styles.optionTitle}>{language}</Text>
              {selected ? <Text style={styles.optionCheck}>✓</Text> : null}
            </Pressable>
          );
        })}
      </View>
    </View>
  );

  const renderFont = () => (
    <View style={styles.pageBody}>
      <Text style={styles.pageSectionLabel}>字号预览</Text>
      <View style={styles.card}>
        {FONT_OPTIONS.map((font, index) => {
          const selected = ui.ui.font === font;
          return (
            <Pressable
              key={font}
              style={[styles.fontRow, index === FONT_OPTIONS.length - 1 && styles.optionRowLast]}
              onPress={() => {
                ui.setFont(font);
                ui.toast('字号已更新');
              }}
              accessibilityRole="button"
              accessibilityLabel={`字号：${font}`}
              accessibilityState={{ selected }}
            >
              <Text style={[styles.fontSample, { fontSize: font === '小' ? 13 : font === '大' ? 20 : 16 }]}>
                {font}
              </Text>
              <Text style={styles.optionSubtitle}>
                {font === '小' ? '紧凑' : font === '大' ? '易读' : '均衡'}
              </Text>
              {selected ? <Text style={styles.optionCheck}>✓</Text> : null}
            </Pressable>
          );
        })}
      </View>
      <View style={styles.fontPreviewCard}>
        <Text style={styles.fontPreviewTitle}>先给结论，再给依据。</Text>
        <Text style={styles.fontPreviewText}>复杂问题先说明判断和下一步，再补充必要的验证信息。</Text>
      </View>
    </View>
  );

  const renderAbout = () => (
    <View style={styles.pageBody}>
      <View style={styles.aboutCard}>
        <View style={styles.aboutMark}>
          <Image source={require('../assets/icon.png')} style={styles.aboutImage} />
        </View>
        <Text style={styles.aboutName}>Bluebird</Text>
        <Text style={styles.aboutTagline}>个人 AI 助手</Text>
        <Text style={styles.aboutVersion}>v{APP_VERSION} · V9 设置页</Text>
        <View style={styles.divider} />
        <Text style={styles.aboutDescription}>本地优先 · 数据保存在本机</Text>
      </View>
    </View>
  );

  const renderSection = () => {
    switch (section) {
      case 'model':
        return renderModels();
      case 'memory':
        return renderMemory();
      case 'monitoring':
        return renderMonitoring();
      case 'skills':
        return renderSkills();
      case 'connections':
        return renderConnections();
      case 'profile':
        return renderProfile();
      case 'devices':
        return renderDevices();
      case 'wallpaper':
        return renderWallpaper();
      case 'avatar':
        return renderAvatar();
      case 'accounts':
        return renderAccounts();
      case 'language':
        return renderLanguage();
      case 'font':
        return renderFont();
      case 'about':
        return renderAbout();
      default:
        return renderMain();
    }
  };

  const title = section === 'main' ? '设置' : SECTION_TITLES[section];
  const translateY = pageProgress.interpolate({
    inputRange: [0, 1],
    outputRange: [ui.pageTransition === 'slide' ? 22 : 8, 0],
  });

  return (
    <View
      style={[
        styles.screen,
        {
          paddingTop: insets.top,
          paddingBottom: insets.bottom,
        },
      ]}
      testID="v9-settings-screen"
    >
      <View style={styles.header}>
        {section === 'main' ? (
          <View style={styles.headerSpacer} />
        ) : (
          <Pressable
            style={styles.headerButton}
            onPress={goBack}
            accessibilityRole="button"
            accessibilityLabel="返回设置"
          >
            <Text style={styles.backGlyph}>‹</Text>
          </Pressable>
        )}
        <Text style={styles.headerTitle} testID="settings-title" accessibilityRole="header">
          {title}
        </Text>
        {section === 'connections' && !selectedConnection ? (
          <Pressable
            style={styles.headerButton}
            onPress={() => setAddingConnection(value => !value)}
            accessibilityRole="button"
            accessibilityLabel="添加连接（顶部）"
          >
            <Text style={styles.addGlyph}>＋</Text>
          </Pressable>
        ) : section === 'main' ? (
          <Pressable
            style={styles.headerButton}
            onPress={props.onClose}
            accessibilityRole="button"
            accessibilityLabel="关闭设置"
          >
            <Text style={styles.closeGlyph}>×</Text>
          </Pressable>
        ) : (
          <View style={styles.headerSpacer} />
        )}
      </View>

      <Animated.View
        style={[styles.content, { opacity: pageProgress, transform: [{ translateY }] }]}
        testID="settings-page-content"
      >
        <ScrollView
          ref={scrollRef}
          style={styles.scroll}
          contentContainerStyle={styles.scrollContent}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
        >
          {renderSection()}
        </ScrollView>
      </Animated.View>

      <ModelManageSheet
        visible={modelManageOpen}
        onClose={() => setModelManageOpen(false)}
        onDefaultsChanged={() => {
          props.onDefaultsChanged?.();
          ui.toast('默认模型已同步');
        }}
      />
      <MemoryCenterSheet
        visible={memoryCenterOpen}
        onClose={() => setMemoryCenterOpen(false)}
      />
      <MonitoringSheet visible={monitoringOpen} onClose={() => setMonitoringOpen(false)} />
      <SkillsSheet visible={skillsOpen} onClose={() => setSkillsOpen(false)} />
    </View>
  );
}

function wallpaperLabel(value: UiStore['ui']['wallpaper']) {
  switch (value) {
    case 'deep':
      return '蓝色光晕';
    case 'light':
      return '冰蓝';
    case 'custom':
      return '自定义';
    default:
      return '默认';
  }
}

function devicePlatformLabel() {
  if (Platform.OS === 'ios') return 'iPhone / iPad';
  if (Platform.OS === 'android') return 'Android 设备';
  if (Platform.OS === 'web') return '当前浏览器';
  return '当前设备';
}

function Avatar({ ui, size }: { ui: UiStore; size: 'large' | 'hero' }) {
  const styles = createStyles(ui.tokens);
  const avatarStyle =
    size === 'hero'
      ? [styles.avatarBase, styles.avatarHero]
      : [styles.avatarBase, styles.avatarLarge];
  if (ui.user.avatar.type === 'image') {
    return (
      <Image
        source={{ uri: ui.user.avatar.value }}
        style={avatarStyle}
        resizeMode="cover"
        accessibilityLabel="当前头像"
      />
    );
  }
  return (
    <View style={[avatarStyle, { backgroundColor: ui.tokens.card }]}>
      <Text
        style={[
          size === 'hero' ? styles.avatarHeroText : styles.avatarLargeText,
          { color: accentLum(ui.tokens.card) < 0.25 ? '#ffffff' : CARD_INK },
        ]}
      >
        {ui.user.avatar.value}
      </Text>
    </View>
  );
}

function SettingsGroup(props: {
  label: string;
  testID: string;
  children: React.ReactNode;
}) {
  const { tokens } = useUi();
  const styles = createStyles(tokens);
  return (
    <View style={styles.group} testID={props.testID}>
      <Text style={styles.groupLabel}>{props.label}</Text>
      {props.children}
    </View>
  );
}

function SettingRow(props: {
  label: string;
  value?: string;
  icon?: string;
  right?: React.ReactNode;
  danger?: boolean;
  showChevron?: boolean;
  last?: boolean;
  onPress?: () => void;
  accessibilityLabel?: string;
}) {
  const { tokens } = useUi();
  const styles = createStyles(tokens);
  const content = (
    <>
      {props.icon ? (
        <View style={styles.rowIcon}>
          <Text style={styles.rowIconText}>{props.icon}</Text>
        </View>
      ) : null}
      <Text style={[styles.rowLabel, props.danger && styles.dangerText]}>{props.label}</Text>
      {props.right !== undefined ? (
        props.right
      ) : (
        <>
          {props.value !== undefined ? <Text style={styles.rowValue}>{props.value}</Text> : null}
          {props.showChevron === false ? null : <Text style={styles.chevron}>›</Text>}
        </>
      )}
    </>
  );
  const rowStyle = [styles.settingRow, props.last && styles.settingRowLast];
  if (!props.onPress) {
    return <View style={rowStyle}>{content}</View>;
  }
  return (
    <Pressable
      style={rowStyle}
      onPress={props.onPress}
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel || props.label}
    >
      {content}
    </Pressable>
  );
}

function PreferenceBlock(props: { label: string; last?: boolean; children: React.ReactNode }) {
  const { tokens } = useUi();
  const styles = createStyles(tokens);
  return (
    <View style={[styles.preferenceBlock, props.last && styles.preferenceBlockLast]}>
      <Text style={styles.rowLabel}>{props.label}</Text>
      {props.children}
    </View>
  );
}

function SegmentedControl<T extends string>(props: {
  options: { value: T; label: string }[];
  value: T;
  onPick: (value: T) => void;
}) {
  const { tokens } = useUi();
  const styles = createStyles(tokens);
  return (
    <View style={styles.segment}>
      {props.options.map(option => {
        const selected = props.value === option.value;
        return (
          <Pressable
            key={option.value}
            style={[styles.segmentOption, selected && styles.segmentOptionSelected]}
            onPress={() => props.onPick(option.value)}
            accessibilityRole="button"
            accessibilityLabel={option.label}
            accessibilityState={{ selected }}
          >
            <Text style={[styles.segmentText, selected && styles.segmentTextSelected]}>
              {option.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function InlineNotice({ text }: { text: string }) {
  const { tokens } = useUi();
  const styles = createStyles(tokens);
  return (
    <View style={styles.notice}>
      <Text style={styles.noticeText}>{text}</Text>
    </View>
  );
}

function ActionButton(props: {
  label: string;
  onPress: () => void;
  secondary?: boolean;
  compact?: boolean;
}) {
  const { tokens } = useUi();
  const styles = createStyles(tokens);
  return (
    <Pressable
      style={[
        styles.actionButton,
        props.compact && styles.actionButtonCompact,
        props.secondary && styles.actionButtonSecondary,
      ]}
      onPress={props.onPress}
      accessibilityRole="button"
      accessibilityLabel={props.label}
    >
      <Text
        style={[
          styles.actionButtonText,
          props.secondary && styles.actionButtonTextSecondary,
        ]}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}

function StatusRow(props: { icon: string; label: string; value: string; last?: boolean }) {
  const { tokens } = useUi();
  const styles = createStyles(tokens);
  return (
    <View style={[styles.statusRow, props.last && styles.settingRowLast]}>
      <View style={styles.rowIcon}>
        <Text style={styles.rowIconText}>{props.icon}</Text>
      </View>
      <Text style={styles.rowLabel}>{props.label}</Text>
      <Text style={styles.statusValue}>{props.value}</Text>
    </View>
  );
}

const createStyles = (t: V7Tokens) =>
  StyleSheet.create({
    screen: { ...ABS_FILL, zIndex: 40, backgroundColor: t.bg },
    header: {
      minHeight: 56,
      paddingHorizontal: 12,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
    },
    headerButton: {
      width: 44,
      height: 44,
      borderRadius: 14,
      alignItems: 'center',
      justifyContent: 'center',
    },
    headerSpacer: { width: 44, height: 44 },
    headerTitle: {
      flex: 1,
      textAlign: 'center',
      color: t.ink,
      fontSize: 17,
      fontWeight: '700',
      letterSpacing: -0.2,
    },
    backGlyph: { color: t.ink, fontSize: 34, lineHeight: 38, fontWeight: '400', marginTop: -2 },
    closeGlyph: { color: t.ink, fontSize: 27, lineHeight: 30, fontWeight: '400' },
    addGlyph: { color: t.ink, fontSize: 24, lineHeight: 28 },
    content: { flex: 1, minHeight: 0 },
    scroll: { flex: 1 },
    scrollContent: { paddingHorizontal: 20, paddingTop: 4, paddingBottom: 32 },
    pageBody: { gap: 16 },
    pageLead: { color: t.sec, fontSize: 12, lineHeight: 19 },
    pageSectionLabel: { color: t.sec, fontSize: 12, fontWeight: '700', letterSpacing: 0.4 },
    group: { gap: 8 },
    groupLabel: {
      color: t.sec,
      fontSize: 12,
      fontWeight: '700',
      letterSpacing: 0.4,
      paddingHorizontal: 2,
    },
    card: {
      backgroundColor: CARD_BG,
      borderRadius: 16,
      overflow: 'hidden',
      shadowColor: '#000000',
      shadowOpacity: 0.06,
      shadowRadius: 12,
      shadowOffset: { width: 0, height: 6 },
      elevation: 3,
    },
    profileCard: {
      minHeight: 82,
      padding: 16,
      borderRadius: 18,
      backgroundColor: CARD_BG,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 14,
      shadowColor: '#000000',
      shadowOpacity: 0.06,
      shadowRadius: 12,
      shadowOffset: { width: 0, height: 6 },
      elevation: 3,
    },
    profileText: { flex: 1, minWidth: 0, gap: 5 },
    profileName: { color: CARD_INK, fontSize: 18, fontWeight: '800', letterSpacing: -0.3 },
    profileMeta: { color: CARD_SEC, fontSize: 11, lineHeight: 16 },
    settingRow: {
      minHeight: 54,
      paddingHorizontal: 14,
      paddingVertical: 10,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      backgroundColor: CARD_BG,
      borderBottomWidth: 1,
      borderBottomColor: CARD_LINE,
    },
    settingRowLast: { borderBottomWidth: 0 },
    rowIcon: {
      width: 30,
      height: 30,
      borderRadius: 10,
      backgroundColor: CARD_SOFT,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    rowIconText: { color: CARD_INK, fontSize: 12, fontWeight: '700' },
    rowLabel: { flex: 1, color: CARD_INK, fontSize: 13, fontWeight: '600' },
    rowValue: { color: CARD_SEC, fontSize: 10, maxWidth: '46%' },
    chevron: { color: CARD_MUTED, fontSize: 21, lineHeight: 24, marginLeft: 2 },
    dangerText: { color: '#d93f45' },
    preferenceBlock: {
      paddingHorizontal: 14,
      paddingTop: 14,
      paddingBottom: 14,
      gap: 10,
      borderBottomWidth: 1,
      borderBottomColor: CARD_LINE,
    },
    preferenceBlockLast: { borderBottomWidth: 0 },
    segment: {
      flexDirection: 'row',
      backgroundColor: CARD_SOFT,
      borderRadius: 12,
      padding: 3,
      gap: 3,
    },
    segmentOption: {
      flex: 1,
      minHeight: 34,
      paddingHorizontal: 8,
      paddingVertical: 7,
      borderRadius: 9,
      alignItems: 'center',
      justifyContent: 'center',
    },
    segmentOptionSelected: { backgroundColor: CARD_BG },
    segmentText: { color: CARD_SEC, fontSize: 11, fontWeight: '600' },
    segmentTextSelected: { color: CARD_INK, fontWeight: '800' },
    accents: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, paddingVertical: 2 },
    accentRing: {
      width: 36,
      height: 36,
      borderRadius: 18,
      borderWidth: 2,
      padding: 3,
      alignItems: 'center',
      justifyContent: 'center',
    },
    accentDot: { width: 26, height: 26, borderRadius: 13 },
    versionFoot: { color: t.mut, textAlign: 'center', fontSize: 10, paddingTop: 8 },
    optionRow: {
      minHeight: 66,
      paddingHorizontal: 14,
      paddingVertical: 12,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      backgroundColor: CARD_BG,
      borderBottomWidth: 1,
      borderBottomColor: CARD_LINE,
    },
    optionRowLast: { borderBottomWidth: 0 },
    agentBadge: {
      width: 38,
      height: 38,
      borderRadius: 12,
      backgroundColor: CARD_INK,
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    agentBadgeText: { color: '#ffffff', fontSize: 11, fontWeight: '800', letterSpacing: 0.3 },
    optionText: { flex: 1, minWidth: 0, gap: 4 },
    optionTitle: { color: CARD_INK, fontSize: 13, fontWeight: '700' },
    optionSubtitle: { color: CARD_SEC, fontSize: 10, lineHeight: 15 },
    optionStatus: { color: CARD_SEC, fontSize: 10 },
    optionCheck: { color: '#18a058', fontSize: 18, fontWeight: '800', marginLeft: 'auto' },
    emptyText: { color: CARD_SEC, fontSize: 12, textAlign: 'center', padding: 24 },
    hint: { color: t.mut, fontSize: 10, lineHeight: 16, paddingHorizontal: 2 },
    actionButton: {
      minHeight: 46,
      borderRadius: 14,
      paddingHorizontal: 16,
      paddingVertical: 12,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: t.card,
    },
    actionButtonCompact: { minHeight: 38, paddingVertical: 9, paddingHorizontal: 14 },
    actionButtonSecondary: {
      backgroundColor: CARD_BG,
      borderWidth: 1,
      borderColor: CARD_LINE,
    },
    actionButtonText: {
      color: accentLum(t.card) < 0.25 ? '#ffffff' : CARD_INK,
      fontSize: 12,
      fontWeight: '700',
    },
    actionButtonTextSecondary: { color: CARD_INK },
    notice: {
      backgroundColor: CARD_SOFT,
      borderRadius: 14,
      paddingHorizontal: 14,
      paddingVertical: 12,
      borderLeftWidth: 3,
      borderLeftColor: t.card,
    },
    noticeText: { color: CARD_INK, fontSize: 11, lineHeight: 18 },
    summaryHeader: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      paddingHorizontal: 2,
    },
    sectionTitle: { color: t.ink, fontSize: 15, fontWeight: '800' },
    summaryCount: { color: t.sec, fontSize: 10, marginLeft: 'auto' },
    demoBadge: {
      color: CARD_SEC,
      backgroundColor: CARD_SOFT,
      borderRadius: 999,
      paddingHorizontal: 8,
      paddingVertical: 3,
      fontSize: 9,
      fontWeight: '700',
      overflow: 'hidden',
    },
    summaryCard: {
      backgroundColor: CARD_BG,
      borderRadius: 18,
      padding: 20,
      shadowColor: '#000000',
      shadowOpacity: 0.06,
      shadowRadius: 12,
      shadowOffset: { width: 0, height: 6 },
      elevation: 3,
    },
    summaryHeading: { color: CARD_INK, fontSize: 15, fontWeight: '800', marginBottom: 8 },
    summaryText: { color: CARD_SEC, fontSize: 12, lineHeight: 20 },
    divider: { height: 1, backgroundColor: CARD_LINE, marginVertical: 20 },
    memoryItem: {
      padding: 16,
      borderBottomWidth: 1,
      borderBottomColor: CARD_LINE,
      gap: 7,
    },
    memoryItemLast: { borderBottomWidth: 0 },
    memoryItemHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    memoryIcon: { fontSize: 16, color: CARD_INK },
    memoryType: { color: CARD_MUTED, fontSize: 9, fontWeight: '700', letterSpacing: 0.3 },
    memoryContent: { color: CARD_INK, fontSize: 14, fontWeight: '700', lineHeight: 20 },
    memoryDescription: { color: CARD_SEC, fontSize: 11, lineHeight: 18 },
    memorySource: { color: CARD_MUTED, fontSize: 9 },
    memoryActions: { flexDirection: 'row', gap: 8, marginTop: 4 },
    statusRow: {
      minHeight: 56,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 10,
      paddingHorizontal: 14,
      borderBottomWidth: 1,
      borderBottomColor: CARD_LINE,
    },
    statusValue: { color: CARD_SEC, fontSize: 10, maxWidth: '50%', textAlign: 'right' },
    connectionRow: {
      position: 'relative',
      minHeight: 78,
      paddingHorizontal: 14,
      paddingVertical: 12,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      borderBottomWidth: 1,
      borderBottomColor: CARD_LINE,
    },
    connectionRowLast: { borderBottomWidth: 0 },
    connectionIcon: {
      width: 38,
      height: 38,
      borderRadius: 12,
      backgroundColor: CARD_SOFT,
      alignItems: 'center',
      justifyContent: 'center',
    },
    connectionIconText: { color: CARD_INK, fontSize: 15, fontWeight: '800' },
    connectionText: { flex: 1, minWidth: 0, gap: 3 },
    connectionState: { flexDirection: 'row', alignItems: 'center', gap: 6 },
    connectionDot: { width: 6, height: 6, borderRadius: 3, backgroundColor: '#24a148' },
    connectionHit: { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, zIndex: 0 },
    systemCard: { marginTop: 22, gap: 8 },
    connectionAccount: { color: CARD_MUTED, fontSize: 9 },
    smallButton: {
      minHeight: 34,
      minWidth: 54,
      paddingHorizontal: 12,
      paddingVertical: 8,
      borderRadius: 10,
      backgroundColor: CARD_INK,
      alignItems: 'center',
      justifyContent: 'center',
    },
    smallButtonConnected: { backgroundColor: CARD_SOFT },
    smallButtonText: { color: '#ffffff', fontSize: 10, fontWeight: '700' },
    input: {
      minHeight: 46,
      marginHorizontal: 14,
      marginTop: 14,
      paddingHorizontal: 12,
      paddingVertical: 10,
      borderRadius: 12,
      borderWidth: 1,
      borderColor: CARD_LINE,
      backgroundColor: CARD_BG,
      color: CARD_INK,
      fontSize: 13,
    },
    textArea: { minHeight: 126, marginBottom: 8, lineHeight: 20 },
    fieldLabel: {
      color: CARD_SEC,
      fontSize: 11,
      fontWeight: '700',
      marginHorizontal: 14,
      marginTop: 16,
    },
    formActions: {
      flexDirection: 'row',
      justifyContent: 'flex-end',
      gap: 8,
      padding: 14,
    },
    characterCount: {
      color: CARD_MUTED,
      fontSize: 9,
      textAlign: 'right',
      marginHorizontal: 14,
      marginBottom: 14,
    },
    deviceRow: {
      minHeight: 86,
      padding: 16,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      borderBottomWidth: 1,
      borderBottomColor: CARD_LINE,
    },
    deviceRowLast: { borderBottomWidth: 0 },
    deviceIcon: {
      width: 42,
      height: 42,
      borderRadius: 13,
      backgroundColor: CARD_SOFT,
      alignItems: 'center',
      justifyContent: 'center',
    },
    deviceIconText: { color: CARD_INK, fontSize: 11, fontWeight: '800' },
    deviceText: { flex: 1, minWidth: 0, gap: 4 },
    deviceStateRow: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 2 },
    deviceState: { color: CARD_SEC, fontSize: 10 },
    statusDot: { width: 7, height: 7, borderRadius: 4, backgroundColor: '#18a058' },
    statusDotOffline: { backgroundColor: CARD_MUTED },
    avatarBase: {
      borderRadius: 18,
      overflow: 'hidden',
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0,
    },
    avatarLarge: { width: 52, height: 52 },
    avatarHero: { width: 88, height: 88, borderRadius: 28 },
    avatarLargeText: { fontSize: 23, fontWeight: '800' },
    avatarHeroText: { fontSize: 36, fontWeight: '800' },
    avatarPreview: { alignItems: 'center', gap: 10, paddingVertical: 8 },
    avatarPreviewText: { color: t.sec, fontSize: 11 },
    avatarGrid: {
      flexDirection: 'row',
      flexWrap: 'wrap',
      justifyContent: 'space-between',
      rowGap: 12,
      padding: 14,
    },
    avatarCell: {
      width: '23%',
      aspectRatio: 1,
      borderRadius: 16,
      borderWidth: 2,
      backgroundColor: CARD_SOFT,
      alignItems: 'center',
      justifyContent: 'center',
    },
    avatarGlyph: { color: CARD_INK, fontSize: 24 },
    fontRow: {
      minHeight: 66,
      paddingHorizontal: 14,
      paddingVertical: 12,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      borderBottomWidth: 1,
      borderBottomColor: CARD_LINE,
    },
    fontSample: { color: CARD_INK, fontWeight: '800', minWidth: 54 },
    fontPreviewCard: {
      backgroundColor: CARD_BG,
      borderRadius: 16,
      padding: 18,
      gap: 8,
    },
    fontPreviewTitle: { color: CARD_INK, fontSize: 16, fontWeight: '800' },
    fontPreviewText: { color: CARD_SEC, fontSize: 12, lineHeight: 20 },
    aboutCard: {
      backgroundColor: CARD_BG,
      borderRadius: 18,
      paddingHorizontal: 20,
      paddingVertical: 28,
      alignItems: 'center',
    },
    aboutMark: {
      width: 64,
      height: 64,
      borderRadius: 20,
      backgroundColor: CARD_SOFT,
      alignItems: 'center',
      justifyContent: 'center',
    },
    aboutImage: { width: 44, height: 44 },
    aboutName: { color: CARD_INK, fontSize: 21, fontWeight: '800', marginTop: 16 },
    aboutTagline: { color: CARD_SEC, fontSize: 12, marginTop: 4 },
    aboutVersion: { color: CARD_MUTED, fontSize: 10, marginTop: 10 },
    aboutDescription: { color: CARD_SEC, fontSize: 11, lineHeight: 18, textAlign: 'center' },
  });

export default V9SettingsScreen;
