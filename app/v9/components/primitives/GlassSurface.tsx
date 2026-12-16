import React, { createContext, useContext, type ComponentRef, type ReactNode, type RefObject } from 'react';
import { Platform, StyleSheet, View, type StyleProp, type ViewStyle } from 'react-native';
import { BlurView } from 'expo-blur';

import { V9_GLASS, type V9ThemeMode } from '../../theme';

export type V9BlurTargetRef = RefObject<ComponentRef<typeof View> | null>;

const V9BlurTargetContext = createContext<V9BlurTargetRef | null>(null);

/**
 * Android 的 expo-blur 必须拿到一个 BlurTargetView 才能取到背景位图，
 * 否则只渲染 tint 半透明层。Shell 用这个 Provider 把 target ref 往下传，
 * 头部胶囊、输入条和底部导航再各自取用。
 */
export function V9BlurTargetProvider({
  targetRef,
  children,
}: {
  targetRef: V9BlurTargetRef;
  children: ReactNode;
}) {
  return <V9BlurTargetContext.Provider value={targetRef}>{children}</V9BlurTargetContext.Provider>;
}

/**
 * 一层跨端玻璃：web 用 backdrop-filter 拿到模糊 + 饱和度，
 * iOS 用 expo-blur 的 UIBlurEffect，Android 走 BlurTargetView 指向的背景虚化
 * （SDK 31 以下由 expo-blur 自动退回 tint 半透明层）。
 *
 * 只给头部胶囊、输入条、底部导航这三块浮层用，卡片不要叠玻璃。
 */
export type V9GlassRadii = {
  topLeft?: number;
  topRight?: number;
  bottomLeft?: number;
  bottomRight?: number;
};

function glassShape(radius: number, radii?: V9GlassRadii): ViewStyle {
  if (!radii) return { borderRadius: radius };
  return {
    borderTopLeftRadius: radii.topLeft ?? 0,
    borderTopRightRadius: radii.topRight ?? 0,
    borderBottomLeftRadius: radii.bottomLeft ?? 0,
    borderBottomRightRadius: radii.bottomRight ?? 0,
  };
}

export function V9GlassSurface({
  mode,
  radius,
  radii,
  style,
  children,
  testID,
  edge = true,
  tint,
}: {
  mode: V9ThemeMode;
  radius: number;
  /** 只圆某几个角时用（例如抽屉只圆右侧上下两角）。给了它就不再使用 radius。 */
  radii?: V9GlassRadii;
  style?: StyleProp<ViewStyle>;
  children?: ReactNode;
  testID?: string;
  /** 需要贴着另一块玻璃「融」在一起时关掉亮棱，否则会画出一道独立轮廓。 */
  edge?: boolean;
  /** 想比全局 tint 更白/更暗的单块玻璃（如输入卡）用它覆盖，仅 web 生效。 */
  tint?: string;
}) {
  const glass = V9_GLASS[mode];
  // web 的 backdrop-filter 层可以单独覆盖底色；原生 BlurView 仍走 intensity。
  const tintColor = tint ?? glass.tint;
  const blurTarget = useContext(V9BlurTargetContext);
  const shape = glassShape(radius, radii);

  return (
    <View testID={testID} style={[style, shape]}>
      <View
        pointerEvents="none"
        style={[StyleSheet.absoluteFill, shape, { overflow: 'hidden' }]}
      >
        {Platform.OS === 'web' ? (
          <View
            // backdropFilter 只存在于 web 样式表，ViewStyle 类型里没有。
            style={[
              StyleSheet.absoluteFill,
              {
                backgroundColor: tintColor,
                backdropFilter: `blur(${glass.blur}px) saturate(190%)`,
              } as unknown as ViewStyle,
            ]}
          />
        ) : (
          <BlurView
            intensity={glass.intensity}
            tint={mode === 'dark' ? 'dark' : 'light'}
            style={StyleSheet.absoluteFill}
            {...(Platform.OS === 'android'
              ? { blurTarget: blurTarget ?? undefined, blurMethod: 'dimezisBlurViewSdk31Plus' as const }
              : null)}
          />
        )}
      </View>
      {edge && (
        <View
          pointerEvents="none"
          style={[StyleSheet.absoluteFill, shape, { borderWidth: 1, borderColor: glass.edge }]}
        />
      )}
      {children}
    </View>
  );
}
