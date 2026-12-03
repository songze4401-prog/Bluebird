import React, { useMemo } from 'react';
import { registerRootComponent } from 'expo';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { V9Root } from './app/v9/V9Root';
import { V9ErrorBoundary } from './app/v9/components/primitives/ErrorBoundary';
import { ChatScreen } from './app/v9/screens/ChatScreen';
import { TasksScreen } from './app/v9/screens/TasksScreen';
import { WorkspaceFilesScreen } from './app/v9/screens/WorkspaceFilesScreen';
import { SettingsScreen } from './app/v9/screens/settings/SettingsScreen';
import type { V9MainPageId } from './app/v9/navigation';
import type { V9MemorySource, V9ModelSource, V9HistorySource, V9HistoryGroupView, V9ChatSource, V9ProfileSource, V9ProfileView, V9FileSource } from './app/v9/backend/types';
import type { V9Memory, V9MemoryStatus, V9MemoryType, V9Model } from './app/v9/data/settings-mock';
import type { V9ChatMessage, V9ChatRole } from './app/v9/data/chat-mock';
import { apiFetch } from './lib/api/client';
import { API_PATHS } from './lib/api/endpoints';

// v9 为默认 UI。SafeAreaProvider 必须位于最外层：
// 原生端是官方推荐做法，web 端则是必需 —— 缺少它时 SafeAreaView 会抛
// "No safe area value available" 并导致整棵树卸载（白屏）。
// index.ts 不能写 JSX，所以用 createElement 组装根组件。

// ---- 真实记忆数据源（仅配置了 EXPO_PUBLIC_API_URL 时启用）----
// 映射规则：后端英文枚举 → v9 冻结 UI 的中文标签；缺失字段给安全默认值。
const STATUS_LABEL: Record<string, V9MemoryStatus> = {
  active: '活跃', pending: '待确认', contested: '冲突待裁决',
  superseded: '历史版本', archived: '已归档',
};
const TYPE_LABEL: Record<string, V9MemoryType> = {
  identity: '身份', relationship: '关系', goal: '目标',
  preference: '偏好', fact: '事实',
};

type LiveMemory = {
  id?: string; content?: string; type?: string; status?: string;
  keywords?: string[]; confidence?: number;
  createdAt?: string; updatedAt?: string; validFrom?: string; validTo?: string | null;
  sourceQuote?: string; supersededBy?: string | null;
  contributions?: { sessionId?: string | null; sourceQuote?: string }[];
};

