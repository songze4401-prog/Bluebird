/**
 * v9 聊天「长文档」链路测试：上传 → chip 解析状态 → 发送等待 → 失败回退。
 *
 * expo-document-picker / expo-file-system/legacy 为文件内替身；
 * chatSource 注入 mock，验证「解析中占位 → 就绪后自动发出带 fileIds」
 * 「失败仍按可用内容发送并提示」「无 getDocumentStatus 老数据源不轮询」。
 */
import React from 'react';
import { Animated } from 'react-native';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';

import { ChatScreen } from '../../app/v9/screens/ChatScreen';
import { V9Toast } from '../../app/v9/components/primitives/Toast';
import { V9Provider } from '../../app/v9/V9Provider';
import type { V9ChatSource, V9DocumentView } from '../../app/v9/backend/types';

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

import * as DocumentPicker from 'expo-document-picker';
import { readAsStringAsync } from 'expo-file-system/legacy';

const FILE_ASSET = {
  uri: 'file:///tmp/report.pdf',
  mimeType: 'application/pdf',
  name: 'report.pdf',
  size: 2048,
};

function makeChatSource(overrides: Partial<V9ChatSource> = {}): V9ChatSource {
  return {
    loadHistory: jest.fn().mockResolvedValue([]),
    loadHistoryPage: jest.fn().mockResolvedValue({ messages: [], hasMore: false, nextCursor: null }),
    uploadImage: jest.fn().mockResolvedValue('img-1'),
    send: jest.fn().mockResolvedValue({ id: 'm-live-1', text: '好的' }),
    newSession: jest.fn().mockResolvedValue('s-live'),
    latestSessionId: jest.fn().mockResolvedValue(null),
    ...overrides,
  };
}

function wrap(node: React.ReactNode) {
  return render(<V9Provider>{node}<V9Toast /></V9Provider>);
}

type RenderedUtils = Awaited<ReturnType<typeof wrap>>;

