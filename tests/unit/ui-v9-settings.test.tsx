/// <reference types="jest" />
import React from 'react';
import { Animated } from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import { act, fireEvent, render, waitFor, within } from '@testing-library/react-native';

import { V9SettingsScreen, type V9SettingsScreenProps } from '../../app/V9SettingsScreen';
import { UiStateProvider } from '../../app/ui-state';
import { AVATAR_PRESETS } from '../../data/ui-contract';
import type { ModelProvider } from '../../lib/types';

jest.mock('react-native-safe-area-context', () =>
  jest.requireActual('react-native-safe-area-context/jest/mock').default
);

jest.mock('expo-image-picker', () => ({
  launchImageLibraryAsync: jest.fn(),
}));

// 全屏设置页的内联子页才是本套测试的主体；完整管理入口用可观测桩验证打开行为，
// 避免设置导航测试顺带请求真实 /model-providers、/memory、/skills 或监控接口。
jest.mock('../../components/ModelManageSheet', () => {
  const React = jest.requireActual<typeof import('react')>('react');
  const { View } = jest.requireActual<typeof import('react-native')>('react-native');
  return {
    ModelManageSheet: ({ visible }: { visible: boolean }) =>
      visible ? React.createElement(View, { testID: 'model-manage-sheet' }) : null,
  };
});
jest.mock('../../components/MemoryCenterSheet', () => {
  const React = jest.requireActual<typeof import('react')>('react');
  const { View } = jest.requireActual<typeof import('react-native')>('react-native');
  return {
    MemoryCenterSheet: ({ visible }: { visible: boolean }) =>
      visible ? React.createElement(View, { testID: 'memory-center-sheet' }) : null,
  };
});
jest.mock('../../components/MonitoringSheet', () => {
  const React = jest.requireActual<typeof import('react')>('react');
  const { View } = jest.requireActual<typeof import('react-native')>('react-native');
  return {
    MonitoringSheet: ({ visible }: { visible: boolean }) =>
      visible ? React.createElement(View, { testID: 'monitoring-sheet' }) : null,
  };
});
jest.mock('../../components/SkillsSheet', () => {
  const React = jest.requireActual<typeof import('react')>('react');
  const { View } = jest.requireActual<typeof import('react-native')>('react-native');
  return {
    SkillsSheet: ({ visible }: { visible: boolean }) =>
      visible ? React.createElement(View, { testID: 'skills-sheet' }) : null,
  };
});

const completedAnimation = {
  start: (callback?: (result: { finished: boolean }) => void) => callback?.({ finished: true }),
  stop: () => undefined,
  reset: () => undefined,
} as ReturnType<typeof Animated.timing>;
jest.spyOn(Animated, 'timing').mockImplementation(() => completedAnimation);

const MODELS: ModelProvider[] = [
  {
    id: 'deepseek',
    name: 'DeepSeek',
    type: 'deepseek',
    baseUrl: '',
    builtin: true,
    enabled: true,
    keyConfigured: true,
    keyHint: null,
    models: [
      {
        id: 'deepseek-flash',
        name: 'V4.1 Flash',
        enabled: true,
        capabilities: { vision: true, tools: true },
      },
      {
        id: 'deepseek-chat',
        name: 'V4.1 Chat',
        enabled: true,
        capabilities: { vision: false, tools: true },
      },
      {
        id: 'legacy',
        name: 'Legacy',
        enabled: false,
        capabilities: { vision: false },
      },
    ],
  },
  {
    id: 'disabled-provider',
    name: '停用服务商',
    type: 'openai',
    baseUrl: 'https://example.com',
    builtin: false,
    enabled: false,
    keyConfigured: true,
    keyHint: 'sk-***',
    models: [
      {
        id: 'hidden-model',
        name: 'Hidden',
        enabled: true,
        capabilities: { vision: false },
      },
    ],
  },
];

