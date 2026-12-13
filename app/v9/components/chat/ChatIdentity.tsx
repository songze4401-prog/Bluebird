import React from 'react';
import { Image, Pressable, StyleSheet, View } from 'react-native';

import { V9Icon } from '../../assets/icons';
import { V9_SIZES } from '../../theme';
import { useV9 } from '../../V9Provider';
import { V9GlassSurface } from '../primitives/GlassSurface';

export function ChatIdentity({
  onHistory,
  onNewChat,
  onCall,
  onProfile,
}: {
  onHistory: () => void;
  onNewChat: () => void;
  onCall: () => void;
  onProfile: () => void;
}) {
  const { colors, avatarUri, resolvedTheme } = useV9();

  return (
    <View testID="chat:header" style={styles.identity}>
      <V9GlassSurface
        mode={resolvedTheme}
        radius={V9_SIZES.navHeight / 2}
        style={styles.panel}
      >
        <Pressable
          testID="chat:history-button"
          accessibilityRole="button"
          accessibilityLabel="历史对话"
          onPress={onHistory}
          style={styles.action}
        >
          <V9Icon name="menu-lines" size={23} strokeWidth={1.9} color={colors.ink} />
        </Pressable>
        <View testID="chat:header-divider" style={styles.divider} />
        <Pressable
          testID="chat:call-button"
          accessibilityRole="button"
          accessibilityLabel="打电话"
          onPress={onCall}
          style={[styles.action, styles.callAction]}
        >
          <V9Icon name="phone" size={23} strokeWidth={1.9} color={colors.ink} />
        </Pressable>
        <View style={styles.grow} />
        <Pressable
          testID="chat:new-chat-button"
          accessibilityRole="button"
          accessibilityLabel="新对话"
          onPress={onNewChat}
          style={[styles.action, styles.newAction]}
        >
          <V9Icon name="nav-chat" size={23} strokeWidth={1.9} color={colors.ink} />
        </Pressable>
      </V9GlassSurface>
      <Pressable
        testID="chat:avatar"
        accessibilityRole="button"
        accessibilityLabel="打开 Bluebird 资料"
        onPress={onProfile}
        style={[styles.avatarBubble, { backgroundColor: colors.surface }]}
      >
        <View style={styles.brand}>
          {avatarUri ? (
            <Image
              testID="chat:avatar-image"
              source={{ uri: avatarUri }}
              style={styles.avatarImage}
            />
          ) : (
            <V9Icon name="plus" size={28} strokeWidth={1.8} color="#151715" />
          )}
        </View>
        <View
          testID="chat:status-dot"
          style={[styles.statusDot, { borderColor: colors.surface, backgroundColor: colors.up }]}
        />
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  identity: {
    height: V9_SIZES.identity,
    marginTop: 14,
    marginHorizontal: 18,
    zIndex: 8,
  },
  panel: {
    position: 'absolute',
    left: 22,
    top: 0,
    // 宽度按三个动作按钮（菜单 / 电话 / 新对话）重算：保持原来 196 左右
    // 的胶囊长度，靠压缩按钮尺寸与右边距腾出均匀间距，不靠把胶囊拉长。
    width: 198,
    height: V9_SIZES.navHeight,
    flexDirection: 'row',
    alignItems: 'center',
    paddingLeft: 46,
    paddingRight: 4,
    borderRadius: V9_SIZES.navHeight / 2,
  },
  action: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 18,
  },
  callAction: {
    marginLeft: 6,
  },
  newAction: {
    marginLeft: 6,
    marginRight: 4,
  },
  divider: {
    width: 1.5,
    height: 20,
    marginHorizontal: 5,
    borderRadius: 1,
  },
  grow: {
    flex: 1,
  },
  avatarBubble: {
    position: 'absolute',
    left: 0,
    top: (V9_SIZES.navHeight - V9_SIZES.avatarBubble) / 2,
    width: V9_SIZES.avatarBubble,
    height: V9_SIZES.avatarBubble,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: V9_SIZES.avatarBubble / 2,
    zIndex: 3,
  },
  avatarImage: {
    width: V9_SIZES.avatar,
    height: V9_SIZES.avatar,
    borderRadius: V9_SIZES.avatar / 2,
  },
  brand: {
    width: V9_SIZES.avatar,
    height: V9_SIZES.avatar,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: V9_SIZES.avatar / 2,
    backgroundColor: '#ffffff',
    shadowColor: '#151715',
    shadowOpacity: 0.18,
    shadowRadius: 28,
    shadowOffset: { width: 0, height: 12 },
    elevation: 10,
  },
  statusDot: {
    position: 'absolute',
    left: 53,
    top: 1,
    width: V9_SIZES.statusDot,
    height: V9_SIZES.statusDot,
    borderWidth: 2.5,
    borderRadius: V9_SIZES.statusDot / 2,
    zIndex: 4,
  },
});