function toV9Memory(raw: LiveMemory): V9Memory {
  const contributions = raw.contributions ?? [];
  return {
    id: raw.id ?? '',
    content: raw.content ?? '',
    type: TYPE_LABEL[raw.type ?? ''] ?? '事实',
    status: STATUS_LABEL[raw.status ?? ''] ?? '活跃',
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

function createMemorySource(): V9MemorySource | undefined {
  if (!process.env.EXPO_PUBLIC_API_URL) return undefined;
  return {
    async list() {
      const response = await apiFetch(API_PATHS.memoryAll);
      const payload: unknown = await response.json();
      const rows = Array.isArray(payload)
        ? payload
        : (payload as { memories?: unknown[] })?.memories ?? [];
      return (rows as LiveMemory[]).map(toV9Memory).filter((item) => item.content);
    },
  };
}

// ---- 真实模型数据源（与记忆页同模式）----
type LiveModel = {
  id?: string; name?: string; contextWindow?: number;
  capabilities?: { tools?: boolean; vision?: boolean };
};

function toV9Model(raw: LiveModel): V9Model {
  const caps = raw.capabilities ?? {};
  const modality = caps.vision ? '视觉' : '文本';
  const window = raw.contextWindow
    ? `${raw.contextWindow >= 1_000_000 ? `${Math.round(raw.contextWindow / 1_000_000)}M` : `${Math.round(raw.contextWindow / 1000)}K`} 窗口声明`
    : '窗口未声明';
  return {
    id: raw.id ?? '',
    name: raw.name ?? '',
    // 描述格式与冻结 mock 一致：工具 · 视觉/文本 · 窗口声明
    description: `${caps.tools ? '工具' : '对话'} · ${modality} · ${window}`,
  };
}

function createModelSource(): V9ModelSource | undefined {
  if (!process.env.EXPO_PUBLIC_API_URL) return undefined;
  return {
    async list() {
      const response = await apiFetch(API_PATHS.modelProviders);
      const payload: unknown = await response.json();
      const providers = (payload as { providers?: { models?: LiveModel[] }[] })?.providers ?? [];
      return providers.flatMap((provider) => (provider.models ?? []).map(toV9Model))
        .filter((model) => model.id && model.name);
    },
  };
}

// ---- 真实会话历史数据源（按更新日期分组，格式与 mock 一致）----
type LiveSession = { id?: string; title?: string; updatedAt?: string };

function createHistorySource(): V9HistorySource | undefined {
  if (!process.env.EXPO_PUBLIC_API_URL) return undefined;
  return {
    async list(): Promise<V9HistoryGroupView[]> {
      const response = await apiFetch(API_PATHS.sessions);
      const payload: unknown = await response.json();
      const rows = (payload as { sessions?: LiveSession[] })?.sessions ?? [];
      const byDate = new Map<string, { id: string; label: string; items: { id: string; title: string }[] }>();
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
    },
  };
}

// ---- 真实聊天数据源（历史 + 发送）----
const CHAT_SESSION_ID = 'default';

function formatChatTime(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? ''
    : date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
}

function createChatSource(): V9ChatSource | undefined {
  if (!process.env.EXPO_PUBLIC_API_URL) return undefined;
  return {
    async loadHistory(sessionId: string) {
      const response = await apiFetch(API_PATHS.history(sessionId));
      const payload: unknown = await response.json();
      const rows = (payload as { history?: { id?: string; role?: string; content?: string; createdAt?: string }[] })?.history ?? [];
      return rows.map((row): V9ChatMessage => ({
        id: row.id ?? '',
        role: (row.role === 'user' ? 'user' : 'assistant') as V9ChatRole,
        text: row.content ?? '',
        time: formatChatTime(row.createdAt ?? ''),
      })).filter((message) => message.text);
    },
    async uploadImage(dataUrl: string, name: string) {
      const response = await apiFetch(API_PATHS.uploads, {
        method: 'POST',
        body: JSON.stringify({ image: dataUrl, kind: 'image', name }),
        timeoutMs: 60_000,
      });
      const payload: unknown = await response.json();
      const id = (payload as { id?: string })?.id;
      if (!id) throw new Error((payload as { error?: string })?.error || 'image upload failed');
      return id;
    },
    async send(sessionId: string, text: string, imageIds?: string[]) {
      const response = await apiFetch(API_PATHS.chat, {
        method: 'POST',
        body: JSON.stringify({
          message: text,
          sessionId,
          ...(imageIds && imageIds.length ? { attachmentIds: imageIds } : {}),
        }),
        timeoutMs: 60_000,
      });
      const payload: unknown = await response.json();
      const result = payload as { reply?: string; assistantMessageId?: string; error?: string };
      if (result.error || !result.reply) throw new Error(result.error || 'empty reply');
      return { id: result.assistantMessageId ?? '', text: result.reply };
    },
    async latestSessionId() {
      const response = await apiFetch(API_PATHS.sessions);
      const payload: unknown = await response.json();
      const rows = (payload as { sessions?: { id?: string }[] })?.sessions ?? [];
      return rows.find((row) => typeof row.id === 'string' && row.id)?.id ?? null;
    },
    async newSession() {
      const response = await apiFetch(API_PATHS.sessions, {
        method: 'POST',
        body: JSON.stringify({ title: '新对话' }),
      });
      const payload: unknown = await response.json();
      const id = (payload as { session?: { id?: string } })?.session?.id;
      if (!id) throw new Error('new session failed');
      return id;
    },
  };
}

// ---- 真实画像数据源（服务端从记忆派生）----
function createProfileSource(): V9ProfileSource | undefined {
  if (!process.env.EXPO_PUBLIC_API_URL) return undefined;
  return {
    async load(): Promise<V9ProfileView> {
      const response = await apiFetch(API_PATHS.profile);
      const payload: unknown = await response.json();
      const profile = (payload as { profile?: Record<string, unknown> })?.profile ?? {};
      const sections = (profile.sections ?? {}) as Record<string, {
        memoryId?: string; content?: string; type?: string; status?: string;
        confidence?: number; keywords?: string[]; sourceQuote?: string;
        sourceCount?: number; updatedAt?: string; validFrom?: string;
      }[]>;
      const labels = (profile.sectionLabels ?? {}) as Record<string, string>;
      const groups = Object.entries(sections)
        .filter(([, items]) => Array.isArray(items) && items.length > 0)
        .map(([key, items]) => ({
          type: labels[key] ?? key,
          items: items.map((item): V9Memory => ({
            id: item.memoryId ?? '',
            content: item.content ?? '',
            type: (TYPE_LABEL[item.type ?? ''] ?? '事实') as V9MemoryType,
            status: STATUS_LABEL[item.status ?? ''] ?? '活跃',
            keywords: item.keywords ?? [],
            confidence: typeof item.confidence === 'number' ? item.confidence : 0,
            createdAt: item.validFrom ?? '',
            updatedAt: item.updatedAt ?? '',
            validFrom: item.validFrom ?? '',
            sourceQuote: item.sourceQuote ?? '',
            sourceSessionId: '',
            sourceCount: item.sourceCount ?? 0,
          })),
        }));
      const counts = (profile.counts ?? {}) as Record<string, number>;
      const feedback = (profile.feedback ?? {}) as { recent?: { action?: string; reason?: string; at?: string }[] };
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
    },
  };
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function formatFileDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return `${date.getMonth() + 1} 月 ${date.getDate()} 日 ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

function createWorkspaceFileSource(): V9FileSource | undefined {
  if (!process.env.EXPO_PUBLIC_API_URL) return undefined;
  return {
    async list() {
      const response = await apiFetch(API_PATHS.workspaceFiles());
      const payload: unknown = await response.json();
      const rows = (payload as {
        entries?: { path?: string; name?: string; type?: string; size?: number; mtime?: string }[];
      })?.entries ?? [];
      return rows
        .filter((row) => row.type === 'file' && row.name)
        .map((row) => {
          const ext = (row.name ?? '').split('.').pop()?.toUpperCase() ?? 'FILE';
          return {
            id: row.path ?? row.name ?? '',
            title: row.name ?? '',
            type: (ext === 'MD' || ext === 'PNG' || ext === 'JSON' ? ext : 'FILE') as 'MD' | 'PNG' | 'JSON' | 'FILE',
            size: formatFileSize(row.size ?? 0),
            date: formatFileDate(row.mtime ?? ''),
          };
        });
    },
  };
}

function renderPage(id: V9MainPageId, memorySource?: V9MemorySource, modelSource?: V9ModelSource, historySource?: V9HistorySource, chatSource?: V9ChatSource, profileSource?: V9ProfileSource, fileSource?: V9FileSource) {
  if (id === 'chat') return React.createElement(ChatScreen, { historySource, chatSource });
  if (id === 'tasks') return React.createElement(TasksScreen);
  if (id === 'files') return React.createElement(WorkspaceFilesScreen, { fileSource });
  if (id === 'settings') return React.createElement(SettingsScreen, { memorySource, modelSource, profileSource });
  return null;
}

function Root() {
  // 装配一次，避免每次渲染重建数据源导致 MemoryPage 反复拉取。
  const memorySource = useMemo(createMemorySource, []);
  const modelSource = useMemo(createModelSource, []);
  const historySource = useMemo(createHistorySource, []);
  const chatSource = useMemo(createChatSource, []);
  const profileSource = useMemo(createProfileSource, []);
  const fileSource = useMemo(createWorkspaceFileSource, []);
  return React.createElement(
    V9ErrorBoundary,
    null,
    React.createElement(
      SafeAreaProvider,
      null,
      React.createElement(V9Root, {
        renderPage: (id: V9MainPageId) => renderPage(id, memorySource, modelSource, historySource, chatSource, profileSource, fileSource),
      })
    )
  );
}

// registerRootComponent calls AppRegistry.registerComponent('main', () => App);
// It also ensures that whether you load the app in Expo Go or in a native build,
// the environment is set up appropriately
registerRootComponent(Root);
