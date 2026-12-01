import React, { useEffect, useState } from 'react';
import { Animated, Platform, StyleSheet, View } from 'react-native';

import type { V9MainPageId } from '../../navigation';
import { V9_DURATIONS } from '../../theme';

const FILL = {
  position: 'absolute',
  left: 0,
  right: 0,
  top: 0,
  bottom: 0,
} as const;

export function V9PageTransition({
  pageId,
  previousId,
  direction,
  onFinish,
  renderPage,
}: {
  pageId: V9MainPageId;
  previousId: V9MainPageId | null;
  direction: 'next' | 'prev' | null;
  onFinish: () => void;
  renderPage: (id: V9MainPageId) => React.ReactNode;
}) {
  const [width, setWidth] = useState(0);
  const [progress] = useState(() => new Animated.Value(1));

  useEffect(() => {
    if (!previousId) return;
    progress.setValue(0);
    Animated.timing(progress, {
      toValue: 1,
      duration: V9_DURATIONS.slide,
      useNativeDriver: Platform.OS !== 'web',
    }).start(onFinish);
  }, [onFinish, previousId, progress]);

  const previousOffset = previousId
    ? progress.interpolate({
        inputRange: [0, 1],
        outputRange: [0, direction === 'next' ? -width : width],
      })
    : 0;
  const currentOffset = previousId
    ? progress.interpolate({
        inputRange: [0, 1],
        outputRange: [direction === 'next' ? width : -width, 0],
      })
    : 0;

  return (
    <View
      testID="v9-page-host"
      style={styles.host}
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
    >
      {previousId && (
        <Animated.View
          testID={`v9-page-leaving-${previousId}`}
          pointerEvents="none"
          style={[styles.page, { transform: [{ translateX: previousOffset }] }]}
        >
          {renderPage(previousId)}
        </Animated.View>
      )}
      <Animated.View
        testID={`v9-page-${pageId}`}
        style={[styles.page, { transform: [{ translateX: currentOffset }] }]}
      >
        {renderPage(pageId)}
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  host: {
    flex: 1,
    minHeight: 0,
    overflow: 'hidden',
  },
  page: FILL,
});
