import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { V9Icon } from '../../assets/icons';
import { V9_RADII } from '../../theme';

export function ChatRecallConfirmSheet({
  onCancel,
  onConfirm,
}: {
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <>
      <Pressable testID="chat:recall-scrim" accessibilityRole="button" accessibilityLabel="关闭弹层" onPress={onCancel} style={styles.scrim} />
      <View testID="chat:recall-confirm" accessibilityRole="dialog" accessibilityLabel="撤回消息" style={styles.sheet}>
        <View style={styles.grab} />
        <View style={styles.head}>
          <Text style={styles.title}>撤回消息</Text>
          <Pressable accessibilityRole="button" accessibilityLabel="关闭" onPress={onCancel} style={styles.close}>
            <V9Icon name="close" size={20} color="#151715" />
          </Pressable>
        </View>
        <View style={styles.body}>
          <View style={styles.card}>
            <Text style={styles.cardTitle}>确认撤回这条消息？</Text>
            <Text style={styles.cardText}>撤回后将从当前对话中移除。</Text>
          </View>
          <View style={styles.actions}>
            <Pressable testID="chat:recall-confirm-button" accessibilityRole="button" onPress={onConfirm} style={[styles.button, styles.primary]}>
              <Text style={styles.primaryText}>确认撤回</Text>
            </Pressable>
            <Pressable testID="chat:recall-cancel-button" accessibilityRole="button" onPress={onCancel} style={styles.button}>
              <Text style={styles.buttonText}>取消</Text>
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
    backgroundColor: '#ffffff',
  },
  grab: {
    width: 36,
    height: 4,
    marginTop: 10,
    marginBottom: 4,
    alignSelf: 'center',
    borderRadius: 2,
    backgroundColor: 'rgba(21,23,21,.09)',
  },
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 20,
    paddingTop: 8,
    paddingBottom: 14,
    borderBottomWidth: 1,
    borderBottomColor: 'rgba(21,23,21,.09)',
  },
  title: {
    flex: 1,
    fontSize: 17,
    fontWeight: '700',
    color: '#151715',
  },
  close: {
    width: 38,
    height: 38,
    alignItems: 'center',
    justifyContent: 'center',
  },
  body: {
    flex: 1,
    padding: 14,
  },
  card: {
    padding: 14,
    borderBottomWidth: 1,
    borderBottomColor: 'rgba(21,23,21,.09)',
  },
  cardTitle: {
    marginTop: 7,
    marginBottom: 6,
    fontSize: 13,
    fontWeight: '700',
    color: '#151715',
  },
  cardText: {
    fontSize: 11,
    lineHeight: 17.6,
    color: '#151715',
  },
  actions: {
    flexDirection: 'row',
    gap: 7,
    marginTop: 11,
  },
  button: {
    minHeight: 34,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 12,
    borderWidth: 1,
    borderColor: 'rgba(21,23,21,.09)',
    borderRadius: 9,
    backgroundColor: '#ffffff',
  },
  primary: {
    borderColor: '#151715',
    backgroundColor: '#151715',
  },
  buttonText: {
    fontSize: 11,
    fontWeight: '700',
    color: '#151715',
  },
  primaryText: {
    fontSize: 11,
    fontWeight: '700',
    color: '#ffffff',
  },
});
