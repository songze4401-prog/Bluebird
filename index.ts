import React, { useMemo } from 'react';
import { registerRootComponent } from 'expo';
import { Platform } from 'react-native';
import * as Sharing from 'expo-sharing';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { V9Root } from './app/v9/V9Root';
import { V9ErrorBoundary } from './app/v9/components/primitives/ErrorBoundary';
import { ChatScreen } from './app/v9/screens/ChatScreen';
import { TasksScreen } from './app/v9/screens/TasksScreen';
import { WorkspaceFilesScreen } from './app/v9/screens/WorkspaceFilesScreen';
import { SettingsScreen } from './app/v9/screens/settings/SettingsScreen';
import type { V9MainPageId } from './app/v9/navigation';
import type { V9MemorySource, V9ModelSource, V9HistorySource, V9HistoryGroupView, V9ChatSource, V9ProfileSource, V9ProfileView, V9FileSource, V9TaskSource, V9ApprovalSource, V9TaskView, V9ApprovalView, V9VoiceSource, V9VoiceConfig, V9VoiceResult } from './app/v9/backend/types';
import { parseChatReply } from './app/v9/backend/chat-reply';
import type { V9Memory, V9MemoryStatus, V9MemoryType, V9Model } from './app/v9/data/settings-mock';
import type { V9ChatMessage, V9ChatRole } from './app/v9/data/chat-mock';
import { apiFetch, API_BASE, TIMEOUTS } from './lib/api/client';
import { API_TOKEN } from './lib/constants';
import { API_PATHS } from './lib/api/endpoints';
import {
  deleteWorkspaceFile,
  downloadWorkspaceFile,
  downloadWorkspaceFileToCache,
  readWorkspaceText,
  saveWorkspaceText,
  uploadWorkspaceFile,
} from './lib/api/workspace-files';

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

// ---- 真实模型数据源（与记忆页同模式）----
type LiveModel = {
  id?: string; name?: string; contextWindow?: number;
  capabilities?: { tools?: boolean; vision?: boolean };
};

function toV9Model(raw: LiveModel, providerId?: string, defaults?: { providerId: string; modelId: string }): V9Model {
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
    providerId,
    isDefault: !!defaults && defaults.providerId === providerId && defaults.modelId === raw.id,
  };
}

type LiveProvider = {
  id?: string;
  name?: string;
  enabled?: boolean;
  models?: LiveModel[];
};

async function readProviderPayload() {
  const response = await apiFetch(API_PATHS.modelProviders);
  const payload: unknown = await response.json();
  const providers = (payload as { providers?: LiveProvider[] })?.providers ?? [];
  const defaults = (payload as { defaults?: { providerId: string; modelId: string } })?.defaults;
  return { providers, defaults };
}

function createModelSource(): V9ModelSource | undefined {
  if (!process.env.EXPO_PUBLIC_API_URL) return undefined;
  const assertOk = async (response: Response, fallback: string) => {
    if (response.ok) return;
    const payload: unknown = await response.json().catch(() => null);
    const error = (payload as { error?: string })?.error || fallback;
    throw new Error(error);
  };
  return {
    async list() {
      const { providers, defaults } = await readProviderPayload();
      return providers.flatMap((provider) =>
        (provider.models ?? []).map((model) => toV9Model(model, provider.id, defaults))
      ).filter((model) => model.id && model.name);
    },
    async setDefault(providerId, modelId) {
      const response = await apiFetch(API_PATHS.modelDefaults, {
        method: 'PUT',
        body: JSON.stringify({ providerId, modelId }),
      });
      await assertOk(response, '设置默认模型失败');
    },
    async remove(providerId) {
      const response = await apiFetch(API_PATHS.modelProvider(providerId), { method: 'DELETE' });
      await assertOk(response, '删除服务商失败');
    },
    async removeModel(providerId: string, modelId: string) {
      const response = await apiFetch(API_PATHS.modelProviderModel(providerId, modelId), { method: 'DELETE' });
      await assertOk(response, '删除模型失败');
    },
    async add({ name, baseUrl, apiKey, modelId }) {
      const response = await apiFetch(API_PATHS.modelProviders, {
        method: 'POST',
        body: JSON.stringify({
          name,
          baseUrl,
          apiKey,
          models: [{ id: modelId, name: modelId }],
        }),
      });
      await assertOk(response, '添加服务商失败');
      const payload: unknown = await response.json();
      const id = (payload as { provider?: { id?: string } })?.provider?.id;
      if (!id) throw new Error('添加成功但没有返回服务商 id');
      return { providerId: id };
    },
    async test(providerId) {
      const response = await apiFetch(API_PATHS.modelProviderTest(providerId), {
        method: 'POST',
        body: JSON.stringify({}),
        timeoutMs: 30_000,
      });
      const payload: unknown = await response.json().catch(() => null);
      if (!response.ok) return false;
      return (payload as { ok?: boolean })?.ok === true;
    },
    async getDefault() {
      const { defaults } = await readProviderPayload();
      return defaults && defaults.providerId && defaults.modelId
        ? { providerId: defaults.providerId, modelId: defaults.modelId }
        : null;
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
    async delete(id) {
      await apiFetch(API_PATHS.sessionDelete(id), { method: 'DELETE' });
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
        // 与服务端 Agent 预算对齐（默认 90s、上限 120s）；写死 60s 会让长工具轮
        // 在客户端先超时，而服务端继续执行并落盘。
        timeoutMs: TIMEOUTS.chat,
      });
      const payload: unknown = await response.json();
      return parseChatReply(payload);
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
    async read(id) {
      const result = await readWorkspaceText(id);
      return { content: result.content, version: result.version, editable: result.editable };
    },
    async save(id, content, version) {
      const result = await saveWorkspaceText(id, content, version);
      return result.version;
    },
    async remove(id) {
      await deleteWorkspaceFile(id);
    },
    async open(id, name) {
      if (Platform.OS === 'web') {
        const bytes = await downloadWorkspaceFile(id);
        if (typeof document === 'undefined') throw new Error('浏览器下载不可用');
        const buffer = new ArrayBuffer(bytes.byteLength);
        new Uint8Array(buffer).set(bytes);
        const url = URL.createObjectURL(new Blob([buffer], { type: 'application/octet-stream' }));
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = name;
        anchor.rel = 'noopener';
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 30_000);
        return;
      }
      // 原生端走原生网络栈写缓存，正文不进 JS 内存。
      const local = await downloadWorkspaceFileToCache(id, name);
      if (await local.canPreview()) {
        await local.preview({ title: name });
      } else if (await Sharing.isAvailableAsync()) {
        await Sharing.shareAsync(local.uri, { dialogTitle: name });
      } else {
        throw new Error('当前设备无法打开该文件');
      }
    },
    async upload(name, base64) {
      await uploadWorkspaceFile({ directory: '.', name, base64 });
    },
  };
}

