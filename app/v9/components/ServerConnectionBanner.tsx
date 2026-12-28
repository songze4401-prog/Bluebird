import React from 'react';
import { Platform, Pressable, StyleSheet, Text, View } from 'react-native';

import { useV9 } from '../V9Provider';

/**
 * 未连接远程后端时的常驻提示条（仅 Android 手机壳）。
 *
 * 正式 APK 不内联服务器地址；没有保存的连接时各页面会回落到演示数据。
 * 这里直接说明「当前显示演示数据」并提供直达「服务器连接」页的入口，
 * 避免用户把演示数据当成真实数据。连接成功后 Root 重挂载，本提示自动消失。
 */
export function ServerConnectionBanner({ connected }: { connected: boolean }) {
  const { colors, view, settingsSection, openSettings } = useV9();
  if (Platform.OS !== 'android' || connected) return null;
  if (view === 'settings' && settingsSection === 'server-connection') return null;

  return (
    <View
      testID="v9:server-guide"
      style={[styles.wrap, { backgroundColor: colors.soft, borderColor: colors.line }]}
    >
      <Text testID="v9:server-guide:text" style={[styles.text, { color: colors.ink }]}>
        尚未连接 Bluebird 服务器，当前显示演示数据
      </Text>
      <Pressable
        testID="v9:server-guide:connect"
        accessibilityRole="button"
        accessibilityLabel="去连接 Bluebird 服务器"
        onPress={() => openSettings('server-connection')}
        style={[styles.button, { backgroundColor: colors.ink }]}
      >
        <Text style={[styles.buttonText, { color: colors.bg }]}>去连接</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginHorizontal: 12,
    marginBottom: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 12,
    borderWidth: StyleSheet.hairlineWidth,
  },
  text: { flex: 1, fontSize: 11, lineHeight: 16, fontWeight: '600' },
  button: {
    minHeight: 30,
    paddingHorizontal: 12,
    borderRadius: 999,
    alignItems: 'center',
    justifyContent: 'center',
  },
  buttonText: { fontSize: 11, fontWeight: '700' },
});
