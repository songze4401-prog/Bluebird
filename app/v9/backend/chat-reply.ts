import type { V9VoiceResult } from './types';

/**
 * /chat 响应的统一解析：把服务端两段式链路产出的 voice 字段透传给聊天页。
 * 语音不可用时（关闭、阈值拒绝、合成失败）服务端不会带 voice，前端照常显示文字。
 */
export function parseChatReply(payload: unknown): {
  id: string;
  text: string;
  persisted: boolean;
  voice?: V9VoiceResult;
} {
  const result = payload as {
    reply?: string;
    assistantMessageId?: string;
    error?: string;
    persisted?: boolean;
    voice?: { url?: unknown };
  };
  if (result.error || !result.reply) throw new Error(result.error || 'empty reply');

  const voice = result.voice && typeof result.voice.url === 'string'
    ? (result.voice as V9VoiceResult)
    : undefined;

  return {
    id: result.assistantMessageId ?? '',
    text: result.reply,
    // 老服务端/测试 fixture 没这个字段时按"已落盘"处理，避免误报。
    persisted: result.persisted !== false,
    ...(voice ? { voice } : {}),
  };
}
