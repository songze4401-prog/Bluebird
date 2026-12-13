import React from 'react';
import { Animated, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { V9Icon, type V9IconName } from '../../assets/icons';
import { V9_GLASS, V9_RADII } from '../../theme';
import { useV9 } from '../../V9Provider';

/**
 * 底部弹层：遮罩点击关闭，面板带安全区底部内边距。配色全部走主题。
 * 设置页的编辑类操作统一走这里，避免每页各写一套。
 */
export function SettingsSheet({
  visible,
  title,
  onClose,
  children,
}: {
  visible: boolean;
  title: string;
  onClose: () => void;
  children: React.ReactNode;
}) {
  const { colors, resolvedTheme } = useV9();
  const insets = useSafeAreaInsets();
  const glass = V9_GLASS[resolvedTheme];
  const [progress] = React.useState(() => new Animated.Value(0));

  React.useEffect(() => {
    if (!visible) return;
    progress.setValue(0);
    Animated.timing(progress, { toValue: 1, duration: 200, useNativeDriver: true }).start();
  }, [visible, progress]);

  if (!visible) return null;

  return (
    <View style={StyleSheet.absoluteFill} pointerEvents="box-none">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="关闭弹层"
        onPress={onClose}
        style={[StyleSheet.absoluteFill, { backgroundColor: 'rgba(0, 0, 0, 0.35)' }]}
      />
      <Animated.View
        style={[
          styles.sheetPanel,
          {
            backgroundColor: glass.card,
            borderColor: glass.cardEdge,
            paddingBottom: Math.max(insets.bottom, 14),
          },
          {
            opacity: progress,
            transform: [{ translateY: progress.interpolate({ inputRange: [0, 1], outputRange: [48, 0] }) }],
          },
        ]}
      >
        <View style={[styles.sheetGrab, { backgroundColor: colors.line }]} />
        <View style={styles.sheetHead}>
          <Text style={[styles.sheetTitle, { color: colors.ink }]}>{title}</Text>
          <Pressable accessibilityRole="button" onPress={onClose} hitSlop={10} style={styles.sheetClose}>
            <Text style={[styles.sheetCloseText, { color: colors.mut }]}>完成</Text>
          </Pressable>
        </View>
        {children}
      </Animated.View>
    </View>
  );
}

export function SettingsPage({
  title,
  onBack,
  children,
  right,
  testID,
  overlay,
}: {
  title: string;
  onBack?: () => void;
  children: React.ReactNode;
  right?: React.ReactNode;
  testID: string;
  overlay?: React.ReactNode;
}) {
  const { colors, resolvedTheme } = useV9();
  const glass = V9_GLASS[resolvedTheme];
  return (
    <View testID={testID} style={styles.screen}>
      <ScrollView style={styles.scroll} contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        <View style={styles.head}>
          {onBack && (
            <Pressable
              testID={`${testID}:back`}
              accessibilityRole="button"
              accessibilityLabel="返回"
              onPress={onBack}
              style={[styles.back, { backgroundColor: glass.card, borderColor: glass.cardEdge, shadowColor: colors.ink }]}
            >
              <View style={styles.backIcon}><V9Icon name="chevron" size={20} color={colors.ink} /></View>
            </Pressable>
          )}
          <Text style={[styles.title, { color: colors.ink }]}>{title}</Text>
          <View style={styles.spacer} />
          {right}
        </View>
        <View style={styles.page}>{children}</View>
      </ScrollView>
      {overlay}
    </View>
  );
}

export function SettingsCard({
  children,
  testID,
  style,
}: {
  children: React.ReactNode;
  testID?: string;
  style?: object;
}) {
  const { colors, resolvedTheme } = useV9();
  const glass = V9_GLASS[resolvedTheme];
  return (
    <View
      testID={testID}
      style={[
        styles.card,
        { backgroundColor: glass.card, borderColor: glass.cardEdge, shadowColor: colors.ink },
        style,
      ]}
    >
      {children}
    </View>
  );
}

export function SettingsRow({
  label,
  icon,
  value,
  onPress,
  right,
  danger,
  testID,
}: {
  label: string;
  icon?: V9IconName;
  value?: string;
  onPress?: () => void;
  right?: React.ReactNode;
  danger?: boolean;
  testID?: string;
}) {
  const { colors, fontScale } = useV9();
  const content = (
    <>
      {icon && <V9Icon name={icon} size={20} color={danger ? colors.down : colors.ink} />}
      <Text style={[styles.rowLabel, { color: danger ? colors.down : colors.ink, fontSize: 13.5 * fontScale }]}>{label}</Text>
      {value && <Text style={[styles.rowValue, { color: colors.sec }]}>{value}</Text>}
      {right}
    </>
  );

  if (onPress) {
    return <Pressable testID={testID} accessibilityRole="button" onPress={onPress} style={[styles.row, { borderBottomColor: colors.line }]}>{content}</Pressable>;
  }
  return <View testID={testID} style={[styles.row, { borderBottomColor: colors.line }]}>{content}</View>;
}

export function SettingsToggle({
  value,
  onChange,
  label,
  testID,
}: {
  value: boolean;
  onChange: () => void;
  label: string;
  testID?: string;
}) {
  const { colors } = useV9();
  return (
    <Pressable
      testID={testID}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ checked: value }}
      onPress={onChange}
      style={[styles.toggle, { backgroundColor: value ? colors.ink : colors.soft }]}
    >
      <View style={[styles.toggleKnob, { backgroundColor: value ? colors.bg : colors.surface, transform: [{ translateX: value ? 14 : 0 }] }]} />
    </Pressable>
  );
}

