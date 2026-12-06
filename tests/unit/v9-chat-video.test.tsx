/**
 * v9 聊天「相册」入口 + 视频发送链路测试。
 *
 * expo-image-picker / expo-file-system/legacy 均为文件内替身；
 * chatSource 注入 mock，验证「选视频 → 裸流上传 → 发送 → 轮询 → 摘要气泡」
 * 与「任务失败 → 失败气泡」「无 uploadVideo 数据源保持 mock 行为」。
 * 轮询间隔 5s，用 fake timers 推进。
 */
import React from 'react';
import { Animated } from 'react-native';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';

import { ChatScreen } from '../../app/v9/screens/ChatScreen';
import { V9Toast } from '../../app/v9/components/primitives/Toast';
import { V9Provider } from '../../app/v9/V9Provider';
import type { V9ChatSource } from '../../app/v9/backend/types';

jest.mock('react-native-safe-area-context', () =>
  jest.requireActual('react-native-safe-area-context/jest/mock').default
);

jest.mock('expo-image-picker', () => ({
  requestMediaLibraryPermissionsAsync: jest.fn(),
  requestCameraPermissionsAsync: jest.fn(),
  launchImageLibraryAsync: jest.fn(),
  launchCameraAsync: jest.fn(),
}));

jest.mock('expo-file-system/legacy', () => ({
  readAsStringAsync: jest.fn(),
  uploadAsync: jest.fn(),
  FileSystemUploadType: { BINARY_CONTENT: 'binary-content' },
}));

import * as ImagePicker from 'expo-image-picker';

const VIDEO_ASSET = {
  type: 'video',
  uri: 'file:///tmp/clip.mp4',
  mimeType: 'video/mp4',
  fileName: 'clip.mp4',
  duration: 5000,
  fileSize: 1024,
  width: 1920,
  height: 1080,
  assets: undefined,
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

async function openSheetAndPickVideo(utils: RenderedUtils) {
  await fireEvent.press(utils.getByTestId('chat:attach-button'));
  await fireEvent.press(utils.getByTestId('chat:attach-action:image'));
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.spyOn(Animated, 'timing').mockImplementation(() => ({
    start: (callback?: (result: { finished: boolean }) => void) => callback?.({ finished: true }),
    stop: () => undefined,
    reset: () => undefined,
  }) as ReturnType<typeof Animated.timing>);
  (ImagePicker.requestMediaLibraryPermissionsAsync as unknown as jest.Mock).mockResolvedValue({ granted: true });
  (ImagePicker.launchImageLibraryAsync as unknown as jest.Mock).mockResolvedValue({
    canceled: false,
    assets: [VIDEO_ASSET],
  });
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  jest.clearAllMocks();
});

describe('相册入口', () => {
  it('加号面板显示「相册」入口，不再有「图片」字样', async () => {
    const chatSource = makeChatSource();
    const utils = await wrap(<ChatScreen chatSource={chatSource} />);
    await fireEvent.press(utils.getByTestId('chat:attach-button'));
    expect(utils.getByTestId('chat:attachment-sheet')).toBeTruthy();
    expect(utils.getByText('相册')).toBeTruthy();
    expect(utils.queryByText('图片')).toBeNull();
  });
});

