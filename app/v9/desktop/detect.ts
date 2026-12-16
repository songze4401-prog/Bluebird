import { Platform } from 'react-native';

/** 桌面壳可以执行的窗口级动作；浏览器预览只实现 reload / 全屏。 */
export type V9DesktopWindowAction =
  | 'reload'
  | 'toggle-fullscreen'
  | 'toggle-devtools'
  | 'quit';

/** 编辑菜单命令；桌面壳交给 Electron WebContents，浏览器预览用 execCommand 兜底。 */
export type V9DesktopEditCommand =
  | 'undo'
  | 'redo'
  | 'cut'
  | 'copy'
  | 'paste'
  | 'selectAll';

export type V9DesktopVersions = {
  /** Electron 应用版本（桌面壳 package.json）。 */
  app?: string;
  electron?: string;
  chrome?: string;
};

type V9DesktopBridge = {
  isDesktop?: boolean;
  versions?: { electron?: string; chrome?: string };
  setWindowTheme?: (theme: 'light' | 'dark') => void;
  performWindowAction?: (action: V9DesktopWindowAction) => void;
  performEdit?: (command: V9DesktopEditCommand) => void;
  getAppVersion?: () => Promise<string | null>;
};

function desktopBridge(): V9DesktopBridge | undefined {
  if (Platform.OS !== 'web' || typeof window === 'undefined') return undefined;
  return (window as unknown as { bluebirdDesktop?: V9DesktopBridge }).bluebirdDesktop;
}

/** 是否真的跑在 Electron 壳里（区别于浏览器 ?desktop=1 预览）。 */
export function hasDesktopBridge(): boolean {
  return Boolean(desktopBridge()?.isDesktop);
}

/**
 * 桌面布局开关。
 *
 * 只在两种情况下为 true：
 *  - Electron 壳通过 preload 注入 window.bluebirdDesktop（窗口最小 1080 宽）
 *  - 浏览器里显式带 ?desktop=1 调试
 *
 * 不做宽度推断：手机端 web 预览、测试和手机壳都不该被动切换布局。
 */
export function isV9DesktopLayout(): boolean {
  if (Platform.OS !== 'web' || typeof window === 'undefined') return false;
  if (desktopBridge()?.isDesktop) return true;
  try {
    return new URLSearchParams(window.location.search).get('desktop') === '1';
  } catch {
    return false;
  }
}

/**
 * 把页面主题同步给 Electron 原生窗口按钮（titleBarOverlay）。
 * 壳默认按深色画按钮，浅色页面不同步就会出现「看不见但能点」的白色按钮。
 * 浏览器预览没有 bridge，调用是 no-op。
 */
export function syncDesktopWindowTheme(theme: 'light' | 'dark'): void {
  desktopBridge()?.setWindowTheme?.(theme);
}

/**
 * 窗口级动作：重载 / 全屏 / 开发者工具 / 退出。
 * Electron 里走 IPC（重载会重建渲染进程，必须由主进程发起）；
 * 浏览器预览只兜底重载和全屏，其余是 no-op（菜单项会置灰）。
 */
export function performDesktopWindowAction(action: V9DesktopWindowAction): void {
  const bridge = desktopBridge();
  if (bridge?.performWindowAction) {
    bridge.performWindowAction(action);
    return;
  }
  if (Platform.OS !== 'web' || typeof window === 'undefined') return;

  if (action === 'reload') {
    window.location.reload();
    return;
  }
  if (action === 'toggle-fullscreen' && typeof document !== 'undefined') {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void document.documentElement.requestFullscreen?.();
  }
}

/** 编辑命令：Electron 的 WebContents 能处理粘贴等浏览器禁止的能力。 */
export function performDesktopEditCommand(command: V9DesktopEditCommand): void {
  const bridge = desktopBridge();
  if (bridge?.performEdit) {
    bridge.performEdit(command);
    return;
  }
  if (Platform.OS !== 'web' || typeof document === 'undefined') return;
  if (command === 'paste') return;
  document.execCommand(command);
}

/** 读取桌面壳版本信息；浏览器预览返回 null。 */
export async function readDesktopVersions(): Promise<V9DesktopVersions | null> {
  const bridge = desktopBridge();
  if (!bridge?.isDesktop) return null;
  let app: string | undefined;
  try {
    app = (await bridge.getAppVersion?.()) ?? undefined;
  } catch {
    app = undefined;
  }
  return { app, electron: bridge.versions?.electron, chrome: bridge.versions?.chrome };
}
