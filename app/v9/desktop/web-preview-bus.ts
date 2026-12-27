/**
 * 桌面内置网页预览总线：聊天链接/出处 → 桌面壳右侧原生网页视图。
 *
 * 与 document-preview-bus 同构：模块级单例 + 订阅，不进 V9Provider，避免把
 * 纯桌面能力塞进通用 UI 状态。网页与文件共用右栏，但各自持有资源与生命周期；
 * 壳负责在两类预览间互斥切换（打开一种即关闭另一种）。
 *
 * 关键不变量（对齐 MiniMax browser-core 的会话归属/迟到处理思想）：
 *  - 每次 open 分配递增 revision；主进程回传的状态带 viewId，只有与当前
 *    revision 对应的 viewId 才被接受，迟到的 open 结果/状态不得覆盖新视图。
 *  - 「折叠」只清界面挂载、保留可重开的最近地址；「失效」（切会话/退出/宿主变化）
 *    当前与最近一起清，且递增 contextEpoch，折叠态也不允许跨上下文重开。
 *  - 状态里的 viewId 是视图身份：所有控制命令都带它，主进程据此拒绝迟到事件。
 */

import { webPreviewBridge, type V9WebPreviewBounds, type V9WebPreviewState } from './detect';

export type V9WebPreviewRequest = {
  openId: number;
  url: string;
  title: string;
};

export type V9WebPreviewOpenResult =
  | 'opened'
  | 'no_bridge'
  | 'invalid'
  | 'error';

type RequestListener = (request: V9WebPreviewRequest | null) => void;
type StateListener = (state: V9WebPreviewState | null) => void;
type EpochListener = (epoch: number) => void;

let current: V9WebPreviewRequest | null = null;
let lastRequest: V9WebPreviewRequest | null = null;
let state: V9WebPreviewState | null = null;
let revision = 0;
let contextEpoch = 0;
let disposed = false;
let pendingOpenRevision: number | null = null;

const requestListeners = new Set<RequestListener>();
const stateListeners = new Set<StateListener>();
const epochListeners = new Set<EpochListener>();
let unsubBridgeState: (() => void) | null = null;

function emitRequest(): void {
  for (const listener of requestListeners) listener(current);
}
function emitState(): void {
  for (const listener of stateListeners) listener(state);
}
function emitEpoch(): void {
  for (const listener of epochListeners) listener(contextEpoch);
}

/** 确保只订阅一次主进程状态事件；迟到状态按 viewId 身份过滤。 */
function ensureBridgeSubscription(): void {
  if (unsubBridgeState || disposed) return;
  const bridge = webPreviewBridge();
  if (!bridge?.onState) return;
  unsubBridgeState = bridge.onState((next) => {
    // An open request has already superseded the previous view. Its delayed
    // loading/closed events must not cancel or overwrite that newer intent.
    if (pendingOpenRevision !== null) return;
    // 视图身份：状态里的 viewId 必须匹配当前记录的 viewId；
    // 首个状态（尚未记录 viewId）时要求仍有打开中的请求，避免旧视图迟到状态落空。
    const knownId = state && typeof state.viewId === 'number' ? state.viewId : null;
    if (knownId !== null && next.viewId !== knownId) return;
    if (knownId === null && (!current || typeof next.viewId !== 'number')) return;
    state = next.active ? next : null;
    emitState();
    if (!next.active && current) {
      // 主进程主动关闭（如窗口释放）：清挂载但保留 lastRequest 供同上下文重开。
      revision += 1;
      current = null;
      emitRequest();
    }
  });
}

/**
 * 打开网页预览。真实 Electron 才会创建原生视图；其它环境返回 no_bridge，
 * 由调用方降级为系统浏览器，保证普通 Web 端链接行为不变。
 */
