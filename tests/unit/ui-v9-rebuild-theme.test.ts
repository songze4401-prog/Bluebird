/// <reference types="jest" />

import {
  V9_ACCENTS,
  V9_DARK_COLORS,
  V9_DARK_SHADOWS,
  V9_DURATIONS,
  V9_FONT_FAMILY,
  V9_FONT_SCALES,
  V9_ICON_DEFAULTS,
  V9_LIGHT_COLORS,
  V9_LIGHT_SHADOWS,
  V9_RADII,
  V9_SIZES,
  V9_WALLPAPERS,
  getV9DrawerWidth,
  getV9WallpaperScrim,
} from '../../app/v9/theme';

describe('v9 设计令牌', () => {
  it('锁定浅色主题颜色', () => {
    expect(V9_LIGHT_COLORS).toMatchObject({
      bg: '#f7f7f5',
      surface: '#ffffff',
      card: '#151715',
      on: '#ffffff',
      ink: '#151715',
      sec: 'rgba(21, 23, 21, 0.70)',
      mut: 'rgba(21, 23, 21, 0.55)',
      soft: 'rgba(16, 40, 68, 0.055)',
      line: 'rgba(16, 40, 68, 0.08)',
      up: '#2f7d50',
      down: '#b23a2f',
      warn: '#8a5d18',
    });
  });

  it('锁定深色主题颜色', () => {
    expect(V9_DARK_COLORS).toMatchObject({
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
    });
  });

  it('保留 6 个强调色及顺序', () => {
    expect(V9_ACCENTS).toEqual([
      { id: 'black', label: '黑色强调', value: '#151715' },
      { id: 'blue', label: '蓝色强调', value: '#3566a8' },
      { id: 'purple', label: '紫色强调', value: '#5a3f96' },
      { id: 'green', label: '绿色强调', value: '#276a46' },
      { id: 'pink', label: '粉色强调', value: '#9d3b60' },
      { id: 'orange', label: '橙色强调', value: '#9f5f25' },
    ]);
  });

  it('锁定五档字号、四个壁纸状态和渐变定义', () => {
    expect(V9_FONT_SCALES).toEqual({ small: 0.9, medium: 0.95, standard: 1, large: 1.12, xlarge: 1.25 });
    expect(V9_WALLPAPERS.map((wallpaper) => wallpaper.id)).toEqual([
      'default',
      'deep',
      'light',
      'custom',
    ]);
    expect(V9_WALLPAPERS.find((wallpaper) => wallpaper.id === 'deep')?.css).toBe(
      'background-image: radial-gradient(ellipse at 30% 30%, rgba(130,185,255,.45), transparent 26%), radial-gradient(ellipse at 22% 18%, rgba(47,107,255,.85), transparent 62%), radial-gradient(ellipse at 86% 42%, rgba(55,182,255,.5), transparent 46%), radial-gradient(ellipse at 50% 90%, rgba(56,70,178,.55), transparent 62%), linear-gradient(180deg, #060913, #0b1226);'
    );
    expect(V9_WALLPAPERS.find((wallpaper) => wallpaper.id === 'light')?.css).toBe(
      'background-image: radial-gradient(ellipse at 30% 30%, rgba(255,255,255,.55), transparent 26%), radial-gradient(ellipse at 24% 20%, rgba(70,120,250,.38), transparent 60%), radial-gradient(ellipse at 85% 45%, rgba(90,175,255,.3), transparent 46%), radial-gradient(ellipse at 50% 90%, rgba(130,150,248,.3), transparent 60%), linear-gradient(180deg, #e1e9f7, #ccdcef);'
    );
  });

  it('锁定阴影、尺寸和系统字体栈', () => {
    expect(V9_LIGHT_SHADOWS).toEqual({
      lg: '0 14px 34px rgba(21, 23, 21, 0.08), 0 2px 8px rgba(21, 23, 21, 0.04)',
      md: '0 7px 18px rgba(21, 23, 21, 0.07), 0 1px 4px rgba(21, 23, 21, 0.04)',
      card: '0 12px 28px rgba(21, 23, 21, 0.18), 0 2px 8px rgba(21, 23, 21, 0.1)',
    });
    expect(V9_DARK_SHADOWS).toEqual({
      lg: '0 16px 38px rgba(0, 0, 0, 0.28), 0 2px 8px rgba(0, 0, 0, 0.2)',
      md: '0 8px 20px rgba(0, 0, 0, 0.24), 0 1px 4px rgba(0, 0, 0, 0.18)',
      card: '0 14px 32px rgba(0, 0, 0, 0.34), 0 2px 8px rgba(0, 0, 0, 0.22)',
    });
    expect(V9_SIZES).toMatchObject({
      identity: 72,
      navHeight: 48,
      avatarBubble: 68,
      avatar: 56,
      statusDot: 14,
      drawerWidth: 320,
      attachmentSheet: 232,
      keyboard: 288,
    });
    expect(V9_FONT_FAMILY).toContain('PingFang SC');
    expect(V9_FONT_FAMILY).toContain('Microsoft YaHei');
    expect(V9_ICON_DEFAULTS).toEqual({ size: 20, smallSize: 16, strokeWidth: 1.8 });
  });

  it('锁定关键圆角与动画时长', () => {
    expect(V9_RADII).toMatchObject({
      phone: 44,
      sheet: 28,
      attachment: 24,
      message: 18,
      card: 20,
    });
    expect(V9_DURATIONS).toMatchObject({
      drawer: 280,
      slide: 260,
      reveal: 220,
      navHide: 200,
      toast: 2200,
    });
  });
});

describe('v9 响应式与可读性（阶段 4）', () => {
  it('抽屉宽度：窄屏按 0.82 缩放，宽屏封顶 320（B29）', () => {
    expect(getV9DrawerWidth(320)).toBeCloseTo(262.4);
    expect(getV9DrawerWidth(360)).toBeCloseTo(295.2);
    expect(getV9DrawerWidth(390)).toBeCloseTo(319.8);
    expect(getV9DrawerWidth(430)).toBe(V9_SIZES.drawerWidth);
    // 旋转/首帧的非法宽度不产生 0 宽抽屉。
    expect(getV9DrawerWidth(0)).toBe(V9_SIZES.drawerWidth);
    expect(getV9DrawerWidth(Number.NaN)).toBe(V9_SIZES.drawerWidth);
  });

  it('深色主题叠浅壁纸时加深底层，深壁纸不重复压暗（B28）', () => {
    expect(getV9WallpaperScrim('dark', 'light')).toBe('rgba(6, 9, 19, 0.62)');
    expect(getV9WallpaperScrim('dark', 'custom')).toBe('rgba(6, 9, 19, 0.62)');
    expect(getV9WallpaperScrim('dark', 'deep')).toBeNull();
    expect(getV9WallpaperScrim('dark', 'default')).toBeNull();
    expect(getV9WallpaperScrim('light', 'light')).toBeNull();
    expect(getV9WallpaperScrim('light', 'custom')).toBeNull();
  });
});
