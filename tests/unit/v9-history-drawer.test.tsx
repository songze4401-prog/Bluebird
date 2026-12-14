/// <reference types="jest" />

import React from 'react';
import { Animated } from 'react-native';
import { fireEvent, render, waitFor } from '@testing-library/react-native';

import type { V9HistorySource } from '../../app/v9/backend/types';
import { V9Toast } from '../../app/v9/components/primitives/Toast';
import { ChatHistoryDrawer } from '../../app/v9/components/chat/ChatHistoryDrawer';
import { V9Provider } from '../../app/v9/V9Provider';

jest.mock('react-native-safe-area-context', () =>
  jest.requireActual('react-native-safe-area-context/jest/mock').default
);

const LIVE_GROUPS = [
  {
    id: 'today',
    label: '今天',
    items: [
      { id: 's1', title: '会话一' },
      { id: 's2', title: '会话二' },
    ],
  },
];

function makeSource(groups = LIVE_GROUPS): V9HistorySource {
  return {
    list: jest.fn().mockResolvedValue(groups),
    delete: jest.fn().mockResolvedValue(undefined),
  };
}

async function renderDrawer(
  source: V9HistorySource,
  onDelete: (id: string, title: string) => Promise<boolean> | boolean = () => true
) {
  return render(
    <V9Provider>
      <ChatHistoryDrawer
        historySource={source}
        onClose={jest.fn()}
        onSelect={jest.fn()}
        onDelete={onDelete}
      />
      <V9Toast />
    </V9Provider>
  );
}

beforeEach(() => {
  jest.spyOn(Animated, 'timing').mockImplementation(() => ({
    start: (callback?: (result: { finished: boolean }) => void) =>
      callback?.({ finished: true }),
    stop: () => undefined,
    reset: () => undefined,
  }) as ReturnType<typeof Animated.timing>);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('v9 历史抽屉', () => {
  it('用 ScrollView 承载真实历史，可滚动', async () => {
    const utils = await renderDrawer(makeSource());

    await waitFor(() => expect(utils.getByTestId('chat:history-item:s1')).toBeTruthy());
    expect(utils.getByTestId('chat:history-scroll')).toBeTruthy();
  });

  it('抽屉带水平滑动手势处理器', async () => {
    const utils = await renderDrawer(makeSource());

    await waitFor(() => expect(utils.getByTestId('chat:history-drawer')).toBeTruthy());
    expect(utils.getByTestId('chat:history-drawer').props.onMoveShouldSetResponder).toBeTruthy();
  });

  it('二级菜单删除走数据源，成功后移除该行', async () => {
    const source = makeSource();
    const onDelete = jest.fn().mockResolvedValue(true);
    const utils = await renderDrawer(source, onDelete);
    await waitFor(() => expect(utils.getByTestId('chat:history-menu:s1')).toBeTruthy());

    await fireEvent.press(utils.getByTestId('chat:history-menu:s1'));
    await fireEvent.press(utils.getByTestId('chat:history-delete:s1'));

    await waitFor(() => expect(onDelete).toHaveBeenCalledWith('s1', '会话一'));
    await waitFor(() => expect(utils.queryByTestId('chat:history-item:s1')).toBeNull());
    expect(utils.getByTestId('chat:history-item:s2')).toBeTruthy();
  });

  it('删除失败时保留该行', async () => {
    const utils = await renderDrawer(makeSource(), jest.fn().mockResolvedValue(false));
    await waitFor(() => expect(utils.getByTestId('chat:history-menu:s1')).toBeTruthy());

    await fireEvent.press(utils.getByTestId('chat:history-menu:s1'));
    await fireEvent.press(utils.getByTestId('chat:history-delete:s1'));

    await waitFor(() => expect(utils.queryByTestId('chat:history-item:s1')).toBeTruthy());
  });

  it('真实数据为空时不回退 mock 条目', async () => {
    const utils = await renderDrawer(makeSource([]));

    await waitFor(() => expect(utils.queryByTestId('chat:history-item:s1')).toBeNull());
    expect(utils.queryByTestId('chat:history-item:recruitment-risk')).toBeNull();
  });
});

it('真实历史失败时不显示任何样例条目，允许重试', async () => {
  const source = makeSource();
  (source.list as jest.Mock).mockRejectedValueOnce(new Error('offline'));
  const u = await renderDrawer(source);
  expect(u.queryAllByTestId(/chat:history-item:/)).toHaveLength(0);
  await fireEvent.press(u.getByText('历史加载失败，点击重试'));
  expect(source.list).toHaveBeenCalledTimes(2);
  expect(u.getAllByTestId(/chat:history-item:/).length).toBeGreaterThan(0);
});