// ---- 真实语音数据源（设置页语音分区 + 聊天语音气泡）----
function createVoiceSource(): V9VoiceSource | undefined {
  if (!process.env.EXPO_PUBLIC_API_URL) return undefined;
  async function request(path: string, init?: { method?: string; body?: string }) {
    const response = await apiFetch(path, init);
    const payload = await response.json();
    if (!response.ok) throw new Error(payload?.error || '语音服务请求失败');
    return payload;
  }
  return {
    async loadConfig() {
      const payload = await request('/voice/config');
      return payload.config as V9VoiceConfig;
    },
    async saveConfig(patch) {
      const payload = await request('/voice/config', {
        method: 'PUT',
        body: JSON.stringify(patch),
      });
      return payload.config as V9VoiceConfig;
    },
    async synthesize(text) {
      return await request('/voice/tts', {
        method: 'POST',
        body: JSON.stringify({ text }),
      }) as V9VoiceResult;
    },
    async test(text) {
      return await request('/voice/test', {
        method: 'POST',
        body: JSON.stringify({ ...(text ? { text } : {}) }),
      }) as V9VoiceResult;
    },
    async connect() {
      return await request('/voice/connect', { method: 'POST' }) as {
        ok: boolean;
        endpoint: string;
        elapsedMs: number;
        error?: string;
        code?: string;
      };
    },
    audioSource(path) {
      // /voice/audio 和聊天接口一样受全局 Bearer 鉴权；原生播放器不会自动
      // 带 token，必须把 Authorization 放进音频源，否则会静默 401。
      return {
        uri: `${API_BASE}${path}`,
        headers: { Authorization: `Bearer ${API_TOKEN}` },
      };
    },
  };
}

// ---- 真实任务数据源（任务页：进行中 / 已完成 / 待审批）----
const TASK_ACTIVE_STATUS = new Set(['queued', 'accepted', 'running', 'waiting_approval', 'retrying']);
const TASK_STATUS_LABEL: Record<string, string> = {
  queued: '排队中',
  accepted: '已接单',
  running: '执行中',
  waiting_approval: '等你审批',
  retrying: '重试中',
  recovery: '待恢复',
  completed: '结果已回传',
  failed: '失败',
  cancelled: '已取消',
  timed_out: '超时',
};
const APPROVAL_LABEL: Record<string, string> = {
  'workspace.write': '工作区写入',
  'review.escalate': '审校升级',
  'agent.improvement': '改进发布',
};

type LiveTask = {
  taskId?: string;
  goal?: string;
  taskType?: string;
  botId?: string;
  status?: string;
};

type LiveApproval = {
  approvalId?: string;
  botId?: string;
  taskId?: string;
  operation?: string;
  payload?: { path?: string; verdict?: string } | null;
  requestedAt?: string;
  status?: string;
};

function agentBadge(name: string): string {
  const text = String(name || '').trim();
  if (!text) return 'AG';
  return /^[\x20-\x7F]+$/.test(text) ? text.slice(0, 2).toUpperCase() : text.slice(0, 2);
}

async function loadAgentNames(): Promise<Record<string, string>> {
  try {
    const response = await apiFetch(API_PATHS.agents);
    const payload = (await response.json()) as { agents?: { botId?: string; displayName?: string }[] };
    const map: Record<string, string> = {};
    for (const row of payload.agents ?? []) {
      if (row?.botId) map[row.botId] = row.displayName || row.botId;
    }
    return map;
  } catch {
    return {};
  }
}

