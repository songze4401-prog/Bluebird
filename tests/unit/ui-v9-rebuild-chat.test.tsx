/// <reference types="jest" />

import React from 'react';
import { Animated, Pressable, StyleSheet, Text } from 'react-native';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';

import type { V9ChatSource } from '../../app/v9/backend/types';
import { ApiError } from '../../app/v9/backend/errors';
import { ChatScreen } from '../../app/v9/screens/ChatScreen';
import { V9Toast } from '../../app/v9/components/primitives/Toast';
import { V9Provider } from '../../app/v9/V9Provider';

jest.mock('react-native-safe-area-context', () =>
  jest.requireActual('react-native-safe-area-context/jest/mock').default
);

async function renderChat() {
  return render(
    <V9Provider>
      <ChatScreen />
      <V9Toast />
    </V9Provider>
  );
}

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

describe('v9 聊天主页面', () => {
  it('默认渲染头部、10 条消息、工具标签和输入区', async () => {
    const utils = await renderChat();

    expect(utils.getByTestId('chat:header')).toBeTruthy();
    expect(utils.getByTestId('chat:avatar')).toBeTruthy();
    expect(utils.getByTestId('chat:history-button')).toBeTruthy();
    expect(utils.getByTestId('chat:new-chat-button')).toBeTruthy();
    expect(utils.getAllByTestId(/chat:message:/)).toHaveLength(10);
    expect(utils.getByText('把这次 UI 打磨的改动整理一下。')).toBeTruthy();
    expect(utils.getByText('已核对 8 个界面区域')).toBeTruthy();
    expect(utils.getByText('已整理 3 个分组')).toBeTruthy();
    expect(utils.getByTestId('chat:input')).toBeTruthy();
    expect(utils.getByTestId('chat:send-button')).toBeTruthy();
  });

  it('历史抽屉按 280ms 同步平移，关闭动画结束后卸载', async () => {
    const utils = await renderChat();

    await fireEvent.press(utils.getByTestId('chat:history-button'));
    expect(utils.getByTestId('chat:history-drawer')).toBeTruthy();
    expect(Animated.timing).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      toValue: 1,
      duration: 280,
    }));

    await fireEvent.press(utils.getByTestId('chat:history-scrim'));
    expect(Animated.timing).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      toValue: 0,
      duration: 280,
    }));
    expect(utils.queryByTestId('chat:history-drawer')).toBeNull();
  });

  it('输入框保持 36px 起始高度并按内容增长', async () => {
    const utils = await renderChat();
    const input = utils.getByTestId('chat:input');

    expect(StyleSheet.flatten(input.props.style).height).toBe(36);
    expect(StyleSheet.flatten(utils.getByTestId('chat:composer-pill').props.style)).toMatchObject({
      height: 49,
      width: '100%',
      shadowColor: '#151715',
    });
    await fireEvent(input, 'contentSizeChange', {
      nativeEvent: { contentSize: { height: 88 } },
    });
    expect(StyleSheet.flatten(utils.getByTestId('chat:input').props.style).height).toBe(36);

    await fireEvent.changeText(utils.getByTestId('chat:input'), '测试');
    await fireEvent(utils.getByTestId('chat:input'), 'contentSizeChange', {
      nativeEvent: { contentSize: { height: 63 } },
    });
    expect(StyleSheet.flatten(utils.getByTestId('chat:input').props.style).height).toBe(79);
    expect(StyleSheet.flatten(utils.getByTestId('chat:composer-pill').props.style).height).toBe(92);
  });

  it('发送文本后先显示用户消息和发送态，再显示演示回复', async () => {
    const utils = await renderChat();

    await fireEvent.changeText(utils.getByTestId('chat:input'), '你好');
    await fireEvent.press(utils.getByTestId('chat:send-button'));

    expect(utils.getByText('你好')).toBeTruthy();
    expect(utils.getByTestId('chat:typing')).toBeTruthy();

    await act(async () => {
      jest.advanceTimersByTime(1000);
    });
    expect(utils.queryByTestId('chat:typing')).toBeNull();
  });

  it('添加图片不弹 Toast，并显示待发送图片', async () => {
    const utils = await renderChat();

    await fireEvent.press(utils.getByTestId('chat:attach-button'));
    expect(utils.getByTestId('chat:attachment-sheet')).toBeTruthy();
    await fireEvent.press(utils.getByTestId('chat:attach-action:image'));

    expect(utils.getByTestId('chat:pending-attachment:0')).toBeTruthy();
    expect(utils.queryByTestId('v9-toast')).toBeNull();
  });

  it('待发送图片可打开圆角预览，点击遮罩关闭', async () => {
    const utils = await renderChat();

    await fireEvent.press(utils.getByTestId('chat:attach-button'));
    await fireEvent.press(utils.getByTestId('chat:attach-action:image'));
    await fireEvent.press(utils.getByTestId('chat:pending-image:0'));

    expect(utils.getByTestId('chat:image-preview')).toBeTruthy();
    expect(utils.getByTestId('chat:image-preview-scrim')).toBeTruthy();
    expect(utils.queryByText('关闭')).toBeNull();

    await fireEvent.press(utils.getByTestId('chat:image-preview-scrim'));
    expect(utils.queryByTestId('chat:image-preview')).toBeNull();
  });

  it('长按用户消息打开消息操作', async () => {
    const utils = await renderChat();

    await fireEvent(utils.getByTestId('chat:message:m-user-1'), 'longPress');
    expect(utils.getByTestId('chat:message-actions')).toBeTruthy();
    expect(utils.getByText('复制文字')).toBeTruthy();
    expect(utils.getByText('撤回这条消息')).toBeTruthy();
  });

  it('新对话清空默认消息并显示问候', async () => {
    const utils = await renderChat();

    await fireEvent.press(utils.getByTestId('chat:new-chat-button'));
    expect(utils.queryByText('把这次 UI 打磨的改动整理一下。')).toBeNull();
    expect(utils.getByTestId('chat:greeting')).toBeTruthy();
  });

  it('第二个工具标签仍切换第一个详情，保留冻结缺陷', async () => {
    const utils = await renderChat();

    await fireEvent.press(utils.getByTestId('chat:tool-badge:history-groups'));
    expect(utils.getByTestId('chat:tool-detail:toolDetail')).toBeTruthy();
    expect(utils.queryByTestId('chat:tool-detail:toolDetail2')).toBeNull();
  });

  it('图片-only 发送生成图片消息和固定回复', async () => {
    const utils = await renderChat();

    await fireEvent.press(utils.getByTestId('chat:attach-button'));
    await fireEvent.press(utils.getByTestId('chat:attach-action:image'));
    await fireEvent.press(utils.getByTestId('chat:send-button'));

    expect(utils.getAllByTestId(/chat:sent-image:/).length).toBeGreaterThan(0);
    expect(utils.getByTestId('chat:typing')).toBeTruthy();

    await act(async () => {
      jest.advanceTimersByTime(1200);
    });
    expect(utils.getByText(/收到，这是一张 9:16 竖图/)).toBeTruthy();
  });

  it('附件最多 4 个，超限时面板保持打开', async () => {
    const utils = await renderChat();

    for (let index = 0; index < 4; index += 1) {
      await fireEvent.press(utils.getByTestId('chat:attach-button'));
      await fireEvent.press(utils.getByTestId('chat:attach-action:camera'));
    }
    expect(utils.getAllByTestId(/chat:pending-attachment:/)).toHaveLength(4);

    await fireEvent.press(utils.getByTestId('chat:attach-button'));
    await fireEvent.press(utils.getByTestId('chat:attach-action:camera'));
    expect(utils.getAllByTestId(/chat:pending-attachment:/)).toHaveLength(4);
    expect(utils.getByTestId('chat:attachment-sheet')).toBeTruthy();
  });

  it('停止生成会删除部分回复并恢复发送按钮', async () => {
    const utils = await renderChat();

    await fireEvent.changeText(utils.getByTestId('chat:input'), '你好');
    await fireEvent.press(utils.getByTestId('chat:send-button'));
    await act(async () => {
      jest.advanceTimersByTime(1100);
    });
    expect(utils.getByTestId('chat:send-button').props.accessibilityLabel).toBe('停止');

    await fireEvent.press(utils.getByTestId('chat:send-button'));
    expect(utils.getByTestId('chat:send-button').props.accessibilityLabel).toBe('发送');
    expect(utils.queryByText('我在。有什么要我处理的？')).toBeNull();
  });

  it('撤回用户消息不级联删除助手回复', async () => {
    const utils = await renderChat();

    await fireEvent(utils.getByTestId('chat:message:m-user-1'), 'longPress');
    await fireEvent.press(utils.getByTestId('chat:message-action:recall'));
    await fireEvent.press(utils.getByTestId('chat:recall-confirm-button'));

    expect(utils.queryByTestId('chat:message:m-user-1')).toBeNull();
    expect(utils.getByTestId('chat:message:m-assistant-1')).toBeTruthy();
  });

  it('隐藏助手回复后直接移除该消息', async () => {
    const utils = await renderChat();

    await fireEvent(utils.getByTestId('chat:message:m-assistant-3'), 'longPress');
    await fireEvent.press(utils.getByTestId('chat:message-action:hide'));
    expect(utils.queryByTestId('chat:message:m-assistant-3')).toBeNull();
  });

  it('历史按钮打开 3 组 5 条对话抽屉', async () => {
    const utils = await renderChat();

    await fireEvent.press(utils.getByTestId('chat:history-button'));
    expect(utils.getByTestId('chat:history-drawer')).toBeTruthy();
    expect(utils.getAllByTestId(/chat:history-item:/)).toHaveLength(5);
  });

  it('首屏先占位，真实历史落地后直接显示最新对话', async () => {
    const source = makeChatSource();
    // 手动控制首屏返回时机，才能稳定断言"历史没回来时盖住列表"。
    let resolvePage: (page: {
      messages: { id: string; role: 'user' | 'assistant'; text: string; time: string }[];
      hasMore: boolean;
      nextCursor: string | null;
    }) => void = () => undefined;
    (source.loadHistoryPage as jest.Mock).mockReturnValue(
      new Promise((resolve) => {
        resolvePage = resolve;
      })
    );

    const utils = await render(
      <V9Provider>
        <ChatScreen chatSource={source} />
        <V9Toast />
      </V9Provider>
    );

    // 历史还没回来时先盖住列表，避免闪出模板对话。
    expect(utils.getByTestId('chat:thread-placeholder')).toBeTruthy();

    await act(async () => {
      resolvePage({
        messages: [
          { id: 'm-history-1', role: 'user', text: '更早的一条', time: '12:00' },
          { id: 'm-history-2', role: 'assistant', text: '最新的一条', time: '12:01' },
        ],
        hasMore: false,
        nextCursor: null,
      });
    });

    // 反向列表：数据一落地就停在最新一条，不需要再触发滚动或等待稳定。
    expect(utils.queryByTestId('chat:thread-placeholder')).toBeNull();
    expect(utils.getAllByTestId(/chat:message:/)).toHaveLength(2);
    // 数据第 0 项是最新一条（视觉底部）。
    expect(utils.getByTestId('chat:thread').props.data[0].key).toBe('m-history-2');
  });

  it('从其它页面返回（重新挂载）时直接显示已加载的对话，不卡在加载占位', async () => {
    const source = makeChatSource();

    // 用一个外层开关模拟「去连接页 → 回对话页」：V9Provider 不卸载，
    // 只有 ChatScreen 重新挂载——正是 Context 里会话已加载、组件却新建的场景。
    function Harness() {
      const [visible, setVisible] = React.useState(true);
      return (
        <>
          {visible ? <ChatScreen chatSource={source} /> : <Text testID="other-page">连接页</Text>}
          <Pressable testID="nav-toggle" onPress={() => setVisible((value) => !value)} />
        </>
      );
    }

    const utils = await render(
      <V9Provider>
        <Harness />
        <V9Toast />
      </V9Provider>
    );

    await waitFor(() => expect(utils.getAllByTestId(/chat:message:/)).toHaveLength(20));

    await fireEvent.press(utils.getByTestId('nav-toggle'));
    expect(utils.getByTestId('other-page')).toBeTruthy();
    await fireEvent.press(utils.getByTestId('nav-toggle'));

    // 会话已加载过：消息立即在，占位不能重新出现（否则永久停在“正在加载对话…”）。
    expect(utils.queryByTestId('chat:thread-placeholder')).toBeNull();
    expect(utils.getAllByTestId(/chat:message:/).length).toBeGreaterThan(0);
  });

  it('没有更早历史时不显示「加载更早消息」入口', async () => {
    const source = makeChatSource();
    (source.loadHistoryPage as jest.Mock).mockResolvedValue({
      messages: [{ id: 'm-only', role: 'user', text: '只有一条', time: '12:00' }],
      hasMore: false,
      nextCursor: null,
    });
    const utils = await render(
      <V9Provider>
        <ChatScreen chatSource={source} />
        <V9Toast />
      </V9Provider>
    );

    await waitFor(() => expect(utils.getAllByTestId(/chat:message:/)).toHaveLength(1));
    expect(utils.queryByTestId('chat:load-older')).toBeNull();
  });

  it('点击「加载更早消息」会按游标取上一页', async () => {
    const source = makeChatSource();
    // 一页两条：入口在视觉顶部，但仍在首屏渲染范围内，可直接点击。
    (source.loadHistoryPage as jest.Mock).mockResolvedValue({
      messages: [
        { id: 'm-early', role: 'user', text: '更早的一条', time: '12:00' },
        { id: 'm-late', role: 'assistant', text: '最新的一条', time: '12:01' },
      ],
      hasMore: true,
      nextCursor: 'cursor-old',
    });
    const utils = await render(
      <V9Provider>
        <ChatScreen chatSource={source} />
        <V9Toast />
      </V9Provider>
    );

    await waitFor(() => expect(utils.getAllByTestId(/chat:message:/)).toHaveLength(2));
    await fireEvent.press(utils.getByTestId('chat:load-older'));

    await waitFor(() => expect(source.loadOlder).toHaveBeenCalledWith('s1', 'cursor-old'));
  });
});

