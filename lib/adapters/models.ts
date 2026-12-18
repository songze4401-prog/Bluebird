/**
 * 模型数据源：服务商 + 模型 → 冻结 UI 的模型条目。
 *
 * 描述格式（`工具 · 视觉 · 128K 窗口声明`）与冻结 mock 完全一致，
 * 改动这里会直接改变设置页的文案，因此 `toV9Model` 单独导出并测试。
 */
import type { V9ModelSource, V9SearchMcpConfig, V9SearchMcpService, V9SearchMcpTestResult } from '../../app/v9/backend/types';
import type { V9Model } from '../../app/v9/data/settings-mock';
import { apiFetch } from '../api/client';
import { API_PATHS } from '../api/endpoints';

import { isLive } from './live';

export type LiveModel = {
  id?: string;
  name?: string;
  contextWindow?: number;
  capabilities?: { tools?: boolean; vision?: boolean; reasoning?: boolean };
};

export type LiveProvider = {
  id?: string;
  name?: string;
  enabled?: boolean;
  models?: LiveModel[];
};

// 上游 /models 是 OpenAI 兼容接口，只返回模型 id，没有 name 字段。
// 「读取接口模型」同步进来的 name 因此等于 id；模型页直接渲染 id 时，
// 日期快照后缀、vendor 前缀和连字符混在一起很难读。这里做纯展示层兜底，
// 不改任何持久化数据。
const BRAND_CASE: Record<string, string> = {
  qwen: 'Qwen',
  deepseek: 'DeepSeek',
  glm: 'GLM',
  zhipu: 'ZHIPU',
  kimi: 'Kimi',
  stepfun: 'StepFun',
  xing: 'Xing',
  gui: 'GUI',
};

/** 模型 id → 可读名称（去 vendor 前缀 / 日期后缀，品牌大小写）。 */
export function prettyModelName(id: string): string {
  const raw = String(id || '').trim();
  if (!raw) return '';

  let value = raw;
  // vendor 命名空间前缀：Xing/Xing4.1-Preview、vanchin/deepseek-v4-pro
  const slash = value.lastIndexOf('/');
  if (slash >= 0 && slash < value.length - 1) value = value.slice(slash + 1);
  // 日期快照后缀：-2025-07-28 / -20250728 / -0813
  value = value
    .replace(/[-_]\d{4}-\d{2}-\d{2}$/i, '')
    .replace(/[-_]\d{8}$/i, '')
    .replace(/[-_]\d{4}$/i, '');
  value = value.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!value) return raw;

  return value
    .split(' ')
    .map((word) => {
      const lower = word.toLowerCase();
      if (BRAND_CASE[lower]) return BRAND_CASE[lower];
      if (/^v\d/i.test(word)) return word.toUpperCase();
      return word.charAt(0).toUpperCase() + word.slice(1);
    })
    .join(' ');
}

export function toV9Model(
  raw: LiveModel,
  provider?: { id?: string; name?: string },
  defaults?: { providerId: string; modelId: string }
): V9Model {
  const caps = raw.capabilities ?? {};
  const modality = caps.vision ? '视觉' : '文本';
  const window = raw.contextWindow
    ? `${
        raw.contextWindow >= 1_000_000
          ? `${Math.round(raw.contextWindow / 1_000_000)}M`
          : `${Math.round(raw.contextWindow / 1000)}K`
      } 窗口声明`
    : '窗口未声明';
  // 服务端/user 提供过真实名称时尊重它；只有「没名称」或「名称就是 id」
  // （上游同步的占位）时才走展示美化。
  const providedName = typeof raw.name === 'string' ? raw.name.trim() : '';
  const name =
    providedName && providedName !== raw.id ? providedName : prettyModelName(raw.id ?? '');
  return {
    id: raw.id ?? '',
    name,
    // 描述格式与冻结 mock 一致：工具 · 视觉/文本 · 窗口声明
    description: `${caps.tools ? '工具' : '对话'} · ${modality} · ${window}`,
    providerId: provider?.id,
    providerName: provider?.name,
    ...(Number.isFinite(raw.contextWindow) && Number(raw.contextWindow) > 0
      ? { contextWindow: Math.floor(Number(raw.contextWindow)) }
      : {}),
    isDefault:
      !!defaults && !!provider && defaults.providerId === provider.id && defaults.modelId === raw.id,
    capabilities: {
      vision: caps.vision === true,
      tools: caps.tools === true,
      reasoning: caps.reasoning === true,
    },
  };
}

export async function readProviderPayload() {
  const response = await apiFetch(API_PATHS.modelProviders);
  const payload: unknown = await response.json();
  const providers = (payload as { providers?: LiveProvider[] })?.providers ?? [];
  const defaults = (payload as { defaults?: { providerId: string; modelId: string } })?.defaults;
  return { providers, defaults };
}

