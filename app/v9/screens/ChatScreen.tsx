import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Animated, Platform, Text, useWindowDimensions, View } from 'react-native';
import type { ImageSourcePropType } from 'react-native';

import { ChatComposer } from '../components/chat/ChatComposer';
import { ChatIdentity } from '../components/chat/ChatIdentity';
import { CallPendingBanner } from '../components/call/CallPendingBanner';
import { ChatComposerDesktop, DESKTOP_COMPOSER_BAR_HEIGHT } from '../desktop/chat/ChatComposerDesktop';
import type { DesktopPermissionMode } from '../desktop/chat/ChatComposerPanels';
import { isV9DesktopLayout } from '../desktop/detect';
import { getV9DrawerWidth, V9_SIZES } from '../theme';
import { useV9 } from '../V9Provider';
import type {
  V9CallSource,
  V9ChatSource,
  V9ContextUsageView,
  V9HistorySource,
  V9ModelSource,
  V9OfficeSource,
  V9VoiceSource,
} from '../backend/types';
import type { V9Model } from '../data/settings-mock';
import { ChatOverlays } from './chat/ChatOverlays';
import { ChatThread } from './chat/ChatThread';
import { chatStyles as styles } from './chat/chatStyles';
import type { ChatOverlay } from './chat/chatTypes';
import { useChatAttachments } from './chat/useChatAttachments';
import { useChatDelivery } from './chat/useChatDelivery';
import { useChatScroll } from './chat/useChatScroll';
import { useChatSend } from './chat/useChatSend';
import { useChatSessionFlow } from './chat/useChatSessionFlow';
import { useChatVideoAnalysis } from './chat/useChatVideoAnalysis';

