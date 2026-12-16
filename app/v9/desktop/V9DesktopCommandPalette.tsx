import React, { useEffect, useMemo, useState } from 'react';
import {
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import { V9Icon, type V9IconName } from '../assets/icons';
import type { V9HistorySource } from '../backend/types';
import { V9_GLASS } from '../theme';
import { useV9 } from '../V9Provider';

type PaletteResult = {
  id: string;
  section: '命令' | '对话';
  label: string;
  icon: V9IconName;
  hint?: string;
  run: () => void;
};

/**
 * 桌面搜索面板（Ctrl K / 顶栏放大镜）。
 *
 * 不是装饰：命令直接执行（新建对话、切页、切主题、折叠侧栏），
 * 对话条目来自真实 historySource，回车/点击即打开对应会话。
 */
export function V9DesktopCommandPalette({
  historySource,
  railCollapsed,
  onToggleRail,
  onClose,
}: {
  historySource?: V9HistorySource;
  railCollapsed: boolean;
  onToggleRail: () => void;
  onClose: () => void;
}) {
  const {
    colors,
    resolvedTheme,
    setView,
    requestDesktopAction,
    setThemePreference,
  } = useV9();
  const glass = V9_GLASS[resolvedTheme];
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [sessions, setSessions] = useState<{ id: string; title: string }[]>([]);
  const [loadingSessions, setLoadingSessions] = useState(Boolean(historySource));

  // 浏览器给输入框画的橙色 focus 环会破坏玻璃面板的统一材质，这里去掉。
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const style = document.createElement('style');
    style.textContent = '[data-testid="desktop:command-input"]{outline:none}';
    document.head.appendChild(style);
    return () => style.remove();
  }, []);

  // 每次打开面板拉一次真实会话列表；关闭即卸载，不缓存陈旧标题。
  useEffect(() => {
    if (!historySource) return;
    let cancelled = false;
    historySource.list()
      .then((groups) => {
        if (cancelled) return;
        setSessions(groups.flatMap((group) => group.items.map((item) => ({
          id: item.id,
          title: item.title,
        }))));
      })
      .catch(() => { if (!cancelled) setSessions([]); })
      .finally(() => { if (!cancelled) setLoadingSessions(false); });
    return () => { cancelled = true; };
  }, [historySource]);

  const actions = useMemo<PaletteResult[]>(() => [
    {
      id: 'new-chat',
      section: '命令',
      label: '新建对话',
      hint: 'Ctrl N',
      icon: 'plus',
      run: () => {
        setView('chat');
        requestDesktopAction({ kind: 'new' });
      },
    },
    {
      id: 'open-tasks',
      section: '命令',
      label: '打开任务',
      icon: 'nav-tasks',
      run: () => setView('tasks'),
    },
    {
      id: 'open-files',
      section: '命令',
      label: '打开文件',
      icon: 'nav-files',
      run: () => setView('files'),
    },
    {
      id: 'open-settings',
      section: '命令',
      label: '打开设置',
      icon: 'nav-settings',
      run: () => setView('settings'),
    },
    {
      id: 'toggle-theme',
      section: '命令',
      label: `切换到${resolvedTheme === 'dark' ? '浅色' : '深色'}主题`,
      icon: 'moon',
      run: () => setThemePreference(resolvedTheme === 'dark' ? 'light' : 'dark'),
    },
    {
      id: 'toggle-rail',
      section: '命令',
      label: railCollapsed ? '展开侧边栏' : '折叠侧边栏',
      hint: 'Ctrl B',
      icon: 'desktop',
      run: onToggleRail,
    },
  ], [
    onToggleRail,
    requestDesktopAction,
    resolvedTheme,
    railCollapsed,
    setThemePreference,
    setView,
  ]);

  const results = useMemo<PaletteResult[]>(() => {
    const needle = query.trim().toLocaleLowerCase();
    const matchedActions = actions.filter(
      (item) => !needle || item.label.toLocaleLowerCase().includes(needle)
    );
    const matchedSessions = sessions
      .filter((session) => !needle || session.title.toLocaleLowerCase().includes(needle))
      .slice(0, needle ? 10 : 6)
      .map<PaletteResult>((session) => ({
        id: `session:${session.id}`,
        section: '对话',
        label: session.title || '未命名对话',
        icon: 'chat',
        run: () => {
          setView('chat');
          requestDesktopAction({ kind: 'open', sessionId: session.id });
        },
      }));
    return [...matchedActions, ...matchedSessions];
  }, [actions, query, requestDesktopAction, sessions, setView]);

  const activeIndex = results.length ? Math.min(active, results.length - 1) : -1;

  // 键盘：Esc 关闭、上下移动、回车执行。capture 阶段先于输入框处理。
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        if (!results.length) return;
        event.preventDefault();
        setActive((current) => {
          const next = event.key === 'ArrowDown' ? current + 1 : current - 1;
          return (next + results.length) % results.length;
        });
        return;
      }
      if (event.key === 'Enter' && activeIndex >= 0) {
        event.preventDefault();
        const target = results[activeIndex];
        onClose();
        target.run();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [activeIndex, onClose, results]);

  function choose(result: PaletteResult) {
    onClose();
    result.run();
  }

  return (
    <View testID="desktop:command-palette" style={styles.overlay}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="关闭搜索"
        onPress={onClose}
        style={styles.scrim}
      />
      <View
        style={[styles.panel, { backgroundColor: glass.card, borderColor: glass.hairline }]}
      >
        <View style={[styles.inputRow, { borderBottomColor: glass.hairline }]}>
          <V9Icon name="search" size={16} color={colors.mut} />
          <TextInput
            testID="desktop:command-input"
            value={query}
            onChangeText={(value) => {
              setQuery(value);
              setActive(0);
            }}
            placeholder="搜索对话或输入命令…"
            placeholderTextColor={colors.mut}
            autoFocus
            autoCapitalize="none"
            autoCorrect={false}
            style={[styles.input, { color: colors.ink }]}
          />
          <Text style={[styles.esc, { color: colors.mut, backgroundColor: glass.wash }]}>Esc</Text>
        </View>

        <ScrollView
          style={styles.list}
          contentContainerStyle={styles.listContent}
          keyboardShouldPersistTaps="handled"
        >
          {results.map((result, index) => {
            const header = result.section !== results[index - 1]?.section
              ? result.section
              : null;
            return (
              <React.Fragment key={`${result.section}:${result.id}`}>
                {header && (
                  <Text style={[styles.sectionLabel, { color: colors.mut }]}>{header}</Text>
                )}
                <Pressable
                  testID={`desktop:command:${result.id}`}
                  accessibilityRole="button"
                  accessibilityLabel={result.label}
                  onPress={() => choose(result)}
                  onHoverIn={() => setActive(index)}
                  style={[
                    styles.row,
                    index === activeIndex && { backgroundColor: glass.washStrong },
                  ]}
                >
                  <V9Icon name={result.icon} size={15} color={colors.sec} />
                  <Text numberOfLines={1} style={[styles.rowLabel, { color: colors.ink }]}>
                    {result.label}
                  </Text>
                  {result.hint && (
                    <Text style={[styles.rowHint, { color: colors.mut }]}>{result.hint}</Text>
                  )}
                </Pressable>
              </React.Fragment>
            );
          })}
          {loadingSessions && !query.trim() && results.length <= actions.length && (
            <Text style={[styles.hint, { color: colors.mut }]}>正在加载最近对话…</Text>
          )}
          {!loadingSessions && results.length === 0 && (
            <Text style={[styles.hint, { color: colors.mut }]}>没有匹配的结果</Text>
          )}
        </ScrollView>

        <View style={[styles.footer, { borderTopColor: glass.hairline }]}>
          <Text style={[styles.footerText, { color: colors.mut }]}>
            ↑↓ 选择 · Enter 打开 · Esc 关闭
          </Text>
        </View>
      </View>
    </View>
  );
}