async function renderSettings(overrides: Partial<V9SettingsScreenProps> = {}) {
  const props: V9SettingsScreenProps = {
    visible: true,
    onClose: jest.fn(),
    models: MODELS,
    currentModel: { providerId: 'deepseek', modelId: 'deepseek-flash' },
    onSelectModel: jest.fn(async () => true),
    ...overrides,
  };
  const utils = await render(
    <UiStateProvider>
      <V9SettingsScreen {...props} />
    </UiStateProvider>
  );
  return { props, ...utils };
}

type SettingsRenderResult = Awaited<ReturnType<typeof renderSettings>>;

function expectTitle(utils: SettingsRenderResult, title: string) {
  expect(utils.getByTestId('settings-title').props.children).toBe(title);
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
});

afterEach(async () => {
  // UiStateProvider 的 Toast 使用 2.2s 定时器；先卸载组件，再清空剩余计时器，
  // 避免 Toast 回调在 Jest 环境销毁后访问 React Native。
  await act(async () => {
    jest.runOnlyPendingTimers();
  });
  jest.clearAllTimers();
  jest.useRealTimers();
});

describe('V9 设置页主页', () => {
  it('一个入口不少地展示资料头像行和 5 个分组', async () => {
    const utils = await renderSettings();

    expect(utils.getByTestId('v9-settings-screen')).toBeTruthy();
    expect(utils.getByLabelText('更换头像')).toBeTruthy();
    expect(utils.getByText('宋泽')).toBeTruthy();
    expect(utils.getByTestId('settings-group-accounts')).toBeTruthy();
    expect(utils.getByTestId('settings-group-model')).toBeTruthy();
    expect(utils.getByTestId('settings-group-capabilities')).toBeTruthy();
    expect(utils.getByTestId('settings-group-appearance')).toBeTruthy();
    expect(utils.getByTestId('settings-group-personal')).toBeTruthy();

    expect(within(utils.getByTestId('settings-group-accounts')).getAllByText('账号')).toHaveLength(2);
    expect(within(utils.getByTestId('settings-group-model')).getAllByText('模型')).toHaveLength(2);
    expect(within(utils.getByTestId('settings-group-capabilities')).getByText('能力')).toBeTruthy();
    expect(within(utils.getByTestId('settings-group-appearance')).getByText('外观')).toBeTruthy();
    expect(within(utils.getByTestId('settings-group-personal')).getByText('个人')).toBeTruthy();
  });

  it('visible=false 不渲染页面', async () => {
    const utils = await renderSettings({ visible: false });
    expect(utils.queryByTestId('v9-settings-screen')).toBeNull();
  });

  it('initialSection 可直接打开编辑子页', async () => {
    const utils = await renderSettings({ initialSection: 'profile' });
    expectTitle(utils, '编辑');
    expect(utils.getByText('编辑个人资料')).toBeTruthy();
  });

  it('白卡在深色主题下仍保持白底近黑字', async () => {
    const utils = await renderSettings();
    await fireEvent.press(utils.getByLabelText('深色'));

    const modelRow = utils.getByLabelText('打开模型');
    expect(modelRow).toHaveStyle({ backgroundColor: '#ffffff' });
    expect(within(modelRow).getByText('模型')).toHaveStyle({ color: '#151715' });
    expect(utils.getByLabelText('深色').props.accessibilityState?.selected).toBe(true);
  });

  it('通知开关与切页动效偏好可操作', async () => {
    const utils = await renderSettings();
    const notify = utils.getByLabelText('通知');
    expect(notify.props.accessibilityState?.checked).toBe(true);
    await fireEvent.press(notify);
    expect(utils.getByLabelText('通知').props.accessibilityState?.checked).toBe(false);

    await fireEvent.press(utils.getByLabelText('平移'));
    expect(utils.getByLabelText('平移').props.accessibilityState?.selected).toBe(true);
    expect(utils.getByLabelText('默认').props.accessibilityState?.selected).toBe(false);
  });
});

