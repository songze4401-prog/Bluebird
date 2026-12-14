/**
 * 办公交付列表的数据源状态机（阶段 5C 验收 P1-2 / P2-2）。
 *
 * 交付卡片以查询接口为权威数据源，SSE 只触发刷新。刷新有三个竞争来源：
 *   1. 切换会话（A→B→A）；
 *   2. 同一会话内的多次刷新（SSE 事件密集到达、用户点重试）；
 *   3. 断线重连后的 snapshot 刷新。
 *
 * 约束：
 *   - 切换会话立即清空旧交付列表，不能让上一个会话的卡片停留在新会话里；
 *   - 旧请求迟到不得覆盖新会话（按会话 id + 代次校验）；
 *   - 同会话内旧响应不得覆盖新响应（按请求序号校验，后发请求胜出）；
 *   - 查询失败保持现状（卡片自带重试入口），不清空已展示的交付。
 *
 * 代次（epoch）由聊天页的阶段 1 generation 传入：beginSession 自增 generation
 * 之后立刻调用 begin()，因此 A→B→A 的第一次 A 的迟到响应会被代次挡掉。
 * 请求序号是第二道闸：同一代次内也允许「后发请求覆盖先发请求」。
 */
import { useCallback, useEffect, useRef, useState } from 'react';

import type { V9OfficeDeliveryView, V9OfficeSource } from '../backend/types';

/** 每次向服务端要多少条交付任务（服务端按任务类型过滤后再分页）。 */
export const OFFICE_DELIVERY_PAGE_SIZE = 20;

export interface OfficeDeliveryFeedState {
  /** 当前列表归属的会话；null 表示尚未绑定会话。 */
  sessionId: string | null;
  deliveries: V9OfficeDeliveryView[];
  /** 下一页游标；null 表示已到末尾。 */
  nextCursor: string | null;
  /** 正在加载更早的交付。 */
  loadingMore: boolean;
}

export interface OfficeDeliveryFeed extends OfficeDeliveryFeedState {
  /**
   * 切换会话：立即清空列表并拉取第一页。
   * epoch 传入聊天页的 generation，迟到响应按代次拒绝。
   */
  begin(sessionId: string | null, epoch?: number): void;
  /** 幂等绑定：同一会话重复调用不重新拉取（用于组件重新挂载）。 */
  ensure(sessionId: string | null, epoch?: number): void;
  /** 重新拉取第一页（SSE 事件 / 用户点重试 / 制作任务创建后）。 */
  refresh(): void;
  /** 拉取更早的一页（服务端游标分页）。 */
  loadMore(): void;
}

const EMPTY_STATE: OfficeDeliveryFeedState = {
  sessionId: null,
  deliveries: [],
  nextCursor: null,
  loadingMore: false,
};

/** 第一页刷新：新数据在前，已经加载的更早页面保留在后面（按 taskId 去重）。 */
function mergeFirstPage(
  current: V9OfficeDeliveryView[],
  rows: V9OfficeDeliveryView[]
): V9OfficeDeliveryView[] {
  if (rows.length === 0) return current;
  const incoming = new Set(rows.map((row) => row.taskId));
  return [...rows, ...current.filter((row) => !incoming.has(row.taskId))];
}

/** 更早一页：追加到列表尾部（渲染时会反向，视觉上在更上方）。 */
function appendPage(
  current: V9OfficeDeliveryView[],
  rows: V9OfficeDeliveryView[]
): V9OfficeDeliveryView[] {
  if (rows.length === 0) return current;
  const known = new Set(current.map((row) => row.taskId));
  const fresh = rows.filter((row) => !known.has(row.taskId));
  return fresh.length === 0 ? current : [...current, ...fresh];
}

