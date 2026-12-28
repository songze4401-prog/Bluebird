/// <reference types="jest" />

import React from 'react';
import { Animated, Alert, Platform, StyleSheet } from 'react-native';
import { fireEvent, render, waitFor, within } from '@testing-library/react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';

import type { V9ServerConnectionSource } from '../../app/v9/backend/types';
import { ConnectionDetailPage, ConnectionsPage } from '../../app/v9/screens/settings/ConnectionPages';
import { SettingsScreen } from '../../app/v9/screens/settings/SettingsScreen';
import { V9Toast } from '../../app/v9/components/primitives/Toast';
import { V9_CONNECTIONS, type V9Connection } from '../../app/v9/data/settings-mock';
import { V9Provider } from '../../app/v9/V9Provider';

jest.mock('react-native-safe-area-context', () =>
  jest.requireActual('react-native-safe-area-context/jest/mock').default
);

// 连接页的系统能力走真实 connectDevice；这里只替身底层系统模块，
// 校验「点胶囊 → 请求权限 → 更新状态」整条链路。
jest.mock('expo-calendar', () => ({
  EntityTypes: { EVENT: 'event' },
  requestCalendarPermissionsAsync: jest.fn(),
  getCalendarPermissionsAsync: jest.fn(),
  getCalendarsAsync: jest.fn(),
  getEventsAsync: jest.fn(),
}));

jest.mock('expo-contacts', () => ({
  Fields: { Name: 'name', PhoneNumbers: 'phoneNumbers' },
  SortTypes: { FirstName: 'firstName' },
  requestPermissionsAsync: jest.fn(),
  getPermissionsAsync: jest.fn(),
  getContactsAsync: jest.fn(),
}));

jest.mock('expo-location', () => ({
  Accuracy: { Balanced: 3 },
  requestForegroundPermissionsAsync: jest.fn(),
  getForegroundPermissionsAsync: jest.fn(),
  getCurrentPositionAsync: jest.fn(),
}));

jest.mock('expo-document-picker', () => ({ getDocumentAsync: jest.fn() }));

jest.mock('expo-file-system/legacy', () => ({
  StorageAccessFramework: {
    requestDirectoryPermissionsAsync: jest.fn(),
    readDirectoryAsync: jest.fn(),
  },
}));

// ESLint 的 import/namespace 无法静态解析 expo-calendar 的 CJS 导出结构，
// 这里用类型明确的 mock 引用；被替身的接口形状在类型里固定下来。
const calendarMock = jest.requireMock('expo-calendar') as {
  requestCalendarPermissionsAsync: jest.Mock;
  getCalendarsAsync: jest.Mock;
};

const EXPECTED = [
  { id: 'github', title: 'GitHub', account: 'songze4401', description: '连接后，Bluebird 可以读取你授权的仓库信息、Issue 和 Pull Request，并在聊天中直接引用。' },
  { id: 'qqmail', title: 'QQ 邮箱', account: 'songze@qq.com', description: '连接后，Bluebird 可以搜索、阅读和起草邮件。发送前仍会请求你的确认。' },
  { id: 'gmail', title: 'Gmail', account: 'songze@gmail.com', description: '连接后，Bluebird 可以搜索、阅读和起草 Gmail 邮件。发送前仍会请求你的确认。' },
  { id: 'system-calendar', title: '日历', account: '已允许', description: '允许 Bluebird 读取本机日历中的日程和提醒，用于查询时间、安排任务和生成摘要。' },
  { id: 'system-messages', title: '信息', account: '已允许', description: '允许 Bluebird 读取和发送短信。发送前会展示内容并请求你的确认。' },
  { id: 'system-location', title: '位置', account: '已允许', description: '允许 Bluebird 在需要时获取当前位置或近期轨迹，用于出行、提醒和本地信息查询。' },
  { id: 'system-contacts', title: '通讯录', account: '已允许', description: '允许 Bluebird 读取通讯录联系人，用于查找姓名、电话号码和整理通信记录。' },
  { id: 'system-files', title: '系统文件', account: '已允许', description: '允许 Bluebird 访问你授权的系统文件，用于预览、整理和内容检索。' },
] as const;

beforeEach(async () => {
  jest.useFakeTimers();
  // 连接状态持久化在本机：每个用例从干净状态开始，避免上一个用例的授权串进来。
  await AsyncStorage.clear();
  // 默认授予日历权限，并返回两个日历：只有个别用例改成拒绝/挂起。
  jest.mocked(calendarMock.requestCalendarPermissionsAsync).mockResolvedValue({
    granted: true,
    canAskAgain: true,
    status: 'granted',
  } as never);
  jest.mocked(calendarMock.getCalendarsAsync).mockResolvedValue([
    { id: 'cal-1', title: '工作' },
    { id: 'cal-2', title: '个人' },
  ] as never);
  jest.spyOn(Animated, 'timing').mockImplementation(() => ({
    start: (callback?: (result: { finished: boolean }) => void) =>
      callback?.({ finished: true }),
    stop: () => undefined,
    reset: () => undefined,
  }) as ReturnType<typeof Animated.timing>);
});

afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('v9 连接详情页', () => {
  it.each(EXPECTED)('$title 详情页结构、状态与按钮正确', async (expected) => {
    const connection = V9_CONNECTIONS.find((item) => item.id === expected.id)!;
    const onAdd = jest.fn();
    const utils = await render(
      <V9Provider>
        <ConnectionDetailPage connection={connection} onBack={jest.fn()} onToggle={jest.fn()} onAdd={onAdd} />
      </V9Provider>
    );

    expect(utils.getByTestId(`settings:connection-${expected.id}:title`).props.children).toBe(expected.title);
    expect(utils.getByTestId(`settings:connection-${expected.id}:description`).props.children).toBe(expected.description);
    expect(within(utils.getByTestId(`settings:connection-${expected.id}:toggle`)).getByText(
      connection.connected ? '断开连接' : `连接 ${expected.title}`
    )).toBeTruthy();
    const status = within(utils.getByTestId(`settings:connection-${expected.id}:status`));
    expect(status.getByText(connection.connected ? expected.account : '未连接')).toBeTruthy();
    expect(StyleSheet.flatten(utils.getByTestId(`settings:connection-${expected.id}:status`).props.style).minHeight).toBeUndefined();
    await fireEvent.press(utils.getByTestId(`settings:connection-${expected.id}:add`));
    expect(onAdd).toHaveBeenCalledTimes(1);
  });

  it.each(EXPECTED)('$title 连接/断开后状态与按钮同步更新', async (expected) => {
    const connection = V9_CONNECTIONS.find((item) => item.id === expected.id)!;
    const onToggle = jest.fn();
    const utils = await render(
      <V9Provider>
        <ConnectionDetailPage connection={connection} onBack={jest.fn()} onToggle={onToggle} onAdd={jest.fn()} />
      </V9Provider>
    );

    await fireEvent.press(utils.getByTestId(`settings:connection-${expected.id}:toggle`));
    expect(onToggle).toHaveBeenCalledTimes(1);

    const nextConnection: V9Connection = { ...connection, connected: !connection.connected };
    await utils.rerender(
      <V9Provider>
        <ConnectionDetailPage connection={nextConnection} onBack={jest.fn()} onToggle={onToggle} onAdd={jest.fn()} />
      </V9Provider>
    );

    const status = within(utils.getByTestId(`settings:connection-${expected.id}:status`));
    expect(status.getByText(nextConnection.connected ? expected.account : '未连接')).toBeTruthy();
    expect(within(utils.getByTestId(`settings:connection-${expected.id}:toggle`)).getByText(
      nextConnection.connected ? '断开连接' : `连接 ${expected.title}`
    )).toBeTruthy();
  });

  it('从设置主页进入 GitHub 详情，断开后返回连接列表', async () => {
    const utils = await render(
      <V9Provider>
        <SettingsScreen />
        <V9Toast />
      </V9Provider>
    );

    await fireEvent.press(utils.getByTestId('settings:connections'));
    await fireEvent.press(utils.getByTestId('settings:connections:row:github'));
    const detail = within(utils.getByTestId('settings:connection-github:screen'));
    expect(detail.getByText('songze4401')).toBeTruthy();
    await fireEvent.press(utils.getByTestId('settings:connection-github:add'));
    expect(utils.getByText('添加连接（演示）')).toBeTruthy();

    await fireEvent.press(utils.getByTestId('settings:connection-github:toggle'));
    expect(utils.getByText('GitHub 已断开')).toBeTruthy();
    expect(within(utils.getByTestId('settings:connection-github:status')).getByText('未连接')).toBeTruthy();

    await fireEvent.press(utils.getByTestId('settings:connection-github:screen:back'));
    expect(utils.getByTestId('settings:connections:screen')).toBeTruthy();
  });

  it('Gmail 连接后显示默认账号并返回列表保持连接状态', async () => {
    const utils = await render(
      <V9Provider>
        <SettingsScreen />
        <V9Toast />
      </V9Provider>
    );

    await fireEvent.press(utils.getByTestId('settings:connections'));
    await fireEvent.press(utils.getByTestId('settings:connections:row:gmail'));
    await fireEvent.press(utils.getByTestId('settings:connection-gmail:toggle'));

    expect(utils.getByText('Gmail 已连接')).toBeTruthy();
    expect(within(utils.getByTestId('settings:connection-gmail:status')).getByText('songze@gmail.com')).toBeTruthy();
    await fireEvent.press(utils.getByTestId('settings:connection-gmail:screen:back'));
    expect(utils.getByText('songze@gmail.com')).toBeTruthy();
  });

  it('列表里点日历「连接」胶囊会真的请求权限并更新状态', async () => {
    const utils = await render(
      <V9Provider>
        <SettingsScreen />
        <V9Toast />
      </V9Provider>
    );

    await fireEvent.press(utils.getByTestId('settings:connections'));
    await fireEvent.press(utils.getByTestId('settings:connections:toggle:system-calendar'));

    await waitFor(() => expect(calendarMock.requestCalendarPermissionsAsync).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(utils.getByText('日历 已连接')).toBeTruthy());
    expect(utils.getByText('已授权 · 2 个日历')).toBeTruthy();
    expect(
      within(utils.getByTestId('settings:connections:toggle:system-calendar')).getByText('断开')
    ).toBeTruthy();
  });

  it('权限请求进行中时胶囊显示「连接中…」，不会像点了没反应', async () => {
    const utils = await render(
      <V9Provider>
        <ConnectionsPage
          onBack={jest.fn()}
          connections={V9_CONNECTIONS}
          onOpen={jest.fn()}
          onToggle={jest.fn()}
          onAdd={jest.fn()}
          busyId="system-calendar"
        />
        <V9Toast />
      </V9Provider>
    );

    const pill = utils.getByTestId('settings:connections:toggle:system-calendar');
    expect(within(pill).getByText('连接中…')).toBeTruthy();
    // 进行中禁用，避免重复触发第二次权限请求。
    expect(pill.props.accessibilityState).toMatchObject({ disabled: true, busy: true });
  });

  it('日历原生模块不可用时弹窗提示改用开发构建，而不是一闪而过', async () => {
    const alertSpy = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    jest.mocked(calendarMock.requestCalendarPermissionsAsync).mockRejectedValue(
      new Error("Cannot find native module 'ExpoCalendar'")
    );

    const utils = await render(
      <V9Provider>
        <SettingsScreen />
        <V9Toast />
      </V9Provider>
    );

    await fireEvent.press(utils.getByTestId('settings:connections'));
    await fireEvent.press(utils.getByTestId('settings:connections:toggle:system-calendar'));

    await waitFor(() => expect(alertSpy).toHaveBeenCalled());
    const [title, message] = alertSpy.mock.calls[0];
    expect(title).toBe('连接日历失败');
    expect(String(message)).toContain('开发构建');
  });
});


