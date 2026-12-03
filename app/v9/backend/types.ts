import type { V9Memory, V9Model } from '../data/settings-mock';
import type { V9ChatMessage } from '../data/chat-mock';

/**
 * 记忆页的只读数据源契约。
 * 定义在 v9 内部（纯类型），外部装配方（index.ts）负责用真实 API 实现它；
 * 未注入时 MemoryPage 保持冻结的 mock 数据，verify:v9 零回归。
 */
export interface V9MemorySource {
  list(): Promise<V9Memory[]>;
}

/**
 * 模型页的只读数据源契约。外部装配方用真实 /model-providers 实现；
 * 未注入时 ModelPage 保持冻结的 mock 数据。
 */
export interface V9ModelSource {
  list(): Promise<V9Model[]>;
}

export interface V9HistoryGroupView {
  id: string;
  label: string;
  items: readonly { id: string; title: string }[];
}

/** 聊天历史抽屉的只读数据源契约，返回按日期分组后的会话列表。 */
export interface V9HistorySource {
  list(): Promise<V9HistoryGroupView[]>;
}

/** 聊天主体数据源：加载真实历史 + 发送 + 新建独立会话。 */
export interface V9ChatSource {
  loadHistory(sessionId: string): Promise<V9ChatMessage[]>;
  /** 上传图片（base64 dataUrl），返回服务端图片 id。 */
  uploadImage(dataUrl: string, name: string): Promise<string>;
  send(sessionId: string, text: string, imageIds?: string[]): Promise<{ id: string; text: string }>;
  newSession(): Promise<string>;
  /** 最近更新的会话 id；无会话或失败时返回 null。 */
  latestSessionId(): Promise<string | null>;
}

export interface V9ProfileGroupView {
  type: string;
  items: V9Memory[];
}

export interface V9ProfileFeedbackView {
  id: string;
  action: string;
  reason: string;
  time: string;
}

export interface V9ProfileView {
  activeCount: number;
  digest: string;
  groups: V9ProfileGroupView[];
  feedback: V9ProfileFeedbackView[];
}

/** 画像 tab 数据源：服务端从记忆派生的画像。 */
export interface V9ProfileSource {
  load(): Promise<V9ProfileView>;
}

/** 文件 tab 数据源：服务端从工作区目录列出的真实文件。 */
export interface V9FileSource {
  list(): Promise<import('../data/tasks-files-mock').V9WorkspaceFile[]>;
}
