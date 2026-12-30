import React from 'react';
import { Animated, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { V9Icon, type V9IconName } from '../../assets/icons';
import { V9_GLASS, V9_RADII } from '../../theme';
import { useV9 } from '../../V9Provider';
import { isV9DesktopLayout } from '../../desktop/detect';
import { V9GlassSurface } from '../primitives/GlassSurface';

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
  subtitle,
  onBack,
  children,
  right,
  testID,
  overlay,
}: {
  title: string;
  subtitle?: string;
  onBack?: () => void;
  children: React.ReactNode;
  right?: React.ReactNode;
  testID: string;
  overlay?: React.ReactNode;
}) {
  const { colors, resolvedTheme } = useV9();
  const glass = V9_GLASS[resolvedTheme];
  const desktop = isV9DesktopLayout();

  // 桌面全屏设置里导航常驻，页头不再重复返回键：只留大标题 + 说明 + 右上角操作。
  if (desktop) {
    return (
      <View testID={testID} style={styles.screen}>
        <ScrollView style={styles.scroll} contentContainerStyle={styles.desktopContent} showsVerticalScrollIndicator={false}>
          <View style={styles.desktopHead}>
            <View style={styles.desktopHeadMain}>
              <Text style={[styles.desktopTitle, { color: colors.ink }]}>{title}</Text>
              {subtitle ? <Text style={[styles.desktopSub, { color: colors.mut }]}>{subtitle}</Text> : null}
            </View>
            {right}
          </View>
          <View style={styles.desktopPage}>{children}</View>
        </ScrollView>
        {overlay}
      </View>
    );
  }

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
              style={[styles.back, { backgroundColor: glass.card, shadowColor: colors.ink }]}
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
  const { resolvedTheme } = useV9();
  const glass = V9_GLASS[resolvedTheme];
  const desktop = isV9DesktopLayout();
  if (desktop) {
    // 桌面与设置主页同一张卡：实心卡面 + 发丝边，不再叠壁纸虚化。
    return (
      <View
        testID={testID}
        style={[styles.card, styles.desktopCard, { backgroundColor: glass.card, borderColor: glass.hairline }, style]}
      >
        {children}
      </View>
    );
  }
  return (
    <View testID={testID} style={[styles.card, style]}>
      {/* 卡片和导航胶囊同一块玻璃：内部铺壁纸虚化 + 洗色，不再铺实心白。 */}
      <V9GlassSurface mode={resolvedTheme} radius={V9_RADII.card} style={StyleSheet.absoluteFill} />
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
  const desktop = isV9DesktopLayout();
  const content = (
    <>
      {icon && <V9Icon name={icon} size={20} color={danger ? colors.down : colors.ink} />}
      <Text style={[styles.rowLabel, { color: danger ? colors.down : colors.ink, fontSize: 13.5 * fontScale }]}>{label}</Text>
      {value && <Text style={[styles.rowValue, { color: colors.sec }]}>{value}</Text>}
      {right}
    </>
  );

  if (onPress) {
    return <Pressable testID={testID} accessibilityRole="button" onPress={onPress} style={[styles.row, desktop && styles.desktopRow, { borderBottomColor: colors.line }]}>{content}</Pressable>;
  }
  return <View testID={testID} style={[styles.row, desktop && styles.desktopRow, { borderBottomColor: colors.line }]}>{content}</View>;
}

export function SettingsToggle({
  value,
  onChange,
  label,
  testID,
  disabled = false,
}: {
  value: boolean;
  onChange: () => void;
  label: string;
  testID?: string;
  disabled?: boolean;
}) {
  const { colors } = useV9();
  return (
    <Pressable
      testID={testID}
      accessibilityRole="switch"
      accessibilityLabel={label}
      accessibilityState={{ checked: value, disabled }}
      disabled={disabled}
      onPress={onChange}
      style={[styles.toggle, { backgroundColor: value ? colors.ink : colors.soft }, disabled && { opacity: 0.45 }]}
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
  const { colors, resolvedTheme } = useV9();
  // 深色主题下 surface 比 soft 更深，选中块会像个凹坑；改用提亮的半透明白让选中项浮起来。
  const selectedBackground = resolvedTheme === 'dark' ? 'rgba(241, 241, 236, 0.14)' : colors.surface;
  return (
    <View testID={testID} style={[styles.segment, { backgroundColor: colors.soft, width }]}>
      {options.map((option) => {
        const selected = option.id === value;
        return (
          <Pressable
            key={option.id}
            testID={`${testID}:${option.id}`}
            accessibilityRole="button"
            accessibilityState={{ selected }}
            onPress={() => onChange(option.id)}
            style={[styles.segmentButton, selected && { backgroundColor: selectedBackground }]}
          >
            <Text numberOfLines={1} style={[styles.segmentText, { color: selected ? colors.ink : colors.mut }, selected && styles.segmentTextActive]}>{option.label}</Text>
          </Pressable>
        );
      })}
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
    shadowOpacity: 0.05,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 7 },
    elevation: 2,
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
  // 桌面：全屏设置的内容区已经由壳给了最大宽度和左右留白，这里只负责页头排版。
  desktopContent: {
    paddingTop: 26,
    paddingBottom: 80,
  },
  desktopHead: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 16,
    marginBottom: 18,
  },
  desktopHeadMain: {
    flex: 1,
    minWidth: 0,
  },
  desktopTitle: {
    fontSize: 24,
    lineHeight: 30,
    fontWeight: '600',
    letterSpacing: -0.4,
  },
  desktopSub: {
    marginTop: 6,
    fontSize: 12,
  },
  card: {
    borderRadius: V9_RADII.card,
    overflow: 'hidden',
    // 不加描边、不加 Android elevation：浅底上半透卡片套阴影会渗出灰框。
    shadowOpacity: 0.04,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 7 },
  },
  // 桌面卡：和设置主页同一套实心卡面 + 发丝边。
  desktopCard: {
    borderWidth: 1,
    borderRadius: 14,
    shadowOpacity: 0,
    elevation: 0,
  },
  desktopRow: {
    minHeight: 56,
    gap: 12,
    paddingHorizontal: 16,
  },
  desktopPage: {
    width: '100%',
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
    gap: 2,
    padding: 3,
    borderRadius: 9,
    // 窄屏上不让 segment 被同行 label 挤到截断，由 label 收缩让位。
    flexShrink: 0,
    width: 156,
  },
  segmentButton: {
    flex: 1,
    minHeight: 30,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 6,
  },
  segmentText: {
    fontSize: 12,
    fontWeight: '500',
  },
  segmentTextActive: {
    fontWeight: '600',
  },
  sheetPanel: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    paddingHorizontal: 18,
    paddingTop: 10,
  },
  sheetGrab: { alignSelf: 'center', width: 40, height: 4, borderRadius: 2, marginBottom: 10 },
  sheetHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12 },
  sheetTitle: { fontSize: 15, fontWeight: '700' },
  sheetClose: { paddingHorizontal: 8, paddingVertical: 4 },
  sheetCloseText: { fontSize: 12, fontWeight: '700' },
});
