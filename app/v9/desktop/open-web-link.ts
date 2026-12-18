/**
 * 打开网页链接的统一入口（聊天出处 / 正文链接共用）。
 *
 * 真实 Electron 壳：优先内置网页视图（右栏），失败/非法地址降级系统浏览器；
 * 普通 Web 端与手机壳：保持既有行为，直接交给系统浏览器。
 * 不解析正文、不猜测出处——调用方传的是服务端结构化的 {title,url} 或用户明确点击的链接。
 */
import { Linking, Dimensions } from 'react-native';

import { hasWebPreviewBridge } from './detect';
import { openWebPreview } from './web-preview-bus';

// 与 V9DesktopShell 的右栏计算口径保持一致。
const RAIL_WIDTH = 248;
const CANVAS_MIN_WIDTH = 520;
const PANEL_MAX_WIDTH = 620;
const PANEL_MIN_WIDTH = 380;
const TITLEBAR_HEIGHT = 40;

function panelBounds(): { x: number; y: number; width: number; height: number } | null {
  try {
    const { width, height } = Dimensions.get('window');
    const available = width - RAIL_WIDTH - CANVAS_MIN_WIDTH;
    const panelWidth = Math.max(PANEL_MIN_WIDTH, Math.min(PANEL_MAX_WIDTH, available));
    return {
      x: Math.max(0, Math.round(width - panelWidth)),
      y: TITLEBAR_HEIGHT,
      width: Math.round(panelWidth),
      height: Math.max(1, Math.round(height - TITLEBAR_HEIGHT)),
    };
  } catch {
    return null;
  }
}

/** 打开链接；返回 'preview' | 'external' | 'invalid'。 */
export async function openWebLink(url: string, title?: string): Promise<'preview' | 'external' | 'invalid'> {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return 'invalid'; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return 'invalid';

  if (hasWebPreviewBridge()) {
    const bounds = panelBounds();
    if (bounds) {
      const result = await openWebPreview(parsed.href, title || parsed.hostname, bounds);
      if (result === 'opened') return 'preview';
      if (result === 'invalid') return 'invalid';
      // no_bridge / error：降级系统浏览器
    }
  }
  try {
    await Linking.openURL(parsed.href);
    return 'external';
  } catch {
    return 'invalid';
  }
}
