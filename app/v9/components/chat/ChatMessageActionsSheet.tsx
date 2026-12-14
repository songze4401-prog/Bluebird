import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { V9Icon, type V9IconName } from '../../assets/icons';
import type { V9ChatMessage } from '../../data/chat-mock';
import { V9_GLASS, V9_RADII } from '../../theme';
import { V9GlassSurface } from '../primitives/GlassSurface';
import { useV9 } from '../../V9Provider';

export function ChatMessageActionsSheet({
  message,
  onClose,
  onCopy,
  onFavorite,
  onRecall,
  onShare,
  onHide,
  onToggleVoice,
}: {
  message: V9ChatMessage;
  onClose: () => void;
  onCopy: () => void;
  onFavorite: () => void;
  onRecall: () => void;
  onShare: () => void;
  onHide: () => void;
  onToggleVoice?: () => void;
}) {
  const { colors, resolvedTheme } = useV9();
  const glass = V9_GLASS[resolvedTheme];
  const actions: {
    id: string;
    label: string;
    icon: V9IconName;
    onPress: () => void;
    danger?: boolean;
  }[] = [
    { id: 'copy', label: '复制文字', icon: 'copy', onPress: onCopy },
    { id: 'favorite', label: message.favorite ? '取消收藏' : '收藏消息', icon: 'star', onPress: onFavorite },
  ];
  if (message.voice && onToggleVoice) {
    actions.push({
      id: 'voice-toggle',
      label: message.voice.muted ? '转回语音' : '转成文字',
      icon: 'chat',
      onPress: onToggleVoice,
    });
  }
  if (message.role === 'user') {
    actions.push({ id: 'recall', label: '撤回这条消息', icon: 'recall', onPress: onRecall, danger: true });
  } else {
    actions.push({ id: 'share', label: '分享这条回复', icon: 'share', onPress: onShare });
    actions.push({ id: 'hide', label: '隐藏这条回复', icon: 'hide', onPress: onHide, danger: true });
  }

  return (
    <>
      <Pressable testID="chat:message-actions-scrim" accessibilityRole="button" accessibilityLabel="关闭弹层" onPress={onClose} style={styles.scrim} />
      <View
        testID="chat:message-actions"
        accessibilityRole="alert"
        accessibilityLabel="消息操作"
        style={[styles.sheet, { shadowColor: colors.ink }]}
      >
        <V9GlassSurface mode={resolvedTheme} radius={0} style={StyleSheet.absoluteFill} />
        <View style={[styles.grab, { backgroundColor: colors.line }]} />
        <View style={[styles.head, { borderBottomColor: colors.line }]}>
          <Text style={[styles.title, { color: colors.ink }]}>消息操作</Text>
          <Pressable accessibilityRole="button" accessibilityLabel="关闭" onPress={onClose} style={[styles.close, { backgroundColor: glass.wash }]}>
            <V9Icon name="close" size={20} color={colors.ink} />
          </Pressable>
        </View>
        <View style={styles.body}>
          <View style={[styles.actionList, { backgroundColor: glass.wash, borderColor: glass.hairline }]}>
            {actions.map((action) => (
              <Pressable
                key={action.id}
                testID={`chat:message-action:${action.id}`}
                accessibilityRole="button"
                onPress={action.onPress}
                style={[styles.actionRow, { borderBottomColor: colors.line }]}
              >
                <V9Icon name={action.icon} size={18} color={action.danger ? colors.down : colors.ink} />
                <Text style={[styles.actionText, { color: action.danger ? colors.down : colors.ink }]}>{action.label}</Text>
              </Pressable>
            ))}
          </View>
          <Text style={[styles.note, { color: colors.mut }]}>
            {message.role === 'user' ? '用户消息 · 长按、右键或聚焦后按回车打开' : '模型回复 · 长按、右键或聚焦后按回车打开'}
          </Text>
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
    gap: 10,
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
  actionList: {
    borderRadius: 14,
    borderWidth: 1,
    overflow: 'hidden',
  },
  actionRow: {
    minHeight: 50,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 14,
    borderBottomWidth: 1,
  },
  actionText: {
    fontSize: 13,
    fontWeight: '500',
  },
  note: {
    marginTop: 12,
    marginHorizontal: 2,
    fontSize: 10,
    lineHeight: 16,
  },
});
