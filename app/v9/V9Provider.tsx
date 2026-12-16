import React, {
  type Dispatch,
  type SetStateAction,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Animated, Easing, Keyboard, Platform, useColorScheme } from 'react-native';

import { V9_MAIN_PAGE_IDS, type V9MainPageId } from './navigation';
import { V9_INITIAL_MESSAGES, type V9ChatMessage } from './data/chat-mock';
import type { V9SettingsSection } from './data/settings-mock';
import {
  V9_DURATIONS,
  V9_FONT_SCALES,
  getV9Accent,
  getV9Colors,
  type V9AccentId,
  type V9Colors,
  type V9FontSize,
  type V9PageTransitionMode,
  type V9ThemeMode,
  type V9ThemePreference,
  type V9WallpaperId,
} from './theme';

/**
 * 桌面左栏发出的聊天指令：新建对话 / 打开指定会话。
 * ChatScreen 只在桌面布局下消费；nonce 用来区分两次相同内容的请求。
 */
export interface V9DesktopAction {
  kind: 'new' | 'open';
  sessionId?: string;
  nonce: number;
}

export interface V9UiSnapshot {
  view: V9MainPageId;
  themePreference: V9ThemePreference;
  accent: V9AccentId;
  fontSize: V9FontSize;
  wallpaper: V9WallpaperId;
  customWallpaperUri: string | null;
  /** 用户选中的人格头像；null 时各页面显示占位图标。 */
  avatarUri: string | null;
  pageTransition: V9PageTransitionMode;
  transitionFrom: V9MainPageId | null;
  transitionDirection: 'next' | 'prev' | null;
  keyboardOpen: boolean;
  /** 真机键盘真实高度；web 始终 0（web 用假键盘）。 */
  keyboardHeight: number;
  overlayOpen: boolean;
  historyDrawerOpen: boolean;
  profileFromChat: boolean;
  /** 打开设置页时要落到的分区；null 表示按默认分区。 */
  settingsSection: V9SettingsSection | null;
  toast: string | null;
  desktopAction: V9DesktopAction | null;
}

export interface V9UiStore extends V9UiSnapshot {
  resolvedTheme: V9ThemeMode;
  colors: V9Colors;
  accentValue: string;
  fontScale: number;
  setView: (view: V9MainPageId) => void;
  setThemePreference: (theme: V9ThemePreference) => void;
  setAccent: (accent: V9AccentId) => void;
  setFontSize: (fontSize: V9FontSize) => void;
  setAvatarUri: (uri: string | null) => void;
  setPageTransition: (transition: V9PageTransitionMode) => void;
  finishTransition: () => void;
  setKeyboardOpen: (open: boolean) => void;
  setOverlayOpen: (open: boolean) => void;
  setHistoryDrawerOpen: (open: boolean) => void;
  setProfileFromChat: (fromChat: boolean) => void;
  /** 打开设置页；传入分区可直接落到外观等子页（桌面用户菜单用）。 */
  openSettings: (section?: V9SettingsSection) => void;
  historyDrawerProgress: Animated.Value;
  showToast: (message: string) => void;
  hideToast: () => void;
  /** 聊天消息全局保留，切换页面后语音气泡/文字状态不丢失。 */
  chatMessages: V9ChatMessage[];
  setChatMessages: Dispatch<SetStateAction<V9ChatMessage[]>>;
  /** 已加载过的会话 ID，避免页面切换回聊天时重复拉取空历史。 */
  loadedSessionId: string | null;
  setLoadedSessionId: Dispatch<SetStateAction<string | null>>;
  /** 对话框里选中的请求级模型；null 表示跟随服务端默认模型。 */
  chatModel: { providerId?: string; modelId: string } | null;
  setChatModel: Dispatch<SetStateAction<{ providerId?: string; modelId: string } | null>>;
  /** 桌面左栏 → 聊天页的单向指令（新建/打开会话）。 */
  requestDesktopAction: (action: { kind: 'new' | 'open'; sessionId?: string }) => void;
  consumeDesktopAction: () => void;
}

const INITIAL_STATE: V9UiSnapshot = {
  view: 'chat',
  themePreference: 'light',
  accent: 'black',
  fontSize: 'standard',
  // 壁纸不再可切换：深浅模式各自使用原生壁纸（default 按主题自动换深/浅变体）。
  wallpaper: 'default',
  customWallpaperUri: null,
  avatarUri: null,
  pageTransition: 'default',
  transitionFrom: null,
  transitionDirection: null,
  keyboardOpen: false,
  keyboardHeight: 0,
  overlayOpen: false,
  historyDrawerOpen: false,
  profileFromChat: false,
  settingsSection: null,
  toast: null,
  desktopAction: null,
};

