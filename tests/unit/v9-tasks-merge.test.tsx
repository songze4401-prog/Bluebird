/// <reference types="jest" />
/**
 * 阶段 5C 验收 P1-1：任务页「查询」与「结果 SSE」乱序到达。
 *
 * 旧实现只处理「查询先返回、SSE 后到达」：SSE 先到时先建一条占位记录，
 * listDone 返回后按 ID 去重丢弃查询行，导致 taskType / 标题 / 执行者永远补不上，
 * 办公交付任务的「领取文件」入口随之消失。
 *
 * 这里同时覆盖纯合并规则与真实 TasksScreen 渲染：
 *   - SSE 先到 → 查询补齐元数据；
 *   - 查询先到 → SSE 覆盖状态与结果；
 *   - 重复事件只保留一行；
 *   - 迟到的查询响应不得让 SSE 的终态/结果倒退。
 */
import React from 'react';
import { Animated } from 'react-native';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';

import { TasksScreen } from '../../app/v9/screens/TasksScreen';
import { V9Toast } from '../../app/v9/components/primitives/Toast';
import { V9Provider } from '../../app/v9/V9Provider';
import type {
  V9AgentResultEvent,
  V9OfficeDeliveryView,
  V9OfficeSource,
  V9TaskSource,
  V9TaskView,
} from '../../app/v9/backend/types';
import {
  applyTaskMeta,
  liveResultOf,
  mergeQueryTasks,
  upsertLiveTask,
} from '../../app/v9/data/task-merge';

function taskRow(overrides: Partial<V9TaskView> = {}): V9TaskView {
  return {
    id: 'task-1',
    title: '子 Agent 任务',
    agent: 'Agent',
    badge: 'AG',
    status: '结果已回传',
    ...overrides,
  };
}

function officeDelivery(taskId: string): V9OfficeDeliveryView {
  return {
    taskId,
    taskType: 'office.file.generate',
    state: 'ready',
    stateLabel: '制作完成',
    message: '文件已生成，可预览或下载。',
    fileCount: 1,
    files: [
      {
        fileId: 'f_md',
        name: '会议纪要.md',
        format: 'md',
        mime: 'text/markdown; charset=utf-8',
        sizeBytes: 64,
        sizeLabel: '64 B',
        previewable: true,
      },
    ],
  };
}

function officeSourceOf(): V9OfficeSource {
  return {
    isEnabled: jest.fn().mockResolvedValue(true),
    listSessionDeliveries: jest.fn().mockResolvedValue({ deliveries: [], nextCursor: null }),
    listForTask: jest.fn().mockResolvedValue(officeDelivery('task-1')),
    preview: jest.fn(),
    download: jest.fn(),
    saveToWorkspace: jest.fn(),
    subscribeTaskEvents: jest.fn().mockResolvedValue(undefined),
    createTask: jest.fn(),
  } as unknown as V9OfficeSource;
}

describe('任务合并规则（task-merge）', () => {
  it('SSE 先到达的占位行：查询补齐 taskType / 标题 / 执行者，结果保留', () => {
    const live = new Map([['task-1', { status: '结果已回传', result: '结果摘要' }]]);
    const merged = mergeQueryTasks(
      [taskRow({ result: '结果摘要' })],
      [
        taskRow({
          title: '整理会议纪要与行动项',
          agent: '执行 Agent',
          badge: 'EX',
          taskType: 'office.file.generate',
        }),
      ],
      live
    );

    expect(merged).toHaveLength(1);
    expect(merged[0].title).toBe('整理会议纪要与行动项');
    expect(merged[0].agent).toBe('执行 Agent');
    expect(merged[0].badge).toBe('EX');
    expect(merged[0].taskType).toBe('office.file.generate');
    expect(merged[0].result).toBe('结果摘要');
  });

  it('迟到的查询响应不得让 SSE 终态/结果倒退', () => {
    const live = new Map([['task-1', { status: '投递失败', result: '结果投递失败' }]]);
    const merged = mergeQueryTasks(
      [taskRow({ status: '投递失败', result: '结果投递失败' })],
      [taskRow({ status: '结果已回传', taskType: 'office.file.generate' })],
      live
    );
    expect(merged[0].status).toBe('投递失败');
    expect(merged[0].result).toBe('结果投递失败');
    expect(merged[0].taskType).toBe('office.file.generate');
  });

  it('重复结果事件只保留一行，最新事件覆盖旧结果', () => {
    const first: V9AgentResultEvent = {
      type: 'result',
      taskId: 'task-1',
      status: 'completed',
      summary: '第一次',
    };
    const second: V9AgentResultEvent = {
      type: 'delivery_failed',
      taskId: 'task-1',
      summary: '投递失败',
    };
    let rows = upsertLiveTask([], first);
    rows = upsertLiveTask(rows, second);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('投递失败');
    expect(rows[0].result).toBe('投递失败');
    expect(liveResultOf(first).status).toBe('结果已回传');
  });

  it('进行中列表也能补齐已完成的占位行', () => {
    const rows = applyTaskMeta(
      [taskRow()],
      [
        taskRow({
          title: '整理会议纪要',
          agent: '执行 Agent',
          badge: 'EX',
          taskType: 'office.file.generate',
        }),
      ]
    );
    expect(rows[0].title).toBe('整理会议纪要');
    expect(rows[0].taskType).toBe('office.file.generate');
  });
});

