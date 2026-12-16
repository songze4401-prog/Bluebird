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

// 默认壁纸：晴天窗边。
// 原生端不用 RadialGradient——百分比半径在 Android 上几乎不出色，
// 壁纸会退化成一张近白的平渐变，玻璃卡片就没有可透的明暗。
// 这里用斜向 LinearGradient 模拟三团柔光，跨端表现一致。
// 浅色默认壁纸要「透」：底色从冷灰蓝提到近白，柔光提饱和、降覆盖，
// 否则大面积低彩度灰蓝叠玻璃后整窗发雾。
const SKY_LIGHT_GLOWS = [
  { id: 'sky-1', x1: '0%', y1: '0%', x2: '66%', y2: '52%', color: '#8dbdf0', opacity: 0.5 },
  { id: 'sky-2', x1: '100%', y1: '100%', x2: '42%', y2: '48%', color: '#fbe9c6', opacity: 0.55 },
  { id: 'sky-3', x1: '94%', y1: '22%', x2: '34%', y2: '34%', color: '#a6dcc8', opacity: 0.26 },
] as const;

const SKY_DARK_GLOWS = [
  { id: 'sky-dark-1', x1: '0%', y1: '0%', x2: '70%', y2: '56%', color: '#5684be', opacity: 0.2 },
  { id: 'sky-dark-2', x1: '100%', y1: '100%', x2: '40%', y2: '44%', color: '#408478', opacity: 0.14 },
] as const;

const WEB_BACKGROUNDS = {
  deep: 'radial-gradient(ellipse at 30% 30%, rgba(130,185,255,.45), transparent 26%), radial-gradient(ellipse at 22% 18%, rgba(47,107,255,.85), transparent 62%), radial-gradient(ellipse at 86% 42%, rgba(55,182,255,.5), transparent 46%), radial-gradient(ellipse at 50% 90%, rgba(56,70,178,.55), transparent 62%), linear-gradient(180deg, #060913, #0b1226)',
  light: 'radial-gradient(ellipse at 30% 30%, rgba(255,255,255,.55), transparent 26%), radial-gradient(ellipse at 24% 20%, rgba(70,120,250,.38), transparent 60%), radial-gradient(ellipse at 85% 45%, rgba(90,175,255,.3), transparent 46%), radial-gradient(ellipse at 50% 90%, rgba(130,150,248,.3), transparent 60%), linear-gradient(180deg, #e1e9f7, #ccdcef)',
} as const;

const SKY_WEB_BACKGROUND =
  'radial-gradient(960px 600px at 6% -14%, rgba(141,189,240,.5), transparent 60%), radial-gradient(760px 480px at 102% -6%, rgba(251,233,198,.58), transparent 58%), radial-gradient(680px 520px at 98% 72%, rgba(166,220,200,.26), transparent 64%), linear-gradient(180deg, #fbfdff, #f5fafe 52%, #eaf2fa)';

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
    const dark = resolvedTheme === 'dark';
    const glows = dark ? SKY_DARK_GLOWS : SKY_LIGHT_GLOWS;

    if (Platform.OS === 'web') {
      return dark ? (
        <View
          testID={testID}
          style={[
            styles.fill,
            { backgroundColor: colors.bg },
            {
              backgroundImage:
                'radial-gradient(ellipse at 8% -10%, rgba(86,132,190,.16), transparent 60%), radial-gradient(ellipse at 100% 102%, rgba(64,132,120,.12), transparent 62%)',
            } as unknown as ViewStyle,
          ]}
        />
      ) : (
        <View
          testID={testID}
          style={[styles.fill, { backgroundImage: SKY_WEB_BACKGROUND } as unknown as ViewStyle]}
        />
      );
    }

    return (
      <View testID={testID} style={styles.fill}>
        <Svg width="100%" height="100%">
          <Defs>
            <LinearGradient id="sky-base" x1="0%" y1="0%" x2="0%" y2="100%">
              <Stop offset="0%" stopColor={dark ? '#0d1218' : '#fbfdff'} />
              <Stop offset="58%" stopColor={dark ? '#0a0e14' : '#f5fafe'} />
              <Stop offset="100%" stopColor={dark ? '#090c11' : '#eaf2fa'} />
            </LinearGradient>
            {glows.map((glow) => (
              <LinearGradient
                key={glow.id}
                id={glow.id}
                x1={glow.x1}
                y1={glow.y1}
                x2={glow.x2}
                y2={glow.y2}
              >
                <Stop offset="0%" stopColor={glow.color} stopOpacity={glow.opacity} />
                <Stop offset="100%" stopColor={glow.color} stopOpacity={0} />
              </LinearGradient>
            ))}
          </Defs>
          <Rect width="100%" height="100%" fill="url(#sky-base)" />
          {glows.map((glow) => (
            <Rect key={glow.id} width="100%" height="100%" fill={`url(#${glow.id})`} />
          ))}
        </Svg>
      </View>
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
