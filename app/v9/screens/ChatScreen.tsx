import React, { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Animated, FlatList, Platform, Pressable, StyleSheet, Text, useWindowDimensions, View, type ImageSourcePropType } from 'react-native';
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
import { useOfficeDeliveryFeed } from '../data/office-delivery-feed';
import { collectDeviceContext, detectDeviceIntent, loadDeviceConnections } from '../device-context';
import { V9_GLASS, V9_SIZES, getV9DrawerWidth } from '../theme';
import { useV9 } from '../V9Provider';
import { isV9DesktopLayout } from '../desktop/detect';
import type { V9HistorySource, V9ChatSource, V9ChatReplyView, V9VoiceSource, V9Sticker, V9CallSource, V9OfficeSource } from '../backend/types';
import { OfficeDeliveryCard } from '../components/chat/OfficeDeliveryCard';
import { OfficeComposeSheet } from '../components/chat/OfficeComposeSheet';
import { CallScreen } from '../components/call/CallScreen';
import { CallPendingBanner } from '../components/call/CallPendingBanner';
import { errorMessageWithHint, isApiError } from '../backend/errors';

type ChatOverlay = 'history' | 'attach' | 'call' | 'message-actions' | 'recall' | 'image-preview' | null;

/**
 * 反向列表的一行。数组顺序 = 视觉顺序的反向：
 * 第 0 项贴在输入框上方（最新），最后一项在视觉顶部（更早）。
 */
type ThreadRow =
  | { key: string; kind: 'message'; message: V9ChatMessage }
  | { key: string; kind: 'typing' }
  | { key: string; kind: 'load-older' }
  | { key: string; kind: 'office-deliveries' };

// 与服务端 MAX_FILE_BYTES 对齐：超限的文件不读进内存，直接提示。
const MAX_FILE_BYTES = 10 * 1024 * 1024;
// thread 顶部留白，避开顶部导航胶囊。
// 假状态栏移除后从原 128 减去其 30px 高度，保持消息与导航的间距不变。
const TEMPLATE_THREAD_TOP_PADDING = 98;

async function attachmentBase64(asset: { uri: string; file?: File }) {
  if (Platform.OS !== 'web') return readAsStringAsync(asset.uri, { encoding: 'base64' });
  const file = asset.file;
  if (!file) throw new Error('无法读取浏览器文件');
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = reader.onabort = () => reject(new Error('文件读取失败'));
    reader.onload = () => {
      const data = String(reader.result).split(',')[1];
      if (data) resolve(data);
      else reject(new Error('文件内容为空'));
    };
    reader.readAsDataURL(file);
  });
}

// 桌面空态的快捷能力：点一下只填进输入框，不直接发送。
const DESKTOP_SUGGESTIONS = ['总结最近的对话', '帮我整理一份待办', '解释一段代码', '写一份周报大纲'] as const;

