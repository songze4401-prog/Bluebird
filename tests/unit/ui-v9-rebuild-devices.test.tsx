/// <reference types="jest" />

import React from 'react';
import { Animated } from 'react-native';
import { fireEvent, render, waitFor } from '@testing-library/react-native';

import type { V9DeviceSource, V9DeviceView } from '../../app/v9/backend/types';
import { V9Toast } from '../../app/v9/components/primitives/Toast';
import { DevicesPage } from '../../app/v9/screens/settings/PersonalPages';
import { V9Provider } from '../../app/v9/V9Provider';
import {
  formatDeviceLastSeen,
  toV9Device,
} from '../../lib/adapters/devices';

jest.mock('react-native-safe-area-context', () =>
  jest.requireActual('react-native-safe-area-context/jest/mock').default
);

jest.mock('expo-device', () => ({
  deviceName: 'Test Phone',
  modelName: 'Test Model',
  manufacturer: 'Test',
  osName: 'Android',
  osVersion: '14',
  isDevice: true,
  deviceType: 1,
}));

jest.mock('expo-crypto', () => ({
  randomUUID: () => '11111111-1111-4111-8111-111111111111',
  getRandomBytes: () => new Uint8Array(16),
}));

jest.mock('expo-constants', () => ({
  __esModule: true,
  default: { expoConfig: { version: '0.4.1' } },
}));

jest.mock('@react-native-async-storage/async-storage', () =>
  jest.requireActual('@react-native-async-storage/async-storage/jest/async-storage-mock')
);

const CURRENT: V9DeviceView = {
  id: 'current-device',
  name: 'Pixel 7',
  model: 'Google Pixel 7',
  system: 'Android 14',
  appVersion: '0.4.1',
  status: 'online',
  statusLabel: '在线',
  lastSeenAt: '2026-12-09T10:00:00.000Z',
  lastSeenLabel: '刚刚',
  isCurrent: true,
};

const OTHER: V9DeviceView = {
  id: 'other-device',
  name: 'iPhone 15',
  model: 'Apple iPhone 15',
  system: 'iOS 17',
  appVersion: '0.4.1',
  status: 'background',
  statusLabel: '后台',
  lastSeenAt: '2026-12-09T09:58:00.000Z',
  lastSeenLabel: '2 分钟前',
  isCurrent: false,
};

async function renderPage(deviceSource?: V9DeviceSource) {
  return render(
    <V9Provider>
      <DevicesPage onBack={jest.fn()} deviceSource={deviceSource} />
      <V9Toast />
    </V9Provider>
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

describe('设备页真实数据源', () => {
  it('渲染真实设备列表，本机行保留 settings:devices:row', async () => {
    const source: V9DeviceSource = {
      list: jest.fn().mockResolvedValue([CURRENT, OTHER]),
    };
    const utils = await renderPage(source);

    await waitFor(() =>
      expect(utils.getByTestId('settings:devices:row')).toBeTruthy()
    );
    expect(utils.getByText('Pixel 7')).toBeTruthy();
    expect(utils.getByTestId('settings:devices:row:other-device')).toBeTruthy();
    expect(utils.getByText('iPhone 15')).toBeTruthy();
    expect(
      utils.getByTestId('settings:devices:status:current-device').props.children
    ).toContain('在线');
    expect(
      utils.getByTestId('settings:devices:status:other-device').props.children
    ).toContain('后台');
  });

  it('后端不可用时显示本机降级项与提示', async () => {
    const local: V9DeviceView = {
      ...CURRENT,
      id: 'local-device',
      name: '本机 Pixel',
      lastSeenAt: null,
      lastSeenLabel: '刚刚',
    };
    const source: V9DeviceSource = {
      list: jest.fn().mockRejectedValue(new Error('offline')),
      local: jest.fn().mockResolvedValue(local),
    };
    const utils = await renderPage(source);

    await waitFor(() => expect(utils.getByText('本机 Pixel')).toBeTruthy());
    expect(utils.getByText('设备服务暂不可用')).toBeTruthy();
  });

  it('未注入数据源时保持冻结 mock 行，菜单可开可关', async () => {
    const utils = await renderPage();

    expect(utils.getByText('SK-20260226TTFJ')).toBeTruthy();
    await fireEvent.press(utils.getByTestId('settings:devices:menu'));
    expect(utils.getByText('退出设备（暂未启用）')).toBeTruthy();
    await fireEvent.press(utils.getByTestId('settings:devices:logout'));
    expect(utils.queryByTestId('settings:devices:logout')).toBeNull();
  });
});

describe('设备视图映射', () => {
  it('按服务端时间格式化最后活跃时间', () => {
    expect(
      formatDeviceLastSeen(
        '2026-12-09T10:10:00.000Z',
        '2026-12-09T10:09:30.000Z'
      )
    ).toBe('刚刚');
    expect(
      formatDeviceLastSeen(
        '2026-12-09T10:10:00.000Z',
        '2026-12-09T10:07:00.000Z'
      )
    ).toBe('3 分钟前');
    expect(
      formatDeviceLastSeen(
        '2026-12-09T10:10:00.000Z',
        '2026-12-09T08:10:00.000Z'
      )
    ).toBe('2 小时前');
  });

  it('映射在线状态、系统信息与本机标记', () => {
    const device = toV9Device(
      {
        id: 'current-device',
        name: 'Pixel 7',
        model: 'Google Pixel 7',
        osName: 'Android',
        osVersion: '14',
        appVersion: '0.4.1',
        status: 'online',
        lastSeenAt: '2026-12-09T10:00:00.000Z',
      },
      'current-device',
      '2026-12-09T10:00:30.000Z'
    );

    expect(device.statusLabel).toBe('在线');
    expect(device.system).toBe('Android 14');
    expect(device.isCurrent).toBe(true);
    expect(device.lastSeenLabel).toBe('刚刚');

    const unknown = toV9Device(
      { id: 'other', status: 'unknown' },
      'current-device',
      '2026-12-09T10:00:30.000Z'
    );
    expect(unknown.status).toBe('offline');
    expect(unknown.statusLabel).toBe('离线');
  });
});
