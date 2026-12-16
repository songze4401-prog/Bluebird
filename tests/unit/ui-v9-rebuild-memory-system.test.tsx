/// <reference types="jest" />

import React from 'react';
import { Animated } from 'react-native';
import { fireEvent, render, within } from '@testing-library/react-native';

import { MemoryPage } from '../../app/v9/screens/settings/MemoryPage';
import { SystemPage } from '../../app/v9/screens/settings/MemorySystemPages';
import { V9Toast } from '../../app/v9/components/primitives/Toast';
import { V9Provider } from '../../app/v9/V9Provider';

jest.mock('react-native-safe-area-context', () =>
  jest.requireActual('react-native-safe-area-context/jest/mock').default
);

async function renderMemory() {
  return render(
    <V9Provider>
      <MemoryPage onBack={jest.fn()} />
      <V9Toast />
    </V9Provider>
  );
}

async function renderSystem() {
  return render(
    <V9Provider>
      <SystemPage onBack={jest.fn()} />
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

describe('v9 记忆页专项', () => {
  it('总览显示过期后的活跃统计、摘要和待确认操作', async () => {
    const utils = await renderMemory();
    const stats = within(utils.getByTestId('settings:memory:overview-stats'));

    expect(stats.getByText('记忆总量')).toBeTruthy();
    expect(stats.getByText('4')).toBeTruthy();
    expect(utils.getByTestId('settings:memory:summary')).toBeTruthy();
    expect(utils.getByTestId('settings:memory:pending')).toBeTruthy();
    expect(utils.getByText('查看全部')).toBeTruthy();
  });

  it('管理页保持模板排序、置信度、关键词和来源信息', async () => {
    const utils = await renderMemory();
    await fireEvent.press(utils.getByTestId('settings:memory:tabs:manage'));

    expect(utils.getAllByTestId(/settings:memory:row:/).map((node) => node.props.testID)).toEqual([
      'settings:memory:row:mem-contested-1',
      'settings:memory:row:mem-pending-1',
      'settings:memory:row:mem-pref-1',
      'settings:memory:row:mem-history-1',
      'settings:memory:row:mem-archived-1',
      'settings:memory:row:mem-expired-1',
      'settings:memory:row:mem-goal-1',
      'settings:memory:row:mem-pref-2',
      'settings:memory:row:mem-id-1',
    ]);
    expect(utils.getByText('置信度 94%')).toBeTruthy();
    expect(utils.getByText('沟通 · 结论 · 验证')).toBeTruthy();
    expect(utils.getByText(/来源 2 条/)).toBeTruthy();
  });

  it('搜索不区分大小写，空态可清除筛选', async () => {
    const utils = await renderMemory();
    await fireEvent.press(utils.getByTestId('settings:memory:tabs:manage'));
    await fireEvent.changeText(utils.getByTestId('settings:memory:search'), 'bluebird');
    expect(utils.getByTestId('settings:memory:row:mem-goal-1')).toBeTruthy();

    await fireEvent.changeText(utils.getByTestId('settings:memory:search'), '不存在');
    expect(utils.getByTestId('settings:memory:empty')).toBeTruthy();
    await fireEvent.press(utils.getByText('清除筛选'));
    expect(utils.getAllByTestId(/settings:memory:row:/)).toHaveLength(9);
  });

  it('详情包含基本信息、来源和生命周期', async () => {
    const utils = await renderMemory();
    await fireEvent.press(utils.getByTestId('settings:memory:tabs:manage'));
    await fireEvent.press(utils.getByTestId('settings:memory:row:mem-pref-1'));
    const detail = within(utils.getByTestId('settings:memory:detail'));

    expect(detail.getByText('基本信息')).toBeTruthy();
    expect(detail.getByText('稳定 ID')).toBeTruthy();
    expect(detail.getByText('mem-pref-1')).toBeTruthy();
    expect(detail.getByText('来源 2 条')).toBeTruthy();
    expect(detail.getByText('生命周期')).toBeTruthy();
  });

  it('待确认记忆直接确认并显示精确 Toast', async () => {
    const utils = await renderMemory();
    await fireEvent.press(utils.getByTestId('settings:memory:tabs:manage'));
    await fireEvent.press(utils.getByTestId('settings:memory:row:mem-pending-1'));
    await fireEvent.press(utils.getByTestId('settings:memory:action-confirm'));

    expect(utils.queryByTestId('settings:memory:detail')).toBeNull();
    expect(utils.getByText('已确认，这条记忆现在参与检索')).toBeTruthy();
  });

  it('拒绝确认使用模板文案，纠正预填原文并校验空值', async () => {
    const utils = await renderMemory();
    await fireEvent.press(utils.getByTestId('settings:memory:tabs:manage'));
    await fireEvent.press(utils.getByTestId('settings:memory:row:mem-pending-1'));
    await fireEvent.press(utils.getByTestId('settings:memory:action-reject'));
    expect(utils.getByText('拒绝后这条候选不会进入记忆中心。')).toBeTruthy();
    await fireEvent.press(utils.getByText('取消'));

    await fireEvent.press(utils.getByTestId('settings:memory:action-correct'));
    expect(utils.getByTestId('settings:memory:correction').props.value).toBe('第二版保留现有功能，统一布局与视觉。');
    await fireEvent.changeText(utils.getByTestId('settings:memory:correction'), '   ');
    await fireEvent.press(utils.getByTestId('settings:memory:save-correction'));
    expect(utils.getByText('纠正内容不能为空')).toBeTruthy();
  });

  it('写入台账保留 4 条精确状态', async () => {
    const utils = await renderMemory();
    await fireEvent.press(utils.getByTestId('settings:memory:tabs:writes'));

    expect(utils.getAllByTestId(/settings:memory:write:/)).toHaveLength(4);
    expect(utils.getByText('更新 · 已写入')).toBeTruthy();
    expect(utils.getByText('待确认 · 未写入')).toBeTruthy();
    expect(utils.getByText('拒绝 · 未写入')).toBeTruthy();
  });

  it('画像页显示 6 条当前事实、3 条反馈和历史开关', async () => {
    const utils = await renderMemory();
    await fireEvent.press(utils.getByTestId('settings:memory:tabs:profile'));

    expect(utils.getAllByTestId(/settings:memory:profile-row:/)).toHaveLength(6);
    expect(utils.getAllByTestId(/settings:memory:feedback:/)).toHaveLength(3);
    await fireEvent.press(utils.getByTestId('settings:memory:history-toggle'));
    expect(utils.getByText('历史与审计')).toBeTruthy();
    await fireEvent.press(utils.getByTestId('settings:memory:refresh'));
    expect(utils.getByText('画像已从记忆重新派生')).toBeTruthy();
  });
});

describe('v9 系统页专项', () => {
  it('8 张指标卡保留数值、单位和图标语义', async () => {
    const utils = await renderSystem();

    expect(utils.getAllByTestId(/settings:system:metric:/)).toHaveLength(8);
    const agentCard = within(utils.getByTestId('settings:system:metric:agent-tasks'));
    const modelCard = within(utils.getByTestId('settings:system:metric:model-token'));
    expect(agentCard.getByText('Agent 任务')).toBeTruthy();
    expect(agentCard.getByText('12')).toBeTruthy();
    expect(agentCard.getByText('个任务')).toBeTruthy();
    expect(modelCard.getByText('模型调用 / Token')).toBeTruthy();
    expect(modelCard.getByText('28')).toBeTruthy();
    expect(modelCard.getByText('次请求')).toBeTruthy();
  });

  it('时间范围只改变趋势文案，不改变指标数据', async () => {
    const utils = await renderSystem();
    await fireEvent.press(utils.getByTestId('settings:system:range:24h'));

    expect(within(utils.getByTestId('settings:system:trend')).getByText('24小时')).toBeTruthy();
    const agentCard = within(utils.getByTestId('settings:system:metric:agent-tasks'));
    expect(agentCard.getByText('12')).toBeTruthy();
    expect(agentCard.getByText('个任务')).toBeTruthy();
    expect(agentCard.getByText('91.7%')).toBeTruthy();
    expect(agentCard.getByText('2.5s')).toBeTruthy();
  });

  it('刷新只更新本地时间，不显示 Toast', async () => {
    const utils = await renderSystem();
    await fireEvent.press(utils.getByTestId('settings:system:refresh'));

    expect(utils.getByText(/数据采集中 · 更新于/)).toBeTruthy();
    expect(utils.queryByTestId('v9-toast')).toBeNull();
  });

  it('三条调用链详情复用同一正文，仅 traceId 变化', async () => {
    const utils = await renderSystem();
    await fireEvent.press(utils.getByTestId('settings:system:trace:tr_c93f4a17'));
    const detail = within(utils.getByTestId('settings:system:trace-detail'));

    expect(detail.getByText('tr_c93f4a17 · 14:21')).toBeTruthy();
    expect(detail.getByText('DeepSeek Chat')).toBeTruthy();
    expect(detail.getByText('成功')).toBeTruthy();
    expect(detail.getByText('2.4s')).toBeTruthy();
    expect(detail.getByText('1.2k tokens')).toBeTruthy();
    expect(detail.getByText('候选 candidate')).toBeTruthy();
    expect(detail.getByText('消费 consumed')).toBeTruthy();
  });

  it('事件和存储与模板一致', async () => {
    const utils = await renderSystem();

    expect(utils.getByText('活跃告警 0')).toBeTruthy();
    expect(utils.getByText('context.window_unknown')).toBeTruthy();
    expect(utils.getAllByTestId(/settings:system:storage:/)).toHaveLength(6);
  });
});