describe('V9 设置页 13 个内联子页', () => {
  const cases: { entry: string; title: string; marker: string }[] = [
    { entry: '打开模型', title: '模型', marker: '打开完整模型管理' },
    { entry: '打开记忆', title: '记忆', marker: '记忆摘要' },
    { entry: '打开系统', title: '系统', marker: '演示状态' },
    { entry: '打开技能', title: '技能', marker: '演示技能' },
    { entry: '打开连接', title: '连接', marker: '演示连接' },
    { entry: '打开编辑', title: '编辑', marker: '编辑个人资料' },
    { entry: '打开设备', title: '设备', marker: '演示设备' },
    { entry: '打开壁纸', title: '壁纸', marker: '壁纸预览' },
    { entry: '更换头像', title: '更换头像', marker: '选择预设头像' },
    { entry: '打开账号', title: '账号', marker: '当前账号' },
    { entry: '打开语言', title: '语言', marker: '选择语言' },
    { entry: '打开字号', title: '字号', marker: '字号预览' },
    { entry: '打开关于', title: '关于', marker: '个人 AI 助手' },
  ];

  it.each(cases)('$title 子页可在同一全屏容器打开', async ({ entry, title, marker }) => {
    const utils = await renderSettings();
    await fireEvent.press(utils.getByLabelText(entry));

    expectTitle(utils, title);
    expect(utils.getByTestId('v9-settings-screen')).toBeTruthy();
    expect(utils.getByText(marker)).toBeTruthy();
    expect(utils.queryByTestId('settings-main')).toBeNull();
    expect(utils.getByLabelText('返回设置')).toBeTruthy();
  });

  it('返回按钮回到主页，关闭按钮才调用 onClose', async () => {
    const utils = await renderSettings();
    await fireEvent.press(utils.getByLabelText('打开记忆'));
    await fireEvent.press(utils.getByLabelText('返回设置'));

    expectTitle(utils, '设置');
    expect(utils.getByTestId('settings-main')).toBeTruthy();
    expect(utils.props.onClose).not.toHaveBeenCalled();

    await fireEvent.press(utils.getByLabelText('关闭设置'));
    expect(utils.props.onClose).toHaveBeenCalledTimes(1);
  });

  it('切页时播放在线动效，且仍保持同一个全屏页面', async () => {
    const utils = await renderSettings();
    (Animated.timing as jest.Mock).mockClear();

    await fireEvent.press(utils.getByLabelText('打开模型'));

    expect(Animated.timing).toHaveBeenCalledWith(
      expect.any(Animated.Value),
      expect.objectContaining({ duration: 180, useNativeDriver: true })
    );
    expect(utils.getByTestId('settings-page-content')).toBeTruthy();
    expect(utils.getAllByTestId('v9-settings-screen')).toHaveLength(1);
  });
});

