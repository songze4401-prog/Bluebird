import React from 'react';
import { Image, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { V9Icon, type V9IconName } from '../../assets/icons';
import { V9_CHROME, V9_GLASS } from '../../theme';
import { useV9 } from '../../V9Provider';
import type { V9SettingsSection } from '../../data/settings-mock';

export type V9DesktopSettingsSection = V9SettingsSection;

// 左栏分组：和附件里的 TRAE / WorkBuddy 设置一样，先分组标题再列条目。
// 不再保留「常规」聚合页：它每行都能在下面这些页面里找到，属于重复入口。
const NAV_GROUPS: {
  id: string;
  label: string;
  items: { section: V9DesktopSettingsSection; label: string; icon: V9IconName }[];
}[] = [
  {
    id: 'account',
    label: '账号',
    items: [
      { section: 'account', label: '账号', icon: 'user' },
      { section: 'devices', label: '设备', icon: 'desktop' },
      { section: 'connections', label: '连接', icon: 'connect' },
    ],
  },
  {
    id: 'assistant',
    label: '助手',
    items: [
      { section: 'model', label: '模型', icon: 'build' },
      // 联网搜索单独成页：导航只显示「搜索」，避免和其它入口挤在一起。
      { section: 'search-mcp', label: '搜索', icon: 'search' },
      { section: 'memory', label: '记忆', icon: 'memory' },
      { section: 'autonomy', label: '自主执行', icon: 'system' },
      { section: 'voice', label: '语音', icon: 'wave' },
      { section: 'skills', label: '技能', icon: 'grid' },
      // 用量用条形图图标，和「系统」的折线区分开。
      { section: 'usage', label: '用量', icon: 'system' },
      { section: 'system', label: '系统', icon: 'activity' },
    ],
  },
  {
    id: 'personal',
    label: '个性化',
    items: [
      { section: 'profile', label: '编辑', icon: 'persona' },
      { section: 'wallpaper', label: '外观', icon: 'image' },
      { section: 'language', label: '语言', icon: 'globe' },
      { section: 'font-size', label: '字号', icon: 'type' },
    ],
  },
  {
    id: 'about',
    label: '其他',
    items: [{ section: 'about', label: '关于', icon: 'info' }],
  },
];

/**
 * 桌面设置全屏壳：左侧分组导航 + 右侧内容区。
 * 桌面进入设置时应用左栏会让位给这个壳，回应用由左上角「返回应用」完成。
 */
export function V9DesktopSettingsShell({
  section,
  onSelect,
  onBackToApp,
  children,
}: {
  section: V9DesktopSettingsSection;
  onSelect: (section: V9DesktopSettingsSection) => void;
  onBackToApp: () => void;
  children: React.ReactNode;
}) {
  const { colors, resolvedTheme, avatarUri } = useV9();
  const glass = V9_GLASS[resolvedTheme];
  // 设置侧栏文字固定纯白/纯黑：原来的二级灰在深色下发灰，读起来像「黑字」。
  const navInk = resolvedTheme === 'dark' ? '#ffffff' : '#000000';

  return (
    <View testID="desktop:settings" style={styles.root}>
      <View testID="desktop:settings-nav" style={[styles.sidebar, { borderRightColor: glass.outline }]}>
        {/* 和主左栏一致：框体实色底，和标题栏同色；玻璃只留给输入卡和浮层。 */}
        <View
          pointerEvents="none"
          style={[StyleSheet.absoluteFill, { backgroundColor: V9_CHROME[resolvedTheme] }]}
        />

        <Pressable
          testID="desktop:settings-back"
          accessibilityRole="button"
          accessibilityLabel="返回应用"
          onPress={onBackToApp}
          style={({ pressed }) => [styles.back, pressed && { backgroundColor: colors.soft }]}
        >
          <View style={styles.backIcon}><V9Icon name="chevron" size={14} color={navInk} /></View>
          <Text style={[styles.backText, { color: navInk }]}>返回应用</Text>
        </Pressable>

        <View style={styles.identity}>
          <View style={[styles.avatar, { backgroundColor: colors.soft }]}>
            {avatarUri ? (
              <Image source={{ uri: avatarUri }} style={styles.avatarImage} />
            ) : (
              <V9Icon name="user" size={16} color={navInk} />
            )}
          </View>
          <View style={styles.identityMain}>
            <Text style={[styles.identityName, { color: navInk }]}>用户</Text>
            <Text style={[styles.identitySub, { color: navInk }]}>本地账号</Text>
          </View>
        </View>

        <ScrollView showsVerticalScrollIndicator={false} contentContainerStyle={styles.navContent}>
          {NAV_GROUPS.map((group) => (
            <View key={group.id} style={styles.navGroup}>
              <Text style={[styles.navGroupLabel, { color: navInk }]}>{group.label}</Text>
              {group.items.map((item) => {
                const active = item.section === section;
                return (
                  <Pressable
                    key={item.section}
                    testID={`desktop:settings-nav:${item.section}`}
                    accessibilityRole="button"
                    accessibilityLabel={item.label}
                    accessibilityState={{ selected: active }}
                    onPress={() => onSelect(item.section)}
                    style={[styles.navItem, active && { backgroundColor: colors.soft }]}
                  >
                    <V9Icon name={item.icon} size={17} color={navInk} />
                    <Text
                      style={[
                        styles.navItemText,
                        { color: navInk },
                        active && styles.navItemTextActive,
                      ]}
                    >
                      {item.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ))}
        </ScrollView>
      </View>

      <View style={styles.content}>
        <View style={styles.contentInner}>{children}</View>
      </View>
    </View>
  );
}

/** 设置页标题：大标题 + 一行说明，后面跟分组卡片。 */
export function V9SettingsPageHead({ title, subtitle }: { title: string; subtitle?: string }) {
  const { colors } = useV9();
  return (
    <View style={styles.head}>
      <Text style={[styles.headTitle, { color: colors.ink }]}>{title}</Text>
      {subtitle ? <Text style={[styles.headSub, { color: colors.mut }]}>{subtitle}</Text> : null}
    </View>
  );
}

/** 分组：小标题 + 一张圆角卡，行之间用发丝线分隔。 */
export function V9SettingsGroup({ label, children }: { label: string; children: React.ReactNode }) {
  const { colors, resolvedTheme } = useV9();
  const glass = V9_GLASS[resolvedTheme];
  return (
    <View style={styles.group}>
      <Text style={[styles.groupLabel, { color: colors.mut }]}>{label}</Text>
      <View style={[styles.card, { backgroundColor: glass.card, borderColor: glass.hairline }]}>{children}</View>
    </View>
  );
}

/** 行式设置项：左侧标题 + 说明，右侧控件或「值 + 箭头」。 */
export function V9SettingsRow({
  testID,
  title,
  description,
  leading,
  right,
  onPress,
  last,
  danger,
}: {
  testID?: string;
  title: string;
  description?: string;
  leading?: React.ReactNode;
  right?: React.ReactNode;
  onPress?: () => void;
  last?: boolean;
  danger?: boolean;
}) {
  const { colors, fontScale } = useV9();
  const body = (
    <>
      {leading}
      <View style={styles.rowMain}>
        <Text style={[styles.rowTitle, { color: danger ? colors.down : colors.ink, fontSize: 13 * fontScale }]}>
          {title}
        </Text>
        {description ? (
          <Text style={[styles.rowDesc, { color: colors.mut, fontSize: 11.5 * fontScale }]}>{description}</Text>
        ) : null}
      </View>
      {right}
    </>
  );
  const border = last ? null : { borderBottomWidth: 1, borderBottomColor: colors.line };

  if (onPress) {
    return (
      <Pressable
        testID={testID}
        accessibilityRole="button"
        accessibilityLabel={title}
        onPress={onPress}
        style={({ pressed }) => [styles.row, border, pressed && { backgroundColor: colors.soft }]}
      >
        {body}
      </Pressable>
    );
  }
  return <View testID={testID} style={[styles.row, border]}>{body}</View>;
}

/** 右侧「值 + 箭头」：只表达可点进去，不自造编辑能力。 */
export function V9SettingsValue({ text }: { text: string }) {
  const { colors } = useV9();
  return (
    <View style={styles.value}>
      <Text style={[styles.valueText, { color: colors.mut }]}>{text}</Text>
      <V9Icon name="chevron" size={15} color={colors.mut} />
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minHeight: 0,
    flexDirection: 'row',
  },
  sidebar: {
    width: 264,
    paddingHorizontal: 12,
    paddingTop: 10,
    paddingBottom: 12,
    borderRightWidth: 1,
  },
  back: {
    height: 34,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 8,
    borderRadius: 8,
  },
  backIcon: {
    transform: [{ rotate: '180deg' }],
  },
  backText: {
    fontSize: 12,
    fontWeight: '500',
  },
  identity: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 8,
    paddingTop: 8,
    paddingBottom: 12,
  },
  avatar: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 17,
    overflow: 'hidden',
  },
  avatarImage: {
    width: 34,
    height: 34,
    borderRadius: 17,
  },
  identityMain: {
    flex: 1,
    minWidth: 0,
  },
  identityName: {
    fontSize: 13,
    fontWeight: '600',
  },
  identitySub: {
    marginTop: 2,
    fontSize: 10.5,
  },
  navContent: {
    paddingBottom: 8,
  },
  navGroup: {
    paddingTop: 10,
    gap: 1,
  },
  navGroupLabel: {
    paddingHorizontal: 8,
    paddingBottom: 4,
    fontSize: 10.5,
    fontWeight: '500',
    letterSpacing: 0.6,
  },
  navItem: {
    height: 34,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
    paddingHorizontal: 8,
    borderRadius: 8,
  },
  navItemText: {
    fontSize: 12.5,
    fontWeight: '400',
  },
  navItemTextActive: {
    fontWeight: '600',
  },
  content: {
    flex: 1,
    minWidth: 0,
  },
  contentInner: {
    flex: 1,
    width: '100%',
    maxWidth: 780,
    alignSelf: 'center',
    paddingHorizontal: 40,
  },
  head: {
    paddingTop: 26,
    paddingBottom: 18,
  },
  headTitle: {
    fontSize: 24,
    lineHeight: 30,
    fontWeight: '600',
    letterSpacing: -0.4,
  },
  headSub: {
    marginTop: 6,
    fontSize: 12,
  },
  group: {
    marginBottom: 20,
  },
  groupLabel: {
    marginBottom: 8,
    paddingHorizontal: 2,
    fontSize: 11.5,
    fontWeight: '500',
  },
  card: {
    overflow: 'hidden',
    borderWidth: 1,
    borderRadius: 14,
  },
  row: {
    minHeight: 56,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    paddingHorizontal: 16,
    paddingVertical: 12,
  },
  rowMain: {
    flex: 1,
    minWidth: 0,
    gap: 3,
  },
  rowTitle: {
    fontWeight: '500',
  },
  rowDesc: {
    lineHeight: 16,
  },
  value: {
    flexShrink: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
  },
  valueText: {
    fontSize: 12,
  },
});
