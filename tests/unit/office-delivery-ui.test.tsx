/// <reference types="jest" />
/**
 * 阶段 5C：办公交付的纯映射规则与卡片渲染。
 *
 * 覆盖验收矩阵里属于客户端的确定性规则：
 *   - 六态卡片归一（制作中 / 文件确认中 / 制作完成 / 制作失败 / 已取消 / 文件不可用）；
 *   - 制作请求载荷：确定性任务类型 + 服务端注入契约（载荷里绝不出现 expectedDeliverables）；
 *   - 同名冲突改名建议；
 *   - 预览截断提示；
 *   - 卡片在 ready / making / confirming 态的真实渲染（含文件名、预览与另存入口）。
 */
import React from 'react';
import { Animated } from 'react-native';
import { fireEvent, render, waitFor } from '@testing-library/react-native';

import { OfficeDeliveryCard } from '../../app/v9/components/chat/OfficeDeliveryCard';
import { TasksScreen } from '../../app/v9/screens/TasksScreen';
import { V9Toast } from '../../app/v9/components/primitives/Toast';
import { V9Provider } from '../../app/v9/V9Provider';
import type { V9OfficeDeliveryView, V9OfficeSource } from '../../app/v9/backend/types';

jest.mock('expo-sharing', () => ({
  isAvailableAsync: jest.fn().mockResolvedValue(false),
}));
jest.mock('expo-file-system', () => ({
  File: jest.fn(),
  Paths: { cache: '/tmp' },
}));

import {
  buildOfficeTaskPayload,
  nextOfficeFileName,
  OFFICE_DELIVERY_STATE_LABEL,
  previewTruncateNote,
  toOfficeDeliveryView,
  toOfficePreviewView,
} from '../../lib/adapters/office-files';
import type { OfficeDeliveryDto, OfficeTaskDto } from '../../lib/api/office-files';

function taskOf(overrides: Partial<OfficeTaskDto> = {}): OfficeTaskDto {
  return {
    taskId: 'task_office_1',
    taskType: 'office.file.generate',
    status: 'running',
    parentSessionId: 's1',
    parentMessageId: null,
    errorCode: null,
    expectedDeliverables: ['office.bundle.v1'],
    ...overrides,
  };
}

function deliveryOf(overrides: Partial<OfficeDeliveryDto> = {}): OfficeDeliveryDto {
  return {
    taskId: 'task_office_1',
    status: 'running',
    deliveryState: 'empty',
    fileCount: 0,
    files: [],
    ...overrides,
  };
}

function readyDelivery(): OfficeDeliveryDto {
  return deliveryOf({
    status: 'completed',
    deliveryState: 'ready',
    fileCount: 2,
    files: [
      {
        fileId: 'f_md',
        name: '会议纪要.md',
        format: 'md',
        mime: 'text/markdown; charset=utf-8',
        sizeBytes: 64,
        previewable: true,
      },
      {
        fileId: 'f_csv',
        name: '行动项.csv',
        format: 'csv',
        mime: 'text/csv; charset=utf-8',
        sizeBytes: 92,
        previewable: true,
      },
    ],
  });
}

function sourceOf(overrides: Partial<V9OfficeSource> = {}): V9OfficeSource {
  const base: V9OfficeSource = {
    isEnabled: jest.fn().mockResolvedValue(true),
    listSessionDeliveries: jest.fn().mockResolvedValue([]),
    listForTask: jest.fn().mockResolvedValue(null),
    preview: jest.fn().mockResolvedValue({
      fileId: 'f_md',
      name: '会议纪要.md',
      format: 'md',
      mime: 'text/markdown; charset=utf-8',
      sizeBytes: 64,
      sizeLabel: '64 B',
      kind: 'text' as const,
      text: '# 会议纪要',
      columns: [],
      rows: [],
      truncated: false,
      rowCount: 0,
      columnCount: 0,
    }),
    download: jest.fn().mockResolvedValue(undefined),
    saveToWorkspace: jest.fn().mockResolvedValue({ path: '交付/会议纪要.md', idempotent: false }),
    createTask: jest.fn().mockResolvedValue({ taskId: 'task_new' }),
    subscribeTaskEvents: jest.fn().mockResolvedValue(undefined),
  };
  return { ...base, ...overrides };
}

async function renderCard(delivery: V9OfficeDeliveryView, officeSource: V9OfficeSource, onToast = jest.fn()) {
  // RNTL 14 的 render 是 async：必须 await，否则拿到的是 Promise，没有查询函数。
  return await render(
    <V9Provider>
      <OfficeDeliveryCard
        delivery={delivery}
        officeSource={officeSource}
        onToast={onToast}
      />
    </V9Provider>
  );
}