describe('任务页乱序到达（TasksScreen）', () => {
  beforeEach(() => {
    jest.spyOn(Animated, 'timing').mockImplementation(
      (() => ({
        start: (callback?: (result: { finished: boolean }) => void) =>
          callback?.({ finished: true }),
        stop: () => undefined,
        reset: () => undefined,
      }) as unknown as ReturnType<typeof Animated.timing>)
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('SSE 先到达：listDone 返回后补齐元数据，领取入口出现且只有一行', async () => {
    let resolveDone!: (rows: V9TaskView[]) => void;
    const done = new Promise<V9TaskView[]>((resolve) => {
      resolveDone = resolve;
    });
    const emitter: { current: ((events: V9AgentResultEvent[]) => void) | null } = {
      current: null,
    };
    const taskSource: V9TaskSource = {
      listActive: jest.fn().mockResolvedValue([]),
      listDone: jest.fn(() => done),
      cancel: jest.fn(),
      subscribeResults: jest.fn(async (onEvent) => {
        emitter.current = onEvent;
      }),
    };
    const officeSource = officeSourceOf();

    const { default: safeAreaMock } = jest.requireActual(
      'react-native-safe-area-context/jest/mock'
    );
    const utils = await render(
      <SafeAreaProviderStub mock={safeAreaMock}>
        <V9Provider>
          <TasksScreen taskSource={taskSource} officeSource={officeSource} />
          <V9Toast />
        </V9Provider>
      </SafeAreaProviderStub>
    );

    await waitFor(() => expect(emitter.current).not.toBeNull());
    // SSE 先到：此时查询还没返回，只能显示占位标题。
    await act(async () => {
      emitter.current?.([
        { type: 'result', taskId: 'task-1', status: 'completed', summary: '结果摘要' },
      ]);
    });
    await waitFor(() => expect(utils.getByText('子 Agent 任务')).toBeTruthy());

    // 查询随后返回：按 taskId 合并而不是按 ID 去重丢弃。
    resolveDone([
      taskRow({
        title: '整理会议纪要与行动项',
        agent: '执行 Agent',
        badge: 'EX',
        taskType: 'office.file.generate',
      }),
    ]);

    await waitFor(() => expect(utils.getByText('整理会议纪要与行动项')).toBeTruthy());
    expect(utils.getByText('领取文件')).toBeTruthy();
    expect(utils.getAllByTestId('tasks:result:task-1')).toHaveLength(1);

    // 办公任务仍可点开交付详情（元数据补齐后入口没丢）。
    fireEvent.press(utils.getByTestId('tasks:completed-task'));
    await waitFor(() => expect(officeSource.listForTask).toHaveBeenCalledWith('task-1'));
  });

  it('查询先到达：SSE 只覆盖状态与结果，元数据保持不变', async () => {
    const emitter: { current: ((events: V9AgentResultEvent[]) => void) | null } = {
      current: null,
    };
    const taskSource: V9TaskSource = {
      listActive: jest.fn().mockResolvedValue([]),
      listDone: jest.fn().mockResolvedValue([
        taskRow({
          title: '整理会议纪要与行动项',
          agent: '执行 Agent',
          badge: 'EX',
          taskType: 'office.file.generate',
        }),
      ]),
      cancel: jest.fn(),
      subscribeResults: jest.fn(async (onEvent) => {
        emitter.current = onEvent;
      }),
    };

    const { default: safeAreaMock } = jest.requireActual(
      'react-native-safe-area-context/jest/mock'
    );
    const utils = await render(
      <SafeAreaProviderStub mock={safeAreaMock}>
        <V9Provider>
          <TasksScreen taskSource={taskSource} officeSource={officeSourceOf()} />
          <V9Toast />
        </V9Provider>
      </SafeAreaProviderStub>
    );

    await waitFor(() => expect(utils.getByText('整理会议纪要与行动项')).toBeTruthy());
    await waitFor(() => expect(emitter.current).not.toBeNull());
    await act(async () => {
      emitter.current?.([
        { type: 'delivery_failed', taskId: 'task-1', summary: '结果投递失败' },
      ]);
    });

    await waitFor(() =>
      expect(utils.getByTestId('tasks:result:task-1').props.children).toBe('结果投递失败')
    );
    expect(utils.getAllByText(/投递失败/).length).toBeGreaterThanOrEqual(1);
    expect(utils.getByText('整理会议纪要与行动项')).toBeTruthy();
    expect(utils.getByText('领取文件')).toBeTruthy();
    expect(utils.getAllByTestId('tasks:result:task-1')).toHaveLength(1);
  });
});

/** TasksScreen 的测试需要 SafeAreaProvider；这里用官方 jest mock 包一层。 */
function SafeAreaProviderStub({
  mock,
  children,
}: {
  mock: { SafeAreaProvider: React.ComponentType<{ children: React.ReactNode }> };
  children: React.ReactNode;
}) {
  const { SafeAreaProvider } = mock;
  return React.createElement(SafeAreaProvider, null, children);
}
