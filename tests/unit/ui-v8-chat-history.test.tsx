/// <reference types="jest" />
import React from 'react';
import { Animated } from 'react-native';
import { fireEvent, render, waitFor } from '@testing-library/react-native';

import { ChatScreen } from '../../app/ChatScreen';
import { UiStateProvider } from '../../app/ui-state';
import type { ChatSessionApi } from '../../hooks/useChatSession';
import type { SessionMeta } from '../../lib/types';

jest.mock('react-native-safe-area-context', () =>
  require('react-native-safe-area-context/jest/mock').default
);

const completedAnimation = {
  start: (callback?: (result: { finished: boolean }) => void) => callback?.({ finished: true }),
  stop: () => undefined,
  reset: () => undefined,
} as ReturnType<typeof Animated.timing>;
jest.spyOn(Animated, 'timing').mockImplementation(() => completedAnimation);

const chat: ChatSessionApi = {
  messages: [],
  loadingHistory: false,
  sending: false,
  mood: 'calm',
  liveToolSteps: [],
  sendMessage: jest.fn(async () => undefined),
  stopGeneration: jest.fn(),
  confirmWorkspaceWrite: jest.fn(async () => undefined),
  rejectWorkspaceWrite: jest.fn(async () => undefined),
  loadHistory: jest.fn(async () => ({ ok: true, status: 200 })),
  loadOlderHistory: jest.fn(async () => ({ ok: false, status: 200 })),
  hasMoreHistory: false,
  loadingOlder: false,
  markHistoryLoaded: jest.fn(),
  loadEmotion: jest.fn(async () => undefined),
  clearHistory: jest.fn(),
  recallMessage: jest.fn(),
  receiveExternalMessage: jest.fn(),
  resetMessages: jest.fn(),
};

const sessions: SessionMeta[] = [
  {
    id: 'session-1',
    title: '真实会话',
    createdAt: '2026-11-29T01:00:00.000Z',
    updatedAt: '2026-11-29T02:00:00.000Z',
    messageCount: 2,
  },
];

describe('v8 聊天页历史抽屉接线', () => {
  it('点击历史入口打开抽屉，点击真实会话回调 onSelectSession', async () => {
    const onSelectSession = jest.fn();
    const utils = await render(
      <UiStateProvider>
        <ChatScreen
          chat={chat}
          sessionId="session-1"
          modelLabel="DeepSeek"
          models={[]}
          currentModel={null}
          onSelectModel={async () => true}
          attachments={{
            pendingAttachments: [],
            uploadingImage: false,
            pickImage: async () => undefined,
            pickSticker: async () => null,
            removeAttachment: () => undefined,
          }}
          sessions={sessions}
          currentSessionId="session-1"
          loadingSessions={false}
          sessionsError=""
          onSelectSession={onSelectSession}
          onDeleteSession={jest.fn()}
          onNewChat={jest.fn()}
        />
      </UiStateProvider>
    );

    fireEvent.press(utils.getByLabelText('打开历史对话'));
    await waitFor(() => expect(utils.getByText('真实会话')).toBeTruthy());
    fireEvent.press(utils.getByLabelText('打开对话：真实会话'));
    expect(onSelectSession).toHaveBeenCalledWith('session-1');
  });
});
