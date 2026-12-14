/**
 * 记忆数据源：后端英文枚举 → v9 冻结 UI 的中文标签。
 *
 * 映射规则是这一层唯一的职责，所以单独放在这里并导出纯函数，
 * 让 `toV9Memory` 可以被单测固定（后端加一个 status 时能立刻发现漏映射）。
 */
import type { V9MemorySource, V9MemoryWriteView } from '../../app/v9/backend/types';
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

/** /memory/write-attempts 的原始条目：只有短码与 id，不含正文。 */
export type LiveMemoryWriteAttempt = {
  at?: string;
  sessionId?: string | null;
  written?: boolean;
  action?: string;
  reason?: string | null;
  id?: string | null;
  supersededId?: string | null;
  errorCode?: string;
};

export const MEMORY_WRITE_ACTION_LABEL: Record<string, string> = {
  create: '新增',
  update: '更新',
  merge: '合并',
  supersede: '取代',
  archive: '归档',
  withdraw: '撤回',
  delete: '删除',
  confirm: '确认',
  reject: '拒绝',
  none: '无动作',
};

/** 写入台账映射：动作翻中文，原因保留服务端短码，不拼正文。 */
export function toV9MemoryWrite(raw: LiveMemoryWriteAttempt, index = 0): V9MemoryWriteView {
  const action = raw.action ?? '';
  const actionLabel = MEMORY_WRITE_ACTION_LABEL[action] ?? (action || '未知动作');
  const at = raw.at ? new Date(raw.at) : null;
  const time = at && !Number.isNaN(at.getTime())
    ? `${at.getMonth() + 1}月${at.getDate()}日 ${at.toLocaleTimeString('zh-CN', {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      })}`
    : '';
  const session = raw.sessionId ? `会话 ${raw.sessionId.slice(0, 8)}` : '';
  const entry = raw.id ? `条目 ${raw.id}` : '';

  return {
    id: `${raw.at ?? 'attempt'}-${index}`,
    head: `${actionLabel} · ${raw.written === true ? '已写入' : '未写入'}`,
    reason: raw.errorCode || raw.reason || '—',
    time,
    small: [session, entry].filter(Boolean).join(' · ') || '—',
  };
}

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
    async correct(id, content, feedbackId) {
      const response = await apiFetch(API_PATHS.profileFeedback, {
        method: 'POST',
        body: JSON.stringify({
          action: 'correct',
          id,
          content,
          ...(feedbackId ? { feedbackId } : {}),
        }),
      });
      const payload = (await response.json()) as {
        result?: { id?: string; supersededId?: string | null };
      };
      return {
        id: payload?.result?.id ?? '',
        supersededId: payload?.result?.supersededId ?? null,
      };
    },
    async listWrites() {
      const response = await apiFetch(API_PATHS.memoryWriteAttempts);
      const payload = (await response.json()) as { attempts?: LiveMemoryWriteAttempt[] };
      const rows = Array.isArray(payload?.attempts) ? payload.attempts : [];
      return rows.map((row, index) => toV9MemoryWrite(row, index));
    },
  };
}
