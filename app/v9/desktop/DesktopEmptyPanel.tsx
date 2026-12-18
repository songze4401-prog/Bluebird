import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { V9Icon } from '../assets/icons';
import { V9DocPanelIcon } from '../components/primitives/DocPanelIcon';
import { V9_CHROME, V9_GLASS } from '../theme';
import { useV9 } from '../V9Provider';

/**
 * 右侧面板的空状态：没有可预览文件时也占住面板位置。
 *
 * 背景与左栏共用 V9_CHROME，左边界线与左栏同一条玻璃描边，看上去是一块框体。
 * 开关不在这里：面板开合都由壳右上角那颗常驻按钮负责，避免出现两个关闭入口。
 */
export function DesktopEmptyPanel({
  width,
  onOpenFiles,
  onOpenTasks,
}: {
  width: number;
  onOpenFiles: () => void;
  onOpenTasks: () => void;
}) {
  const { colors, resolvedTheme } = useV9();
  const glass = V9_GLASS[resolvedTheme];

  return (
    <View
      testID="desktop:empty-panel"
      style={[styles.root, { width, backgroundColor: V9_CHROME[resolvedTheme], borderLeftColor: glass.outline }]}
    >
      <View style={[styles.header, { borderBottomColor: colors.line }]}>
        <V9DocPanelIcon size={13} color={colors.mut} />
        <Text testID="desktop:empty-panel:title" style={[styles.title, { color: colors.ink }]}>
          新标签页
        </Text>
      </View>

      <View style={styles.body}>
        <Text style={[styles.sectionLabel, { color: colors.mut }]}>打开</Text>
        <Pressable
          testID="desktop:empty-panel:files"
          accessibilityRole="button"
          onPress={onOpenFiles}
          style={({ pressed }) => [
            styles.entry,
            { backgroundColor: pressed ? glass.washStrong : 'transparent' },
          ]}
        >
          <V9Icon name="nav-files" size={16} color={colors.ink} />
          <Text style={[styles.entryText, { color: colors.ink }]}>文件</Text>
        </Pressable>
        <Pressable
          testID="desktop:empty-panel:tasks"
          accessibilityRole="button"
          onPress={onOpenTasks}
          style={({ pressed }) => [
            styles.entry,
            { backgroundColor: pressed ? glass.washStrong : 'transparent' },
          ]}
        >
          <V9Icon name="nav-tasks" size={16} color={colors.ink} />
          <Text style={[styles.entryText, { color: colors.ink }]}>任务</Text>
        </Pressable>

        <View style={[styles.hint, { borderTopColor: colors.line }]}>
          <Text style={[styles.hintText, { color: colors.mut }]}>
            从对话里的文件卡片打开文档后，会在这里预览。
          </Text>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    width: 0,
    borderLeftWidth: 1,
    minWidth: 0,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    // 右侧留给常驻的面板开关（32 + 间距），标题不与开关重叠。
    // 高度与开关对齐：32 的按钮 + 上下 8 的内边距。
    minHeight: 48,
    paddingLeft: 12,
    paddingRight: 52,
    paddingVertical: 8,
    borderBottomWidth: 1,
  },
  title: {
    flex: 1,
    minWidth: 0,
    fontSize: 13,
    fontWeight: '600',
  },
  body: {
    paddingHorizontal: 12,
    paddingTop: 14,
    gap: 2,
  },
  sectionLabel: {
    fontSize: 11,
    marginBottom: 4,
    marginLeft: 4,
  },
  entry: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 10,
    paddingVertical: 9,
    borderRadius: 8,
  },
  entryText: {
    fontSize: 13,
  },
  hint: {
    marginTop: 14,
    paddingTop: 12,
    borderTopWidth: 1,
  },
  hintText: {
    fontSize: 11.5,
    lineHeight: 17,
  },
});
