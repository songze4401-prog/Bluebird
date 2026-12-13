import React, { useEffect, useState } from 'react';
import { Image, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { V9Icon } from '../assets/icons';
import { V9_GLASS } from '../theme';
import { V9_NAV_ITEMS } from '../navigation';
import { useV9 } from '../V9Provider';
import { V9GlassSurface } from '../components/primitives/GlassSurface';
import type { V9HistoryGroupView, V9HistorySource } from '../backend/types';

/**
 * 桌面左栏：品牌 + 新建对话 + 主导航 + 最近会话 + 用户区。
 * 手机壳的底部导航和历史抽屉在桌面布局里都不再出现。
 */
export function V9DesktopRail({ historySource }: { historySource?: V9HistorySource }) {
  const {
    view,
    setView,
    colors,
    resolvedTheme,
    avatarUri,
    loadedSessionId,
    requestDesktopAction,
  } = useV9();
  const glass = V9_GLASS[resolvedTheme];
  const [groups, setGroups] = useState<V9HistoryGroupView[] | null>(historySource ? null : []);
  const [refreshNonce, setRefreshNonce] = useState(0);

  // 最近会话：进桌面时拉一次；切换/新建会话后再拉，保证列表和当前会话同步。
  useEffect(() => {
    if (!historySource) return;
    let cancelled = false;
    historySource.list()
      .then((live) => { if (!cancelled) setGroups(live); })
      .catch(() => { if (!cancelled) setGroups([]); });
    return () => { cancelled = true; };
  }, [historySource, loadedSessionId, refreshNonce]);

  function startNewChat() {
    setView('chat');
    requestDesktopAction({ kind: 'new' });
    setRefreshNonce((current) => current + 1);
  }

  function openSession(id: string) {
    setView('chat');
    requestDesktopAction({ kind: 'open', sessionId: id });
  }

  return (
    <View testID="desktop:rail" style={[styles.rail, { borderRightColor: glass.hairline }]}>
      <V9GlassSurface mode={resolvedTheme} radius={0} edge={false} style={StyleSheet.absoluteFill} />

      <View style={styles.brandRow}>
        <V9Icon name="bird" size={19} strokeWidth={1.7} color={colors.ink} />
        <Text style={[styles.brand, { color: colors.ink }]}>Bluebird</Text>
      </View>

      <Pressable
        testID="desktop:new-chat"
        accessibilityRole="button"
        accessibilityLabel="新建对话"
        onPress={startNewChat}
        style={[styles.newChat, { backgroundColor: colors.card }]}
      >
        <V9Icon name="new-chat" size={17} strokeWidth={1.9} color={colors.on} />
        <Text style={[styles.newChatText, { color: colors.on }]}>新建对话</Text>
        <Text style={[styles.shortcut, { color: colors.on }]}>Ctrl N</Text>
      </Pressable>

      <View style={styles.navGroup}>
        {V9_NAV_ITEMS.filter((item) => item.id !== 'settings').map((item) => {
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
              <V9Icon name={item.icon} size={18} strokeWidth={1.8} color={active ? colors.ink : colors.sec} />
              <Text style={[styles.navLabel, { color: active ? colors.ink : colors.sec }]}>{item.label}</Text>
            </Pressable>
          );
        })}
      </View>

      <View style={[styles.sectionRow, { borderTopColor: glass.hairline }]}>
        <Text style={[styles.sectionLabel, { color: colors.mut }]}>最近</Text>
      </View>

      <ScrollView
        testID="desktop:recent"
        style={styles.recent}
        contentContainerStyle={styles.recentContent}
        showsVerticalScrollIndicator={false}
      >
        {groups === null && (
          <Text style={[styles.hint, { color: colors.mut }]}>正在加载…</Text>
        )}
        {groups !== null && groups.length === 0 && (
          <Text style={[styles.hint, { color: colors.mut }]}>还没有对话</Text>
        )}
        {groups?.map((group) => (
          <View key={group.id} style={styles.group}>
            <Text style={[styles.groupLabel, { color: colors.mut }]}>{group.label}</Text>
            {group.items.map((item) => (
              <Pressable
                key={item.id}
                testID={`desktop:session:${item.id}`}
                accessibilityRole="button"
                accessibilityLabel={item.title}
                onPress={() => openSession(item.id)}
                style={({ pressed }) => [styles.sessionRow, pressed && { backgroundColor: colors.soft }]}
              >
                <Text numberOfLines={1} style={[styles.sessionTitle, { color: colors.ink }]}>
                  {item.title}
                </Text>
              </Pressable>
            ))}
          </View>
        ))}
      </ScrollView>

      <View style={[styles.footer, { borderTopColor: glass.hairline }]}>
        <View style={[styles.avatar, { backgroundColor: colors.soft }]}>
          {avatarUri ? (
            <Image testID="desktop:avatar-image" source={{ uri: avatarUri }} style={styles.avatarImage} />
          ) : (
            <V9Icon name="user" size={16} color={colors.sec} />
          )}
        </View>
        <Text style={[styles.userName, { color: colors.ink }]}>Bluebird 用户</Text>
        <Pressable
          testID="desktop:rail-settings"
          accessibilityRole="button"
          accessibilityLabel="设置"
          onPress={() => setView('settings')}
          style={[styles.footerIcon, view === 'settings' && { backgroundColor: colors.soft }]}
        >
          <V9Icon name="nav-settings" size={18} strokeWidth={1.8} color={view === 'settings' ? colors.ink : colors.sec} />
        </Pressable>
      </View>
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
  brandRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
    paddingHorizontal: 8,
    paddingBottom: 12,
  },
  brand: {
    fontSize: 15,
    fontWeight: '700',
    letterSpacing: 0.2,
  },
  newChat: {
    height: 40,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
    paddingHorizontal: 12,
    borderRadius: 12,
  },
  newChatText: {
    flex: 1,
    fontSize: 13.5,
    fontWeight: '600',
  },
  shortcut: {
    fontSize: 10.5,
    opacity: 0.55,
  },
  navGroup: {
    paddingTop: 12,
    gap: 2,
  },
  navItem: {
    height: 36,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 10,
    borderRadius: 10,
  },
  navLabel: {
    fontSize: 13,
    fontWeight: '500',
  },
  sectionRow: {
    marginTop: 14,
    paddingTop: 12,
    paddingHorizontal: 8,
    borderTopWidth: 1,
  },
  sectionLabel: {
    fontSize: 11,
    fontWeight: '500',
    letterSpacing: 0.8,
  },
  recent: {
    flex: 1,
    marginTop: 4,
  },
  recentContent: {
    paddingBottom: 8,
  },
  hint: {
    fontSize: 12,
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  group: {
    paddingTop: 6,
  },
  groupLabel: {
    fontSize: 10.5,
    paddingHorizontal: 8,
    paddingBottom: 3,
  },
  sessionRow: {
    height: 32,
    justifyContent: 'center',
    paddingHorizontal: 8,
    borderRadius: 8,
  },
  sessionTitle: {
    fontSize: 12.5,
  },
  footer: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
    paddingTop: 10,
    borderTopWidth: 1,
    paddingHorizontal: 4,
  },
  avatar: {
    width: 28,
    height: 28,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 14,
    overflow: 'hidden',
  },
  avatarImage: {
    width: 28,
    height: 28,
    borderRadius: 14,
  },
  userName: {
    flex: 1,
    fontSize: 12.5,
    fontWeight: '500',
  },
  footerIcon: {
    width: 30,
    height: 30,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 9,
  },
});
