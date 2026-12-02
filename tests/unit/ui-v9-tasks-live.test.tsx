/// <reference types="jest" />

import React from 'react';
import { Animated } from 'react-native';
import { fireEvent, render, waitFor } from '@testing-library/react-native';

import type { V9ApprovalSource, V9TaskSource } from '../../app/v9/backend/types';
import { V9Toast } from '../../app/v9/components/primitives/Toast';
import { TasksScreen } from '../../app/v9/screens/TasksScreen';
import { V9Provider } from '../../app/v9/V9Provider';

jest.mock('react-native-safe-area-context', () =>
  jest.requireActual('react-native-safe-area-context/jest/mock').default
);

function makeSources() {
  const decide = jest.fn().mockResolvedValue(undefined);
  const cancel = jest.fn().mockResolvedValue(undefined);
  const taskSource: V9TaskSource = {
    listActive: jest.fn().mockResolvedValue([
      { id: 't1', title: '审校首页文案', agent: 'Review Bot', badge: 'RE', status: '执行中' },
    ]),
    listDone: jest.fn().mockResolvedValue([
      { id: 't2', title: '整理设计方向', agent: 'Action Bot', badge: 'AC', status: '结果已回传' },
    ]),
    cancel,
  };
  const approvalSource: V9ApprovalSource = {
    listPending: jest.fn().mockResolvedValue([
      { id: 'a1', title: '工作区写入：notes.md', agent: 'Action Bot', badge: 'AC', meta: 'Action Bot · 02:40' },
    ]),
    decide,
  };
  return { taskSource, approvalSource, decide, cancel };
}

async function renderLive(sources: ReturnType<typeof makeSources>) {
  return render(
    <V9Provider>
      <TasksScreen taskSource={sources.taskSource} approvalSource={sources.approvalSource} />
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

describe('v9 任务页（真实数据源）', () => {
  it('注入数据源后渲染待审批、进行中、已完成，且不再显示 mock 任务', async () => {
    const sources = makeSources();
    const utils = await renderLive(sources);

    await waitFor(() => expect(utils.getByTestId('tasks:approval-section')).toBeTruthy());

    expect(utils.getByText('待审批')).toBeTruthy();
    expect(utils.getByText('工作区写入：notes.md')).toBeTruthy();
    expect(utils.getByText('审校首页文案')).toBeTruthy();
    expect(utils.getByText('整理设计方向')).toBeTruthy();
    expect(utils.queryByText('审阅界面层级')).toBeNull();
    expect(utils.getByTestId('tasks:running-task')).toBeTruthy();
    expect(utils.getByTestId('tasks:completed-task')).toBeTruthy();
  });

  it('点「同意」调用 decide(approve) 并移除该行', async () => {
    const sources = makeSources();
    const utils = await renderLive(sources);

    await waitFor(() => expect(utils.getByTestId('tasks:approval-approve:a1')).toBeTruthy());
    await fireEvent.press(utils.getByTestId('tasks:approval-approve:a1'));

    await waitFor(() => expect(sources.decide).toHaveBeenCalledWith('a1', 'approve'));
    await waitFor(() => expect(utils.queryByTestId('tasks:approval-row:a1')).toBeNull());
    expect(utils.getByText('已同意')).toBeTruthy();
  });

  it('点「拒绝」调用 decide(reject)', async () => {
    const sources = makeSources();
    const utils = await renderLive(sources);

    await waitFor(() => expect(utils.getByTestId('tasks:approval-reject:a1')).toBeTruthy());
    await fireEvent.press(utils.getByTestId('tasks:approval-reject:a1'));

    await waitFor(() => expect(sources.decide).toHaveBeenCalledWith('a1', 'reject'));
    expect(utils.getByText('已拒绝')).toBeTruthy();
  });

  it('详情里停止任务调用 cancel(taskId)', async () => {
    const sources = makeSources();
    const utils = await renderLive(sources);

    await waitFor(() => expect(utils.getByTestId('tasks:running-task')).toBeTruthy());
    await fireEvent.press(utils.getByTestId('tasks:running-task'));
    await fireEvent.press(utils.getByTestId('tasks:task-stop'));

    await waitFor(() => expect(sources.cancel).toHaveBeenCalledWith('t1'));
    expect(utils.getByText('任务已停止')).toBeTruthy();
  });

  it('数据源为空时显示空态而不是 mock 卡片', async () => {
    const empty: V9TaskSource = {
      listActive: jest.fn().mockResolvedValue([]),
      listDone: jest.fn().mockResolvedValue([]),
      cancel: jest.fn().mockResolvedValue(undefined),
    };
    const utils = await render(
      <V9Provider>
        <TasksScreen taskSource={empty} />
        <V9Toast />
      </V9Provider>
    );

    await waitFor(() => expect(utils.getByTestId('tasks:running-empty')).toBeTruthy());
    expect(utils.getByTestId('tasks:completed-empty')).toBeTruthy();
    expect(utils.queryByText('审阅界面层级')).toBeNull();
    expect(utils.queryByTestId('tasks:approval-section')).toBeNull();
  });
});
