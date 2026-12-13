import React, { type ReactNode } from 'react';
import { Platform, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import { BlurView } from 'expo-blur';

import { V9_GLASS, type V9ThemeMode } from '../../theme';

/**
 * 一层跨端玻璃：web 用 backdrop-filter 拿到模糊 + 饱和度，
 * iOS 用 expo-blur 的 UIBlurEffect。Android 在没接 BlurTargetView 时
 * expo-blur 只渲染 tint 半透明层，材质语义一致，只是没有背景虚化。
 *
 * 只给头部胶囊、输入条、底部导航这三块浮层用，卡片不要叠玻璃。
 */
export function V9GlassSurface({
  mode,
  radius,
  style,
  children,
  testID,
}: {
  mode: V9ThemeMode;
  radius: number;
  style?: StyleProp<ViewStyle>;
  children?: ReactNode;
  testID?: string;
}) {
  const glass = V9_GLASS[mode];

  return (
    <View testID={testID} style={[style, { borderRadius: radius }]}>
      <View
        pointerEvents="none"
        style={[StyleSheet.absoluteFill, { borderRadius: radius, overflow: 'hidden' }]}
      >
        {Platform.OS === 'web' ? (
          <View
            // backdropFilter 只存在于 web 样式表，ViewStyle 类型里没有。
            style={[
              StyleSheet.absoluteFill,
              {
                backgroundColor: glass.tint,
                backdropFilter: `blur(${glass.blur}px) saturate(190%)`,
              } as unknown as ViewStyle,
            ]}
          />
        ) : (
          <BlurView
            intensity={glass.intensity}
            tint={mode === 'dark' ? 'dark' : 'light'}
            style={StyleSheet.absoluteFill}
          />
        )}
      </View>
      <View
        pointerEvents="none"
        style={[
          StyleSheet.absoluteFill,
          { borderRadius: radius, borderWidth: 1, borderColor: glass.edge },
        ]}
      />
      {children}
    </View>
  );
}