export async function openWebPreview(
  url: string,
  title: string,
  bounds: V9WebPreviewBounds
): Promise<V9WebPreviewOpenResult> {
  const bridge = webPreviewBridge();
  if (!bridge) return 'no_bridge';
  const myRevision = ++revision;
  pendingOpenRevision = myRevision;
  ensureBridgeSubscription();
  try {
    const result = await bridge.open({ url, title, bounds });
    if (myRevision !== revision) {
      if (pendingOpenRevision === myRevision) pendingOpenRevision = null;
      // 期间又发起了新打开：关掉这个迟到的视图，避免串台。
      if (result.ok && typeof result.viewId === 'number') bridge.close(result.viewId);
      return 'error';
    }
    pendingOpenRevision = null;
    if (!result.ok && result.reason === 'proxy_setup_failed') {
      current = null;
      state = null;
      emitRequest();
      emitState();
    }
    if (!result.ok) return result.reason === 'invalid_url' || result.reason === 'blocked_host' || result.reason === 'unsupported_protocol' || result.reason === 'app_origin' || result.reason === 'private_address' ? 'invalid' : 'error';
    const request: V9WebPreviewRequest = { openId: myRevision, url: result.url || url, title };
    current = request;
    lastRequest = request;
    state = { active: true, viewId: result.viewId ?? null, url: request.url, status: 'loading', domain: result.domain };
    emitRequest();
    emitState();
    return 'opened';
  } catch {
    if (pendingOpenRevision === myRevision) pendingOpenRevision = null;
    return 'error';
  }
}

/** 用户关闭网页预览：释放原生视图（关闭即销毁），清挂载但保留最近地址供重开。 */
export function collapseWebPreview(): void {
  if (!current && pendingOpenRevision === null) return;
  revision += 1;
  pendingOpenRevision = null;
  const bridge = webPreviewBridge();
  if (current && bridge && state && typeof state.viewId === 'number') {
    try { bridge.close(state.viewId); } catch { /* ignore */ }
  }
  current = null;
  state = null;
  emitRequest();
  emitState();
}

/** 上下文失效（切会话/退出/宿主变化）：当前与最近一起清，递增代次。 */
export function invalidateWebPreview(): void {
  contextEpoch += 1;
  revision += 1;
  pendingOpenRevision = null;
  const bridge = webPreviewBridge();
  if (bridge && state && typeof state.viewId === 'number') {
    try { bridge.close(state.viewId); } catch { /* ignore */ }
  }
  current = null;
  lastRequest = null;
  state = null;
  emitEpoch();
  emitRequest();
  emitState();
}

/** 是否有可重开的最近地址（仅同上下文内有效）。 */
export function hasReopenableWebPreview(): boolean {
  return lastRequest !== null;
}

/** 最近一次网页预览地址；不触发打开。 */
export function getLastWebPreviewRequest(): V9WebPreviewRequest | null {
  return lastRequest;
}

/** 当前网页视图状态。 */
export function getWebPreviewState(): V9WebPreviewState | null {
  return state;
}

/** 上下文代次；仅用于测试/诊断。 */
export function getWebPreviewContextEpoch(): number {
  return contextEpoch;
}

/** 同步当前视图状态（由壳在布局/可见性变化后回写）。 */
export function setWebPreviewState(next: V9WebPreviewState | null): void {
  state = next;
  emitState();
}

export function subscribeWebPreviewRequest(listener: RequestListener): () => void {
  requestListeners.add(listener);
  listener(current);
  return () => { requestListeners.delete(listener); };
}
export function subscribeWebPreviewState(listener: StateListener): () => void {
  stateListeners.add(listener);
  listener(state);
  return () => { stateListeners.delete(listener); };
}
export function subscribeWebPreviewEpoch(listener: EpochListener): () => void {
  epochListeners.add(listener);
  listener(contextEpoch);
  return () => { epochListeners.delete(listener); };
}

/** 宿主卸载：释放桥接订阅；不会主动 close（由 invalidate 负责）。 */
export function disposeWebPreviewBus(): void {
  disposed = true;
  revision += 1;
  pendingOpenRevision = null;
  if (unsubBridgeState) {
    unsubBridgeState();
    unsubBridgeState = null;
  }
}