export function useOfficeDeliveryFeed(
  officeSource?: V9OfficeSource,
  onError?: (message: string) => void
): OfficeDeliveryFeed {
  const [state, setState] = useState<OfficeDeliveryFeedState>(EMPTY_STATE);

  // 回调与数据源放进 ref：动作函数保持稳定，SSE 订阅不会因渲染而重建。
  // 只在提交后同步（effect），不在 render 期间写 ref。
  const sourceRef = useRef(officeSource);
  const onErrorRef = useRef(onError);
  useEffect(() => {
    sourceRef.current = officeSource;
  }, [officeSource]);
  useEffect(() => {
    onErrorRef.current = onError;
  }, [onError]);

  const mountedRef = useRef(true);
  const sessionRef = useRef<string | null>(null);
  const epochRef = useRef(0);
  const ticketRef = useRef(0);
  const cursorRef = useRef<string | null>(null);
  const loadingMoreRef = useRef(false);
  const loadedMoreRef = useRef(false);
  const beganRef = useRef(false);

  useEffect(() => {
    // StrictMode 下 effect 会「挂载 → 清理 → 再挂载」：setup 里必须重新置 true。
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      // 卸载后任何迟到响应都不再落地。
      ticketRef.current += 1;
    };
  }, []);

  const isCurrent = useCallback(
    (sessionId: string, epoch: number, ticket: number) =>
      mountedRef.current &&
      sessionRef.current === sessionId &&
      epochRef.current === epoch &&
      ticketRef.current === ticket,
    []
  );

  const fetchFirstPage = useCallback((sessionId: string, epoch: number) => {
    const source = sourceRef.current;
    if (!source) return;
    // 后发请求胜出：序号一旦自增，在途的旧请求（含加载更多）全部作废。
    const ticket = ++ticketRef.current;
    source
      .listSessionDeliveries(sessionId, { cursor: null, limit: OFFICE_DELIVERY_PAGE_SIZE })
      .then((page) => {
        if (!isCurrent(sessionId, epoch, ticket)) return;
        // 已经翻过更早的页时保留深游标，避免「加载更多」从第一页重新开始。
        const nextCursor = loadedMoreRef.current ? cursorRef.current : page.nextCursor;
        cursorRef.current = nextCursor;
        loadingMoreRef.current = false;
        setState((previous) => ({
          sessionId,
          deliveries: mergeFirstPage(previous.deliveries, page.deliveries),
          nextCursor,
          loadingMore: false,
        }));
      })
      .catch(() => {
        if (!isCurrent(sessionId, epoch, ticket)) return;
        // 查询失败保持现状：卡片自带重试入口，绝不把网络错误当成「没有交付」。
        loadingMoreRef.current = false;
        setState((previous) => ({ ...previous, loadingMore: false }));
        onErrorRef.current?.('交付文件加载失败');
      });
  }, [isCurrent]);

  const begin = useCallback((sessionId: string | null, epoch = 0) => {
    // 代次与序号同时推进：切换会话立即作废旧会话的所有在途请求。
    ticketRef.current += 1;
    sessionRef.current = sessionId;
    epochRef.current = epoch;
    cursorRef.current = null;
    loadingMoreRef.current = false;
    loadedMoreRef.current = false;
    beganRef.current = sessionId !== null;
    setState({ sessionId, deliveries: [], nextCursor: null, loadingMore: false });
    if (sessionId) fetchFirstPage(sessionId, epoch);
  }, [fetchFirstPage]);

  const ensure = useCallback((sessionId: string | null, epoch = 0) => {
    if (beganRef.current && sessionRef.current === sessionId) return;
    begin(sessionId, epoch);
  }, [begin]);

  const refresh = useCallback(() => {
    const sessionId = sessionRef.current;
    if (!sessionId || !sourceRef.current) return;
    fetchFirstPage(sessionId, epochRef.current);
  }, [fetchFirstPage]);

  const loadMore = useCallback(() => {
    const sessionId = sessionRef.current;
    const cursor = cursorRef.current;
    const source = sourceRef.current;
    if (!sessionId || !cursor || !source || loadingMoreRef.current) return;

    const epoch = epochRef.current;
    const ticket = ++ticketRef.current;
    loadingMoreRef.current = true;
    setState((previous) => ({ ...previous, loadingMore: true }));
    source
      .listSessionDeliveries(sessionId, { cursor, limit: OFFICE_DELIVERY_PAGE_SIZE })
      .then((page) => {
        if (!isCurrent(sessionId, epoch, ticket)) return;
        loadedMoreRef.current = true;
        cursorRef.current = page.nextCursor;
        loadingMoreRef.current = false;
        setState((previous) => ({
          ...previous,
          deliveries: appendPage(previous.deliveries, page.deliveries),
          nextCursor: page.nextCursor,
          loadingMore: false,
        }));
      })
      .catch(() => {
        if (!isCurrent(sessionId, epoch, ticket)) return;
        loadingMoreRef.current = false;
        setState((previous) => ({ ...previous, loadingMore: false }));
        onErrorRef.current?.('更早的交付文件加载失败');
      });
  }, [isCurrent]);

  return { ...state, begin, ensure, refresh, loadMore };
}
