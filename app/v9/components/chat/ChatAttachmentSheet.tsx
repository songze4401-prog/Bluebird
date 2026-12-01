import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import Svg, { Defs, LinearGradient, Rect, Stop } from 'react-native-svg';

import { V9Icon } from '../../assets/icons';
import { V9_RADII, V9_SIZES } from '../../theme';
import { useV9 } from '../../V9Provider';

const QUICK_ACTIONS = [
  { id: 'camera', label: '拍照', icon: 'camera' },
  { id: 'image', label: '图片', icon: 'image' },
  { id: 'file', label: '文件', icon: 'file' },
] as const;

const THUMBS = [
  { id: '1', from: '#b8d2f2', to: '#88aee0' },
  { id: '2', from: '#3a3e46', to: '#15171b' },
  { id: '3', from: '#f4d9b8', to: '#d8a978' },
  { id: '4', from: '#d4e5d8', to: '#9cbfae' },
] as const;

function GradientThumb({ id, from, to }: { id: string; from: string; to: string }) {
  return (
    <View style={styles.thumb}>
      <Svg width="100%" height="100%">
        <Defs>
          <LinearGradient id={`thumb-${id}`} x1="0%" y1="0%" x2="100%" y2="100%">
            <Stop offset="0%" stopColor={from} />
            <Stop offset="100%" stopColor={to} />
          </LinearGradient>
        </Defs>
        <Rect width="100%" height="100%" fill={`url(#thumb-${id})`} />
      </Svg>
      <View style={styles.thumbTop} />
      <View style={styles.thumbBottom} />
    </View>
  );
}

export function ChatAttachmentSheet({
  onClose,
  onAttach,
  onRecent,
}: {
  onClose: () => void;
  onAttach: (value: '拍照' | '图片' | '文件') => void;
  onRecent: (label: string) => void;
}) {
  const { colors } = useV9();

  return (
    <>
      <Pressable
        testID="chat:attachment-scrim"
        accessibilityRole="button"
        accessibilityLabel="关闭更多面板"
        onPress={onClose}
        style={styles.scrim}
      />
      <View
        testID="chat:attachment-sheet"
        accessibilityRole="dialog"
        accessibilityLabel="添加内容"
        style={[styles.sheet, { backgroundColor: colors.surface }]}
      >
        <View style={styles.quick}>
          {QUICK_ACTIONS.map((action) => (
            <Pressable
              key={action.id}
              testID={`chat:attach-action:${action.id}`}
              accessibilityRole="button"
              accessibilityLabel={action.label}
              onPress={() => onAttach(action.label)}
              style={[styles.quickCard, { backgroundColor: colors.soft }]}
            >
              <V9Icon name={action.icon} size={26} strokeWidth={1.7} color={colors.ink} />
              <Text style={[styles.quickText, { color: colors.ink }]}>{action.label}</Text>
            </Pressable>
          ))}
        </View>
        <View style={styles.recent}>
          <Text style={[styles.recentTitle, { color: colors.sec }]}>图片</Text>
          <View style={styles.grid}>
            {THUMBS.map((thumb) => (
              <Pressable
                key={thumb.id}
                testID={`chat:recent-image:${thumb.id}`}
                accessibilityRole="button"
                accessibilityLabel={`图片 ${thumb.id}`}
                onPress={() => onRecent(`图片 ${thumb.id}`)}
                style={styles.thumbButton}
              >
                <GradientThumb id={thumb.id} from={thumb.from} to={thumb.to} />
              </Pressable>
            ))}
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
    zIndex: 18,
  },
  sheet: {
    position: 'absolute',
    left: 18,
    right: 18,
    bottom: 0,
    height: V9_SIZES.attachmentSheet,
    zIndex: 19,
    overflow: 'hidden',
    borderTopLeftRadius: V9_RADII.attachment,
    borderTopRightRadius: V9_RADII.attachment,
    shadowColor: '#151715',
    shadowOpacity: 0.12,
    shadowRadius: 36,
    shadowOffset: { width: 0, height: -14 },
    elevation: 16,
  },
  quick: {
    flexDirection: 'row',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 8,
  },
  quickCard: {
    flex: 1,
    aspectRatio: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    borderRadius: 18,
  },
  quickText: {
    fontSize: 13,
    fontWeight: '800',
  },
  recent: {
    flex: 1,
    minHeight: 0,
    paddingHorizontal: 16,
    paddingTop: 2,
  },
  recentTitle: {
    marginBottom: 8,
    fontSize: 12,
    fontWeight: '700',
  },
  grid: {
    flexDirection: 'row',
    gap: 8,
  },
  thumbButton: {
    flex: 1,
    aspectRatio: 1,
    borderRadius: 12,
    overflow: 'hidden',
  },
  thumb: {
    flex: 1,
    position: 'relative',
  },
  thumbTop: {
    position: 'absolute',
    top: 8,
    left: 8,
    right: 8,
    height: '42%',
    borderRadius: 5,
    backgroundColor: 'rgba(255,255,255,.28)',
  },
  thumbBottom: {
    position: 'absolute',
    bottom: 8,
    left: 8,
    right: 8,
    height: 12,
    borderRadius: 3,
    backgroundColor: 'rgba(255,255,255,.55)',
  },
});
