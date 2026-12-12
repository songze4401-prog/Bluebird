import React, { Fragment, useCallback, useEffect, useRef, useState } from 'react';
import { Animated, Platform, Pressable, ScrollView, StyleSheet, Text, View, type ImageSourcePropType, type ScrollViewInstance } from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import * as DocumentPicker from 'expo-document-picker';
import { readAsStringAsync } from 'expo-file-system/legacy';

import { V9Icon } from '../assets/icons';

import { ChatAttachmentSheet } from '../components/chat/ChatAttachmentSheet';
import { AgentStepsList } from '../components/chat/AgentSteps';
import { ChatComposer } from '../components/chat/ChatComposer';
import { ChatHistoryDrawer } from '../components/chat/ChatHistoryDrawer';
import { ChatIdentity } from '../components/chat/ChatIdentity';
import { ChatImagePreview } from '../components/chat/ChatImagePreview';
import { ChatMessageActionsSheet } from '../components/chat/ChatMessageActionsSheet';
import { ChatMessageBubble } from '../components/chat/ChatMessageBubble';
import { ChatMockKeyboard } from '../components/chat/ChatMockKeyboard';
import { ChatRecallConfirmSheet } from '../components/chat/ChatRecallConfirmSheet';
import {
  V9_DEMO_ATTACHMENT,
  makeClientMessageId,
  v9AnswerFor,
  v9Timestamp,
  type V9ChatAttachment,
  type V9ChatMessage,
} from '../data/chat-mock';
import { formatVideoSummary, videoFailureMessage } from '../data/video-summary';
import { applyToolStreamEvent, type V9AgentStep } from '../data/agent-steps';
import { sendChatTurn } from '../data/chat-transport';
import { collectDeviceContext, detectDeviceIntent, loadDeviceConnections } from '../device-context';
import { V9_SIZES } from '../theme';
import { useV9 } from '../V9Provider';
import type { V9HistorySource, V9ChatSource, V9ChatReplyView, V9VoiceSource, V9Sticker, V9CallSource } from '../backend/types';
import { CallScreen } from '../components/call/CallScreen';
import { CallPendingBanner } from '../components/call/CallPendingBanner';
import { errorMessageWithHint, isApiError } from '../backend/errors';

type ChatOverlay = 'history' | 'attach' | 'call' | 'message-actions' | 'recall' | 'image-preview' | null;

const TEMPLATE_KEYBOARD_SCROLL_OFFSET = 272;
const TEMPLATE_ATTACH_SCROLL_OFFSET = 230;
// 与服务端 MAX_FILE_BYTES 对齐：超限的文件不读进内存，直接提示。
const MAX_FILE_BYTES = 10 * 1024 * 1024;
// thread 顶部留白，避开顶部导航胶囊。
// 假状态栏移除后从原 128 减去其 30px 高度，保持消息与导航的间距不变。
const TEMPLATE_THREAD_TOP_PADDING = 98;

