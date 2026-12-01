// 蓝鸟 v7 新壳（原型 bluebird-home-v7 的 RN 组装层）：
// UiStateProvider（全局状态/Toast/主题扩散/壁纸）→ 双 pane 轨道（主页/聊天横滑）
// + 底部悬浮导航（黑 pill 高亮滑移）+ 设置弹层。
// 进入默认落在聊天页（原型 openRecent：进入即回到最近一次对话）。

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Animated,
  Easing,
  Keyboard,
  KeyboardAvoidingView,
  Pressable,
  useWindowDimensions,
  View,
} from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { StatusBar } from 'expo-status-bar';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { V7_SHADOWS } from './ui-theme';
import type { ViewId } from '../data/ui-contract';
import { UiStateProvider, useUi } from './ui-state';
import { ChatScreen } from './ChatScreen';
import { TasksScreen } from './TasksScreen';
import { V9SettingsScreen } from './V9SettingsScreen';
import { WorkspaceFilesScreen } from './WorkspaceFilesScreen';

// 真实聊天链路：复用旧壳的全套 hooks（v7 壳只换皮不换逻辑）
import { DEFAULT_SESSION_ID } from '../lib/constants';
import type { Message } from '../lib/types';
import { usePresence } from '../lib/presence';
import { useChatSession } from '../hooks/useChatSession';
import { useSessionList } from '../hooks/useSessionList';
import { useSessionActions } from '../hooks/useSessionActions';
import { useModelSelection } from '../hooks/useModelSelection';
import { useStreamingPreference } from '../hooks/useStreamingPreference';
import { useAttachments } from '../hooks/useAttachments';
import { useBotResultStream } from '../hooks/useBotResultStream';
import { NavIcon } from '../components/V7Icons';

const VIEW_ORDER: ViewId[] = ['chat', 'tasks', 'files', 'settings'];

// ---- 底部导航单键：无文字、白底黑图标，选中态只加深图标 ----
function NavTab(props: {
  icon: 'chat' | 'tasks' | 'files' | 'settings';
  label: string;
  onPress: () => void;
  active: boolean;
}) {
  return (
    <Pressable
      onPress={props.onPress}
      testID={`nav-tab-${props.icon}`}
      accessibilityRole="button"
      accessibilityLabel={props.label}
      accessibilityState={{ selected: props.active }}
      style={{
        flex: 1,
        height: 36,
        alignItems: 'center',
        justifyContent: 'center',
      }}
    >
      <NavIcon
        kind={props.icon}
        color={props.active ? '#151715' : 'rgba(21,23,21,0.45)'}
      />
    </Pressable>
  );
}

