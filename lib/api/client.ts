// 网络层收口：组件层不再直接调用 fetch，也不自行拼基础地址与鉴权头。
// EXPO_PUBLIC_* 在打包期内联，读取方式与 lib/constants 保持一致。
//
// 阶段 3 增补：
//   - 默认超时（15s）：重构前只有 /chat、上传、presence 各自带超时，
//     其余 20+ 个请求没有超时，网络卡住会永久停在 loading/saving
//   - 外部 AbortSignal 合并：调用方取消（切换会话 / 卸载）时内部请求一起中止

import { API_TOKEN } from '../constants';

export const API_BASE = process.env.EXPO_PUBLIC_API_URL ?? '';

// 各接口的超时预算（毫秒）。默认 15s，presence 10s，上传 60s。
//
// chat / stream 必须覆盖服务端 Agent 单轮预算：server/agent-policy.js 的
// budgets.maxTotalMs 默认 90s、上限 120s。客户端若短于它，长工具轮会先在
// 客户端超时——服务端仍继续执行并落盘，用户看到「发送失败」，重试后出现
// 重复回复（幽灵消息）。这里取 120s 上限 + 30s 收尾余量。
export const TIMEOUTS = {
  default: 15_000,
  chat: 150_000,
  stream: 150_000,
  presence: 10_000,
  upload: 60_000,
} as const;

export type ApiRequestInit = RequestInit & {
  // 不传则用 TIMEOUTS.default
  timeoutMs?: number;
};

// 统一请求入口：自动带上鉴权头；有 body 且调用方未显式指定时补 JSON 类型；
// 统一套上超时，并与调用方传入的 signal 合并。
export async function apiFetch(
  path: string,
  init: ApiRequestInit = {}
): Promise<Response> {
  const {
    timeoutMs = TIMEOUTS.default,
    signal: externalSignal,
    ...rest
  } = init;

  const headers = new Headers(rest.headers);

  headers.set('Authorization', `Bearer ${API_TOKEN}`);

  if (rest.body !== undefined && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  // 外部 signal 与内部超时合并：任一触发都中止底层请求
  const onExternalAbort = () => controller.abort();

  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener('abort', onExternalAbort);
  }

  try {
    return await fetch(`${API_BASE}${path}`, {
      ...rest,
      headers,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);

    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}
