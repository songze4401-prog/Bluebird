import React from 'react';
import { SvgXml } from 'react-native-svg';

import {
  V9_ICON_DEFINITIONS,
  type V9IconName,
} from './icon-data';

export { V9_ICON_DEFINITIONS, V9_ICON_NAMES } from './icon-data';
export type { V9IconName } from './icon-data';

export interface V9IconProps {
  name: V9IconName;
  size?: number;
  color?: string;
  strokeWidth?: number;
  testID?: string;
}

function escapeXmlAttribute(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

export function buildV9IconXml(
  name: V9IconName,
  color: string,
  size = 24,
  strokeWidth = 1.8
): string {
  const definition = V9_ICON_DEFINITIONS[name];
  const rootAttributes: Record<string, string> = {
    xmlns: 'http://www.w3.org/2000/svg',
    width: String(size),
    height: String(size),
    viewBox: definition.viewBox,
    fill: 'none',
    stroke: color,
    'stroke-width': String(strokeWidth),
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    ...definition.attributes,
  };

  const attributes = Object.entries(rootAttributes)
    .map(([key, value]) => `${key}="${escapeXmlAttribute(value.replaceAll('currentColor', color))}"`)
    .join(' ');
  const inner = definition.inner.replaceAll('currentColor', color);

  return `<svg ${attributes}>${inner}</svg>`;
}

export function V9Icon({
  name,
  size = 20,
  color = '#151715',
  strokeWidth = 1.8,
  testID,
}: V9IconProps) {
  return (
    <SvgXml
      xml={buildV9IconXml(name, color, size, strokeWidth)}
      width={size}
      height={size}
      testID={testID}
    />
  );
}