export function createModelSource(): V9ModelSource | undefined {
  if (!isLive()) return undefined;

  const assertOk = async (response: Response, fallback: string) => {
    if (response.ok) return;
    const payload: unknown = await response.json().catch(() => null);
    const error = (payload as { error?: string })?.error || fallback;
    throw new Error(error);
  };

  return {
    async list() {
      const { providers, defaults } = await readProviderPayload();
      return providers
        .flatMap((provider) =>
          (provider.models ?? []).map((model) => toV9Model(model, { id: provider.id, name: provider.name }, defaults))
        )
        .filter((model) => model.id && model.name);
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
      const response = await apiFetch(API_PATHS.modelProviderModel(providerId, modelId), {
        method: 'DELETE',
      });
      await assertOk(response, '删除模型失败');
    },
    async syncModels(providerId) {
      const response = await apiFetch(API_PATHS.modelProviderSync(providerId), {
        method: 'POST',
        body: JSON.stringify({}),
      });
      await assertOk(response, '读取接口模型失败');
      const payload: unknown = await response.json();
      const added = (payload as { added?: unknown[] })?.added;
      return { added: Array.isArray(added) ? added.length : 0 };
    },
    async add({ name, baseUrl, apiKey, modelId, capabilities }) {
      const response = await apiFetch(API_PATHS.modelProviders, {
        method: 'POST',
        body: JSON.stringify({
          name,
          baseUrl,
          apiKey,
          models: [
            {
              id: modelId,
              name: modelId,
              ...(capabilities ? { capabilities } : {}),
            },
          ],
        }),
      });
      await assertOk(response, '添加服务商失败');
      const payload: unknown = await response.json();
      const id = (payload as { provider?: { id?: string } })?.provider?.id;
      if (!id) throw new Error('添加成功但没有返回服务商 id');
      return { providerId: id };
    },
    async update(providerId, input) {
      // PATCH 语义：apiKey 为 null/缺省时服务端保留已存密钥（不意外覆盖）。
      const body: Record<string, unknown> = {};
      if (input.name !== undefined) body.name = input.name;
      if (input.baseUrl !== undefined) body.baseUrl = input.baseUrl;
      if (input.apiKey) body.apiKey = input.apiKey;
      if (input.models) body.models = input.models;
      const response = await apiFetch(API_PATHS.modelProvider(providerId), {
        method: 'PATCH',
        body: JSON.stringify(body),
      });
      await assertOk(response, '更新服务商失败');
      return { providerId };
    },
    async test(providerId) {
      const response = await apiFetch(API_PATHS.modelProviderTest(providerId), {
        method: 'POST',
        body: JSON.stringify({}),
        timeoutMs: 30_000,
        // 连接测试刻意把 401 当 false，不让全局 ApiError 中断
        allowErrorStatus: true,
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
    async setBuiltinKey(apiKey: string) {
      const response = await apiFetch(API_PATHS.modelBuiltinKey, {
        method: 'PUT',
        body: JSON.stringify({ apiKey }),
      });
      await assertOk(response, '保存联网搜索 Key 失败');
      const payload = (await response.json().catch(() => null)) as
        | { apiKeySet?: boolean; webToolsReady?: boolean }
        | null;
      return {
        apiKeySet: payload?.apiKeySet === true,
        webToolsReady: payload?.webToolsReady === true,
      };
    },
    async getSearchMcp() {
      const response = await apiFetch(API_PATHS.searchMcp);
      await assertOk(response, '读取搜索服务配置失败');
      const payload = (await response.json().catch(() => null)) as { config?: V9SearchMcpConfig } | null;
      if (!payload || !payload.config) throw new Error('读取搜索服务配置失败');
      return payload.config;
    },
    async testSearchMcp(draft) {
      const response = await apiFetch(API_PATHS.searchMcpTest, {
        method: 'POST',
        body: JSON.stringify(draft),
        // 握手 15s + 试搜 30s，留足余量。
        timeoutMs: 60_000,
        allowErrorStatus: true,
      });
      const payload = (await response.json().catch(() => null)) as
        | (V9SearchMcpTestResult & { error?: unknown })
        | null;
      if (!response.ok) {
        const message = payload && typeof payload.error === 'string' ? payload.error : '测试搜索服务失败';
        throw new Error(message);
      }
      if (!payload) throw new Error('测试搜索服务失败');
      return payload as V9SearchMcpTestResult;
    },
    async saveSearchMcp(draft) {
      const response = await apiFetch(API_PATHS.searchMcp, {
        method: 'PUT',
        body: JSON.stringify(draft),
        timeoutMs: 30_000,
      });
      await assertOk(response, '保存搜索服务失败');
      const payload = (await response.json().catch(() => null)) as
        | { config?: V9SearchMcpConfig; service?: V9SearchMcpService; requiresTest?: boolean; source?: string }
        | null;
      if (!payload || !payload.config) throw new Error('保存搜索服务失败');
      return {
        config: payload.config,
        service: payload.service,
        requiresTest: payload.requiresTest === true,
        source: payload.source,
      };
    },
    async setSearchMcpEnabled(enabled: boolean, id?: string) {
      const response = await apiFetch(API_PATHS.searchMcpEnabled, {
        method: 'PATCH',
        body: JSON.stringify(id ? { enabled, id } : { enabled }),
        timeoutMs: 30_000,
      });
      await assertOk(response, enabled ? '启用搜索服务失败' : '停用搜索服务失败');
      const payload = (await response.json().catch(() => null)) as
        | { config?: V9SearchMcpConfig; source?: string }
        | null;
      if (!payload || !payload.config) throw new Error('更新搜索服务状态失败');
      return { config: payload.config, source: payload.source };
    },
    async removeSearchMcp(id: string) {
      const response = await apiFetch(API_PATHS.searchMcpService(id), {
        method: 'DELETE',
        timeoutMs: 30_000,
      });
      await assertOk(response, '删除搜索服务失败');
      const payload = (await response.json().catch(() => null)) as
        | { config?: V9SearchMcpConfig; source?: string }
        | null;
      if (!payload || !payload.config) throw new Error('删除搜索服务失败');
      return { config: payload.config, source: payload.source };
    },
  };
}