describe('交付卡片六态归一（toOfficeDeliveryView）', () => {
  it('进行中任务一律显示「制作中」，无论交付状态是什么', () => {
    for (const status of ['queued', 'accepted', 'running', 'retrying', 'waiting_approval']) {
      const view = toOfficeDeliveryView(taskOf({ status }), deliveryOf({ status }));
      expect(view.state).toBe('making');
      expect(view.stateLabel).toBe(OFFICE_DELIVERY_STATE_LABEL.making);
      expect(view.files).toHaveLength(0);
    }
  });

  it('completed + ready：制作完成并展示真实文件名与大小', () => {
    const view = toOfficeDeliveryView(
      taskOf({ status: 'completed' }),
      readyDelivery()
    );
    expect(view.state).toBe('ready');
    expect(view.fileCount).toBe(2);
    expect(view.files.map((file) => file.name)).toEqual(['会议纪要.md', '行动项.csv']);
    expect(view.files[0].sizeLabel).toBe('64 B');
  });

  it('completed + confirming：文件确认中', () => {
    const view = toOfficeDeliveryView(
      taskOf({ status: 'completed' }),
      deliveryOf({ status: 'completed', deliveryState: 'confirming', message: '文件确认中，请稍后刷新。' })
    );
    expect(view.state).toBe('confirming');
    expect(view.message).toContain('确认中');
    expect(view.files).toHaveLength(0);
  });

  it('completed + unavailable/empty：文件不可用', () => {
    const unavailable = toOfficeDeliveryView(
      taskOf({ status: 'completed' }),
      deliveryOf({ status: 'completed', deliveryState: 'unavailable', message: '交付文件不可用（缺失或损坏），请重新制作。' })
    );
    expect(unavailable.state).toBe('unavailable');
    const empty = toOfficeDeliveryView(
      taskOf({ status: 'completed' }),
      deliveryOf({ status: 'completed', deliveryState: 'empty' })
    );
    expect(empty.state).toBe('unavailable');
  });

  it('failed：制作失败，契约拦截给出明确原因', () => {
    const view = toOfficeDeliveryView(
      taskOf({ status: 'failed', errorCode: 'office_delivery_missing' }),
      deliveryOf({ status: 'failed', deliveryState: 'empty' })
    );
    expect(view.state).toBe('failed');
    expect(view.message).toContain('已被服务端拦截');
  });

  it('cancelled / timed_out：已取消', () => {
    const cancelled = toOfficeDeliveryView(
      taskOf({ status: 'cancelled' }),
      deliveryOf({ status: 'cancelled', deliveryState: 'empty' })
    );
    const timedOut = toOfficeDeliveryView(
      taskOf({ status: 'timed_out' }),
      deliveryOf({ status: 'timed_out', deliveryState: 'empty' })
    );
    expect(cancelled.state).toBe('cancelled');
    expect(timedOut.state).toBe('cancelled');
  });

  it('状态查询失败：refreshFailed 标记为真，message 提示重试，不伪装成其它状态', () => {
    const view = toOfficeDeliveryView(
      taskOf({ status: 'completed' }),
      deliveryOf({
        status: 'completed',
        deliveryState: 'unavailable',
        refreshFailed: true,
        message: '交付状态读取失败，请点击重试。',
      })
    );
    expect(view.refreshFailed).toBe(true);
    expect(view.message).toContain('重试');
  });
});

describe('制作请求载荷（buildOfficeTaskPayload）', () => {
  it('确定性任务类型 + 服务端契约：载荷里绝不出现 expectedDeliverables', () => {
    const payload = buildOfficeTaskPayload({
      sessionId: 's1',
      parentMessageId: null,
      goal: '整理会议纪要',
      files: [
        { name: '会议纪要.md', format: 'md' },
        { name: '行动项.csv', format: 'csv' },
      ],
      clientMessageId: 'office-123-abc',
    });
    expect(payload.agentId).toBe('executor');
    expect(payload.taskType).toBe('office.file.generate');
    expect(JSON.stringify(payload).includes('expectedDeliverables')).toBe(false);
    expect(payload.idempotencyKey).toBe('office-123-abc');
    expect(payload.parentSessionId).toBe('s1');
    expect(payload.parentMessageId).toBeNull();
    expect(payload.context).toContain('2 个文件');
    expect(payload.context).toContain('会议纪要.md');
  });

  it('同一次提交的重试复用同一份载荷（幂等键稳定）', () => {
    const input = {
      sessionId: 's1',
      parentMessageId: null,
      goal: 'x',
      files: [{ name: 'a.md', format: 'md' as const }],
      clientMessageId: 'stable-key',
    };
    expect(buildOfficeTaskPayload(input)).toEqual(buildOfficeTaskPayload(input));
  });
});

