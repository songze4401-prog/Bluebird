/// <reference types="jest" />

import React from 'react';
import { Animated, StyleSheet } from 'react-native';
import { act, fireEvent, render } from '@testing-library/react-native';

import { parseChatReply } from '../../app/v9/backend/chat-reply';
import { toHistoryPage } from '../../lib/adapters/chat';
import type { V9ChatSource } from '../../app/v9/backend/types';
import { ChatScreen } from '../../app/v9/screens/ChatScreen';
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

describe('AI 主动发表情包链路', () => {
  it('parseChatReply 透传服务端 assistantAttachments，并过滤非法条目', () => {
    const parsed = parseChatReply({
      reply: '给你挑了一张。',
      assistantMessageId: 'm-a',
      assistantAttachments: [
        { id: 'sticker-1', kind: 'sticker', mime: 'image/jpeg', name: '85533.jpg' },
        { id: '', kind: 'sticker' },
        { kind: 'sticker' },
      ],
    });

    expect(parsed.attachments).toEqual([
      { id: 'sticker-1', kind: 'sticker', mime: 'image/jpeg', name: '85533.jpg' },
    ]);
  });

  it('没有附件字段时不产出 attachments（老服务端零变化）', () => {
    const parsed = parseChatReply({ reply: '普通回复', assistantMessageId: 'm-b' });
    expect(parsed.attachments).toBeUndefined();
    expect(parsed.images).toBeUndefined();
  });

  it('toHistoryPage 把表情包附件映射为可渲染图片，已删除的贴图跳过', () => {
    const page = toHistoryPage({
      history: [
        {
          id: 'm-assistant-1',
          role: 'assistant',
          content: '给你挑了一张。',
          createdAt: new Date().toISOString(),
          attachments: [
            { id: 'sticker-live', kind: 'sticker', mime: 'image/jpeg', name: 'live.jpg' },
            { id: 'sticker-gone', kind: 'sticker', mime: 'image/jpeg', name: 'gone.jpg', expired: true },
          ],
        },
        {
          id: 'm-user-1',
          role: 'user',
          content: '收到了',
          createdAt: new Date().toISOString(),
          // 普通图片走 /uploads/image（需要 Header 鉴权），不应拼成可渲染地址
          attachments: [{ id: 'img-1', kind: 'image', mime: 'image/jpeg' }],
        },
      ],
    });

    expect(page.messages).toHaveLength(2);
    expect(page.messages[0].images).toHaveLength(1);
    expect(page.messages[0].images?.[0].source).toEqual(
      expect.objectContaining({
        uri: expect.stringContaining('/sticker-repo/sticker-live/image'),
      })
    );
    expect(page.messages[0].images?.[0].name).toBe('live.jpg');
    // 标记为表情包：气泡按小尺寸 contain 展示，不套竖屏大图规格。
    expect(page.messages[0].images?.[0].kind).toBe('sticker');
    expect(page.messages[1].images).toBeUndefined();
  });

  it('真实回复里的表情包渲染成图片气泡', async () => {
    const source = {
      latestSessionId: jest.fn().mockResolvedValue('s1'),
      loadHistoryPage: jest
        .fn()
        .mockResolvedValue({ messages: [], hasMore: false, nextCursor: null }),
      send: jest.fn().mockResolvedValue({
        id: 'm-a-1',
        text: '给你挑了一张。',
        persisted: true,
        images: [
          {
            uri: 'http://127.0.0.1:3000/sticker-repo/sticker-1/image?token=t',
            name: '85533.jpg',
          },
        ],
      }),
    } as unknown as V9ChatSource;

    const utils = await render(
      <V9Provider>
        <ChatScreen chatSource={source} />
        <V9Toast />
      </V9Provider>
    );
    // 等 latestSessionId + 首屏历史加载落定
    await act(async () => {
      await Promise.resolve();
    });

    await fireEvent.changeText(utils.getByTestId('chat:input'), '发个表情包');
    await fireEvent.press(utils.getByTestId('chat:send-button'));
    await act(async () => {
      await Promise.resolve();
    });

    expect(utils.getByText('给你挑了一张。')).toBeTruthy();
    const rendered = utils.getByTestId('chat:sent-image:m-a-1:0');
    expect(rendered).toBeTruthy();
    // 表情包用小尺寸正方形展示；之前套用竖屏大图（188 × 9:16）导致过大。
    expect(StyleSheet.flatten(rendered.props.style)).toMatchObject({
      width: 132,
      height: 132,
    });
  });

  it('贴图加载失败（文件已删除 410）时不留下空白图片框', async () => {
    const source = {
      latestSessionId: jest.fn().mockResolvedValue('s1'),
      loadHistoryPage: jest
        .fn()
        .mockResolvedValue({ messages: [], hasMore: false, nextCursor: null }),
      send: jest.fn().mockResolvedValue({
        id: 'm-a-2',
        text: '这张可能失效了。',
        persisted: true,
        images: [
          {
            uri: 'http://127.0.0.1:3000/sticker-repo/sticker-gone/image?token=t',
            name: 'gone.jpg',
          },
        ],
      }),
    } as unknown as V9ChatSource;

    const utils = await render(
      <V9Provider>
        <ChatScreen chatSource={source} />
        <V9Toast />
      </V9Provider>
    );
    await act(async () => {
      await Promise.resolve();
    });

    await fireEvent.changeText(utils.getByTestId('chat:input'), '再来一张');
    await fireEvent.press(utils.getByTestId('chat:send-button'));
    await act(async () => {
      await Promise.resolve();
    });

    const image = utils.getByTestId('chat:image-inner:m-a-2:0');
    await fireEvent(image, 'error');

    // 加载失败后整块移除，避免留一个空白大框。
    expect(utils.queryByTestId('chat:sent-image:m-a-2:0')).toBeNull();
    expect(utils.getByText('这张可能失效了。')).toBeTruthy();
  });
});
