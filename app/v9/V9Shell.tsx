import React from 'react';
import { StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { V9BottomNav } from './components/primitives/BottomNav';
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

  return (
    <View testID="v9-shell" style={[styles.root, { backgroundColor: colors.bg }]}>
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
      <View pointerEvents="box-none" style={[styles.navSlot, { bottom: insets.bottom }]}>
        <V9BottomNav />
      </View>
      {overlayOpen && !historyDrawerOpen && (
        <View
          testID="v9-status-dim"
          pointerEvents="none"
          style={[styles.statusDim, { height: insets.top }]}
        />
      )}
      {overlay}
      <V9Toast />
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minHeight: 0,
    overflow: 'hidden',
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
