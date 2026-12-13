import React from 'react';
import { Image, Platform, StyleSheet, View, type ViewStyle } from 'react-native';
import Svg, {
  Defs,
  LinearGradient,
  RadialGradient,
  Rect,
  Stop,
} from 'react-native-svg';

import type { V9WallpaperId } from '../../theme';
import { getV9WallpaperScrim } from '../../theme';
import { useV9 } from '../../V9Provider';

interface RadialLayer {
  id: string;
  cx: string;
  cy: string;
  color: string;
  opacity: number;
  end: string;
}

const DEEP_LAYERS: RadialLayer[] = [
  { id: 'deep-1', cx: '30%', cy: '30%', color: '#82b9ff', opacity: 0.45, end: '26%' },
  { id: 'deep-2', cx: '22%', cy: '18%', color: '#2f6bff', opacity: 0.85, end: '62%' },
  { id: 'deep-3', cx: '86%', cy: '42%', color: '#37b6ff', opacity: 0.5, end: '46%' },
  { id: 'deep-4', cx: '50%', cy: '90%', color: '#3846b2', opacity: 0.55, end: '62%' },
];

const LIGHT_LAYERS: RadialLayer[] = [
  { id: 'light-1', cx: '30%', cy: '30%', color: '#ffffff', opacity: 0.55, end: '26%' },
  { id: 'light-2', cx: '24%', cy: '20%', color: '#4678fa', opacity: 0.38, end: '60%' },
  { id: 'light-3', cx: '85%', cy: '45%', color: '#5aafff', opacity: 0.3, end: '46%' },
  { id: 'light-4', cx: '50%', cy: '90%', color: '#8296f8', opacity: 0.3, end: '60%' },
];

const WEB_BACKGROUNDS = {
  deep: 'radial-gradient(ellipse at 30% 30%, rgba(130,185,255,.45), transparent 26%), radial-gradient(ellipse at 22% 18%, rgba(47,107,255,.85), transparent 62%), radial-gradient(ellipse at 86% 42%, rgba(55,182,255,.5), transparent 46%), radial-gradient(ellipse at 50% 90%, rgba(56,70,178,.55), transparent 62%), linear-gradient(180deg, #060913, #0b1226)',
  light: 'radial-gradient(ellipse at 30% 30%, rgba(255,255,255,.55), transparent 26%), radial-gradient(ellipse at 24% 20%, rgba(70,120,250,.38), transparent 60%), radial-gradient(ellipse at 85% 45%, rgba(90,175,255,.3), transparent 46%), radial-gradient(ellipse at 50% 90%, rgba(130,150,248,.3), transparent 60%), linear-gradient(180deg, #e1e9f7, #ccdcef)',
} as const;

export function V9Wallpaper({
  id,
  customUri,
  testID = 'v9-wallpaper',
}: {
  id?: V9WallpaperId;
  customUri?: string | null;
  testID?: string;
}) {
  const { wallpaper, customWallpaperUri, colors, resolvedTheme } = useV9();
  const activeId = id ?? wallpaper;
  const activeCustomUri = customUri === undefined ? customWallpaperUri : customUri;
  // 深色主题下浅壁纸会吞掉浅色图标/文字：叠一层可读性底衬（deep/default 不叠）。
  const scrim = getV9WallpaperScrim(resolvedTheme, activeId);
  const scrimLayer = scrim ? (
    <View
      testID={`${testID}-scrim`}
      pointerEvents="none"
      style={[styles.fill, { backgroundColor: scrim }]}
    />
  ) : null;

  if (activeId === 'custom') {
    return (
      <>
        {activeCustomUri ? (
          <Image testID={testID} source={{ uri: activeCustomUri }} style={styles.fill} />
        ) : (
          <View testID={testID} style={[styles.fill, { backgroundColor: colors.bg }]} />
        )}
        {scrimLayer}
      </>
    );
  }

  if (activeId === 'default') {
    return (
      <>
        <View testID={testID} style={[styles.fill, { backgroundColor: colors.bg }]} />
        {scrimLayer}
      </>
    );
  }

  if (Platform.OS === 'web') {
    return (
      <>
        <View
          testID={testID}
          // backgroundImage 是 web-only CSS 属性，React Native 的 ViewStyle 类型里没有；
          // 冻结模板在 web 上依赖它渲染渐变壁纸，因此这里显式双重断言绕过类型检查。
          style={[styles.fill, { backgroundImage: WEB_BACKGROUNDS[activeId] } as unknown as ViewStyle]}
        />
        {scrimLayer}
      </>
    );
  }

  const deep = activeId === 'deep';
  const layers = deep ? DEEP_LAYERS : LIGHT_LAYERS;

  return (
    <>
      <View testID={testID} style={styles.fill}>
        <Svg width="100%" height="100%">
          <Defs>
            <LinearGradient id={`${activeId}-base`} x1="0%" y1="0%" x2="0%" y2="100%">
              <Stop offset="0%" stopColor={deep ? '#060913' : '#e1e9f7'} />
              <Stop offset="100%" stopColor={deep ? '#0b1226' : '#ccdcef'} />
            </LinearGradient>
            {layers.map((layer) => (
              <RadialGradient
                key={layer.id}
                id={layer.id}
                cx={layer.cx}
                cy={layer.cy}
                fx={layer.cx}
                fy={layer.cy}
                rx="100%"
                ry="100%"
              >
                <Stop offset="0%" stopColor={layer.color} stopOpacity={layer.opacity} />
                <Stop offset={layer.end} stopColor={layer.color} stopOpacity={0} />
              </RadialGradient>
            ))}
          </Defs>
          <Rect width="100%" height="100%" fill={`url(#${activeId}-base)`} />
          {layers.map((layer) => (
            <Rect key={layer.id} width="100%" height="100%" fill={`url(#${layer.id})`} />
          ))}
        </Svg>
      </View>
      {scrimLayer}
    </>
  );
}

const FILL = {
  position: 'absolute',
  left: 0,
  right: 0,
  top: 0,
  bottom: 0,
} as const;

const styles = StyleSheet.create({
  fill: FILL,
});
