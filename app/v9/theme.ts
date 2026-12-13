export type V9ThemeMode = 'light' | 'dark';
export type V9ThemePreference = V9ThemeMode | 'system';
export type V9PageTransitionMode = 'default' | 'slide';

export interface V9Colors {
  bg: string;
  surface: string;
  card: string;
  on: string;
  ink: string;
  sec: string;
  mut: string;
  soft: string;
  line: string;
  up: string;
  down: string;
  warn: string;
}

export const V9_LIGHT_COLORS: V9Colors = {
  bg: '#f7f7f5',
  surface: '#ffffff',
  card: '#151715',
  on: '#ffffff',
  ink: '#151715',
  sec: '#151715',
  mut: '#151715',
  soft: '#efefec',
  line: 'rgba(21, 23, 21, 0.09)',
  up: '#2f7d50',
  down: '#b23a2f',
  warn: '#8a5d18',
};

export const V9_DARK_COLORS: V9Colors = {
  bg: '#17181a',
  surface: '#222427',
  card: '#ecece7',
  on: '#17181a',
  ink: '#f1f1ec',
  sec: '#f1f1ec',
  mut: '#f1f1ec',
  soft: '#2b2d30',
  line: 'rgba(241, 241, 236, 0.1)',
  up: '#74c795',
  down: '#ff8c7c',
  warn: '#e4bd78',
};

export const V9_ACCENTS = [
  { id: 'black', label: '黑色强调', value: '#151715' },
  { id: 'blue', label: '蓝色强调', value: '#3566a8' },
  { id: 'purple', label: '紫色强调', value: '#5a3f96' },
  { id: 'green', label: '绿色强调', value: '#276a46' },
  { id: 'pink', label: '粉色强调', value: '#9d3b60' },
  { id: 'orange', label: '橙色强调', value: '#9f5f25' },
] as const;

export type V9AccentId = (typeof V9_ACCENTS)[number]['id'];

export const V9_FONT_SCALES = {
  small: 0.9,
  standard: 1,
  large: 1.12,
} as const;

export type V9FontSize = keyof typeof V9_FONT_SCALES;

export const V9_FONT_FAMILY =
  '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';

export interface V9WallpaperSpec {
  id: 'default' | 'deep' | 'light' | 'custom';
  label: string;
  css: string;
}

export const V9_WALLPAPERS: readonly V9WallpaperSpec[] = [
  {
    id: 'default',
    label: '默认',
    css: 'background: #f7f7f5;',
  },
  {
    id: 'deep',
    label: '蓝色光晕',
    css: 'background-image: radial-gradient(ellipse at 30% 30%, rgba(130,185,255,.45), transparent 26%), radial-gradient(ellipse at 22% 18%, rgba(47,107,255,.85), transparent 62%), radial-gradient(ellipse at 86% 42%, rgba(55,182,255,.5), transparent 46%), radial-gradient(ellipse at 50% 90%, rgba(56,70,178,.55), transparent 62%), linear-gradient(180deg, #060913, #0b1226);',
  },
  {
    id: 'light',
    label: '冰蓝',
    css: 'background-image: radial-gradient(ellipse at 30% 30%, rgba(255,255,255,.55), transparent 26%), radial-gradient(ellipse at 24% 20%, rgba(70,120,250,.38), transparent 60%), radial-gradient(ellipse at 85% 45%, rgba(90,175,255,.3), transparent 46%), radial-gradient(ellipse at 50% 90%, rgba(130,150,248,.3), transparent 60%), linear-gradient(180deg, #e1e9f7, #ccdcef);',
  },
  {
    id: 'custom',
    label: '自定义',
    css: 'background-size: cover;',
  },
];

export type V9WallpaperId = V9WallpaperSpec['id'];

export const V9_ICON_DEFAULTS = {
  size: 20,
  smallSize: 16,
  strokeWidth: 1.8,
} as const;

export const V9_RADII = {
  phone: 44,
  sheet: 28,
  attachment: 24,
  message: 18,
  card: 16,
  control: 12,
  icon: 11,
  bubbleTail: 4,
  pill: 999,
} as const;

export const V9_SPACING = {
  xxs: 2,
  xs: 4,
  sm: 6,
  md: 8,
  lg: 10,
  xl: 12,
  xxl: 14,
  xxxl: 16,
  gutter: 18,
  roomy: 20,
  wide: 24,
} as const;

export const V9_SIZES = {
  identity: 72,
  navHeight: 48,
  avatarBubble: 68,
  avatar: 56,
  statusDot: 14,
  drawerWidth: 320,
  attachmentSheet: 232,
  keyboard: 288,
  icon: 20,
  iconSmall: 16,
} as const;

export const V9_DURATIONS = {
  drawer: 280,
  navHide: 200,
  slide: 260,
  reveal: 220,
  preview: 220,
  toast: 2200,
} as const;

export const V9_LIGHT_SHADOWS = {
  lg: '0 14px 34px rgba(21, 23, 21, 0.08), 0 2px 8px rgba(21, 23, 21, 0.04)',
  md: '0 7px 18px rgba(21, 23, 21, 0.07), 0 1px 4px rgba(21, 23, 21, 0.04)',
  card: '0 12px 28px rgba(21, 23, 21, 0.18), 0 2px 8px rgba(21, 23, 21, 0.1)',
} as const;

export const V9_DARK_SHADOWS = {
  lg: '0 16px 38px rgba(0, 0, 0, 0.28), 0 2px 8px rgba(0, 0, 0, 0.2)',
  md: '0 8px 20px rgba(0, 0, 0, 0.24), 0 1px 4px rgba(0, 0, 0, 0.18)',
  card: '0 14px 32px rgba(0, 0, 0, 0.34), 0 2px 8px rgba(0, 0, 0, 0.22)',
} as const;

export function getV9Colors(mode: V9ThemeMode): V9Colors {
  return mode === 'dark' ? V9_DARK_COLORS : V9_LIGHT_COLORS;
}

/**
 * 抽屉宽度：窄屏按 0.82 缩放，宽屏封顶设计值。
 * 聊天主层位移与抽屉本体必须共用这一个函数，否则 360pt 屏会差出约 25pt。
 * 旋转/首帧拿到非法宽度时回退设计值，避免出现 0 宽抽屉。
 */
export function getV9DrawerWidth(windowWidth: number): number {
  if (!Number.isFinite(windowWidth) || windowWidth <= 0) return V9_SIZES.drawerWidth;
  return Math.min(V9_SIZES.drawerWidth, windowWidth * 0.82);
}

/**
 * 深色主题叠浅色壁纸时的可读性底衬。
 * light（冰蓝渐变）和 custom（可能是纯白图）会把浅色 ink/图标淹没，
 * 按背景亮度加深底层；deep 本身是深底，default 用主题背景，都不重复压暗。
 */
export function getV9WallpaperScrim(mode: V9ThemeMode, wallpaper: V9WallpaperId): string | null {
  if (mode !== 'dark') return null;
  return wallpaper === 'light' || wallpaper === 'custom' ? 'rgba(6, 9, 19, 0.62)' : null;
}

export function getV9Accent(id: V9AccentId) {
  return V9_ACCENTS.find((accent) => accent.id === id) ?? V9_ACCENTS[0];
}
