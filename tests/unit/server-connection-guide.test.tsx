/// <reference types="jest" />

import React from 'react';
import { Platform, Text } from 'react-native';
import { fireEvent, render, waitFor } from '@testing-library/react-native';

import type { V9SavedServerConnection, V9ServerConnectionSource } from '../../app/v9/backend/types';
import { ServerConnectionBanner } from '../../app/v9/components/ServerConnectionBanner';
import { SettingsScreen } from '../../app/v9/screens/settings/SettingsScreen';
import { V9Provider, useV9 } from '../../app/v9/V9Provider';

jest.mock('react-native-safe-area-context', () =>
  jest.requireActual('react-native-safe-area-context/jest/mock').default
);

const originalOS = Platform.OS;

function setPlatformOS(os: 'android' | 'ios') {
  Object.defineProperty(Platform, 'OS', { configurable: true, get: () => os });
}

function StateProbe() {
  const { view, settingsSection } = useV9();
  return <Text testID="probe">{`${view}:${settingsSection ?? 'none'}`}</Text>;
}

function connectionSource(): V9ServerConnectionSource {
  let saved: V9SavedServerConnection | null = null;
  return {
    getSaved: jest.fn(async () => saved),
    normalizeUrl: (input) => new URL(input).origin,
    canUseCleartext: () => false,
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
}

beforeEach(() => {
  setPlatformOS('android');
});

afterEach(() => {
  Object.defineProperty(Platform, 'OS', { configurable: true, value: originalOS });
  jest.restoreAllMocks();
});

test('Android 未配置服务器时显示演示数据提示，点击直达服务器连接页', async () => {
  const view = await render(
    <V9Provider>
      <ServerConnectionBanner connected={false} />
      <StateProbe />
    </V9Provider>
  );

  expect(view.getByTestId('v9:server-guide')).toBeTruthy();
  expect(view.getByTestId('v9:server-guide:text').props.children).toBe('尚未连接 Bluebird 服务器，当前显示演示数据');

  await fireEvent.press(view.getByTestId('v9:server-guide:connect'));
  expect(view.getByTestId('probe').props.children).toBe('settings:server-connection');
  view.unmount();
});

test('已连接真实后端或非 Android 平台时不显示该提示', async () => {
  const liveView = await render(
    <V9Provider>
      <ServerConnectionBanner connected />
    </V9Provider>
  );
  expect(liveView.queryByTestId('v9:server-guide')).toBeNull();
  liveView.unmount();

  setPlatformOS('ios');
  const iosView = await render(
    <V9Provider>
      <ServerConnectionBanner connected={false} />
    </V9Provider>
  );
  expect(iosView.queryByTestId('v9:server-guide')).toBeNull();
  iosView.unmount();
});

test('已在服务器连接页时不重复显示提示', async () => {
  const view = await render(
    <V9Provider initialState={{ view: 'settings', settingsSection: 'server-connection' }}>
      <ServerConnectionBanner connected={false} />
    </V9Provider>
  );
  expect(view.queryByTestId('v9:server-guide')).toBeNull();
  view.unmount();
});

test('设置页收到 server-connection 分区时直接打开服务器连接页', async () => {
  const source = connectionSource();
  const view = await render(
    <V9Provider initialState={{ view: 'settings', settingsSection: 'server-connection' }}>
      <SettingsScreen serverConnectionSource={source} />
    </V9Provider>
  );

  await waitFor(() => expect(view.getByTestId('settings:server-connection:screen')).toBeTruthy());
  expect(view.queryByTestId('settings:main-screen')).toBeNull();
  expect(source.getSaved).toHaveBeenCalled();
  view.unmount();
});
