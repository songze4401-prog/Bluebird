/// <reference types="jest" />

import React from 'react';
import { Animated } from 'react-native';
import { act, fireEvent, render, within } from '@testing-library/react-native';

import { parseChatReply } from '../../app/v9/backend/chat-reply';
import type { V9ChatSource } from '../../app/v9/backend/types';
import { AgentStepsList } from '../../app/v9/components/chat/AgentSteps';
import { ChatScreen } from '../../app/v9/screens/ChatScreen';
import { ChatThread } from '../../app/v9/screens/chat/ChatThread';
import { V9Toast } from '../../app/v9/components/primitives/Toast';
import { V9Provider } from '../../app/v9/V9Provider';

jest.mock('react-native-safe-area-context', () =>
  jest.requireActual('react-native-safe-area-context/jest/mock').default
);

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

async function renderWithSource(source: V9ChatSource) {
  return render(
    <V9Provider>
      <ChatScreen chatSource={source} />
      <V9Toast />
    </V9Provider>
  );
}

function emptySource(overrides: Partial<V9ChatSource> = {}): V9ChatSource {
  return {
    latestSessionId: jest.fn().mockResolvedValue('s1'),
    loadHistoryPage: jest
      .fn()
      .mockResolvedValue({ messages: [], hasMore: false, nextCursor: null }),
    send: jest.fn(),
    ...overrides,
  } as unknown as V9ChatSource;
}

describe('Agent 工作流程：回复解析', () => {
  it('parseChatReply 透传顶层 toolSteps 并过滤非法条目', () => {
    const parsed = parseChatReply({
      reply: '已经处理完。',
      assistantMessageId: 'm-a',
      toolSteps: [
        { name: 'web_search', ok: true, summary: '找到 8 条结果', durationMs: 820 },
        { name: '', ok: true, summary: '非法条目' },
      ],
    });

    expect(parsed.toolSteps).toEqual([
      { name: 'web_search', ok: true, summary: '找到 8 条结果', durationMs: 820 },
    ]);
  });

  it('顶层缺失时从最后一段 replies 兜底读取 toolSteps', () => {
    const parsed = parseChatReply({
      reply: '分两条说。',
      replies: [
        { id: 'm-1', content: '第一条' },
        {
          id: 'm-2',
          content: '第二条',
          toolSteps: [{ name: 'workspace_read', ok: true, summary: '读取文件', durationMs: 30 }],
        },
      ],
    });

    expect(parsed.toolSteps).toEqual([
      { name: 'workspace_read', ok: true, summary: '读取文件', durationMs: 30 },
    ]);
  });

  it('没有任何 toolSteps 时不产生空字段', () => {
    expect(parseChatReply({ reply: '普通回复' }).toolSteps).toBeUndefined();
  });
});

describe('Agent 工作流程：历史消息展开', () => {
  it('成功步骤完成后默认折叠，点击时间戳右侧 pill 展开', async () => {
    const source = emptySource({
      loadHistoryPage: jest.fn().mockResolvedValue({
        messages: [
          {
            id: 'm-ok',
            role: 'assistant',
            text: '已经处理完。',
            time: '14:39',
            steps: [
              { name: 'web_search', ok: true, summary: '找到 8 条结果', durationMs: 820 },
              { name: 'workspace_write', ok: true, summary: '写入 notes/today.md', durationMs: 180 },
            ],
          },
        ],
        hasMore: false,
        nextCursor: null,
      }),
    });

    const utils = await renderWithSource(source);
    await act(async () => {
      await Promise.resolve();
    });

    expect(utils.getByTestId('chat:steps-toggle:m-ok')).toBeTruthy();
    expect(utils.queryByTestId('chat:steps-list:m-ok')).toBeNull();

    await fireEvent.press(utils.getByTestId('chat:steps-toggle:m-ok'));
    expect(utils.getByTestId('chat:steps-list:m-ok')).toBeTruthy();
    expect(utils.getByTestId('chat:step:m-ok:0')).toBeTruthy();
    expect(utils.getByText('找到 8 条结果')).toBeTruthy();
    expect(utils.getByText(/1\.0s/)).toBeTruthy();

    await fireEvent.press(utils.getByTestId('chat:steps-toggle:m-ok'));
    expect(utils.queryByTestId('chat:steps-list:m-ok')).toBeNull();
  });

  it('存在失败步骤时默认折叠，点击后显示失败详情', async () => {
    const source = emptySource({
      loadHistoryPage: jest.fn().mockResolvedValue({
        messages: [
          {
            id: 'm-fail',
            role: 'assistant',
            text: '写入没有成功。',
            time: '14:40',
            steps: [
              { name: 'workspace_write', ok: false, summary: '写入被拒绝', durationMs: 40 },
            ],
          },
        ],
        hasMore: false,
        nextCursor: null,
      }),
    });

    const utils = await renderWithSource(source);
    await act(async () => {
      await Promise.resolve();
    });

    expect(utils.queryByTestId('chat:steps-list:m-fail')).toBeNull();
    expect(utils.getByText(/1 步 · 1 失败/)).toBeTruthy();

    await fireEvent.press(utils.getByTestId('chat:steps-toggle:m-fail'));
    expect(utils.getByTestId('chat:steps-list:m-fail')).toBeTruthy();
    expect(utils.getByText('写入被拒绝')).toBeTruthy();
  });
});

