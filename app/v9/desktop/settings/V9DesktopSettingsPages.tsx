import React, { useState } from 'react';
import { Image, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { V9Icon } from '../../assets/icons';
import { SettingsSegment } from '../../components/settings/SettingsPrimitives';
import { V9_ACCENTS } from '../../theme';
import { useV9 } from '../../V9Provider';
import {
  V9SettingsGroup,
  V9SettingsPageHead,
  V9SettingsRow,
} from './V9DesktopSettingsShell';

/** 账号页：照着附件的「标题 + 说明 + 分组行」呈现账号类型与数据位置。 */
export function V9DesktopAccountPage() {
  const { colors, avatarUri, showToast } = useV9();
  const [selected, setSelected] = useState('local');

  const accounts = [
    { id: 'local', name: '用户账号', sub: '当前设备 · 数据保存在本机', badge: '本' },
    { id: 'workspace', name: '工作区账号', sub: '团队协作', badge: '工' },
  ];

  return (
    <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent} showsVerticalScrollIndicator={false}>
      <V9SettingsPageHead title="账号" subtitle="查看你的账号信息" />

      <V9SettingsGroup label="账号信息">
        {accounts.map((account, index) => (
          <V9SettingsRow
            key={account.id}
            testID={`settings:account:row:${account.id}`}
            title={account.name}
            description={account.sub}
            leading={(
              <View style={[styles.accountBadge, { backgroundColor: colors.soft }]}>
                {index === 0 && avatarUri ? (
                  <Image source={{ uri: avatarUri }} style={styles.avatarImage} />
                ) : (
                  <Text style={[styles.accountBadgeText, { color: colors.ink }]}>{account.badge}</Text>
                )}
              </View>
            )}
            right={selected === account.id ? <V9Icon name="check" size={18} color={colors.ink} /> : null}
            onPress={() => {
              setSelected(account.id);
              showToast(`已切换到${account.name}`);
            }}
            last={index === accounts.length - 1}
          />
        ))}
      </V9SettingsGroup>

      <V9SettingsGroup label="数据">
        <V9SettingsRow
          title="数据保存位置"
          description="聊天、记忆与设置保存在本机数据目录，不会上传到第三方"
          right={<Text style={[styles.plainValue, { color: colors.mut }]}>仅本机</Text>}
          last
        />
      </V9SettingsGroup>

      <V9SettingsGroup label="其他">
        <V9SettingsRow
          testID="settings:logout"
          title="退出登录"
          description="仅退出本机登录状态，聊天与记忆不受影响"
          danger
          onPress={() => showToast('已退出登录（演示）')}
          last
        />
      </V9SettingsGroup>
    </ScrollView>
  );
}

/**
 * 外观页：主题与强调色。
 * 壁纸功能已下线：深浅模式各自使用原生壁纸，不再提供选择。
 */
export function V9DesktopAppearancePage() {
  const {
    colors,
    themePreference,
    setThemePreference,
    accent,
    setAccent,
  } = useV9();

  return (
    <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent} showsVerticalScrollIndicator={false}>
      <V9SettingsPageHead title="外观" subtitle="主题与强调色" />

      <V9SettingsGroup label="主题">
        <V9SettingsRow
          testID="settings:theme"
          title="主题"
          description="浅色、深色或跟随系统"
          right={(
            <SettingsSegment
              testID="settings:theme:segment"
              options={[
                { id: 'light', label: '浅色' },
                { id: 'dark', label: '深色' },
                { id: 'system', label: '系统' },
              ]}
              value={themePreference}
              onChange={setThemePreference}
              width={186}
            />
          )}
        />
        <V9SettingsRow
          testID="settings:accent"
          title="强调色"
          description="按钮与选中态的强调颜色"
          right={(
            <View style={styles.swatches}>
              {V9_ACCENTS.map((item) => (
                <Pressable
                  key={item.id}
                  testID={`settings:accent-swatch:${item.id}`}
                  accessibilityRole="button"
                  accessibilityLabel={item.label}
                  accessibilityState={{ selected: accent === item.id }}
                  onPress={() => setAccent(item.id)}
                  style={[
                    styles.swatch,
                    { backgroundColor: item.value },
                    accent === item.id && [styles.swatchActive, { borderColor: colors.ink }],
                  ]}
                />
              ))}
            </View>
          )}
          last
        />
      </V9SettingsGroup>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: {
    flex: 1,
    minHeight: 0,
  },
  scrollContent: {
    paddingTop: 26,
    paddingBottom: 72,
  },
  accountBadge: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 12,
    overflow: 'hidden',
  },
  accountBadgeText: {
    fontSize: 12,
    fontWeight: '700',
  },
  avatarImage: {
    width: 36,
    height: 36,
    borderRadius: 18,
  },
  swatches: {
    flexShrink: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  swatch: {
    width: 22,
    height: 22,
    borderRadius: 11,
  },
  swatchActive: {
    borderWidth: 2,
  },
  plainValue: {
    flexShrink: 0,
    fontSize: 12,
  },
});
