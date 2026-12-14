/// <reference types="jest" />

import React from 'react';
import { Animated, Pressable, Text, View } from 'react-native';
import { act, fireEvent, render } from '@testing-library/react-native';

import { V9Root } from '../../app/v9/V9Root';
import { useV9 } from '../../app/v9/V9Provider';
import type { V9MainPageId } from '../../app/v9/navigation';

jest.mock('react-native-safe-area-context', () =>
  jest.requireActual('react-native-safe-area-context/jest/mock').default
);

function TestPage({ id }: { id: V9MainPageId }) {
  const { setOverlayOpen, setKeyboardOpen, setPageTransition, setView } = useV9();
  return (
    <View testID={`test-page-${id}`}>
      <Text>{id}</Text>
      <Pressable testID="open-overlay" onPress={() => setOverlayOpen(true)}>
        <Text>overlay</Text>
      </Pressable>
      <Pressable testID="open-keyboard" onPress={() => setKeyboardOpen(true)}>
        <Text>keyboard</Text>
      </Pressable>
      <Pressable testID="slide-transition" onPress={() => setPageTransition('slide')}>
        <Text>slide</Text>
      </Pressable>
      <Pressable testID="switch-tasks" onPress={() => setView('tasks')}>
        <Text>tasks</Text>
      </Pressable>
    </View>
  );
}

async function renderShell(initialState = {}) {
  return render(
    <V9Root
      initialState={initialState}
      renderPage={(id) => <TestPage id={id} />}
    />
  );
}

beforeEach(() => {
  jest.spyOn(Animated, 'timing').mockImplementation(() => ({
    start: (callback?: (result: { finished: boolean }) => void) =>
      callback?.({ finished: true }),
    stop: () => undefined,
    reset: () => undefined,
  }) as ReturnType<typeof Animated.timing>);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('v9 应用外壳', () => {
  it('默认渲染聊天页和四栏底部导航（不渲染模板假状态栏）', async () => {
    const utils = await renderShell();

    expect(utils.getByTestId('v9-shell')).toBeTruthy();
    expect(utils.queryByTestId('v9-status-bar')).toBeNull();
    expect(utils.queryByText('9:41')).toBeNull();
    expect(utils.getByTestId('test-page-chat')).toBeTruthy();
    expect(utils.getByTestId('v9-nav-chat')).toBeTruthy();
    expect(utils.getByTestId('v9-nav-tasks')).toBeTruthy();
    expect(utils.getByTestId('v9-nav-files')).toBeTruthy();
    expect(utils.getByTestId('v9-nav-settings')).toBeTruthy();
  });

  it('底部导航切换四个主页面', async () => {
    const utils = await renderShell();

    await fireEvent.press(utils.getByTestId('v9-nav-tasks'));
    expect(utils.getByTestId('test-page-tasks')).toBeTruthy();
    expect(utils.queryByTestId('test-page-chat')).toBeNull();

    await fireEvent.press(utils.getByTestId('v9-nav-files'));
    expect(utils.getByTestId('test-page-files')).toBeTruthy();

    await fireEvent.press(utils.getByTestId('v9-nav-settings'));
    expect(utils.getByTestId('test-page-settings')).toBeTruthy();

    await fireEvent.press(utils.getByTestId('v9-nav-chat'));
    expect(utils.getByTestId('test-page-chat')).toBeTruthy();
  });

  it('弹层打开时隐藏导航，切换页面后恢复', async () => {
    const utils = await renderShell();

    await fireEvent.press(utils.getByTestId('open-overlay'));
    expect(utils.getByTestId('v9-bottom-nav', { includeHiddenElements: true }).props.accessibilityElementsHidden).toBe(true);

    await fireEvent.press(utils.getByTestId('switch-tasks'));
    expect(utils.getByTestId('v9-bottom-nav', { includeHiddenElements: true }).props.accessibilityElementsHidden).toBe(false);
    expect(utils.getByTestId('test-page-tasks')).toBeTruthy();
  });

  it('历史抽屉打开时不显示状态栏黑边，其他弹层仍显示', async () => {
    const drawer = await renderShell({ overlayOpen: true, historyDrawerOpen: true });
    expect(drawer.queryByTestId('v9-status-dim')).toBeNull();

    const overlay = await renderShell({ overlayOpen: true, historyDrawerOpen: false });
    expect(overlay.getByTestId('v9-status-dim')).toBeTruthy();
  });

  it('键盘打开时隐藏导航', async () => {
    const utils = await renderShell();

    await fireEvent.press(utils.getByTestId('open-keyboard'));
    expect(utils.getByTestId('v9-bottom-nav', { includeHiddenElements: true }).props.accessibilityElementsHidden).toBe(true);
  });

  it('平移转场模式下仍能切换页面', async () => {
    const utils = await renderShell();

    await fireEvent.press(utils.getByTestId('slide-transition'));
    await fireEvent.press(utils.getByTestId('v9-nav-tasks'));
    expect(utils.getByTestId('test-page-tasks')).toBeTruthy();
  });

  it('平移转场期间保留离开页，动画结束后移除', async () => {
    const utils = await renderShell();
    await fireEvent.press(utils.getByTestId('slide-transition'));

    let finish: ((result: { finished: boolean }) => void) | undefined;
    jest.mocked(Animated.timing).mockImplementationOnce(() => ({
      start: (callback?: (result: { finished: boolean }) => void) => {
        finish = callback;
      },
      stop: () => undefined,
      reset: () => undefined,
    }) as ReturnType<typeof Animated.timing>);

    await fireEvent.press(utils.getByTestId('v9-nav-tasks'));
    expect(utils.getByTestId('v9-page-leaving-chat')).toBeTruthy();
    expect(utils.getByTestId('test-page-tasks')).toBeTruthy();

    await act(async () => finish?.({ finished: true }));
    expect(utils.queryByTestId('v9-page-leaving-chat')).toBeNull();
  });

  it.each(['default', 'deep', 'light'] as const)('支持 %s 壁纸初始状态', async (wallpaper) => {
    const utils = await renderShell({ wallpaper });
    expect(utils.getByTestId('v9-wallpaper')).toBeTruthy();
  });

  it('自定义壁纸使用本地图片 URI', async () => {
    const utils = await renderShell({
      wallpaper: 'custom',
      customWallpaperUri: 'file:///v9-wallpaper.jpg',
    });
    expect(utils.getByTestId('v9-wallpaper').props.source).toEqual({
      uri: 'file:///v9-wallpaper.jpg',
    });
  });

  it('深色主题叠浅壁纸时渲染可读性遮罩（B28）', async () => {
    const dark = await renderShell({ themePreference: 'dark', wallpaper: 'light' });
    expect(dark.getByTestId('v9-wallpaper-scrim')).toBeTruthy();

    const custom = await renderShell({
      themePreference: 'dark',
      wallpaper: 'custom',
      customWallpaperUri: 'file:///white-wallpaper.jpg',
    });
    expect(custom.getByTestId('v9-wallpaper-scrim')).toBeTruthy();
  });

  it('浅色主题或深色壁纸不额外压暗（B28）', async () => {
    const light = await renderShell({ themePreference: 'light', wallpaper: 'light' });
    expect(light.queryByTestId('v9-wallpaper-scrim')).toBeNull();

    const deep = await renderShell({ themePreference: 'dark', wallpaper: 'deep' });
    expect(deep.queryByTestId('v9-wallpaper-scrim')).toBeNull();
  });
});
