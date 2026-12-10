/**
 * 通话数据源（P1）：录音文件上传识别 + 前台回合。
 *
 * 与语音适配层同样的守卫：未配置真实后端时返回 undefined，页面回落提示。
 * 音频用 multipart 上传，避免把几十秒音频 base64 塞进 JSON。
 */
import type {
  V9AgentResultEvent,
  V9CallAnnounceInput,
  V9CallAnnounceResult,
  V9CallAsrResult,
  V9CallEndResult,
  V9CallPendingResult,
  V9CallSource,
  V9CallTurnInput,
  V9CallTurnResult,
} from '../../app/v9/backend/types';
import { API_PATHS } from '../api/endpoints';
import { apiFetch, TIMEOUTS } from '../api/client';

import { subscribeAgentResults } from './tasks';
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

    async announce(input: V9CallAnnounceInput): Promise<V9CallAnnounceResult> {
      const response = await apiFetch(API_PATHS.callAnnounce, {
        method: 'POST',
        body: JSON.stringify({
          sessionId: input.sessionId,
          callId: input.callId,
          taskIds: input.taskIds,
        }),
        timeoutMs: TIMEOUTS.chat,
      });
      return (await response.json()) as V9CallAnnounceResult;
    },

    // 挂断：只报结束时间，不取消任务（决策 4）。服务端靠它算「还欠着的播报条数」。
    async end(input: { sessionId: string; callId: string }): Promise<V9CallEndResult> {
      const response = await apiFetch(API_PATHS.callEnd, {
        method: 'POST',
        body: JSON.stringify({ sessionId: input.sessionId, callId: input.callId }),
      });
      return (await response.json()) as V9CallEndResult;
    },

    // 进入对话页时问一次；ack 让服务端把「已提示到哪」钉住，下次不再重复弹。
    async pending(
      sessionId: string,
      options: { ack?: boolean } = {}
    ): Promise<V9CallPendingResult> {
      const response = await apiFetch(API_PATHS.callPending(sessionId, options));
      return (await response.json()) as V9CallPendingResult;
    },

    // 结果流复用任务页同一套订阅（含 snapshot 去重与退避重连）；v9 只拿注入能力。
    async subscribeResults(
      sessionId: string,
      onEvent: (events: V9AgentResultEvent[]) => void,
      signal: AbortSignal
    ): Promise<void> {
      await subscribeAgentResults(sessionId, onEvent, signal);
    },
  };
}
