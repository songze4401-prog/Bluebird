import type { V9Memory, V9Model } from '../data/settings-mock';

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
