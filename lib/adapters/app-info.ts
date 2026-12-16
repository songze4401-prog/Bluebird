/**
 * 应用信息数据源：读取后端根接口（GET /）返回的版本号。
 *
 * 版本号只是左栏品牌头部的一行小字：未配置后端、请求失败或字段缺失时
 * 返回 null，让界面安静地不显示，而不是把网络错误暴露在导航区。
 */
import type { V9AppInfo, V9AppInfoSource } from '../../app/v9/backend/types';
import { apiFetch } from '../api/client';
import { API_PATHS } from '../api/endpoints';

import { isLive } from './live';

/** 从根接口响应里取版本号；非字符串或空白一律按缺失处理。 */
export function readServerVersion(payload: unknown): string | null {
  const version = (payload as { version?: unknown } | null)?.version;
  if (typeof version !== 'string') return null;
  const trimmed = version.trim();
  return trimmed ? trimmed : null;
}

export function createAppInfoSource(): V9AppInfoSource | undefined {
  if (!isLive()) return undefined;
  return {
    async info(): Promise<V9AppInfo | null> {
      try {
        const response = await apiFetch(API_PATHS.appInfo);
        const payload: unknown = await response.json();
        const version = readServerVersion(payload);
        return version ? { version } : null;
      } catch {
        return null;
      }
    },
  };
}
