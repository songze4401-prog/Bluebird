import React, { useEffect, useRef } from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';

import { V9Icon } from '../../assets/icons';
import type { V9RunningTask } from '../../data/tasks-files-mock';
import { V9_RADII } from '../../theme';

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
      <View testID="tasks:task-detail" accessibilityRole="alert" accessibilityLabel="任务详情" style={styles.sheet}>
        <View style={styles.grab} />
        <View style={styles.head}>
          <Text style={styles.title}>任务详情</Text>
          <Pressable ref={closeRef} accessibilityRole="button" accessibilityLabel="关闭" onPress={onClose} style={styles.close}>
            <V9Icon name="close" size={16} color="#151715" />
          </Pressable>
        </View>
        <View style={styles.body}>
          <View style={styles.memoryItem}>
            <Text style={styles.memoryType}>{task.agent} · 运行中</Text>
            <Text style={styles.memoryHeading}>{task.title}</Text>
            <Text style={styles.memoryParagraph}>{live ? task.status : '检查文案、功能入口、键盘避让和弹层尺寸。'}</Text>
            {!live && <Text style={styles.memorySource}>已运行 6 分钟 · 3 条风险</Text>}
          </View>
          {!live && (
            <View style={styles.settingList}>
              <View style={styles.settingRow}><Text style={styles.settingLabel}>执行者</Text><Text style={styles.settingValue}>{task.agent}</Text></View>
              <View style={styles.settingRow}><Text style={styles.settingLabel}>当前步骤</Text><Text style={styles.settingValue}>检查输入区</Text></View>
              <View style={[styles.settingRow, styles.settingRowLast]}><Text style={styles.settingLabel}>结果回传</Text><Text style={styles.settingValue}>等待完成</Text></View>
            </View>
          )}
          <Pressable testID="tasks:task-stop" accessibilityRole="button" onPress={onStop} style={styles.stop}>
            <Text style={styles.stopText}>停止任务</Text>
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
    backgroundColor: '#ffffff',
    shadowColor: '#151715',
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
    backgroundColor: 'rgba(21,23,21,.09)',
  },
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 20,
    paddingTop: 8,
    paddingBottom: 14,
    borderBottomWidth: 1,
    borderBottomColor: 'rgba(21,23,21,.09)',
  },
  title: {
    flex: 1,
    fontSize: 17,
    letterSpacing: -0.34,
    color: '#151715',
  },
  close: {
    width: 38,
    height: 38,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 12,
    backgroundColor: '#ffffff',
    shadowColor: '#151715',
    shadowOpacity: 0.07,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 7 },
    elevation: 6,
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
    fontSize: 9,
    fontWeight: '700',
    color: '#151715',
  },
  memoryHeading: {
    marginTop: 7,
    marginBottom: 6,
    fontSize: 13,
    color: '#151715',
  },
  memoryParagraph: {
    fontSize: 11,
    lineHeight: 17.6,
    color: '#151715',
  },
  memorySource: {
    marginTop: 8,
    fontSize: 9,
    color: '#151715',
  },
  settingList: {
    borderRadius: 14,
    backgroundColor: '#ffffff',
    overflow: 'hidden',
    shadowColor: '#151715',
    shadowOpacity: 0.07,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 7 },
    elevation: 6,
  },
  settingRow: {
    minHeight: 50,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    borderBottomWidth: 1,
    borderBottomColor: 'rgba(21,23,21,.09)',
    backgroundColor: '#ffffff',
  },
  settingRowLast: {
    borderBottomWidth: 0,
  },
  settingLabel: {
    fontSize: 12,
    color: '#151715',
  },
  settingValue: {
    marginLeft: 'auto',
    fontSize: 10,
    color: '#151715',
  },
  stop: {
    width: '100%',
    minHeight: 34,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 14,
    borderWidth: 1,
    borderColor: 'rgba(21,23,21,.09)',
    borderRadius: 9,
    backgroundColor: '#ffffff',
  },
  stopText: {
    fontSize: 11,
    fontWeight: '700',
    color: '#151715',
  },
});
