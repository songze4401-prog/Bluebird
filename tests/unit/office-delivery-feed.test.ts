/// <reference types="jest" />
/**
 * 阶段 5C 验收 P1-2：聊天办公交付列表的跨会话竞态。
 *
 * 覆盖验收矩阵要求的五种情形：
 *   - A→B：切换会话立即清空，A 的迟到响应不得落进 B；
 *   - A→B→A：第一次 A 的迟到响应不得覆盖第二次 A；
 *   - 同会话多次刷新：旧响应不得覆盖新响应；
 *   - 查询失败：保持现状并给出提示，后续成功刷新仍能落地；
 *   - SSE 重连：snapshot 重复刷新不产生重复卡片，也不会串会话。
 */
import { act, renderHook } from '@testing-library/react-native';

import { useOfficeDeliveryFeed } from '../../app/v9/data/office-delivery-feed';
import type {
  V9OfficeDeliveryPage,
  V9OfficeDeliveryView,
  V9OfficeSource,
} from '../../app/v9/backend/types';

function delivery(taskId: string): V9OfficeDeliveryView {
  return {
    taskId,
    taskType: 'office.file.generate',
    state: 'ready',
    stateLabel: '制作完成',
    message: '文件已生成，可预览或下载。',
    fileCount: 0,
    files: [],
  };
}

function page(taskIds: string[], nextCursor: string | null = null): V9OfficeDeliveryPage {
  return { deliveries: taskIds.map(delivery), nextCursor };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type Pending = ReturnType<typeof deferred<V9OfficeDeliveryPage>>;

function makeSource() {
  const calls: { sessionId: string; cursor: string | null }[] = [];
  const pending: Pending[] = [];
  const listSessionDeliveries = jest.fn(
    (sessionId: string, options?: { cursor?: string | null }) => {
      calls.push({ sessionId, cursor: options?.cursor ?? null });
      const next = deferred<V9OfficeDeliveryPage>();
      pending.push(next);
      return next.promise;
    }
  );
  const source = {
    isEnabled: jest.fn().mockResolvedValue(true),
    listSessionDeliveries,
    listForTask: jest.fn().mockResolvedValue(null),
    preview: jest.fn(),
    download: jest.fn(),
    saveToWorkspace: jest.fn(),
    subscribeTaskEvents: jest.fn().mockResolvedValue(undefined),
    createTask: jest.fn(),
  } as unknown as V9OfficeSource;
  return { source, calls, pending };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
  });
}