describe('另存冲突改名建议（nextOfficeFileName）', () => {
  it('同名冲突给出 (2) 后缀，并跳过已存在的名字', () => {
    expect(nextOfficeFileName('会议纪要.md')).toBe('会议纪要 (2).md');
    expect(nextOfficeFileName('a.md', ['a (2).md'])).toBe('a (3).md');
    expect(nextOfficeFileName('无扩展名')).toBe('无扩展名 (2)');
  });
});

describe('预览截断提示（previewTruncateNote / toOfficePreviewView）', () => {
  it('未截断不提示', () => {
    const view = toOfficePreviewView({
      fileId: 'f',
      name: 'a.md',
      format: 'md',
      mime: 'text/markdown; charset=utf-8',
      sizeBytes: 10,
      kind: 'text',
      text: '内容',
      truncated: false,
    });
    expect(previewTruncateNote(view)).toBe('');
  });

  it('表格截断说明行列数，文本截断说明字节预算', () => {
    const table = toOfficePreviewView({
      fileId: 'f',
      name: 'a.csv',
      format: 'csv',
      mime: 'text/csv; charset=utf-8',
      sizeBytes: 90000,
      kind: 'table',
      columns: ['事项'],
      rows: [],
      truncated: true,
      rowCount: 150,
      columnCount: 2,
    });
    expect(previewTruncateNote(table)).toContain('100 行');
    expect(previewTruncateNote(table)).toContain('150');

    const text = toOfficePreviewView({
      fileId: 'f',
      name: 'a.md',
      format: 'md',
      mime: 'text/markdown; charset=utf-8',
      sizeBytes: 90000,
      kind: 'text',
      text: '内容',
      truncated: true,
    });
    expect(previewTruncateNote(text)).toContain('64 KB');
  });
});

describe('交付卡片渲染（OfficeDeliveryCard）', () => {
  it('ready 态展示真实文件名/格式/大小，并提供预览、下载、另存入口', async () => {
    const officeSource = sourceOf();
    const utils = await renderCard(
      toOfficeDeliveryView(taskOf({ status: 'completed' }), readyDelivery()),
      officeSource
    );

    await waitFor(() => expect(utils.getByTestId('office:file-name:f_md')).toBeTruthy());
    expect(utils.getByText('制作完成')).toBeTruthy();
    expect(utils.getByText('会议纪要.md')).toBeTruthy();
    expect(utils.getByText('Markdown · 64 B')).toBeTruthy();
    expect(utils.getByTestId('office:preview:f_md')).toBeTruthy();
    expect(utils.getByTestId('office:download:f_md')).toBeTruthy();
    expect(utils.getByTestId('office:save:f_md')).toBeTruthy();

    fireEvent.press(utils.getByTestId('office:preview:f_md'));
    await waitFor(() => expect(utils.getByTestId('office:preview-sheet')).toBeTruthy());
    expect(utils.getByText('# 会议纪要')).toBeTruthy();
  });

  it('making 态只有状态与提示，没有文件操作入口', async () => {
    const utils = await renderCard(
      toOfficeDeliveryView(taskOf({ status: 'running' }), deliveryOf()),
      sourceOf()
    );
    expect(utils.getByText('制作中')).toBeTruthy();
    expect(utils.queryByTestId('office:download:f_md')).toBeNull();
    expect(utils.queryByTestId('office:save:f_md')).toBeNull();
  });

  it('confirming 态展示「文件确认中」，不提供下载', async () => {
    const utils = await renderCard(
      toOfficeDeliveryView(
        taskOf({ status: 'completed' }),
        deliveryOf({ status: 'completed', deliveryState: 'confirming', message: '文件确认中，请稍后刷新。' })
      ),
      sourceOf()
    );
    expect(utils.getByText('文件确认中')).toBeTruthy();
    expect(utils.queryByTestId('office:download:f_md')).toBeNull();
  });

  it('另存同名冲突时出现改名输入框，绝不静默覆盖', async () => {
    const conflictError = Object.assign(new Error('工作区已有同名文件且内容不同，请改名后重试'), {
      code: 'office_save_conflict',
      existingPath: '交付/会议纪要.md',
    });
    const officeSource = sourceOf({
      saveToWorkspace: jest.fn().mockRejectedValue(conflictError),
    });
    const onToast = jest.fn();
    const utils = await renderCard(
      toOfficeDeliveryView(taskOf({ status: 'completed' }), readyDelivery()),
      officeSource,
      onToast
    );

    await waitFor(() => expect(utils.getByTestId('office:save:f_md')).toBeTruthy());
    fireEvent.press(utils.getByTestId('office:save:f_md'));
    await waitFor(() => expect(utils.getByTestId('office:save-directory')).toBeTruthy());
    fireEvent.press(utils.getByTestId('office:conflict-save'));
    await waitFor(() => expect(utils.getByTestId('office:conflict-name')).toBeTruthy());
    expect(onToast).toHaveBeenCalledWith(
      expect.stringContaining('同名文件')
    );
    const input = utils.getByTestId('office:conflict-name');
    expect(input.props.value).toBe('会议纪要 (2).md');
    expect(utils.getByTestId('office:conflict-save')).toBeTruthy();
  });
});

