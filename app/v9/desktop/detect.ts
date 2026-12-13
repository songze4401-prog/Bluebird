import { Platform } from 'react-native';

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
  const injected = (window as unknown as { bluebirdDesktop?: { isDesktop?: boolean } }).bluebirdDesktop;
  if (injected?.isDesktop) return true;
  try {
    return new URLSearchParams(window.location.search).get('desktop') === '1';
  } catch {
    return false;
  }
}
