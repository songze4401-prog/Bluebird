/**
 * 记忆数据源：后端英文枚举 → v9 冻结 UI 的中文标签。
 *
 * 映射规则是这一层唯一的职责，所以单独放在这里并导出纯函数，
 * 让 `toV9Memory` 可以被单测固定（后端加一个 status 时能立刻发现漏映射）。
 */
import type { V9MemorySource } from '../../app/v9/backend/types';
import type { V9Memory, V9MemoryStatus, V9MemoryType } from '../../app/v9/data/settings-mock';
import { apiFetch } from '../api/client';
import { API_PATHS } from '../api/endpoints';

import { isLive } from './live';

export const MEMORY_STATUS_LABEL: Record<string, V9MemoryStatus> = {
  active: '活跃',
  pending: '待确认',
  contested: '冲突待裁决',
  superseded: '历史版本',
  archived: '已归档',
};

export const MEMORY_TYPE_LABEL: Record<string, V9MemoryType> = {
  rule: '规则',
  identity: '身份',
  relationship: '关系',
  goal: '目标',
  preference: '偏好',
  fact: '事实',
};

export type LiveMemory = {
  id?: string;
  content?: string;
  type?: string;
  status?: string;
  keywords?: string[];
  confidence?: number;
  createdAt?: string;
  updatedAt?: string;
  validFrom?: string;
  validTo?: string | null;
  sourceQuote?: string;
  supersededBy?: string | null;
  contributions?: { sessionId?: string | null; sourceQuote?: string }[];
};

/** 缺失字段给安全默认值：类型未知按「事实」，状态未知按「活跃」。 */
export function toV9Memory(raw: LiveMemory): V9Memory {
  const contributions = raw.contributions ?? [];
  return {
    id: raw.id ?? '',
    content: raw.content ?? '',
    type: MEMORY_TYPE_LABEL[raw.type ?? ''] ?? '事实',
    status: MEMORY_STATUS_LABEL[raw.status ?? ''] ?? '活跃',
    keywords: raw.keywords ?? [],
    confidence: typeof raw.confidence === 'number' ? raw.confidence : 0,
    createdAt: raw.createdAt ?? '',
    updatedAt: raw.updatedAt ?? '',
    validFrom: raw.validFrom ?? '',
    ...(raw.validTo ? { validTo: raw.validTo } : {}),
    sourceQuote: raw.sourceQuote ?? contributions[0]?.sourceQuote ?? '',
    sourceSessionId: contributions[0]?.sessionId ?? '',
    sourceCount: contributions.length,
    ...(raw.supersededBy ? { supersededBy: raw.supersededBy } : {}),
  };
}

export function createMemorySource(): V9MemorySource | undefined {
  if (!isLive()) return undefined;
  return {
    async list() {
      const response = await apiFetch(API_PATHS.memoryAll);
      const payload: unknown = await response.json();
      const rows = Array.isArray(payload)
        ? payload
        : ((payload as { memories?: unknown[] })?.memories ?? []);
      return (rows as LiveMemory[]).map(toV9Memory).filter((item) => item.content);
    },
    async confirm(id) {
      await apiFetch(API_PATHS.memoryConfirm, {
        method: 'POST',
        body: JSON.stringify({ id }),
      });
    },
    async reject(id) {
      await apiFetch(API_PATHS.memoryReject, {
        method: 'POST',
        body: JSON.stringify({ id }),
      });
    },
    async archive(id) {
      await apiFetch(API_PATHS.memoryArchive, {
        method: 'POST',
        body: JSON.stringify({ id }),
      });
    },
    async remove(id) {
      await apiFetch(API_PATHS.memoryDelete, {
        method: 'POST',
        body: JSON.stringify({ id }),
      });
    },
  };
}
