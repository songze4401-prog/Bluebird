import React, { useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Animated,
  Easing,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useUi } from '../app/ui-state';
import { V7_SHADOWS, type V7Tokens } from '../app/ui-theme';
import { formatMessageTime } from '../lib/utils';
import type { SessionMeta } from '../lib/types';

const ABS_FILL = {
  position: 'absolute',
  left: 0,
  right: 0,
  top: 0,
  bottom: 0,
} as const;

export type HistoryGroup = {
  label: string;
  items: SessionMeta[];
};

function startOfDay(date: Date) {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

export function groupSessionsByDate(
  sessions: SessionMeta[],
  now: Date = new Date()
): HistoryGroup[] {
  const today = startOfDay(now);
  const groups: HistoryGroup[] = [
    { label: '今天', items: [] },
    { label: '昨天', items: [] },
    { label: '7 天内', items: [] },
    { label: '更早', items: [] },
  ];

  const sorted = [...sessions].sort(
    (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
  );

  for (const session of sorted) {
    const updated = new Date(session.updatedAt);
    const diff = Math.max(0, Math.round((today - startOfDay(updated)) / 86_400_000));
    const index = diff === 0 ? 0 : diff === 1 ? 1 : diff <= 7 ? 2 : 3;
    groups[index].items.push(session);
  }

  return groups.filter(group => group.items.length > 0);
}

function sessionTitle(session: SessionMeta) {
  return session.messageCount === 0 ? '新对话' : session.title || '未命名会话';
}

export function HistoryDrawer(props: {
  visible: boolean;
  sessions: SessionMeta[];
  currentSessionId: string;
  loading: boolean;
  error: string;
  onClose: () => void;
  onSelect: (sessionId: string) => void;
  onDelete: (sessionId: string) => void;
  onNewChat: () => void;
}) {
  const ui = useUi();
  const t = ui.tokens;
  const styles = createStyles(t);
  const insets = useSafeAreaInsets();
  const { width } = useWindowDimensions();
  const [query, setQuery] = useState('');
  const [slide] = useState(() => new Animated.Value(-width));
  const [scrim] = useState(() => new Animated.Value(0));

  useEffect(() => {
    if (!props.visible) return;
    slide.setValue(-width);
    scrim.setValue(0);
    Animated.parallel([
      Animated.timing(slide, {
        toValue: 0,
        duration: 280,
        easing: Easing.bezier(0.32, 0.72, 0.28, 1),
        useNativeDriver: true,
      }),
      Animated.timing(scrim, { toValue: 1, duration: 180, useNativeDriver: true }),
    ]).start();
  }, [props.visible, scrim, slide, width]);

  const groups = useMemo(() => {
    const keyword = query.trim().toLocaleLowerCase();
    const filtered = keyword
      ? props.sessions.filter(session => sessionTitle(session).toLocaleLowerCase().includes(keyword))
      : props.sessions;
    return groupSessionsByDate(filtered);
  }, [props.sessions, query]);

  if (!props.visible) return null;

  const deleteSession = (session: SessionMeta) => {
    const title = sessionTitle(session);
    const message = `删除后无法恢复，确定删除「${title}」吗？`;
    if (Platform.OS === 'web') {
      if (typeof window !== 'undefined' && window.confirm(message)) {
        props.onDelete(session.id);
      }
      return;
    }
    Alert.alert('删除对话', message, [
      { text: '取消', style: 'cancel' },
      {
        text: '删除',
        style: 'destructive',
        onPress: () => props.onDelete(session.id),
      },
    ]);
  };

  return (
    <View style={styles.root} accessibilityViewIsModal>
      <Animated.View style={[styles.scrim, { opacity: scrim }]}>
        <Pressable
          style={styles.scrimHit}
          onPress={props.onClose}
          accessibilityRole="button"
          accessibilityLabel="关闭历史抽屉"
        />
      </Animated.View>

      <Animated.View
        style={[
          styles.drawer,
          {
            width: Math.min(360, Math.round(width * 0.88)),
            paddingTop: insets.top + 16,
            paddingBottom: insets.bottom + 18,
            transform: [{ translateX: slide }],
          },
        ]}
      >
        <View style={styles.head}>
          <Text style={styles.title}>历史对话</Text>
          <Pressable
            style={styles.newChat}
            onPress={() => {
              props.onNewChat();
              props.onClose();
            }}
            accessibilityRole="button"
            accessibilityLabel="新对话"
          >
            <Text style={styles.newChatText}>＋ 新对话</Text>
          </Pressable>
        </View>

        <View style={styles.searchWrap}>
          <Text style={styles.searchIcon}>⌕</Text>
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholder="搜索对话内容"
            placeholderTextColor={t.mut}
            style={styles.searchInput}
            autoCorrect={false}
            accessibilityLabel="搜索对话内容"
          />
        </View>

        <ScrollView
          style={styles.scroll}
          contentContainerStyle={styles.scrollContent}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
        >
          {props.loading && props.sessions.length === 0 ? (
            <Text style={styles.stateText}>正在读取对话记录…</Text>
          ) : props.error && props.sessions.length === 0 ? (
            <Text style={styles.stateText}>{props.error}</Text>
          ) : groups.length === 0 ? (
            <Text style={styles.stateText}>
              {query.trim() ? '没有匹配的对话' : '还没有对话记录'}
            </Text>
          ) : (
            groups.map(group => (
              <View key={group.label} style={styles.group}>
                <Text style={styles.groupLabel}>{group.label}</Text>
                <View style={styles.groupCard}>
                  {group.items.map((session, index) => {
                    const title = sessionTitle(session);
                    const current = session.id === props.currentSessionId;
                    return (
                      <View
                        key={session.id}
                        style={[
                          styles.row,
                          index > 0 && styles.rowDivider,
                          current && styles.rowCurrent,
                        ]}
                      >
                        <Pressable
                          style={styles.rowMain}
                          onPress={() => {
                            props.onSelect(session.id);
                            props.onClose();
                          }}
                          accessibilityRole="button"
                          accessibilityLabel={`打开对话：${title}`}
                        >
                          <Text numberOfLines={1} style={styles.rowTitle}>
                            {title}
                          </Text>
                          <View style={styles.rowMeta}>
                            <Text style={styles.rowTime}>
                              {formatMessageTime(session.updatedAt)}
                            </Text>
                            {current ? <Text style={styles.current}>当前</Text> : null}
                          </View>
                        </Pressable>
                        <Pressable
                          style={styles.delete}
                          onPress={() => deleteSession(session)}
                          accessibilityRole="button"
                          accessibilityLabel={`删除对话：${title}`}
                        >
                          <Text style={styles.deleteText}>删除</Text>
                        </Pressable>
                      </View>
                    );
                  })}
                </View>
              </View>
            ))
          )}
        </ScrollView>
      </Animated.View>
    </View>
  );
}

const createStyles = (t: V7Tokens) =>
  StyleSheet.create({
    root: { ...ABS_FILL, zIndex: 30 },
    scrim: { ...ABS_FILL, backgroundColor: 'rgba(0,0,0,0.3)' },
    scrimHit: { flex: 1 },
    drawer: {
      position: 'absolute',
      left: 0,
      top: 0,
      bottom: 0,
      backgroundColor: t.surface,
      paddingHorizontal: 18,
      ...V7_SHADOWS.card,
      shadowOffset: { width: 8, height: 0 },
    },
    head: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      marginBottom: 16,
    },
    title: { fontSize: 20, fontWeight: '700', color: t.ink },
    newChat: {
      borderRadius: 999,
      backgroundColor: t.card,
      paddingVertical: 8,
      paddingHorizontal: 12,
    },
    newChatText: { color: t.on, fontSize: 12, fontWeight: '600' },
    searchWrap: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      backgroundColor: '#ffffff',
      borderRadius: 999,
      paddingHorizontal: 14,
      marginBottom: 18,
      ...V7_SHADOWS.md,
    },
    searchIcon: { color: '#151715', fontSize: 20, lineHeight: 22 },
    searchInput: {
      flex: 1,
      color: '#151715',
      fontSize: 13,
      paddingVertical: 12,
    },
    scroll: { flex: 1 },
    scrollContent: { paddingBottom: 20, gap: 18 },
    stateText: { color: t.ink, fontSize: 13, textAlign: 'center', paddingVertical: 28 },
    group: { gap: 8 },
    groupLabel: { color: t.ink, fontSize: 12, fontWeight: '600', marginLeft: 4 },
    groupCard: {
      backgroundColor: '#ffffff',
      borderRadius: 18,
      overflow: 'hidden',
      ...V7_SHADOWS.md,
    },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingRight: 8,
      backgroundColor: '#ffffff',
    },
    rowDivider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: t.soft },
    rowCurrent: { backgroundColor: '#ffffff' },
    rowMain: { flex: 1, paddingVertical: 13, paddingHorizontal: 14, gap: 5 },
    rowTitle: { color: '#151715', fontSize: 13, fontWeight: '600' },
    rowMeta: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    rowTime: { color: '#151715', fontSize: 10 },
    current: { color: '#151715', fontSize: 10, fontWeight: '600' },
    delete: { paddingVertical: 8, paddingHorizontal: 8 },
    deleteText: { color: t.down, fontSize: 11, fontWeight: '600' },
  });
