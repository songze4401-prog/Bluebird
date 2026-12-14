import React, { useEffect, useRef } from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';

import { V9Icon } from '../../assets/icons';
import type { V9RunningTask } from '../../data/tasks-files-mock';
import { V9_GLASS, V9_RADII } from '../../theme';
import { V9GlassSurface } from '../primitives/GlassSurface';
import { useV9 } from '../../V9Provider';

export function TaskDetailSheet({
  live,
  task,
  onClose,
  onStop,
}: {
  live?: boolean;
  task: V9RunningTask;
  onClose: () => void;
  onStop: () => void;
}) {
  const closeRef = useRef<React.ElementRef<typeof Pressable>>(null);
  const { colors, resolvedTheme } = useV9();
  const glass = V9_GLASS[resolvedTheme];

  useEffect(() => {
    if (Platform.OS !== 'web') return;
    closeRef.current?.focus();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  return (
    <>
      <Pressable testID="tasks:task-detail-scrim" accessibilityRole="button" accessibilityLabel="关闭弹层" onPress={onClose} style={styles.scrim} />
      <View
        testID="tasks:task-detail"
        accessibilityRole="alert"
        accessibilityLabel="任务详情"
        style={[styles.sheet, { shadowColor: colors.ink }]}
      >
        <V9GlassSurface mode={resolvedTheme} radius={0} style={StyleSheet.absoluteFill} />
        <View style={[styles.grab, { backgroundColor: colors.line }]} />
        <View style={[styles.head, { borderBottomColor: colors.line }]}>
          <Text style={[styles.title, { color: colors.ink }]}>任务详情</Text>
          <Pressable ref={closeRef} accessibilityRole="button" accessibilityLabel="关闭" onPress={onClose} style={[styles.close, { backgroundColor: glass.wash }]}>
            <V9Icon name="close" size={16} color={colors.ink} />
          </Pressable>
        </View>
        <View style={styles.body}>
          <View style={styles.memoryItem}>
            <Text style={[styles.memoryType, { color: colors.mut }]}>{task.agent} · 运行中</Text>
            <Text style={[styles.memoryHeading, { color: colors.ink }]}>{task.title}</Text>
            <Text style={[styles.memoryParagraph, { color: colors.sec }]}>{live ? task.status : '检查文案、功能入口、键盘避让和弹层尺寸。'}</Text>
            {!live && <Text style={[styles.memorySource, { color: colors.mut }]}>已运行 6 分钟 · 3 条风险</Text>}
          </View>
          {!live && (
          <View style={[styles.settingList, { backgroundColor: glass.wash, borderColor: glass.hairline }]}>
            <View style={[styles.settingRow, { borderBottomColor: colors.line }]}><Text style={[styles.settingLabel, { color: colors.ink }]}>执行者</Text><Text style={[styles.settingValue, { color: colors.sec }]}>{task.agent}</Text></View>
            <View style={[styles.settingRow, { borderBottomColor: colors.line }]}><Text style={[styles.settingLabel, { color: colors.ink }]}>当前步骤</Text><Text style={[styles.settingValue, { color: colors.sec }]}>检查输入区</Text></View>
            <View style={[styles.settingRow, styles.settingRowLast]}><Text style={[styles.settingLabel, { color: colors.ink }]}>结果回传</Text><Text style={[styles.settingValue, { color: colors.sec }]}>等待完成</Text></View>
          </View>
          )}
          <Pressable testID="tasks:task-stop" accessibilityRole="button" onPress={onStop} style={[styles.stop, { backgroundColor: glass.wash, borderColor: glass.hairline }]}>
            <Text style={[styles.stopText, { color: colors.ink }]}>停止任务</Text>
          </Pressable>
        </View>
      </View>
    </>
  );
}

const FILL = { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 } as const;

const styles = StyleSheet.create({
  scrim: {
    ...FILL,
    zIndex: 20,
    backgroundColor: 'rgba(21,23,21,.36)',
  },
  sheet: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    height: '86%',
    maxHeight: '86%',
    zIndex: 21,
    overflow: 'hidden',
    borderTopLeftRadius: V9_RADII.sheet,
    borderTopRightRadius: V9_RADII.sheet,
    shadowOpacity: 0.18,
    shadowRadius: 44,
    shadowOffset: { width: 0, height: -18 },
    elevation: 18,
  },
  grab: {
    width: 36,
    height: 4,
    marginTop: 10,
    marginBottom: 4,
    alignSelf: 'center',
    borderRadius: 2,
  },
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 20,
    paddingTop: 8,
    paddingBottom: 14,
    borderBottomWidth: 1,
  },
  title: {
    flex: 1,
    fontSize: 17,
    fontWeight: '600',
    letterSpacing: -0.34,
  },
  close: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 17,
  },
  body: {
    flex: 1,
    minHeight: 0,
    paddingHorizontal: 20,
    paddingTop: 14,
    paddingBottom: 26,
  },
  memoryItem: {
    paddingTop: 4,
    paddingBottom: 16,
  },
  memoryType: {
    fontSize: 10,
    fontWeight: '600',
    letterSpacing: 0.2,
  },
  memoryHeading: {
    marginTop: 7,
    marginBottom: 6,
    fontSize: 14,
    fontWeight: '600',
    letterSpacing: -0.28,
  },
  memoryParagraph: {
    fontSize: 12,
    lineHeight: 19,
  },
  memorySource: {
    marginTop: 8,
    fontSize: 10,
  },
  settingList: {
    borderRadius: 14,
    borderWidth: 1,
    overflow: 'hidden',
  },
  settingRow: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    borderBottomWidth: 1,
  },
  settingRowLast: {
    borderBottomWidth: 0,
  },
  settingLabel: {
    fontSize: 13,
    fontWeight: '500',
  },
  settingValue: {
    marginLeft: 'auto',
    fontSize: 11,
  },
  stop: {
    width: '100%',
    minHeight: 36,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 14,
    borderWidth: 1,
    borderRadius: 10,
  },
  stopText: {
    fontSize: 12,
    fontWeight: '600',
  },
});
