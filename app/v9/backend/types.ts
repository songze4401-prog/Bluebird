import type { V9Memory } from '../data/settings-mock';

/**
 * 记忆页的只读数据源契约。
 * 定义在 v9 内部（纯类型），外部装配方（index.ts）负责用真实 API 实现它；
 * 未注入时 MemoryPage 保持冻结的 mock 数据，verify:v9 零回归。
 */
export interface V9MemorySource {
  list(): Promise<V9Memory[]>;
}