describe('Agent 工作流程：实时详情折叠', () => {
  it('只显示当前简洁状态，点击后展开实时步骤详情', async () => {
    const props: React.ComponentProps<typeof ChatThread> = {
      scrollRef: { current: null },
      messages: [],
      typing: true,
      hasMoreHistory: false,
      loadingOlder: false,
      loadOlderMessages: () => undefined,
      officeDeliveries: [],
      officeNextCursor: null,
      officeLoadingMore: false,
      loadMoreOfficeDeliveries: () => undefined,
      refreshOfficeDeliveries: () => undefined,
      revealed: true,
      desktop: false,
      paddingTop: 0,
      showScrollBottom: false,
      showScrollBottomRef: { current: false },
      setShowScrollBottom: () => undefined,
      scrollToBottom: () => undefined,
      openMessageActions: () => undefined,
      openImagePreview: () => undefined,
      retryMessage: () => undefined,
      resolvePending: () => undefined,
      openStepIds: {},
      setOpenStepIds: () => undefined,
      toolOpen: false,
      setToolOpen: () => undefined,
      pendingBusyId: null,
      resolvedPending: {},
      hideVoiceText: false,
      liveSteps: [
        { name: 'system_info', ok: false, summary: 'Linux · 4 CPU', running: true },
      ],
      showToast: () => undefined,
    };

    const utils = await render(
      <V9Provider>
        <ChatThread {...props} />
      </V9Provider>
    );

    expect(utils.getByText('正在查看系统信息…')).toBeTruthy();
    expect(utils.queryByTestId('chat:live-steps')).toBeNull();

    await fireEvent.press(utils.getByTestId('chat:live-steps-toggle'));
    expect(utils.getByTestId('chat:live-steps')).toBeTruthy();
    expect(utils.getByText('Linux · 4 CPU')).toBeTruthy();
  });
});

