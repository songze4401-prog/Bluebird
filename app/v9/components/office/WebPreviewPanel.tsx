import React, { useCallback, useEffect, useRef, type ComponentRef } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { V9Icon } from '../../assets/icons';
import { webPreviewBridge, type V9WebPreviewState } from '../../desktop/detect';
import { useV9 } from '../../V9Provider';

/**
 * 桌面右侧内置网页视图面板（原生视图的 React 宿主）。
 *
 * 真正的网页像素由主进程 WebContentsView 绘制在 body 占位区之上；本组件只负责：
 *  - 头部：当前域名、加载/失败状态、后退/刷新/关闭/在系统浏览器打开；
 *  - 用 onLayout 把 body 占位区在窗口中的绝对坐标同步给主进程（布局随右栏与窗口变化）；
 *  - 订阅主进程状态，按 viewId 显示当前状态。
 * 外部网页拿不到应用 IPC 与桥接（独立 session、不挂应用 preload），本组件是唯一控制器。
 */

const STATUS_TEXT: Record<string, string> = {
  loading: '加载中…',
  ready: '已加载',
  error: '加载失败',
};

export function WebPreviewPanel({
  title,
  state,
  onClose,
  width,
}: {
  title: string;
  state: V9WebPreviewState | null;
  onClose: () => void;
  width: number;
}) {
  const { colors } = useV9();
  const bridge = webPreviewBridge();
  const viewId = state && typeof state.viewId === 'number' ? state.viewId : null;
  const bodyRef = useRef<ComponentRef<typeof View>>(null);

  // 原生视图坐标相对主窗口内容区：用 measureInWindow 拿 body 的窗口绝对位置，
  // 避免手工叠加标题栏/左栏偏移出错（布局随右栏宽与窗口尺寸变化）。
  const syncBounds = useCallback(() => {
    const targetId = viewId;
    if (targetId === null || !bridge || !bodyRef.current) return;
    bodyRef.current.measureInWindow((x, y, w, h) => {
      if (!Number.isFinite(x) || w < 1 || h < 1) return;
      bridge.layout({ viewId: targetId, bounds: {
        x: Math.round(x),
        y: Math.round(y),
        width: Math.max(1, Math.round(w)),
        height: Math.max(1, Math.round(h)),
      } });
    });
  }, [bridge, viewId]);

  useEffect(() => {
    syncBounds();
  }, [syncBounds, width]);

  const domain = state?.domain || title || '网页预览';
  const status = state?.status ?? 'loading';
  const canGoBack = state?.canGoBack === true;
  const reason = state?.reason;

  return (
    <View
      testID="desktop:web-panel"
      style={[styles.root, { width, backgroundColor: colors.surface, borderLeftColor: colors.line }]}
    >
      <View testID="desktop:web-panel:header" style={[styles.header, { borderBottomColor: colors.line }]}>
        <V9Icon name="globe" size={14} color={colors.mut} />
        <View style={styles.headerText}>
          <Text testID="desktop:web-panel:domain" numberOfLines={1} style={[styles.domain, { color: colors.ink }]}>
            {domain}
          </Text>
          <Text testID="desktop:web-panel:status" numberOfLines={1} style={[styles.status, { color: status === 'error' ? colors.down : colors.mut }]}>
            {status === 'error' && reason ? `加载失败 · ${reason}` : STATUS_TEXT[status] || status}
          </Text>
        </View>
      </View>

      <View style={styles.actions}>
        <Pressable
          testID="desktop:web-panel:back"
          accessibilityRole="button"
          accessibilityLabel="后退"
          accessibilityState={{ disabled: !canGoBack }}
          disabled={!canGoBack || viewId === null}
          onPress={() => viewId !== null && bridge?.back(viewId)}
          style={[styles.action, { backgroundColor: colors.soft, opacity: canGoBack ? 1 : 0.4 }]}
        >
          <Text style={[styles.actionText, { color: colors.ink }]}>← 后退</Text>
        </Pressable>
        <Pressable
          testID="desktop:web-panel:reload"
          accessibilityRole="button"
          accessibilityLabel="刷新"
          disabled={viewId === null}
          onPress={() => viewId !== null && bridge?.reload(viewId)}
          style={[styles.action, { backgroundColor: colors.soft, opacity: viewId !== null ? 1 : 0.4 }]}
        >
          <V9Icon name="refresh" size={13} color={colors.ink} />
          <Text style={[styles.actionText, { color: colors.ink }]}>刷新</Text>
        </Pressable>
        <Pressable
          testID="desktop:web-panel:external"
          accessibilityRole="button"
          accessibilityLabel="在系统浏览器打开"
          disabled={viewId === null}
          onPress={() => viewId !== null && bridge?.openExternal(viewId)}
          style={[styles.action, { backgroundColor: colors.soft, opacity: viewId !== null ? 1 : 0.4 }]}
        >
          <Text style={[styles.actionText, { color: colors.ink }]}>系统浏览器</Text>
        </Pressable>
        <Pressable
          testID="desktop:web-panel:close"
          accessibilityRole="button"
          accessibilityLabel="关闭网页预览"
          onPress={onClose}
          style={[styles.action, styles.close, { backgroundColor: colors.soft }]}
        >
          <V9Icon name="close" size={13} color={colors.ink} />
        </Pressable>
      </View>

      {/* 原生 WebContentsView 就绘制在这块占位区之上；占位区本身透明且不拦截点击。 */}
      <View
        ref={bodyRef}
        testID="desktop:web-panel:body"
        onLayout={syncBounds}
        pointerEvents="none"
        style={styles.body}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, minHeight: 0, borderLeftWidth: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderBottomWidth: 1,
  },
  headerText: { flex: 1, minWidth: 0, gap: 2 },
  domain: { fontSize: 13, fontWeight: '600' },
  status: { fontSize: 11 },
  actions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  action: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 9,
    paddingVertical: 6,
    borderRadius: 8,
  },
  close: { marginLeft: 'auto' },
  actionText: { fontSize: 11 },
  body: { flex: 1, minHeight: 0 },
});
