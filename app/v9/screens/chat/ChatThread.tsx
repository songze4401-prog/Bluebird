import React, { Fragment, useCallback, useMemo } from 'react';
import { FlatList, Pressable, Text, View } from 'react-native';
import type { ImageSourcePropType } from 'react-native';
import type { RefObject } from 'react';

import { AgentStepsList } from '../../components/chat/AgentSteps';
import { ChatMessageBubble } from '../../components/chat/ChatMessageBubble';
import { OfficeDeliveryCard } from '../../components/chat/OfficeDeliveryCard';
import { V9Icon } from '../../assets/icons';
import { V9_GLASS } from '../../theme';
import { useV9 } from '../../V9Provider';
import type { V9AgentStep } from '../../data/agent-steps';
import type { V9ChatMessage } from '../../data/chat-mock';
import type { V9OfficeDeliveryView, V9OfficeSource, V9VoiceSource } from '../../backend/types';
import type { ThreadRow } from './chatTypes';
import { chatStyles as styles } from './chatStyles';

/** 聊天消息流：反向 FlatList、行渲染、回到最新按钮与加载占位。 */
export function ChatThread({
  scrollRef,
  messages,
  typing,
  hasMoreHistory,
  loadingOlder,
  loadOlderMessages,
  officeDeliveries,
  officeNextCursor,
  officeLoadingMore,
  loadMoreOfficeDeliveries,
  refreshOfficeDeliveries,
  officeSource,
  revealed,
  desktop,
  paddingTop,
  showScrollBottom,
  showScrollBottomRef,
  setShowScrollBottom,
  scrollToBottom,
  openMessageActions,
  openImagePreview,
  retryMessage,
  resolvePending,
  openStepIds,
  setOpenStepIds,
  toolOpen,
  setToolOpen,
  pendingBusyId,
  resolvedPending,
  hideVoiceText,
  liveSteps,
  voiceSource,
  showToast,
}: {
  scrollRef: RefObject<FlatList<ThreadRow> | null>;
  messages: V9ChatMessage[];
  typing: boolean;
  hasMoreHistory: boolean;
  loadingOlder: boolean;
  loadOlderMessages: () => void;
  officeDeliveries: V9OfficeDeliveryView[];
  officeNextCursor: string | null;
  officeLoadingMore: boolean;
  loadMoreOfficeDeliveries: () => void;
  refreshOfficeDeliveries: () => void;
  officeSource?: V9OfficeSource;
  revealed: boolean;
  desktop: boolean;
  paddingTop: number;
  showScrollBottom: boolean;
  showScrollBottomRef: React.MutableRefObject<boolean>;
  setShowScrollBottom: (value: boolean) => void;
  scrollToBottom: () => void;
  openMessageActions: (message: V9ChatMessage) => void;
  openImagePreview: (source: ImageSourcePropType, name: string) => void;
  retryMessage: (message: V9ChatMessage) => void;
  resolvePending: (id: string, action: 'confirm' | 'reject') => void;
  openStepIds: Record<string, boolean>;
  setOpenStepIds: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  toolOpen: boolean;
  setToolOpen: React.Dispatch<React.SetStateAction<boolean>>;
  pendingBusyId: string | null;
  resolvedPending: Record<string, 'confirmed' | 'rejected'>;
  hideVoiceText: boolean;
  liveSteps: V9AgentStep[];
  voiceSource?: V9VoiceSource;
  showToast: (message: string) => void;
}) {
  const { colors, resolvedTheme } = useV9();
  const glass = V9_GLASS[resolvedTheme];

  // 交付卡片按原消息落位（parentMessageId 命中的消息），卡片固定贴在那条消息下面，
  // 不再浮在输入框上方跟着滚动。找不到原消息（旧任务没有 parentMessageId，
  // 或原消息在未加载的历史页）时才退回到独立区域，避免卡片凭空消失。
  const messageIds = useMemo(() => new Set(messages.map((message) => message.id)), [messages]);
  const looseDeliveries = useMemo(
    () =>
      officeDeliveries
        .filter((delivery) => !delivery.parentMessageId || !messageIds.has(delivery.parentMessageId))
        .slice()
        .reverse(),
    [officeDeliveries, messageIds]
  );
  const looseTaskIds = useMemo(
    () => new Set(looseDeliveries.map((delivery) => delivery.taskId)),
    [looseDeliveries]
  );
  // 办公任务完成后由模型单独发一条消息（文件消息），不再贴到历史回复里：
  // 只对已经有结论的状态生成消息，制作中仍由回复正文说明进度；
  // 已经回退到独立区域的交付不再重复生成消息。
  const officeMessages = useMemo(
    () =>
      officeDeliveries.filter(
        (delivery) =>
          ['ready', 'failed', 'cancelled', 'unavailable'].includes(delivery.state) &&
          !looseTaskIds.has(delivery.taskId)
      ),
    [officeDeliveries, looseTaskIds]
  );
  // 服务端还会投递 bot-result-<taskId> 技术摘要；办公任务已有文件消息时不再重复展示。
  const officeTaskIds = useMemo(
    () => new Set(officeDeliveries.map((delivery) => delivery.taskId)),
    [officeDeliveries]
  );

  // 反向渲染：数组头部 = 视觉底部（最新一条）。列表天然停在最新处，
  // 切 tab 回来/重新挂载都不会从顶部开始，也不需要任何补滚。
  const threadRows = useMemo<ThreadRow[]>(() => {
    const rows: ThreadRow[] = messages
      .slice()
      .reverse()
      // 办公任务的 bot-result 技术摘要有对应文件消息时隐藏，避免同一件事出现两条。
      .filter(
        (message) =>
          !(
            message.role === 'assistant' &&
            message.id.startsWith('bot-result-') &&
            officeTaskIds.has(message.id.slice('bot-result-'.length))
          )
      )
      .map((message) => ({ key: message.id, kind: 'message' as const, message }));

    // 只有无法落位的交付才贴在最底部；能落位的一律跟原消息一起渲染。
    if (looseDeliveries.length > 0) {
      rows.unshift({ key: 'office-deliveries', kind: 'office-deliveries' });
    }
    // 文件消息比历史消息新，紧贴输入框上方（在打字指示器下面）。
    if (officeMessages.length > 0) {
      rows.unshift(
        ...officeMessages.map((delivery) => ({
          key: `office-message-${delivery.taskId}`,
          kind: 'office-message' as const,
          delivery,
        }))
      );
    }
    if (typing) rows.unshift({ key: 'chat-typing', kind: 'typing' });
    if (hasMoreHistory) rows.push({ key: 'chat-load-older', kind: 'load-older' });

    return rows;
  }, [messages, typing, hasMoreHistory, looseDeliveries]);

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
  }, [scrollRef, showToast, threadRows]);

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

    if (item.kind === 'office-message') {
      const delivery = item.delivery;
      const ready = delivery.state === 'ready';
      const text = ready
        ? '文件已经做好了。'
        : `${delivery.stateLabel}${delivery.message ? `：${delivery.message}` : ''}`;
      return (
        <View testID={`chat:office-message:${delivery.taskId}`} style={styles.officeMessageRow}>
          <View style={[styles.officeMessageBubble, { backgroundColor: glass.bubble }]}>
            <Text style={[styles.officeMessageText, { color: colors.ink }]}>{text}</Text>
          </View>
          {ready ? (
            <OfficeDeliveryCard
              delivery={delivery}
              officeSource={officeSource as V9OfficeSource}
              onToast={showToast}
              onRefreshed={refreshOfficeDeliveries}
              variant="message"
            />
          ) : null}
        </View>
      );
    }

    if (item.kind === 'office-deliveries') {
      if (looseDeliveries.length === 0) return null;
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
          {looseDeliveries.map((delivery) => (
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
        onConfirmPending={(id) => resolvePending(id, 'confirm')}
        onRejectPending={(id) => resolvePending(id, 'reject')}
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

  return (
    <Fragment>
      <View style={styles.threadTarget}>
        <FlatList
        ref={scrollRef}
        testID="chat:thread"
        style={[styles.threadList, desktop && styles.threadListDesktop, !revealed && styles.threadHidden]}
        contentContainerStyle={[
          styles.threadContent,
          desktop && styles.threadContentDesktop,
          { paddingTop: desktop ? 168 : paddingTop },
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
          const next = event.nativeEvent.contentOffset.y > 80;
          if (next === showScrollBottomRef.current) return;
          showScrollBottomRef.current = next;
          setShowScrollBottom(next);
        }}
        onEndReached={() => {
          // 反向列表的"末尾"就是视觉顶部：滚到那里自动取更早一页。
          if (!revealed) return;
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
      {!revealed && (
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
    </Fragment>
  );
}