describe('V9 设置页真实入口与演示状态', () => {
  it('模型页展示真实 models/currentModel，选择回调携带 providerId 与 modelId', async () => {
    const onSelectModel = jest.fn(async () => true);
    const utils = await renderSettings({ onSelectModel });
    await fireEvent.press(utils.getByLabelText('打开模型'));

    const current = utils.getByLabelText('模型：DeepSeek · V4.1 Flash');
    expect(within(current).getByText('✓')).toBeTruthy();
    expect(current.props.accessibilityState?.selected).toBe(true);
    expect(utils.queryByLabelText('模型：停用服务商 · Hidden')).toBeNull();
    expect(utils.getByLabelText('模型：DeepSeek · Legacy').props.accessibilityState?.disabled).toBe(true);

    await fireEvent.press(utils.getByLabelText('模型：DeepSeek · V4.1 Chat'));
    await waitFor(() =>
      expect(onSelectModel).toHaveBeenCalledWith('deepseek', 'deepseek-chat')
    );
    expect(utils.getByText('默认模型已切换')).toBeTruthy();

    await fireEvent.press(utils.getByLabelText('打开完整模型管理'));
    expect(utils.getByTestId('model-manage-sheet')).toBeTruthy();
  });

  it('记忆页包含大摘要卡、全部/待确认/已归档分段和演示条目', async () => {
    const utils = await renderSettings();
    await fireEvent.press(utils.getByLabelText('打开记忆'));

    expect(utils.getByText('协作方式')).toBeTruthy();
    expect(utils.getByText('项目偏好')).toBeTruthy();
    expect(utils.getByText('先给结论，再给依据')).toBeTruthy();
    expect(utils.getByText('旧项目使用每周进度汇报')).toBeTruthy();

    await fireEvent.press(utils.getByLabelText('待确认'));
    expect(utils.getByText('对花生过敏，点餐时会避开')).toBeTruthy();
    expect(utils.queryByText('旧项目使用每周进度汇报')).toBeNull();

    await fireEvent.press(utils.getByLabelText('已归档'));
    expect(utils.getByText('旧项目使用每周进度汇报')).toBeTruthy();
    expect(utils.queryByText('对花生过敏，点餐时会避开')).toBeNull();

    await fireEvent.press(utils.getByLabelText('打开完整记忆中心'));
    expect(utils.getByTestId('memory-center-sheet')).toBeTruthy();
  });

  it('系统页展示演示状态卡并打开真实 MonitoringSheet 入口', async () => {
    const utils = await renderSettings();
    await fireEvent.press(utils.getByLabelText('打开系统'));

    expect(utils.getByText('以下为演示状态卡，不代表实时服务健康度。真实数据请打开系统监控。')).toBeTruthy();
    expect(utils.getByText('演示 · 18 / 18')).toBeTruthy();
    await fireEvent.press(utils.getByLabelText('打开系统监控'));
    expect(utils.getByTestId('monitoring-sheet')).toBeTruthy();
  });

  it('技能页演示开关可切换，并保留完整 SkillsSheet 入口', async () => {
    const utils = await renderSettings();
    await fireEvent.press(utils.getByLabelText('打开技能'));

    expect(utils.getByText('以下是演示开关，不会修改服务端技能。真实技能请打开完整技能管理。')).toBeTruthy();
    const memoryToggle = utils.getByLabelText('切换记忆检索');
    expect(memoryToggle.props.accessibilityState?.checked).toBe(true);
    await fireEvent.press(memoryToggle);
    expect(utils.getByLabelText('切换记忆检索').props.accessibilityState?.checked).toBe(false);

    await fireEvent.press(utils.getByLabelText('打开完整技能管理'));
    expect(utils.getByTestId('skills-sheet')).toBeTruthy();
  });

  it('连接页是明确标注的本地演示态，可连接和断开', async () => {
    const utils = await renderSettings();
    await fireEvent.press(utils.getByLabelText('打开连接'));

    expect(utils.getByText('演示连接不会授权、登录或访问第三方账号。')).toBeTruthy();
    expect(utils.getByTestId('demo-connections')).toBeTruthy();
    expect(utils.getByLabelText('断开 GitHub')).toBeTruthy();
    expect(utils.getByLabelText('断开 QQ 邮箱')).toBeTruthy();
    expect(utils.getByLabelText('连接 Gmail')).toBeTruthy();
    expect(utils.getByText('手机系统')).toBeTruthy();
    expect(utils.getByLabelText('连接 日历')).toBeTruthy();
    expect(utils.getByLabelText('连接 系统文件')).toBeTruthy();

    await fireEvent.press(utils.getByLabelText('断开 GitHub'));
    expect(utils.getByLabelText('连接 GitHub')).toBeTruthy();

    await fireEvent.press(utils.getByLabelText('查看 GitHub 连接详情'));
    expect(utils.getByText('连接详情')).toBeTruthy();
    await fireEvent.press(utils.getByLabelText('返回连接列表'));

    await fireEvent.press(utils.getByLabelText('添加连接（顶部）'));
    await fireEvent.changeText(utils.getByLabelText('演示连接名称'), '演示应用');
    await fireEvent.press(utils.getByLabelText('添加演示连接'));
    expect(utils.getByText('演示应用')).toBeTruthy();
  });

  it('设备页是明确标注的本地演示态，可退出和重新登录', async () => {
    const utils = await renderSettings();
    await fireEvent.press(utils.getByLabelText('打开设备'));

    expect(utils.getByText('演示设备列表不会连接、退出或控制真实设备。')).toBeTruthy();
    expect(utils.getByTestId('demo-devices')).toBeTruthy();
    expect(utils.getByText('在线（演示）')).toBeTruthy();
    await fireEvent.press(utils.getByLabelText('退出设备（演示）'));
    expect(utils.getByText('已退出（演示）')).toBeTruthy();
    await fireEvent.press(utils.getByLabelText('重新登录设备（演示）'));
    expect(utils.getByText('在线（演示）')).toBeTruthy();
  });
});

