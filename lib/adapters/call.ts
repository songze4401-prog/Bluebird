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
  V9CallSentence,
  V9CallStream,
  V9CallStreamHandlers,
  V9CallTurnInput,
  V9CallTurnResult,
} from '../../app/v9/backend/types';
import { API_PATHS } from '../api/endpoints';
import { apiFetch, TIMEOUTS } from '../api/client';
import { getApiBaseUrl, getApiToken, registerApiRequest } from '../api/runtime-config';
import { Platform } from 'react-native';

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

    /**
     * 实时识别：麦克风 PCM 经 WebSocket 上行，服务端桥接流式转写。
     * 原生端用 Authorization 头；Web 端 WebSocket 不支持自定义头，改用 query。
     */
    stream(sessionId: string, handlers: V9CallStreamHandlers): V9CallStream | null {
      const apiBase = getApiBaseUrl();
      const token = getApiToken();
      if (!apiBase) return null;

      const base = apiBase.replace(/^http/i, 'ws');
      const useQueryToken = Platform.OS === 'web';
      const url = useQueryToken && token
        ? `${base}/call/stream?token=${encodeURIComponent(token)}`
        : `${base}/call/stream`;

      let socket: WebSocket;
      try {
        // React Native 的 WebSocket 支持第三个参数传 headers，DOM 类型里没有。
        socket = new (WebSocket as unknown as {
          new (
            url: string,
            protocols?: string | string[],
            options?: { headers?: Record<string, string> }
          ): WebSocket;
        })(
          url,
          undefined,
          useQueryToken || !token ? undefined : { headers: { Authorization: `Bearer ${token}` } }
        );
      } catch (_) {
        return null;
      }
      const unregisterApiRequest = registerApiRequest(() => socket.close());

      socket.onopen = () => {
        socket.send(JSON.stringify({ type: 'start', sessionId }));
      };

      socket.onmessage = event => {
        let message: Record<string, unknown>;
        try {
          message = JSON.parse(String(event.data));
        } catch (_) {
          return;
        }
        const text = typeof message.text === 'string' ? message.text : '';
        const sentenceId = typeof message.sentenceId === 'number' ? message.sentenceId : null;

        if (message.type === 'ready') {
          handlers.onReady({
            sampleRate: typeof message.sampleRate === 'number' ? message.sampleRate : 16000,
          });
        } else if (message.type === 'partial') {
          handlers.onPartial({ text, sentenceId });
        } else if (message.type === 'sentence') {
          handlers.onSentence({
            text,
            sentenceId,
            beginTime: typeof message.beginTime === 'number' ? message.beginTime : null,
            endTime: typeof message.endTime === 'number' ? message.endTime : null,
          });
        } else if (message.type === 'done') {
          const sentences = Array.isArray(message.sentences) ? message.sentences : [];
          handlers.onDone({
            text,
            sentences: sentences as V9CallSentence[],
          });
        } else if (message.type === 'error') {
          handlers.onError({
            code: typeof message.code === 'string' ? message.code : 'call_stream_failed',
            message: typeof message.message === 'string' ? message.message : '实时识别失败',
          });
        }
      };

      socket.onerror = () => {
        handlers.onError({ code: 'call_stream_socket', message: '实时识别连接失败' });
      };

      socket.onclose = () => {
        unregisterApiRequest();
        handlers.onClose();
      };

      return {
        sendAudio(chunk: ArrayBuffer) {
          if (socket.readyState === 1) socket.send(chunk);
        },
        finish() {
          if (socket.readyState === 1) socket.send(JSON.stringify({ type: 'finish' }));
        },
        cancel() {
          try {
            socket.close();
          } catch (_) {
            /* 已关闭 */
          }
        },
      };
    },
  };
}
