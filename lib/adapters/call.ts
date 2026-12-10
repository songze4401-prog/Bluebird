/**
 * 通话数据源（P1）：录音文件上传识别 + 前台回合。
 *
 * 与语音适配层同样的守卫：未配置真实后端时返回 undefined，页面回落提示。
 * 音频用 multipart 上传，避免把几十秒音频 base64 塞进 JSON。
 */
import type {
  V9CallAsrResult,
  V9CallSource,
  V9CallTurnInput,
  V9CallTurnResult,
} from '../../app/v9/backend/types';
import { API_PATHS } from '../api/endpoints';
import { apiFetch, TIMEOUTS } from '../api/client';

import { isLive } from './live';

export function createCallSource(): V9CallSource | undefined {
  if (!isLive()) return undefined;

  return {
    async transcribe(uri: string, mime: string): Promise<V9CallAsrResult> {
      const form = new FormData();
      // React Native 的 FormData 接受 { uri, name, type } 文件描述；
      // Web 端走 Blob 分支，这里保持 RN 类型断言即可。
      form.append('audio', {
        uri,
        name: mime.includes('mp4') || mime.includes('m4a') ? 'call.m4a' : 'call.wav',
        type: mime,
      } as unknown as Blob);

      const response = await apiFetch(API_PATHS.callAsr, {
        method: 'POST',
        body: form,
        timeoutMs: TIMEOUTS.upload,
      });
      const payload = await response.json();
      return {
        text: String(payload.text || ''),
        durationMs: typeof payload.durationMs === 'number' ? payload.durationMs : null,
        elapsedMs: typeof payload.elapsedMs === 'number' ? payload.elapsedMs : undefined,
      };
    },

    async turn(input: V9CallTurnInput): Promise<V9CallTurnResult> {
      const response = await apiFetch(API_PATHS.callTurn, {
        method: 'POST',
        body: JSON.stringify({
          sessionId: input.sessionId,
          callId: input.callId,
          text: input.text,
          clientMessageId: input.clientMessageId,
        }),
        timeoutMs: TIMEOUTS.chat,
      });
      return (await response.json()) as V9CallTurnResult;
    },
  };
}
