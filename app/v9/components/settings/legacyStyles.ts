import { V9_DARK_COLORS, V9_GLASS } from '../../theme';
import { useV9 } from '../../V9Provider';
import { isV9DesktopLayout } from '../../desktop/detect';

/**
 * 旧设置子页的深色桥接。
 *
 * 这些页面的 StyleSheet 里写着浅色主题的字面量（白卡、近黑文字、冷灰洗色），
 * 在浅色下就是主题色本身。桌面端要支持深色，又不能为此重写十几页样式，
 * 所以按属性把字面量映射成深色 token；浅色样式原样保留，手机端不受影响。
 */

const COLOR_PROPS = new Set([
  'color',
  'backgroundColor',
  'borderColor',
  'borderTopColor',
  'borderBottomColor',
  'borderLeftColor',
  'borderRightColor',
  'borderStartColor',
  'borderEndColor',
  'shadowColor',
  'tintColor',
  'textDecorationColor',
]);

const dark = V9_DARK_COLORS;
const darkGlass = V9_GLASS.dark;

function mapColor(property: string, raw: string): string {
  const key = raw.toLowerCase().replace(/\s+/g, '');
  const isBackground = property === 'backgroundColor';

  if (property === 'shadowColor' && key === '#151715') return 'rgba(0, 0, 0, 0.55)';

  switch (key) {
    case '#151715':
      return isBackground ? dark.card : dark.ink;
    case '#ffffff':
      return isBackground ? darkGlass.card : dark.on;
    case '#5f635d':
      return dark.mut;
    case '#b23a2f':
      return dark.down;
    case '#9a9a98':
    case '#9a9d97':
    case '#8a8f8a':
      return isBackground ? dark.soft : dark.mut;
    case '#c7c7c7':
      return isBackground ? dark.soft : dark.line;
    case '#efefec':
      return isBackground ? dark.surface : dark.ink;
    case 'rgba(16,40,68,0.055)':
      return isBackground ? dark.soft : dark.mut;
    case 'rgba(16,40,68,0.08)':
      return isBackground ? dark.soft : dark.line;
    case 'rgba(21,23,21,.09)':
      return dark.line;
    case 'rgba(21,23,21,.36)':
      return 'rgba(0, 0, 0, 0.52)';
    default:
      return raw;
  }
}

type StyleMap = Record<string, object>;

export function createDarkStyleSheet<T extends StyleMap>(sheet: T): T {
  const result: Record<string, Record<string, unknown>> = {};
  for (const name of Object.keys(sheet)) {
    const source = sheet[name] as Record<string, unknown>;
    const next: Record<string, unknown> = {};
    for (const property of Object.keys(source)) {
      const value = source[property];
      next[property] = typeof value === 'string' && COLOR_PROPS.has(property)
        ? mapColor(property, value)
        : value;
    }
    result[name] = next;
  }
  return result as unknown as T;
}

/**
 * 只在桌面深色时启用桥接结果：手机端沿用原来的浅色样式，视觉零变化。
 */
export function useLegacyStyles<T>(light: T, dark: T): T {
  const { resolvedTheme } = useV9();
  return resolvedTheme === 'dark' && isV9DesktopLayout() ? dark : light;
}
