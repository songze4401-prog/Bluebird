import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { V9Icon } from '../../assets/icons';
import { useV9 } from '../../V9Provider';

/**
 * 通话后提示（P3）：回到对话页时告诉用户「通话以来完成了 N 件事」。
 *
 * 只做提示，不再自动播报（播报只发生在通话中）；点一下进任务页看详情。
 * 数据来自 `GET /call/pending`，由服务端记住「已提示到哪」，所以不会每次进来都弹。
 */
export function CallPendingBanner({
  count,
  onOpen,
  onDismiss,
}: {
  count: number;
  onOpen: () => void;
  onDismiss: () => void;
}) {
  const { colors } = useV9();

  return (
    <View
      testID="chat:call-pending"
      style={[styles.root, { backgroundColor: colors.soft, borderColor: colors.line }]}
    >
      <Pressable
        testID="chat:call-pending-open"
        accessibilityRole="button"
        accessibilityLabel={`通话期间有 ${count} 个任务完成，查看任务`}
        onPress={onOpen}
        style={styles.main}
      >
        <V9Icon name="nav-tasks" size={18} strokeWidth={1.9} color={colors.ink} />
        <Text testID="chat:call-pending-text" style={[styles.text, { color: colors.ink }]}>
          {`通话期间有 ${count} 个任务完成`}
        </Text>
        <Text style={[styles.action, { color: colors.mut }]}>查看</Text>
      </Pressable>
      <Pressable
        testID="chat:call-pending-close"
        accessibilityRole="button"
        accessibilityLabel="关闭提示"
        onPress={onDismiss}
        hitSlop={8}
        style={styles.close}
      >
        <V9Icon name="close" size={14} strokeWidth={2} color={colors.mut} />
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flexDirection: 'row',
    alignItems: 'center',
    marginHorizontal: 16,
    marginTop: 8,
    paddingLeft: 12,
    paddingRight: 6,
    minHeight: 44,
    borderRadius: 18,
    borderWidth: StyleSheet.hairlineWidth,
  },
  main: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 10,
  },
  text: {
    flex: 1,
    fontSize: 13,
  },
  action: {
    fontSize: 13,
  },
  close: {
    width: 32,
    height: 32,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
