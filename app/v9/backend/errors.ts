/**
 * v9 独立文件树内的错误合同镜像。
 *
 * 架构测试禁止 v9 源码相对引用旧 lib；而聊天页必须用 code → 可执行提示。
 * 这里只镜像 lib/api/errors.ts 的公开形状与动作提示，不引入旧层依赖。
 * 提示文案与 lib 保持一致，由 tests/unit/api-errors.test.ts 的双写断言约束。
 */

export type V9ApiErrorCode = string;

export type V9ApiErrorInit = {
  status?: number;
  code?: V9ApiErrorCode | null;
  detail?: string | null;
  requireConfirm?: boolean;
};

const ACTION_HINTS: Partial<Record<string, string>> = {
  auth: '请到「模型与 API」检查该服务商的 API Key 是否有效。',
  not_configured: '请到「模型与 API」配置可用的服务商与密钥。',
  provider_not_found: '请到「模型与 API」选择已存在的服务商。',
  provider_disabled: '该服务商已禁用，请在「模型与 API」中启用后重试。',
  model_not_found: '该模型不存在，请在「模型与 API」中重新选择。',
  model_disabled: '该模型已禁用，请在「模型与 API」中启用后重试。',
  empty_response: '模型未返回有效正文，请重试或切换模型。',
  invalid_message: '请输入消息后再发送。',
  capability: '当前模型不支持这项能力，可在「模型与 API」切换模型后再试。',
  rate_limit: '服务商侧限流了，稍等片刻再试。',
  endpoint_missing: '该地址没有 /models 端点，请确认 Base URL 是否正确。',
};

export class ApiError extends Error {
  readonly status: number;
  readonly code: V9ApiErrorCode | null;
  readonly detail: string | null;
  readonly requireConfirm: boolean;

  constructor(message: string, init: V9ApiErrorInit = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = init.status ?? 0;
    this.code = init.code ?? null;
    this.detail = init.detail ?? null;
    this.requireConfirm = init.requireConfirm === true;
  }

  get actionHint(): string | null {
    return this.code ? ACTION_HINTS[this.code] ?? null : null;
  }
}

export function isApiError(error: unknown): error is ApiError {
  return error instanceof ApiError;
}

export function apiErrorFromPayload(
  payload: unknown,
  status: number,
  fallback: string
): ApiError {
  const body =
    payload && typeof payload === 'object'
      ? (payload as {
          error?: string;
          code?: string;
          detail?: string;
          requireConfirm?: boolean;
        })
      : {};
  return new ApiError(
    typeof body.error === 'string' && body.error ? body.error : fallback,
    {
      status,
      code: typeof body.code === 'string' ? body.code : null,
      detail: typeof body.detail === 'string' ? body.detail : null,
      requireConfirm: body.requireConfirm === true,
    }
  );
}

export function errorMessageWithHint(error: ApiError): string {
  const hint = error.actionHint;
  if (!hint) return error.message;
  return error.message.includes(hint) ? error.message : `${error.message}\n\n${hint}`;
}
