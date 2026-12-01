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
import type { V9MemorySource } from './app/v9/backend/types';
import type { V9Memory, V9MemoryStatus, V9MemoryType } from './app/v9/data/settings-mock';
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

function renderPage(id: V9MainPageId, memorySource?: V9MemorySource) {
  if (id === 'chat') return React.createElement(ChatScreen);
  if (id === 'tasks') return React.createElement(TasksScreen);
  if (id === 'files') return React.createElement(WorkspaceFilesScreen);
  if (id === 'settings') return React.createElement(SettingsScreen, { memorySource });
  return null;
}

function Root() {
  // 装配一次，避免每次渲染重建数据源导致 MemoryPage 反复拉取。
  const memorySource = useMemo(createMemorySource, []);
  return React.createElement(
    V9ErrorBoundary,
    null,
    React.createElement(
      SafeAreaProvider,
      null,
      React.createElement(V9Root, {
        renderPage: (id: V9MainPageId) => renderPage(id, memorySource),
      })
    )
  );
}

// registerRootComponent calls AppRegistry.registerComponent('main', () => App);
// It also ensures that whether you load the app in Expo Go or in a native build,
// the environment is set up appropriately
registerRootComponent(Root);
