import React, { useRef, type ComponentRef } from 'react';
import { StyleSheet, View } from 'react-native';
import { BlurTargetView } from 'expo-blur';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { V9BottomNav } from './components/primitives/BottomNav';
import { V9BlurTargetProvider } from './components/primitives/GlassSurface';
import { V9PageTransition } from './components/primitives/PageTransition';
import { V9Toast } from './components/primitives/Toast';
import { V9Wallpaper } from './components/primitives/Wallpaper';
import type { V9MainPageId } from './navigation';
import { useV9 } from './V9Provider';

export function V9Shell({
  renderPage,
  overlay,
}: {
  renderPage: (id: V9MainPageId) => React.ReactNode;
  overlay?: React.ReactNode;
}) {
  const { view, transitionFrom, transitionDirection, finishTransition, overlayOpen, historyDrawerOpen, colors } = useV9();
  const insets = useSafeAreaInsets();
  // Android 的 expo-blur 需要明确的背景采集区域：壁纸和页面内容放进去，
  // 浮层（导航、抽屉、Toast）留在外面，否则会把自身也拍进模糊里。
  const blurTargetRef = useRef<ComponentRef<typeof View>>(null);

  return (
    <V9BlurTargetProvider targetRef={blurTargetRef}>
      <View testID="v9-shell" style={[styles.root, { backgroundColor: colors.bg }]}>
        <BlurTargetView ref={blurTargetRef} testID="v9-blur-target" style={styles.target}>
          <V9Wallpaper />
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
        </BlurTargetView>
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
  target: {
    flex: 1,
    minHeight: 0,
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
});
