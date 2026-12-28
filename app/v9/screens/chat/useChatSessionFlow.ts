import { useCallback, useEffect, useRef, useState } from 'react';
import type { Dispatch, MutableRefObject, SetStateAction } from 'react';

import type { V9ChatMessage, V9ChatAttachment } from '../../data/chat-mock';
import { v9Timestamp } from '../../data/chat-mock';
import type { V9ChatSource } from '../../backend/types';
import type { V9DesktopAction } from '../../V9Provider';
import type { ChatOverlay } from './chatTypes';

/**
 * 会话生命周期：定位最近会话、加载历史、向前分页、新建对话与桌面左栏指令。
 * 所有异步结果按 generation 代次拒绝，切会话后旧响应不会落到新会话。
 */
export function useChatSessionFlow({
  chatSource,
  generationRef,
  sessionIdRef,
  loadedSessionId,
  loadedSessionIdRef,
  setLoadedSessionId,
  messages,
  sending,
  setMessages,
  showToast,
  beginOfficeFeed,
  resetSessionExtras,
  setInput,
  setAttachments,
  setOverlay,
  setToolOpen,
  scrollToLatest,
  desktopAction,
  consumeDesktopAction,
  nextId,
}: {
  chatSource?: V9ChatSource;
  generationRef: MutableRefObject<number>;
  sessionIdRef: MutableRefObject<string>;
  loadedSessionId: string | null;
  loadedSessionIdRef: MutableRefObject<string | null>;
  setLoadedSessionId: Dispatch<SetStateAction<string | null>>;
  messages: V9ChatMessage[];
  sending: boolean;
  setMessages: Dispatch<SetStateAction<V9ChatMessage[]>>;
  showToast: (message: string) => void;
  beginOfficeFeed: (sessionId: string | null, epoch?: number) => void;
  /** 清掉与当前会话绑定的本地状态（发送中、附件、面板等）。 */
  resetSessionExtras: (clearDraft: boolean) => void;
  setInput: (value: string) => void;
  setAttachments: Dispatch<SetStateAction<V9ChatAttachment[]>>;
  setOverlay: (value: ChatOverlay) => void;
  setToolOpen: Dispatch<SetStateAction<boolean>>;
  scrollToLatest: (animated: boolean) => void;
  desktopAction: V9DesktopAction | null;
  consumeDesktopAction: () => void;
  nextId: (prefix: string) => string;
}) {
  const navigation = useRef(0);
  // 本挂载周期是否已经做过「定位最近会话」：任何主动切换会话都算已定位，
  // 否则 beginSession 把 loadedSessionId 置空后，首屏定位 effect 会再次触发，
  // 把用户刚点开的旧会话又覆盖成服务端列表的第一条（最新会话）。
  const locatedRef = useRef(false);
  // 历史向前翻页：服务端一页最多 200 条，更早的要用 before 游标逐页取。
  const [hasMoreHistory, setHasMoreHistory] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const olderCursorRef = useRef<string | null>(null);
  const loadingOlderRef = useRef(false);
  // 首屏先盖住列表，等真实历史替换模板后再显示：避免闪模板对话。
  // 会话已在 Context 里加载过（如从连接页返回、组件重新挂载）时直接显示：
  // 反向列表天然停在最新一条，不需要任何补滚。
  const [threadRevealed, setThreadRevealed] = useState(!chatSource || loadedSessionId !== null);
  const revealTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 建会话请求在途：连点「新建对话」时只认第一次，避免一次点击建出多个空会话。
  const creatingSessionRef = useRef(false);

  /** 首屏定位完成后一次性显示列表；兜底计时器也在这里清掉。 */
  const revealThread = useCallback(() => {
    if (revealTimerRef.current) {
      clearTimeout(revealTimerRef.current);
      revealTimerRef.current = null;
    }
    setThreadRevealed(true);
  }, []);

  useEffect(() => () => {
    navigation.current++;
    if (revealTimerRef.current) clearTimeout(revealTimerRef.current);
  }, []);

  const beginSession = useCallback((id: string) => {
    generationRef.current++;
    navigation.current++;
    locatedRef.current = true;
    resetSessionExtras(sessionIdRef.current !== id);
    sessionIdRef.current = id;
    // P1-2：切换会话立即清空旧交付列表，并把上一个会话的在途查询按代次作废。
    // 必须在这里同步执行（而不是等 loadedSessionId 变化），否则新会话会短暂
    // 显示上一个会话的交付卡片。
    beginOfficeFeed(id, generationRef.current);
    olderCursorRef.current = null;
    loadingOlderRef.current = false;
    setLoadingOlder(false);
    setHasMoreHistory(false);
    loadedSessionIdRef.current = null;
    setLoadedSessionId(null);
    setMessages([]);
    return generationRef.current;
  }, [beginOfficeFeed, generationRef, loadedSessionIdRef, resetSessionExtras, sessionIdRef, setLoadedSessionId, setMessages]);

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
      if (generationRef.current !== epoch) return;
      loadedSessionIdRef.current = id;
      setLoadedSessionId(id);
      setMessages(page.messages);
      setHasMoreHistory(page.hasMore);
      olderCursorRef.current = page.nextCursor;
      revealThread();
    }).catch(() => {
      if (generationRef.current !== epoch) return;
      revealThread();
      showToast('历史加载失败，请重新打开对话');
    });
  }, [beginSession, chatSource, generationRef, loadedSessionIdRef, revealThread, setLoadedSessionId, setMessages, showToast]);

  /** 历史抽屉点选会话：先让在途的「最近会话」定位作废，再加载目标会话。 */
  const openSession = useCallback((id: string) => {
    navigation.current++;
    loadSession(id);
  }, [loadSession]);

  // 本挂载周期是否消费过左栏指令：消费过就不再让「定位最近会话」把它覆盖掉，
  // 否则从文件/任务页点开一条旧会话，会被首屏逻辑重新拉到最新会话。
  const desktopActionConsumedRef = useRef(false);

  function newChat() {
    if (sending) {
      showToast('请先停止当前回复');
      return;
    }
    // 当前已经是空白对话（没有消息可清）：只清本地草稿，不再向服务端建会话。
    if (threadRevealed && messages.length === 0) {
      setInput('');
      setAttachments([]);
      setOverlay(null);
      scrollToLatest(false);
      return;
    }
    if (creatingSessionRef.current) return;
    if (chatSource) {
      // 真数据源：服务端新建独立会话，切换 sessionId 并清空界面。
      creatingSessionRef.current = true;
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
      }).finally(() => {
        creatingSessionRef.current = false;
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

  // 桌面左栏指令：新建对话 / 打开指定会话。左栏在其他页面也能点，
  // 所以指令放在 Provider 里，ChatScreen 挂载或收到新 nonce 时消费一次。
  useEffect(() => {
    if (!desktopAction) return;
    const action = desktopAction;
    desktopActionConsumedRef.current = true;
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
    const epoch = generationRef.current;
    chatSource.loadOlder(id, beforeId).then((page) => {
      if (generationRef.current !== epoch) return;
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
      if (generationRef.current !== epoch) return;
      loadingOlderRef.current = false;
      setLoadingOlder(false);
    });
  }, [chatSource, generationRef, hasMoreHistory, messages, sessionIdRef, setMessages]);

  // 注入真实聊天数据源时先定位最近会话，再加载其历史；失败回退默认会话。
  // 只在「还没有任何会话」的首屏生效：从其它页面返回时沿用 provider 里已加载的
  // 会话，不能再拉一次最近会话——那会把用户刚点开的会话覆盖掉，并清空消息列表。
  useEffect(() => {
    if (!chatSource) return;
    if (locatedRef.current) return;
    if (loadedSessionId !== null || loadedSessionIdRef.current !== null) return;
    if (desktopActionConsumedRef.current) return;
    locatedRef.current = true;
    const ticket = ++navigation.current;
    chatSource.latestSessionId().then((id) => {
      if (ticket === navigation.current) loadSession(id ?? 'default');
    }).catch(() => {
      if (ticket === navigation.current) loadSession(sessionIdRef.current);
    });

  }, [chatSource, loadSession, loadedSessionId, loadedSessionIdRef, sessionIdRef]);

  return {
    threadRevealed,
    hasMoreHistory,
    loadingOlder,
    loadSession,
    openSession,
    newChat,
    beginSession,
    loadOlderMessages,
    revealThread,
    navigation,
  };
}
