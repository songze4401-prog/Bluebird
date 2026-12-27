import { getApiBaseUrl } from '../api/runtime-config';

/**
 * 数据源启停开关。
 *
 * 未配置 `EXPO_PUBLIC_API_URL` 时，所有 live 数据源返回 `undefined`，
 * v9 页面回落到演示数据。这是刻意设计：没有后端也能完整看 UI，
 * 但界面上必须能看出是演示数据（见 F7，待办）。
 */
export function isLive(): boolean {
  return Boolean(getApiBaseUrl());
}