describe('Agent 工作流程：流式封印', () => {
  it('数据源提供 sendStream 也只走非流式 send，完成后折叠成 pill', async () => {
    const sendStream = jest.fn();
    let resolveSend: ((reply: unknown) => void) | undefined;
    const send = jest.fn(
      () =>
        new Promise((resolve) => {
          resolveSend = resolve;
        })
    );
    const source = emptySource({
      send: send as unknown as V9ChatSource['send'],
      sendStream: sendStream as never,
    });

    const utils = await renderWithSource(source);
    await act(async () => {
      await Promise.resolve();
    });

    await fireEvent.changeText(utils.getByTestId('chat:input'), '帮我查一下');
    await fireEvent.press(utils.getByTestId('chat:send-button'));

    // 非流式请求在途：只有普通“正在回复”，没有逐条工具进度。
    expect(utils.getByTestId('chat:typing')).toBeTruthy();
    expect(utils.queryByTestId('chat:live-steps')).toBeNull();

    await act(async () => {
      resolveSend?.({
        id: 'm-a-sealed',
        text: '查到 8 条结果，结论如下。',
        persisted: true,
        toolSteps: [
          { name: 'web_search', ok: true, summary: '找到 8 条结果', durationMs: 820 },
        ],
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(sendStream).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    expect(utils.queryByTestId('chat:typing')).toBeNull();
    expect(utils.getByText('查到 8 条结果，结论如下。')).toBeTruthy();
    // 完成后默认折叠在时间戳右侧。
    expect(utils.getByTestId('chat:steps-toggle:m-a-sealed')).toBeTruthy();
    expect(utils.queryByTestId('chat:steps-list:m-a-sealed')).toBeNull();

    await fireEvent.press(utils.getByTestId('chat:steps-toggle:m-a-sealed'));
    expect(utils.getByTestId('chat:steps-list:m-a-sealed')).toBeTruthy();
  });

  it('数据源没有 sendStream 时同样走非流式 send', async () => {
    const send = jest.fn().mockResolvedValue({
      id: 'm-a-fallback',
      text: '非流式回复',
      persisted: true,
      toolSteps: [{ name: 'web_search', ok: true, summary: '找到 2 条结果', durationMs: 90 }],
    });
    const source = emptySource({ send });

    const utils = await renderWithSource(source);
    await act(async () => {
      await Promise.resolve();
    });

    await fireEvent.changeText(utils.getByTestId('chat:input'), '你好');
    await fireEvent.press(utils.getByTestId('chat:send-button'));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(send).toHaveBeenCalled();
    expect(utils.getByText('非流式回复')).toBeTruthy();
    expect(utils.getByTestId('chat:steps-toggle:m-a-fallback')).toBeTruthy();
  });
});

describe('Agent 工作流程：待确认步骤的确认与取消（P3）', () => {
  function pendingSource(overrides: Partial<V9ChatSource> = {}): V9ChatSource {
    return emptySource({
      loadHistoryPage: jest.fn().mockResolvedValue({
        messages: [
          {
            id: 'm-pending',
            role: 'assistant',
            text: '需要你确认一下。',
            time: '14:40',
            steps: [
              {
                name: 'workspace_edit',
                ok: false,
                summary: '等待确认：notes.md（edit，128 字节）',
                pendingConfirmation: {
                  id: 'wsw_test',
                  op: 'edit',
                  path: 'notes.md',
                  mode: 'edit',
                  bytes: 128,
                },
              },
            ],
          },
        ],
        hasMore: false,
        nextCursor: null,
      }),
      ...overrides,
    });
  }

  it('折叠摘要同时保留失败和待确认状态', async () => {
    const source = emptySource({
      loadHistoryPage: jest.fn().mockResolvedValue({
        messages: [
          {
            id: 'm-mixed',
            role: 'assistant',
            text: '一项失败，另一项需要确认。',
            time: '14:40',
            steps: [
              { name: 'workspace_read', ok: false, summary: '读取失败' },
              {
                name: 'workspace_edit',
                ok: false,
                summary: '等待确认：notes.md',
                pendingConfirmation: {
                  id: 'wsw_mixed',
                  op: 'edit',
                  path: 'notes.md',
                  mode: 'edit',
                  bytes: 128,
                },
              },
            ],
          },
        ],
        hasMore: false,
        nextCursor: null,
      }),
    });

    const utils = await renderWithSource(source);
    await act(async () => {
      await Promise.resolve();
    });

    expect(utils.getByTestId('chat:steps-list:m-mixed')).toBeTruthy();
    expect(utils.getByText('2 步 · 1 失败 · 1 待确认')).toBeTruthy();

    await fireEvent.press(utils.getByTestId('chat:steps-toggle:m-mixed'));

    expect(utils.queryByTestId('chat:steps-list:m-mixed')).toBeNull();
    expect(utils.getByText('2 步 · 1 失败 · 1 待确认')).toBeTruthy();
  });

  it('待确认行渲染确认 / 取消按钮；确认后调数据源、按钮消失、文案改为已确认执行', async () => {
    const resolvePendingWrite = jest.fn().mockResolvedValue(undefined);
    const utils = await renderWithSource(pendingSource({ resolvePendingWrite }));
    await act(async () => {
      await Promise.resolve();
    });

    expect(utils.getByTestId('chat:steps-list:m-pending')).toBeTruthy();
    expect(utils.getByTestId('chat:steps-pending-confirm:wsw_test')).toBeTruthy();
    expect(utils.getByTestId('chat:steps-pending-reject:wsw_test')).toBeTruthy();

    await act(async () => {
      fireEvent.press(utils.getByTestId('chat:steps-pending-confirm:wsw_test'));
      await Promise.resolve();
    });

    expect(resolvePendingWrite).toHaveBeenCalledWith('s1', 'wsw_test', 'confirm');
    expect(utils.queryByTestId('chat:steps-pending-confirm:wsw_test')).toBeNull();
    expect(utils.queryByTestId('chat:steps-pending-reject:wsw_test')).toBeNull();
    expect(within(utils.getByTestId('v9-toast')).getByText('已确认执行')).toBeTruthy();
  });

  it('取消走 reject 分支，文案改为已取消', async () => {
    const resolvePendingWrite = jest.fn().mockResolvedValue(undefined);
    const utils = await renderWithSource(pendingSource({ resolvePendingWrite }));
    await act(async () => {
      await Promise.resolve();
    });

    await act(async () => {
      fireEvent.press(utils.getByTestId('chat:steps-pending-reject:wsw_test'));
      await Promise.resolve();
    });

    expect(resolvePendingWrite).toHaveBeenCalledWith('s1', 'wsw_test', 'reject');
    expect(utils.queryByTestId('chat:steps-pending-reject:wsw_test')).toBeNull();
    expect(within(utils.getByTestId('v9-toast')).getByText('已取消')).toBeTruthy();
  });

  it('数据源没有该方法时给出明确提示，不发请求', async () => {
    const utils = await renderWithSource(pendingSource());
    await act(async () => {
      await Promise.resolve();
    });

    await act(async () => {
      fireEvent.press(utils.getByTestId('chat:steps-pending-confirm:wsw_test'));
      await Promise.resolve();
    });

    expect(within(utils.getByTestId('v9-toast')).getByText('当前数据源不支持确认操作')).toBeTruthy();
  });

  it('不传回调时步骤行不渲染按钮（纯展示场景零回归）', async () => {
    const utils = await render(
      <V9Provider>
        <AgentStepsList
          steps={[
            {
              name: 'workspace_write',
              ok: false,
              summary: '',
              pendingConfirmation: { id: 'wsw_x', path: 'a.md', mode: 'create', bytes: 1 },
            },
          ]}
          listTestID="plain-list"
          stepTestID={(index) => `plain-step:${index}`}
        />
      </V9Provider>
    );

    expect(utils.getByTestId('plain-step:0')).toBeTruthy();
    expect(utils.queryByTestId('chat:steps-pending-confirm:wsw_x')).toBeNull();
    expect(utils.queryByTestId('chat:steps-pending-reject:wsw_x')).toBeNull();
  });
});
