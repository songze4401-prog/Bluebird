/// <reference types="jest" />
/**
 * 阶段 5C 验收 P2-1（客户端）：制作入口建立真实、可持久化的消息关联。
 *
 * 旧实现把 parentMessageId 固定为 null：聊天里没有原消息，刷新/分页后无法
 * 反查任务。现在服务端按幂等键落盘用户消息并回传，客户端把它即时放进聊天流；
 * 这里验证「提交 → createTask 载荷 → 原消息出现在对话里 → 触发交付刷新」。
 */
import React from 'react';
import { Animated } from 'react-native';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';

import { ChatScreen } from '../../app/v9/screens/ChatScreen';
import { V9Toast } from '../../app/v9/components/primitives/Toast';
import { V9Provider } from '../../app/v9/V9Provider';
import type { V9ChatReplyView, V9ChatSource, V9OfficeDeliveryView, V9OfficeSource } from '../../app/v9/backend/types';

jest.mock('react-native-safe-area-context', () =>
  jest.requireActual('react-native-safe-area-context/jest/mock').default
);
jest.mock('expo-document-picker', () => ({
  getDocumentAsync: jest.fn(),
}));
jest.mock('expo-file-system/legacy', () => ({
  readAsStringAsync: jest.fn(),
  uploadAsync: jest.fn(),
  FileSystemUploadType: { BINARY_CONTENT: 'binary-content' },
}));

function makeChatSource(): V9ChatSource {
  return {
    loadHistory: jest.fn().mockResolvedValue([]),
    loadHistoryPage: jest.fn().mockResolvedValue({
      messages: [],
      hasMore: false,
      nextCursor: null,
    }),
    uploadImage: jest.fn(),
    send: jest.fn(),
    newSession: jest.fn().mockResolvedValue('s1'),
    latestSessionId: jest.fn().mockResolvedValue('s1'),
  } as unknown as V9ChatSource;
}

function makeOfficeSource(overrides: Partial<V9OfficeSource> = {}): V9OfficeSource {
  const base = {
    isEnabled: jest.fn().mockResolvedValue(true),
    listSessionDeliveries: jest.fn().mockResolvedValue({ deliveries: [], nextCursor: null }),
    listForTask: jest.fn().mockResolvedValue(null),
    preview: jest.fn(),
    download: jest.fn(),
    saveToWorkspace: jest.fn(),
    subscribeTaskEvents: jest.fn().mockResolvedValue(undefined),
    createTask: jest.fn().mockResolvedValue({
      taskId: 'task-1',
      parentMessageId: 'office-1',
      parentMessage: {
        id: 'office-1',
        content: '制作文件：整理这次讨论的要点\n交付文件：文档.md、表格.csv',
        createdAt: '2026-12-14T10:00:00.000Z',
      },
    }),
  } as unknown as V9OfficeSource;
  return { ...base, ...overrides } as V9OfficeSource;
}

async function openCompose(utils: Awaited<ReturnType<typeof render>>) {
  await fireEvent.press(utils.getByTestId('chat:attach-button'));
  await fireEvent.press(utils.getByTestId('chat:attach-action:office'));
}

describe('制作入口：原消息关联（P2-1 客户端）', () => {
  beforeEach(() => {
    jest.spyOn(Animated, 'timing').mockImplementation(
      (() => ({
        start: (callback?: (result: { finished: boolean }) => void) =>
          callback?.({ finished: true }),
        stop: () => undefined,
        reset: () => undefined,
      }) as unknown as ReturnType<typeof Animated.timing>)
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  it('提交制作后：任务拿到幂等键派生的原消息 id，消息立即出现在对话里', async () => {
    const chatSource = makeChatSource();
    const officeSource = makeOfficeSource();
    const utils = await render(
      <V9Provider>
        <ChatScreen chatSource={chatSource} officeSource={officeSource} />
        <V9Toast />
      </V9Provider>
    );

    await openCompose(utils);
    await fireEvent.changeText(
      utils.getByTestId('office:compose-goal'),
      '整理这次讨论的要点'
    );
    await fireEvent.press(utils.getByTestId('office:compose-submit'));

    await waitFor(() => expect(officeSource.createTask).toHaveBeenCalledTimes(1));
    const payload = (officeSource.createTask as jest.Mock).mock.calls[0][0];
    expect(payload.sessionId).toBe('s1');
    // 原消息 id 由服务端按幂等键派生：客户端不传内存里的临时 id。
    expect(payload.parentMessageId).toBeNull();
    expect(payload.clientMessageId).toMatch(/^office-/);
    expect(payload.files.length).toBeGreaterThanOrEqual(1);

    // 服务端回传的原消息即时进入聊天流（刷新后历史里是同一条 id）。
    await waitFor(() => expect(utils.getByText(/制作文件：整理这次讨论的要点/)).toBeTruthy());
    // 任务创建成功后刷新交付列表（SSE 只是触发器，查询接口是权威数据源）。
    await waitFor(() =>
      expect(officeSource.listSessionDeliveries).toHaveBeenCalledWith(
        's1',
        expect.objectContaining({ cursor: null })
      )
    );
  });

  it('聊天回复完成后才展示后台文件，重复通知只留下同一条文件消息', async () => {
    const chatSource = makeChatSource();
    const officeSource = makeOfficeSource();
    const list = jest.mocked(officeSource.listSessionDeliveries);
    const subscribe = jest.mocked(officeSource.subscribeTaskEvents);
    let finishReply!: (reply: V9ChatReplyView) => void;
    jest.mocked(chatSource.send).mockReturnValue(new Promise(resolve => { finishReply = resolve; }));
    jest.mocked(chatSource.loadHistoryPage!).mockResolvedValue({
      messages: [{
        id: 'office-parent', role: 'user', text: '请整理会议纪要', time: '',
        createdAt: '2026-12-14T10:00:00.000Z',
      }],
      hasMore: false,
      nextCursor: null,
    });
    const utils = await render(
      <V9Provider><ChatScreen chatSource={chatSource} officeSource={officeSource} /></V9Provider>
    );
    await waitFor(() => expect(utils.getByText('请整理会议纪要')).toBeTruthy());
    await fireEvent.changeText(utils.getByTestId('chat:input'), '聊聊周末');
    await fireEvent.press(utils.getByTestId('chat:send-button'));
    expect(utils.getByTestId('chat:typing')).toBeTruthy();

    const delivery: V9OfficeDeliveryView = {
      taskId: 'background',
      taskType: 'office.file.generate',
      parentMessageId: 'office-parent',
      completedAt: new Date().toISOString(),
      state: 'ready', stateLabel: '完成', message: '', fileCount: 1,
      files: [{
        fileId: 'minute', name: '纪要.docx', format: 'docx', mime: 'application/octet-stream',
        sizeBytes: 25, sizeLabel: '25 B', previewable: false,
      }],
    };
    list.mockResolvedValue({ deliveries: [delivery], nextCursor: null });
    const notify = subscribe.mock.calls.at(-1)![1];
    await act(async () => { notify([{ type: 'result', taskId: delivery.taskId }]); });
    expect(utils.queryByTestId('chat:office-message:background')).toBeNull();

    await act(async () => { finishReply({ id: 'assistant-weekend', text: '好啊，周末可以出去走走。' }); });
    await act(async () => { notify([{ type: 'result', taskId: delivery.taskId }]); });
    await waitFor(() => expect(utils.getAllByTestId('chat:office-message:background')).toHaveLength(1));
    expect(utils.getByText('纪要.docx')).toBeTruthy();
    expect(utils.getByText('好啊，周末可以出去走走。')).toBeTruthy();
  });
});
