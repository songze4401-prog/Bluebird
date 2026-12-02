import React, { useEffect, useState } from 'react';
import { Animated, Platform, StyleSheet, Text, View } from 'react-native';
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
    <View
      pointerEvents="none"
      style={[
        styles.layer,
        { bottom: insets.bottom + (keyboardOpen ? (Platform.OS === 'web' ? 306 : keyboardHeight + 12) : 74) },
      ]}
    >
      <Animated.View
        testID="v9-toast"
        style={[
          styles.toast,
          {
            backgroundColor: colors.card,
            // 用户要求任何场景都不显示 toast；保留节点供交互/测试，但始终透明。
            opacity: 0,
            transform: [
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
    </View>
  );
}

const styles = StyleSheet.create({
  // 居中交给外层 flex 图层：Animated.View 的 transform 里不能出现字符串
  // （'-50%' 会被原生动画驱动按 double 解析并崩溃）。
  layer: {
    position: 'absolute',
    left: 0,
    right: 0,
    zIndex: 40,
    alignItems: 'center',
  },
  toast: {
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
