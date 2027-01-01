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
import type { V9SettingsSection } from './data/settings-mock';
import {
  collapseDocumentPreview,
  invalidateDocumentPreview,
  requestDocumentPreview,
} from './desktop/document-preview-bus';
import { isV9DesktopLayout } from './desktop/detect';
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
import {
  clearAvatarImage,
  persistAvatarImage,
  restoreAvatarImage,
} from './avatar-storage';
import { persistThemePreference, restoreThemePreference } from './theme-preference-storage';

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
  setAvatarUri: (uri: string | null) => Promise<void>;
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
  /** 阶段 6B+3：全应用唯一的文档分页阅读器（卡片只传身份与动作，不各自挂载）。 */
  officeReader: V9OfficeReaderRequest | null;
  openOfficeReader: (options: V9OfficeReaderOpenOptions) => void;
  /** 用户折叠：桌面保留最近文件供右上角重开，移动端直接关闭。 */
  closeOfficeReader: () => void;
  /** 上下文失效：会话/任务详情/视图/数据源/授权/宿主变化，清空重开历史。 */
  invalidateOfficeReader: () => void;
  /** 对话框里选中的请求级模型；null 表示跟随服务端默认模型。 */
  chatModel: { providerId?: string; modelId: string } | null;
  setChatModel: Dispatch<SetStateAction<{ providerId?: string; modelId: string } | null>>;
  /**
   * 用户是否亲手选过模型。
   * false 时聊天跟随服务端默认模型：设置里保存新默认后自动切过去；
   * true 时保留用户显式选择，不被默认变更覆盖。
   */
  chatModelPinned: boolean;
  setChatModelPinned: Dispatch<SetStateAction<boolean>>;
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
  // 桌面默认深色；未显式指定的主题偏好可在挂载后由本机存储恢复。
  const [state, setState] = useState<V9UiSnapshot>(() => ({
    ...INITIAL_STATE,
    ...(isV9DesktopLayout() ? { themePreference: 'dark' } : {}),
    ...initialState,
  }));
  const avatarMutationRevision = useRef(0);
  const avatarWriteQueue = useRef<Promise<void>>(Promise.resolve());
  const hasExplicitInitialAvatar = useRef(initialState?.avatarUri !== undefined);
  const themePreferenceMutationRevision = useRef(0);
  const themePreferenceWriteQueue = useRef<Promise<void>>(Promise.resolve());
  const hasExplicitInitialThemePreference = useRef(initialState?.themePreference !== undefined);
  useEffect(() => {
    if (hasExplicitInitialAvatar.current) return;
    let active = true;
    const revision = avatarMutationRevision.current;
    void restoreAvatarImage().then((avatarUri) => {
      if (!active || !avatarUri || revision !== avatarMutationRevision.current) return;
      setState((previous) => previous.avatarUri === avatarUri
        ? previous
        : { ...previous, avatarUri });
    }).catch(() => undefined);
    return () => { active = false; };
  }, []);
  useEffect(() => {
    if (hasExplicitInitialThemePreference.current) return;
    let active = true;
    const revision = themePreferenceMutationRevision.current;
    void restoreThemePreference().then((themePreference) => {
      if (!active || !themePreference || revision !== themePreferenceMutationRevision.current) return;
      setState((previous) => previous.themePreference === themePreference
        ? previous
        : { ...previous, themePreference });
    }).catch(() => undefined);
    return () => { active = false; };
  }, []);
  const colorScheme = useColorScheme();
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [historyDrawerProgress] = useState(() => new Animated.Value(0));
  const [chatMessages, setChatMessages] = useState<V9ChatMessage[]>(
    initialMessages ?? V9_INITIAL_MESSAGES
  );
  const [loadedSessionId, setLoadedSessionId] = useState<string | null>(null);
  // 模型选择放在 provider 里：切到设置/文件页再回聊天时选择不丢。
  const [chatModel, setChatModel] = useState<{ providerId?: string; modelId: string } | null>(null);
  // 只有用户点选过模型才置 true；首屏自动跟随默认模型不算显式选择。
  const [chatModelPinned, setChatModelPinned] = useState(false);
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
    officeReaderOpenId.current += 1;
    const request = { ...options, openId: officeReaderOpenId.current };
    // 桌面：文档阅读统一进右侧常驻面板（document-preview-bus），不叠全屏阅读器。
    if (isV9DesktopLayout()) {
      requestDocumentPreview(request);
      return;
    }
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
    setOfficeReader(request);
  }, []);

  const closeOfficeReader = useCallback(() => {
    if (isV9DesktopLayout()) {
      // 用户折叠：保留最近一次请求，右上角可重新展开（重开前会重新核验文件）。
      collapseDocumentPreview();
      return;
    }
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

  /**
   * 上下文失效：与用户折叠不同，这里连「最近一次」也清掉。
   * 会话切换、任务详情变化、视图切换、数据源变化、授权失效与宿主卸载都走这里，
   * 折叠状态下的右上角重开因此不会跨上下文恢复旧文件。
   */
  const invalidateOfficeReader = useCallback(() => {
    officeReaderReturnFocus.current = null;
    officeReaderReturnScroll.current = null;
    if (isV9DesktopLayout()) {
      invalidateDocumentPreview();
      return;
    }
    setOfficeReader(null);
  }, []);

  const setView = useCallback((view: V9MainPageId) => {
    invalidateOfficeReader();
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
  }, [invalidateOfficeReader, historyDrawerProgress]);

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
    themePreferenceMutationRevision.current += 1;
    setState((previous) => ({ ...previous, themePreference }));
    const update = themePreferenceWriteQueue.current.then(() => persistThemePreference(themePreference));
    themePreferenceWriteQueue.current = update.then(() => undefined, () => undefined);
    void update.catch(() => undefined);
  }, []);

  const setAccent = useCallback((accent: V9AccentId) => {
    setState((previous) => ({ ...previous, accent }));
  }, []);

  const setFontSize = useCallback((fontSize: V9FontSize) => {
    setState((previous) => ({ ...previous, fontSize }));
  }, []);

  const setAvatarUri = useCallback((uri: string | null) => {
    const revision = ++avatarMutationRevision.current;
    const update = avatarWriteQueue.current.then(async () => {
      const avatarUri = uri === null ? await clearAvatarImage() : await persistAvatarImage(uri);
      if (revision !== avatarMutationRevision.current) return;
      setState((previous) => ({ ...previous, avatarUri }));
    });
    avatarWriteQueue.current = update.then(() => undefined, () => undefined);
    return update;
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
      officeReader,
      openOfficeReader,
      closeOfficeReader,
      invalidateOfficeReader,
      chatModel,
      setChatModel,
      chatModelPinned,
      setChatModelPinned,
      requestDesktopAction,
      consumeDesktopAction,
    };
  }, [
    chatMessages,
    colorScheme,
    chatModel,
    chatModelPinned,
    loadedSessionId,
    finishTransition,
    officeReader,
    openOfficeReader,
    closeOfficeReader,
    invalidateOfficeReader,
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
