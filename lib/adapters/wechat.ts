/**
 * 微信 ClawBot 数据源：二维码登录、状态查询与断开。
 *
 * 与语音/通话适配层一致：未配置真实后端时返回 undefined，页面回落提示。
 * 所有请求走统一 apiFetch（Bearer + 超时 + ApiError）。
 */
import type {
  V9WechatLogin,
  V9WechatLoginStatus,
  V9WechatSource,
  V9WechatStatus,
} from '../../app/v9/backend/types';
import { API_PATHS } from '../api/endpoints';
import { apiFetch } from '../api/client';

import { isLive } from './live';

export function createWechatSource(): V9WechatSource | undefined {
  if (!isLive()) return undefined;

  return {
    async status(): Promise<V9WechatStatus> {
      const response = await apiFetch(API_PATHS.wechatStatus);
      return (await response.json()) as V9WechatStatus;
    },

    async startLogin(): Promise<V9WechatLogin> {
      const response = await apiFetch(API_PATHS.wechatLoginQr, { method: 'POST' });
      return (await response.json()) as V9WechatLogin;
    },

    async pollLogin(qrcode: string, verifyCode?: string): Promise<V9WechatLoginStatus> {
      const response = await apiFetch(API_PATHS.wechatLoginQrStatus(qrcode, verifyCode));
      return (await response.json()) as V9WechatLoginStatus;
    },

    async disconnect(): Promise<V9WechatStatus> {
      const response = await apiFetch(API_PATHS.wechatDisconnect, { method: 'POST' });
      return (await response.json()) as V9WechatStatus;
    },
  };
}
