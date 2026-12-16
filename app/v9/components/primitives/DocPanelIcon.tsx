import React from 'react';
import Svg, { Path, Rect } from 'react-native-svg';

/**
 * 右侧预览面板图标：圆角矩形 + 右侧分隔线，与左侧栏开关图标镜像对称。
 * 标题栏常驻开关和面板头部都用这一枚，保证是同一个「面板」语义。
 */
export function V9DocPanelIcon({ size, color }: { size: number; color: string }) {
  return (
    <Svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke={color}
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <Rect x={3} y={4.5} width={18} height={15} rx={3} />
      <Path d="M15 4.5v15" />
    </Svg>
  );
}
