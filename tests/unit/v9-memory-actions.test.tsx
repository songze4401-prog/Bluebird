/// <reference types="jest" />

import React from 'react';
import { Animated } from 'react-native';
import { fireEvent, render, waitFor, within } from '@testing-library/react-native';

import type { V9Memory, V9MemoryStatus } from '../../app/v9/data/settings-mock';
import type { V9MemorySource, V9ProfileSource } from '../../app/v9/backend/types';
import { V9Toast } from '../../app/v9/components/primitives/Toast';
import { MemoryPage } from '../../app/v9/screens/settings/MemoryPage';
import { V9Provider } from '../../app/v9/V9Provider';

jest.mock('react-native-safe-area-context', () =>
  jest.requireActual('react-native-safe-area-context/jest/mock').default
);

const ITEMS: V9Memory[] = [
  {
    id: 'mem-live-1',
    content: '用户喜欢喝冰红茶',
    type: '偏好',
    status: '活跃',
    keywords: ['冰红茶'],
    confidence: 0.95,
    createdAt: '2026-12-03T00:00:00.000Z',
    updatedAt: '2026-12-03T00:00:00.000Z',
    validFrom: '2026-12-03T00:00:00.000Z',
    sourceQuote: '我喜欢喝冰红茶',
    sourceSessionId: 's-live',
    sourceCount: 1,
  },
  {
    id: 'mem-live-2',
    content: '待确认的候选',
    type: '偏好',
    status: '待确认' as V9MemoryStatus,
    keywords: ['候选'],
    confidence: 0.8,
    createdAt: '2026-12-03T00:00:00.000Z',
    updatedAt: '2026-12-03T00:00:00.000Z',
    validFrom: '2026-12-03T00:00:00.000Z',
    sourceQuote: '候选',
    sourceSessionId: 's-live',
    sourceCount: 1,
  },
];

function makeSource(overrides: Partial<V9MemorySource> = {}): V9MemorySource {
  return {
    list: jest.fn().mockResolvedValue(ITEMS),
    confirm: jest.fn().mockResolvedValue(undefined),
    reject: jest.fn().mockResolvedValue(undefined),
    archive: jest.fn().mockResolvedValue(undefined),
    remove: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

async function renderPage(source: V9MemorySource) {
  return render(
    <V9Provider>
      <MemoryPage onBack={jest.fn()} memorySource={source} />
      <V9Toast />
    </V9Provider>
  );
}

async function openRow(utils: ReturnType<typeof render> extends Promise<infer U> ? U : never, id: string) {
  await fireEvent.press(utils.getByTestId('settings:memory:tabs:manage'));
  await fireEvent.press(utils.getByTestId(`settings:memory:row:${id}`));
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

describe('v9 记忆治理动作', () => {
  it('详情页不再有「否认」按钮', async () => {
    const utils = await renderPage(makeSource());
    await openRow(utils, 'mem-live-1');

    expect(utils.getByTestId('settings:memory:action-delete')).toBeTruthy();
    expect(utils.queryByTestId('settings:memory:action-deny')).toBeNull();
  });

  it('删除真的调用数据源并从列表移除', async () => {
    const source = makeSource();
    const utils = await renderPage(source);
    await openRow(utils, 'mem-live-1');

    await fireEvent.press(utils.getByTestId('settings:memory:action-delete'));
    await fireEvent.press(utils.getByTestId('settings:memory:confirm-yes'));

    await waitFor(() => expect(source.remove).toHaveBeenCalledWith('mem-live-1'));
    expect(utils.getByText('已删除')).toBeTruthy();
    expect(utils.queryByTestId('settings:memory:row:mem-live-1')).toBeNull();
  });

  it('删除失败时不从列表移除，并给出提示', async () => {
    const source = makeSource({ remove: jest.fn().mockRejectedValue(new Error('boom')) });
    const utils = await renderPage(source);
    await openRow(utils, 'mem-live-1');

    await fireEvent.press(utils.getByTestId('settings:memory:action-delete'));
    await fireEvent.press(utils.getByTestId('settings:memory:confirm-yes'));

    await waitFor(() => expect(utils.getByText('操作失败，请重试')).toBeTruthy());
    expect(utils.queryByTestId('settings:memory:row:mem-live-1')).toBeTruthy();
  });

  it('确认与拒绝候选走真实接口', async () => {
    const source = makeSource();
    const utils = await renderPage(source);
    await openRow(utils, 'mem-live-2');

    await fireEvent.press(utils.getByTestId('settings:memory:action-confirm'));
    await waitFor(() => expect(source.confirm).toHaveBeenCalledWith('mem-live-2'));
    expect(utils.getByText('已确认，这条记忆现在参与检索')).toBeTruthy();

    await openRow(utils, 'mem-live-2');
    await fireEvent.press(utils.getByTestId('settings:memory:action-reject'));
    await fireEvent.press(utils.getByTestId('settings:memory:confirm-yes'));
    await waitFor(() => expect(source.reject).toHaveBeenCalledWith('mem-live-2'));
  });

  it('归档走真实接口', async () => {
    const source = makeSource();
    const utils = await renderPage(source);
    await openRow(utils, 'mem-live-1');

    await fireEvent.press(utils.getByTestId('settings:memory:action-archive'));
    await fireEvent.press(utils.getByTestId('settings:memory:confirm-yes'));

    await waitFor(() => expect(source.archive).toHaveBeenCalledWith('mem-live-1'));
    expect(utils.getByText('已归档，不再参与记忆检索')).toBeTruthy();
  });

  it('画像页行内删除后立即从画像视图移除', async () => {
    const source = makeSource();
    const profileSource: V9ProfileSource = {
      load: jest
        .fn()
        .mockResolvedValueOnce({
          activeCount: 1,
          digest: '',
          groups: [{ type: '偏好', items: [ITEMS[0]] }],
          feedback: [],
        })
        .mockResolvedValue({
          activeCount: 0,
          digest: '',
          groups: [],
          feedback: [],
        }),
    };
    const utils = await render(
      <V9Provider>
        <MemoryPage onBack={jest.fn()} memorySource={source} profileSource={profileSource} />
        <V9Toast />
      </V9Provider>
    );

    await fireEvent.press(utils.getByTestId('settings:memory:tabs:profile'));
    await waitFor(() =>
      expect(utils.getByTestId('settings:memory:profile-row:mem-live-1')).toBeTruthy()
    );

    const row = utils.getByTestId('settings:memory:profile-row:mem-live-1');
    await fireEvent.press(within(row).getByText('删除'));
    await fireEvent.press(utils.getByTestId('settings:memory:confirm-yes'));

    await waitFor(() => expect(source.remove).toHaveBeenCalledWith('mem-live-1'));
    await waitFor(() =>
      expect(utils.queryByTestId('settings:memory:profile-row:mem-live-1')).toBeNull()
    );
  });
});
