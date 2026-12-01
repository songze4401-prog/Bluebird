import React from 'react';
import { Image, Pressable, StyleSheet, View } from 'react-native';

import { useUi } from '../app/ui-state';
import { V7_SHADOWS, type V7Tokens } from '../app/ui-theme';
import { MenuIcon, NavIcon } from './V7Icons';

export function IdentityHeader(props: {
  onOpenHistory: () => void;
  onNewChat: () => void;
  onOpenProfile: () => void;
}) {
  const ui = useUi();
  const t = ui.tokens;
  const styles = createStyles(t);
  const bot = ui.bots[0];

  return (
    <View style={styles.wrap} pointerEvents="box-none">
      <View style={styles.panel}>
        <Pressable
          style={styles.action}
          onPress={props.onOpenHistory}
          accessibilityRole="button"
          accessibilityLabel="打开历史对话"
        >
          <MenuIcon color={t.ink} />
        </Pressable>
        <View style={styles.divider} />
        <Pressable
          style={[styles.action, styles.newChat]}
          onPress={props.onNewChat}
          accessibilityRole="button"
          accessibilityLabel="新对话"
        >
          <NavIcon kind="chat" color={t.ink} />
        </Pressable>
      </View>

      <Pressable
        style={styles.avatarBubble}
        onPress={props.onOpenProfile}
        accessibilityRole="button"
        accessibilityLabel="打开 Bluebird 资料"
      >
        <View style={styles.brand}>
          <Image
            style={bot.avatarImg ? styles.brandImageFull : styles.brandImage}
            source={
              bot.avatarImg
                ? { uri: bot.avatarImg }
                : require('../assets/bluebird-mark-white.png')
            }
            resizeMode="contain"
          />
        </View>
        <View style={styles.statusDot} />
      </Pressable>
    </View>
  );
}

const createStyles = (t: V7Tokens) =>
  StyleSheet.create({
    wrap: { position: 'relative', width: '100%', height: 72 },
    panel: {
      position: 'absolute',
      left: 22,
      top: 0,
      width: 152,
      height: 48,
      zIndex: 1,
      flexDirection: 'row',
      alignItems: 'center',
      paddingLeft: 46,
      paddingRight: 8,
      borderRadius: 24,
      backgroundColor: t.surface,
    },
    action: {
      width: 37,
      height: 37,
      alignItems: 'center',
      justifyContent: 'center',
      borderRadius: 18.5,
    },
    newChat: { marginLeft: 'auto', marginRight: 10 },
    divider: { width: 1.5, height: 20, borderRadius: 1, backgroundColor: t.ink, marginHorizontal: 6 },
    avatarBubble: {
      position: 'absolute',
      left: 0,
      top: -10,
      width: 68,
      height: 68,
      zIndex: 3,
      borderRadius: 34,
      backgroundColor: t.surface,
      alignItems: 'center',
      justifyContent: 'center',
    },
    brand: {
      width: 56,
      height: 56,
      borderRadius: 28,
      backgroundColor: t.card,
      alignItems: 'center',
      justifyContent: 'center',
      ...V7_SHADOWS.card,
    },
    brandImage: { width: 30, height: 30 },
    brandImageFull: { width: 56, height: 56, borderRadius: 28 },
    statusDot: {
      position: 'absolute',
      right: 5,
      top: 5,
      width: 14,
      height: 14,
      borderRadius: 7,
      borderWidth: 2.5,
      borderColor: t.surface,
      backgroundColor: t.up,
    },
  });
