/// <reference types="jest" />
import React from 'react';
import { Alert, Animated } from 'react-native';
import { fireEvent, render, waitFor } from '@testing-library/react-native';

import { HistoryDrawer, groupSessionsByDate } from '../../components/HistoryDrawer';
import { UiStateProvider } from '../../app/ui-state';
import type { SessionMeta } from '../../lib/types';

jest.mock('react-native-safe-area-context', () =>
  require('react-native-safe-area-context/jest/mock').default
);

const completedAnimation = {
  start: (callback?: (result: { finished: boolean }) => void) => callback?.({ finished: true }),
  stop: () => undefined,
  reset: () => undefined,
} as ReturnType<typeof Animated.timing>;
jest.spyOn(Animated, 'timing').mockImplementation(() => completedAnimation);

const NOW = new Date('2026-11-29T12:00:00.000Z');

const SESSIONS: SessionMeta[] = [
  {
    id: 'today',
    title: '今天的会话',
    createdAt: '2026-11-29T01:00:00.000Z',
    updatedAt: '2026-11-29T02:00:00.000Z',
    messageCount: 3,
  },
  {
    id: 'yesterday',
    title: '昨天的会话',
    createdAt: '2026-11-28T01:00:00.000Z',
    updatedAt: '2026-11-28T02:00:00.000Z',
    messageCount: 1,
  },
  {
    id: 'old',
    title: '更早的会话',
    createdAt: '2026-11-20T01:00:00.000Z',
    updatedAt: '2026-11-20T02:00:00.000Z',
    messageCount: 0,
  },
];

async function renderDrawer(overrides: Partial<React.ComponentProps<typeof HistoryDrawer>> = {}) {
  const props: React.ComponentProps<typeof HistoryDrawer> = {
    visible: true,
    sessions: SESSIONS,
    currentSessionId: 'today',
    loading: false,
    error: '',
    onClose: jest.fn(),
    onSelect: jest.fn(),
    onDelete: jest.fn(),
    onNewChat: jest.fn(),
    ...overrides,
  };
  return render(
    <UiStateProvider>
      <HistoryDrawer {...props} />
    </UiStateProvider>
  );
}

describe('v8 历史抽屉', () => {
  it('按今天、昨天、更早分组，空会话显示新对话', async () => {
    const groups = groupSessionsByDate(SESSIONS, NOW);
    expect(groups.map(group => group.label)).toEqual(['今天', '昨天', '更早']);
    expect(groups[2].items[0].messageCount).toBe(0);

    const utils = await renderDrawer();
    expect(utils.getByText('今天')).toBeTruthy();
    expect(utils.getByText('昨天的会话')).toBeTruthy();
    expect(utils.getByText('新对话')).toBeTruthy();
  });

  it('搜索按标题过滤，点击会话调用 onSelect', async () => {
    const onSelect = jest.fn();
    const utils = await renderDrawer({ onSelect });

    fireEvent.changeText(utils.getByPlaceholderText('搜索对话内容'), '昨天');
    await waitFor(() => expect(utils.queryByText('今天的会话')).toBeNull());
    expect(utils.getByText('昨天的会话')).toBeTruthy();

    fireEvent.press(utils.getByLabelText('打开对话：昨天的会话'));
    expect(onSelect).toHaveBeenCalledWith('yesterday');
  });

  it('删除会话需要二次确认，确认后调用 onDelete', async () => {
    const alertSpy = jest.spyOn(Alert, 'alert');
    const onDelete = jest.fn();
    const utils = await renderDrawer({ onDelete });

    fireEvent.press(utils.getByLabelText('删除对话：今天的会话'));
    expect(alertSpy).toHaveBeenCalledWith(
      '删除对话',
      '删除后无法恢复，确定删除「今天的会话」吗？',
      expect.arrayContaining([
        expect.objectContaining({ text: '取消' }),
        expect.objectContaining({ text: '删除', onPress: expect.any(Function) }),
      ])
    );

    const buttons = alertSpy.mock.calls[0][2] as { text: string; onPress?: () => void }[];
    buttons.find(button => button.text === '删除')?.onPress?.();
    expect(onDelete).toHaveBeenCalledWith('today');
  });

  it('可见时渲染遮罩和关闭按钮，点击遮罩关闭', async () => {
    const onClose = jest.fn();
    const utils = await renderDrawer({ onClose });
    fireEvent.press(utils.getByLabelText('关闭历史抽屉'));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('不可见时不渲染抽屉内容', async () => {
    const utils = await renderDrawer({ visible: false });
    expect(utils.queryByPlaceholderText('搜索对话内容')).toBeNull();
  });
});
