import React, { useEffect, useState } from 'react';
import { Animated, Platform, StyleSheet, Text } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { V9_RADII } from '../../theme';
import { useV9 } from '../../V9Provider';

export function V9Toast() {
  const { toast, colors, keyboardOpen, keyboardHeight } = useV9();
  const insets = useSafeAreaInsets();
  const [progress] = useState(() => new Animated.Value(0));

  useEffect(() => {
    Animated.timing(progress, {
      toValue: toast ? 1 : 0,
      duration: 160,
      useNativeDriver: Platform.OS !== 'web',
    }).start();
  }, [progress, toast]);

  if (!toast) return null;

  return (
    <Animated.View
      testID="v9-toast"
      pointerEvents="none"
      style={[
        styles.toast,
        {
          bottom: insets.bottom + (keyboardOpen ? (Platform.OS === 'web' ? 306 : keyboardHeight + 12) : 74),
          backgroundColor: colors.card,
          opacity: progress,
          transform: [
            { translateX: '-50%' },
            {
              translateY: progress.interpolate({
                inputRange: [0, 1],
                outputRange: [10, 0],
              }),
            },
          ],
        },
      ]}
    >
      <Text style={[styles.text, { color: colors.on }]}>{toast}</Text>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  toast: {
    position: 'absolute',
    left: '50%',
    zIndex: 40,
    alignSelf: 'center',
    maxWidth: 360,
    paddingHorizontal: 13,
    paddingVertical: 10,
    borderRadius: V9_RADII.control,
    shadowColor: '#151715',
    shadowOpacity: 0.18,
    shadowRadius: 28,
    shadowOffset: { width: 0, height: 12 },
    elevation: 10,
  },
  text: {
    fontSize: 11,
    textAlign: 'center',
  },
});
