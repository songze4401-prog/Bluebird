/// <reference types="jest" />
/**
 * v9 独立任务页契约：
 * 真实 /agent-tasks 分组与状态、空态、本地定时任务开关、新建弹层、
 * 真实任务详情/取消回调，以及 visible 控制的 6s 轮询。
 */
import React from 'react';
import { Animated, StyleSheet } from 'react-native';
import { act, fireEvent, render, within } from '@testing-library/react-native';

import { TasksScreen } from '../../app/TasksScreen';
import { UiStateProvider } from '../../app/ui-state';
import { API_PATHS } from '../../lib/api/endpoints';
import type { AgentTask } from '../../lib/api/types';

jest.mock('react-native-safe-area-context', () =>
  jest.requireActual('react-native-safe-area-context/jest/mock').default
);

const mockApiFetch = jest.fn();
jest.mock('../../lib/api/client', () => ({
  apiFetch: (...args: unknown[]) => mockApiFetch(...args),
}));

function jsonResponse(payload: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json' },
    json: async () => payload,
  } as unknown as Response;
}

function makeTask(overrides: Partial<AgentTask> = {}): AgentTask {
  return {
    taskId: 'task-running',
    botId: 'memory',
    taskType: 'general',
    goal: '审阅界面层级',
    sessionId: null,
    allowedTools: [],
    deadlineMs: 60_000,
    status: 'running',
    cancelRequested: false,
    attempts: 1,
    maxAttempts: 1,
    recoveredAt: null,
    createdAt: '2026-11-28T08:00:00.000Z',
    updatedAt: '2026-11-28T08:01:00.000Z',
    startedAt: '2026-11-28T08:00:30.000Z',
    completedAt: null,
    errorCode: null,
    result: null,
    ...overrides,
  };
}

const RUNNING = makeTask();
const COMPLETED = makeTask({
  taskId: 'task-completed',
  goal: '整理既有设计方向',
  status: 'completed',
  startedAt: '2026-11-28T07:00:00.000Z',
  completedAt: '2026-11-28T07:05:00.000Z',
  result: {
    summary: '结果已回传',
    toolSteps: [],
    evidence: [],
    changes: [],
    requiresConfirmation: false,
    rounds: 1,
    stopReason: null,
    model: null,
  },
});
const FAILED = makeTask({
  taskId: 'task-failed',
  goal: '检查失败任务',
  status: 'failed',
  completedAt: '2026-11-28T08:03:00.000Z',
  errorCode: 'worker_failed',
});
const RECOVERY = makeTask({
  taskId: 'task-recovery',
  goal: '核对副作用',
  status: 'recovery',
  completedAt: '2026-11-28T08:04:00.000Z',
});

async function flushPromises() {
  await act(async () => {
    jest.advanceTimersByTime(0);
    await Promise.resolve();
    await Promise.resolve();
  });
}

type TasksProps = React.ComponentProps<typeof TasksScreen>;

async function renderTasks(overrides: Partial<TasksProps> = {}) {
  const onSheetOpenChange = jest.fn();
  const props: TasksProps = { visible: true, onSheetOpenChange, ...overrides };
  const utils = await render(
    <UiStateProvider>
      <TasksScreen {...props} />
    </UiStateProvider>
  );
  await flushPromises();
  return { utils, props, onSheetOpenChange };
}

async function addTimer(
  utils: Awaited<ReturnType<typeof render>>,
  time: string,
  label: string
) {
  await fireEvent.press(utils.getByLabelText('新建任务'));
  await fireEvent.changeText(utils.getByDisplayValue('08:00'), time);
  await fireEvent.changeText(utils.getByPlaceholderText('例如：早报摘要'), label);
  await fireEvent.press(utils.getByLabelText('添加任务'));
  await flushPromises();
}

beforeEach(() => {
  jest.useFakeTimers();
  mockApiFetch.mockReset();
  mockApiFetch.mockResolvedValue(jsonResponse({ tasks: [] }));
  jest.spyOn(Animated, 'timing').mockImplementation(() => {
    return {
      start: (callback?: (result: { finished: boolean }) => void) =>
        callback?.({ finished: true }),
      stop: () => undefined,
      reset: () => undefined,
    } as ReturnType<typeof Animated.timing>;
  });
});

afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('v9 独立任务页', () => {
  it('按真实状态分组并显示状态标签，页面透明、白卡且预留底部导航', async () => {
    mockApiFetch.mockResolvedValueOnce(
      jsonResponse({ tasks: [RUNNING, COMPLETED, FAILED, RECOVERY] })
    );
    const { utils } = await renderTasks();

    expect(mockApiFetch).toHaveBeenCalledWith(API_PATHS.agentTasks('memory', 30));
    const running = within(utils.getByTestId('tasks-running-section'));
    const completed = within(utils.getByTestId('tasks-completed-section'));
    expect(running.getByText('进行中')).toBeTruthy();
    expect(running.getByText('1')).toBeTruthy();
    expect(running.getByText(RUNNING.goal)).toBeTruthy();
    expect(running.getByText('执行中')).toBeTruthy();
    expect(running.queryByText(COMPLETED.goal)).toBeNull();

    expect(completed.getByText('已完成')).toBeTruthy();
    expect(completed.getByText('3')).toBeTruthy();
    expect(completed.getByText(COMPLETED.goal)).toBeTruthy();
    expect(completed.getByText('完成')).toBeTruthy();
    expect(completed.getByText(FAILED.goal)).toBeTruthy();
    expect(completed.getByText('失败')).toBeTruthy();
    expect(completed.getByText(RECOVERY.goal)).toBeTruthy();
    expect(completed.getByText('待核对')).toBeTruthy();

    expect(utils.getByTestId('tasks-running-card')).toHaveStyle({ backgroundColor: '#ffffff' });
    expect(utils.getByTestId('tasks-completed-card')).toHaveStyle({ backgroundColor: '#ffffff' });
    expect(utils.getByTestId('tasks-screen')).toHaveStyle({
      backgroundColor: 'transparent',
      position: 'absolute',
    });
    const scroll = utils.getByTestId('tasks-scroll');
    expect(scroll.props.showsVerticalScrollIndicator).toBe(false);
    const contentStyle = StyleSheet.flatten(scroll.props.contentContainerStyle);
    expect(contentStyle.paddingBottom).toBe(92);
  });

  it('真实任务为空时显示空态，不渲染模板演示任务', async () => {
    const { utils } = await renderTasks();

    expect(utils.getByText('进行中')).toBeTruthy();
    expect(utils.getByText('已完成')).toBeTruthy();
    expect(utils.getByText('定时任务')).toBeTruthy();
    expect(utils.getByText('暂无进行中的任务')).toBeTruthy();
    expect(utils.getByText('暂无已完成的任务')).toBeTruthy();
    expect(utils.getByText('暂无定时任务')).toBeTruthy();
    expect(utils.queryByText('审阅界面层级')).toBeNull();
    expect(utils.queryByText('早报摘要')).toBeNull();
    expect(utils.queryByText('62%')).toBeNull();
  });

  it('读取失败如实显示错误并提供重试', async () => {
    mockApiFetch.mockRejectedValueOnce(new Error('offline'));
    const { utils } = await renderTasks();

    expect(utils.getAllByText('任务读取失败，请稍后重试')).toHaveLength(2);
    await fireEvent.press(utils.getByLabelText('重试读取任务'));
    await flushPromises();
    expect(mockApiFetch).toHaveBeenCalledTimes(2);
    expect(utils.getByText('暂无进行中的任务')).toBeTruthy();
    expect(utils.getByText('暂无已完成的任务')).toBeTruthy();
  });

  it('新建入口打开现有 TaskAddSheet，添加后写入 useUi().tasks', async () => {
    const { utils, onSheetOpenChange } = await renderTasks();

    await fireEvent.press(utils.getByLabelText('新建任务'));
    expect(utils.getByText('添加定时任务')).toBeTruthy();
    expect(onSheetOpenChange).toHaveBeenLastCalledWith(true);

    await fireEvent.changeText(utils.getByDisplayValue('08:00'), '09:15');
    await fireEvent.changeText(utils.getByPlaceholderText('例如：早报摘要'), '周报整理');
    await fireEvent.press(utils.getByLabelText('添加任务'));
    await flushPromises();

    expect(utils.getByText('09:15')).toBeTruthy();
    expect(utils.getByText('周报整理')).toBeTruthy();
    expect(utils.getByLabelText('切换周报整理').props.accessibilityState?.checked).toBe(true);
    expect(onSheetOpenChange).toHaveBeenLastCalledWith(false);
  });

  it('定时任务开关调用 useUi().toggleTask 并更新 checked 状态', async () => {
    const { utils } = await renderTasks();
    await addTimer(utils, '21:30', '整理今天的选择');

    const toggle = utils.getByLabelText('切换整理今天的选择');
    expect(toggle.props.accessibilityState?.checked).toBe(true);
    await fireEvent.press(toggle);
    expect(utils.getByLabelText('切换整理今天的选择').props.accessibilityState?.checked).toBe(false);
    await fireEvent.press(utils.getByLabelText('切换整理今天的选择'));
    expect(utils.getByLabelText('切换整理今天的选择').props.accessibilityState?.checked).toBe(true);
  });

  it('点击真实任务打开 TaskDetailSheet，并通过 onSheetOpenChange 通知开合', async () => {
    mockApiFetch.mockResolvedValueOnce(jsonResponse({ tasks: [RUNNING] }));
    const { utils, onSheetOpenChange } = await renderTasks();

    await fireEvent.press(utils.getByLabelText(`查看任务：${RUNNING.goal}`));
    expect(utils.getByText('任务详情')).toBeTruthy();
    expect(utils.getByText('取消任务')).toBeTruthy();
    expect(onSheetOpenChange).toHaveBeenLastCalledWith(true);

    await fireEvent.press(utils.getByLabelText('关闭'));
    await flushPromises();
    expect(onSheetOpenChange).toHaveBeenLastCalledWith(false);
  });

  it('详情打开期间轮询最新状态，终态后取消入口同步收口', async () => {
    mockApiFetch
      .mockResolvedValueOnce(jsonResponse({ tasks: [RUNNING] }))
      .mockResolvedValueOnce(jsonResponse({ tasks: [{ ...COMPLETED, taskId: RUNNING.taskId }] }));
    const { utils, onSheetOpenChange } = await renderTasks();

    await fireEvent.press(utils.getByLabelText(`查看任务：${RUNNING.goal}`));
    expect(utils.getByText('取消任务')).toBeTruthy();
    await act(async () => {
      jest.advanceTimersByTime(6000);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockApiFetch).toHaveBeenCalledTimes(2);
    expect(utils.getAllByText('完成').length).toBeGreaterThan(0);
    expect(utils.getByText('该状态无法取消')).toBeTruthy();
    expect(onSheetOpenChange).toHaveBeenLastCalledWith(true);
  });

  it('复用现有取消详情逻辑，取消成功后关闭并刷新真实列表', async () => {
    mockApiFetch
      .mockResolvedValueOnce(jsonResponse({ tasks: [RUNNING] }))
      .mockResolvedValueOnce(jsonResponse({ task: { status: 'cancelled' } }))
      .mockResolvedValueOnce(jsonResponse({ tasks: [] }));
    const { utils, onSheetOpenChange } = await renderTasks();

    await fireEvent.press(utils.getByLabelText(`查看任务：${RUNNING.goal}`));
    await fireEvent.press(utils.getByText('取消任务'));
    await flushPromises();

    expect(mockApiFetch).toHaveBeenNthCalledWith(2, API_PATHS.agentTaskCancel(RUNNING.taskId), {
      method: 'POST',
    });
    expect(mockApiFetch).toHaveBeenNthCalledWith(3, API_PATHS.agentTasks('memory', 30));
    expect(utils.queryByLabelText(`查看任务：${RUNNING.goal}`)).toBeNull();
    expect(utils.getByText('暂无进行中的任务')).toBeTruthy();
    expect(onSheetOpenChange).toHaveBeenLastCalledWith(false);
  });

  it('仅 visible 时立即拉取并轮询，隐藏后停止请求', async () => {
    const onSheetOpenChange = jest.fn();
    const tree = (visible: boolean) => (
      <UiStateProvider>
        <TasksScreen visible={visible} onSheetOpenChange={onSheetOpenChange} />
      </UiStateProvider>
    );
    const utils = await render(tree(false));
    await flushPromises();
    expect(mockApiFetch).not.toHaveBeenCalled();

    await utils.rerender(tree(true));
    await flushPromises();
    expect(mockApiFetch).toHaveBeenCalledTimes(1);

    await utils.rerender(tree(false));
    await flushPromises();
    await act(async () => {
      jest.advanceTimersByTime(12_000);
      await Promise.resolve();
    });
    expect(mockApiFetch).toHaveBeenCalledTimes(1);

    await utils.rerender(tree(true));
    await flushPromises();
    expect(mockApiFetch).toHaveBeenCalledTimes(2);
    await act(async () => {
      jest.advanceTimersByTime(6000);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(mockApiFetch).toHaveBeenCalledTimes(3);
  });
});
