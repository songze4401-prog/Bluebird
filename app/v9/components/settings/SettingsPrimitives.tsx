import React from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { V9Icon, type V9IconName } from '../../assets/icons';
import { V9_RADII } from '../../theme';
import { useV9 } from '../../V9Provider';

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
  const { colors } = useV9();
  return (
    <View testID={testID} style={styles.screen}>
      <ScrollView style={styles.scroll} contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
        <View style={styles.head}>
          {onBack && (
            <Pressable testID={`${testID}:back`} accessibilityRole="button" accessibilityLabel="返回" onPress={onBack} style={styles.back}>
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
  const { colors } = useV9();
  return <View testID={testID} style={[styles.card, { backgroundColor: colors.surface }, style]}>{children}</View>;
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
      <Text style={[styles.rowLabel, { color: danger ? colors.down : colors.ink, fontSize: 12 * fontScale }]}>{label}</Text>
      {value && <Text style={[styles.rowValue, { color: colors.ink }]}>{value}</Text>}
      {right}
    </>
  );

  if (onPress) {
    return <Pressable testID={testID} accessibilityRole="button" onPress={onPress} style={[styles.row, { backgroundColor: colors.surface, borderBottomColor: colors.line }]}>{content}</Pressable>;
  }
  return <View testID={testID} style={[styles.row, { backgroundColor: colors.surface, borderBottomColor: colors.line }]}>{content}</View>;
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
    backgroundColor: '#ffffff',
    shadowColor: '#151715',
    shadowOpacity: 0.07,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 7 },
    elevation: 6,
  },
  backIcon: {
    transform: [{ rotate: '180deg' }],
  },
  title: {
    fontSize: 24,
    lineHeight: 28.8,
    fontWeight: '700',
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
    shadowColor: '#151715',
    shadowOpacity: 0.07,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 7 },
    elevation: 6,
  },
  row: {
    minHeight: 50,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    borderBottomWidth: 1,
  },
  rowLabel: {
    flex: 1,
    minWidth: 0,
  },
  rowValue: {
    marginLeft: 'auto',
    fontSize: 10,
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
});
