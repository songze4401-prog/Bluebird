import React, { useRef, type ComponentRef } from 'react';
import { Animated, StyleSheet, useWindowDimensions, View } from 'react-native';
import { BlurTargetView } from 'expo-blur';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { V9BottomNav } from './components/primitives/BottomNav';
import { V9BlurTargetProvider, V9GlassSurface } from './components/primitives/GlassSurface';
import { V9PageTransition } from './components/primitives/PageTransition';
import { V9Toast } from './components/primitives/Toast';
import { V9Wallpaper } from './components/primitives/Wallpaper';
import type { V9MainPageId } from './navigation';
import { V9_GLASS, getV9DrawerWidth } from './theme';
import { useV9 } from './V9Provider';

export function V9Shell({
  renderPage,
  overlay,
}: {
  renderPage: (id: V9MainPageId) => React.ReactNode;
  overlay?: React.ReactNode;
}) {
  const {
    view,
    transitionFrom,
    transitionDirection,
    finishTransition,
    overlayOpen,
    historyDrawerOpen,
    historyDrawerProgress,
    resolvedTheme,
    colors,
  } = useV9();
  const insets = useSafeAreaInsets();
  const { width: windowWidth } = useWindowDimensions();
  // Android 的 expo-blur 只采集「壁纸层」：整屏唯一不透明、且永远在浮层下面的底图。
  // 以前把页面内容也放进 target，别人（输入条 / 头部胶囊）再去采集列表，
  // 会采到透明区域或错位区域，渲染成一片死白；统一到壁纸后，
  // 头部胶囊、输入条、导航、面板拿到的是同一张底图，材质才真的一致。
  const wallpaperTargetRef = useRef<ComponentRef<typeof View>>(null);
  // 历史抽屉要盖住状态栏，而页面本身被安全区裁在状态栏下面，
  // 所以在 Shell 层补一条和抽屉同宽、同材质的「顶部接缝条」，跟着抽屉一起滑。
  const drawerWidth = getV9DrawerWidth(windowWidth);
  const drawerTranslateX = historyDrawerProgress.interpolate({
    inputRange: [0, 1],
    outputRange: [-drawerWidth, 0],
  });

  return (
    <V9BlurTargetProvider targetRef={wallpaperTargetRef}>
      <View testID="v9-shell" style={[styles.root, { backgroundColor: colors.bg }]}>
        <BlurTargetView
          ref={wallpaperTargetRef}
          testID="v9-blur-target"
          pointerEvents="none"
          style={styles.wallpaperTarget}
        >
          <V9Wallpaper />
        </BlurTargetView>
        <View style={[styles.content, { paddingTop: insets.top }]}>
          <View testID="v9-app" style={styles.app}>
            <V9PageTransition
              pageId={view}
              previousId={transitionFrom}
              direction={transitionDirection}
              onFinish={finishTransition}
              renderPage={renderPage}
            />
          </View>
        </View>
        {overlayOpen && !historyDrawerOpen && (
          <View
            testID="v9-status-dim"
            pointerEvents="none"
            style={[styles.statusDim, { height: insets.top }]}
          />
        )}
        {historyDrawerOpen && insets.top > 0 && (
          <Animated.View
            testID="v9-drawer-status-band"
            pointerEvents="none"
            style={[
              styles.drawerBand,
              {
                width: drawerWidth,
                height: insets.top,
                borderRightColor: V9_GLASS[resolvedTheme].hairline,
                transform: [{ translateX: drawerTranslateX }],
              },
            ]}
          >
            <V9GlassSurface
              mode={resolvedTheme}
              radius={0}
              radii={{ topRight: 28 }}
              edge={false}
              style={StyleSheet.absoluteFill}
            />
          </Animated.View>
        )}
        <View pointerEvents="box-none" style={[styles.navSlot, { bottom: insets.bottom }]}>
          <V9BottomNav />
        </View>
        {overlay}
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
  wallpaperTarget: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: 0,
    bottom: 0,
  },
  content: {
    flex: 1,
    minHeight: 0,
    zIndex: 1,
  },
  app: {
    flex: 1,
    minHeight: 0,
  },
  navSlot: {
    position: 'absolute',
    left: 0,
    right: 0,
    height: 63,
    zIndex: 6,
  },
  statusDim: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    zIndex: 19,
    backgroundColor: 'rgba(0,0,0,.58)',
  },
  drawerBand: {
    position: 'absolute',
    left: 0,
    top: 0,
    zIndex: 20,
    borderRightWidth: 1,
  },
});
