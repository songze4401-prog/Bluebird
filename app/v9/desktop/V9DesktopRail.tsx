import React, { useCallback, useEffect, useRef, useState, type ComponentRef } from 'react';
import { Image, Platform, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import Svg, { Circle, Path } from 'react-native-svg';

import { V9Icon } from '../assets/icons';
import { V9_CHROME, V9_GLASS } from '../theme';
import { V9_NAV_ITEMS } from '../navigation';
import { useV9 } from '../V9Provider';
import { V9GlassSurface } from '../components/primitives/GlassSurface';
import type { V9AppInfoSource, V9HistoryGroupView, V9HistorySource } from '../backend/types';
import { hasDesktopBridge, performDesktopWindowAction } from './detect';

/**
 * 桌面专用齿轮：图标库是冻结清单（58 枚），这里单独画，不进 V9_ICON_DEFINITIONS。
 */
function V9GearIcon({ size, color }: { size: number; color: string }) {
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
      <Path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z" />
      <Circle cx={12} cy={12} r={3} />
    </Svg>
  );
}

/** 删除图标同样不在冻结清单里，桌面左栏单独画。 */
function V9TrashIcon({ size, color }: { size: number; color: string }) {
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
      <Path d="M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2M6.5 7l.8 12a2 2 0 0 0 2 1.9h5.4a2 2 0 0 0 2-1.9L17.5 7" />
      <Path d="M10 11v6M14 11v6" />
    </Svg>
  );
}

/**
 * 「新建对话」图标：冻结清单里的气泡+加号带左下尾巴，18px 下重心偏，
 * 这里用居中的铅笔+底线重画，和导航图标的笔画/尺寸保持一致。
 */
function V9ComposeIcon({ size, color }: { size: number; color: string }) {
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
      <Path d="M12 20h9" />
      <Path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </Svg>
  );
}

const SESSION_PREFIX = 'desktop:session:';
const MENU_WIDTH = 176;
// 三个操作 + 上下内边距 + 分隔线，用于贴边收敛。
const MENU_HEIGHT = 118;

/**
 * 桌面左栏：品牌头部 + 新建对话 + 主导航 + 最近会话 + 用户区。
 * 手机壳的底部导航和历史抽屉在桌面布局里都不再出现。
 */
