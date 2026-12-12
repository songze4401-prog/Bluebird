/// <reference types="jest" />

import React from 'react';
import { render, waitFor } from '@testing-library/react-native';

import type { V9WechatSource, V9WechatStatus } from '../../app/v9/backend/types';
import { WechatClawBotPage } from '../../app/v9/screens/settings/WechatPage';
import { V9Provider } from '../../app/v9/V9Provider';

jest.mock('react-native-safe-area-context', () =>
  jest.requireActual('react-native-safe-area-context/jest/mock').default
);

function sourceWith(status: V9WechatStatus): V9WechatSource {
  return {
    status: jest.fn().mockResolvedValue(status),
    startLogin: jest.fn(),
    pollLogin: jest.fn(),
    disconnect: jest.fn(),
  } as unknown as V9WechatSource;
}

async function renderPage(source: V9WechatSource) {
  return render(
    <V9Provider>
      <WechatClawBotPage onBack={() => undefined} wechatSource={source} />
    </V9Provider>
  );
}

describe('微信 ClawBot 设置页', () => {
  it('未连接时显示连接入口与 24 小时说明', async () => {
    const utils = await renderPage(
      sourceWith({ connected: false, account: null, sessionId: 'default', updatedAt: null })
    );

    await waitFor(() => expect(utils.getByTestId('settings:wechat:connect')).toBeTruthy());
    expect(utils.getByText(/24\s*小时/)).toBeTruthy();
    expect(utils.queryByTestId('settings:wechat:disconnect')).toBeNull();
  });

  it('已连接时显示我的 ClawBot 与断开入口', async () => {
    const utils = await renderPage(
      sourceWith({
        connected: true,
        account: { botId: 'f92811bd58f6@im.bot', userId: 'u1' },
        sessionId: 'default',
        updatedAt: '2026-12-10T00:00:00.000Z',
      })
    );

    await waitFor(() => expect(utils.getByText('我的 ClawBot')).toBeTruthy());
    expect(utils.getByText(/f92811bd/)).toBeTruthy();
    expect(utils.getByTestId('settings:wechat:disconnect')).toBeTruthy();
    expect(utils.queryByTestId('settings:wechat:connect')).toBeNull();
  });
});
