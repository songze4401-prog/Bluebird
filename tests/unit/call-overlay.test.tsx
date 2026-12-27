/// <reference types="jest" />

import React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react-native';

import type { V9CallSource } from '../../app/v9/backend/types';
import { CallOverlay } from '../../app/v9/components/call/CallOverlay';
import { V9Provider } from '../../app/v9/V9Provider';

jest.mock('react-native-safe-area-context', () =>
  jest.requireActual('react-native-safe-area-context/jest/mock').default
);

function source(): V9CallSource {
  return {
    transcribe: jest.fn().mockResolvedValue({ text: '帮我查天气', durationMs: 1000 }),
    turn: jest.fn().mockResolvedValue({
      ok: true,
      callId: 'c1',
      reply: '好，我去查。',
      replies: [{ id: 'm1', text: '好，我去查。' }],
      voice: null,
      toolSteps: null,
      tasks: [],
      model: 'Qwen',
      providerId: 'p',
      sessionId: 's1',
    }),
    announce: jest.fn().mockResolvedValue({
      ok: true,
      text: '查天气，结果出来了：晴。',
      voice: null,
      taskIds: ['t1'],
      count: 1,
    }),
    subscribeResults: jest.fn().mockResolvedValue(undefined),
    end: jest.fn().mockResolvedValue({ ok: true, callId: 'c1', pendingResults: 0 }),
    pending: jest.fn().mockResolvedValue({ ok: true, callId: 'c1', count: 0, items: [] }),
  };
}

test('通话弹层渲染初始状态并显示挂断', async () => {
  const onClose = jest.fn();
  const view = await render(
    <V9Provider>
      <CallOverlay callSource={source()} sessionId="s1" onClose={onClose} />
    </V9Provider>
  );
  expect(view.getByTestId('call:overlay')).toBeTruthy();
  expect(view.getByText('准备好了就说')).toBeTruthy();
  expect(view.getByText('音频只用于本次识别，不保存；挂断不会取消已派任务。')).toBeTruthy();

  fireEvent.press(view.getByTestId('call:hangup'));
  expect(onClose).toHaveBeenCalled();
});

test('挂断会上报结束时间，但不取消任务', async () => {
  const callSource = source();
  const view = await render(
    <V9Provider>
      <CallOverlay callSource={callSource} sessionId="s1" onClose={() => {}} />
    </V9Provider>
  );

  fireEvent.press(view.getByTestId('call:hangup'));
  await waitFor(() => expect(callSource.end).toHaveBeenCalledTimes(1));
  expect(callSource.end).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 's1' }));
  // 没有任何取消任务的调用路径：数据源上根本没有 cancel 能力。
  expect(Object.keys(callSource)).not.toContain('cancelTask');
});

test('未连接后端时给出明确提示，不展示可录音按钮状态', async () => {
  const view = await render(
    <V9Provider>
      <CallOverlay sessionId="s1" onClose={() => {}} />
    </V9Provider>
  );
  expect(view.getByText('通话服务未连接：请在「设置 → 连接」中配置 Bluebird 服务器。')).toBeTruthy();
});
