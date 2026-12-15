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
import { OfficePageReader } from './components/office/OfficePageReader';
import { OfficeWorkbookReader } from './components/office/OfficeWorkbookReader';
import type { V9OfficeReaderOpenOptions, V9OfficeReaderRequest } from './backend/types';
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
  toast: string | null;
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
  setWallpaper: (wallpaper: V9WallpaperId, customWallpaperUri?: string) => void;
  setAvatarUri: (uri: string | null) => void;
  setPageTransition: (transition: V9PageTransitionMode) => void;
  finishTransition: () => void;
  setKeyboardOpen: (open: boolean) => void;
  setOverlayOpen: (open: boolean) => void;
  setHistoryDrawerOpen: (open: boolean) => void;
  setProfileFromChat: (fromChat: boolean) => void;
  historyDrawerProgress: Animated.Value;
  showToast: (message: string) => void;
  hideToast: () => void;
  /** 聊天消息全局保留，切换页面后语音气泡/文字状态不丢失。 */
  chatMessages: V9ChatMessage[];
  setChatMessages: Dispatch<SetStateAction<V9ChatMessage[]>>;
  /** 已加载过的会话 ID，避免页面切换回聊天时重复拉取空历史。 */
  loadedSessionId: string | null;
  setLoadedSessionId: Dispatch<SetStateAction<string | null>>;
  /** 阶段 6B+3：全应用唯一的文档分页阅读器（卡片只传身份与动作，不各自挂载）。 */
  officeReader: V9OfficeReaderRequest | null;
  openOfficeReader: (options: V9OfficeReaderOpenOptions) => void;
  closeOfficeReader: () => void;
}

const INITIAL_STATE: V9UiSnapshot = {
  view: 'chat',
  themePreference: 'light',
  accent: 'black',
  fontSize: 'standard',
  wallpaper: 'light',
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
  toast: null,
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
  const historyDrawerAnimation = useRef<Animated.CompositeAnimation | null>(null);
  const [officeReader, setOfficeReader] = useState<V9OfficeReaderRequest | null>(null);
  const officeReaderOpenId = useRef(0);
  const officeReaderReturnFocus = useRef<{ focus?: () => void; isConnected?: boolean } | null>(null);
  const officeReaderReturnScroll = useRef<{ x: number; y: number } | null>(null);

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

  const openOfficeReader = useCallback((options: V9OfficeReaderOpenOptions) => {
    if (typeof document !== 'undefined') {
      const active = document.activeElement as unknown as {
        focus?: () => void;
        isConnected?: boolean;
        tagName?: string;
      } | null;
      if (active && active.tagName !== 'BODY' && active.tagName !== 'HTML' && typeof active.focus === 'function') {
        officeReaderReturnFocus.current = active;
      } else {
        officeReaderReturnFocus.current = null;
      }
    } else {
      officeReaderReturnFocus.current = null;
    }
    // 离开阅读器时恢复原页面滚动位置（底层页面未卸载，记录后幂等恢复）。
    if (typeof window !== 'undefined') {
      const win = window as unknown as { scrollX?: number; scrollY?: number };
      officeReaderReturnScroll.current = {
        x: typeof win.scrollX === 'number' ? win.scrollX : 0,
        y: typeof win.scrollY === 'number' ? win.scrollY : 0,
      };
    } else {
      officeReaderReturnScroll.current = null;
    }
    officeReaderOpenId.current += 1;
    setOfficeReader({ ...options, openId: officeReaderOpenId.current });
  }, []);

  const closeOfficeReader = useCallback(() => {
    const target = officeReaderReturnFocus.current;
    const scroll = officeReaderReturnScroll.current;
    officeReaderReturnFocus.current = null;
    officeReaderReturnScroll.current = null;
    setOfficeReader(null);
    if (target && typeof target.focus === 'function' && target.isConnected !== false) {
      try {
        target.focus();
      } catch {
        /* ignore */
      }
    }
    if (scroll && typeof window !== 'undefined') {
      try {
        const win = window as unknown as { scrollTo?: (x: number, y: number) => void };
        if (typeof win.scrollTo === 'function') win.scrollTo(scroll.x, scroll.y);
      } catch {
        /* ignore */
      }
    }
  }, []);

  const setView = useCallback((view: V9MainPageId) => {
    closeOfficeReader();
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
        transitionFrom: slide ? previous.view : null,
        transitionDirection: slide
          ? V9_MAIN_PAGE_IDS.indexOf(view) > V9_MAIN_PAGE_IDS.indexOf(previous.view)
            ? 'next'
            : 'prev'
          : null,
      };
    });
  }, [closeOfficeReader, historyDrawerProgress]);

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

  const setWallpaper = useCallback((wallpaper: V9WallpaperId, customWallpaperUri?: string) => {
    setState((previous) => ({
      ...previous,
      wallpaper,
      customWallpaperUri: customWallpaperUri ?? previous.customWallpaperUri,
    }));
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
      setWallpaper,
      setAvatarUri,
      setPageTransition,
      finishTransition,
      setKeyboardOpen,
      setOverlayOpen,
      setHistoryDrawerOpen,
      setProfileFromChat,
      historyDrawerProgress,
      showToast,
      hideToast,
      chatMessages,
      setChatMessages,
      loadedSessionId,
      setLoadedSessionId,
      officeReader,
      openOfficeReader,
      closeOfficeReader,
    };
  }, [
    chatMessages,
    colorScheme,
    loadedSessionId,
    finishTransition,
    officeReader,
    openOfficeReader,
    closeOfficeReader,
    hideToast,
    historyDrawerProgress,
    setAccent,
    setAvatarUri,
    setFontSize,
    setKeyboardOpen,
    setOverlayOpen,
    setHistoryDrawerOpen,
    setProfileFromChat,
    setPageTransition,
    setThemePreference,
    setView,
    setWallpaper,
    showToast,
    state,
  ]);

  return (
    <V9UiContext.Provider value={store}>
      {children}
      {officeReader ? (
        (officeReader.readerKind ??
          (officeReader.summary?.kind === 'workbook' || officeReader.file.format === 'xlsx'
            ? 'workbook'
            : 'page')) === 'workbook' ? (
          <OfficeWorkbookReader
            key={officeReader.openId}
            request={officeReader}
            colors={store.colors}
            resolvedTheme={store.resolvedTheme}
            onClose={closeOfficeReader}
            onToast={showToast}
          />
        ) : (
          <OfficePageReader
            key={officeReader.openId}
            request={officeReader}
            colors={store.colors}
            resolvedTheme={store.resolvedTheme}
            onClose={closeOfficeReader}
            onToast={showToast}
          />
        )
      ) : null}
    </V9UiContext.Provider>
  );
}
