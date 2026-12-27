import type { V9VoiceResult } from './types';
import { ApiError, apiErrorFromPayload } from './errors';
import { toAgentSteps, type V9AgentStep } from '../data/agent-steps';

/**
 * 回复附带的图片/表情包声明（服务端 `assistantAttachments`）。
 * 只保留渲染需要的字段，不做任何地址拼接——那是数据源层的职责。
 */
export type ParsedReplyAttachment = {
  id: string;
  kind?: string;
  mime?: string;
  name?: string;
};

/** 数据源层补全的可渲染图片地址。 */
export type ParsedReplyImage = {
  uri: string;
  name: string;
  headers?: Record<string, string>;
};

/** 结构化网页出处（标题 + 公开 URL），桌面内置浏览器点击后右栏打开。 */
export type ParsedWebSource = {
  title: string;
  url: string;
};

export type ParsedChatReply = {
  id: string;
  text: string;
  persisted: boolean;
  /** 服务端已落盘的多段气泡；老服务端没有该字段时按单气泡处理。 */
  replies?: Array<{ id: string; text: string }>;
  voice?: V9VoiceResult;
  /** AI 主动发送的表情包/图片声明（模型回复里的 [sticker:ID] 等）。 */
  attachments?: ParsedReplyAttachment[];
  /** 由数据源层补全的可渲染图片；纯解析层不产出该字段。 */
  images?: ParsedReplyImage[];
  /** Agent 工具执行摘要：完成后折叠展示，历史消息同样可展开。 */
  toolSteps?: V9AgentStep[];
  /** 本轮 web_search/web_fetch 的结构化出处（标题+URL），桌面可点击预览。 */
  webSources?: ParsedWebSource[];
};

/**
 * /chat 响应的统一解析：把服务端两段式链路产出的 voice 字段透传给聊天页。
 * 语音不可用时（关闭、阈值拒绝、合成失败）服务端不会带 voice，前端照常显示文字。
 *
 * 同时透传 `assistantAttachments`：模型回复里的 [sticker:ID] 已被服务端校验并
 * 转成附件落盘，之前的实现只取 reply/replies/voice，把这些附件整个丢掉，
 * 导致 AI 主动发表情包时气泡里只剩文字。
 */
/** 结构化出处解析：只收公开 http(s) 的 {title,url}，去重限量；不解析正文。 */
export function toWebSources(raw: unknown): ParsedWebSource[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: ParsedWebSource[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const url = (item as { url?: unknown }).url;
    if (typeof url !== 'string') continue;
    let parsed: URL;
    try { parsed = new URL(url); } catch { continue; }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
    if (out.some(entry => entry.url === parsed.href)) continue;
    const title = (item as { title?: unknown }).title;
    out.push({
      title: typeof title === 'string' && title.trim() ? title.trim().slice(0, 200) : parsed.hostname,
      url: parsed.href,
    });
    if (out.length >= 20) break;
  }
  return out.length ? out : undefined;
}

export function parseChatReply(payload: unknown): ParsedChatReply {
  const result = payload as {
    reply?: string;
    assistantMessageId?: string;
    error?: string;
    code?: string;
    status?: number;
    persisted?: boolean;
    replies?: Array<{ id?: unknown; content?: unknown; toolSteps?: unknown; webSources?: unknown }>;
    /** 顶层工具摘要；分段回复时最后一段也会带一份同值副本。 */
    toolSteps?: unknown;
    /** 顶层结构化出处；分段回复时最后一段也会带一份同值副本。 */
    webSources?: unknown;
    voice?: { url?: unknown };
    assistantAttachments?: Array<{
      id?: unknown;
      kind?: unknown;
      mime?: unknown;
      name?: unknown;
    }>;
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

  const attachments = Array.isArray(result.assistantAttachments)
    ? result.assistantAttachments
        .filter(item => item && typeof item.id === 'string' && !!item.id)
        .map(item => ({
          id: item.id as string,
          ...(typeof item.kind === 'string' ? { kind: item.kind } : {}),
          ...(typeof item.mime === 'string' ? { mime: item.mime } : {}),
          ...(typeof item.name === 'string' && item.name ? { name: item.name } : {}),
        }))
    : undefined;

  // 顶层字段优先；老服务端只在最后一段 replies 里带 toolSteps 时兜底读取。
  const lastReply = Array.isArray(result.replies) && result.replies.length
    ? result.replies[result.replies.length - 1]
    : undefined;
  const toolSteps = toAgentSteps(result.toolSteps) ?? toAgentSteps(lastReply?.toolSteps);
  const webSources = toWebSources(result.webSources) ?? toWebSources(lastReply?.webSources);

  return {
    id: result.assistantMessageId ?? '',
    text: result.reply,
    // 老服务端/测试 fixture 没这个字段时按"已落盘"处理，避免误报。
    persisted: result.persisted !== false,
    ...(replies && replies.length ? { replies } : {}),
    ...(voice ? { voice } : {}),
    ...(attachments && attachments.length ? { attachments } : {}),
    ...(toolSteps ? { toolSteps } : {}),
    ...(webSources ? { webSources } : {}),
  };
}
