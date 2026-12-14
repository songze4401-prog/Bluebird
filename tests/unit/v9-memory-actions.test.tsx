/// <reference types="jest" />

import React from 'react';
import { Animated } from 'react-native';
import { fireEvent, render, waitFor, within } from '@testing-library/react-native';

import type { V9Memory, V9MemoryStatus } from '../../app/v9/data/settings-mock';
import type { V9MemorySource, V9ProfileSource } from '../../app/v9/backend/types';import { V9Toast } from '../../app/v9/components/primitives/Toast';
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

function makeProfileSource(items: V9Memory[]): V9ProfileSource {
  return {
    load: jest.fn().mockResolvedValue({
      activeCount: items.length,
      digest: '',
      groups: items.length ? [{ type: '偏好', items }] : [],
      feedback: [],
    }),
  };
}

async function renderWithProfile(source: V9MemorySource, profileSource: V9ProfileSource) {
  return render(
    <V9Provider>
      <MemoryPage onBack={jest.fn()} memorySource={source} profileSource={profileSource} />
      <V9Toast />
    </V9Provider>
  );
}

describe('v9 记忆纠正与加载状态（阶段 3）', () => {
  it('画像行的纠正进入纠正编辑器，不再触发确认弹层崩溃（B11）', async () => {
    const utils = await renderWithProfile(makeSource(), makeProfileSource([ITEMS[0]]));
    await fireEvent.press(utils.getByTestId('settings:memory:tabs:profile'));
    await waitFor(() =>
      expect(utils.getByTestId('settings:memory:profile-row:mem-live-1')).toBeTruthy()
    );

    const row = utils.getByTestId('settings:memory:profile-row:mem-live-1');
    await fireEvent.press(within(row).getByText('纠正'));

    expect(utils.getByTestId('settings:memory:correction').props.value).toBe('用户喜欢喝冰红茶');
    expect(utils.queryByTestId('settings:memory:confirm')).toBeNull();
  });

  it('纠正保存调用服务端并使用回执中的权威 ID（B12）', async () => {
    const correct = jest.fn().mockResolvedValue({ id: 'mem-live-9', supersededId: 'mem-live-1' });
    const source = makeSource({ correct });
    const utils = await renderPage(source);
    await openRow(utils, 'mem-live-1');

    await fireEvent.press(utils.getByTestId('settings:memory:action-correct'));
    await fireEvent.changeText(utils.getByTestId('settings:memory:correction'), '用户喜欢喝绿茶');
    await fireEvent.press(utils.getByTestId('settings:memory:save-correction'));

    await waitFor(() => expect(correct).toHaveBeenCalledTimes(1));
    const [targetId, content, feedbackId] = correct.mock.calls[0];
    expect(targetId).toBe('mem-live-1');
    expect(content).toBe('用户喜欢喝绿茶');
    expect(typeof feedbackId).toBe('string');
    expect(feedbackId.length).toBeGreaterThan(3);

    expect(utils.getByText('已纠正，新版本生效，旧版本保留为历史')).toBeTruthy();
    expect(utils.getByTestId('settings:memory:row:mem-live-9')).toBeTruthy();
    expect(within(utils.getByTestId('settings:memory:row:mem-live-1')).getByText('历史版本')).toBeTruthy();
  });

  it('纠正保存失败时不伪装成功（B12）', async () => {
    const correct = jest.fn().mockRejectedValue(new Error('offline'));
    const source = makeSource({ correct });
    const utils = await renderPage(source);
    await openRow(utils, 'mem-live-1');

    await fireEvent.press(utils.getByTestId('settings:memory:action-correct'));
    await fireEvent.changeText(utils.getByTestId('settings:memory:correction'), '用户喜欢喝绿茶');
    await fireEvent.press(utils.getByTestId('settings:memory:save-correction'));

    await waitFor(() => expect(utils.getByText('纠正失败，请重试')).toBeTruthy());
    expect(utils.queryByText('已纠正，新版本生效，旧版本保留为历史')).toBeNull();
    expect(within(utils.getByTestId('settings:memory:row:mem-live-1')).getByText('用户喜欢喝冰红茶')).toBeTruthy();
  });

  it('加载失败显示错误态，不把样例标成真实数据（B13）', async () => {
    const source = makeSource({ list: jest.fn().mockRejectedValue(new Error('offline')) });
    const utils = await renderPage(source);

    await waitFor(() => expect(utils.getByText('加载失败')).toBeTruthy());
    expect(utils.queryByText('真实数据')).toBeNull();
    expect(utils.getByTestId('settings:memory:load-error')).toBeTruthy();
    const stats = within(utils.getByTestId('settings:memory:overview-stats'));
    expect(stats.queryByText('9')).toBeNull();
    expect(utils.queryByTestId('settings:memory:pending')).toBeNull();
  });

  it('真实空列表显示空态，不回退示例记忆（B13）', async () => {
    const source = makeSource({ list: jest.fn().mockResolvedValue([]) });
    const utils = await renderPage(source);

    await waitFor(() => expect(utils.getByText('真实数据')).toBeTruthy());
    expect(utils.getByText('还没有长期记忆')).toBeTruthy();
    await fireEvent.press(utils.getByTestId('settings:memory:tabs:manage'));
    expect(utils.getByText('还没有长期记忆')).toBeTruthy();
    expect(utils.queryByTestId('settings:memory:row:mem-pref-1')).toBeNull();
  });

  it('真实模式写入台账使用服务端记录（B13）', async () => {
    const listWrites = jest.fn().mockResolvedValue([
      {
        id: 'w1',
        head: '新增 · 已写入',
        reason: 'new_fact',
        time: '12月13日 10:00',
        small: '会话 s1 · 条目 mem-1',
      },
    ]);
    const source = makeSource({ listWrites });
    const utils = await renderPage(source);

    await fireEvent.press(utils.getByTestId('settings:memory:tabs:writes'));
    await waitFor(() => expect(utils.getByText('新增 · 已写入')).toBeTruthy());
    expect(listWrites).toHaveBeenCalledTimes(1);
    expect(utils.queryByText('更新 · 已写入')).toBeNull();
  });
});