export function SettingsSegment<T extends string>({
  options,
  value,
  onChange,
  testID,
  width = 156,
}: {
  options: readonly { id: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
  testID?: string;
  width?: number | string;
}) {
  const { colors } = useV9();
  return (
    <View testID={testID} style={[styles.segment, { backgroundColor: colors.soft, width }]}>
      {options.map((option) => (
        <Pressable
          key={option.id}
          testID={`${testID}:${option.id}`}
          accessibilityRole="button"
          accessibilityState={{ selected: option.id === value }}
          onPress={() => onChange(option.id)}
          style={[styles.segmentButton, option.id === value && { backgroundColor: colors.surface }]}
        >
          <Text numberOfLines={1} style={[styles.segmentText, { color: colors.ink }]}>{option.label}</Text>
        </Pressable>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    flex: 1,
    minHeight: 0,
  },
  scroll: {
    flex: 1,
  },
  content: {
    paddingTop: 26,
    paddingHorizontal: 18,
    paddingBottom: 92,
  },
  head: {
    width: '100%',
    maxWidth: 338,
    alignSelf: 'center',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginTop: 2,
    marginBottom: 18,
  },
  back: {
    width: 38,
    height: 38,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 12,
    borderWidth: 1,
    shadowOpacity: 0.06,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 6 },
    elevation: 4,
  },
  backIcon: {
    transform: [{ rotate: '180deg' }],
  },
  title: {
    fontSize: 24,
    lineHeight: 28.8,
    fontWeight: '600',
    letterSpacing: -0.96,
  },
  spacer: {
    flex: 1,
  },
  page: {
    width: '100%',
    maxWidth: 338,
    alignSelf: 'center',
  },
  card: {
    borderRadius: V9_RADII.card,
    overflow: 'hidden',
    borderWidth: 1,
    shadowOpacity: 0.05,
    shadowRadius: 16,
    shadowOffset: { width: 0, height: 6 },
    elevation: 4,
  },
  row: {
    minHeight: 52,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    borderBottomWidth: 1,
  },
  rowLabel: {
    flex: 1,
    minWidth: 0,
    fontWeight: '500',
  },
  rowValue: {
    marginLeft: 'auto',
    fontSize: 11,
  },
  toggle: {
    width: 34,
    height: 20,
    borderRadius: 10,
    padding: 2,
  },
  toggleKnob: {
    width: 16,
    height: 16,
    borderRadius: 8,
  },
  segment: {
    flexDirection: 'row',
    gap: 4,
    padding: 4,
    borderRadius: 10,
    // 窄屏上不让 segment 被同行 label 挤到截断，由 label 收缩让位。
    flexShrink: 0,
    width: 156,
  },
  segmentButton: {
    flex: 1,
    minHeight: 32,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 8,
  },
  segmentText: {
    fontSize: 11,
  },
  sheetPanel: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    borderTopLeftRadius: 16,
    borderTopRightRadius: 16,
    borderTopWidth: 1,
    paddingHorizontal: 18,
    paddingTop: 10,
  },
  sheetGrab: { alignSelf: 'center', width: 40, height: 4, borderRadius: 2, marginBottom: 10 },
  sheetHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 },
  sheetTitle: { fontSize: 15, fontWeight: '700' },
  sheetClose: { paddingHorizontal: 8, paddingVertical: 4 },
  sheetCloseText: { fontSize: 12, fontWeight: '700' },
});
