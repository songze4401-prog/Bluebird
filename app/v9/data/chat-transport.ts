/**
 * 聊天发送通道（2026-12-09：流式封印）。
 *
 * v9 前端只展示纯气泡：不消费正文增量，界面上也没有流式/非流式的选择。
 * 流式发送保留在本模块内，由 STREAMING_ENABLED 封印——默认关闭，所有消息
 * 走非流式 /chat，回复一次性出气泡，同时带上服务端随回复下发的 voice。
 *
 * 重新开启需要同时恢复：ChatScreen 的停止按钮、工具实时步骤、相关测试。
 */
import type { V9ChatReplyView, V9ChatSource } from '../backend/types';
import type { V9ToolStreamEvent } from './agent-steps';

export const STREAMING_ENABLED = false;

export type ChatTurnInput = {
  sessionId: string;
  text: string;
  imageIds?: string[];
  clientMessageId: string;
  stickerId?: string;
  videoContext?: string;
  /** 设备授权数据摘要：服务端只注入本次请求，不落盘。 */
  deviceContext?: string;
  /** 已上传文件 id：服务端把文件元信息/文本内容注入本次请求，不落盘。 */
  fileIds?: string[];
};

export type ChatTurnHandlers = {
  signal?: AbortSignal;
  onToolEvent?: (event: V9ToolStreamEvent) => void;
};

/**
 * 发一轮对话。返回的 Promise 一定以回复视图收尾（流式回退也在内部处理），
 * 调用方不需要再判断 null。
 */
export function sendChatTurn(
  source: V9ChatSource,
  input: ChatTurnInput,
  handlers: ChatTurnHandlers = {}
): Promise<V9ChatReplyView> {
  const sendNonStream = () =>
    input.stickerId && source.sendSticker
      ? source.sendSticker(input.sessionId, input.stickerId, input.clientMessageId)
      : source.send(
          input.sessionId,
          input.text,
          input.imageIds,
          input.clientMessageId,
          input.videoContext,
          handlers.signal,
          input.deviceContext || input.fileIds?.length
            ? { deviceContext: input.deviceContext, fileIds: input.fileIds }
            : undefined
        );

  if (!STREAMING_ENABLED || input.stickerId || !source.sendStream) {
    return sendNonStream();
  }

  return source
    .sendStream(
      input.sessionId,
      input.text,
      input.imageIds,
      input.clientMessageId,
      input.videoContext,
      { signal: handlers.signal, onToolEvent: handlers.onToolEvent }
    )
    .then((reply) => reply ?? sendNonStream());
}
