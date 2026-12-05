/**
 * 画像数据源：服务端从记忆派生的分组视图。
 *
 * 分组、计数、反馈列表的映射是纯函数，抽出来便于固定「空分组不渲染」这条规则。
 */
import type { V9ProfileSource, V9ProfileView } from '../../app/v9/backend/types';
import type { V9Memory, V9MemoryType } from '../../app/v9/data/settings-mock';
import { apiFetch } from '../api/client';
import { API_PATHS } from '../api/endpoints';

import { isLive } from './live';
import { MEMORY_STATUS_LABEL, MEMORY_TYPE_LABEL } from './memory';

type LiveProfileItem = {
  memoryId?: string;
  content?: string;
  type?: string;
  status?: string;
  confidence?: number;
  keywords?: string[];
  sourceQuote?: string;
  sourceCount?: number;
  updatedAt?: string;
  validFrom?: string;
};

/** 把 `/profile` 的 `profile` 对象映射成冻结 UI 的分组视图。 */
export function toProfileView(profile: Record<string, unknown>): V9ProfileView {
  const sections = (profile.sections ?? {}) as Record<string, LiveProfileItem[]>;
  const labels = (profile.sectionLabels ?? {}) as Record<string, string>;

  const groups = Object.entries(sections)
    .filter(([, items]) => Array.isArray(items) && items.length > 0)
    .map(([key, items]) => ({
      type: labels[key] ?? key,
      items: items.map(
        (item): V9Memory => ({
          id: item.memoryId ?? '',
          content: item.content ?? '',
          type: (MEMORY_TYPE_LABEL[item.type ?? ''] ?? '事实') as V9MemoryType,
          status: MEMORY_STATUS_LABEL[item.status ?? ''] ?? '活跃',
          keywords: item.keywords ?? [],
          confidence: typeof item.confidence === 'number' ? item.confidence : 0,
          createdAt: item.validFrom ?? '',
          updatedAt: item.updatedAt ?? '',
          validFrom: item.validFrom ?? '',
          sourceQuote: item.sourceQuote ?? '',
          sourceSessionId: '',
          sourceCount: item.sourceCount ?? 0,
        })
      ),
    }));

  const counts = (profile.counts ?? {}) as Record<string, number>;
  const feedback = (profile.feedback ?? {}) as {
    recent?: { action?: string; reason?: string; at?: string }[];
  };

  return {
    activeCount: counts.active ?? 0,
    digest: String(profile.digest ?? ''),
    groups,
    feedback: (feedback.recent ?? []).map((item, index) => ({
      id: `fb-live-${index}`,
      action: item.action ?? '',
      reason: item.reason ?? '',
      time: item.at ?? '',
    })),
  };
}

export function createProfileSource(): V9ProfileSource | undefined {
  if (!isLive()) return undefined;
  return {
    async load(): Promise<V9ProfileView> {
      const response = await apiFetch(API_PATHS.profile);
      const payload: unknown = await response.json();
      const profile = (payload as { profile?: Record<string, unknown> })?.profile ?? {};
      return toProfileView(profile);
    },
  };
}
