/// <reference types="jest" />

import React from 'react';
import { Alert } from 'react-native';
import { fireEvent, render, waitFor } from '@testing-library/react-native';

import type { V9SavedServerConnection, V9ServerConnectionSource } from '../../app/v9/backend/types';
import { ServerConnectionPage } from '../../app/v9/screens/settings/ServerConnectionPage';
import { V9Provider } from '../../app/v9/V9Provider';

function source(): V9ServerConnectionSource & {
  canUseCleartext: jest.Mock;
  authorizeCleartext: jest.Mock;
  getSaved: jest.Mock;
  test: jest.Mock;
  save: jest.Mock;
  disconnect: jest.Mock;
} {
  let saved: V9SavedServerConnection | null = null;
  return {
    getSaved: jest.fn(async () => saved),
    normalizeUrl: (input) => new URL(input).origin,
    canUseCleartext: jest.fn(() => true),
    authorizeCleartext: jest.fn(),
    test: jest.fn(async (baseUrl, token) => ({
      ok: true as const,
      baseUrl: new URL(baseUrl).origin,
      serverName: 'Bluebird API',
      version: '0.5.6',
      token,
    })),
    save: jest.fn(async (baseUrl) => {
      saved = { baseUrl: new URL(baseUrl).origin, configured: true };
    }),
    disconnect: jest.fn(async () => { saved = null; }),
  };
}

async function page(connectionSource: V9ServerConnectionSource) {
  return await render(
    <V9Provider>
      <ServerConnectionPage source={connectionSource} onBack={() => {}} />
    </V9Provider>
  );
}

afterEach(() => jest.restoreAllMocks());

test('连接页以隐藏字段测试并保存配置', async () => {
  const connectionSource = source();
  const view = await page(connectionSource);
  const urlInput = view.getByTestId('settings:server-connection:url');
  const tokenInput = view.getByTestId('settings:server-connection:token');
  expect(tokenInput.props.secureTextEntry).toBe(true);

  await fireEvent.changeText(urlInput, 'https://bluebird.example/');
  await fireEvent.changeText(tokenInput, 'test-bearer-token');
  await fireEvent.press(view.getByTestId('settings:server-connection:test'));

  await waitFor(() => expect(connectionSource.test).toHaveBeenCalledWith(
    'https://bluebird.example/', 'test-bearer-token'
  ));
  expect(view.getByText('已识别 Bluebird API · 版本 0.5.6，/sessions 鉴权通过。')).toBeTruthy();
  await fireEvent.press(view.getByTestId('settings:server-connection:save'));

  await waitFor(() => expect(connectionSource.save).toHaveBeenCalledWith(
    'https://bluebird.example/', 'test-bearer-token'
  ));
  await waitFor(() => expect(view.getByTestId('settings:server-connection:saved-url').props.children)
    .toBe('https://bluebird.example'));
  expect(view.getByTestId('settings:server-connection:token').props.value).toBe('');
});

test('修改服务器地址会清除尚未保存的令牌，测试新地址时只传空令牌', async () => {
  const connectionSource = source();
  const view = await page(connectionSource);
  const urlInput = view.getByTestId('settings:server-connection:url');
  const tokenInput = view.getByTestId('settings:server-connection:token');

  await fireEvent.changeText(urlInput, 'https://old.example.test');
  await fireEvent.changeText(tokenInput, 'unsaved-old-server-token');
  await fireEvent.changeText(urlInput, 'https://new.example.test');

  expect(view.getByTestId('settings:server-connection:token').props.value).toBe('');
  await fireEvent.press(view.getByTestId('settings:server-connection:test'));
  await waitFor(() => expect(connectionSource.test).toHaveBeenCalledWith(
    'https://new.example.test', ''
  ));
  expect(connectionSource.test.mock.calls.flat()).not.toContain('unsaved-old-server-token');
});

test('HTTP 连接在发送令牌前要求明确确认，取消后不测试', async () => {
  const connectionSource = source();
  const alert = jest.spyOn(Alert, 'alert').mockImplementation((_title, _message, buttons) => {
    buttons?.[0]?.onPress?.();
  });
  const view = await page(connectionSource);

  await fireEvent.changeText(view.getByTestId('settings:server-connection:url'), 'http://192.168.1.10:8000');
  await fireEvent.changeText(view.getByTestId('settings:server-connection:token'), 'test-bearer-token');
  expect(view.getByTestId('settings:server-connection:http-warning')).toBeTruthy();
  await fireEvent.press(view.getByTestId('settings:server-connection:test'));

  await waitFor(() => expect(alert).toHaveBeenCalledWith(
    'HTTP 连接风险',
    expect.stringContaining('访问令牌和业务数据可能被网络中的其他人截获或篡改'),
    expect.any(Array),
    expect.objectContaining({ cancelable: true })
  ));
  expect(connectionSource.test).not.toHaveBeenCalled();
  expect(connectionSource.authorizeCleartext).not.toHaveBeenCalled();
});

test('正式构建不弹 HTTP 确认框，也不会把令牌发往 HTTP 地址', async () => {
  const connectionSource = source();
  connectionSource.canUseCleartext.mockReturnValue(false);
  const alert = jest.spyOn(Alert, 'alert');
  const view = await page(connectionSource);

  await fireEvent.changeText(view.getByTestId('settings:server-connection:url'), 'http://api.example.test');
  await fireEvent.changeText(view.getByTestId('settings:server-connection:token'), 'must-not-send');
  await fireEvent.press(view.getByTestId('settings:server-connection:test'));

  expect(alert).not.toHaveBeenCalled();
  expect(connectionSource.test).not.toHaveBeenCalled();
  expect(connectionSource.authorizeCleartext).not.toHaveBeenCalled();
  expect(view.getAllByText(/正式构建仅允许 HTTPS/).length).toBeGreaterThan(0);
});