export function ChatScreen({ historySource, chatSource, voiceSource, callSource, officeSource, modelSource }: { historySource?: V9HistorySource; chatSource?: V9ChatSource; voiceSource?: V9VoiceSource; callSource?: V9CallSource; officeSource?: V9OfficeSource; modelSource?: V9ModelSource }) {
  const { colors, view, keyboardOpen, keyboardHeight, setOverlayOpen, setKeyboardOpen, setHistoryDrawerOpen, historyDrawerOpen, historyDrawerProgress, setProfileFromChat, setView, showToast, chatMessages, setChatMessages, loadedSessionId, setLoadedSessionId, chatModel, setChatModel, chatModelPinned, setChatModelPinned, desktopAction, consumeDesktopAction, invalidateOfficeReader } = useV9();
  // 桌面布局：隐藏手机壳（顶部胶囊、历史抽屉、假键盘），内容列居中。
  const desktop = isV9DesktopLayout();
  const { height: windowHeight, width: windowWidth } = useWindowDimensions();
  // 每次切换都分配新代次，A → B → A 也不能接受第一个 A 的回调。
  const generationRef = useRef(0);
  const recallingRef = useRef(false);
  const messages = chatMessages;
  // 已加载会话的即时守卫。用 ref 而不是闭包里的 state：
  // loadSession 被首屏 effect 依赖，若把它做成随 loadedSessionId 变化的回调，
  // 每次加载完成都会重新触发该 effect，重复请求“最近会话”。
  const loadedSessionIdRef = useRef<string | null>(loadedSessionId);
  useEffect(() => {
    loadedSessionIdRef.current = loadedSessionId;
  }, [loadedSessionId]);
  // 切会话或离开聊天页：上下文失效，桌面右栏连「最近一次」一起清，
  // 折叠后也不能跨会话重开旧文件。
  useEffect(
    () => () => {
      invalidateOfficeReader();
    },
    [loadedSessionId, invalidateOfficeReader]
  );
  // 数据源变化同样是上下文失效：旧数据源的文件身份与动作不得在新数据源里重开。
  useEffect(() => {
    invalidateOfficeReader();
  }, [officeSource, invalidateOfficeReader]);
  const setMessages = setChatMessages;
  const [input, setInput] = useState('');
  // 桌面加号弹层里的权限档位：纯 UI，放在这里是为了关掉弹层后不丢选择。
  const [permissionMode, setPermissionMode] = useState<DesktopPermissionMode>('full');
  const [hideVoiceText, setHideVoiceText] = useState(false);
  // P3：待确认步骤的本地已解决标记。服务端记录在确认/取消时已被消费，
  // 这里只就地更新 UI，不重拉历史（重拉会丢当前滚动位置）。
  const [resolvedPending, setResolvedPending] = useState<Record<string, 'confirmed' | 'rejected'>>({});
  const [pendingBusyId, setPendingBusyId] = useState<string | null>(null);
  // 桌面模型切换：列表与当前选中项都来自设置页同一数据源；选中只作用于后续请求
  // （请求级模型），不改服务端全局默认。选择放在 provider 里，切页回来不丢。
  const [models, setModels] = useState<V9Model[]>([]);
  // 发送时读 ref：performSend 是闭包，不能在途请求里拿到最新选择。
  const selectedModelRef = useRef<{ providerId?: string; modelId: string } | null>(null);
  useEffect(() => {
    selectedModelRef.current = chatModel;
  }, [chatModel]);
  useEffect(() => {
    if (!desktop || !modelSource) return;
    let alive = true;
    modelSource
      .list()
      .then((list) => {
        if (!alive) return;
        setModels(list);
        const stillValid =
          !!chatModel &&
          list.some(
            (model) =>
              model.id === chatModel.modelId &&
              (model.providerId ?? '') === (chatModel.providerId ?? '')
          );
        // 用户亲手选过且仍有效：保留显式选择；否则跟随服务端默认（无标记时取第一条）。
        // 首屏自动选中不算显式选择，设置里保存新默认后聊天要自动切过去。
        if (chatModelPinned && stillValid) return;
        const initial = list.find((model) => model.isDefault) ?? list[0];
        const next = initial ? { providerId: initial.providerId, modelId: initial.id } : null;
        const same =
          (next?.providerId ?? '') === (chatModel?.providerId ?? '') && next?.modelId === chatModel?.modelId;
        if (!same) setChatModel(next);
        // 钉住的模型被删除时解除钉住，后续重新跟随默认模型。
        if (chatModelPinned && !stillValid) setChatModelPinned(false);
      })
      .catch(() => {
        // 模型列表读不到就不显示切换入口，聊天仍走服务端默认模型。
        if (alive) setModels([]);
      });
    return () => {
      alive = false;
    };
  }, [desktop, modelSource, chatModel, chatModelPinned, setChatModel, setChatModelPinned]);

  // 上下文用量：服务端最近一轮构建快照；输入卡据此显示环形百分比与面板。
  const [contextUsage, setContextUsage] = useState<V9ContextUsageView | null>(null);
  // 主线后端没有 /sessions/:id/context：读取失败就把入口判为不可用（显示“不支持”），
  // 不能用 0 值假装有快照。
  const [contextUsageAvailable, setContextUsageAvailable] = useState(true);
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

  const sessionIdRef = useRef(loadedSessionId ?? 'default');
  const idCounter = useRef(0);

  function nextId(prefix: string) {
    idCounter.current += 1;
    return `${prefix}-${Date.now()}-${idCounter.current}`;
  }

  const refreshContextUsage = useCallback(() => {
    const source = chatSource;
    if (!source?.getContextUsage) return;
    const id = loadedSessionIdRef.current || sessionIdRef.current;
    const epoch = generationRef.current;
    source
      .getContextUsage(id, selectedModelRef.current ?? undefined)
      .then((usage) => {
        if (epoch !== generationRef.current) return;
        setContextUsage(usage);
        setContextUsageAvailable(true);
      })
      .catch(() => {
        // 读取失败（含老服务 404）：保持上一份快照但关闭入口，不阻塞聊天。
        if (epoch === generationRef.current) setContextUsageAvailable(false);
      });
  }, [chatSource]);

  useEffect(() => {
    if (!loadedSessionId) return;
    refreshContextUsage();
  }, [loadedSessionId, chatModel, refreshContextUsage]);

  const setContextLimit = useCallback(
    (tokens: number | null) => {
      const source = chatSource;
      if (!source?.setContextLimit) return;
      const id = sessionIdRef.current;
      const epoch = generationRef.current;
      source
        .setContextLimit(id, tokens)
        .then(() => {
          if (epoch === generationRef.current) refreshContextUsage();
        })
        .catch(() => showToast('上下文上限保存失败'));
    },
    [chatSource, refreshContextUsage, showToast]
  );

  const resolvePending = useCallback(
    async (sessionId: string, id: string, action: 'confirm' | 'reject') => {
      const source = chatSource;
      if (!source || !id) return;
      if (!source.resolvePendingWrite) {
        // 老数据源没有该方法：不假装成功，明确告知不支持。
        showToast('当前数据源不支持确认操作');
        return;
      }
      const epoch = generationRef.current;
      setPendingBusyId(id);
      try {
        const receipt = await source.resolvePendingWrite(sessionId, id, action);
        if (epoch !== generationRef.current) return;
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
        if (epoch === generationRef.current) showToast('操作失败，请重试');
      } finally {
        if (epoch === generationRef.current) setPendingBusyId(null);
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

  const {
    scrollRef,
    showScrollBottom,
    showScrollBottomRef,
    setShowScrollBottom,
    scrollToBottom,
    scrollToLatest,
  } = useChatScroll({ keyboardOpen });

  const {
    attachments,
    setAttachments,
    addAttachment,
    stopDocPoll,
    waitForDocuments,
    clearDocPollTimers,
  } = useChatAttachments({
    chatSource,
    generationRef,
    nextId,
    showToast,
    closeOverlay: () => setOverlay(null),
  });

  const { runVideoAnalysis, clearVideoTimers } = useChatVideoAnalysis({
    chatSource,
    generationRef,
    nextId,
    setMessages,
    scrollToBottom,
  });

  const {
    officeEnabled,
    officeFormats,
    officeComposeOpen,
    setOfficeComposeOpen,
    beginOfficeFeed,
    officeDeliveries,
    officeNextCursor,
    officeLoadingMore,
    refreshOfficeDeliveries,
    loadMoreOfficeDeliveries,
    submitOfficeCompose,
  } = useChatDelivery({
    officeSource,
    generationRef,
    sessionIdRef,
    loadedSessionId,
    setMessages,
    showToast,
    scrollToBottom,
  });

  const {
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
  } = useChatSend({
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
  });

  const resetSessionExtras = useCallback((clearDraft: boolean) => {
    if (clearDraft) {
      setInput('');
      setAttachments([]);
    }
    resetSendState();
    clearDocPollTimers();
    clearVideoTimers();
    setPendingBusyId(null);
    setResolvedPending({});
    setCallPending(null);
    setContextUsage(null);
  }, [clearDocPollTimers, clearVideoTimers, resetSendState, setAttachments]);

  const {
    threadRevealed,
    hasMoreHistory,
    loadingOlder,
    loadSession,
    openSession,
    newChat,
    loadOlderMessages,
  } = useChatSessionFlow({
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
  });

  useEffect(() => {
    setOverlayOpen(overlay !== null);
    if (overlay) setKeyboardOpen(false);
  }, [overlay, setKeyboardOpen, setOverlayOpen]);

  useEffect(() => () => {
    generationRef.current++;
  }, []);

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

  const selectedMessage = messages.find((message) => message.id === selectedMessageId) ?? null;

  function openHistory() {
    setOverlay('history');
    setHistoryDrawerOpen(true);
  }

  function closeHistory() {
    setOverlay(null);
    setHistoryDrawerOpen(false);
  }

  function openMessageActions(message: { id: string }) {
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
    if (!selectedMessage || recallingRef.current) return;
    if (sending) {
      showToast('请等待当前回复完成后再撤回');
      return;
    }
    const epoch = generationRef.current;
    const id = sessionIdRef.current;
    const target = selectedMessage.clientMessageId || selectedMessage.id;
    if (chatSource && !chatSource.recall) {
      showToast('当前服务不支持撤回');
      return;
    }
    recallingRef.current = true;
    setOverlay(null);
    setSelectedMessageId(null);
    try {
      const { removedIds, warning } = chatSource?.recall
        ? await chatSource.recall(id, target)
        : { removedIds: [target], warning: undefined };
      if (generationRef.current !== epoch) return;
      const ids = new Set(removedIds);
      setMessages(previous => previous.filter(item => !ids.has(item.clientMessageId || item.id)));
      showToast(warning || '消息已撤回');
    } catch (error) {
      if (generationRef.current !== epoch) return;
      showToast(error instanceof Error ? error.message : '撤回失败，请刷新历史');

    } finally {
      if (generationRef.current === epoch) recallingRef.current = false;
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

  function toggleSelectedVoice() {
    if (!selectedMessage) return;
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
  }

  function handleHistorySelect(id: string, title: string) {
    closeHistory();
    if (chatSource) {
      openSession(id);
    }
    showToast(`打开：${title}`);
  }

  async function handleHistoryDelete(id: string, title: string) {
    if (historySource?.delete) {
      try {
        const epoch = generationRef.current;
        await historySource.delete(id);
        if (epoch === generationRef.current && sessionIdRef.current === id) {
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
  }

  const threadPaddingBottom = overlay === 'attach'
    ? V9_SIZES.attachmentSheet + 92
    : keyboardOpen
      ? (Platform.OS === 'web' ? 366 : keyboardHeight + 74)
      : 124;

  // 桌面空态：没有消息时把输入条抬到画面中部偏上，上方是问候语。
  const desktopLanding = desktop && messages.length === 0 && !typing;
  const desktopComposerBottom = desktopLanding ? Math.max(210, Math.round(windowHeight * 0.41)) : 24;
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
        <ChatThread
          scrollRef={scrollRef}
          messages={messages}
          typing={typing}
          hasMoreHistory={hasMoreHistory}
          loadingOlder={loadingOlder}
          loadOlderMessages={loadOlderMessages}
          officeDeliveries={officeDeliveries}
          officeNextCursor={officeNextCursor}
          officeLoadingMore={officeLoadingMore}
          loadMoreOfficeDeliveries={loadMoreOfficeDeliveries}
          refreshOfficeDeliveries={refreshOfficeDeliveries}
          officeSource={officeSource}
          revealed={threadRevealed}
          desktop={desktop}
          paddingTop={threadPaddingBottom}
          showScrollBottom={showScrollBottom}
          showScrollBottomRef={showScrollBottomRef}
          setShowScrollBottom={setShowScrollBottom}
          scrollToBottom={scrollToBottom}
          openMessageActions={openMessageActions}
          openImagePreview={openImagePreview}
          retryMessage={retryMessage}
          resolvePending={(id, action) => resolvePending(sessionIdRef.current, id, action)}
          openStepIds={openStepIds}
          setOpenStepIds={setOpenStepIds}
          toolOpen={toolOpen}
          setToolOpen={setToolOpen}
          pendingBusyId={pendingBusyId}
          resolvedPending={resolvedPending}
          hideVoiceText={hideVoiceText}
          liveSteps={liveSteps}
          voiceSource={voiceSource}
          showToast={showToast}
        />
        {desktopLanding && attachments.length === 0 && !input.trim() && (
          <View
            pointerEvents="none"
            style={[
              styles.desktopHero,
              // 空态输入条是 48 高的长条，问候语贴它上方留 49 的间距。
              { bottom: desktopComposerBottom + DESKTOP_COMPOSER_BAR_HEIGHT + 49 },
            ]}
          >
            <Text style={[styles.desktopHeroTitle, { color: colors.ink }]}>{desktopGreeting}，接下来交给我吧</Text>
          </View>
        )}
        {desktop ? (
          <ChatComposerDesktop
            value={input}
            onChangeText={setInput}
            sending={sending}
            attachOpen={overlay === 'attach'}
            attachments={attachments}
            onSend={sendMessage}
            onStop={stopGeneration}
            bottomOffset={desktopComposerBottom}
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
        ) : (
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
        )}
      </Animated.View>
      <ChatOverlays
        overlay={overlay}
        setOverlay={setOverlay}
        desktop={desktop}
        keyboardOpen={keyboardOpen}
        setKeyboardOpen={setKeyboardOpen}
        desktopComposerBottom={desktopComposerBottom}
        onAttach={addAttachment}
        stickers={stickers}
        showStickers={showStickers}
        setShowStickers={setShowStickers}
        openStickers={openStickers}
        selectSticker={selectSticker}
        models={models}
        chatModel={chatModel}
        setChatModel={setChatModel}
        setChatModelPinned={setChatModelPinned}
        permissionMode={permissionMode}
        setPermissionMode={setPermissionMode}
        chatSource={chatSource}
        contextUsage={contextUsageAvailable ? contextUsage : undefined}
        onRefreshContext={refreshContextUsage}
        onSetContextLimit={chatSource?.setContextLimit ? setContextLimit : undefined}
        officeEnabled={officeEnabled}
        officeFormats={officeFormats}
        officeComposeOpen={officeComposeOpen}
        setOfficeComposeOpen={setOfficeComposeOpen}
        submitOfficeCompose={submitOfficeCompose}
        officeSource={officeSource}
        historyDrawerOpen={historyDrawerOpen}
        historySource={historySource}
        onCloseHistory={closeHistory}
        onHistorySelect={handleHistorySelect}
        onHistoryDelete={handleHistoryDelete}
        callSource={callSource}
        voiceSource={voiceSource}
        callSessionId={callSessionId}
        selectedMessage={selectedMessage}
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
        onToggleVoice={toggleSelectedVoice}
        preview={preview}
        confirmRecall={confirmRecall}
        showToast={showToast}
        setView={setView}
      />
    </View>
  );
}
