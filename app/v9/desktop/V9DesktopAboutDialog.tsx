import React, { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { V9Icon } from '../assets/icons';
import type { V9AppInfoSource } from '../backend/types';
import { V9_GLASS } from '../theme';
import { useV9 } from '../V9Provider';
import { readDesktopVersions, type V9DesktopVersions } from './detect';

/**
 * 「帮助 → 关于 Bluebird」：显示真实的后端版本与桌面壳环境，
 * 浏览器预览下退回「未连接 / 浏览器预览」，不编造版本号。
 */
export function V9DesktopAboutDialog({
  appInfoSource,
  onClose,
}: {
  appInfoSource?: V9AppInfoSource;
  onClose: () => void;
}) {
  const { colors, resolvedTheme } = useV9();
  const glass = V9_GLASS[resolvedTheme];
  const [serverVersion, setServerVersion] = useState<string | null>(null);
  const [versions, setVersions] = useState<V9DesktopVersions | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (appInfoSource) {
      appInfoSource.info()
        .then((info) => { if (!cancelled) setServerVersion(info?.version ?? null); })
        .catch(() => { if (!cancelled) setServerVersion(null); });
    }
    readDesktopVersions()
      .then((live) => { if (!cancelled) setVersions(live); })
      .catch(() => { if (!cancelled) setVersions(null); });
    return () => { cancelled = true; };
  }, [appInfoSource]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const rows = [
    { id: 'server', label: '后端版本', value: serverVersion ? `v${serverVersion}` : '未连接' },
    {
      id: 'desktop',
      label: '桌面壳',
      value: versions?.app ? `v${versions.app}` : '浏览器预览',
    },
    ...(versions?.electron ? [{ id: 'electron', label: 'Electron', value: versions.electron }] : []),
    ...(versions?.chrome ? [{ id: 'chrome', label: 'Chromium', value: versions.chrome }] : []),
  ];

  return (
    <View testID="desktop:about" style={styles.overlay}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel="关闭关于"
        onPress={onClose}
        style={styles.scrim}
      />
      <View
        style={[styles.card, { backgroundColor: glass.card, borderColor: glass.hairline }]}
      >
        <View style={[styles.mark, { backgroundColor: colors.ink }]}>
          <V9Icon name="bird" size={26} color={colors.on} />
        </View>
        <Text style={[styles.title, { color: colors.ink }]}>Bluebird</Text>
        <Text style={[styles.subtitle, { color: colors.mut }]}>个人 AI 助手 · 桌面版</Text>

        <View style={[styles.rows, { borderColor: glass.hairline }]}>
          {rows.map((row, index) => (
            <View
              key={row.id}
              style={[
                styles.row,
                index < rows.length - 1 && { borderBottomWidth: 1, borderBottomColor: glass.hairline },
              ]}
            >
              <Text style={[styles.rowLabel, { color: colors.mut }]}>{row.label}</Text>
              <Text style={[styles.rowValue, { color: colors.ink }]}>{row.value}</Text>
            </View>
          ))}
        </View>

        <Text style={[styles.note, { color: colors.mut }]}>数据保存在本机</Text>

        <Pressable
          testID="desktop:about-close"
          accessibilityRole="button"
          accessibilityLabel="关闭"
          onPress={onClose}
          style={({ pressed }) => [
            styles.close,
            { backgroundColor: pressed ? glass.washStrong : glass.wash, borderColor: glass.hairline },
          ]}
        >
          <Text style={[styles.closeText, { color: colors.ink }]}>关闭</Text>
        </Pressable>
      </View>
    </View>
  );
}

const FILL = { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 } as const;

const styles = StyleSheet.create({
  overlay: {
    ...FILL,
    zIndex: 140,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 24,
  },
  scrim: {
    ...FILL,
    backgroundColor: 'rgba(15, 20, 26, 0.32)',
  },
  card: {
    width: 340,
    maxWidth: '100%',
    alignItems: 'center',
    paddingHorizontal: 22,
    paddingTop: 24,
    paddingBottom: 18,
    borderWidth: 1,
    borderRadius: 18,
    shadowColor: '#151715',
    shadowOpacity: 0.22,
    shadowRadius: 40,
    shadowOffset: { width: 0, height: 18 },
    elevation: 26,
  },
  mark: {
    width: 54,
    height: 54,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 27,
  },
  title: {
    marginTop: 12,
    fontSize: 20,
    fontWeight: '700',
    letterSpacing: 0.2,
  },
  subtitle: {
    marginTop: 4,
    marginBottom: 16,
    fontSize: 12,
  },
  rows: {
    width: '100%',
    borderWidth: 1,
    borderRadius: 12,
    overflow: 'hidden',
  },
  row: {
    minHeight: 38,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 12,
  },
  rowLabel: {
    fontSize: 12,
  },
  rowValue: {
    marginLeft: 'auto',
    fontSize: 12.5,
    fontWeight: '500',
  },
  note: {
    marginTop: 12,
    fontSize: 11,
  },
  close: {
    width: '100%',
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 16,
    borderWidth: 1,
    borderRadius: 10,
  },
  closeText: {
    fontSize: 12.5,
    fontWeight: '600',
  },
});
