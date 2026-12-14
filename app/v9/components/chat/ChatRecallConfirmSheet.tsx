import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { V9Icon } from '../../assets/icons';
import { V9_GLASS, V9_RADII } from '../../theme';
import { V9GlassSurface } from '../primitives/GlassSurface';
import { useV9 } from '../../V9Provider';

export function ChatRecallConfirmSheet({
  onCancel,
  onConfirm,
}: {
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { colors, resolvedTheme } = useV9();
  const glass = V9_GLASS[resolvedTheme];
  return (
    <>
      <Pressable testID="chat:recall-scrim" accessibilityRole="button" accessibilityLabel="关闭弹层" onPress={onCancel} style={styles.scrim} />
      <View
        testID="chat:recall-confirm"
        accessibilityRole="alert"
        accessibilityLabel="撤回消息"
        style={styles.sheet}
      >
        <V9GlassSurface mode={resolvedTheme} radius={0} style={StyleSheet.absoluteFill} />
        <View style={[styles.grab, { backgroundColor: colors.line }]} />
        <View style={[styles.head, { borderBottomColor: colors.line }]}>
          <Text style={[styles.title, { color: colors.ink }]}>撤回消息</Text>
          <Pressable accessibilityRole="button" accessibilityLabel="关闭" onPress={onCancel} style={styles.close}>
            <V9Icon name="close" size={20} color={colors.ink} />
          </Pressable>
        </View>
        <View style={styles.body}>
          <View style={[styles.card, { borderBottomColor: colors.line }]}>
            <Text style={[styles.cardTitle, { color: colors.ink }]}>确认撤回这条消息？</Text>
            <Text style={[styles.cardText, { color: colors.sec }]}>撤回后将从当前对话中移除。</Text>
          </View>
          <View style={styles.actions}>
            <Pressable testID="chat:recall-confirm-button" accessibilityRole="button" onPress={onConfirm} style={[styles.button, { backgroundColor: colors.ink, borderColor: colors.ink }]}>
              <Text style={[styles.buttonText, { color: colors.on }]}>确认撤回</Text>
            </Pressable>
            <Pressable testID="chat:recall-cancel-button" accessibilityRole="button" onPress={onCancel} style={[styles.button, { backgroundColor: glass.wash, borderColor: glass.hairline }]}>
              <Text style={[styles.buttonText, { color: colors.ink }]}>取消</Text>
            </Pressable>
          </View>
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
    zIndex: 21,
    overflow: 'hidden',
    borderTopLeftRadius: V9_RADII.sheet,
    borderTopRightRadius: V9_RADII.sheet,
  },
  grab: {
    width: 36,
    height: 4,
    marginTop: 10,
    marginBottom: 4,
    alignSelf: 'center',
    borderRadius: 2,
  },
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 20,
    paddingTop: 8,
    paddingBottom: 14,
    borderBottomWidth: 1,
  },
  title: {
    flex: 1,
    fontSize: 17,
    fontWeight: '600',
    letterSpacing: -0.34,
  },
  close: {
    width: 34,
    height: 34,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 17,
  },
  body: {
    flex: 1,
    padding: 14,
  },
  card: {
    padding: 14,
    borderBottomWidth: 1,
  },
  cardTitle: {
    marginTop: 7,
    marginBottom: 6,
    fontSize: 13,
    fontWeight: '600',
  },
  cardText: {
    fontSize: 12,
    lineHeight: 19,
  },
  actions: {
    flexDirection: 'row',
    gap: 7,
    marginTop: 11,
  },
  button: {
    minHeight: 36,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 12,
    borderWidth: 1,
    borderRadius: 10,
  },
  buttonText: {
    fontSize: 12,
    fontWeight: '600',
  },
});