export function ChatScreen({ historySource, chatSource, voiceSource, callSource, officeSource }: { historySource?: V9HistorySource; chatSource?: V9ChatSource; voiceSource?: V9VoiceSource; callSource?: V9CallSource; officeSource?: V9OfficeSource }) {
  const { colors, resolvedTheme, view, keyboardOpen, keyboardHeight, setOverlayOpen, setKeyboardOpen, setHistoryDrawerOpen, historyDrawerOpen, historyDrawerProgress, setProfileFromChat, setView, showToast, chatMessages, setChatMessages, loadedSessionId, setLoadedSessionId, desktopAction, consumeDesktopAction } = useV9();
  const glass = V9_GLASS[resolvedTheme];
  // 桌面布局：隐藏手机壳（顶部胶囊、历史抽屉、假键盘），内容列居中。
  const desktop = isV9DesktopLayout();
  const { height: windowHeight } = useWindowDimensions();
  // 每次切换都分配新代次，A → B → A 也不能接受第一个 A 的回调。
  const generation = useRef(0);
  const navigation = useRef(0);
  const recalling = useRef(false);
  const messages = chatMessages;
  const { width: windowWidth } = useWindowDimensions();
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
      const epoch = generation.current;
      setPendingBusyId(id);
      try {
        const receipt = await source.resolvePendingWrite(sessionId, id, action);
        if (epoch !== generation.current) return;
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
        if (epoch === generation.current) showToast('操作失败，请重试');
      } finally {
        if (epoch === generation.current) setPendingBusyId(null);
      }
    },
    [chatSource, setMessages, showToast]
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
  // 文档解析轮询定时器：按附件 id 存，移除 chip 或就绪/失败时清理。
  const docPollTimers = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  // 历史向前翻页：服务端一页最多 200 条，更早的要用 before 游标逐页取。
  const [hasMoreHistory, setHasMoreHistory] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const olderCursorRef = useRef<string | null>(null);
  const loadingOlderRef = useRef(false);
  // 反向列表：偏移 0 就是最新一条，滚动/定位都只围绕这个原点。
  const scrollRef = useRef<FlatList<ThreadRow>>(null);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  // 视频分析轮询定时器：与文本生成的 timers 分开，切会话/卸载时统一清。
  const videoTimers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const streamTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const activeAssistantId = useRef<string | null>(null);
  const sessionIdRef = useRef(loadedSessionId ?? 'default');
  // 首屏先盖住列表，等真实历史替换模板后再显示：避免闪模板对话。
  // 会话已在 Context 里加载过（如从连接页返回、组件重新挂载）时直接显示：
  // 反向列表天然停在最新一条，不需要任何补滚。
  const [threadRevealed, setThreadRevealed] = useState(!chatSource || loadedSessionId !== null);
  const revealTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const idCounter = useRef(0);

  // ---- 办公交付（阶段 5C）----
  // 制作入口显隐完全由服务端能力信息决定；交付卡片由查询接口渲染（权威数据源），
  // SSE（useBotResultStream 等价能力：officeSource.subscribeTaskEvents）只触发刷新。
  const [officeEnabled, setOfficeEnabled] = useState(false);
  // 阶段 6A：可生成的格式由服务端声明，客户端只做交集；默认按 5C 的三种，
  // 等服务端能力返回后再收敛（老服务没有该字段时保持三种）。
  const [officeFormats, setOfficeFormats] = useState<string[]>(['txt', 'md', 'csv']);
  const [officeComposeOpen, setOfficeComposeOpen] = useState(false);
  // 交付列表状态机：切换会话立即清空、旧响应按代次/请求序号拒绝、
  // 服务端按任务类型过滤 + 游标分页（P1-2 / P2-2）。
  const {
    begin: beginOfficeFeed,
    ensure: ensureOfficeFeed,
    refresh: refreshOfficeDeliveries,
    loadMore: loadMoreOfficeDeliveries,
    deliveries: officeDeliveries,
    nextCursor: officeNextCursor,
    loadingMore: officeLoadingMore,
  } = useOfficeDeliveryFeed(officeSource, showToast);

  function nextId(prefix: string) {
    idCounter.current += 1;
    return `${prefix}-${Date.now()}-${idCounter.current}`;
  }

  // 制作入口显隐：跟随服务端能力开关（不读环境变量）；开关关闭时入口隐藏，
  // 已交付文件仍可查看与下载（卡片与刷新不依赖该开关）。
  // 阶段 6A：格式清单同样来自服务端，入口与选项都按「服务端声明 ∩ 客户端支持」。
  useEffect(() => {
    if (!officeSource) return;
    let cancelled = false;
    officeSource
      .isEnabled()
      .then((enabled) => {
        if (!cancelled) setOfficeEnabled(enabled);
      })
      .catch(() => {});
    if (officeSource.formats) {
      officeSource
        .formats()
        .then((formats) => {
          if (!cancelled && Array.isArray(formats)) setOfficeFormats(formats);
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
    };
  }, [officeSource]);

  // 会话切换 / 首次加载 → 拉取该会话的交付任务（服务端 parentSessionId 持久关联）。
  // 切换时的清空在 beginSession 里同步完成（见 beginOfficeFeed），这里只处理
  // 「组件重新挂载但会话已在 Context 里加载过」的情况：同一会话不重复拉取。
  useEffect(() => {
    if (!officeSource || !loadedSessionId) return;
    ensureOfficeFeed(loadedSessionId, generation.current);
  }, [officeSource, loadedSessionId, ensureOfficeFeed]);

  // 结果流（既有 /agent-results/stream）：只触发刷新，查询接口才是权威数据源。
  // 该订阅自带断线重连与事件去重，不额外新增一套通知协议。
  useEffect(() => {
    if (!officeSource) return;
    const controller = new AbortController();
    officeSource
      .subscribeTaskEvents(sessionIdRef.current, () => refreshOfficeDeliveries(), controller.signal)
      .catch(() => {
        /* 订阅失败静默：查询接口仍可用 */
      });
    return () => controller.abort();
  }, [officeSource, loadedSessionId, refreshOfficeDeliveries]);

  async function submitOfficeCompose(input: {
    goal: string;
    files: {
      name: string;
      format: 'md' | 'csv' | 'txt' | 'docx';
      template?: 'minutes' | 'report';
    }[];
    clientMessageId: string;
  }) {
    if (!officeSource) return false;
    // P1-2：提交前固化归属（会话 id + generation 代次）。创建任务可能很慢，
    // 期间切换会话（A→B、A→B→A）或页面卸载时，结果只能算在服务端，
    // 不得写进当前会话的聊天流、交付列表或滚动位置。
    const sessionId = sessionIdRef.current;
    const epoch = generation.current;
    const created = await officeSource.createTask({
      sessionId,
      // P2-1：消息 id 由幂等键派生，服务端落盘后回传；这里不传内存里的临时 id。
      parentMessageId: null,
      goal: input.goal,
      files: input.files,
      clientMessageId: input.clientMessageId,
    });
    if (!created.taskId) throw new Error('任务创建失败');
    // 任务已由服务端正常执行；归属过期时直接结束，不改动当前 UI。
    if (epoch !== generation.current || sessionIdRef.current !== sessionId) {
      return true;
    }
    // 原消息即时进入聊天流：刷新后历史里是同一条（id 相同），不会重复。
    if (created.parentMessage) {
      const message: V9ChatMessage = {
        id: created.parentMessage.id,
        role: 'user',
        text: created.parentMessage.content,
        time: v9Timestamp(new Date(created.parentMessage.createdAt)),
      };
      setMessages((previous) =>
        previous.some((item) => item.id === message.id) ? previous : [...previous, message]
      );
      requestAnimationFrame(() => scrollToBottom());
    }
    refreshOfficeDeliveries();
    return true;
  }

  useEffect(() => {
    setOverlayOpen(overlay !== null);
    if (overlay) setKeyboardOpen(false);
  }, [overlay, setKeyboardOpen, setOverlayOpen]);

  useEffect(() => () => {
    generation.current++;
    navigation.current++;
    abortRef.current?.abort();
    timers.current.forEach(clearTimeout);
    if (streamTimer.current) clearInterval(streamTimer.current);
    videoTimers.current.forEach(clearTimeout);
    docPollTimers.current.forEach(clearTimeout);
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
    // 反向列表的偏移 0 = 最新一条。
    scrollRef.current?.scrollToOffset({ offset: 0, animated: true });
  }, []);

  /** 首屏定位完成后一次性显示列表；兜底计时器也在这里清掉。 */
  const revealThread = useCallback(() => {
    if (revealTimerRef.current) {
      clearTimeout(revealTimerRef.current);
      revealTimerRef.current = null;
    }
    setThreadRevealed(true);
  }, []);

  const beginSession = useCallback((id: string) => {
    generation.current++;
    navigation.current++;
    if (sessionIdRef.current !== id) {
      setInput('');
      setAttachments([]);
    }
    sessionIdRef.current = id;
    // P1-2：切换会话立即清空旧交付列表，并把上一个会话的在途查询按代次作废。
    // 必须在这里同步执行（而不是等 loadedSessionId 变化），否则新会话会短暂
    // 显示上一个会话的交付卡片。
    beginOfficeFeed(id, generation.current);
    abortRef.current?.abort();
    abortRef.current = null;
    recalling.current = false;
    setPendingBusyId(null);
    setResolvedPending({});
    setCallPending(null);
    setTyping(false);
    setSending(false);
    setLiveSteps([]);
    videoTimers.current.forEach(clearTimeout);
    videoTimers.current = [];
    docPollTimers.current.forEach(clearTimeout);
    docPollTimers.current.clear();
    olderCursorRef.current = null;
    loadingOlderRef.current = false;
    setLoadingOlder(false);
    setHasMoreHistory(false);
    loadedSessionIdRef.current = null;
    setLoadedSessionId(null);
    setMessages([]);
    return generation.current;
  }, [beginOfficeFeed, setLoadedSessionId, setMessages]);

  const loadSession = useCallback((id: string, force = false) => {
    if (!chatSource) return;
    if (!force && loadedSessionIdRef.current === id) {
      revealThread();
      return;
    }
    const epoch = beginSession(id);
    setThreadRevealed(false);
    if (revealTimerRef.current) clearTimeout(revealTimerRef.current);
    revealTimerRef.current = setTimeout(revealThread, 3000);
    const pagePromise = chatSource.loadHistoryPage
      ? chatSource.loadHistoryPage(id)
      : chatSource.loadHistory(id).then(messages => ({ messages, hasMore: false, nextCursor: null }));
    pagePromise.then(page => {
      if (generation.current !== epoch) return;
      loadedSessionIdRef.current = id;
      setLoadedSessionId(id);
      setMessages(page.messages);
      setHasMoreHistory(page.hasMore);
      olderCursorRef.current = page.nextCursor;
      revealThread();
    }).catch(() => {
      if (generation.current !== epoch) return;
      revealThread();
      showToast('历史加载失败，请重新打开对话');
    });
  }, [beginSession, chatSource, revealThread, setLoadedSessionId, setMessages, showToast]);

  // 桌面左栏指令：新建对话 / 打开指定会话。左栏在其他页面也能点，
  // 所以指令放在 Provider 里，ChatScreen 挂载或收到新 nonce 时消费一次。
  useEffect(() => {
    if (!desktopAction) return;
    const action = desktopAction;
    consumeDesktopAction();
    if (action.kind === 'new') {
      newChat();
      return;
    }
    if (action.kind === 'open' && action.sessionId) {
      sessionIdRef.current = action.sessionId;
      loadSession(action.sessionId);
    }
    // newChat / loadSession 每次渲染都是新引用，这里只按 nonce 触发。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [desktopAction?.nonce]);

  // 取更早的一页。反向列表把更早消息追加到数组尾部（视觉顶部），
  // 视口不会被顶走，因此不需要记录/还原滚动位置。
  const loadOlderMessages = useCallback(() => {
    if (!chatSource?.loadOlder || !hasMoreHistory || loadingOlderRef.current) return;
    const beforeId = olderCursorRef.current || messages[0]?.id;
    if (!beforeId) return;

    loadingOlderRef.current = true;
    setLoadingOlder(true);

    const id = sessionIdRef.current;
    const epoch = generation.current;
    chatSource.loadOlder(id, beforeId).then((page) => {
      if (generation.current !== epoch) return;
      setMessages((previous) => {
        const seen = new Set(previous.map((message) => message.id));
        const fresh = page.messages.filter((message) => !seen.has(message.id));
        return [...fresh, ...previous];
      });
      setHasMoreHistory(page.hasMore);
      olderCursorRef.current = page.nextCursor;
    }).catch(() => {
      /* 失败保留原列表，按钮可再点一次重试 */
    }).finally(() => {
      if (generation.current !== epoch) return;
      loadingOlderRef.current = false;
      setLoadingOlder(false);
    });
  }, [chatSource, hasMoreHistory, messages, setMessages]);

  // 注入真实聊天数据源时先定位最近会话，再加载其历史；失败回退默认会话。
  useEffect(() => {
    if (!chatSource) return;
    const ticket = ++navigation.current;
    chatSource.latestSessionId().then((id) => {
      if (ticket === navigation.current) loadSession(id ?? 'default');
    }).catch(() => {
      if (ticket === navigation.current) loadSession(sessionIdRef.current);
    });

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

  /** 键盘/面板展开时把视口钉在最新一条（反向列表的偏移 0）。 */
  const scrollToLatest = useCallback((animated: boolean) => {
    scrollRef.current?.scrollToOffset({ offset: 0, animated });
  }, []);

  useEffect(() => {
    if (!keyboardOpen) return;
    requestAnimationFrame(() => scrollToLatest(false));
  }, [keyboardOpen, scrollToLatest]);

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
    const controller = new AbortController();
    const epoch = generation.current;
    const sessionId = sessionIdRef.current;
    abortRef.current = controller;
    setSending(true);
    setTyping(true);
    setLiveSteps([]);
    setMessages((previous) =>
      previous.map((message) =>
        message.id === messageId
          ? { ...message, failed: false, clientMessageId, attachmentIds: imageIds, fileIds, videoContext, stickerId }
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
    if (controller.signal.aborted || generation.current !== epoch) return;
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
      },
      {
        signal: controller.signal,
        onToolEvent: (event) => setLiveSteps((previous) => applyToolStreamEvent(previous, event)),
      }
    )
      .then((reply) => {
        if (!controller.signal.aborted && epoch === generation.current) applyReply(reply, messageId);
      })
      .catch((error: unknown) => {
        // 用户点停止时 stopGeneration 已清理界面，不再标记失败。
        if (controller.signal.aborted || epoch !== generation.current) return;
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
    if (!chatSource?.sendSticker || sending || !loadedSessionIdRef.current || recalling.current) return;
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
    if (recalling.current) return;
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

      const epoch = generation.current;
      const proceed = () => {
        if (epoch !== generation.current) return;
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
          if (generation.current !== epoch) return;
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
        if (generation.current !== epoch) return;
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

  async function addAttachment(value: '拍照' | '相册' | '文件') {
    const epoch = generation.current;
    if (attachments.length >= 4) {
      showToast('最多 4 个');
      return;
    }
    if (value === '相册' || value === '拍照') {
      // 真机接真实图片/视频选择 + 上传；无 chatSource 时（验收/预览）保持 mock 行为。
      if (chatSource) {
        try {
          const permission = Platform.OS === 'web' ? { granted: true } : value === '拍照'
            ? await ImagePicker.requestCameraPermissionsAsync()
            : await ImagePicker.requestMediaLibraryPermissionsAsync();
          if (epoch !== generation.current) return;
          if (!permission.granted) {
            showToast('需要相册/相机权限');
            setOverlay(null);
            return;
          }
          // 相册入口同时放行图片与视频；拍照仍只拍图片。
          const result = value === '拍照'
            ? await ImagePicker.launchCameraAsync({ mediaTypes: ['images'], quality: 0.8 })
            : await ImagePicker.launchImageLibraryAsync({ mediaTypes: ['images', 'videos'], quality: 0.8 });
          if (epoch !== generation.current) return;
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
          const base64 = await attachmentBase64(asset);
          const mime = asset.mimeType || 'image/jpeg';
          const dataUrl = `data:${mime};base64,${base64}`;
          const name = asset.fileName || asset.uri.split('/').pop() || '图片.jpg';
          if (epoch !== generation.current) return;
          const uploadId = await chatSource.uploadImage(dataUrl, name);
          if (epoch !== generation.current) return;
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
    } else if (chatSource?.uploadFile) {
      // 真机走系统文件选择器：选中即上传，拿到服务端 id 后再入待发列表。
      await pickFiles();
    } else if (chatSource) {
      showToast('当前服务不支持文件上传');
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
    const epoch = generation.current;
    const source = chatSource;
    if (!source?.uploadFile) return;
    try {
      const result = await DocumentPicker.getDocumentAsync({
        multiple: true,
        copyToCacheDirectory: true,
      });
      if (epoch !== generation.current) return;
      const assets = result.assets ?? [];
      if (result.canceled || assets.length === 0) return;

      const room = 4 - attachments.length;
      if (room <= 0) {
        showToast('最多 4 个');
        return;
      }
      if (assets.length > room) showToast('最多 4 个');

      for (const asset of assets.slice(0, room)) {
        if (epoch !== generation.current) return;
        // 与服务端同样的硬上限：超限的文件不读进内存。
        if (typeof asset.size === 'number' && asset.size > MAX_FILE_BYTES) {
          showToast('文件超过 10MB');
          continue;
        }
        try {
          const base64 = await attachmentBase64(asset);
          // 部分平台的 mimeType 带 charset 参数，dataURL 里只保留 type/subtype。
          const mime = (asset.mimeType || 'application/octet-stream').split(';')[0].trim()
            || 'application/octet-stream';
          const name = asset.name || '文件';
          const attachmentId = nextId('file');
          if (epoch !== generation.current) return;
          const uploaded = await source.uploadFile(`data:${mime};base64,${base64}`, name);
          if (epoch !== generation.current) return;
          setAttachments((previous) => [
            ...previous,
            {
              id: attachmentId,
              type: 'file',
              name,
              mime,
              size: asset.size ?? undefined,
              fileId: uploaded.id,
              docStatus: uploaded.document?.status ?? 'queued',
            },
          ]);
          if (uploaded.document && source.getDocumentStatus) {
            pollDocumentStatus(attachmentId, uploaded.id);
          }
        } catch {
          showToast('文件上传失败');
        }
      }
    } catch {
      showToast('文件选择失败');
    }
  }

  /** 停止某附件的文档轮询并清理定时器。 */
  function stopDocPoll(attachmentId: string) {
    const timer = docPollTimers.current.get(attachmentId);
    if (timer) {
      clearTimeout(timer);
      docPollTimers.current.delete(attachmentId);
    }
  }

  /**
   * 轮询文档解析状态：首次 500ms、之后 800ms，最长 90s。
   * ready/failed/无记录即停；移除 chip 时由 onRemoveAttachment 清理。
   */
  function pollDocumentStatus(attachmentId: string, fileId: string) {
    const source = chatSource;
    if (!source?.getDocumentStatus) return;
    const timers = docPollTimers.current;
    if (timers.has(attachmentId)) return;
    let polls = 0;
    const maxPolls = Math.ceil(90_000 / 800);
    const tick = async () => {
      if (!timers.has(attachmentId)) return;
      polls += 1;
      try {
        const doc = await source.getDocumentStatus!(fileId);
        if (!timers.has(attachmentId)) return;
        if (!doc) {
          stopDocPoll(attachmentId);
          return;
        }
        setAttachments((previous) =>
          previous.map((attachment) =>
            attachment.id === attachmentId
              ? {
                  ...attachment,
                  docStatus: doc.status,
                  pages: doc.pages,
                  chunkCount: doc.chunkCount,
                  docError: doc.error ?? undefined,
                }
              : attachment
          )
        );
        if (doc.status === 'ready' || doc.status === 'failed') {
          stopDocPoll(attachmentId);
          return;
        }
      } catch {
        /* 轮询失败继续重试，不阻塞聊天 */
      }
      if (!timers.has(attachmentId)) return;
      if (polls >= maxPolls) {
        stopDocPoll(attachmentId);
        return;
      }
      const timer = setTimeout(tick, 800);
      timers.set(attachmentId, timer);
    };
    const timer = setTimeout(tick, 500);
    timers.set(attachmentId, timer);
  }

  /**
   * 发送时等待文档解析就绪：逐个轮询到 ready/failed，最长 timeoutMs。
   * 返回是否全部就绪；超时/失败仍按可用内容发送。
   */
  async function waitForDocuments(
    attachments: (V9ChatAttachment & { fileId: string })[],
    timeoutMs: number
  ) {
    const source = chatSource;
    if (!source?.getDocumentStatus) return { allSettled: true };
    const epoch = generation.current;
    const deadline = Date.now() + timeoutMs;
    const results = await Promise.all(
      attachments.map(async (attachment) => {
        let status = attachment.docStatus;
        while (epoch === generation.current && Date.now() < deadline) {
          try {
            const doc = await source.getDocumentStatus!(attachment.fileId);
            if (generation.current !== epoch) return status;
            if (doc) {
              status = doc.status;
              setAttachments((previous) =>
                previous.map((a) =>
                  a.id === attachment.id
                    ? {
                        ...a,
                        docStatus: doc.status,
                        pages: doc.pages,
                        chunkCount: doc.chunkCount,
                        docError: doc.error ?? undefined,
                      }
                    : a
                )
              );
              if (doc.status === 'ready' || doc.status === 'failed') return status;
            }
          } catch {
            /* 继续重试 */
          }
          await new Promise((resolve) => setTimeout(resolve, 400));
        }
        return status;
      })
    );
    return { allReady: results.every((s) => s === 'ready') };
  }

  /** 视频附件：与图片完全分开——走 /video/jobs 裸流上传，禁止 base64 读进内存。 */
  async function addVideoAttachment(asset: { uri: string; mimeType?: string | null; fileName?: string | null; duration?: number | null; fileSize?: number | null }) {
    if (Platform.OS === 'web' || !chatSource?.uploadVideo || !chatSource.getVideoJob) {
      showToast('当前环境不支持视频分析，请使用支持视频的客户端');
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
    const epoch = generation.current;
    const startedAt = Date.now();
    const POLL_MS = 5_000;
    const POLL_LIMIT_MS = 8 * 60_000;
    let timer: ReturnType<typeof setTimeout>;
    const clearTimers = () => {
      clearTimeout(timer);
      videoTimers.current = videoTimers.current.filter(item => item !== timer);
    };
    const clearPlaceholder = () => {
      if (generation.current !== epoch) return;
      setMessages((previous) => previous.filter((message) => message.id !== assistantId));
    };
    const showFailure = (text: string) => {
      if (generation.current !== epoch) return;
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
      clearTimers();
      if (generation.current !== epoch) return;
      chatSource.getVideoJob!(jobId).then((job) => {
        if (generation.current !== epoch) return;
        if (job.status === 'done') {
          if (!chatSource.getVideoTimeline) {
            stop('当前服务不支持读取视频时间线。');
            return;
          }
          chatSource.getVideoTimeline(jobId).then(({ timeline, partial }) => {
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
        timer = setTimeout(poll, POLL_MS);
        videoTimers.current.push(timer);
      }).catch(() => {
        if (generation.current !== epoch) return;
        // 单次轮询失败不终止：网络抖动时继续等下一轮，直到总上限。
        if (Date.now() - startedAt > POLL_LIMIT_MS) {
          stop('视频分析超时，可稍后在任务控制台查看结果。');
          return;
        }
        timer = setTimeout(poll, POLL_MS);
        videoTimers.current.push(timer);
      });
    };
    timer = setTimeout(poll, POLL_MS);
    videoTimers.current.push(timer);
  }

  function newChat() {
    if (sending) {
      showToast('请先停止当前回复');
      return;
    }
    if (chatSource) {
      // 真数据源：服务端新建独立会话，切换 sessionId 并清空界面。
      const ticket = ++navigation.current;
      chatSource.newSession().then((id) => {
        if (ticket !== navigation.current) return;
        beginSession(id);
        revealThread();
        loadedSessionIdRef.current = id;
        setLoadedSessionId(id);
        setMessages([]);
        // 新会话没有更早历史，清掉翻页状态。
        setHasMoreHistory(false);
        olderCursorRef.current = null;
        setToolOpen(false);
        setOverlay(null);
        scrollToLatest(false);
        showToast('已新建对话');
      }).catch(() => {
        if (ticket !== navigation.current) return;
        showToast('新建对话失败');
        if (!loadedSessionIdRef.current) loadSession(sessionIdRef.current);
      });
      return;
    }
    setMessages([
      { id: nextId('m-new'), role: 'assistant', text: '有什么可以帮你？', time: v9Timestamp() },
    ]);
    setToolOpen(false);
    setOverlay(null);
    scrollToLatest(false);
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

  async function confirmRecall() {
    if (!selectedMessage || recalling.current) return;
    if (sending) {
      showToast('请等待当前回复完成后再撤回');
      return;
    }
    const epoch = generation.current;
    const id = sessionIdRef.current;
    const target = selectedMessage.clientMessageId || selectedMessage.id;
    if (chatSource && !chatSource.recall) {
      showToast('当前服务不支持撤回');
      return;
    }
    recalling.current = true;
    setOverlay(null);
    setSelectedMessageId(null);
    try {
      const { removedIds, warning } = chatSource?.recall
        ? await chatSource.recall(id, target)
        : { removedIds: [target], warning: undefined };
      if (generation.current !== epoch) return;
      const ids = new Set(removedIds);
      setMessages(previous => previous.filter(item => !ids.has(item.clientMessageId || item.id)));
      showToast(warning || '消息已撤回');
    } catch (error) {
      if (generation.current !== epoch) return;
      showToast(error instanceof Error ? error.message : '撤回失败，请刷新历史');

    } finally {
      if (generation.current === epoch) recalling.current = false;
    }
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

  // 反向渲染：数组头部 = 视觉底部（最新一条）。列表天然停在最新处，
  // 切 tab 回来/重新挂载都不会从顶部开始，也不需要任何补滚。
  const threadRows = useMemo<ThreadRow[]>(() => {
    const rows: ThreadRow[] = messages
      .slice()
      .reverse()
      .map((message) => ({ key: message.id, kind: 'message' as const, message }));

    // 办公交付卡片贴在最新位置：与会话绑定，数据来自查询接口（持久化在任务里）。
    if (officeDeliveries.length > 0) {
      rows.unshift({ key: 'office-deliveries', kind: 'office-deliveries' });
    }
    if (typing) rows.unshift({ key: 'chat-typing', kind: 'typing' });
    if (hasMoreHistory) rows.push({ key: 'chat-load-older', kind: 'load-older' });

    return rows;
  }, [messages, typing, hasMoreHistory, officeDeliveries]);

  // P2-1：交付卡片 → 原消息。消息不在当前已加载的历史页时如实提示，
  // 不用「假装定位」掩盖分页边界。
  const locateMessage = useCallback((messageId: string) => {
    const index = threadRows.findIndex(
      (row) => row.kind === 'message' && row.message.id === messageId
    );
    if (index < 0) {
      showToast('原消息在更早的历史里，请先加载更早消息');
      return;
    }
    try {
      scrollRef.current?.scrollToIndex({ index, animated: true, viewPosition: 0.5 });
    } catch {
      showToast('无法定位到原消息');
    }
  }, [showToast, threadRows]);

  // 气泡内部状态（步骤展开、待确认忙碌等）不在 data 里，必须经 extraData 触发重渲染。
  const threadExtraData = useMemo(
    () => ({
      openStepIds,
      toolOpen,
      pendingBusyId,
      resolvedPending,
      hideVoiceText,
      liveSteps,
      loadingOlder,
    }),
    [openStepIds, toolOpen, pendingBusyId, resolvedPending, hideVoiceText, liveSteps, loadingOlder]
  );

  function renderThreadRow({ item }: { item: ThreadRow }) {
    if (item.kind === 'typing') {
      return liveSteps.length > 0 ? (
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
      );
    }

    if (item.kind === 'load-older') {
      return (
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
      );
    }

    if (item.kind === 'office-deliveries') {
      if (officeDeliveries.length === 0) return null;
      return (
        <View testID="chat:office-deliveries" style={styles.officeDeliveries}>
          {officeNextCursor ? (
            <Pressable
              testID="chat:office-load-more"
              accessibilityRole="button"
              accessibilityLabel="加载更早的交付文件"
              disabled={officeLoadingMore}
              onPress={loadMoreOfficeDeliveries}
              style={styles.officeLoadMore}
            >
              <Text style={[styles.officeLoadMoreText, { color: colors.mut }]}>
                {officeLoadingMore ? '正在加载更早的交付…' : '加载更早的交付文件'}
              </Text>
            </Pressable>
          ) : null}
          {officeDeliveries
            .slice()
            .reverse()
            .map((delivery) => (
              <OfficeDeliveryCard
                key={delivery.taskId}
                delivery={delivery}
                officeSource={officeSource as V9OfficeSource}
                onToast={showToast}
                onRefreshed={refreshOfficeDeliveries}
                onLocateMessage={locateMessage}
              />
            ))}
        </View>
      );
    }

    const message = item.message;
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
      <Fragment>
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
  }

  const threadPaddingBottom = overlay === 'attach'
    ? V9_SIZES.attachmentSheet + 92
    : keyboardOpen
      ? (Platform.OS === 'web' ? 366 : keyboardHeight + 74)
      : 124;

  // 桌面空态：没有消息时把输入条抬到画面中部，上方是问候语。
  const desktopLanding = desktop && messages.length === 0 && !typing;
  const desktopComposerBottom = desktopLanding ? Math.max(150, Math.round(windowHeight * 0.28)) : 24;
  const desktopHour = new Date().getHours();
  const desktopGreeting = desktopHour < 6 ? '夜深了' : desktopHour < 12 ? '早上好' : desktopHour < 18 ? '下午好' : '晚上好';

  // 主层位移与抽屉宽度共用同一个测量值，窄屏上两者不再错位。
  const mainTranslateX = historyDrawerProgress.interpolate({ inputRange: [0, 1], outputRange: [0, getV9DrawerWidth(windowWidth)] });

  return (
    <View testID="chat:screen" style={styles.screen}>
      <Animated.View testID="chat:main" style={[styles.main, { transform: [{ translateX: mainTranslateX }] }]}>
        {!desktop && (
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
        )}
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
      {/* 消息层必须铺满整页（绝对定位），消息才会滚到头部胶囊和输入条下面；
          如果按普通排版排在头部之后，列表顶部会被胶囊切掉。 */}
      <View style={styles.threadTarget}>
        <FlatList
          ref={scrollRef}
          testID="chat:thread"
          style={[styles.threadList, desktop && styles.threadListDesktop, !threadRevealed && styles.threadHidden]}
          contentContainerStyle={[
            styles.threadContent,
            desktop && styles.threadContentDesktop,
            { paddingTop: desktop ? 112 : threadPaddingBottom },
          ]}
          // 反向列表：数据第 0 项贴在输入框上方（最新一条），
          // 首屏/重新挂载天然停在最新处，不需要补滚。
          inverted
          data={threadRows}
          keyExtractor={(row) => row.key}
          extraData={threadExtraData}
          // 聊天一屏通常十几条；首次多渲染几屏，避免虚拟化把内容切成空白。
          initialNumToRender={20}
          maxToRenderPerBatch={20}
          // 反向列表在 Android 上的裁剪计算容易把可见消息裁没，聊天量级不大，
          // 直接关掉裁剪换取稳定显示。
          removeClippedSubviews={false}
          showsVerticalScrollIndicator={false}
          scrollEventThrottle={16}
          onScroll={(event) => {
            // 反向列表：偏移 0 是最新一条，数值越大离底部越远。
            setShowScrollBottom(event.nativeEvent.contentOffset.y > 80);
          }}
          onEndReached={() => {
            // 反向列表的"末尾"就是视觉顶部：滚到那里自动取更早一页。
            if (!threadRevealed) return;
            if (hasMoreHistory) loadOlderMessages();
          }}
          onEndReachedThreshold={0.2}
          // 定位原消息时目标可能还没渲染：按平均高度先滚到大致位置，让目标进入渲染窗口。
          onScrollToIndexFailed={(info) => {
            scrollRef.current?.scrollToOffset({
              offset: info.averageItemLength * info.index,
              animated: true,
            });
          }}
          renderItem={renderThreadRow}
        />
      </View>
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
            style={[styles.scrollBottom, { backgroundColor: glass.card, borderColor: glass.cardEdge }]}
          >
            <V9Icon name="arrow-down" size={20} color={colors.ink} />
          </Pressable>
        </View>
      )}
      {desktopLanding && (
        <View pointerEvents="none" style={[styles.desktopHero, { bottom: desktopComposerBottom + 92 }]}>
          <Text style={[styles.desktopHeroTitle, { color: colors.ink }]}>{desktopGreeting}，接下来交给我吧</Text>
          <Text style={[styles.desktopHeroSub, { color: colors.sec }]}>描述要做的事，或从下面挑一个开始</Text>
        </View>
      )}
      {desktopLanding && (
        <View style={[styles.desktopChips, { bottom: desktopComposerBottom - 58 }]}>
          {DESKTOP_SUGGESTIONS.map((item) => (
            <Pressable
              key={item}
              testID={`desktop:suggestion:${item}`}
              accessibilityRole="button"
              accessibilityLabel={item}
              onPress={() => setInput(item)}
              style={[styles.desktopChip, { borderColor: glass.hairline, backgroundColor: glass.wash }]}
            >
              <Text style={[styles.desktopChipText, { color: colors.sec }]}>{item}</Text>
            </Pressable>
          ))}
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
          desktop={desktop}
          desktopBottom={desktopComposerBottom}
          onAttach={() => {
            setOverlay('attach');
            requestAnimationFrame(() => scrollToLatest(false));
          }}
          onRemoveAttachment={(index) =>
            setAttachments((previous) => {
              const target = previous[index];
              if (target?.type === 'file') stopDocPoll(target.id);
              return previous.filter((_, itemIndex) => itemIndex !== index);
            })
          }
          onImagePress={(index) => {
            const attachment = attachments[index];
            if (attachment?.source) openImagePreview(attachment.source, attachment.name);
          }}
        />
      </Animated.View>
      {keyboardOpen && overlay === null && Platform.OS === 'web' && !desktop && (
        <ChatMockKeyboard onDismiss={() => setKeyboardOpen(false)} />
      )}
      {overlay === 'attach' && (
        <ChatAttachmentSheet
          onClose={() => { setOverlay(null); setShowStickers(false); }}
          onAttach={addAttachment}
          showOffice={officeEnabled && officeFormats.length > 0}
          onOffice={() => {
            setOverlay(null);
            setOfficeComposeOpen(true);
          }}
          onRecent={chatSource ? undefined : (label) => showToast(`已选择 ${label}`)}
          stickers={stickers}
          showStickers={showStickers}
          onSticker={openStickers}
          onStickerBack={() => setShowStickers(false)}
          onStickerSelect={selectSticker}
        />
      )}
      {officeComposeOpen && officeSource ? (
        <OfficeComposeSheet
          onClose={() => setOfficeComposeOpen(false)}
          onSubmit={submitOfficeCompose}
          formats={officeFormats}
        />
      ) : null}
      {!desktop && historyDrawerOpen && (
        <ChatHistoryDrawer
          historySource={historySource}
          onClose={closeHistory}
          onSelect={(id, title) => {
            closeHistory();
            if (chatSource) {
              navigation.current++;
              loadSession(id);
            }
            showToast(`打开：${title}`);
          }}
          onDelete={async (id, title) => {
            if (historySource?.delete) {
              try {
                const epoch = generation.current;
                await historySource.delete(id);
                if (epoch === generation.current && sessionIdRef.current === id) {
                  closeHistory();
                  loadSession('default', true);
                }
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
    // 不裁切：历史抽屉是 screen 的兄弟节点，要向上铺进状态栏；
    // 页面内容由下面的 main 自己裁剪。
  },
  main: {
    flex: 1,
    overflow: 'hidden',
  },
  threadTarget: {
    ...FILL,
    // 不设 zIndex：排在头部胶囊之后、输入条之前，靠头部/输入条自己的 zIndex 压在上面。
  },
  threadList: {
    flex: 1,
  },
  threadListDesktop: {
    width: '100%',
    maxWidth: 820,
    alignSelf: 'center',
  },
  threadContent: {
    // 反向列表里 paddingTop 落在视觉底部：给输入框/面板留出避让空间；
    // paddingBottom 则落在视觉顶部，避开顶部导航胶囊。
    paddingTop: 124,
    paddingBottom: TEMPLATE_THREAD_TOP_PADDING,
    paddingHorizontal: 18,
  },
  threadContentDesktop: {
    // 桌面没有顶部胶囊，视觉顶部只留常规间距，内容列限宽居中。
    paddingBottom: 28,
    paddingHorizontal: 24,
  },
  desktopHero: {
    position: 'absolute',
    left: 0,
    right: 0,
    alignItems: 'center',
    paddingHorizontal: 24,
  },
  desktopHeroTitle: {
    fontSize: 26,
    fontWeight: '700',
    letterSpacing: 0.2,
    textAlign: 'center',
  },
  desktopHeroSub: {
    marginTop: 10,
    fontSize: 13,
    textAlign: 'center',
  },
  desktopChips: {
    position: 'absolute',
    left: 0,
    right: 0,
    flexDirection: 'row',
    justifyContent: 'center',
    gap: 10,
    paddingHorizontal: 24,
  },
  desktopChip: {
    height: 34,
    justifyContent: 'center',
    paddingHorizontal: 14,
    borderWidth: 1,
    borderRadius: 17,
  },
  desktopChipText: {
    fontSize: 12.5,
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
  officeDeliveries: {
    gap: 10,
    paddingTop: 6,
    paddingBottom: 4,
  },
  officeLoadMore: {
    alignSelf: 'center',
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  officeLoadMoreText: {
    fontSize: 10.5,
    fontWeight: '500',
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
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
