/**
 * 桌面文档预览总线：聊天/任务卡片 → 桌面壳右侧预览面板。
 *
 * 卡片自己持有预览弹层是手机壳的交互；桌面壳改成常驻右侧面板，
 * 由壳统一渲染，卡片只负责发出「打开某任务某文件」的请求。
 * 与 file-drop-bus 相同：模块级单例 + 订阅，不经过 V9Provider，
 * 避免把纯桌面能力塞进全局 UI 状态。
 */

export interface V9DocumentPreviewRequest {
  taskId: string;
  fileId: string;
  name: string;
  format: string;
  /** 下载原件时需要：web 端按 mime 生成 Blob。 */
  mime: string;
  sizeLabel: string;
}

type Listener = (request: V9DocumentPreviewRequest | null) => void;

let current: V9DocumentPreviewRequest | null = null;
/** 最近一次打开过的文件：面板关闭后标题栏仍能「重新展开」，不必回聊天里找卡片。 */
let lastRequest: V9DocumentPreviewRequest | null = null;
const listeners = new Set<Listener>();

function emit(): void {
  for (const listener of listeners) listener(current);
}

/** 请求打开预览面板；重复请求同一文件时以最新一次为准。 */
export function requestDocumentPreview(request: V9DocumentPreviewRequest): void {
  current = request;
  lastRequest = request;
  emit();
}

/** 重新展开最近一次预览的文档；没有历史时返回 false，由调用方提示。 */
export function reopenDocumentPreview(): boolean {
  if (!lastRequest) return false;
  current = lastRequest;
  emit();
  return true;
}

export function closeDocumentPreview(): void {
  if (!current) return;
  current = null;
  emit();
}

/** 订阅当前预览请求；返回取消订阅函数。 */
export function subscribeDocumentPreview(listener: Listener): () => void {
  listeners.add(listener);
  listener(current);
  return () => {
    listeners.delete(listener);
  };
}
