import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentRef,
} from 'react';
import { Platform, Pressable, StyleSheet, View, useWindowDimensions } from 'react-native';
import { BlurTargetView } from 'expo-blur';

import { V9BlurTargetProvider } from '../components/primitives/GlassSurface';
import { V9DocPanelIcon } from '../components/primitives/DocPanelIcon';
import { V9Toast } from '../components/primitives/Toast';
import { V9Wallpaper } from '../components/primitives/Wallpaper';
import { DocumentPreviewPanel } from '../components/office/DocumentPreviewPanel';
import { WebPreviewPanel } from '../components/office/WebPreviewPanel';
import type { V9MainPageId } from '../navigation';
import { V9_GLASS } from '../theme';
import { useV9 } from '../V9Provider';
import type { V9AppInfoSource, V9HistorySource } from '../backend/types';
import { DesktopDropOverlay } from './chat/DesktopDropOverlay';
import { emitDroppedFiles, hasDropListeners, toDroppedFiles } from './chat/file-drop-bus';
import {
  collapseDocumentPreview,
  closeDocumentPreviewEmpty,
  invalidateDocumentPreview,
  openDocumentPreviewEmpty,
  reopenDocumentPreview,
  subscribeDocumentPreview,
  subscribeDocumentPreviewEmpty,
  type V9DocumentPreviewRequest,
} from './document-preview-bus';
import {
  collapseWebPreview,
  disposeWebPreviewBus,
  getWebPreviewState,
  invalidateWebPreview,
  subscribeWebPreviewRequest,
  subscribeWebPreviewState,
  type V9WebPreviewRequest,
} from './web-preview-bus';
import { webPreviewBridge, type V9WebPreviewState } from './detect';
import { DesktopEmptyPanel } from './DesktopEmptyPanel';
import { V9DesktopAboutDialog } from './V9DesktopAboutDialog';
import { V9DesktopCommandPalette } from './V9DesktopCommandPalette';
import { V9DesktopRail } from './V9DesktopRail';
import { V9_DESKTOP_TITLEBAR_HEIGHT, V9DesktopTitlebar } from './V9DesktopTitlebar';

/**
 * 桌面布局：标题栏 + 左侧常驻栏 + 画布。
 *
 * 和手机壳（V9Shell）共用同一批页面；区别只在壳：底部导航、历史抽屉、
 * 顶部胶囊都不出现，会话列表常驻左栏。壁纸同样作为全局 blur target，
 * 所以左栏和画布里的玻璃仍然采集同一张底图。
 */