async function pickFile(utils: RenderedUtils) {
  await fireEvent.press(utils.getByTestId('chat:attach-button'));
  await fireEvent.press(utils.getByTestId('chat:attach-action:file'));
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.spyOn(Animated, 'timing').mockImplementation(() => ({
    start: (callback?: (result: { finished: boolean }) => void) => callback?.({ finished: true }),
    stop: () => undefined,
    reset: () => undefined,
  }) as ReturnType<typeof Animated.timing>);
  (DocumentPicker.getDocumentAsync as unknown as jest.Mock).mockResolvedValue({
    canceled: false,
    assets: [FILE_ASSET],
  });
  (readAsStringAsync as unknown as jest.Mock).mockResolvedValue('aGVsbG8=');
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

describe('长文档发送等待', () => {
  it('解析中发送：出现占位气泡，就绪后自动发出并带 fileIds', async () => {
    const ready: V9DocumentView = {
      fileId: 'f-1',
      status: 'ready',
      stage: 'done',
      progress: 100,
      pages: 42,
      chars: 1000,
      chunkCount: 96,
      outline: [],
      error: null,
    };
    const chatSource = makeChatSource({
      uploadFile: jest.fn().mockResolvedValue({
        id: 'f-1',
        document: { fileId: 'f-1', status: 'parsing', stage: 'extract', progress: 10 },
      }),
      getDocumentStatus: jest
        .fn()
        .mockResolvedValueOnce({ fileId: 'f-1', status: 'parsing', stage: 'extract', progress: 10 })
        .mockResolvedValue(ready),
    });
    const utils = await wrap(<ChatScreen chatSource={chatSource} />);

    await pickFile(utils);
    await waitFor(() => expect(chatSource.uploadFile).toHaveBeenCalled());

    // chip 显示解析中状态点（按附件实际 id，取第一个匹配）
    await waitFor(() => expect(utils.getAllByTestId(/chat:doc-status:/).length).toBe(1));

    await fireEvent.press(utils.getByTestId('chat:send-button'));
    await waitFor(() => expect(utils.getByText(/正在解析文档/)).toBeTruthy());
    expect(chatSource.send).not.toHaveBeenCalled();

    // 推进定时器触发下一轮轮询：getDocumentStatus 返回 ready → 自动发出
    await act(async () => { jest.advanceTimersByTime(500); });

    await waitFor(() => expect(chatSource.send).toHaveBeenCalledTimes(1));
    const sendCall = (chatSource.send as jest.Mock).mock.calls[0];
    expect(sendCall[6].fileIds).toEqual(['f-1']);
    await waitFor(() => expect(utils.queryByText(/正在解析文档/)).toBeNull());
  });

  it('解析失败：仍按可用内容发送并提示', async () => {
    const chatSource = makeChatSource({
      uploadFile: jest.fn().mockResolvedValue({
        id: 'f-2',
        document: { fileId: 'f-2', status: 'parsing' },
      }),
      getDocumentStatus: jest.fn().mockResolvedValue({
        fileId: 'f-2',
        status: 'failed',
        error: 'doc_no_text',
      }),
    });
    const utils = await wrap(<ChatScreen chatSource={chatSource} />);

    await pickFile(utils);
    await waitFor(() => expect(chatSource.uploadFile).toHaveBeenCalled());
    await fireEvent.press(utils.getByTestId('chat:send-button'));

    await act(async () => { jest.advanceTimersByTime(600); });

    await waitFor(() => expect(chatSource.send).toHaveBeenCalledTimes(1));
    expect((chatSource.send as jest.Mock).mock.calls[0][6].fileIds).toEqual(['f-2']);
    // 失败提示 toast
    await waitFor(() => expect(utils.getByText(/部分文档未解析完成/)).toBeTruthy());
  });

  it('上传即 ready：不等待，直接发送', async () => {
    const chatSource = makeChatSource({
      uploadFile: jest.fn().mockResolvedValue({
        id: 'f-3',
        document: { fileId: 'f-3', status: 'ready', pages: 5, chunkCount: 2 },
      }),
      getDocumentStatus: jest.fn(),
    });
    const utils = await wrap(<ChatScreen chatSource={chatSource} />);

    await pickFile(utils);
    await waitFor(() => expect(chatSource.uploadFile).toHaveBeenCalled());
    await fireEvent.press(utils.getByTestId('chat:send-button'));

    await waitFor(() => expect(chatSource.send).toHaveBeenCalledTimes(1));
    expect((chatSource.send as jest.Mock).mock.calls[0][6].fileIds).toEqual(['f-3']);
    // ready 时不轮询
    expect(chatSource.getDocumentStatus).not.toHaveBeenCalled();
  });

  it('无 getDocumentStatus 老数据源：上传后不轮询，发送正常', async () => {
    const chatSource = makeChatSource({
      uploadFile: jest.fn().mockResolvedValue({ id: 'f-4' }),
    });
    const utils = await wrap(<ChatScreen chatSource={chatSource} />);

    await pickFile(utils);
    await waitFor(() => expect(chatSource.uploadFile).toHaveBeenCalled());
    await fireEvent.press(utils.getByTestId('chat:send-button'));

    await waitFor(() => expect(chatSource.send).toHaveBeenCalledTimes(1));
    expect((chatSource.send as jest.Mock).mock.calls[0][6].fileIds).toEqual(['f-4']);
  });
});

it('等待文档时新建会话，旧附件不能自动发往新会话', async () => {
  let finish!: () => void;
  const source = makeChatSource({
    uploadFile: jest.fn().mockResolvedValue({ id: 'f-1', document: { status: 'parsing' } }),
    getDocumentStatus: jest.fn().mockImplementation(() => new Promise(resolve => {
      finish = () => resolve({ fileId: 'f-1', status: 'ready' });
    })),
  });
  const u = await wrap(<ChatScreen chatSource={source} />);
  await pickFile(u);
  await fireEvent.press(u.getByTestId('chat:send-button'));
  expect(u.getByText(/正在解析文档/)).toBeTruthy();
  await fireEvent.press(u.getByTestId('chat:new-chat-button'));
  await act(async () => { finish(); });
  expect(source.newSession).toHaveBeenCalled();
  expect(source.send).not.toHaveBeenCalled();
});