const V9UiContext = createContext<V9UiStore | null>(null);

export function useV9(): V9UiStore {
  const value = useContext(V9UiContext);
  if (!value) throw new Error('useV9 必须在 <V9Provider> 内使用');
  return value;
}

export function V9Provider({
  children,
  initialState,
  initialMessages,
}: {
  children: React.ReactNode;
  initialState?: Partial<V9UiSnapshot>;
  /**
   * 首帧聊天列表。接入真实数据源时传空数组：
   * 否则首帧会闪一下模板演示对话，等历史加载完才被替换。
   */
  initialMessages?: V9ChatMessage[];
}) {
  const [state, setState] = useState<V9UiSnapshot>({ ...INITIAL_STATE, ...initialState });
  const colorScheme = useColorScheme();
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [historyDrawerProgress] = useState(() => new Animated.Value(0));
  const [chatMessages, setChatMessages] = useState<V9ChatMessage[]>(
    initialMessages ?? V9_INITIAL_MESSAGES
  );
  const [loadedSessionId, setLoadedSessionId] = useState<string | null>(null);
  // 模型选择放在 provider 里：切到设置/文件页再回聊天时选择不丢。
  const [chatModel, setChatModel] = useState<{ providerId?: string; modelId: string } | null>(null);
  const historyDrawerAnimation = useRef<Animated.CompositeAnimation | null>(null);

  const hideToast = useCallback(() => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = null;
    setState((previous) => ({ ...previous, toast: null }));
  }, []);

  const showToast = useCallback((message: string) => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    setState((previous) => ({ ...previous, toast: message }));
    toastTimer.current = setTimeout(() => {
      toastTimer.current = null;
      setState((previous) => ({ ...previous, toast: null }));
    }, V9_DURATIONS.toast);
  }, []);

  useEffect(() => () => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    historyDrawerAnimation.current?.stop();
  }, []);

  // 真机：用系统键盘事件驱动高度和开关，避免 focus/blur 猜状态导致收不回。
  // web 不动——那边用 TextInput focus/blur + 假键盘。
  useEffect(() => {
    if (Platform.OS === 'web') return;
    const show = Keyboard.addListener('keyboardDidShow', (event) => {
      const height = event.endCoordinates.height;
      setState((previous) => ({ ...previous, keyboardOpen: true, keyboardHeight: height }));
    });
    const hide = Keyboard.addListener('keyboardDidHide', () => {
      setState((previous) => ({ ...previous, keyboardOpen: false, keyboardHeight: 0 }));
    });
    return () => { show.remove(); hide.remove(); };
  }, []);

  const setView = useCallback((view: V9MainPageId) => {
    setState((previous) => {
      if (previous.view === view) return previous;
      if (previous.historyDrawerOpen) {
        historyDrawerAnimation.current?.stop();
        historyDrawerProgress.setValue(0);
      }
      const slide = previous.pageTransition === 'slide';
      return {
        ...previous,
        view,
        keyboardOpen: false,
        overlayOpen: false,
        historyDrawerOpen: false,
        // 离开设置页时清掉"从聊天头像进入"的标记，避免下次进设置串页。
        profileFromChat: view === 'settings' ? previous.profileFromChat : false,
        // 直接切页时不保留上一次的定向分区，设置页回到默认入口。
        settingsSection: null,
        transitionFrom: slide ? previous.view : null,
        transitionDirection: slide
          ? V9_MAIN_PAGE_IDS.indexOf(view) > V9_MAIN_PAGE_IDS.indexOf(previous.view)
            ? 'next'
            : 'prev'
          : null,
      };
    });
  }, [historyDrawerProgress]);

  // 打开设置并定向分区：先走 setView 的转场/清理逻辑，再写入目标分区
  // （setView 会清空 settingsSection，所以顺序不能反）。
  const openSettings = useCallback((section: V9SettingsSection = 'account') => {
    setView('settings');
    setState((previous) => ({ ...previous, settingsSection: section }));
  }, [setView]);

  const finishTransition = useCallback(() => {
    setState((previous) => ({
      ...previous,
      transitionFrom: null,
      transitionDirection: null,
    }));
  }, []);

  const setThemePreference = useCallback((themePreference: V9ThemePreference) => {
    setState((previous) => ({ ...previous, themePreference }));
  }, []);

  const setAccent = useCallback((accent: V9AccentId) => {
    setState((previous) => ({ ...previous, accent }));
  }, []);

  const setFontSize = useCallback((fontSize: V9FontSize) => {
    setState((previous) => ({ ...previous, fontSize }));
  }, []);

  const setAvatarUri = useCallback((uri: string | null) => {
    setState((previous) => ({ ...previous, avatarUri: uri }));
  }, []);

  const setPageTransition = useCallback((pageTransition: V9PageTransitionMode) => {
    setState((previous) => ({ ...previous, pageTransition }));
  }, []);

  const setKeyboardOpen = useCallback((keyboardOpen: boolean) => {
    setState((previous) => ({ ...previous, keyboardOpen }));
  }, []);

  const setOverlayOpen = useCallback((overlayOpen: boolean) => {
    setState((previous) => ({ ...previous, overlayOpen }));
  }, []);

  const setProfileFromChat = useCallback((profileFromChat: boolean) => {
    setState((previous) => ({ ...previous, profileFromChat }));
  }, []);

  const setHistoryDrawerOpen = useCallback((historyDrawerOpen: boolean) => {
    historyDrawerAnimation.current?.stop();
    const animation = Animated.timing(historyDrawerProgress, {
      toValue: historyDrawerOpen ? 1 : 0,
      duration: V9_DURATIONS.drawer,
      easing: Easing.bezier(0.2, 0.8, 0.2, 1),
      useNativeDriver: Platform.OS !== 'web',
    });
    historyDrawerAnimation.current = animation;
    if (historyDrawerOpen) setState((previous) => ({ ...previous, historyDrawerOpen: true }));
    animation.start(({ finished }) => {
      if (!finished) return;
      historyDrawerAnimation.current = null;
      if (!historyDrawerOpen) setState((previous) => ({ ...previous, historyDrawerOpen: false }));
    });
  }, [historyDrawerProgress]);

  // 桌面左栏的指令队列：只保留最后一条，nonce 自增保证重复点同一会话也会触发。
  const desktopActionNonce = useRef(0);
  const requestDesktopAction = useCallback((action: { kind: 'new' | 'open'; sessionId?: string }) => {
    desktopActionNonce.current += 1;
    setState((previous) => ({
      ...previous,
      desktopAction: { ...action, nonce: desktopActionNonce.current },
    }));
  }, []);

  const consumeDesktopAction = useCallback(() => {
    setState((previous) => (previous.desktopAction ? { ...previous, desktopAction: null } : previous));
  }, []);

  const store = useMemo<V9UiStore>(() => {
    const resolvedTheme: V9ThemeMode =
      state.themePreference === 'system'
        ? colorScheme === 'dark'
          ? 'dark'
          : 'light'
        : state.themePreference;

    return {
      ...state,
      resolvedTheme,
      colors: getV9Colors(resolvedTheme),
      accentValue: getV9Accent(state.accent).value,
      fontScale: V9_FONT_SCALES[state.fontSize],
      setView,
      setThemePreference,
      setAccent,
      setFontSize,
      setAvatarUri,
      setPageTransition,
      finishTransition,
      setKeyboardOpen,
      setOverlayOpen,
      setHistoryDrawerOpen,
      setProfileFromChat,
      openSettings,
      historyDrawerProgress,
      showToast,
      hideToast,
      chatMessages,
      setChatMessages,
      loadedSessionId,
      setLoadedSessionId,
      chatModel,
      setChatModel,
      requestDesktopAction,
      consumeDesktopAction,
    };
  }, [
    chatMessages,
    colorScheme,
    chatModel,
    loadedSessionId,
    finishTransition,
    hideToast,
    historyDrawerProgress,
    setAccent,
    setAvatarUri,
    setFontSize,
    setKeyboardOpen,
    setOverlayOpen,
    setHistoryDrawerOpen,
    setProfileFromChat,
    openSettings,
    setPageTransition,
    setThemePreference,
    setView,
    showToast,
    state,
    requestDesktopAction,
    consumeDesktopAction,
  ]);

  return <V9UiContext.Provider value={store}>{children}</V9UiContext.Provider>;
}
