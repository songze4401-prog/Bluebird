/// <reference types="jest" />

import React from 'react';
import { Animated, StyleSheet } from 'react-native';
import { fireEvent, render, within } from '@testing-library/react-native';

import { ConnectionDetailPage } from '../../app/v9/screens/settings/ConnectionPages';
import { SettingsScreen } from '../../app/v9/screens/settings/SettingsScreen';
import { V9Toast } from '../../app/v9/components/primitives/Toast';
import { V9_CONNECTIONS, type V9Connection } from '../../app/v9/data/settings-mock';
import { V9Provider } from '../../app/v9/V9Provider';

jest.mock('react-native-safe-area-context', () =>
  jest.requireActual('react-native-safe-area-context/jest/mock').default
);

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

beforeEach(() => {
  jest.useFakeTimers();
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
});
