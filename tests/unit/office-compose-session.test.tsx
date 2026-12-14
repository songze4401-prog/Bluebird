/// <reference types="jest" />
/**
 * 阶段 5C 二次验收 P1-2：创建任务返回后的消息归属。
 *
 * 旧实现 await createTask() 后直接 setMessages：创建期间切换会话（A→B、A→B→A）
 * 或页面卸载时，迟到结果会被写进当前会话的聊天流/交付列表。
 * 现在提交前固化「会话 id + generation」，返回后逐项校验；不匹配就只保留服务端
 * 已执行的任务，不改动任何 UI。
 */
import React from 'react';
import { Animated } from 'react-native';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';

import { ChatScreen } from '../../app/v9/screens/ChatScreen';
import { V9Toast } from '../../app/v9/components/primitives/Toast';
import { V9Provider } from '../../app/v9/V9Provider';
import type {
  V9ChatSource,
  V9HistorySource,
  V9OfficeSource,
  V9OfficeTaskCreated,
} from '../../app/v9/backend/types';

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

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const CREATED: V9OfficeTaskCreated = {
  taskId: 'task-1',
  parentMessageId: 'office-1',
  parentMessage: {
    id: 'office-1',
    content: '制作文件：整理这次讨论的要点\n交付文件：文档.md、表格.csv',
    createdAt: '2026-12-14T10:00:00.000Z',
  },
};

function makeChatSource() {
  return {
    loadHistory: jest.fn().mockResolvedValue([]),
    loadHistoryPage: jest.fn().mockResolvedValue({
      messages: [],
      hasMore: false,
      nextCursor: null,
    }),
    uploadImage: jest.fn(),
    send: jest.fn(),
    newSession: jest.fn().mockResolvedValue('A'),
    latestSessionId: jest.fn().mockResolvedValue('A'),
  } as unknown as V9ChatSource;
}

function makeHistorySource(): V9HistorySource {
  return {
    list: jest.fn().mockResolvedValue([
      {
        id: 'today',
        label: '今天',
        items: [
          { id: 'A', title: '会话 A' },
          { id: 'B', title: '会话 B' },
        ],
      },
    ]),
    delete: jest.fn().mockResolvedValue(undefined),
  } as unknown as V9HistorySource;
}

function makeOfficeSource(createTask: jest.Mock) {
  const listSessionDeliveries = jest.fn().mockResolvedValue({
    deliveries: [],
    nextCursor: null,
  });
  const source = {
    isEnabled: jest.fn().mockResolvedValue(true),
    listSessionDeliveries,
    listForTask: jest.fn().mockResolvedValue(null),
    preview: jest.fn(),
    download: jest.fn(),
    saveToWorkspace: jest.fn(),
    subscribeTaskEvents: jest.fn().mockResolvedValue(undefined),
    createTask,
  } as unknown as V9OfficeSource;
  return { source, listSessionDeliveries };
}

async function renderChat(
  chatSource: V9ChatSource,
  historySource: V9HistorySource,
  officeSource: V9OfficeSource
) {
  return render(
    <V9Provider>
      <ChatScreen
        chatSource={chatSource}
        historySource={historySource}
        officeSource={officeSource}
      />
      <V9Toast />
    </V9Provider>
  );
}

type Utils = Awaited<ReturnType<typeof renderChat>>;

async function startCompose(utils: Utils, createTask: jest.Mock) {
  await fireEvent.press(utils.getByTestId('chat:attach-button'));
  await fireEvent.press(utils.getByTestId('chat:attach-action:office'));
  await fireEvent.changeText(utils.getByTestId('office:compose-goal'), '整理这次讨论的要点');
  // RNTL 14 的 fireEvent 会 await 事件处理器：createTask 故意挂起，
  // 这里不等待 press 完成，先拿到「提交中」的 Promise，稍后随任务一起收尾。
  const pendingSubmit = fireEvent.press(utils.getByTestId('office:compose-submit'));
  // 提交处理器会 await createTask：先等它真正发起请求，再把「提交中」的 Promise
  // 交给调用方（async 函数不能直接返回 thenable，否则外层 await 会被一起挂住）。
  await waitFor(() => expect(createTask).toHaveBeenCalledTimes(1));
  return { pendingSubmit };
}

async function switchSession(utils: Utils, sessionId: string) {
  await fireEvent.press(utils.getByTestId('chat:history-button'));
  await waitFor(() => expect(utils.getByTestId(`chat:history-item:${sessionId}`)).toBeTruthy());
  await fireEvent.press(utils.getByTestId(`chat:history-item:${sessionId}`));
}

describe('创建任务期间切换会话（ChatScreen.submitOfficeCompose）', () => {
  beforeEach(() => {
    jest.useFakeTimers();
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
    jest.runOnlyPendingTimers();
    jest.useRealTimers();
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  it('A→B：迟到的创建结果不写进 B 的聊天流与交付列表', async () => {
    const created = deferred<V9OfficeTaskCreated>();
    const createTask = jest.fn(() => created.promise);
    const chatSource = makeChatSource();
    const { source: officeSource, listSessionDeliveries } = makeOfficeSource(createTask);

    const utils = await renderChat(chatSource, makeHistorySource(), officeSource);
    const { pendingSubmit } = await startCompose(utils, createTask);

    await switchSession(utils, 'B');
    await waitFor(() =>
      expect(listSessionDeliveries).toHaveBeenCalledWith('B', expect.anything())
    );
    const callsBeforeResolve = listSessionDeliveries.mock.calls.length;

    created.resolve(CREATED);
    await act(async () => {
      await Promise.resolve();
    });

    // 原消息属于 A：不得出现在 B 的对话里
    await waitFor(() => expect(utils.queryByText(/制作文件：/)).toBeNull());
    // 也不得为 B 再触发一次交付刷新（归属过期后直接结束）
    expect(listSessionDeliveries.mock.calls.length).toBe(callsBeforeResolve);
    await pendingSubmit;
    await utils.unmount();
  });

  it('A→B→A：即使回到同名会话，第一次 A 的迟到结果仍被代次拒绝', async () => {
    const created = deferred<V9OfficeTaskCreated>();
    const createTask = jest.fn(() => created.promise);
    const chatSource = makeChatSource();
    const { source: officeSource } = makeOfficeSource(createTask);

    const utils = await renderChat(chatSource, makeHistorySource(), officeSource);
    const { pendingSubmit } = await startCompose(utils, createTask);

    await switchSession(utils, 'B');
    await switchSession(utils, 'A');
    await waitFor(() =>
      expect(chatSource.loadHistoryPage).toHaveBeenCalledWith('A')
    );

    created.resolve(CREATED);
    await act(async () => {
      await Promise.resolve();
    });

    // 会话 id 相同但代次已变：不得写入
    await waitFor(() => expect(utils.queryByText(/制作文件：/)).toBeNull());
    await pendingSubmit;
    await utils.unmount();
  });

  it('页面卸载：迟到的创建结果不报错、不更新已卸载的界面', async () => {
    const created = deferred<V9OfficeTaskCreated>();
    const createTask = jest.fn(() => created.promise);
    const chatSource = makeChatSource();
    const { source: officeSource } = makeOfficeSource(createTask);

    const utils = await renderChat(chatSource, makeHistorySource(), officeSource);
    const { pendingSubmit } = await startCompose(utils, createTask);
    await utils.unmount();

    created.resolve(CREATED);
    await act(async () => {
      await Promise.resolve();
    });
    await pendingSubmit;
    // 没有抛错即通过；卸载后的 setState 不会产生可见副作用。
    expect(createTask).toHaveBeenCalledTimes(1);
  });
});
