/// <reference types="jest" />

import React from 'react';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';

import type { V9CallSource } from '../../app/v9/backend/types';
import { CallScreen } from '../../app/v9/components/call/CallScreen';
import { V9Provider } from '../../app/v9/V9Provider';

jest.mock('react-native-safe-area-context', () =>
  jest.requireActual('react-native-safe-area-context/jest/mock').default
);

function source(withStream = true): V9CallSource {
  const base: V9CallSource = {
    transcribe: jest.fn().mockResolvedValue({ text: '', durationMs: null }),
    turn: jest.fn().mockResolvedValue({
      ok: true,
      callId: 'c1',
      reply: '好。',
      replies: [{ id: 'm1', text: '好。' }],
      voice: null,
      toolSteps: null,
      tasks: [],
      model: 'Qwen',
      providerId: 'p',
      sessionId: 's1',
    }),
    announce: jest.fn().mockResolvedValue({ ok: true, text: '', voice: null, taskIds: [], count: 0 }),
    subscribeResults: jest.fn().mockResolvedValue(undefined),
    end: jest.fn().mockResolvedValue({ ok: true, callId: 'c1', pendingResults: 0 }),
    pending: jest.fn().mockResolvedValue({ ok: true, callId: 'c1', count: 0, items: [] }),
  };

  if (withStream) {
    base.stream = jest.fn(() => ({
      sendAudio: jest.fn(),
      finish: jest.fn(),
      cancel: jest.fn(),
    }));
  }

  return base;
}

test('通话页进入即连接，只有挂断一个操作', async () => {
  const view = await render(
    <V9Provider>
      <CallScreen callSource={source()} sessionId="s1" onClose={() => {}} />
    </V9Provider>
  );

  expect(view.getByTestId('call:screen')).toBeTruthy();
  expect(view.getByText('正在接通…')).toBeTruthy();
  expect(view.getByTestId('call:hangup')).toBeTruthy();
  // 实时模式没有「开始说话 / 说完了」按钮。
  expect(view.queryByTestId('call:primary')).toBeNull();
  expect(view.queryByText('开始说话')).toBeNull();
  expect(view.queryByText('说完了')).toBeNull();
});

test('挂断会关闭回调并上报结束时间', async () => {
  const callSource = source();
  const onClose = jest.fn();

  const view = await render(
    <V9Provider>
      <CallScreen callSource={callSource} sessionId="s1" onClose={onClose} />
    </V9Provider>
  );

  fireEvent.press(view.getByTestId('call:hangup'));

  expect(onClose).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(callSource.end).toHaveBeenCalledTimes(1));
});

test('数据源不支持实时识别时给出明确提示', async () => {
  const view = await render(
    <V9Provider>
      <CallScreen callSource={source(false)} sessionId="s1" onClose={() => {}} />
    </V9Provider>
  );

  await waitFor(() =>
    expect(view.getByText('通话服务未连接：当前后端不支持实时识别。')).toBeTruthy()
  );
  expect(view.getByTestId('call:hangup')).toBeTruthy();
});

test('连接就绪后页面刷新不会让挂断失效', async () => {
  const callSource = source();
  const onClose = jest.fn();
  // 每次调用都生成新的元素：同一元素对象重渲染会被 React 跳过，测不到真实刷新。
  const tree = () => (
    <V9Provider>
      <CallScreen callSource={callSource} sessionId="s1" onClose={onClose} />
    </V9Provider>
  );

  const view = await render(tree());
  // 父级重渲染（聊天页滚动、状态刷新）不能让 hook 重建识别流。
  view.rerender(tree());
  // 并发根下重渲染是排队的：等这一轮提交跑完再断言。
  await act(async () => {});

  expect(callSource.stream).toHaveBeenCalledTimes(1);

  fireEvent.press(view.getByTestId('call:hangup'));
  expect(onClose).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(callSource.end).toHaveBeenCalledTimes(1));
});
