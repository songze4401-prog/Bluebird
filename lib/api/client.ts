// 网络层收口：组件层不再直接调用 fetch，也不自行拼基础地址与鉴权头。
// EXPO_PUBLIC_* 在打包期内联，读取方式与 lib/constants 保持一致。
//
// 阶段 3 增补：
//   - 默认超时（15s）：重构前只有 /chat、上传、presence 各自带超时，
//     其余 20+ 个请求没有超时，网络卡住会永久停在 loading/saving
//   - 外部 AbortSignal 合并：调用方取消（切换会话 / 卸载）时内部请求一起中止

import { apiErrorFromPayload } from './errors';
import {
  API_BASE,
  getApiBaseUrl,
  getApiToken,
  registerApiRequest,
} from './runtime-config';

export { API_BASE };

// 各接口的超时预算（毫秒）。默认 15s，presence 10s，上传 60s。
//
// chat / stream 必须覆盖服务端最坏预算：agent-policy 的 maxTotalMs 上限 120s，
// 加上核对重试 90s 与 voice TTS 追加时间后仍可能超过 150s。客户端若先超时，
// 服务端会继续执行并落盘，用户重试就会出现第二条回复。P3-8 按任务书口径
// 把客户端预算提到 200s；服务端把核对重试计入 maxTotalMs 属另一选择，此处不改。
export const TIMEOUTS = {
  default: 15_000,
  chat: 200_000,
  stream: 200_000,
  presence: 10_000,
  upload: 60_000,
} as const;

export type ApiRequestInit = RequestInit & {
  // 不传则用 TIMEOUTS.default
  timeoutMs?: number;
  // 调用方明确要自己处理非 2xx（例如模型连接测试要把 401 显示成 false）时置 true。
  // 默认必须抛 ApiError，避免 401/429 被 adapter 当成空数据。
  allowErrorStatus?: boolean;
};

// P3-7：body 读取同样纳入超时预算。超时用的 controller 在响应头到达后并未失效，
// 这里为 json()/text()/arrayBuffer() 各自重新计时；流式 body 不走这些方法，
// 由调用方自己的 signal 控制，不会被误杀。
function withBodyTimeout(
  response: Response,
  controller: AbortController,
  timeoutMs: number,
  onBodyConsumed: () => void
): Response {
  return new Proxy(response, {
    get(target, prop, receiver) {
      if (prop === 'json' || prop === 'text' || prop === 'arrayBuffer') {
        const original = Reflect.get(target, prop, target) as (
          ...args: unknown[]
        ) => Promise<unknown>;
        return async (...args: unknown[]) => {
          const timer = setTimeout(() => controller.abort(), timeoutMs);
          try {
            return await original.apply(target, args);
          } finally {
            clearTimeout(timer);
            onBodyConsumed();
          }
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as Response;
}

// 统一请求入口：自动带上鉴权头；有 body 且调用方未显式指定时补 JSON 类型；
// 统一套上超时，并与调用方传入的 signal 合并。
export async function apiFetch(
  path: string,
  init: ApiRequestInit = {}
): Promise<Response> {
  const {
    timeoutMs = TIMEOUTS.default,
    signal: externalSignal,
    allowErrorStatus = false,
    ...rest
  } = init;

  const headers = new Headers(rest.headers);
  const token = getApiToken();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  else headers.delete('Authorization');

  const isFormData =
    typeof FormData !== 'undefined' && rest.body instanceof FormData;
  if (rest.body !== undefined && !isFormData && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let unregisterRequest = () => {};
  let settled = false;
  const cleanup = () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    unregisterRequest();
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
  };
  unregisterRequest = registerApiRequest(() => {
    controller.abort();
    cleanup();
  });

  // 外部 signal 与内部超时合并：任一触发都中止底层请求
  const onExternalAbort = () => controller.abort();

  if (externalSignal) {
    if (externalSignal.aborted) controller.abort();
    else externalSignal.addEventListener('abort', onExternalAbort);
  }

  try {
    const response = await fetch(`${getApiBaseUrl()}${path}`, {
      ...rest,
      headers,
      signal: controller.signal,
    });

    // P3-1：401/429 不能再被 adapter 当空数组/空对象吞掉。
    if (!response.ok && !allowErrorStatus) {
      let payload: unknown = null;
      try {
        payload = await response.json();
      } catch (_) {
        try {
          payload = await response.text();
        } catch (_) {
          /* 错误体读不出来时用状态兜底 */
        }
      }
      throw apiErrorFromPayload(
        payload,
        response.status,
        `请求失败（${response.status}）`
      );
    }

    clearTimeout(timer);
    return withBodyTimeout(response, controller, timeoutMs, cleanup);
  } catch (error) {
    cleanup();
    throw error;
  }
}
