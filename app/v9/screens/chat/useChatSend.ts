import { useCallback, useEffect, useRef, useState } from 'react';
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';
import type { ImageSourcePropType } from 'react-native';

import {
  makeClientMessageId,
  v9AnswerFor,
  v9Timestamp,
  type V9ChatAttachment,
  type V9ChatMessage,
} from '../../data/chat-mock';
import { applyToolStreamEvent, type V9AgentStep } from '../../data/agent-steps';
import { sendChatTurn } from '../../data/chat-transport';
import { collectDeviceContext, detectDeviceIntent, loadDeviceConnections } from '../../device-context';
import { errorMessageWithHint, isApiError } from '../../backend/errors';
import type { V9ChatReplyView, V9ChatSource, V9Sticker } from '../../backend/types';
import type { ChatOverlay } from './chatTypes';

/**
 * 发送与本次回复的生命周期：非流式 /chat、mock 逐字输出、停止、失败重试、
 * 视频分析等待与文档解析占位。发送/停止函数每次渲染重建，行为与原 ChatScreen 一致。
 */
export function useChatSend({
  chatSource,
  generationRef,
  sessionIdRef,
  loadedSessionIdRef,
  selectedModelRef,
  recallingRef,
  attachments,
  setAttachments,
  input,
  setInput,
  overlay,
  setOverlay,
  setMessages,
  showToast,
  scrollToBottom,
  refreshContextUsage,
  waitForDocuments,
  runVideoAnalysis,
  nextId,
}: {
  chatSource?: V9ChatSource;
  generationRef: MutableRefObject<number>;
  sessionIdRef: MutableRefObject<string>;
  loadedSessionIdRef: MutableRefObject<string | null>;
  selectedModelRef: MutableRefObject<{ providerId?: string; modelId: string } | null>;
  recallingRef: MutableRefObject<boolean>;
  attachments: V9ChatAttachment[];
  setAttachments: Dispatch<SetStateAction<V9ChatAttachment[]>>;
  input: string;
  setInput: (value: string) => void;
  overlay: ChatOverlay;
  setOverlay: (value: ChatOverlay) => void;
  setMessages: Dispatch<SetStateAction<V9ChatMessage[]>>;
  showToast: (message: string) => void;
  scrollToBottom: () => void;
  refreshContextUsage: () => void;
  waitForDocuments: (
    pending: (V9ChatAttachment & { fileId: string })[],
    timeoutMs: number
  ) => Promise<{ allReady?: boolean; allSettled?: boolean }>;
  runVideoAnalysis: (
    jobId: string,
    name: string,
    onFinished: (result: { ok: boolean; summary?: string }) => void
  ) => void;
  nextId: (prefix: string) => string;
}) {
  const [sending, setSending] = useState(false);
  const [typing, setTyping] = useState(false);
  // 执行中的实时步骤（来自 /chat/stream 的 tool_start/tool_end），完成后清空。
  const [liveSteps, setLiveSteps] = useState<V9AgentStep[]>([]);
  // 表情包面板：仓库列表由 live 数据源提供；未配置后端时入口不显示。
  const [stickers, setStickers] = useState<V9Sticker[]>([]);
  const [showStickers, setShowStickers] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const streamTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const activeAssistantId = useRef<string | null>(null);

  function schedule(callback: () => void, delay: number) {
    const timer = setTimeout(() => {
      // 触发后从集合里移除，避免长会话中 timers 数组无界增长。
      timers.current = timers.current.filter((item) => item !== timer);
      callback();
    }, delay);
    timers.current.push(timer);
    return timer;
  }

  function clearGeneration() {
    timers.current.forEach(clearTimeout);
    timers.current = [];
    if (streamTimer.current) clearInterval(streamTimer.current);
    streamTimer.current = null;
    activeAssistantId.current = null;
  }

  useEffect(() => () => {
    abortRef.current?.abort();
    timers.current.forEach(clearTimeout);
    if (streamTimer.current) clearInterval(streamTimer.current);
  }, []);

  /** 切换会话时清掉发送中状态；不重置 draft（由会话切换逻辑决定）。 */
  const resetSendState = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    recallingRef.current = false;
    setTyping(false);
    setSending(false);
    setLiveSteps([]);
  }, [recallingRef]);

  function stopGeneration() {
    abortRef.current?.abort();
    abortRef.current = null;
    setLiveSteps([]);
    const assistantId = activeAssistantId.current;
    clearGeneration();
    setTyping(false);
    setSending(false);
    if (assistantId) {
      setMessages((previous) => previous.filter((message) => message.id !== assistantId));
    }
    showToast('已停止');
  }

  // 真实发送：成功则清除失败标记并追加回复；失败只标记原消息，保留幂等键供重试。
  // 一次回复落地：分段气泡逐条渲染，工具步骤只挂最后一段。
  function applyReply(reply: V9ChatReplyView, messageId: string) {
    setTyping(false);
    setLiveSteps([]);
    abortRef.current = null;
    // P3-4：服务端已落盘的分段气泡逐条渲染；老服务端没有 replies 时
    // 仍走单气泡，发送后与刷新后的气泡数量保持一致。
    const now = new Date();
    const time = v9Timestamp(now);
    const createdAt = now.toISOString();
    const segments = reply.replies && reply.replies.length
      ? reply.replies
      : [{ id: reply.id, text: reply.text }];
    const bubbles = segments.map((segment, index) => ({
      id: segment.id || `${reply.id}-${index}`,
      role: 'assistant' as const,
      text: segment.text,
      time,
      createdAt,
      // 表情包/图片附件随最后一段展示（与服务端落盘规则一致）；
      // 之前解析层丢掉了 assistantAttachments，AI 主动发的贴图不显示。
      ...(index === segments.length - 1 && reply.images?.length
        ? {
            images: reply.images.map((image) => ({
              source: { uri: image.uri, ...(image.headers ? { headers: image.headers } : {}) },
              name: image.name,
              kind: 'sticker' as const,
            })),
          }
        : {}),
      ...(index === segments.length - 1 && reply.voice
        ? { voice: { path: reply.voice.url, muted: false } }
        : {}),
      // 工具步骤与服务端落盘规则一致：只挂在本轮最后一条 assistant 消息上。
      ...(index === segments.length - 1 && reply.toolSteps?.length
        ? { steps: reply.toolSteps }
        : {}),
      // 结构化出处随最后一段展示（与服务端落盘规则一致）。
      ...(index === segments.length - 1 && reply.webSources?.length
        ? { webSources: reply.webSources }
        : {}),
    }));
    setMessages((previous) => [
      ...previous.map((message) =>
        message.id === messageId ? { ...message, failed: false, failureReason: undefined } : message
      ),
      ...bubbles,
    ]);
    setSending(false);
    // 服务端明确 persisted:false 说明回复没写进历史：气泡先显示，
    // 但必须提示用户，否则刷新后消息会凭空消失。
    if (reply.persisted === false) {
      showToast('回复未保存，请检查存储后重试');
    }
    // 真实 API 返回晚于布局，等下一帧再滚到底，避免最后一条被输入区遮住。
    requestAnimationFrame(() => scrollToBottom());
  }

  function failSend(error: unknown, messageId: string, clientMessageId: string) {
    setTyping(false);
    setLiveSteps([]);
    abortRef.current = null;
    setSending(false);
    const failureReason = isApiError(error)
      ? errorMessageWithHint(error)
      : '网络中断，服务端可能已完成；请先刷新历史确认，避免重复发送';
    setMessages((previous) =>
      previous.map((message) =>
        message.id === messageId
          ? { ...message, failed: true, failureReason, clientMessageId }
          : message
      )
    );
    // P3-2：有 code 的服务端错误给可执行提示；网络错误说明请求可能
    // 已在服务端跑完（长任务期间手机切网很常见），先让用户刷新确认，
    // 避免用同一条消息反复发送。
    showToast(failureReason);
  }

  async function performSend(options: {
    messageId: string;
    text: string;
    imageIds: string[];
    clientMessageId: string;
    stickerId?: string;
    /** 随消息视频的画面分析摘要；服务端注入本次请求，不落盘、不进气泡。 */
    videoContext?: string;
    /** 已上传文件 id：服务端把文件内容注入本次请求，不落盘、不进气泡。 */
    fileIds?: string[];
  }) {
    if (!chatSource) return;
    const { messageId, text, imageIds, clientMessageId, stickerId, videoContext, fileIds } = options;
    const controller = new AbortController();
    const epoch = generationRef.current;
    const sessionId = sessionIdRef.current;
    abortRef.current = controller;
    setSending(true);
    setTyping(true);
    setLiveSteps([]);
    setMessages((previous) =>
      previous.map((message) =>
        message.id === messageId
          ? { ...message, failed: false, failureReason: undefined, clientMessageId, attachmentIds: imageIds, fileIds, videoContext, stickerId }
          : message
      )
    );

    // 设备上下文：只有这句话确实在问设备相关的事才读，普通聊天完全不碰定位与通讯录。
    let deviceContext = '';
    const deviceIntent = detectDeviceIntent(text);
    if (deviceIntent.length > 0) {
      try {
        deviceContext = await collectDeviceContext(await loadDeviceConnections(), deviceIntent);
      } catch {
        /* 读不到就不带，正常聊天优先 */
      }
    }

    // 流式通道已封印（app/v9/data/chat-transport.ts）：只走非流式 /chat，
    // 回复一次性出气泡，同时带回 voice。停止按钮保留：AbortSignal 会一路
    // 传到 apiFetch，中止在途请求。
    if (controller.signal.aborted || generationRef.current !== epoch) return;
    sendChatTurn(
      chatSource,
      {
        sessionId,
        text,
        imageIds,
        clientMessageId,
        stickerId,
        videoContext,
        fileIds,
        deviceContext: deviceContext || undefined,
        // 桌面模型切换：带上当前选中模型，缺省时由服务端回退全局默认。
        providerId: selectedModelRef.current?.providerId,
        modelId: selectedModelRef.current?.modelId,
      },
      {
        signal: controller.signal,
        onToolEvent: (event) => setLiveSteps((previous) => applyToolStreamEvent(previous, event)),
      }
    )
      .then((reply) => {
        if (!controller.signal.aborted && epoch === generationRef.current) applyReply(reply, messageId);
      })
      .catch((error: unknown) => {
        // 用户点停止时 stopGeneration 已清理界面，不再标记失败。
        if (controller.signal.aborted || epoch !== generationRef.current) return;
        failSend(error, messageId, clientMessageId);
      })
      .finally(() => {
        // 服务端在上下文构建成功时就落了用量快照，回复结束后刷新面板数据。
        if (epoch === generationRef.current) refreshContextUsage();
      });
  }

  // 用同一个幂等键重发；服务端命中缓存时返回第一次的回复，不会产生第二条。
  // videoContext 只在本地内存里，重试时随消息原样重发，保证模型仍能看到分析。
  function retryMessage(message: V9ChatMessage) {
    if (!chatSource || sending || !message.clientMessageId) return;
    performSend({
      messageId: message.id,
      text: message.text,
      imageIds: message.attachmentIds ?? [],
      clientMessageId: message.clientMessageId,
      videoContext: message.videoContext,
      stickerId: message.stickerId,
      fileIds: message.fileIds ?? [],
    });
  }

  // 表情包：第二排第一格进入仓库列表；选中后用 stickerIds 发送。
  function openStickers() {
    if (!chatSource?.listStickers) return;
    setShowStickers(true);
    chatSource.listStickers().then(setStickers).catch(() => {
      setStickers([]);
      showToast('表情仓库读取失败');
    });
  }

  function selectSticker(sticker: V9Sticker) {
    if (!chatSource?.sendSticker || sending || !loadedSessionIdRef.current || recallingRef.current) return;
    const userId = nextId('m-user');
    const key = makeClientMessageId();
    setMessages((previous) => [
      ...previous,
      {
        id: userId,
        role: 'user',
        text: '',
        time: v9Timestamp(),
        createdAt: new Date().toISOString(),
        images: [{ source: { uri: sticker.imageUrl }, name: sticker.name, kind: 'sticker' }],
        clientMessageId: key,
      },
    ]);
    setOverlay(null);
    setShowStickers(false);
    scrollToBottom();
    performSend({ messageId: userId, text: '', imageIds: [], clientMessageId: key, stickerId: sticker.id });
  }

  function sendMessage() {
    if (recallingRef.current) return;
    if (chatSource && !loadedSessionIdRef.current) {
      showToast('请等会话加载完成，或从历史中重新打开');
      return;
    }
    if (sending) {
      stopGeneration();
      return;
    }

    const text = overlay === 'attach' ? '' : input.trim();
    const imageAttachments = attachments.filter(
      (attachment): attachment is V9ChatAttachment & { source: ImageSourcePropType } =>
        attachment.type === 'image' && !!attachment.source
    );
    const videoAttachments = attachments.filter((attachment) => attachment.type === 'video');
    // 只有上传成功的文件才随消息发出（mock 文件没有 fileId，不参与请求）。
    const fileAttachments = attachments.filter(
      (attachment): attachment is V9ChatAttachment & { fileId: string } =>
        attachment.type === 'file' && !!attachment.fileId
    );

    // 视频还在裸流上传中（还没有 jobId）时先拦住，避免发出没有任务的空视频。
    // 仅 live 数据源生效：mock 演示 chip 没有上传链路，不该被拦。
    if (chatSource?.uploadVideo && videoAttachments.some((attachment) => !attachment.uploadJobId)) {
      showToast('视频还在上传中');
      return;
    }

    if (!text && attachments.length === 0) {
      showToast('请输入消息');
      return;
    }

    const userId = nextId('m-user');
    const assistantId = nextId('m-assistant');
    const imageIds = attachments
      .filter((attachment) => attachment.type === 'image' && !!attachment.uploadId)
      .map((attachment) => attachment.uploadId as string);
    const fileIds = fileAttachments.map((attachment) => attachment.fileId);
    // 幂等键在发送那一刻生成；失败重试时必须复用同一个值。
    const clientMessageId = makeClientMessageId();
    const userMessage: V9ChatMessage = {
      id: userId,
      role: 'user',
      text,
      time: v9Timestamp(),
      createdAt: new Date().toISOString(),
      images: imageAttachments.map((attachment) => ({
        source: attachment.source,
        name: attachment.name,
      })),
      // 视频不传给 /chat：只随气泡本地展示，画面分析由视频模块另行回复。
      videos: videoAttachments.map((attachment) => ({
        name: attachment.name,
        durationMs: attachment.durationMs,
      })),
      // 文件只展示文件名/大小；真正的引用走 fileIds（服务端注入内容，不落盘）。
      files: fileAttachments.map((attachment) => ({
        name: attachment.name,
        size: attachment.size,
        mime: attachment.mime,
      })),
      attachmentIds: imageIds,
      fileIds,
      clientMessageId,
    };
    // 注入真实数据源时走真 API；以下内容与 mock 分支完全隔离。
    if (chatSource) {
      setMessages((previous) => [...previous, userMessage]);
      setInput('');
      setAttachments([]);
      setOverlay(null);
      scrollToBottom();

      const epoch = generationRef.current;
      const proceed = () => {
        if (epoch !== generationRef.current) return;
        const videoJobs = videoAttachments.filter(
          (attachment): attachment is V9ChatAttachment & { uploadJobId: string } =>
            attachment.type === 'video' && !!attachment.uploadJobId
        );
        // 没有视频时维持原路径：文字（或文件附件）立即交给模型。
        if (videoJobs.length === 0) {
          if (text || imageIds.length || fileIds.length) {
            performSend({ messageId: userId, text, imageIds, clientMessageId, fileIds });
          }
          return;
        }
        // 有视频：文字先扣住，等画面分析结束后再交给模型（解析完再回）。
        // 分析摘要走 videoContext 由服务端注入本次请求——不落盘、不进标题、
        // 不出现在用户气泡里；失败时按失败原因决定是否仍发文字。
        // 注：切会话后不再发送，避免结果串到别的会话。
        let remaining = videoJobs.length;
        const summaries: string[] = [];
        const finishOne = (
          result: { ok: boolean; summary?: string },
          name: string
        ) => {
          remaining -= 1;
          if (result.ok && result.summary) {
            summaries.push(`【${name}】\n${result.summary}`);
          }
          if (remaining > 0) return;
          if (generationRef.current !== epoch) return;
          const videoContext = summaries.length ? summaries.join('\n\n') : undefined;
          // 纯视频分析失败（无文字、无摘要、无文件）没有可发的内容，失败气泡已示。
          if (!text && !videoContext && !imageIds.length && !fileIds.length) return;
          performSend({
            messageId: userId,
            text,
            imageIds,
            clientMessageId,
            videoContext,
            fileIds,
          });
        };
        for (const attachment of videoJobs) {
          runVideoAnalysis(attachment.uploadJobId, attachment.name, (result) => {
            finishOne(result, attachment.name);
          });
        }
      };

      // 文档仍在解析：插入占位气泡，最多等 15s，就绪后自动发出。
      const parsingFiles = fileAttachments.filter(
        (attachment) => attachment.docStatus === 'queued' || attachment.docStatus === 'parsing'
      );
      if (parsingFiles.length === 0) {
        proceed();
        return;
      }
      const placeholderId = nextId('m-assistant');
      setMessages((previous) => [
        ...previous,
        { id: placeholderId, role: 'assistant', text: '正在解析文档…', time: v9Timestamp() },
      ]);
      waitForDocuments(parsingFiles, 15_000).then(({ allReady }) => {
        if (generationRef.current !== epoch) return;
        setMessages((previous) => previous.filter((message) => message.id !== placeholderId));
        if (!allReady) showToast('部分文档未解析完成，已按可用内容发送');
        proceed();
      });
      return;
    }

    const response = v9AnswerFor(text, imageAttachments.length > 0);

    setMessages((previous) => [...previous, userMessage]);
    setInput('');
    setAttachments([]);
    setOverlay(null);
    setSending(true);
    setTyping(true);
    scrollToBottom();

    schedule(() => {
      setTyping(false);
      setMessages((previous) => [
        ...previous,
        { id: assistantId, role: 'assistant', text: '', time: v9Timestamp() },
      ]);
      activeAssistantId.current = assistantId;
      let cursor = 0;
      streamTimer.current = setInterval(() => {
        cursor += 2;
        const partial = response.slice(0, cursor);
        setMessages((previous) =>
          previous.map((message) => message.id === assistantId ? { ...message, text: partial } : message)
        );
        scrollToBottom();
        if (cursor >= response.length) {
          if (streamTimer.current) clearInterval(streamTimer.current);
          streamTimer.current = null;
          activeAssistantId.current = null;
          setSending(false);
        }
      }, 24);
    }, 1000);
  }

  return {
    sending,
    typing,
    liveSteps,
    stickers,
    showStickers,
    setShowStickers,
    sendMessage,
    stopGeneration,
    retryMessage,
    openStickers,
    selectSticker,
    resetSendState,
  };
}