describe('V9 设置页个人偏好', () => {
  it('壁纸页复用 WallpaperPicker 并可切换内置壁纸', async () => {
    const utils = await renderSettings();
    await fireEvent.press(utils.getByLabelText('打开壁纸'));

    expect(utils.getByText('壁纸预览')).toBeTruthy();
    expect(utils.getByLabelText('壁纸：默认')).toBeTruthy();
    expect(utils.getByLabelText('壁纸：蓝色光晕')).toBeTruthy();
    await fireEvent.press(utils.getByLabelText('壁纸：蓝色光晕'));
    await fireEvent.press(utils.getByLabelText('返回设置'));
    expect(utils.getByLabelText('打开壁纸').props.children).toBeDefined();
  });

  it('头像页支持预设和本地图片选择', async () => {
    const launch = ImagePicker.launchImageLibraryAsync as jest.MockedFunction<
      typeof ImagePicker.launchImageLibraryAsync
    >;
    launch.mockResolvedValue({
      canceled: false,
      assets: [{ uri: 'file:///avatar.jpg', width: 120, height: 120 }],
    });
    const utils = await renderSettings();
    await fireEvent.press(utils.getByLabelText('更换头像'));

    const birdPreset = AVATAR_PRESETS.find(preset => preset.t === 'emoji')!;
    const birdLabel = `头像：${birdPreset.v}`;
    await fireEvent.press(utils.getByLabelText(birdLabel));
    expect(utils.getByLabelText(birdLabel).props.accessibilityState?.selected).toBe(true);

    await fireEvent.press(utils.getByLabelText('从本机选择图片'));
    await waitFor(() =>
      expect(launch).toHaveBeenCalledWith({ mediaTypes: ['images'], quality: 0.85 })
    );
    expect(utils.getByLabelText('当前头像')).toBeTruthy();
  });

  it('编辑页使用本地表单并保存人设到 useUi', async () => {
    const utils = await renderSettings();
    await fireEvent.press(utils.getByLabelText('打开编辑'));

    await fireEvent.changeText(utils.getByLabelText('昵称'), '蓝鸟用户');
    await fireEvent.changeText(utils.getByLabelText('简介'), '本地优先');
    await fireEvent.changeText(utils.getByLabelText('人设'), '先给结论，再给依据');
    await fireEvent.press(utils.getByLabelText('保存编辑'));

    expect(utils.getByText('个人资料已保存到本机')).toBeTruthy();
    await fireEvent.press(utils.getByLabelText('返回设置'));
    expect(utils.getByText('蓝鸟用户')).toBeTruthy();
    await fireEvent.press(utils.getByLabelText('打开编辑'));
    expect(utils.getByLabelText('人设').props.value).toBe('先给结论，再给依据');
  });

  it('账号、语言和字号选择调用共享状态动作', async () => {
    const utils = await renderSettings();
    await fireEvent.press(utils.getByLabelText('打开账号'));
    await fireEvent.press(utils.getByLabelText('切换账号：10000001'));
    expect(utils.getByLabelText('切换账号：10000001').props.accessibilityState?.selected).toBe(true);
    await fireEvent.press(utils.getByLabelText('返回设置'));

    await fireEvent.press(utils.getByLabelText('打开语言'));
    await fireEvent.press(utils.getByLabelText('语言：English'));
    expect(utils.getByLabelText('语言：English').props.accessibilityState?.selected).toBe(true);
    await fireEvent.press(utils.getByLabelText('返回设置'));

    await fireEvent.press(utils.getByLabelText('打开字号'));
    await fireEvent.press(utils.getByLabelText('字号：大'));
    expect(utils.getByLabelText('字号：大').props.accessibilityState?.selected).toBe(true);
  });
});
