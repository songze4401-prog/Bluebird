import React, { useEffect } from 'react';
import { Platform, StyleSheet, Text, View } from 'react-native';

import { V9Icon } from '../assets/icons';
import { V9_GLASS } from '../theme';
import { useV9 } from '../V9Provider';

/** 标题栏高度：与 Electron titleBarOverlay 的 height 保持一致。 */
export const V9_DESKTOP_TITLEBAR_HEIGHT = 40;

/**
 * 桌面标题栏：整条是窗口拖拽区，右侧留给 Windows 原生窗口按钮
 * （titleBarOverlay 画的 最小化/最大化/关闭，保留 Snap Layouts）。
 */
export function V9DesktopTitlebar() {
  const { colors, resolvedTheme } = useV9();

  // RN Web 没有 -webkit-app-region 的属性入口，用一条全局样式挂上去。
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const style = document.createElement('style');
    style.textContent = [
      '[data-testid="desktop:titlebar"]{-webkit-app-region:drag}',
      '[data-testid="desktop:titlebar"] *{-webkit-app-region:no-drag}',
    ].join('');
    document.head.appendChild(style);
    return () => style.remove();
  }, []);

  return (
    <View
      testID="desktop:titlebar"
      style={[styles.bar, { borderBottomColor: V9_GLASS[resolvedTheme].hairline }]}
    >
      <V9Icon name="bird" size={15} strokeWidth={1.7} color={colors.sec} />
      <Text style={[styles.title, { color: colors.sec }]}>Bluebird</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    height: V9_DESKTOP_TITLEBAR_HEIGHT,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingLeft: 16,
    // 右侧给原生窗口按钮（约 138px）让位，标题文字不会压到按钮下面。
    paddingRight: 150,
    borderBottomWidth: 1,
    zIndex: 20,
  },
  title: {
    fontSize: 12,
    fontWeight: '500',
    letterSpacing: 0.2,
  },
});
