/// <reference types="jest" />

import React from 'react';
import { Animated } from 'react-native';
import { fireEvent, render, waitFor } from '@testing-library/react-native';

import type { V9CallSource, V9ChatSource } from '../../app/v9/backend/types';
import { CallPendingBanner } from '../../app/v9/components/call/CallPendingBanner';
import { ChatScreen } from '../../app/v9/screens/ChatScreen';
import { V9Toast } from '../../app/v9/components/primitives/Toast';
import { V9Provider } from '../../app/v9/V9Provider';

jest.mock('react-native-safe-area-context', () =>
  jest.requireActual('react-native-safe-area-context/jest/mock').default
);

jest.mock('../../app/v9/components/voice/useVoicePlayer', () => ({
  useVoicePlayer: () => ({
    play: jest.fn(),
    pause: jest.fn(),
    replace: jest.fn(),
    seekTo: jest.fn(),
    duration: 5,
  }),
  useVoicePlayerStatus: () => ({
    playing: false,
    duration: 5,
    isLoaded: true,
    didJustFinish: false,
  }),
}));

async function wrap(node: React.ReactNode) {
  return await render(
    <V9Provider>
      {node}
      <V9Toast />
    </V9Provider>
  );
}

function chatSource(sessionId: string | null): V9ChatSource {
  return {
    loadHistory: jest.fn().mockResolvedValue([]),
    uploadImage: jest.fn().mockResolvedValue('img-1'),
    send: jest.fn().mockResolvedValue({ id: 'm1', text: '好' }),
    newSession: jest.fn().mockResolvedValue('s1'),
    latestSessionId: jest.fn().mockResolvedValue(sessionId),
  };
}

function callSource(count: number): V9CallSource {
  return {
    transcribe: jest.fn(),
    turn: jest.fn(),
    announce: jest.fn(),
    subscribeResults: jest.fn().mockResolvedValue(undefined),
    end: jest.fn().mockResolvedValue({ ok: true, callId: 'c1', pendingResults: 0 }),
    pending: jest.fn().mockResolvedValue({
      ok: true,
      callId: count > 0 ? 'c1' : null,
      count,
      items: count > 0
        ? [{ taskId: 't1', status: 'completed', summary: '明天北京晴', finishedAt: null }]
        : [],
    }),
  };
}

beforeEach(() => {
  jest.spyOn(Animated, 'timing').mockImplementation(
    () =>
      ({
        start: (callback?: (result: { finished: boolean }) => void) =>
          callback?.({ finished: true }),
        stop: () => undefined,
        reset: () => undefined,
      }) as ReturnType<typeof Animated.timing>
  );
});

afterEach(() => jest.restoreAllMocks());

describe('通话后提示（P3）', () => {
  it('进入对话页时问一次待提示结果，并带上 ack', async () => {
    const source = callSource(2);
    const utils = await wrap(<ChatScreen chatSource={chatSource('s1')} callSource={source} />);

    await waitFor(() => expect(source.pending).toHaveBeenCalled());
    expect(source.pending).toHaveBeenCalledWith('s1', { ack: true });

    await waitFor(() => expect(utils.getByTestId('chat:call-pending')).toBeTruthy());
    expect(utils.getByTestId('chat:call-pending-text').props.children).toContain('2');

    // 点「查看」后提示收起（导航到任务页由 Provider 处理）。
    fireEvent.press(utils.getByTestId('chat:call-pending-open'));
    await waitFor(() => expect(utils.queryByTestId('chat:call-pending')).toBeNull());
  });

  it('没有待提示结果时不显示提示条', async () => {
    const source = callSource(0);
    const utils = await wrap(<ChatScreen chatSource={chatSource('s1')} callSource={source} />);

    await waitFor(() => expect(source.pending).toHaveBeenCalled());
    expect(utils.queryByTestId('chat:call-pending')).toBeNull();
  });

  it('数据源没有 pending 能力时不请求，也不显示提示条', async () => {
    const source = callSource(0);
    delete source.pending;
    const utils = await wrap(<ChatScreen chatSource={chatSource('s1')} callSource={source} />);

    await waitFor(() => expect(utils.getByTestId('chat:thread')).toBeTruthy());
    expect(utils.queryByTestId('chat:call-pending')).toBeNull();
  });
  it('提示条显示条数，点「查看」和关闭都能收起', async () => {
    const onOpen = jest.fn();
    const onDismiss = jest.fn();
    const utils = await wrap(
      <CallPendingBanner count={2} onOpen={onOpen} onDismiss={onDismiss} />
    );

    expect(utils.getByTestId('chat:call-pending-text').props.children).toContain('2');

    fireEvent.press(utils.getByTestId('chat:call-pending-open'));
    expect(onOpen).toHaveBeenCalledTimes(1);

    fireEvent.press(utils.getByTestId('chat:call-pending-close'));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

});