test('服务器连接保存或断开后返回连接列表会刷新配置状态', async () => {
  const originalPlatform = Object.getOwnPropertyDescriptor(Platform, 'OS');
  Object.defineProperty(Platform, 'OS', { configurable: true, value: 'android' });
  let saved: { baseUrl: string; configured: boolean } | null = null;
  const connectionSource: V9ServerConnectionSource = {
    getSaved: jest.fn(async () => saved),
    normalizeUrl: (input) => new URL(input).origin,
    canUseCleartext: jest.fn(() => true),
    authorizeCleartext: jest.fn(),
    test: jest.fn(async (baseUrl) => ({
      ok: true as const,
      baseUrl: new URL(baseUrl).origin,
      serverName: 'Bluebird API',
      version: '0.5.6',
    })),
    save: jest.fn(async (baseUrl) => {
      saved = { baseUrl: new URL(baseUrl).origin, configured: true };
    }),
    disconnect: jest.fn(async () => { saved = null; }),
  };

  try {
    const utils = await render(
      <V9Provider>
        <SettingsScreen serverConnectionSource={connectionSource} />
        <V9Toast />
      </V9Provider>
    );

    await fireEvent.press(utils.getByTestId('settings:connections'));
    await waitFor(() => expect(utils.getByTestId('settings:connections:server')).toBeTruthy());
    expect(utils.getByText('未配置')).toBeTruthy();

    await fireEvent.press(utils.getByTestId('settings:connections:server'));
    await fireEvent.changeText(utils.getByTestId('settings:server-connection:url'), 'https://bluebird.example');
    await fireEvent.changeText(utils.getByTestId('settings:server-connection:token'), 'test-token');
    await fireEvent.press(utils.getByTestId('settings:server-connection:test'));
    await waitFor(() => expect(connectionSource.test).toHaveBeenCalled());
    await fireEvent.press(utils.getByTestId('settings:server-connection:save'));
    await waitFor(() => expect(connectionSource.save).toHaveBeenCalled());
    await fireEvent.press(utils.getByTestId('settings:server-connection:screen:back'));
    await waitFor(() => expect(utils.getByText('已保存')).toBeTruthy());

    await fireEvent.press(utils.getByTestId('settings:connections:server'));
    await fireEvent.press(utils.getByTestId('settings:server-connection:disconnect'));
    await waitFor(() => expect(connectionSource.disconnect).toHaveBeenCalled());
    await fireEvent.press(utils.getByTestId('settings:server-connection:screen:back'));
    await waitFor(() => expect(utils.getByText('未配置')).toBeTruthy());
  } finally {
    if (originalPlatform) Object.defineProperty(Platform, 'OS', originalPlatform);
  }
});