const FILL = { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 } as const;

const styles = StyleSheet.create({
  overlay: {
    ...FILL,
    zIndex: 120,
    alignItems: 'center',
    paddingHorizontal: 24,
  },
  scrim: {
    ...FILL,
    backgroundColor: 'rgba(15, 20, 26, 0.28)',
  },
  panel: {
    width: '100%',
    maxWidth: 560,
    marginTop: 88,
    borderWidth: 1,
    borderRadius: 16,
    shadowColor: '#151715',
    shadowOpacity: 0.2,
    shadowRadius: 36,
    shadowOffset: { width: 0, height: 16 },
    elevation: 24,
  },
  inputRow: {
    height: 50,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    borderBottomWidth: 1,
  },
  input: {
    flex: 1,
    height: 50,
    fontSize: 14,
  },
  esc: {
    fontSize: 10.5,
    fontWeight: '600',
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 4,
  },
  list: {
    maxHeight: 384,
  },
  listContent: {
    padding: 6,
  },
  sectionLabel: {
    fontSize: 10,
    fontWeight: '600',
    letterSpacing: 0.8,
    paddingHorizontal: 9,
    paddingTop: 8,
    paddingBottom: 4,
  },
  row: {
    height: 36,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 9,
    borderRadius: 8,
  },
  rowLabel: {
    flex: 1,
    fontSize: 13,
  },
  rowHint: {
    fontSize: 10.5,
  },
  hint: {
    fontSize: 12,
    paddingHorizontal: 9,
    paddingVertical: 10,
  },
  footer: {
    height: 34,
    justifyContent: 'center',
    paddingHorizontal: 14,
    borderTopWidth: 1,
  },
  footerText: {
    fontSize: 10.5,
  },
});
