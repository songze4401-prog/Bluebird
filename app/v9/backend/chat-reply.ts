import type { V9VoiceResult } from './types';
import { ApiError, apiErrorFromPayload } from './errors';

export type ParsedChatReply = {
  id: string;
  text: string;
  persisted: boolean;
  /** 服务端已落盘的多段气泡；老服务端没有该字段时按单气泡处理。 */
  replies?: Array<{ id: string; text: string }>;
  voice?: V9VoiceResult;
};

/**
 * /chat 响应的统一解析：把服务端两段式链路产出的 voice 字段透传给聊天页。
 * 语音不可用时（关闭、阈值拒绝、合成失败）服务端不会带 voice，前端照常显示文字。
 */
export function parseChatReply(payload: unknown): ParsedChatReply {
  const result = payload as {
    reply?: string;
    assistantMessageId?: string;
    error?: string;
    code?: string;
    status?: number;
    persisted?: boolean;
    replies?: Array<{ id?: unknown; content?: unknown }>;
    voice?: { url?: unknown };
  };

  if (result.error || !result.reply) {
    // P3-2：错误体里的 code/status 不再被压成普通 Error，ChatScreen 才能
    // 按 code 给出可执行提示（429 → 稍后重试）。
    if (result.error || result.code) {
      throw apiErrorFromPayload(
        result,
        typeof result.status === 'number' ? result.status : 500,
        result.error || 'empty reply'
      );
    }
    throw new ApiError('empty reply');
  }

  const voice = result.voice && typeof result.voice.url === 'string'
    ? (result.voice as V9VoiceResult)
    : undefined;

  const replies = Array.isArray(result.replies)
    ? result.replies
        .filter(item => item && typeof item.content === 'string')
        .map((item, index) => ({
          id: typeof item.id === 'string' && item.id ? item.id : `${result.assistantMessageId ?? 'reply'}-${index}`,
          text: item.content as string,
        }))
    : undefined;

  return {
    id: result.assistantMessageId ?? '',
    text: result.reply,
    // 老服务端/测试 fixture 没这个字段时按"已落盘"处理，避免误报。
    persisted: result.persisted !== false,
    ...(replies && replies.length ? { replies } : {}),
    ...(voice ? { voice } : {}),
  };
}
