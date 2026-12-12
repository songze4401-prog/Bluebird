/**
 * v9 聊天「文件」入口 + 真实上传链路测试。
 *
 * expo-document-picker / expo-file-system/legacy 均为文件内替身；
 * chatSource 注入 mock，验证「选文件 → base64 上传 → 随消息带 fileIds →
 * 气泡展示文件名/大小」，以及大小上限拦截与老数据源的 mock 回退。
 */
import React from 'react';
import { Animated } from 'react-native';
import { fireEvent, render, waitFor } from '@testing-library/react-native';

import { ChatScreen } from '../../app/v9/screens/ChatScreen';
import { V9Toast } from '../../app/v9/components/primitives/Toast';
import { V9Provider } from '../../app/v9/V9Provider';
import type { V9ChatSource } from '../../app/v9/backend/types';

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
  uri: 'file:///tmp/notes.md',
  name: 'notes.md',
  size: 5,
  mimeType: 'text/markdown',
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

async function openSheetAndPickFile(utils: RenderedUtils) {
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

describe('文件入口', () => {
  it('选中文件后先上传，再把服务端 id 随消息发给模型，气泡展示文件名与大小', async () => {
    const chatSource = makeChatSource({
      uploadFile: jest.fn().mockResolvedValue({ id: 'f-1' }),
      send: jest.fn().mockResolvedValue({ id: 'm-live-1', text: '收到' }),
    });
    const utils = await wrap(<ChatScreen chatSource={chatSource} />);

    await openSheetAndPickFile(utils);

    // 选择器给的是本地路径，上传前转成 base64 dataURL，文件名与 MIME 原样带上。
    await waitFor(() =>
      expect(chatSource.uploadFile).toHaveBeenCalledWith('data:text/markdown;base64,aGVsbG8=', 'notes.md')
    );
    expect(utils.getByTestId('chat:pending-attachment:0')).toBeTruthy();

    await fireEvent.changeText(utils.getByTestId('chat:input'), '总结一下');
    await fireEvent.press(utils.getByTestId('chat:send-button'));

    await waitFor(() => expect(chatSource.send).toHaveBeenCalledTimes(1));
    const sendCall = (chatSource.send as jest.Mock).mock.calls[0];
    expect(sendCall[1]).toBe('总结一下');
    // 第 7 个参数是 options：文件只走 fileIds，不混进 attachmentIds（图片专用）。
    expect(sendCall[6].fileIds).toEqual(['f-1']);
    expect(sendCall[2]).toEqual([]);

    // 发送后待发 chip 清空，用户气泡里出现文件卡片。
    await waitFor(() => expect(utils.getByText('notes.md')).toBeTruthy());
    expect(utils.getByText('5B')).toBeTruthy();
    expect(utils.queryByTestId('chat:pending-attachment:0')).toBeNull();
    await waitFor(() => expect(utils.getByText('收到')).toBeTruthy());
  });

  it('超过 10MB 的文件直接跳过：不读文件、不调上传接口', async () => {
    const chatSource = makeChatSource({ uploadFile: jest.fn() });
    (DocumentPicker.getDocumentAsync as unknown as jest.Mock).mockResolvedValue({
      canceled: false,
      assets: [{ ...FILE_ASSET, size: 11 * 1024 * 1024 }],
    });
    const utils = await wrap(<ChatScreen chatSource={chatSource} />);

    await openSheetAndPickFile(utils);

    await waitFor(() => expect(utils.getByText('文件超过 10MB')).toBeTruthy());
    expect(readAsStringAsync).not.toHaveBeenCalled();
    expect(chatSource.uploadFile).not.toHaveBeenCalled();
    expect(utils.queryByTestId('chat:pending-attachment:0')).toBeNull();
  });

  it('上传失败时提示，不留下假 chip', async () => {
    const chatSource = makeChatSource({
      uploadFile: jest.fn().mockRejectedValue(new Error('boom')),
    });
    const utils = await wrap(<ChatScreen chatSource={chatSource} />);

    await openSheetAndPickFile(utils);

    await waitFor(() => expect(utils.getByText('文件上传失败')).toBeTruthy());
    expect(utils.queryByTestId('chat:pending-attachment:0')).toBeNull();
  });
});

describe('没有 uploadFile 的数据源', () => {
  it('保持 mock 演示行为：只加本地 chip，不调选择器', async () => {
    const chatSource = makeChatSource();
    const utils = await wrap(<ChatScreen chatSource={chatSource} />);

    await openSheetAndPickFile(utils);

    await waitFor(() => expect(utils.getByText('已添加')).toBeTruthy());
    expect(DocumentPicker.getDocumentAsync).not.toHaveBeenCalled();
    expect(utils.getByTestId('chat:pending-attachment:0')).toBeTruthy();
  });
});