describe('任务中心（办公交付领取）', () => {
  beforeEach(() => {
    jest.spyOn(Animated, 'timing').mockImplementation(
      (() => ({ start: (cb?: (r: { finished: boolean }) => void) => cb?.({ finished: true }), stop: () => undefined, reset: () => undefined }) as unknown as ReturnType<typeof Animated.timing>)
    );
  });

  it('已完成办公任务可点开交付详情并展示文件列表；不显示停止任务按钮', async () => {
    jest.spyOn(Animated, 'timing').mockImplementation(
      (() => ({ start: (cb?: (r: { finished: boolean }) => void) => cb?.({ finished: true }), stop: () => undefined, reset: () => undefined }) as unknown as ReturnType<typeof Animated.timing>)
    );

    const ready = toOfficeDeliveryView(
      taskOf({ status: 'completed', taskId: 'task_center_1' }),
      readyDelivery().files
        ? {
            ...readyDelivery(),
            taskId: 'task_center_1',
          }
        : readyDelivery()
    );
    const officeSource = sourceOf({
      listForTask: jest.fn().mockResolvedValue(ready),
    });
    const resultEmitter: { current: ((events: unknown[]) => void) | null } = { current: null };
    const taskSource: import('../../app/v9/backend/types').V9TaskSource = {
      listActive: jest.fn().mockResolvedValue([]),
      listDone: jest.fn().mockResolvedValue([
        {
          id: 'task_plain_2',
          title: '普通整理任务',
          agent: 'executor',
          badge: 'EX',
          status: '结果已回传',
        },
        {
          id: 'task_center_1',
          title: '整理会议纪要与行动项',
          agent: 'executor',
          badge: 'EX',
          status: '结果已回传',
          taskType: 'office.file.generate',
        },
      ]),
      cancel: jest.fn(),
      // SSE 只触发刷新：结果事件覆盖查询接口的行时不得丢掉 taskType。
      subscribeResults: jest.fn(async (onEvent: (events: unknown[]) => void) => {
        resultEmitter.current = onEvent as (events: unknown[]) => void;
      }),
    };

    const { default: safeAreaMock } = jest.requireActual(
      'react-native-safe-area-context/jest/mock'
    );
    const utils = await render(
      <SafeAreaProviderStub mock={safeAreaMock}>
        <V9Provider>
          <TasksScreen taskSource={taskSource} approvalSource={undefined} officeSource={officeSource} />
          <V9Toast />
        </V9Provider>
      </SafeAreaProviderStub>
    );

    await waitFor(() => expect(utils.getByTestId('tasks:completed-task')).toBeTruthy());
    // 普通任务不可点开交付详情（SSE 前 index 0 是普通任务）
    fireEvent.press(utils.getByTestId('tasks:completed-task'));
    expect(utils.queryByTestId('tasks:office-detail')).toBeNull();

    // SSE 结果事件到达后，办公任务的领取入口仍必须存在。
    await waitFor(() => expect(resultEmitter.current).not.toBeNull());
    resultEmitter.current?.([{ type: 'result', taskId: 'task_center_1', summary: '结果摘要' }]);
    await waitFor(() => expect(utils.getByText('领取文件')).toBeTruthy());

    // 办公任务点开 → 交付详情，展示文件名；没有停止任务按钮
    // 结果事件会把该行插到已完成列表首行，因此此刻 index 0 是办公任务。
    fireEvent.press(utils.getByTestId('tasks:completed-task'));
    await waitFor(() => expect(utils.getByTestId('tasks:office-detail')).toBeTruthy());
    await waitFor(() => expect(utils.getByText('会议纪要.md')).toBeTruthy());
    expect(utils.getByTestId('office:download:f_md')).toBeTruthy();
    expect(utils.queryByTestId('tasks:task-stop')).toBeNull();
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