/** 预览面板宽度：上限 620；同时给聊天列留出至少 520，避免输入框被挤到溢出。 */
const PREVIEW_PANEL_MAX_WIDTH = 620;
const PREVIEW_PANEL_MIN_WIDTH = 380;
const CANVAS_MIN_WIDTH = 520;
/** 与 V9DesktopRail 的固有宽度一致，用来在开面板前算出可用空间。 */
const RAIL_WIDTH = 248;
export function V9DesktopShell({
  renderPage,
  historySource,
  appInfoSource,
}: {
  renderPage: (id: V9MainPageId) => React.ReactNode;
  historySource?: V9HistorySource;
  appInfoSource?: V9AppInfoSource;
}) {
  const { view, colors, showToast, resolvedTheme, overlayOpen, setView, desktopAction } = useV9();
  const glass = V9_GLASS[resolvedTheme];
  const wallpaperTargetRef = useRef<ComponentRef<typeof View>>(null);
  // 右侧文档预览面板：卡片只发请求（含数据源与文件身份），由壳统一渲染。
  const [previewRequest, setPreviewRequest] = useState<V9DocumentPreviewRequest | null>(null);
  useEffect(() => subscribeDocumentPreview(setPreviewRequest), []);
  // 右侧内置网页视图：与文档预览互斥，同一时刻只挂一种。
  const [webRequest, setWebRequest] = useState<V9WebPreviewRequest | null>(null);
  const [webState, setWebState] = useState<V9WebPreviewState | null>(null);
  useEffect(() => subscribeWebPreviewRequest(setWebRequest), []);
  useEffect(() => subscribeWebPreviewState(setWebState), []);
  // 没有可预览文件时右栏仍可打开：显示「新标签页」空面板。
  const [emptyOpen, setEmptyOpen] = useState(false);
  useEffect(() => subscribeDocumentPreviewEmpty(setEmptyOpen), []);
  // 壳卸载即宿主失效：当前预览与重开历史一起清，避免下一次挂载恢复旧文件。
  useEffect(() => () => {
    invalidateDocumentPreview();
    invalidateWebPreview();
    disposeWebPreviewBus();
  }, []);

  // 两类预览互斥：打开文档预览时释放网页视图；打开网页时折叠文档预览。
  // 通过订阅回调而非渲染期副作用，避免 A 的迟到请求覆盖 B。
  useEffect(() => {
    if (!previewRequest) return;
    if (getWebPreviewState()) collapseWebPreview();
  }, [previewRequest]);
  useEffect(() => {
    if (!webRequest) return;
    // 网页视图打开时折叠文档预览（document bus 的折叠不影响重开历史）。
    invalidateDocumentPreview();
  }, [webRequest]);

  // 切会话（新建/打开）即上下文失效：避免会话 A 的慢页面在 B 显示或复开。
  const lastDesktopActionRef = useRef(desktopAction);
  useEffect(() => {
    if (desktopAction && desktopAction !== lastDesktopActionRef.current) {
      invalidateWebPreview();
    }
    lastDesktopActionRef.current = desktopAction;
  }, [desktopAction]);
  // 重开前先核验文件仍有效；核验期间按钮保持禁用，避免重复请求叠加。
  // 没有历史文件时不弹提示，直接打开空面板，右栏可以随时开合。
  const [reopening, setReopening] = useState(false);
  const reopenPreview = useCallback(async () => {
    if (reopening) return;
    setReopening(true);
    try {
      const result = await reopenDocumentPreview();
      if (result === 'none') openDocumentPreviewEmpty();
      else if (result === 'invalid') showToast('该文件已不可用，请重新制作');
      else if (result === 'error') showToast('暂时无法打开，请稍后重试');
    } finally {
      setReopening(false);
    }
  }, [reopening, showToast]);
  // 常驻开关：同一个按钮负责开与关，位置固定在面板头部右侧，开合时按钮原地不动。
  const togglePreviewPanel = useCallback(() => {
    if (previewRequest) {
      collapseDocumentPreview();
      return;
    }
    if (emptyOpen) {
      closeDocumentPreviewEmpty();
      return;
    }
    void reopenPreview();
  }, [previewRequest, emptyOpen, reopenPreview]);
  // 设置是全屏页：像参考的设置面板那样让应用左栏让位，由设置自己的导航接管。
  const settingsOpen = view === 'settings';
  const [searchOpen, setSearchOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  // 设置页或应用内模态覆盖右栏时，原生网页视图让出焦点与点击区域（移到 0 尺寸并隐藏）。
  // 只在真实 Electron 桥接存在时操作；浏览器 ?desktop=1 预览没有原生视图。
  const webBridge = webPreviewBridge();
  const covered = settingsOpen || overlayOpen || searchOpen || aboutOpen;
  const webViewId = webState && typeof webState.viewId === 'number' ? webState.viewId : null;
  useEffect(() => {
    if (!webBridge || webViewId === null) return;
    webBridge.setHidden(webViewId, covered);
  }, [webBridge, webViewId, covered]);
  // 预览面板只属于带交付卡片的对话页/任务页；文件页与设置页不挂面板，
  // 右上角那颗常驻开关只在对话页出现，其它页面通过菜单/快捷键开合。
  const previewHost = view === 'chat' || view === 'tasks';
  // 顶栏「侧边栏」开关：折叠后画布占满，状态由顶栏和菜单共享。
  const [railCollapsed, setRailCollapsed] = useState(false);
  // 面板宽度随窗口变化：优先保证聊天列可用，剩下的才给预览面板。
  const { width: windowWidth } = useWindowDimensions();
  const previewPanelWidth = useMemo(() => {
    const rail = settingsOpen || railCollapsed ? 0 : RAIL_WIDTH;
    const available = windowWidth - rail - CANVAS_MIN_WIDTH;
    return Math.max(PREVIEW_PANEL_MIN_WIDTH, Math.min(PREVIEW_PANEL_MAX_WIDTH, available));
  }, [windowWidth, settingsOpen, railCollapsed]);
  const toggleRail = useCallback(() => setRailCollapsed((current) => !current), []);
  const openSearch = useCallback(() => setSearchOpen(true), []);
  const openAbout = useCallback(() => setAboutOpen(true), []);

  // 整窗拖放：文件在窗口任意位置松手都算添加附件。dragenter/dragleave
  // 会随子元素反复触发，用深度计数避免拖过子节点时提示闪烁。
  const [dropActive, setDropActive] = useState(false);
  const dragDepthRef = useRef(0);

  useEffect(() => {
    if (Platform.OS !== 'web' || typeof window === 'undefined') return;
    const isFileDrag = (event: DragEvent) =>
      Array.from(event.dataTransfer?.types ?? []).includes('Files');
    const handleDragEnter = (event: DragEvent) => {
      if (!isFileDrag(event)) return;
      dragDepthRef.current += 1;
      setDropActive(true);
    };
    const handleDragOver = (event: DragEvent) => {
      if (!isFileDrag(event)) return;
      // 不阻止默认行为，Electron/浏览器会用文件替换整个页面。
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    };
    const handleDragLeave = (event: DragEvent) => {
      if (!isFileDrag(event)) return;
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) setDropActive(false);
    };
    const handleDrop = (event: DragEvent) => {
      if (!isFileDrag(event)) return;
      event.preventDefault();
      dragDepthRef.current = 0;
      setDropActive(false);
      const files = toDroppedFiles(event.dataTransfer?.files ?? []);
      if (!files.length) return;
      if (!hasDropListeners()) {
        showToast('请先打开对话再拖入文件');
        return;
      }
      emitDroppedFiles(files);
    };
    window.addEventListener('dragenter', handleDragEnter);
    window.addEventListener('dragover', handleDragOver);
    window.addEventListener('dragleave', handleDragLeave);
    window.addEventListener('drop', handleDrop);
    return () => {
      window.removeEventListener('dragenter', handleDragEnter);
      window.removeEventListener('dragover', handleDragOver);
      window.removeEventListener('dragleave', handleDragLeave);
      window.removeEventListener('drop', handleDrop);
    };
  }, [showToast]);

  return (
    <V9BlurTargetProvider targetRef={wallpaperTargetRef}>
      <View testID="desktop:shell" style={[styles.root, { backgroundColor: colors.bg }]}>
        <BlurTargetView
          ref={wallpaperTargetRef}
          testID="desktop:blur-target"
          pointerEvents="none"
          style={StyleSheet.absoluteFill}
        >
          <V9Wallpaper />
        </BlurTargetView>
        <V9DesktopTitlebar
          railCollapsed={railCollapsed}
          onToggleRail={toggleRail}
          onOpenSearch={openSearch}
          onOpenAbout={openAbout}
        />
        <View style={styles.body}>
          {!settingsOpen && !railCollapsed && (
            <V9DesktopRail historySource={historySource} appInfoSource={appInfoSource} />
          )}
          <View
            testID="desktop:canvas"
            style={[
              styles.canvas,
              // 深色模式下所有页面统一浅黑底（比纯黑柔一档），不再透出壁纸。
              resolvedTheme === 'dark' ? { backgroundColor: '#181818' } : null,
            ]}
          >
            {renderPage(view)}
          </View>
          {/* 面板只挂在对话页/任务页：文件、设置页既不挂面板，也不留右上角开关。
              没有可预览文件时渲染空面板，右栏不再因为没有内容而无法打开。 */}
          {webRequest && previewHost && webBridge ? (
            <WebPreviewPanel
              key={webRequest.openId}
              title={webRequest.title}
              state={webState}
              onClose={collapseWebPreview}
              width={previewPanelWidth}
            />
          ) : previewRequest && previewHost ? (
            <DocumentPreviewPanel
              key={previewRequest.openId}
              request={previewRequest}
              onClose={collapseDocumentPreview}
              width={previewPanelWidth}
            />
          ) : emptyOpen && previewHost ? (
            <DesktopEmptyPanel
              width={previewPanelWidth}
              onOpenFiles={() => setView('files')}
              onOpenTasks={() => setView('tasks')}
            />
          ) : null}
        </View>
        {/* 面板开关常驻在右上角：同一个按钮、同一个位置负责开与关。
            它落在面板头部右侧的留白里（头部 paddingRight 52），开面板时不需要换位置。
            只在对话页出现；任务页等其它页面的面板用「查看 → 文档预览面板」或 Ctrl+Shift+B 开合。
            聊天区有弹层（图片查看器、消息菜单等）时按钮落在遮罩外，置灰禁用免得看着还能点。 */}
        {view === 'chat' ? (
          <Pressable
            testID="desktop:doc-preview-fab"
            accessibilityRole="button"
            accessibilityLabel={previewRequest || emptyOpen ? '关闭右侧面板' : '打开右侧面板'}
            accessibilityState={{ disabled: overlayOpen || reopening, expanded: Boolean(previewRequest) || emptyOpen }}
            disabled={overlayOpen || reopening}
            onPress={togglePreviewPanel}
            style={({ pressed }) => [
              styles.previewFab,
              // 与面板头部的内边距对齐：正好落在面板右上角的留白里。
              { top: V9_DESKTOP_TITLEBAR_HEIGHT + 8 },
              {
                backgroundColor: pressed && !overlayOpen ? glass.washStrong : glass.wash,
                opacity: overlayOpen ? 0.35 : 1,
              },
            ]}
          >
            <V9DocPanelIcon size={16} color={overlayOpen ? colors.mut : colors.ink} />
          </Pressable>
        ) : null}
        <V9Toast />
        <DesktopDropOverlay visible={dropActive} />
        {searchOpen && (
          <V9DesktopCommandPalette
            historySource={historySource}
            railCollapsed={railCollapsed}
            onToggleRail={toggleRail}
            onClose={() => setSearchOpen(false)}
          />
        )}
        {aboutOpen && (
          <V9DesktopAboutDialog
            appInfoSource={appInfoSource}
            onClose={() => setAboutOpen(false)}
          />
        )}
      </View>
    </V9BlurTargetProvider>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minHeight: 0,
    overflow: 'hidden',
  },
  body: {
    flex: 1,
    minHeight: 0,
    flexDirection: 'row',
  },
  canvas: {
    flex: 1,
    minWidth: 0,
    position: 'relative',
    overflow: 'hidden',
  },
  previewFab: {
    // 与面板头部同一行的按钮对齐：32×32、圆角 9、右侧 12；top 在渲染时按标题栏高度计算。
    position: 'absolute',
    right: 12,
    width: 32,
    height: 32,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 30,
  },
});