describe('办公交付列表竞态（useOfficeDeliveryFeed）', () => {
  it('A→B：切换立即清空，A 的迟到响应不会落进 B', async () => {
    const { source, pending } = makeSource();
    const { result } = await renderHook(() => useOfficeDeliveryFeed(source));

    await act(async () => result.current.begin('A', 1));
    expect(result.current.deliveries).toEqual([]);

    await act(async () => result.current.begin('B', 2));
    // 切换后立刻是空列表：不会短暂显示 A 的卡片。
    expect(result.current.sessionId).toBe('B');
    expect(result.current.deliveries).toEqual([]);

    pending[0].resolve(page(['task-a']));
    await flush();
    expect(result.current.deliveries).toEqual([]);

    pending[1].resolve(page(['task-b']));
    await flush();
    expect(result.current.deliveries.map((row) => row.taskId)).toEqual(['task-b']);
  });

  it('A→B→A：第一次 A 的迟到响应不覆盖第二次 A', async () => {
    const { source, pending, calls } = makeSource();
    const { result } = await renderHook(() => useOfficeDeliveryFeed(source));

    await act(async () => result.current.begin('A', 1));
    await act(async () => result.current.begin('B', 2));
    await act(async () => result.current.begin('A', 3));
    expect(calls.map((call) => call.sessionId)).toEqual(['A', 'B', 'A']);

    pending[0].resolve(page(['task-a-stale']));
    await flush();
    expect(result.current.deliveries).toEqual([]);

    pending[2].resolve(page(['task-a-fresh']));
    await flush();
    expect(result.current.deliveries.map((row) => row.taskId)).toEqual(['task-a-fresh']);
  });

  it('同会话多次刷新：后发请求胜出，旧响应被丢弃', async () => {
    const { source, pending } = makeSource();
    const { result } = await renderHook(() => useOfficeDeliveryFeed(source));

    await act(async () => result.current.begin('A', 1));
    pending[0].resolve(page(['task-1']));
    await flush();

    await act(async () => result.current.refresh());
    await act(async () => result.current.refresh());
    // 第二次刷新的响应先回来
    pending[2].resolve(page(['task-2']));
    await flush();
    expect(result.current.deliveries.map((row) => row.taskId)).toEqual(['task-2', 'task-1']);

    // 第一次刷新的旧响应迟到：不得把 task-2 覆盖掉
    pending[1].resolve(page(['task-old']));
    await flush();
    expect(result.current.deliveries.map((row) => row.taskId)).toEqual(['task-2', 'task-1']);
  });

  it('查询失败保持现状，后续成功刷新仍能落地', async () => {
    const { source, pending } = makeSource();
    const onError = jest.fn();
    const { result } = await renderHook(() => useOfficeDeliveryFeed(source, onError));

    await act(async () => result.current.begin('A', 1));
    pending[0].resolve(page(['task-1']));
    await flush();

    await act(async () => result.current.refresh());
    pending[1].reject(new Error('network'));
    await flush();
    expect(result.current.deliveries.map((row) => row.taskId)).toEqual(['task-1']);
    expect(onError).toHaveBeenCalledWith('交付文件加载失败');

    await act(async () => result.current.refresh());
    pending[2].resolve(page(['task-2']));
    await flush();
    expect(result.current.deliveries.map((row) => row.taskId)).toEqual(['task-2', 'task-1']);
  });

  it('SSE 重连：重复 snapshot 不产生重复卡片，也不会串到新会话', async () => {
    const { source, pending } = makeSource();
    const { result } = await renderHook(() => useOfficeDeliveryFeed(source));

    await act(async () => result.current.begin('A', 1));
    pending[0].resolve(page(['task-1']));
    await flush();

    // 重连后的 snapshot 刷新：同一条任务只保留一行
    await act(async () => result.current.refresh());
    pending[1].resolve(page(['task-1', 'task-2']));
    await flush();
    expect(result.current.deliveries.map((row) => row.taskId)).toEqual(['task-1', 'task-2']);

    // 切到 B 之后，旧连接触发的刷新只能刷 B（这里 B 还没有数据）
    await act(async () => result.current.begin('B', 2));
    await act(async () => result.current.refresh());
    pending[3].resolve(page([]));
    await flush();
    expect(result.current.sessionId).toBe('B');
    expect(result.current.deliveries).toEqual([]);
  });

  it('服务端游标分页：加载更早的交付并去重', async () => {
    const { source, pending, calls } = makeSource();
    const { result } = await renderHook(() => useOfficeDeliveryFeed(source));

    await act(async () => result.current.begin('A', 1));
    pending[0].resolve(page(['task-3'], 'cursor-1'));
    await flush();
    expect(result.current.nextCursor).toBe('cursor-1');

    await act(async () => result.current.loadMore());
    expect(calls[1]).toEqual({ sessionId: 'A', cursor: 'cursor-1' });
    pending[1].resolve(page(['task-2', 'task-1'], null));
    await flush();
    expect(result.current.deliveries.map((row) => row.taskId)).toEqual([
      'task-3',
      'task-2',
      'task-1',
    ]);
    expect(result.current.nextCursor).toBeNull();

    // 已到末尾：不再发请求
    await act(async () => result.current.loadMore());
    expect(calls).toHaveLength(2);
  });
});
