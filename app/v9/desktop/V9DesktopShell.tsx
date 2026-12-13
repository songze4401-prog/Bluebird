import React, { useRef, type ComponentRef } from 'react';
import { StyleSheet, View } from 'react-native';
import { BlurTargetView } from 'expo-blur';

import { V9BlurTargetProvider } from '../components/primitives/GlassSurface';
import { V9Toast } from '../components/primitives/Toast';
import { V9Wallpaper } from '../components/primitives/Wallpaper';
import type { V9MainPageId } from '../navigation';
import { useV9 } from '../V9Provider';
import type { V9HistorySource } from '../backend/types';
import { V9DesktopRail } from './V9DesktopRail';
import { V9DesktopTitlebar } from './V9DesktopTitlebar';

/**
 * 桌面布局：标题栏 + 左侧常驻栏 + 画布。
 *
 * 和手机壳（V9Shell）共用同一批页面；区别只在壳：底部导航、历史抽屉、
 * 顶部胶囊都不出现，会话列表常驻左栏。壁纸同样作为全局 blur target，
 * 所以左栏和画布里的玻璃仍然采集同一张底图。
 */
export function V9DesktopShell({
  renderPage,
  historySource,
}: {
  renderPage: (id: V9MainPageId) => React.ReactNode;
  historySource?: V9HistorySource;
}) {
  const { view, colors } = useV9();
  const wallpaperTargetRef = useRef<ComponentRef<typeof View>>(null);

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
        <V9DesktopTitlebar />
        <View style={styles.body}>
          <V9DesktopRail historySource={historySource} />
          <View testID="desktop:canvas" style={styles.canvas}>
            {renderPage(view)}
          </View>
        </View>
        <V9Toast />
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
});
