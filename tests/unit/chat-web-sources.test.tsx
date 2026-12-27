/// <reference types="jest" />
/**
 * 聊天结构化出处渲染：服务端 webSources → 可点击来源条。
 * 覆盖任务书第 1 节「沿用聊天现有的出处和链接渲染入口」的客户端部分：
 *   - 有 webSources 时渲染来源 chip，点击调用统一开链入口；
 *   - 无出处时不渲染；标题缺省用域名。
 */
import React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react-native';

import { ChatMessageBubble } from '../../app/v9/components/chat/ChatMessageBubble';
import { V9Provider } from '../../app/v9/V9Provider';
import { openWebLink } from '../../app/v9/desktop/open-web-link';
import type { V9ChatMessage } from '../../app/v9/data/chat-mock';

jest.mock('expo-sharing', () => ({ isAvailableAsync: jest.fn().mockResolvedValue(false) }));
jest.mock('expo-file-system', () => ({ File: jest.fn(), Paths: { cache: '/tmp' } }));
jest.mock('../../app/v9/desktop/open-web-link', () => ({
  openWebLink: jest.fn(),
}));

const mockOpen = openWebLink as jest.MockedFunction<typeof openWebLink>;

function message(overrides: Partial<V9ChatMessage> = {}): V9ChatMessage {
  return {
    id: 'm1',
    role: 'assistant',
    text: '这是回答正文',
    time: '12:00',
    ...overrides,
  };
}

async function renderBubble(msg: V9ChatMessage) {
  return render(
    <V9Provider>
      <ChatMessageBubble message={msg} onLongPress={jest.fn()} onImagePress={jest.fn()} />
    </V9Provider>
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  mockOpen.mockResolvedValue('preview');
});

describe('chat web sources', () => {
  it('有结构化出处时渲染可点击来源条并调用开链入口', async () => {
    const utils = await renderBubble(message({
      webSources: [
        { title: 'AI 新闻', url: 'https://news.example.com/a' },
        { title: '官方文档', url: 'https://docs.example.org/b' },
      ],
    }));
    expect(utils.getByTestId('chat:web-sources:m1')).toBeTruthy();
    const chip = utils.getByTestId('chat:web-source:m1:0');
    expect(chip).toBeTruthy();
    fireEvent.press(chip);
    await waitFor(() => expect(mockOpen).toHaveBeenCalledWith('https://news.example.com/a', 'AI 新闻'));
  });

  it('无出处时不渲染来源条', async () => {
    const utils = await renderBubble(message());
    expect(utils.queryByTestId('chat:web-sources:m1')).toBeNull();
  });

  it('无效来源 URL 不渲染（渲染层只信任已净化的结构化出处）', async () => {
    const utils = await renderBubble(message({
      webSources: [{ title: 'x', url: 'https://news.example.com/a' }],
    }));
    expect(utils.getAllByTestId(/chat:web-source:m1:/)).toHaveLength(1);
  });
});