function makeChatSource(): V9ChatSource {
  const messages = Array.from({ length: 20 }, (_, index) => ({
    id: `m-history-${index + 1}`,
    role: (index % 2 === 0 ? 'user' : 'assistant') as 'user' | 'assistant',
    text: `历史消息 ${index + 1}`,
    time: '12:00',
  }));

  return {
    loadHistory: jest.fn().mockResolvedValue(messages),
    loadHistoryPage: jest.fn().mockResolvedValue({
      messages,
      hasMore: true,
      nextCursor: 'cursor-old',
    }),
    loadOlder: jest.fn().mockResolvedValue({ messages: [], hasMore: false, nextCursor: null }),
    uploadImage: jest.fn().mockResolvedValue('img-1'),
    send: jest.fn(),
    newSession: jest.fn().mockResolvedValue('s1'),
    latestSessionId: jest.fn().mockResolvedValue('s1'),
  };
}

describe('真实会话请求归属', () => {
  const history = { list: async () => [
    { id: 'group', label: '今天', items: [{ id: 'B', title: '另一会话' }] },
  ] };
  const live = (source: V9ChatSource) => render(
    <V9Provider initialMessages={[]}>
      <ChatScreen chatSource={source} historySource={history} />
      <V9Toast />
    </V9Provider>
  );

  it('初始历史慢于新建会话时不能覆盖新会话', async () => {
    const source = makeChatSource();
    let release!: () => void;
    (source.loadHistoryPage as jest.Mock).mockReturnValue(new Promise(resolve => {
      release = () => resolve({ messages: [{ id: 'old', role: 'user', text: '旧消息', time: '12:00' }] });
    }));
    const u = await live(source);
    await fireEvent.press(u.getByTestId('chat:new-chat-button'));
    expect(u.getByText('已新建对话')).toBeTruthy();
    await act(async () => { release(); });
    expect(u.queryByTestId('chat:message:old')).toBeNull();
  });

  it('点开旧会话后不会被「最近会话」定位覆盖回最新会话', async () => {
    const source = makeChatSource();
    const page = source.loadHistoryPage as jest.Mock;
    page.mockImplementation(async (id: string) => ({
      messages: [{ id: `m-${id}`, role: 'assistant', text: `会话 ${id}`, time: '12:00' }],
      hasMore: false,
      nextCursor: null,
    }));
    const u = await live(source);
    await waitFor(() => expect(u.getByTestId('chat:message:m-s1')).toBeTruthy());
    expect(source.latestSessionId).toHaveBeenCalledTimes(1);

    await fireEvent.press(u.getByTestId('chat:history-button'));
    await fireEvent.press(u.getByTestId('chat:history-item:B'));

    // 旧会话历史落地后不能被首屏「定位最近会话」重新拉回 s1。
    await waitFor(() => expect(u.getByTestId('chat:message:m-B')).toBeTruthy());
    expect(u.queryByTestId('chat:message:m-s1')).toBeNull();
    expect(source.latestSessionId).toHaveBeenCalledTimes(1);
  });

  it('切换会话中止在途发送，迟到的成功回调也要忽略', async () => {
    const source = makeChatSource();
    let release!: () => void;
    (source.send as jest.Mock).mockReturnValue(new Promise(resolve => {
      release = () => resolve({ id: 'old-answer', text: '旧回答' });
    }));
    const u = await live(source);
    await fireEvent.changeText(u.getByTestId('chat:input'), '问题 A');
    await fireEvent.press(u.getByTestId('chat:send-button'));
    await fireEvent.press(u.getByTestId('chat:history-button'));
    await fireEvent.press(u.getByTestId('chat:history-item:B'));
    expect((source.send as jest.Mock).mock.calls[0][5].aborted).toBe(true);
    await act(async () => { release(); });
    expect(u.queryByTestId('chat:message:old-answer')).toBeNull();
  });

  it('撤回成功后按服务端列表移除配对回复，重载后仍为空', async () => {
    const source = makeChatSource();
    const page = source.loadHistoryPage as jest.Mock;
    source.recall = jest.fn().mockImplementation(async () => {
      page.mockResolvedValue({ messages: [], hasMore: false, nextCursor: null });
      return { removedIds: ['m-history-1', 'm-history-2'] };
    });
    const u = await live(source);
    await fireEvent(u.getByTestId('chat:message:m-history-1'), 'longPress');
    await fireEvent.press(u.getByTestId('chat:message-action:recall'));
    await fireEvent.press(u.getByTestId('chat:recall-confirm-button'));
    expect(source.recall).toHaveBeenCalledWith('s1', 'm-history-1');
    expect(u.queryByTestId('chat:message:m-history-2')).toBeNull();
    expect(u.getByTestId('chat:message:m-history-3')).toBeTruthy();
    await u.unmount();
    const fresh = await live(source);
    expect(fresh.queryByTestId('chat:message:m-history-1')).toBeNull();
  });

  it('消息已撤回但记忆清理失败时保留警告', async () => {
    const source = makeChatSource();
    source.recall = jest.fn().mockResolvedValue({
      removedIds: ['m-history-1', 'm-history-2'], warning: '记忆清理失败',
    });
    const u = await live(source);
    await fireEvent(u.getByTestId('chat:message:m-history-1'), 'longPress');
    await fireEvent.press(u.getByTestId('chat:message-action:recall'));
    await fireEvent.press(u.getByTestId('chat:recall-confirm-button'));
    expect(u.getByText('记忆清理失败')).toBeTruthy();
    expect(u.queryByTestId('chat:message:m-history-1')).toBeNull();
  });

  it('撤回被拒绝时保留原消息并提示失败', async () => {
    const source = makeChatSource();
    source.recall = jest.fn().mockRejectedValue(new Error('撤回被拒绝'));
    const u = await live(source);
    await fireEvent(u.getByTestId('chat:message:m-history-1'), 'longPress');
    await fireEvent.press(u.getByTestId('chat:message-action:recall'));
    await fireEvent.press(u.getByTestId('chat:recall-confirm-button'));
    expect(u.getByText('撤回被拒绝')).toBeTruthy();
    expect(u.getByTestId('chat:message:m-history-1')).toBeTruthy();
  });

  it('失败重试保留具体原因、图片附件 ID 与同一幂等键', async () => {
    const source = makeChatSource();
    const userMessage = {
      id: 'm-failed-image',
      role: 'user' as const,
      text: '请看这张图',
      time: '12:00',
      failed: true,
      clientMessageId: 'retry-stable-client-id',
      attachmentIds: ['uploaded-image-stable-id'],
    };
    (source.loadHistoryPage as jest.Mock).mockResolvedValue({
      messages: [userMessage],
      hasMore: false,
      nextCursor: null,
    });
    (source.send as jest.Mock)
      .mockRejectedValueOnce(new ApiError('模型明确拒绝图像输入', { status: 400, code: 'capability' }))
      .mockResolvedValueOnce({ id: 'assistant-after-retry', text: '图片已处理' });

    const u = await live(source);
    await waitFor(() => expect(u.getByTestId('chat:retry:m-failed-image')).toBeTruthy());
    await fireEvent.press(u.getByTestId('chat:retry:m-failed-image'));
    await waitFor(() => {
      const reason = u.getByTestId('chat:retry-reason:m-failed-image').props.children;
      expect(reason).toContain('模型明确拒绝图像输入');
      expect(reason).toContain('当前模型不支持这项能力');
    });

    await fireEvent.press(u.getByTestId('chat:retry:m-failed-image'));
    await waitFor(() => expect(u.getByTestId('chat:message:assistant-after-retry')).toBeTruthy());
    const calls = (source.send as jest.Mock).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0][2]).toEqual(['uploaded-image-stable-id']);
    expect(calls[0][3]).toBe('retry-stable-client-id');
    expect(calls[1][2]).toEqual(calls[0][2]);
    expect(calls[1][3]).toBe(calls[0][3]);
  });
});