describe('视频发送与自动分析', () => {
  it('选视频 → uploadVideo → 发送 → 轮询 done → 摘要气泡', async () => {
    const chatSource = makeChatSource({
      uploadVideo: jest.fn().mockResolvedValue('v-1'),
      getVideoJob: jest
        .fn()
        .mockResolvedValueOnce({ id: 'v-1', status: 'analyzing', stage: 'analyzing' })
        .mockResolvedValue({ id: 'v-1', status: 'done', error: null }),
      getVideoTimeline: jest.fn().mockResolvedValue({
        timeline: [
          { start: 2, end: 8, text: '门被推开' },
          { start: 12, end: 20, text: '人物走进房间' },
        ],
        partial: false,
      }),
    });
    const utils = await wrap(<ChatScreen chatSource={chatSource} />);

    await openSheetAndPickVideo(utils);
    await waitFor(() => expect(chatSource.uploadVideo).toHaveBeenCalledWith('file:///tmp/clip.mp4', 'video/mp4', 'clip.mp4'));

    // 视频 chip 已带 jobId 后发送；纯视频发送没有文本，不开 /chat。
    await fireEvent.press(utils.getByTestId('chat:send-button'));
    await waitFor(() => expect(utils.getByText(/画面分析中/)).toBeTruthy());
    expect(chatSource.send).not.toHaveBeenCalled();
    expect(utils.getByText('clip.mp4')).toBeTruthy();

    // 推进 5s 触发第一轮轮询：第一轮 analyzing，第二轮 done → 时间线摘要。
    await act(async () => { jest.advanceTimersByTime(5_500); });
    await act(async () => { jest.advanceTimersByTime(5_500); });
    await waitFor(() => expect(utils.getByText(/「clip.mp4」的画面分析/)).toBeTruthy());
    expect(utils.getByText(/\[00:02-00:08\] 门被推开/)).toBeTruthy();
    expect(utils.getByText(/\[00:12-00:20\] 人物走进房间/)).toBeTruthy();
    expect(utils.queryByText(/画面分析中/)).toBeNull();
    expect(chatSource.getVideoTimeline).toHaveBeenCalledWith('v-1');
  });

  it('任务 failed 时输出失败气泡（ffmpeg 缺失给具体原因）', async () => {
    const chatSource = makeChatSource({
      uploadVideo: jest.fn().mockResolvedValue('v-2'),
      getVideoJob: jest.fn().mockResolvedValue({
        id: 'v-2',
        status: 'failed',
        error: { code: 'video_ffmpeg_missing', message: '未安装 ffmpeg' },
      }),
    });
    const utils = await wrap(<ChatScreen chatSource={chatSource} />);

    await openSheetAndPickVideo(utils);
    await waitFor(() => expect(chatSource.uploadVideo).toHaveBeenCalled());
    await fireEvent.press(utils.getByTestId('chat:send-button'));
    await waitFor(() => expect(utils.getByText(/画面分析中/)).toBeTruthy());

    await act(async () => { jest.advanceTimersByTime(5_500); });
    await waitFor(() => expect(utils.getByText('视频分析失败：服务器缺少 ffmpeg，无法解析视频画面。')).toBeTruthy());
    // 失败路径不取时间线（该数据源未提供 getVideoTimeline 也不得崩溃）。
    expect((chatSource.getVideoTimeline as jest.Mock | undefined)?.mock?.calls?.length ?? 0).toBe(0);
    // 纯视频失败没有文字，不该把消息交给 /chat。
    expect(chatSource.send).not.toHaveBeenCalled();
  });

  it('带文字的视频：先等画面分析完成，再把文字连同分析结果交给模型', async () => {
    const chatSource = makeChatSource({
      uploadVideo: jest.fn().mockResolvedValue('v-3'),
      getVideoJob: jest.fn().mockResolvedValue({ id: 'v-3', status: 'done', error: null }),
      getVideoTimeline: jest.fn().mockResolvedValue({
        timeline: [{ start: 2, end: 8, text: '门被推开' }],
        partial: false,
      }),
      send: jest.fn().mockResolvedValue({ id: 'm-live-3', text: '基于视频的回答' }),
    });
    const utils = await wrap(<ChatScreen chatSource={chatSource} />);

    await openSheetAndPickVideo(utils);
    await waitFor(() => expect(chatSource.uploadVideo).toHaveBeenCalled());
    await fireEvent.changeText(utils.getByTestId('chat:input'), '测试');
    await fireEvent.press(utils.getByTestId('chat:send-button'));

    // 分析结束前不调 /chat（不再出现「先回复、后解析」的分离时序）。
    expect(chatSource.send).not.toHaveBeenCalled();
    await act(async () => { jest.advanceTimersByTime(5_500); });

    await waitFor(() => expect(chatSource.send).toHaveBeenCalledTimes(1));
    const sentText = (chatSource.send as jest.Mock).mock.calls[0][1] as string;
    expect(sentText).toContain('测试');
    expect(sentText).toContain('[视频画面分析 · clip.mp4]');
    expect(sentText).toContain('门被推开');
    await waitFor(() => expect(utils.getByText('基于视频的回答')).toBeTruthy());
  });
});

describe('无 uploadVideo 的数据源', () => {
  it('保持 mock 演示行为：视频 chip 入列，不调上传接口', async () => {
    const chatSource = makeChatSource();
    const utils = await wrap(<ChatScreen chatSource={chatSource} />);

    await openSheetAndPickVideo(utils);
    await waitFor(() => expect(utils.getByText('已添加')).toBeTruthy());
    // composer 里的视频 chip 只有图标；名字随发送后的用户气泡出现。
    expect(chatSource.uploadVideo).toBeUndefined();

    await fireEvent.press(utils.getByTestId('chat:send-button'));
    // 数据源缺 uploadVideo/getVideoJob：没有分析链路，视频只随用户气泡展示，
    // 不出「分析中」占位也不调任何视频接口。
    await waitFor(() => expect(utils.getByText('clip.mp4')).toBeTruthy());
    expect(utils.queryByText(/画面分析中/)).toBeNull();
  });
});
