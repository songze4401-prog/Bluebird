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
  // sec / mut 原来与 ink 同色，层级只能靠字号；这里给真实的二级、三级灰阶。
  sec: 'rgba(21, 23, 21, 0.70)',
  mut: 'rgba(21, 23, 21, 0.55)',
  // soft / line 由暖灰改为冷调玻璃洗色，卡片内的徽标、分段、输入框统一成同一材质。
  soft: 'rgba(16, 40, 68, 0.055)',
  line: 'rgba(16, 40, 68, 0.08)',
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
  sec: 'rgba(241, 241, 236, 0.70)',
  mut: 'rgba(241, 241, 236, 0.55)',
  soft: '#2b2d30',
  line: 'rgba(241, 241, 236, 0.1)',
  up: '#74c795',
  down: '#ff8c7c',
  warn: '#e4bd78',
};

/**
 * 浮层玻璃：只给头部胶囊、输入条和底部导航这三块。
 * web 走 backdrop-filter，iOS 走 UIBlurEffect，Android 无 BlurTargetView 时
 * 自动退化成 tint 半透明层（视觉仍是同一套材质，只是没有背景虚化）。
 */
export const V9_GLASS = {
  light: {
    tint: 'rgba(255, 255, 255, 0.46)',
    // 输入卡需要比全局玻璃更白一档，和近白壁纸拉开「浮起来」的关系。
    tintStrong: 'rgba(255, 255, 255, 0.68)',
    blur: 24,
    // 原生 intensity 与 web 的 blur 半径不是同一量纲，分开给值。
    intensity: 62,
    edge: 'rgba(255, 255, 255, 0.62)',
    hairline: 'rgba(16, 40, 68, 0.07)',
    // 标题栏分割线：浅壁纸上 0.07 的 hairline 几乎看不见，单独给一条更实的线。
    divider: 'rgba(16, 40, 68, 0.22)',
    // 卡片外框用白色亮棱代替灰描边：灰线在浅壁纸上会变成「铁丝框」。
    cardEdge: 'rgba(255, 255, 255, 0.85)',
    // 需要与近白壁纸拉开边界的大卡片（文件卡）用一条浅描边，
    // 比 hairline 实一档，又不至于变成铁丝框。
    outline: 'rgba(16, 40, 68, 0.14)',
    // 卡片必须是不透明底：半透底 + overflow:hidden + elevation 时，
    // Android 的 elevation 阴影会从卡片内部透出来，卡片整体发灰、
    // 中间还会多出一块阴影没盖到的亮白矩形，也就是用户看到的「灰框」。
    // 浅壁纸上纯白与 82% 白几乎没有明度差，直接给实心白即可。
    card: '#ffffff',
    wash: 'rgba(16, 40, 68, 0.055)',
    washStrong: 'rgba(16, 40, 68, 0.08)',
    // 当前会话行：比悬停再深一档，配合左侧标识条。
    active: 'rgba(16, 40, 68, 0.12)',
    // 桌面左栏改成近实色：小字压在透壁纸上会发虚，导航区需要「落地」。
    rail: 'rgba(251, 252, 253, 0.94)',
    // 当前会话行：中性浅灰圆角块，不再用强调色竖条抢注意力。
    railSelected: 'rgba(0, 0, 0, 0.06)',
    // 模型回复的气泡底：浅色下就是白卡。
    bubble: '#ffffff',
  },
  dark: {
    tint: 'rgba(255, 255, 255, 0.06)',
    tintStrong: 'rgba(255, 255, 255, 0.06)',
    blur: 24,
    intensity: 34,
    edge: 'rgba(255, 255, 255, 0.14)',
    hairline: 'rgba(255, 255, 255, 0.08)',
    divider: 'rgba(255, 255, 255, 0.08)',
    cardEdge: 'rgba(255, 255, 255, 0.12)',
    outline: 'rgba(255, 255, 255, 0.16)',
    // 与浅色同理：暗色卡片用不透明底，避免阴影从卡片内部透出。
    // 中性灰，与壳层 #1b1c1c、对话页 #181818 同一套灰阶，不再偏蓝。
    card: '#202020',
    wash: 'rgba(255, 255, 255, 0.06)',
    washStrong: 'rgba(255, 255, 255, 0.1)',
    active: 'rgba(255, 255, 255, 0.12)',
    // 深色左栏用中性灰，与对话页的 #181818 浅黑同一套灰阶，不再偏蓝。
    rail: 'rgba(27, 28, 28, 0.94)',
    railSelected: 'rgba(255, 255, 255, 0.1)',
    // 模型回复的气泡底：深色下用中性灰，和壳层/卡片同一套灰阶（原来的 #2b323a 偏蓝）。
    // 比卡片 #202020 再亮一档，能一眼分出气泡，又不会抢过用户那条近白气泡。
    bubble: '#2c2c2c',
  },
} as const;

/**
 * 桌面外壳「框体」底色：标题栏与左栏共用同一块色。
 * 浅色纯白；深色用中性灰 #1b1c1c，让标题栏、主左栏、设置侧栏连成一块，
 * 并和对话页的 #181818 浅黑保持同一套灰阶（不再偏蓝）。
 */
export const V9_CHROME = {
  light: '#ffffff',
  dark: '#1b1c1c',
} as const;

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
  medium: 0.95,
  standard: 1,
  large: 1.12,
  xlarge: 1.25,
} as const;

export type V9FontSize = keyof typeof V9_FONT_SCALES;

/** 设置页字号选项：与 V9_FONT_SCALES 一一对应，顺序即展示顺序。 */
export const V9_FONT_SIZE_OPTIONS: readonly { id: V9FontSize; label: string }[] = [
  { id: 'small', label: '小号' },
  { id: 'medium', label: '中号' },
  { id: 'standard', label: '标准' },
  { id: 'large', label: '大号' },
  { id: 'xlarge', label: '超大' },
];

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
    css: 'background-image: radial-gradient(960px 600px at 6% -14%, rgba(141,189,240,.5), transparent 60%), radial-gradient(760px 480px at 102% -6%, rgba(251,233,198,.58), transparent 58%), radial-gradient(680px 520px at 98% 72%, rgba(166,220,200,.26), transparent 64%), linear-gradient(180deg, #fbfdff, #f5fafe 52%, #eaf2fa);',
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
  card: 20,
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