function InnerShell() {
  const ui = useUi();
  const { width } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const settingsReturnView = useRef<ViewId>(ui.view === 'settings' ? 'chat' : ui.view);
  const [settingsInitialSection, setSettingsInitialSection] = useState<'main' | 'profile'>('main');
  const setScreenView = (view: ViewId) => {
    if (view === 'settings' && ui.view !== 'settings') settingsReturnView.current = ui.view;
    ui.setView(view);
  };
  const openSettings = (section: 'main' | 'profile' = 'main') => {
    setSettingsInitialSection(section);
    setScreenView('settings');
  };

  // 键盘可见时收起底部导航：导航是悬浮层，不收起会被 KAV 顶到输入条上方挤占空间。
  const [keyboardVisible, setKeyboardVisible] = useState(false);
  // 弹层（聊天/主页）打开时也收起导航：弹层在 pane 内，层级盖不过壳层导航，
  // 否则弹层底部会被导航压住。
  const [sheetOpen, setSheetOpen] = useState(false);
  useEffect(() => {
    const show = Keyboard.addListener('keyboardDidShow', () => setKeyboardVisible(true));
    const hide = Keyboard.addListener('keyboardDidHide', () => setKeyboardVisible(false));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);

  // ---- 真实聊天链路（与旧壳 App.tsx 同款组合）----
  const [currentSessionId, setCurrentSessionId] = useState<string>(DEFAULT_SESSION_ID);
  const { streamingEnabled } = useStreamingPreference();
  const {
    selectedModel,
    selectedModelLabel,
    providers: modelProviders,
    loading: modelLoading,
    error: modelError,
    setDefaultModel,
    refreshModelSelection,
  } = useModelSelection();
  const { reportInteraction } = usePresence(currentSessionId);
  const sessionList = useSessionList();
  // 附件通道：加号面板的「图片」走相册 → 上传 → 待发送预览（文件暂无后端能力）
  const attachments = useAttachments({ onUploadStart: () => {} });
  const chat = useChatSession({
    sessionId: currentSessionId,
    streamingEnabled,
    selectedModel,
    reportInteraction,
    // v7 输入框草稿由 ChatScreen 本地持有；这里只接附件通道
    draft: '',
    pendingAttachments: attachments.pendingAttachments,
    onDraftConsumed: () => {},
    onAttachmentsConsumed: attachments.clearAttachments,
    onMenuCloseRequest: () => {},
  });
  const actions = useSessionActions({
    chat,
    sessionList,
    currentSessionId,
    setCurrentSessionId,
    // 主页选中会话 / 新建聊天成功后，轨道切到聊天页（旧壳等价于 setTab('chat')）
    onEnterChat: () => setScreenView('chat'),
  });

  // ---- 收藏 / 本机隐藏（与旧壳同键名同语义：bluebird.favoriteMessages）----
  const [favoriteIds, setFavoriteIds] = useState<Set<string>>(new Set());
  const [hiddenMessageIds, setHiddenMessageIds] = useState<Set<string>>(new Set());
  useEffect(() => {
    let cancelled = false;
    AsyncStorage.getItem('bluebird.favoriteMessages')
      .then(raw => {
        if (cancelled || !raw) return;
        const ids = JSON.parse(raw);
        if (Array.isArray(ids)) setFavoriteIds(new Set(ids.filter(Boolean)));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const toggleFavorite = (message: Message) => {
    setFavoriteIds(prev => {
      const next = new Set(prev);
      if (next.has(message.id)) next.delete(message.id);
      else next.add(message.id);
      void AsyncStorage.setItem(
        'bluebird.favoriteMessages',
        JSON.stringify([...next])
      ).catch(() => {});
      return next;
    });
  };

  // 隐藏单条 AI 回复：服务端无此接口，只在本机视图过滤（旧壳同款文案）
  const hideMessage = (message: Message) => {
    const key = `${currentSessionId}:${message.id}`;
    setHiddenMessageIds(prev => new Set(prev).add(key));
    Alert.alert(
      '已从本机视图隐藏',
      '服务端尚未提供删除单条 AI 回复的接口；刷新或重新进入会话后可能恢复显示。'
    );
  };

  // Memory Bot 结果回传 SSE：结果写入当前会话（与旧壳 App.tsx 同款接线）
  useBotResultStream({
    sessionId: currentSessionId,
    onResult: result => {
      if (result.message) {
        chat.receiveExternalMessage(result.sessionId, result.message);
      }
    },
    onDeliveryFailed: (taskId, errorCode) => {
      Alert.alert(
        'Memory Bot 结果回传失败',
        errorCode
          ? `任务结果未能写入当前会话（${errorCode}）。可在主页查看任务状态。`
          : '任务结果未能写入当前会话。'
      );
    },
    onError: message => {
      Alert.alert('Memory Bot 结果流中断', `${message}。可切换会话或刷新后重试。`);
    },
  });

  // 本机隐藏过滤（收藏不过滤，只显示 ★ 标记）
  const visibleMessages = useMemo(
    () =>
      chat.messages.filter(
        m => !hiddenMessageIds.has(`${currentSessionId}:${m.id}`)
      ),
    [chat.messages, currentSessionId, hiddenMessageIds]
  );

  // 启动引导：回到最近一次有内容的对话（会话列表按服务端 updatedAt 倒序）。
  // 没有有内容会话时复用空白草稿，再没有才新建；失败回退默认会话。
  const [bootstrapped, setBootstrapped] = useState(false);
  useEffect(() => {
    let cancelled = false;
    const bootstrap = async () => {
      try {
        const sessions = await sessionList.refresh();
        if (cancelled) return;
        const recent = sessions?.find(item => item.messageCount > 0);
        if (recent) {
          const result = await chat.loadHistory(recent.id, { keepLoading: true });
          if (cancelled) return;
          if (result.ok && !result.stale) {
            setCurrentSessionId(recent.id);
            chat.markHistoryLoaded();
            return;
          }
          chat.markHistoryLoaded();
        }
        const draftSession = sessions?.find(item => item.messageCount === 0);
        if (draftSession) {
          setCurrentSessionId(draftSession.id);
          chat.resetMessages();
          chat.markHistoryLoaded();
          return;
        }
        const created = await actions.createNewChat({ force: true, silent: true });
        if (cancelled) return;
        chat.markHistoryLoaded();
        if (!created) {
          setCurrentSessionId(DEFAULT_SESSION_ID);
          chat.resetMessages();
        }
      } finally {
        // 引导结束前不允许主页刷新抢请求闸门（会顶掉 bootstrap 的 refresh）
        if (!cancelled) setBootstrapped(true);
      }
    };
    void bootstrap();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 启动并行项：情绪状态读取（顶栏 Emoji 一致性）。模型选择刷新由
  // useModelSelection 内部的挂载 effect 自带（旧壳顶层不重复调，避免双请求）。
  useEffect(() => {
    void chat.loadEmotion();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 回到聊天页时刷新会话列表：历史抽屉使用服务端最新标题与时间。
  useEffect(() => {
    if (bootstrapped && ui.view === 'chat') void sessionList.refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bootstrapped, ui.view]);

  // 四页横向轨道：聊天常驻，任务/文件/设置不卸载自身状态。
  const activeIndex = Math.max(0, VIEW_ORDER.indexOf(ui.view));
  const [trackX] = useState(() => new Animated.Value(-activeIndex * width));
  useEffect(() => {
    trackX.stopAnimation();
    if (ui.pageTransition === 'default') {
      trackX.setValue(-activeIndex * width);
      return;
    }
    Animated.timing(trackX, {
      toValue: -activeIndex * width,
      duration: 260,
      easing: Easing.bezier(0.2, 0.8, 0.2, 1),
      useNativeDriver: true,
    }).start();
  }, [activeIndex, ui.pageTransition, width, trackX]);

  const selectSession = (sessionId: string) => {
    if (actions.busy) {
      ui.toast('正在回复中，请稍后再试');
      return;
    }
    void actions.selectSession(sessionId);
  };

  const createNewChat = () => {
    if (actions.busy) {
      ui.toast('正在回复中，请稍后再试');
      return;
    }
    void actions.createNewChat();
  };

  return (
    <KeyboardAvoidingView style={{ flex: 1 }}>
      <StatusBar style={ui.isDark ? 'light' : 'dark'} />
      <View style={{ flex: 1, overflow: 'hidden' }}>
        <Animated.View
          style={{
            flex: 1,
            flexDirection: 'row',
            width: width * VIEW_ORDER.length,
            transform: [{ translateX: trackX }],
          }}
        >
          <View
            style={{ width }}
            aria-hidden={ui.view !== 'chat' ? true : undefined}
            accessibilityElementsHidden={ui.view !== 'chat' ? true : undefined}
            importantForAccessibility={ui.view === 'chat' ? 'auto' : 'no-hide-descendants'}
            pointerEvents={ui.view === 'chat' ? 'auto' : 'none'}
          >
            <ChatScreen
              chat={{ ...chat, messages: visibleMessages }}
              sessionId={currentSessionId}
              sessions={sessionList.sessions}
              currentSessionId={currentSessionId}
              loadingSessions={sessionList.loading}
              sessionsError={sessionList.error}
              onSelectSession={selectSession}
              onDeleteSession={id => void actions.deleteSession(id)}
              onNewChat={createNewChat}
              onOpenProfile={() => openSettings('profile')}
              modelLabel={selectedModelLabel}
              models={modelProviders}
              currentModel={selectedModel}
              modelLoading={modelLoading}
              modelError={modelError}
              onSelectModel={async (providerId, modelId) => {
                const ok = await setDefaultModel(providerId, modelId);
                ui.toast(ok ? '已切换默认模型' : '切换失败，请稍后再试');
                return ok;
              }}
              attachments={attachments}
              onSendSticker={attachment => {
                void chat.sendMessage(undefined, undefined, {
                  attachments: [attachment],
                  overrideText: '',
                });
              }}
              isFavorite={m => favoriteIds.has(m.id)}
              onToggleFavorite={toggleFavorite}
              onHideMessage={hideMessage}
              onSheetOpenChange={setSheetOpen}
            />
          </View>

          <View
            style={{ width }}
            aria-hidden={ui.view !== 'tasks' ? true : undefined}
            accessibilityElementsHidden={ui.view !== 'tasks' ? true : undefined}
            importantForAccessibility={ui.view === 'tasks' ? 'auto' : 'no-hide-descendants'}
            pointerEvents={ui.view === 'tasks' ? 'auto' : 'none'}
          >
            <TasksScreen visible={ui.view === 'tasks'} onSheetOpenChange={setSheetOpen} />
          </View>

          <View
            style={{ width }}
            aria-hidden={ui.view !== 'files' ? true : undefined}
            accessibilityElementsHidden={ui.view !== 'files' ? true : undefined}
            importantForAccessibility={ui.view === 'files' ? 'auto' : 'no-hide-descendants'}
            pointerEvents={ui.view === 'files' ? 'auto' : 'none'}
          >
            <WorkspaceFilesScreen visible={ui.view === 'files'} />
          </View>

          <View
            style={{ width }}
            aria-hidden={ui.view !== 'settings' ? true : undefined}
            accessibilityElementsHidden={ui.view !== 'settings' ? true : undefined}
            importantForAccessibility={ui.view === 'settings' ? 'auto' : 'no-hide-descendants'}
            pointerEvents={ui.view === 'settings' ? 'auto' : 'none'}
          >
            <V9SettingsScreen
              visible={ui.view === 'settings'}
              initialSection={settingsInitialSection}
              onClose={() => {
                const back = settingsReturnView.current;
                setScreenView(back === 'settings' ? 'chat' : back);
              }}
              models={modelProviders}
              currentModel={selectedModel}
              onSelectModel={async (providerId, modelId) => {
                const ok = await setDefaultModel(providerId, modelId);
                ui.toast(ok ? '已切换默认模型' : '切换失败，请稍后再试');
                return ok;
              }}
              onDefaultsChanged={() => void refreshModelSelection()}
            />
          </View>
        </Animated.View>

      {/* 底部悬浮导航：无文字白底黑图标，键盘/弹层打开时收起 */}
      {!keyboardVisible && !sheetOpen && (
        <View
          pointerEvents="box-none"
          style={{
            position: 'absolute',
            left: 18,
            right: 18,
            bottom: insets.bottom + 14,
            height: 49,
            zIndex: 21,
          }}
        >
          <View
            style={{
              flex: 1,
              borderRadius: 999,
              backgroundColor: '#ffffff',
              flexDirection: 'row',
              paddingHorizontal: 6,
              overflow: 'hidden',
              ...V7_SHADOWS.card,
            }}
          >
            <NavTab icon="chat" label="对话" active={ui.view === 'chat'} onPress={() => setScreenView('chat')} />
            <NavTab icon="tasks" label="任务" active={ui.view === 'tasks'} onPress={() => setScreenView('tasks')} />
            <NavTab icon="files" label="文件" active={ui.view === 'files'} onPress={() => setScreenView('files')} />
            <NavTab icon="settings" label="设置" active={ui.view === 'settings'} onPress={() => openSettings('main')} />
          </View>
        </View>
      )}
      </View>
    </KeyboardAvoidingView>
  );
}

export function BluebirdApp() {
  return (
    <UiStateProvider>
      <InnerShell />
    </UiStateProvider>
  );
}
