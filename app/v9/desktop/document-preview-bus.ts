/**
 * 桌面文档预览总线：聊天/任务卡片 → 桌面壳右侧预览面板。
 *
 * 卡片自己持有预览弹层是手机壳的交互；桌面壳改成常驻右侧面板，
 * 由壳统一渲染，卡片只负责发出「打开某任务某文件」的请求。
 * 与 file-drop-bus 相同：模块级单例 + 订阅，不经过 V9Provider，
 * 避免把纯桌面能力塞进全局 UI 状态。
 *
 * 折叠与失效必须分开：
 *   - 用户点面板关闭 = 折叠：只清当前，保留最近一次请求供右上角重新展开；
 *   - 会话/任务详情/视图/数据源/授权/宿主变化 = 失效：当前与最近一次一起清，
 *     折叠状态下也不允许跨上下文重开；
 *   - 重开前用交付查询重新核验文件仍有效，核验通过才挂载面板，不闪现已撤销内容；
 *   - revision 代次拒绝迟到的重开结果，避免 A 的核验晚到后覆盖 B。
 *
 * 空面板：没有可预览文件时右栏也能打开（「新标签页」占位）。
 * 打开文件会替换空面板；关闭空面板不清理重开历史；上下文失效时一起关闭。
 */

import type { V9OfficeReaderRequest } from '../backend/types';

export type V9DocumentPreviewRequest = V9OfficeReaderRequest;

/** 重开结果：none=没有历史；invalid=文件/授权已失效；error=暂时性失败可重试。 */
export type V9DocumentPreviewReopenResult = 'opened' | 'none' | 'invalid' | 'error';

type Listener = (request: V9DocumentPreviewRequest | null) => void;
type EmptyListener = (open: boolean) => void;

let current: V9DocumentPreviewRequest | null = null;
/** 最近一次打开过的文件：仅同一上下文内折叠后允许重新展开。 */
let lastRequest: V9DocumentPreviewRequest | null = null;
/** 空面板（无文件时的「新标签页」）：与预览互斥，打开文件会替换它。 */
let emptyOpen = false;
/** 每次状态变化递增：晚到的核验结果据此放弃写回。 */
let revision = 0;
/** 上下文代次：失效时递增，供调试与测试断言跨上下文隔离。 */
let contextEpoch = 0;
const listeners = new Set<Listener>();
const emptyListeners = new Set<EmptyListener>();

function emit(): void {
  for (const listener of listeners) listener(current);
}

function emitEmpty(): void {
  for (const listener of emptyListeners) listener(emptyOpen);
}

/** 请求打开预览面板；重复请求同一文件时以最新一次为准。 */
export function requestDocumentPreview(request: V9DocumentPreviewRequest): void {
  revision += 1;
  current = request;
  lastRequest = request;
  // 打开文件即替换空面板，避免两者叠加。
  emptyOpen = false;
  emitEmpty();
  emit();
}

/**
 * 用户主动折叠面板：保留最近一次请求，同一上下文可重新展开。
 * 上下文切换请用 invalidateDocumentPreview，不能复用本函数。
 */
export function collapseDocumentPreview(): void {
  if (!current) return;
  revision += 1;
  current = null;
  emit();
}

/**
 * 上下文失效：会话、任务详情、视图、数据源、授权或宿主变化时调用。
 * 即便面板已折叠，也要清掉最近一次请求；折叠状态下直接重开的路径因此不存在。
 */
export function invalidateDocumentPreview(): void {
  contextEpoch += 1;
  revision += 1;
  current = null;
  lastRequest = null;
  emptyOpen = false;
  emitEmpty();
  emit();
}

/** 当前上下文代次；只用于测试/诊断，业务判断以请求身份为准。 */
export function getDocumentPreviewContextEpoch(): number {
  return contextEpoch;
}

/** 是否还有可重开的最近请求；不触发核验，仅用于界面提示。 */
export function hasReopenableDocumentPreview(): boolean {
  return lastRequest !== null;
}

/**
 * 重新展开最近一次预览的文档。
 * 先向数据源核验任务交付仍为 ready 且文件仍在，核验通过才挂载面板；
 * 核验期间上下文失效或打开了别的文件，则放弃本次结果。
 */
export async function reopenDocumentPreview(): Promise<V9DocumentPreviewReopenResult> {
  const pending = lastRequest;
  if (!pending) return 'none';
  const startedAt = revision;
  try {
    const delivery = await pending.source.listForTask(pending.taskId);
    if (revision !== startedAt) return 'none';
    const file =
      delivery && delivery.state === 'ready'
        ? delivery.files.find((item) => item.fileId === pending.fileId) ?? null
        : null;
    if (!file) {
      // 文件已撤销/任务已不可用：清掉历史，避免再次尝试闪现旧内容。
      lastRequest = null;
      revision += 1;
      return 'invalid';
    }
    revision += 1;
    const refreshed: V9DocumentPreviewRequest = { ...pending, file };
    current = refreshed;
    lastRequest = refreshed;
    emit();
    return 'opened';
  } catch (error) {
    if (revision !== startedAt) return 'none';
    const status = (error as { status?: number } | null)?.status;
    if (status === 401 || status === 403 || status === 404 || status === 410) {
      // 授权失效或交付被撤销：不再保留重开入口。
      lastRequest = null;
      revision += 1;
      return 'invalid';
    }
    // 网络/服务暂不可用：保留最近请求，用户可以重试。
    return 'error';
  }
}

/** 订阅当前预览请求；返回取消订阅函数。 */
export function subscribeDocumentPreview(listener: Listener): () => void {
  listeners.add(listener);
  listener(current);
  return () => {
    listeners.delete(listener);
  };
}

/** 空面板是否打开：没有可预览文件时，右栏仍可占位常驻。 */
export function isDocumentPreviewEmptyOpen(): boolean {
  return emptyOpen;
}

/** 打开空面板：没有历史文件可重开时，由开关/菜单/快捷键调用。 */
export function openDocumentPreviewEmpty(): void {
  if (emptyOpen) return;
  emptyOpen = true;
  emitEmpty();
}

/** 关闭空面板：与折叠预览同义，只关面板，不动重开历史。 */
export function closeDocumentPreviewEmpty(): void {
  if (!emptyOpen) return;
  emptyOpen = false;
  emitEmpty();
}

/** 订阅空面板开关；返回取消订阅函数。 */
export function subscribeDocumentPreviewEmpty(listener: EmptyListener): () => void {
  emptyListeners.add(listener);
  listener(emptyOpen);
  return () => {
    emptyListeners.delete(listener);
  };
}