async function loadTasks(): Promise<LiveTask[]> {
  const response = await apiFetch(API_PATHS.agentTasksAll());
  const payload = (await response.json()) as { tasks?: LiveTask[] };
  return payload.tasks ?? [];
}

function toTaskView(task: LiveTask, names: Record<string, string>): V9TaskView {
  const botId = task.botId ?? '';
  const agent = names[botId] || botId || 'Agent';
  const goal = String(task.goal || '').split('\n')[0].trim();
  const title = goal ? (goal.length > 42 ? `${goal.slice(0, 42)}…` : goal) : (task.taskType || '任务');
  return {
    id: task.taskId ?? '',
    title,
    agent,
    badge: agentBadge(agent),
    status: TASK_STATUS_LABEL[task.status ?? ''] ?? (task.status ?? ''),
  };
}

function toApprovalView(approval: LiveApproval, names: Record<string, string>): V9ApprovalView {
  const botId = approval.botId ?? '';
  const agent = names[botId] || botId || 'Agent';
  const label = APPROVAL_LABEL[approval.operation ?? ''] || approval.operation || '待审批操作';
  const path = approval.payload && typeof approval.payload.path === 'string' ? approval.payload.path : '';
  const time = formatChatTime(approval.requestedAt ?? '');
  return {
    id: approval.approvalId ?? '',
    title: path ? `${label}：${path}` : label,
    agent,
    badge: agentBadge(agent),
    meta: time ? `${agent} · ${time}` : agent,
  };
}

function createTaskSource(): V9TaskSource | undefined {
  if (!process.env.EXPO_PUBLIC_API_URL) return undefined;
  return {
    async listActive() {
      const [names, tasks] = await Promise.all([loadAgentNames(), loadTasks()]);
      return tasks
        .filter((task) => TASK_ACTIVE_STATUS.has(String(task.status)))
        .map((task) => toTaskView(task, names));
    },
    async listDone() {
      const [names, tasks] = await Promise.all([loadAgentNames(), loadTasks()]);
      return tasks
        .filter((task) => !TASK_ACTIVE_STATUS.has(String(task.status)))
        .map((task) => toTaskView(task, names));
    },
    async cancel(id) {
      await apiFetch(API_PATHS.agentTaskCancel(id), { method: 'POST' });
    },
  };
}

function createApprovalSource(): V9ApprovalSource | undefined {
  if (!process.env.EXPO_PUBLIC_API_URL) return undefined;
  return {
    async listPending() {
      const names = await loadAgentNames();
      const botIds = Object.keys(names);
      if (botIds.length === 0) return [];
      const groups = await Promise.all(
        botIds.map(async (botId) => {
          try {
            const response = await apiFetch(API_PATHS.agentApprovals(botId, 20));
            const payload = (await response.json()) as { approvals?: LiveApproval[] };
            return (payload.approvals ?? [])
              .filter((item) => item?.status === 'pending')
              .map((item) => ({ ...item, botId: item.botId || botId }));
          } catch {
            return [];
          }
        })
      );
      return groups.flat().map((item) => toApprovalView(item, names));
    },
    async decide(id, action) {
      const path = action === 'approve' ? API_PATHS.agentApprovalApprove(id) : API_PATHS.agentApprovalReject(id);
      await apiFetch(path, {
        method: 'POST',
        body: JSON.stringify({ reason: action === 'approve' ? '在任务页同意' : '在任务页拒绝' }),
      });
    },
  };
}

function renderPage(id: V9MainPageId, memorySource?: V9MemorySource, modelSource?: V9ModelSource, historySource?: V9HistorySource, chatSource?: V9ChatSource, profileSource?: V9ProfileSource, fileSource?: V9FileSource, taskSource?: V9TaskSource, approvalSource?: V9ApprovalSource, voiceSource?: V9VoiceSource) {
  if (id === 'chat') return React.createElement(ChatScreen, { historySource, chatSource, voiceSource });
  if (id === 'tasks') return React.createElement(TasksScreen, { taskSource, approvalSource });
  if (id === 'files') return React.createElement(WorkspaceFilesScreen, { fileSource });
  if (id === 'settings') return React.createElement(SettingsScreen, { memorySource, modelSource, profileSource, voiceSource });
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
  const taskSource = useMemo(createTaskSource, []);
  const approvalSource = useMemo(createApprovalSource, []);
  const voiceSource = useMemo(createVoiceSource, []);
  return React.createElement(
    V9ErrorBoundary,
    null,
    React.createElement(
      SafeAreaProvider,
      null,
      React.createElement(V9Root, {
        renderPage: (id: V9MainPageId) => renderPage(id, memorySource, modelSource, historySource, chatSource, profileSource, fileSource, taskSource, approvalSource, voiceSource),
      })
    )
  );
}

// registerRootComponent calls AppRegistry.registerComponent('main', () => App);
// It also ensures that whether you load the app in Expo Go or in a native build,
// the environment is set up appropriately
registerRootComponent(Root);
