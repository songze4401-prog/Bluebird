/**
 * 会话历史数据源：按更新日期分组，格式与冻结 mock 一致。
 *
 * 分组是纯函数，单独导出以便固定「最近日期在前、组内保持服务端顺序」这条规则。
 */
import type { V9HistoryGroupView, V9HistorySource } from '../../app/v9/backend/types';
import { apiFetch } from '../api/client';
import { API_PATHS } from '../api/endpoints';

import { isLive } from './live';

export type LiveSession = {
  id?: string;
  title?: string;
  updatedAt?: string;
};

type HistoryGroup = {
  id: string;
  label: string;
  items: { id: string; title: string }[];
};

/** 按 `updatedAt` 的日期前缀分组；组按日期倒序，组内保持传入顺序。 */
export function groupSessionsByDate(rows: LiveSession[]): V9HistoryGroupView[] {
  const byDate = new Map<string, HistoryGroup>();

  for (const row of rows) {
    const date = (row.updatedAt ?? '').slice(0, 10);
    if (!date) continue;
    const [, month, day] = date.split('-');
    let group = byDate.get(date);
    if (!group) {
      group = { id: date, label: `${Number(month)}月${Number(day)}日`, items: [] };
      byDate.set(date, group);
    }
    group.items.push({ id: row.id ?? '', title: row.title || '新会话' });
  }

  // 最近日期在前；每组内保留服务端顺序。
  return [...byDate.values()].sort((a, b) => b.id.localeCompare(a.id));
}

export function createHistorySource(): V9HistorySource | undefined {
  if (!isLive()) return undefined;
  return {
    async list(): Promise<V9HistoryGroupView[]> {
      const response = await apiFetch(API_PATHS.sessions);
      const payload: unknown = await response.json();
      const rows = (payload as { sessions?: LiveSession[] })?.sessions ?? [];
      return groupSessionsByDate(rows);
    },
    async delete(id) {
      await apiFetch(API_PATHS.sessionDelete(id), { method: 'DELETE' });
    },
  };
}
