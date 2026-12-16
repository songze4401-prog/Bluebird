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
import {
  createDocumentPreviewDemoRequest,
  createDocumentPreviewDemoSource,
  isDocumentPreviewDemoEnabled,
} from '../components/office/document-preview-demo';
import type { V9MainPageId } from '../navigation';
import { V9_GLASS } from '../theme';
import { useV9 } from '../V9Provider';
import type { V9AppInfoSource, V9HistorySource, V9OfficeSource } from '../backend/types';
import { DesktopDropOverlay } from './chat/DesktopDropOverlay';
import { emitDroppedFiles, hasDropListeners, toDroppedFiles } from './chat/file-drop-bus';
import {
  closeDocumentPreview,
  reopenDocumentPreview,
  requestDocumentPreview,
  subscribeDocumentPreview,
  type V9DocumentPreviewRequest,
} from './document-preview-bus';
import { V9DesktopAboutDialog } from './V9DesktopAboutDialog';
import { V9DesktopCommandPalette } from './V9DesktopCommandPalette';
import { V9DesktopRail } from './V9DesktopRail';
import { V9DesktopTitlebar } from './V9DesktopTitlebar';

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
  officeSource,
}: {
  renderPage: (id: V9MainPageId) => React.ReactNode;
  historySource?: V9HistorySource;
  appInfoSource?: V9AppInfoSource;
  /** 办公交付数据源：右侧文档预览面板用它读取分页/页图/搜索。 */
  officeSource?: V9OfficeSource;
}) {
  const { view, colors, showToast, resolvedTheme, overlayOpen } = useV9();
  const glass = V9_GLASS[resolvedTheme];
  const wallpaperTargetRef = useRef<ComponentRef<typeof View>>(null);
  // 右侧文档预览面板：卡片只发请求，由壳统一渲染（桌面才有这块空间）。
  // ?docPreviewDemo=1 时用本地页图演示阅读器（后端接口合入前的联调用）。
  const [previewDemo] = useState(() => isDocumentPreviewDemoEnabled());
  const [previewRequest, setPreviewRequest] = useState<V9DocumentPreviewRequest | null>(null);
  const previewSource = useMemo(
    () => (previewDemo && officeSource ? createDocumentPreviewDemoSource(officeSource) : officeSource),
    [previewDemo, officeSource]
  );
  useEffect(() => {
    // 演示请求要先于订阅发出：订阅会立即回放总线当前值，晚发会被 null 覆盖。
    if (previewDemo) requestDocumentPreview(createDocumentPreviewDemoRequest());
    return subscribeDocumentPreview(setPreviewRequest);
  }, [previewDemo]);
  // 设置是全屏页：像参考的设置面板那样让应用左栏让位，由设置自己的导航接管。
  const settingsOpen = view === 'settings';
  // 预览面板只属于带交付卡片的对话页/任务页；文件页与设置页不挂面板，
  // 右上角那颗常驻开关也只在对话页出现。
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
  const [searchOpen, setSearchOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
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
          {/* 面板只挂在对话页/任务页：文件、设置页既不挂面板，也不留右上角开关。 */}
          {previewRequest && previewSource && previewHost ? (
            <DocumentPreviewPanel
              request={previewRequest}
              officeSource={previewSource}
              onClose={closeDocumentPreview}
              width={previewPanelWidth}
            />
          ) : null}
        </View>
        {/* 预览开关只在对话页常驻：与面板头部的开关同位置同尺寸，开合时按钮原地不动。
            离开对话页（任务/文件/设置）不显示这颗开关。
            聊天区有弹层（图片查看器、消息菜单等）时按钮落在遮罩外，置灰禁用免得看着还能点。 */}
        {!previewRequest && view === 'chat' ? (
          <Pressable
            testID="desktop:doc-preview-fab"
            accessibilityRole="button"
            accessibilityLabel="打开预览面板"
            accessibilityState={{ disabled: overlayOpen }}
            disabled={overlayOpen}
            onPress={() => {
              if (!reopenDocumentPreview()) showToast('先从文件交付卡打开一个文档');
            }}
            style={({ pressed }) => [
              styles.previewFab,
              {
                backgroundColor: pressed && !overlayOpen ? glass.washStrong : glass.wash,
                opacity: overlayOpen ? 0.35 : 1,
              },
            ]}
          >
            <V9DocPanelIcon size={14} color={overlayOpen ? colors.mut : colors.ink} />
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
    // 与面板头部开关完全重合：26×26、圆角 8、右侧 10、顶部 57.5（开关在头部内居中后的实测值）。
    position: 'absolute',
    right: 10,
    top: 57.5,
    width: 26,
    height: 26,
    borderRadius: 8,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 30,
  },
});