export function ChatScreen({ historySource, chatSource, voiceSource, callSource }: { historySource?: V9HistorySource; chatSource?: V9ChatSource; voiceSource?: V9VoiceSource; callSource?: V9CallSource }) {
  const { colors, view, keyboardOpen, keyboardHeight, setOverlayOpen, setKeyboardOpen, setHistoryDrawerOpen, historyDrawerOpen, historyDrawerProgress, setProfileFromChat, setView, showToast, chatMessages, setChatMessages, loadedSessionId, setLoadedSessionId } = useV9();
  const messages = chatMessages;
  // 已加载会话的即时守卫。用 ref 而不是闭包里的 state：
  // loadSession 被首屏 effect 依赖，若把它做成随 loadedSessionId 变化的回调，
  // 每次加载完成都会重新触发该 effect，重复请求“最近会话”。
  const loadedSessionIdRef = useRef<string | null>(loadedSessionId);
  useEffect(() => {
    loadedSessionIdRef.current = loadedSessionId;
  }, [loadedSessionId]);
  const setMessages = setChatMessages;
  const [input, setInput] = useState('');
  const [attachments, setAttachments] = useState<V9ChatAttachment[]>([]);
  // 表情包面板：仓库列表由 live 数据源提供；未配置后端时入口不显示。
  const [stickers, setStickers] = useState<V9Sticker[]>([]);
  const [showStickers, setShowStickers] = useState(false);
  const [hideVoiceText, setHideVoiceText] = useState(false);
  // P3：待确认步骤的本地已解决标记。服务端记录在确认/取消时已被消费，
  // 这里只就地更新 UI，不重拉历史（重拉会丢当前滚动位置）。
  const [resolvedPending, setResolvedPending] = useState<Record<string, 'confirmed' | 'rejected'>>({});
  const [pendingBusyId, setPendingBusyId] = useState<string | null>(null);

  const resolvePending = useCallback(
    async (sessionId: string, id: string, action: 'confirm' | 'reject') => {
      const source = chatSource;
      if (!source || !id) return;
      if (!source.resolvePendingWrite) {
        // 老数据源没有该方法：不假装成功，明确告知不支持。
        showToast('当前数据源不支持确认操作');
        return;
      }
      setPendingBusyId(id);
      try {
        const receipt = await source.resolvePendingWrite(sessionId, id, action);
        // 服务端把执行结果写成了会话回执：就地在聊天流末尾展示，
        // 不重拉历史（避免丢滚动位置），同时下一轮模型也能在历史里看到。
        if (receipt) {
          setMessages((previous) =>
            previous.some((message) => message.id === receipt.id)
              ? previous
              : [...previous, receipt]
          );
        }
        setResolvedPending((previous) => ({
          ...previous,
          [id]: action === 'confirm' ? 'confirmed' : 'rejected',
        }));
        showToast(action === 'confirm' ? '已确认执行' : '已取消');
      } catch {
        showToast('操作失败，请重试');
      } finally {
        setPendingBusyId(null);
      }
    },
    [chatSource, showToast]
  );

  useEffect(() => {
    if (!voiceSource) return;
    let cancelled = false;
    voiceSource.loadConfig().then((config) => {
      if (!cancelled) setHideVoiceText(config.hideText);
    }).catch(() => { /* 保持默认显示文字 */ });
    return () => { cancelled = true; };
  }, [voiceSource]);
  const [sending, setSending] = useState(false);
  const [typing, setTyping] = useState(false);
  const [overlay, setOverlay] = useState<ChatOverlay>(null);
  // 通话会话 id 在打开瞬间固化，避免 render 里直接读 ref。
  const [callSessionId, setCallSessionId] = useState('default');
  // 通话后提示（P3）：通话以来完成、但用户没在通话里听到的结果条数。
  const [callPending, setCallPending] = useState<number | null>(null);
  const [selectedMessageId, setSelectedMessageId] = useState<string | null>(null);
  const [preview, setPreview] = useState<{ source: ImageSourcePropType; name: string } | null>(null);
  const [toolOpen, setToolOpen] = useState(false);
  // 每条消息独立展开：全局一个布尔会让所有步骤一起动。
  const [openStepIds, setOpenStepIds] = useState<Record<string, boolean>>({});
  // 执行中的实时步骤（来自 /chat/stream 的 tool_start/tool_end），完成后清空。
  const [liveSteps, setLiveSteps] = useState<V9AgentStep[]>([]);
  const abortRef = useRef<AbortController | null>(null);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  // 历史向前翻页：服务端一页最多 200 条，更早的要用 before 游标逐页取。
  const [hasMoreHistory, setHasMoreHistory] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const olderCursorRef = useRef<string | null>(null);
  const loadingOlderRef = useRef(false);
  const scrollOffsetRef = useRef(0);
  const restoreScrollRef = useRef<{ y: number; oldHeight: number } | null>(null);
  const scrollRef = useRef<ScrollViewInstance>(null);
  const threadContentHeightRef = useRef(0);
  const threadViewportHeightRef = useRef(0);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  // 视频分析轮询定时器：与文本生成的 timers 分开，切会话/卸载时统一清。
  const videoTimers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const streamTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const activeAssistantId = useRef<string | null>(null);
  const sessionIdRef = useRef(loadedSessionId ?? 'default');
  const pendingInitialScrollRef = useRef(false);
  // 首屏定位的稳定计时器：消息会分批测量，高度稳定后才摘掉 pending。
  const initialScrollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 首屏先盖住列表，等定位完成再一次性显示：避免用户看到"从顶部跳到底部"。
  // 会话已在 Context 里加载过（如从连接页返回、组件重新挂载）时直接显示：
  // 消息还在内存里，再盖遮罩会一直停在"正在加载对话…"。
  const [threadRevealed, setThreadRevealed] = useState(!chatSource || loadedSessionId !== null);
  const revealTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const idCounter = useRef(0);

  function nextId(prefix: string) {
    idCounter.current += 1;
    return `${prefix}-${Date.now()}-${idCounter.current}`;
  }

  useEffect(() => {
    setOverlayOpen(overlay !== null);
    if (overlay) setKeyboardOpen(false);
  }, [overlay, setKeyboardOpen, setOverlayOpen]);

  useEffect(() => () => {
    abortRef.current?.abort();
    timers.current.forEach(clearTimeout);
    if (streamTimer.current) clearInterval(streamTimer.current);
    videoTimers.current.forEach(clearTimeout);
    if (initialScrollTimerRef.current) clearTimeout(initialScrollTimerRef.current);
    if (revealTimerRef.current) clearTimeout(revealTimerRef.current);
  }, []);

  const selectedMessage = messages.find((message) => message.id === selectedMessageId) ?? null;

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

  const scrollToBottom = useCallback(() => {
    scrollRef.current?.scrollToEnd({ animated: true });
  }, []);

  /** 首屏定位完成后一次性显示列表；兜底计时器也在这里清掉。 */
  const revealThread = useCallback(() => {
    if (revealTimerRef.current) {
      clearTimeout(revealTimerRef.current);
      revealTimerRef.current = null;
    }
    setThreadRevealed(true);
  }, []);

  // 加载指定会话的消息；live 模式切会话和首屏共用。
  const loadSession = useCallback((id: string, isCurrent: () => boolean = () => true) => {
    if (!chatSource) return;
    // 同一会话已从服务端加载过：切页面回来时保留本地状态（含语音气泡）。
    // 此时消息已在 Context 里，必须顺手摘掉首屏遮罩——本函数是"首屏显示"
    // 的唯一入口，直接 return 会让占位永久停留。
    if (loadedSessionIdRef.current === id) {
      revealThread();
      return;
    }
    // 首屏（还没加载过任何会话）才盖住列表；切会话保留当前画面，避免闪。
    const firstLoad = loadedSessionIdRef.current === null;
    // 先写 ref 再发请求：同一 tick 内重复调用不会打出两次 loadHistory。
    loadedSessionIdRef.current = id;
    setLoadedSessionId(id);
    // 切会话时清掉上一条会话残留的实时步骤。
    setLiveSteps([]);
    if (firstLoad) {
      setThreadRevealed(false);
      if (revealTimerRef.current) clearTimeout(revealTimerRef.current);
      // 兜底：定位异常时最多盖 3 秒，不能让用户一直看占位。
      revealTimerRef.current = setTimeout(() => {
        revealTimerRef.current = null;
        setThreadRevealed(true);
      }, 3000);
    }
    // live 数据源实现了分页接口时取带元数据的首屏；mock 数据源仍走旧接口。
    const pagePromise = chatSource.loadHistoryPage
      ? chatSource.loadHistoryPage(id)
      : chatSource.loadHistory(id).then((live) => ({
          messages: live,
          hasMore: false,
          nextCursor: null,
        }));
    pagePromise.then((page) => {
      if (isCurrent()) {
        // 空会话也要清空界面；只有加载失败才保留 mock。
        setMessages(page.messages);
        setHasMoreHistory(page.hasMore);
        olderCursorRef.current = page.nextCursor;
        restoreScrollRef.current = null;
        // 真机上 requestAnimationFrame 太早，列表还没测量完；等 onContentSizeChange
        // 持续补滚，直到内容高度稳定才摘标记。
        if (initialScrollTimerRef.current) {
          clearTimeout(initialScrollTimerRef.current);
          initialScrollTimerRef.current = null;
        }
        pendingInitialScrollRef.current = page.messages.length > 0;
        // 空会话没有可定位的内容，直接显示。
        if (page.messages.length === 0) revealThread();
      }
    }).catch(() => {
      // 静默回退 mock；翻页状态也要清掉，不要沿用上一个会话的游标。
      setHasMoreHistory(false);
      olderCursorRef.current = null;
      revealThread();
    });
    // scrollToBottom 不在本函数体内使用，不应作为依赖；两个 setter 来自
    // useState，引用稳定，放进依赖只为满足 exhaustive-deps 且不改变回调身份。
  }, [chatSource, revealThread, setLoadedSessionId, setMessages]);

  // 取更早的一页并 prepend。用 ref 做并发守卫，避免滚到顶部时连续触发多次。
  const loadOlderMessages = useCallback(() => {
    // 首屏还没定位到底部时不自动翻页：否则更早一页会插到前面，
    // 把"滚到最新一条"顶成"停在开头"。
    if (!chatSource?.loadOlder || !hasMoreHistory || loadingOlderRef.current || pendingInitialScrollRef.current) return;
    const beforeId = olderCursorRef.current || messages[0]?.id;
    if (!beforeId) return;

    loadingOlderRef.current = true;
    setLoadingOlder(true);
    // 记下 prepend 前的滚动位置；内容变高后在 onContentSizeChange 里补回去，
    // 否则用户会被"顶"到新加载的消息处，看不到刚才在看的那一带。
    restoreScrollRef.current = {
      y: scrollOffsetRef.current,
      oldHeight: threadContentHeightRef.current,
    };

    const id = sessionIdRef.current;
    chatSource.loadOlder(id, beforeId).then((page) => {
      if (sessionIdRef.current !== id) {
        restoreScrollRef.current = null;
        return;
      }
      setMessages((previous) => {
        const seen = new Set(previous.map((message) => message.id));
        const fresh = page.messages.filter((message) => !seen.has(message.id));
        return [...fresh, ...previous];
      });
      setHasMoreHistory(page.hasMore);
      olderCursorRef.current = page.nextCursor;
    }).catch(() => {
      restoreScrollRef.current = null;
    }).finally(() => {
      loadingOlderRef.current = false;
      setLoadingOlder(false);
    });
  }, [chatSource, hasMoreHistory, messages, setMessages]);

  // 注入真实聊天数据源时先定位最近会话，再加载其历史；失败回退默认会话。
  useEffect(() => {
    if (!chatSource) return;
    let cancelled = false;
    chatSource.latestSessionId().then((id) => {
      if (cancelled) return;
      sessionIdRef.current = id ?? 'default';
      loadSession(sessionIdRef.current, () => !cancelled);
    }).catch(() => {
      if (cancelled) return;
      loadSession(sessionIdRef.current, () => !cancelled);
    });
    return () => { cancelled = true; };
  }, [chatSource, loadSession]);

  // 通话后提示：每次回到对话页问一次服务端「通话以来有没有没听到的结果」。
  // ack=1 让服务端记住「已提示到哪」，同一条结果不会每次进来都弹；
  // 只提示、不播报——通话中的播报只在通话里发生。
  useEffect(() => {
    if (view !== 'chat') return;
    const source = callSource;
    if (!source || !source.pending) return;
    if (!loadedSessionId) return;
    let cancelled = false;
    source
      .pending(loadedSessionId, { ack: true })
      .then((result) => {
        if (cancelled) return;
        if (result && result.count > 0) setCallPending(result.count);
      })
      .catch(() => {
        /* 提示取不到不影响聊天 */
      });
    return () => {
      cancelled = true;
    };
  }, [callSource, loadedSessionId, view]);

  const scrollToBottomWithOffset = useCallback((offset: number) => {
    if (Platform.OS === 'web') {
      const scrollable = (scrollRef.current as unknown as { getScrollableNode?: () => HTMLElement | null } | null)?.getScrollableNode?.();
      if (scrollable) {
        scrollRef.current?.scrollTo({ y: Math.max(0, scrollable.scrollHeight - scrollable.clientHeight - offset), animated: false });
        return;
      }
    }
    const y = Math.max(0, threadContentHeightRef.current - threadViewportHeightRef.current - offset);
    scrollRef.current?.scrollTo({ y, animated: false });
  }, []);

  useEffect(() => {
    if (!keyboardOpen) return;
    requestAnimationFrame(() => scrollToBottomWithOffset(Platform.OS === 'web' ? TEMPLATE_KEYBOARD_SCROLL_OFFSET : 0));
  }, [keyboardOpen, scrollToBottomWithOffset]);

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
    const time = v9Timestamp();
    const segments = reply.replies && reply.replies.length
      ? reply.replies
      : [{ id: reply.id, text: reply.text }];
    const bubbles = segments.map((segment, index) => ({
      id: segment.id || `${reply.id}-${index}`,
      role: 'assistant' as const,
      text: segment.text,
      time,
      // 表情包/图片附件随最后一段展示（与服务端落盘规则一致）；
      // 之前解析层丢掉了 assistantAttachments，AI 主动发的贴图不显示。
      ...(index === segments.length - 1 && reply.images?.length
        ? {
            images: reply.images.map((image) => ({
              source: { uri: image.uri },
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
    }));
    setMessages((previous) => [
      ...previous.map((message) =>
        message.id === messageId ? { ...message, failed: false } : message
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
    setMessages((previous) =>
      previous.map((message) =>
        message.id === messageId ? { ...message, failed: true, clientMessageId } : message
      )
    );
    // P3-2：有 code 的服务端错误给可执行提示；网络错误说明请求可能
    // 已在服务端跑完（长任务期间手机切网很常见），先让用户刷新确认，
    // 避免用同一条消息反复发送。
    showToast(
      isApiError(error)
        ? errorMessageWithHint(error)
        : '网络中断，服务端可能已完成；请先刷新历史确认，避免重复发送'
    );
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
    setSending(true);
    setTyping(true);
    setLiveSteps([]);
    setMessages((previous) =>
      previous.map((message) =>
        message.id === messageId
          ? { ...message, failed: false, clientMessageId, attachmentIds: imageIds, fileIds, videoContext }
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
    const controller = new AbortController();
    abortRef.current = controller;

    sendChatTurn(
      chatSource,
      {
        sessionId: sessionIdRef.current,
        text,
        imageIds,
        clientMessageId,
        stickerId,
        videoContext,
        fileIds,
        deviceContext: deviceContext || undefined,
      },
      {
        signal: controller.signal,
        onToolEvent: (event) => setLiveSteps((previous) => applyToolStreamEvent(previous, event)),
      }
    )
      .then((reply) => applyReply(reply, messageId))
      .catch((error: unknown) => {
        // 用户点停止时 stopGeneration 已清理界面，不再标记失败。
        if (controller.signal.aborted) return;
        failSend(error, messageId, clientMessageId);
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
    if (!chatSource?.sendSticker || sending) return;
    const userId = nextId('m-user');
    const key = makeClientMessageId();
    setMessages((previous) => [
      ...previous,
      {
        id: userId,
        role: 'user',
        text: '',
        time: v9Timestamp(),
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
      const videoJobs = videoAttachments.filter(
        (attachment): attachment is V9ChatAttachment & { uploadJobId: string } =>
          attachment.type === 'video' && !!attachment.uploadJobId
      );
      // 没有视频时维持原路径：文字（或文件附件）立即交给模型。
      if (videoJobs.length === 0) {
        if (text || fileIds.length) {
          performSend({ messageId: userId, text, imageIds, clientMessageId, fileIds });
        }
        return;
      }
      // 有视频：文字先扣住，等画面分析结束后再交给模型（解析完再回）。
      // 分析摘要走 videoContext 由服务端注入本次请求——不落盘、不进标题、
      // 不出现在用户气泡里；失败时按失败原因决定是否仍发文字。
      // 注：切会话后不再发送，避免结果串到别的会话。
      const sessionAtSend = sessionIdRef.current;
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
        if (sessionIdRef.current !== sessionAtSend) return;
        const videoContext = summaries.length ? summaries.join('\n\n') : undefined;
        // 纯视频分析失败（无文字、无摘要、无文件）没有可发的内容，失败气泡已示。
        if (!text && !videoContext && !fileIds.length) return;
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

  async function addAttachment(value: '拍照' | '相册' | '文件') {
    if (attachments.length >= 4) {
      showToast('最多 4 个');
      return;
    }
    if (value === '相册' || value === '拍照') {
      // 真机接真实图片/视频选择 + 上传；无 chatSource 时（验收/预览）保持 mock 行为。
      if (chatSource && Platform.OS !== 'web') {
        try {
          const permission = value === '拍照'
            ? await ImagePicker.requestCameraPermissionsAsync()
            : await ImagePicker.requestMediaLibraryPermissionsAsync();
          if (!permission.granted) {
            showToast('需要相册/相机权限');
            setOverlay(null);
            return;
          }
          // 相册入口同时放行图片与视频；拍照仍只拍图片。
          const result = value === '拍照'
            ? await ImagePicker.launchCameraAsync({ mediaTypes: ['images'], quality: 0.8 })
            : await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images', 'videos'], quality: 0.8 });
          if (result.canceled || !result.assets?.[0]) {
            setOverlay(null);
            return;
          }
          const asset = result.assets[0];
          if (asset.type === 'video') {
            await addVideoAttachment(asset);
            setOverlay(null);
            return;
          }
          const base64 = await readAsStringAsync(asset.uri, { encoding: 'base64' });
          const mime = asset.mimeType || 'image/jpeg';
          const dataUrl = `data:${mime};base64,${base64}`;
          const name = asset.fileName || asset.uri.split('/').pop() || '图片.jpg';
          const uploadId = await chatSource.uploadImage(dataUrl, name);
          setAttachments((previous) => [
            ...previous,
            { id: nextId('image'), type: 'image', name, source: { uri: asset.uri }, uploadId },
          ]);
        } catch {
          showToast('图片上传失败');
        }
        setOverlay(null);
        return;
      }
      setAttachments((previous) => [...previous, { ...V9_DEMO_ATTACHMENT, id: nextId('image') }]);
    } else if (chatSource?.uploadFile && Platform.OS !== 'web') {
      // 真机走系统文件选择器：选中即上传，拿到服务端 id 后再入待发列表。
      // 无 chatSource / 老数据源没有 uploadFile 时保持下面的 mock chip 行为。
      await pickFiles();
    } else {
      setAttachments((previous) => [
        ...previous,
        { id: nextId(value), type: 'file', name: value },
      ]);
      showToast('已添加');
    }
    setOverlay(null);
  }

  /** 文件选择 + 逐个上传。超过容量/大小上限的条目跳过并提示，不阻塞其它文件。 */
  async function pickFiles() {
    const source = chatSource;
    if (!source?.uploadFile) return;
    try {
      const result = await DocumentPicker.getDocumentAsync({
        multiple: true,
        copyToCacheDirectory: true,
      });
      const assets = result.assets ?? [];
      if (result.canceled || assets.length === 0) return;

      const room = 4 - attachments.length;
      if (room <= 0) {
        showToast('最多 4 个');
        return;
      }
      if (assets.length > room) showToast('最多 4 个');

      for (const asset of assets.slice(0, room)) {
        // 与服务端同样的硬上限：超限的文件不读进内存。
        if (typeof asset.size === 'number' && asset.size > MAX_FILE_BYTES) {
          showToast('文件超过 10MB');
          continue;
        }
        try {
          const base64 = await readAsStringAsync(asset.uri, { encoding: 'base64' });
          // 部分平台的 mimeType 带 charset 参数，dataURL 里只保留 type/subtype。
          const mime = (asset.mimeType || 'application/octet-stream').split(';')[0].trim()
            || 'application/octet-stream';
          const name = asset.name || '文件';
          const fileId = await source.uploadFile(`data:${mime};base64,${base64}`, name);
          setAttachments((previous) => [
            ...previous,
            {
              id: nextId('file'),
              type: 'file',
              name,
              mime,
              size: asset.size ?? undefined,
              fileId,
            },
          ]);
        } catch {
          showToast('文件上传失败');
        }
      }
    } catch {
      showToast('文件选择失败');
    }
  }

  /** 视频附件：与图片完全分开——走 /video/jobs 裸流上传，禁止 base64 读进内存。 */
  async function addVideoAttachment(asset: { uri: string; mimeType?: string | null; fileName?: string | null; duration?: number | null; fileSize?: number | null }) {
    if (!chatSource?.uploadVideo) {
      // mock 数据源：保持演示行为，只加一个视频 chip。
      const name = asset.fileName || asset.uri.split('/').pop() || '视频.mp4';
      setAttachments((previous) => [
        ...previous,
        { id: nextId('video'), type: 'video', name, durationMs: asset.duration ?? undefined },
      ]);
      showToast('已添加');
      return;
    }
    // 前端预检与服务端同样的硬上限，避免几分钟后才收到 413。
    const MAX_DURATION_MS = 30 * 60_000;
    const MAX_BYTES = 300 * 1024 * 1024;
    if (typeof asset.duration === 'number' && asset.duration > MAX_DURATION_MS) {
      showToast('视频超过 30 分钟上限');
      return;
    }
    if (typeof asset.fileSize === 'number' && asset.fileSize > MAX_BYTES) {
      showToast('视频超过 300MB 上限');
      return;
    }
    const name = asset.fileName || asset.uri.split('/').pop() || '视频.mp4';
    const chipId = nextId('video');
    setAttachments((previous) => [
      ...previous,
      { id: chipId, type: 'video', name, durationMs: asset.duration ?? undefined },
    ]);
    showToast('视频上传中…');
    try {
      const jobId = await chatSource.uploadVideo(
        asset.uri,
        asset.mimeType || 'video/mp4',
        name
      );
      setAttachments((previous) =>
        previous.map((attachment) =>
          attachment.id === chipId ? { ...attachment, uploadJobId: jobId } : attachment
        )
      );
    } catch {
      setAttachments((previous) => previous.filter((attachment) => attachment.id !== chipId));
      showToast('视频上传失败');
    }
  }

  /**
   * 视频画面分析：轮询 /video/jobs/:id 到终态。
   * 原始时间线不给用户看（内部上下文）：成功时撤掉「分析中」占位，把摘要
   * 通过 onFinished 交给调用方；失败/超时时占位换成失败气泡。
   * 不占用 sending 锁——用户在分析期间可以继续聊天。
   * 切会话后不再更新任何气泡，避免把结果写进别的会话。
   */
  function runVideoAnalysis(
    jobId: string,
    name: string,
    onFinished: (result: { ok: boolean; summary?: string }) => void
  ) {
    if (!chatSource?.getVideoJob) return;
    const assistantId = nextId('m-assistant');
    const sessionId = sessionIdRef.current;
    const startedAt = Date.now();
    const POLL_MS = 5_000;
    const POLL_LIMIT_MS = 8 * 60_000;
    const clearTimers = () => {
      videoTimers.current.forEach(clearTimeout);
      videoTimers.current = [];
    };
    const clearPlaceholder = () => {
      if (sessionIdRef.current !== sessionId) return;
      setMessages((previous) => previous.filter((message) => message.id !== assistantId));
    };
    const showFailure = (text: string) => {
      if (sessionIdRef.current !== sessionId) return;
      setMessages((previous) =>
        previous.map((message) => message.id === assistantId ? { ...message, text } : message)
      );
      requestAnimationFrame(() => scrollToBottom());
    };
    setMessages((previous) => [
      ...previous,
      { id: assistantId, role: 'assistant', text: `「${name}」的画面分析中…`, time: v9Timestamp() },
    ]);
    scrollToBottom();
    const stop = (failureText: string) => {
      clearTimers();
      showFailure(failureText);
      onFinished({ ok: false });
    };
    const poll = () => {
      chatSource.getVideoJob!(jobId).then((job) => {
        if (job.status === 'done') {
          chatSource.getVideoTimeline!(jobId).then(({ timeline, partial }) => {
            clearTimers();
            clearPlaceholder();
            onFinished({ ok: true, summary: formatVideoSummary(name, timeline, partial) });
          }).catch(() => {
            stop('视频时间线读取失败，可稍后重试。');
          });
          return;
        }
        if (job.status === 'failed' || job.status === 'cancelled') {
          stop(videoFailureMessage(job.error?.code, job.error?.message));
          return;
        }
        if (Date.now() - startedAt > POLL_LIMIT_MS) {
          stop('视频分析超时，可稍后在任务控制台查看结果。');
          return;
        }
        const timer = setTimeout(poll, POLL_MS);
        videoTimers.current.push(timer);
      }).catch(() => {
        // 单次轮询失败不终止：网络抖动时继续等下一轮，直到总上限。
        if (Date.now() - startedAt > POLL_LIMIT_MS) {
          stop('视频分析超时，可稍后在任务控制台查看结果。');
          return;
        }
        const timer = setTimeout(poll, POLL_MS);
        videoTimers.current.push(timer);
      });
    };
    const first = setTimeout(poll, POLL_MS);
    videoTimers.current.push(first);
  }

  function newChat() {
    if (sending) {
      showToast('请先停止当前回复');
      return;
    }
    if (chatSource) {
      // 真数据源：服务端新建独立会话，切换 sessionId 并清空界面。
      chatSource.newSession().then((id) => {
        sessionIdRef.current = id;
        setLoadedSessionId(id);
        setMessages([]);
        // 新会话没有更早历史，清掉翻页状态。
        setHasMoreHistory(false);
        olderCursorRef.current = null;
        restoreScrollRef.current = null;
        setToolOpen(false);
        setOverlay(null);
        scrollRef.current?.scrollTo({ y: 0, animated: false });
        showToast('已新建对话');
      }).catch(() => showToast('新建对话失败'));
      return;
    }
    setMessages([
      { id: nextId('m-new'), role: 'assistant', text: '有什么可以帮你？', time: v9Timestamp() },
    ]);
    setToolOpen(false);
    setOverlay(null);
    scrollRef.current?.scrollTo({ y: 0, animated: false });
  }

  function openHistory() {
    setOverlay('history');
    setHistoryDrawerOpen(true);
  }

  function closeHistory() {
    setOverlay(null);
    setHistoryDrawerOpen(false);
  }

  function openMessageActions(message: V9ChatMessage) {
    setSelectedMessageId(message.id);
    setOverlay('message-actions');
  }

  function toggleFavorite() {
    if (!selectedMessage) return;
    const willFavorite = !selectedMessage.favorite;
    setMessages((previous) =>
      previous.map((message) => message.id === selectedMessage.id
        ? { ...message, favorite: willFavorite }
        : message)
    );
    setOverlay(null);
    showToast(willFavorite ? '已收藏' : '已取消收藏');
  }

  function recallMessage() {
    if (!selectedMessage) return;
    setOverlay('recall');
  }

  function confirmRecall() {
    if (!selectedMessage) return;
    setMessages((previous) => previous.filter((message) => message.id !== selectedMessage.id));
    setOverlay(null);
    setSelectedMessageId(null);
    showToast('消息已撤回');
  }

  function hideMessage() {
    if (!selectedMessage) return;
    setMessages((previous) => previous.filter((message) => message.id !== selectedMessage.id));
    setOverlay(null);
    setSelectedMessageId(null);
    showToast('回复已隐藏');
  }

  function openImagePreview(source: ImageSourcePropType, name: string) {
    setPreview({ source, name });
    setOverlay('image-preview');
  }

  const threadPaddingBottom = overlay === 'attach'
    ? V9_SIZES.attachmentSheet + 92
    : keyboardOpen
      ? (Platform.OS === 'web' ? 366 : keyboardHeight + 74)
      : 124;

  const mainTranslateX = historyDrawerProgress.interpolate({ inputRange: [0, 1], outputRange: [0, V9_SIZES.drawerWidth] });

  return (
    <View testID="chat:screen" style={styles.screen}>
      <Animated.View testID="chat:main" style={[styles.main, { transform: [{ translateX: mainTranslateX }] }]}>
      <ChatIdentity
        onHistory={openHistory}
        onNewChat={newChat}
        onCall={() => {
          setCallSessionId(sessionIdRef.current);
          setOverlay('call');
        }}
        onProfile={() => {
          // 冻结模板：点头像进设置 > 编辑页，返回时回聊天。
          setProfileFromChat(true);
          setView('settings');
        }}
      />
      {callPending !== null && callPending > 0 && (
        <CallPendingBanner
          count={callPending}
          onOpen={() => {
            setCallPending(null);
            setView('tasks');
          }}
          onDismiss={() => setCallPending(null)}
        />
      )}
      <ScrollView
        ref={scrollRef}
        testID="chat:thread"
        style={[styles.thread, !threadRevealed && styles.threadHidden]}
        contentContainerStyle={[styles.threadContent, { paddingBottom: threadPaddingBottom }]}
        showsVerticalScrollIndicator={false}
        onScroll={(event) => {
          const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
          scrollOffsetRef.current = contentOffset.y;
          setShowScrollBottom(contentSize.height - contentOffset.y - layoutMeasurement.height > 80);
          // 滚到顶部附近自动取更早一页；按钮也可手动触发。
          if (contentOffset.y <= 60 && hasMoreHistory && !loadingOlderRef.current && !pendingInitialScrollRef.current) {
            loadOlderMessages();
          }
        }}
        scrollEventThrottle={16}
        onLayout={(event) => { threadViewportHeightRef.current = event.nativeEvent.layout.height; }}
        onContentSizeChange={(_width, height) => {
          threadContentHeightRef.current = height;

          // 首屏定位优先：消息会分批测量，每次高度变化都补滚到底，
          // 高度稳定 120ms 后才摘标记；这期间不参与"补回更早消息"的还原，
          // 避免 restore 分支把首屏定位整个跳过。
          if (pendingInitialScrollRef.current && height > 0) {
            scrollRef.current?.scrollToEnd({ animated: false });
            if (initialScrollTimerRef.current) clearTimeout(initialScrollTimerRef.current);
            initialScrollTimerRef.current = setTimeout(() => {
              initialScrollTimerRef.current = null;
              pendingInitialScrollRef.current = false;
              scrollRef.current?.scrollToEnd({ animated: false });
              // 定位完成才显示列表：用户看不到从顶部跳到底部的过程。
              revealThread();
            }, 120);
            return;
          }

          // prepend 更早消息后把视口补回原来的内容：否则用户会被推到新消息处。
          const restore = restoreScrollRef.current;
          if (restore && height >= restore.oldHeight) {
            restoreScrollRef.current = null;
            if (height > restore.oldHeight) {
              scrollRef.current?.scrollTo({
                y: restore.y + (height - restore.oldHeight),
                animated: false,
              });
              return;
            }
          }
        }}
      >
        {hasMoreHistory && (
          <Pressable
            testID="chat:load-older"
            accessibilityRole="button"
            disabled={loadingOlder}
            onPress={loadOlderMessages}
            style={styles.loadOlder}
          >
            <Text style={[styles.loadOlderText, { color: colors.mut }]}>
              {loadingOlder ? '正在加载更早消息…' : '加载更早消息'}
            </Text>
          </Pressable>
        )}
        {messages.map((message) => {
          const isGreeting = message.id.startsWith('m-new-');
          // P3：把本地已解决标记合并进步骤（不修改 store 里的原始消息）。
          const resolvedSteps = message.steps?.map((step) =>
            step.pendingConfirmation && resolvedPending[step.pendingConfirmation.id]
              ? { ...step, resolved: resolvedPending[step.pendingConfirmation.id] }
              : step
          );
          const renderMessage =
            resolvedSteps && resolvedSteps !== message.steps
              ? { ...message, steps: resolvedSteps }
              : message;
          // 有失败或待确认步骤时默认展开一次，让用户不用点就能看到异常。
          const stepsDefaultOpen =
            message.steps?.some(
              (step) =>
                step.running !== true &&
                (step.pendingConfirmation !== undefined || step.ok !== true)
            ) ?? false;
          const stepsOpen = openStepIds[message.id] ?? stepsDefaultOpen;
          const content = (
            <ChatMessageBubble
              message={renderMessage}
              onLongPress={() => openMessageActions(message)}
              onImagePress={() => {
                const image = message.images?.[0];
                if (image) openImagePreview(image.source, image.name);
              }}
              toolOpen={toolOpen}
              onToolToggle={() => setToolOpen((open) => !open)}
              stepsOpen={stepsOpen}
              onStepsToggle={() =>
                setOpenStepIds((previous) => ({
                  ...previous,
                  [message.id]: !(previous[message.id] ?? stepsDefaultOpen),
                }))
              }
              onConfirmPending={(id) => resolvePending(sessionIdRef.current, id, 'confirm')}
              onRejectPending={(id) => resolvePending(sessionIdRef.current, id, 'reject')}
              pendingBusyId={pendingBusyId}
              voiceAudioSource={message.voice && !message.voice.muted && voiceSource
                ? voiceSource.audioSource(message.voice.path)
                : undefined}
              hideVoiceText={hideVoiceText}
            />
          );
          return (
            <Fragment key={message.id}>
              {isGreeting ? <View testID="chat:greeting">{content}</View> : content}
              {message.failed && (
                <Pressable
                  testID={`chat:retry:${message.id}`}
                  accessibilityRole="button"
                  onPress={() => retryMessage(message)}
                  style={styles.retryRow}
                >
                  <Text style={[styles.retryText, { color: colors.mut }]}>发送失败 · 点击重试</Text>
                </Pressable>
              )}
              {message.id === 'm-assistant-1' && toolOpen && (
                <Text testID="chat:tool-detail:toolDetail" style={[styles.toolDetail, { color: colors.mut }]}>
                  {message.tool?.detail}
                </Text>
              )}
            </Fragment>
          );
        })}
        {typing && (
          liveSteps.length > 0 ? (
            <View testID="chat:typing" style={styles.liveTyping}>
              <Text style={[styles.typingText, { color: colors.mut }]}>正在处理</Text>
              <AgentStepsList
                steps={liveSteps}
                listTestID="chat:live-steps"
                stepTestID={(index) => `chat:live-step:${index}`}
              />
            </View>
          ) : (
            <View testID="chat:typing" style={styles.typing}>
              <Text style={[styles.typingText, { color: colors.mut }]}>正在回复</Text>
              <View style={[styles.dot, { backgroundColor: colors.mut }]} />
              <View style={[styles.dot, styles.dotDelay, { backgroundColor: colors.mut }]} />
              <View style={[styles.dot, styles.dotDelay2, { backgroundColor: colors.mut }]} />
            </View>
          )
        )}
      </ScrollView>
      {!threadRevealed && (
        <View testID="chat:thread-placeholder" pointerEvents="none" style={styles.threadPlaceholder}>
          <Text style={[styles.threadPlaceholderText, { color: colors.mut }]}>正在加载对话…</Text>
        </View>
      )}
      {showScrollBottom && (
        <View style={styles.scrollBottomWrap}>
          <Pressable
            testID="chat:scroll-bottom"
            accessibilityRole="button"
            accessibilityLabel="回到最新消息"
            onPress={scrollToBottom}
            style={styles.scrollBottom}
          >
            <V9Icon name="arrow-down" size={20} color="#151715" />
          </Pressable>
        </View>
      )}
      <ChatComposer
        value={input}
        onChangeText={setInput}
        sending={sending}
        attachOpen={overlay === 'attach'}
        attachments={attachments}
        onSend={sendMessage}
        onStop={stopGeneration}
        onAttach={() => {
          setOverlay('attach');
          requestAnimationFrame(() => scrollToBottomWithOffset(Platform.OS === 'web' ? TEMPLATE_ATTACH_SCROLL_OFFSET : 0));
        }}
        onRemoveAttachment={(index) => setAttachments((previous) => previous.filter((_, itemIndex) => itemIndex !== index))}
        onImagePress={(index) => {
          const attachment = attachments[index];
          if (attachment?.source) openImagePreview(attachment.source, attachment.name);
        }}
      />
      </Animated.View>
      {keyboardOpen && overlay === null && Platform.OS === 'web' && (
        <ChatMockKeyboard onDismiss={() => setKeyboardOpen(false)} />
      )}
      {overlay === 'attach' && (
        <ChatAttachmentSheet
          onClose={() => { setOverlay(null); setShowStickers(false); }}
          onAttach={addAttachment}
          onRecent={(label) => showToast(`已选择 ${label}`)}
          stickers={stickers}
          showStickers={showStickers}
          onSticker={openStickers}
          onStickerBack={() => setShowStickers(false)}
          onStickerSelect={selectSticker}
        />
      )}
      {historyDrawerOpen && (
        <ChatHistoryDrawer
          historySource={historySource}
          onClose={closeHistory}
          onSelect={(id, title) => {
            closeHistory();
            if (chatSource) {
              sessionIdRef.current = id;
              loadSession(id);
            }
            showToast(`打开：${title}`);
          }}
          onDelete={async (id, title) => {
            if (historySource?.delete) {
              try {
                await historySource.delete(id);
                showToast(`已删除对话：${title}`);
                return true;
              } catch {
                showToast('删除失败，请重试');
                return false;
              }
            }
            showToast(`已删除对话：${title}`);
            return true;
          }}
        />
      )}
      {overlay === 'call' && (
        <CallScreen
          callSource={callSource}
          voiceSource={voiceSource}
          sessionId={callSessionId}
          onClose={() => setOverlay(null)}
        />
      )}
      {overlay === 'message-actions' && selectedMessage && (
        <ChatMessageActionsSheet
          message={selectedMessage}
          onClose={() => setOverlay(null)}
          onCopy={() => {
            setOverlay(null);
            showToast('已复制');
          }}
          onFavorite={toggleFavorite}
          onRecall={recallMessage}
          onShare={() => {
            setOverlay(null);
            showToast('已复制回复，可粘贴分享');
          }}
          onHide={hideMessage}
          onToggleVoice={() => {
            const willMute = !selectedMessage.voice?.muted;
            setMessages((previous) => previous.map((item) => item.id === selectedMessage.id && item.voice
              ? { ...item, voice: { ...item.voice, muted: willMute } }
              : item));
            setOverlay(null);
            setSelectedMessageId(null);
            showToast(willMute ? '已转成文字' : '已转回语音');
            if (chatSource?.setVoiceMuted) {
              void chatSource
                .setVoiceMuted(sessionIdRef.current, selectedMessage.id, willMute)
                .catch(() => {
                  // 落盘失败：恢复原来的显示状态，避免下次重载又跳回去。
                  setMessages((previous) => previous.map((item) => item.id === selectedMessage.id && item.voice
                    ? { ...item, voice: { ...item.voice, muted: !willMute } }
                    : item));
                  showToast('语音状态保存失败');
                });
            }
          }}
        />
      )}
      {overlay === 'recall' && (
        <ChatRecallConfirmSheet onCancel={() => setOverlay(null)} onConfirm={confirmRecall} />
      )}
      {overlay === 'image-preview' && preview && (
        <ChatImagePreview source={preview.source} name={preview.name} onClose={() => setOverlay(null)} />
      )}
    </View>
  );
}

const FILL = { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 } as const;

const styles = StyleSheet.create({
  screen: {
    ...FILL,
    overflow: 'hidden',
  },
  main: {
    flex: 1,
    overflow: 'hidden',
  },
  thread: {
    ...FILL,
  },
  threadContent: {
    paddingTop: TEMPLATE_THREAD_TOP_PADDING,
    paddingHorizontal: 18,
  },
  threadHidden: { opacity: 0 },
  threadPlaceholder: { ...FILL, alignItems: 'center', justifyContent: 'center' },
  threadPlaceholderText: { fontSize: 12 },
  toolDetail: {
    width: '86%',
    alignSelf: 'flex-start',
    marginTop: 3,
    marginLeft: 2,
    fontSize: 10,
    lineHeight: 16.5,
  },
  loadOlder: {
    alignSelf: 'center',
    paddingHorizontal: 14,
    paddingVertical: 8,
    marginTop: 4,
    marginBottom: 8,
  },
  loadOlderText: {
    fontSize: 12,
  },
  retryRow: {
    alignSelf: 'flex-end',
    paddingHorizontal: 12,
    paddingVertical: 6,
    marginTop: 4,
  },
  retryText: {
    fontSize: 12,
  },
  typing: {
    width: '86%',
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 8,
  },
  liveTyping: {
    width: '86%',
    alignSelf: 'flex-start',
    gap: 4,
    marginTop: 8,
  },
  typingText: {
    fontSize: 11,
  },
  dot: {
    width: 5,
    height: 5,
    borderRadius: 2.5,
  },
  dotDelay: {
    opacity: 0.7,
  },
  dotDelay2: {
    opacity: 0.4,
  },
  scrollBottomWrap: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 142,
    zIndex: 8,
    alignItems: 'center',
  },
  scrollBottom: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#ffffff',
  },
});