export function V9DesktopRail({
  historySource,
  appInfoSource,
}: {
  historySource?: V9HistorySource;
  appInfoSource?: V9AppInfoSource;
}) {
  const {
    view,
    setView,
    colors,
    resolvedTheme,
    avatarUri,
    loadedSessionId,
    requestDesktopAction,
    openSettings,
    showToast,
  } = useV9();
  const glass = V9_GLASS[resolvedTheme];
  const [groups, setGroups] = useState<V9HistoryGroupView[] | null>(historySource ? null : []);
  // 后端版本号：只是头部小字，拉不到就不显示，不占用任何交互。
  const [serverVersion, setServerVersion] = useState<string | null>(null);
  const [refreshNonce, setRefreshNonce] = useState(0);
  // 会话行交互：悬停高亮 + 右侧「更多」，右键出操作菜单。
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ id: string; left: number; top: number } | null>(null);
  // 底部用户菜单：点用户区弹出，向上铺开，不遮挡最近会话列表。
  const [userMenuOpen, setUserMenuOpen] = useState(false);
  const [footerHeight, setFooterHeight] = useState(46);
  const railRef = useRef<ComponentRef<typeof View>>(null);
  const recentRef = useRef<ComponentRef<typeof ScrollView>>(null);
  const pointerRef = useRef({ x: 0, y: 0 });

  // 最近会话：进桌面时拉一次；切换/新建会话后再拉，保证列表和当前会话同步。
  useEffect(() => {
    if (!historySource) return;
    let cancelled = false;
    historySource.list()
      .then((live) => { if (!cancelled) setGroups(live); })
      // 拉取失败保留上一份列表：瞬时错误不该把「最近」整列清空。
      .catch(() => { if (!cancelled) setGroups((previous) => previous ?? []); });
    return () => { cancelled = true; };
  }, [historySource, loadedSessionId, refreshNonce]);

  // 品牌头部的后端版本号：进桌面拉一次即可。
  useEffect(() => {
    if (!appInfoSource) return;
    let cancelled = false;
    appInfoSource.info()
      .then((info) => { if (!cancelled) setServerVersion(info?.version ?? null); })
      .catch(() => { if (!cancelled) setServerVersion(null); });
    return () => { cancelled = true; };
  }, [appInfoSource]);

  // 菜单坐标收敛在左栏内，靠近底部时向上收，避免被窗口边缘截断。
  const clampMenu = useCallback((x: number, y: number) => {
    const node = railRef.current as unknown as HTMLElement | null;
    const rect = node && typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null;
    if (!rect) return { left: 8, top: 40 };
    return {
      left: Math.max(8, Math.min(x - rect.left, rect.width - MENU_WIDTH - 8)),
      top: Math.max(8, Math.min(y - rect.top, rect.height - MENU_HEIGHT - 8)),
    };
  }, []);

  // 悬停 / 右键：统一挂在列表容器上，用事件目标的 testID 找到会话行。
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const node = recentRef.current as unknown as HTMLElement | null;
    if (!node || typeof node.addEventListener !== 'function') return;
    const rowOf = (target: EventTarget | null) =>
      ((target as HTMLElement | null)?.closest?.(`[data-testid^="${SESSION_PREFIX}"]`) as HTMLElement | null) ?? null;
    const idOf = (row: HTMLElement) => (row.getAttribute('data-testid') ?? '').slice(SESSION_PREFIX.length);
    const onMove = (event: MouseEvent) => {
      pointerRef.current = { x: event.clientX, y: event.clientY };
    };
    const onOver = (event: MouseEvent) => {
      const row = rowOf(event.target);
      setHoveredId(row ? idOf(row) : null);
    };
    const onOut = (event: MouseEvent) => {
      if (!rowOf(event.relatedTarget)) setHoveredId(null);
    };
    const onContext = (event: MouseEvent) => {
      const row = rowOf(event.target);
      if (!row) return;
      // 右键会话行时用我们自己的菜单，不弹浏览器/系统默认菜单。
      event.preventDefault();
      const id = idOf(row);
      setHoveredId(id);
      setMenu({ id, ...clampMenu(event.clientX, event.clientY) });
    };
    node.addEventListener('mousemove', onMove);
    node.addEventListener('mouseover', onOver);
    node.addEventListener('mouseout', onOut);
    node.addEventListener('contextmenu', onContext);
    return () => {
      node.removeEventListener('mousemove', onMove);
      node.removeEventListener('mouseover', onOver);
      node.removeEventListener('mouseout', onOut);
      node.removeEventListener('contextmenu', onContext);
    };
  }, [clampMenu]);

  // 点菜单外部或按 Esc 收起。
  useEffect(() => {
    if (!menu || Platform.OS !== 'web') return;
    const closeOnOutside = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('[data-testid="desktop:session-menu"],[data-testid^="desktop:session-more:"]')) return;
      setMenu(null);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenu(null);
    };
    document.addEventListener('mousedown', closeOnOutside);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', closeOnOutside);
      document.removeEventListener('keydown', onKey);
    };
  }, [menu]);

  // 用户菜单同样支持点外部 / Esc 收起。
  useEffect(() => {
    if (!userMenuOpen || Platform.OS !== 'web') return;
    const closeOnOutside = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('[data-testid="desktop:user-menu"],[data-testid="desktop:user-footer"]')) return;
      setUserMenuOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setUserMenuOpen(false);
    };
    document.addEventListener('mousedown', closeOnOutside);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', closeOnOutside);
      document.removeEventListener('keydown', onKey);
    };
  }, [userMenuOpen]);

  function startNewChat() {
    setView('chat');
    requestDesktopAction({ kind: 'new' });
    setRefreshNonce((current) => current + 1);
  }

  function openSession(id: string) {
    setView('chat');
    requestDesktopAction({ kind: 'open', sessionId: id });
  }

  function sessionTitle(id: string) {
    return groups?.flatMap((group) => group.items).find((item) => item.id === id)?.title ?? '';
  }

  // 「更多」按钮：贴着所在行右下角弹出菜单。
  function openMenuFor(id: string) {
    if (menu?.id === id) {
      setMenu(null);
      return;
    }
    const row = typeof document === 'undefined'
      ? null
      : document.querySelector(`[data-testid="${SESSION_PREFIX}${id}"]`) as HTMLElement | null;
    if (row) {
      const rect = row.getBoundingClientRect();
      setMenu({ id, ...clampMenu(rect.left + 16, rect.bottom + 4) });
    } else {
      setMenu({ id, ...clampMenu(pointerRef.current.x, pointerRef.current.y) });
    }
  }

  async function copyTitle(id: string) {
    const title = sessionTitle(id);
    setMenu(null);
    try {
      await navigator.clipboard.writeText(title);
      showToast('已复制标题');
    } catch {
      showToast('复制失败');
    }
  }

  async function removeSession(id: string) {
    const title = sessionTitle(id);
    setMenu(null);
    if (!historySource?.delete) {
      showToast('当前数据源不支持删除');
      return;
    }
    try {
      await historySource.delete(id);
      // 先本地摘掉，再拉一次服务端列表校正。
      setGroups((previous) => previous
        ? previous
            .map((group) => ({ ...group, items: group.items.filter((item) => item.id !== id) }))
            .filter((group) => group.items.length > 0)
        : previous);
      setRefreshNonce((current) => current + 1);
      showToast(`已删除对话：${title}`);
      if (loadedSessionId === id) requestDesktopAction({ kind: 'open', sessionId: 'default' });
    } catch {
      showToast('删除失败，请重试');
    }
  }

  const menuTitle = menu ? sessionTitle(menu.id) : '';

  return (
    <View ref={railRef} testID="desktop:rail" style={[styles.rail, { borderRightColor: glass.outline }]}>
      {/* 左栏用框体实色底：和标题栏同色，小字落在实底上不发虚。 */}
      <View
        pointerEvents="none"
        style={[StyleSheet.absoluteFill, { backgroundColor: V9_CHROME[resolvedTheme] }]}
      />

      <View testID="desktop:rail-brand" style={styles.brand}>
        <Text style={[styles.brandName, { color: colors.ink }]}>Bluebird</Text>
        {serverVersion && (
          <Text testID="desktop:rail-version" style={[styles.brandVersion, { color: colors.mut }]}>
            {serverVersion}
          </Text>
        )}
      </View>

      <Pressable
        testID="desktop:new-chat"
        accessibilityRole="button"
        accessibilityLabel="新建对话"
        onPress={startNewChat}
        style={({ pressed }) => [
          styles.newChat,
          // 不要常驻的框：只在按下时给一层浅洗色反馈。
          pressed && { backgroundColor: glass.washStrong },
        ]}
      >
        <V9ComposeIcon size={18} color={colors.ink} />
        <Text style={[styles.newChatText, { color: colors.ink }]}>新建对话</Text>
      </Pressable>

      <View style={styles.navGroup}>
        {V9_NAV_ITEMS.filter((item) => item.id !== 'settings' && item.id !== 'chat').map((item) => {
          const active = item.id === view;
          return (
            <Pressable
              key={item.id}
              testID={`desktop:nav-${item.id}`}
              accessibilityRole="button"
              accessibilityLabel={item.label}
              accessibilityState={{ selected: active }}
              onPress={() => setView(item.id)}
              style={[styles.navItem, active && { backgroundColor: colors.soft }]}
            >
              <V9Icon name={item.icon} size={18} strokeWidth={1.8} color={colors.ink} />
              <Text style={[styles.navLabel, { color: colors.ink }]}>{item.label}</Text>
            </Pressable>
          );
        })}
      </View>

      <View style={[styles.sectionRow, { borderTopColor: glass.hairline }]}>
        <Text style={[styles.sectionLabel, { color: colors.mut }]}>最近</Text>
      </View>

      <ScrollView
        ref={recentRef}
        testID="desktop:recent"
        style={styles.recent}
        contentContainerStyle={styles.recentContent}
        showsVerticalScrollIndicator={false}
        onScrollBeginDrag={() => setMenu(null)}
      >
        {groups === null && (
          <Text style={[styles.hint, { color: colors.mut }]}>正在加载…</Text>
        )}
        {groups !== null && groups.length === 0 && (
          <Text style={[styles.hint, { color: colors.mut }]}>还没有对话</Text>
        )}
        {groups !== null && (
          // 日期分组只用于排序：不再显示小字，也不在组之间留缝，整列一个节奏。
          <View style={styles.group}>
            {groups.flatMap((group) => group.items).map((item) => {
              const active = loadedSessionId === item.id;
              const highlighted = hoveredId === item.id || menu?.id === item.id;
              return (
                <View
                  key={item.id}
                  testID={`${SESSION_PREFIX}${item.id}`}
                  style={[
                    styles.sessionItem,
                    highlighted && !active && { backgroundColor: glass.washStrong },
                    active && { backgroundColor: glass.railSelected },
                  ]}
                >
                  <Pressable
                    testID={`desktop:session-open:${item.id}`}
                    accessibilityRole="button"
                    accessibilityLabel={item.title}
                    onPress={() => openSession(item.id)}
                    style={({ pressed }) => [
                      styles.sessionRow,
                      { opacity: pressed ? 0.7 : 1 },
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={[styles.sessionTitle, { color: colors.ink, fontWeight: active ? '600' : '400' }]}
                    >
                      {item.title}
                    </Text>
                  </Pressable>
                  {hoveredId === item.id && (
                    <Pressable
                      testID={`desktop:session-more:${item.id}`}
                      accessibilityRole="button"
                      accessibilityLabel="更多操作"
                      onPress={() => openMenuFor(item.id)}
                      style={({ pressed }) => [
                        styles.sessionMore,
                        pressed && { backgroundColor: glass.washStrong },
                      ]}
                    >
                      <V9Icon name="more" size={14} color={colors.sec} />
                    </Pressable>
                  )}
                </View>
              );
            })}
          </View>
        )}
      </ScrollView>

      <View style={styles.footerWrap}>
        {userMenuOpen ? (
          <V9GlassSurface
            testID="desktop:user-menu"
            mode={resolvedTheme}
            radius={12}
            tint={glass.tintStrong}
            style={[styles.userMenu, { bottom: footerHeight + 8 }]}
          >
            <Pressable
              testID="desktop:user-menu:settings"
              accessibilityRole="button"
              accessibilityLabel="设置"
              onPress={() => {
                setUserMenuOpen(false);
                openSettings('account');
              }}
              style={({ pressed }) => [styles.userMenuItem, pressed && { backgroundColor: glass.washStrong }]}
            >
              <V9GearIcon size={16} color={colors.ink} />
              <Text style={[styles.userMenuText, { color: colors.ink }]}>设置</Text>
            </Pressable>
            <Pressable
              testID="desktop:user-menu:appearance"
              accessibilityRole="button"
              accessibilityLabel="外观"
              onPress={() => {
                setUserMenuOpen(false);
                openSettings('wallpaper');
              }}
              style={({ pressed }) => [styles.userMenuItem, pressed && { backgroundColor: glass.washStrong }]}
            >
              <V9Icon name="image" size={16} color={colors.ink} />
              <Text style={[styles.userMenuText, { color: colors.ink }]}>外观</Text>
            </Pressable>
            <Pressable
              testID="desktop:user-menu:feedback"
              accessibilityRole="button"
              accessibilityLabel="反馈"
              onPress={() => {
                setUserMenuOpen(false);
                showToast('反馈入口开发中');
              }}
              style={({ pressed }) => [styles.userMenuItem, pressed && { backgroundColor: glass.washStrong }]}
            >
              <V9Icon name="chat" size={16} color={colors.ink} />
              <Text style={[styles.userMenuText, { color: colors.ink }]}>反馈</Text>
            </Pressable>
            <Pressable
              testID="desktop:user-menu:quit"
              accessibilityRole="button"
              accessibilityLabel="退出"
              onPress={() => {
                setUserMenuOpen(false);
                // 浏览器预览没有窗口可退，给出提示而不是假装成功。
                if (hasDesktopBridge()) performDesktopWindowAction('quit');
                else showToast('浏览器预览下无法退出应用');
              }}
              style={({ pressed }) => [styles.userMenuItem, pressed && { backgroundColor: glass.washStrong }]}
            >
              <V9Icon name="logout" size={16} color={colors.ink} />
              <Text style={[styles.userMenuText, { color: colors.ink }]}>退出</Text>
            </Pressable>
          </V9GlassSurface>
        ) : null}
        <V9GlassSurface
          mode={resolvedTheme}
          radius={10}
          tint={glass.tintStrong}
          style={styles.footerGlass}
        >
          <Pressable
            testID="desktop:user-footer"
            accessibilityRole="button"
            accessibilityLabel="用户菜单"
            accessibilityState={{ expanded: userMenuOpen }}
            onPress={() => setUserMenuOpen((open) => !open)}
            onLayout={(event) => setFooterHeight(Math.round(event.nativeEvent.layout.height))}
            style={styles.footer}
          >
            <View style={[styles.avatar, { backgroundColor: colors.soft }]}>
              {avatarUri ? (
                <Image testID="desktop:avatar-image" source={{ uri: avatarUri }} style={styles.avatarImage} />
              ) : (
                <V9Icon name="user" size={16} color={colors.sec} />
              )}
            </View>
            <View style={styles.footerText}>
              <Text numberOfLines={1} style={[styles.userName, { color: colors.ink }]}>Bluebird 用户</Text>
            </View>
          </Pressable>
        </V9GlassSurface>
      </View>

      {menu && (
        <View
          testID="desktop:session-menu"
          style={[styles.menu, { left: menu.left, top: menu.top, backgroundColor: glass.card, borderColor: glass.hairline }]}
        >
          <Text numberOfLines={1} style={[styles.menuTitle, { color: colors.mut }]}>
            {menuTitle}
          </Text>
          <Pressable
            testID="desktop:session-menu:open"
            accessibilityRole="button"
            accessibilityLabel="打开"
            onPress={() => {
              const id = menu.id;
              setMenu(null);
              openSession(id);
            }}
            style={({ pressed }) => [styles.menuItem, pressed && { backgroundColor: glass.washStrong }]}
          >
            <V9Icon name="chat" size={14} color={colors.sec} />
            <Text style={[styles.menuText, { color: colors.ink }]}>打开</Text>
          </Pressable>
          <Pressable
            testID="desktop:session-menu:copy"
            accessibilityRole="button"
            accessibilityLabel="复制标题"
            onPress={() => copyTitle(menu.id)}
            style={({ pressed }) => [styles.menuItem, pressed && { backgroundColor: glass.washStrong }]}
          >
            <V9Icon name="copy" size={14} color={colors.sec} />
            <Text style={[styles.menuText, { color: colors.ink }]}>复制标题</Text>
          </Pressable>
          <View style={[styles.menuDivider, { backgroundColor: glass.hairline }]} />
          <Pressable
            testID="desktop:session-menu:delete"
            accessibilityRole="button"
            accessibilityLabel="删除对话"
            onPress={() => removeSession(menu.id)}
            style={({ pressed }) => [styles.menuItem, pressed && { backgroundColor: glass.washStrong }]}
          >
            <V9TrashIcon size={14} color={colors.down} />
            <Text style={[styles.menuText, { color: colors.down }]}>删除对话</Text>
          </Pressable>
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  rail: {
    width: 248,
    borderRightWidth: 1,
    paddingHorizontal: 12,
    paddingTop: 14,
    paddingBottom: 12,
  },
  newChat: {
    height: 32,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 10,
    borderRadius: 10,
  },
  // 品牌头部：名称加粗放大，版本号小一号跟在后面，与导航文字左对齐。
  brand: {
    flexDirection: 'row',
    alignItems: 'baseline',
    gap: 6,
    paddingHorizontal: 10,
    paddingTop: 2,
    paddingBottom: 12,
  },
  brandName: {
    fontSize: 19,
    fontWeight: '700',
    letterSpacing: 0.2,
  },
  brandVersion: {
    fontSize: 11,
    fontWeight: '500',
  },
  newChatText: {
    fontSize: 14,
    fontWeight: '500',
  },
  navGroup: {
    // 和「新建对话」连成一组：间距与行间 gap 一致，不再留 12px 的段落缝。
    paddingTop: 2,
    gap: 2,
  },
  navItem: {
    height: 32,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 10,
    borderRadius: 10,
  },
  navLabel: {
    fontSize: 14,
    fontWeight: '500',
  },
  sectionRow: {
    marginTop: 14,
    paddingTop: 12,
    paddingHorizontal: 8,
    borderTopWidth: 1,
  },
  sectionLabel: {
    fontSize: 12,
    fontWeight: '500',
    letterSpacing: 0.6,
  },
  recent: {
    flex: 1,
    marginTop: 4,
  },
  recentContent: {
    paddingBottom: 8,
  },
  hint: {
    fontSize: 13,
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  group: {
    // 行距统一 2：以前按日期分组各留 padding/margin，跨组会多出 10px 的缝。
    gap: 2,
  },
  sessionItem: {
    position: 'relative',
    flexDirection: 'row',
    alignItems: 'center',
    height: 32,
    borderRadius: 8,
  },
  sessionRow: {
    flex: 1,
    height: 32,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    // 右侧给「更多」按钮留位置，标题不会被图标压住。
    paddingLeft: 10,
    paddingRight: 32,
  },
  sessionTitle: {
    flex: 1,
    fontSize: 14,
  },
  sessionMore: {
    position: 'absolute',
    right: 4,
    top: 4,
    width: 24,
    height: 24,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 6,
  },
  footerWrap: {
    // 用户菜单绝对定位在页脚上方，靠这个容器做坐标基准。
    position: 'relative',
  },
  // 用户行和菜单同材质：玻璃底 + 亮棱，和输入卡保持一致。
  footerGlass: {
    marginTop: 8,
  },
  footer: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
    paddingHorizontal: 8,
    paddingVertical: 8,
    borderRadius: 10,
  },
  avatar: {
    width: 30,
    height: 30,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 15,
    overflow: 'hidden',
  },
  avatarImage: {
    width: 30,
    height: 30,
    borderRadius: 15,
  },
  footerText: {
    flex: 1,
    minWidth: 0,
  },
  userName: {
    fontSize: 14,
    fontWeight: '600',
  },
  userMenu: {
    position: 'absolute',
    left: 0,
    right: 0,
    padding: 6,
    zIndex: 90,
    shadowColor: '#151715',
    shadowOpacity: 0.18,
    shadowRadius: 24,
    shadowOffset: { width: 0, height: 10 },
    elevation: 20,
  },
  userMenuItem: {
    height: 34,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 8,
    borderRadius: 8,
  },
  userMenuText: {
    fontSize: 13,
  },
  menu: {
    position: 'absolute',
    width: MENU_WIDTH,
    padding: 5,
    borderWidth: 1,
    borderRadius: 10,
    zIndex: 80,
    shadowColor: '#151715',
    shadowOpacity: 0.16,
    shadowRadius: 22,
    shadowOffset: { width: 0, height: 8 },
    elevation: 18,
  },
  menuTitle: {
    fontSize: 10.5,
    paddingHorizontal: 9,
    paddingTop: 4,
    paddingBottom: 5,
  },
  menuItem: {
    height: 32,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
    paddingHorizontal: 9,
    borderRadius: 7,
  },
  menuText: {
    fontSize: 12.5,
  },
  menuDivider: {
    height: 1,
    marginVertical: 4,
  },
});
