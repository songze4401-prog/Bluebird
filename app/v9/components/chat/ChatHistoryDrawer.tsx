import React, { useEffect, useMemo, useState } from 'react';
import {
  Animated,
  PanResponder,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { V9Icon } from '../../assets/icons';
import { V9_HISTORY_GROUPS } from '../../data/chat-mock';
import { V9_GLASS, V9_SIZES, getV9DrawerWidth } from '../../theme';
import { V9GlassSurface } from '../primitives/GlassSurface';
import { useV9 } from '../../V9Provider';
import type { V9HistoryGroupView, V9HistorySource } from '../../backend/types';

export function ChatHistoryDrawer({
  onClose,
  onSelect,
  onDelete,
  historySource,
}: {
  onClose: () => void;
  onSelect: (id: string, title: string) => void;
  onDelete: (id: string, title: string) => Promise<boolean> | boolean;
  historySource?: V9HistorySource;
}) {
  const [groups, setGroups] = useState<V9HistoryGroupView[]>([]);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [retry, setRetry] = useState(0);
  const [query, setQuery] = useState('');
  const [menuId, setMenuId] = useState<string | null>(null);
  const { historyDrawerProgress, setHistoryDrawerOpen, colors, resolvedTheme } = useV9();
  const glass = V9_GLASS[resolvedTheme];
  const { width: windowWidth } = useWindowDimensions();
  const drawerWidth = getV9DrawerWidth(windowWidth);
  // 抽屉必须是一整块：从屏幕最顶（盖住状态栏）一直铺到手势条上方，
  // 只圆右侧上下两角。页面本身被安全区裁在状态栏下面，所以用负的 top
  // 把整个抽屉层顶出去，ChatScreen / PageTransition 已放开这两层裁剪。
  const insets = useSafeAreaInsets();
  const drawerTranslateX = historyDrawerProgress.interpolate({ inputRange: [0, 1], outputRange: [-drawerWidth, 0] });

  // 右滑关闭：只接管水平位移，避免和列表纵向滚动抢手势。
  const panResponder = useMemo(() => PanResponder.create({
    onMoveShouldSetPanResponder: (_event, gesture) =>
      Math.abs(gesture.dx) > Math.abs(gesture.dy) && Math.abs(gesture.dx) > 8,
    onPanResponderGrant: () => {
      historyDrawerProgress.stopAnimation();
    },
    onPanResponderMove: (_event, gesture) => {
      const next = Math.max(0, Math.min(1, 1 + gesture.dx / drawerWidth));
      historyDrawerProgress.setValue(next);
    },
    onPanResponderRelease: (_event, gesture) => {
      const shouldClose = gesture.dx < -drawerWidth * 0.3 || gesture.vx < -0.5;
      setHistoryDrawerOpen(!shouldClose);
    },
    onPanResponderTerminate: () => {
      setHistoryDrawerOpen(true);
    },
  }), [drawerWidth, historyDrawerProgress, setHistoryDrawerOpen]);

  // 只有演示模式允许打开样例会话。
  useEffect(() => {
    if (!historySource) return;
    let cancelled = false;
    historySource.list().then((live) => {
      if (cancelled) return;
      setGroups(live);
      setStatus('ready');
    }).catch(() => {
      if (!cancelled) { setGroups([]); setStatus('error'); }
    });
    return () => { cancelled = true; };
  }, [historySource, retry]);

  const needle = query.trim().toLowerCase();
  const visibleGroups = (historySource ? groups : V9_HISTORY_GROUPS)
    .map(group => ({ ...group, items: group.items.filter(item => item.title.toLowerCase().includes(needle)) }))
    .filter(group => group.items.length);

  return (
    <View testID="chat:history-layer" style={[styles.layer, { top: -insets.top }]}>
      <Pressable testID="chat:history-scrim" accessibilityRole="button" accessibilityLabel="关闭历史对话" onPress={onClose} style={styles.scrim} />
      <Animated.View
        testID="chat:history-drawer"
        accessibilityLabel="对话历史"
        {...panResponder.panHandlers}
        style={[styles.drawer, {
          width: drawerWidth,
          bottom: insets.bottom,
          // 搜索胶囊与聊天页顶部导航胶囊严格同 y；抽屉自己顶到屏幕顶后，
          // 这里补回状态栏高度。
          paddingTop: insets.top + 14,
          borderRightColor: glass.hairline,
          transform: [{ translateX: drawerTranslateX }],
        }]}
      >
        {/* 抽屉面板本身也是壁纸玻璃：滑出时能看到聊天页被虚化着透上来，
            和导航胶囊、各页卡片同一片材质。组卡片保持实心白，保证条目可读。
            不画 1px 亮棱：抽屉左右两段没有别的玻璃要拼接，画了反而在
            顶部露出一条横线。 */}
        <V9GlassSurface
          mode={resolvedTheme}
          radius={0}
          radii={{ topRight: 28, bottomRight: 28 }}
          edge={false}
          style={StyleSheet.absoluteFill}
        />
        <View testID="chat:history-search" style={[styles.search, { backgroundColor: glass.wash, borderColor: glass.hairline }]}>
          <V9Icon name="search" size={18} color={colors.sec} />
          <TextInput accessibilityLabel="搜索对话标题" placeholder="搜索对话标题" style={[styles.searchText, { flex: 1, color: colors.ink }]} value={query} onChangeText={setQuery} />
        </View>
        <ScrollView
          testID="chat:history-scroll"
          style={styles.scroll}
          contentContainerStyle={styles.scrollContent}
          showsVerticalScrollIndicator={false}
        >
          {historySource && status === 'loading' && <Text>正在加载历史对话…</Text>}
          {historySource && status === 'error' && (
            <Pressable accessibilityRole="button" onPress={() => { setStatus('loading'); setRetry(n => n + 1); }}>
              <Text>历史加载失败，点击重试</Text>
            </Pressable>
          )}
          {(!historySource || status === 'ready') && !visibleGroups.length && <Text>暂无匹配对话</Text>}
          {visibleGroups.map((group) => (
            <View key={group.id} style={styles.group}>
              <Text style={[styles.groupLabel, { color: colors.sec }]}>{group.label}</Text>
              <View testID={`chat:history-group-card:${group.id}`} style={[styles.groupCard, { backgroundColor: colors.surface, borderColor: colors.line }]}>
                {group.items.map((item) => (
                  <View key={item.id} style={[styles.historyRow, { borderBottomColor: colors.line }, menuId === item.id && styles.historyRowActive]}>
                    <Pressable
                      testID={`chat:history-item:${item.id}`}
                      accessibilityRole="button"
                      onPress={() => onSelect(item.id, item.title)}
                      style={styles.historyMain}
                    >
                      <Text style={[styles.historyTitle, { color: colors.ink }]}>{item.title}</Text>
                    </Pressable>
                    <View style={styles.menuWrap}>
                      <Pressable
                        testID={`chat:history-menu:${item.id}`}
                        accessibilityRole="button"
                        accessibilityLabel="对话操作"
                        onPress={() => setMenuId((current) => current === item.id ? null : item.id)}
                        style={[styles.more, { backgroundColor: glass.wash, borderColor: glass.hairline }]}
                      >
                        <V9Icon name="menu-lines" size={20} strokeWidth={1.9} color={colors.ink} />
                      </Pressable>
                      {menuId === item.id && (
                        <Pressable
                          testID={`chat:history-delete:${item.id}`}
                          accessibilityRole="button"
                          onPress={() => {
                            setMenuId(null);
                            void (async () => {
                              const ok = await onDelete(item.id, item.title);
                              if (!ok) return;
                              setGroups((previous) => previous
                                .map((group) => ({
                                  ...group,
                                  items: group.items.filter((entry) => entry.id !== item.id),
                                }))
                                .filter((group) => group.items.length > 0));
                            })();
                          }}
                          style={[styles.popover, { backgroundColor: colors.surface, borderColor: colors.line }]}
                        >
                          <Text style={styles.warn}>!</Text>
                          <Text style={styles.deleteText}>删除对话</Text>
                        </Pressable>
                      )}
                    </View>
                  </View>
                ))}
              </View>
            </View>
          ))}
        </ScrollView>
      </Animated.View>
    </View>
  );
}

const FILL = { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 } as const;

const styles = StyleSheet.create({
  layer: FILL,
  scrim: {
    ...FILL,
    zIndex: 21,
  },
  drawer: {
    position: 'absolute',
    left: 0,
    top: 0,
    bottom: 0,
    width: V9_SIZES.drawerWidth,
    zIndex: 22,
    // 抽屉是一整块壁纸玻璃：右侧上下两个角圆 28，
    // 顶边直接顶到屏幕最上沿，不再和状态栏接缝条拼接。
    borderRightWidth: 1,
    borderTopRightRadius: 28,
    borderBottomRightRadius: 28,
    overflow: 'hidden',
    paddingHorizontal: 16,
    paddingBottom: 18,
  },
  search: {
    height: 48,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    marginBottom: 20,
    borderWidth: 1,
    borderRadius: 999,
  },
  searchText: {
    fontSize: 13,
  },
  scroll: {
    flex: 1,
  },
  scrollContent: {
    paddingBottom: 24,
  },
  group: {
    marginBottom: 18,
  },
  groupLabel: {
    paddingHorizontal: 6,
    paddingBottom: 8,
    fontSize: 11,
    fontWeight: '500',
    letterSpacing: 0.88,
  },
  groupCard: {
    borderRadius: 16,
    borderWidth: 1,
    overflow: 'visible',
  },
  historyRow: {
    position: 'relative',
    minHeight: 64,
    // 布局属性必须在默认态就有；此前只在 historyRowActive 上，导致
    // 菜单打开前后标题与按钮的位置跳变。
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderBottomWidth: 1,
  },
  historyRowActive: {
    // 菜单打开时提升整行层级，否则 DOM 靠后的行会盖住前一行的 popover。
    zIndex: 10,
  },
  historyMain: {
    flex: 1,
  },
  historyTitle: {
    fontSize: 13.5,
    fontWeight: '500',
  },
  menuWrap: {
    position: 'relative',
    marginLeft: 'auto',
  },
  more: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderRadius: 17,
  },
  popover: {
    position: 'absolute',
    top: 42,
    right: 0,
    minWidth: 154,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    borderWidth: 1,
    borderRadius: 14,
    zIndex: 9,
  },
  warn: {
    width: 26,
    height: 26,
    borderRadius: 13,
    backgroundColor: '#fdecec',
    color: '#d64545',
    fontSize: 14,
    fontWeight: '800',
    textAlign: 'center',
    lineHeight: 26,
  },
  deleteText: {
    fontSize: 12,
    fontWeight: '700',
    color: '#d64545',
  },
});
