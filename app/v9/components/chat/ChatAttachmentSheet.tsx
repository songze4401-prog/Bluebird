import React from 'react';
import { Image, Pressable, StyleSheet, Text, View } from 'react-native';
import Svg, { Defs, LinearGradient, Rect, Stop } from 'react-native-svg';

import { V9Icon } from '../../assets/icons';
import { V9_GLASS, V9_RADII } from '../../theme';
import { V9GlassSurface } from '../primitives/GlassSurface';
import type { V9Sticker } from '../../backend/types';
import { useV9 } from '../../V9Provider';

const QUICK_ACTIONS = [
  { id: 'camera', label: '拍照', icon: 'camera' },
  { id: 'image', label: '相册', icon: 'image' },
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

/**
 * 手机端底部附件面板：拍照/相册/文件 + 表情与最近图片网格。
 * 桌面端的贴合式弹层在 desktop/chat/ChatAttachPopover.tsx，两者共用 ChatScreen 的附件状态。
 */
export function ChatAttachmentSheet({
  onClose,
  onAttach,
  onRecent,
  showOffice = false,
  onOffice,
  stickers = [],
  showStickers = false,
  onSticker,
  onStickerBack,
  onStickerSelect,
}: {
  onClose: () => void;
  onAttach: (value: '拍照' | '相册' | '文件') => void;
  onRecent?: (label: string) => void;
  /** 阶段 5C：制作文件入口。显隐由服务端能力开关决定，默认隐藏。 */
  showOffice?: boolean;
  onOffice?: () => void;
  stickers?: V9Sticker[];
  showStickers?: boolean;
  onSticker?: () => void;
  onStickerBack?: () => void;
  onStickerSelect?: (sticker: V9Sticker) => void;
}) {
  const { colors, resolvedTheme } = useV9();
  const glass = V9_GLASS[resolvedTheme];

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
        accessibilityRole="alert"
        accessibilityLabel="添加内容"
        style={styles.sheet}
      >
        <V9GlassSurface mode={resolvedTheme} radius={0} style={StyleSheet.absoluteFill} />
        {showStickers ? (
          <View style={styles.pickerBody}>
            <Pressable
              testID="chat:sticker-back"
              accessibilityRole="button"
              onPress={onStickerBack}
              style={styles.pickerBack}
            >
              <V9Icon name="chevron" size={18} strokeWidth={1.8} color={colors.ink} />
              <Text style={[styles.pickerBackText, { color: colors.ink }]}>表情</Text>
            </Pressable>
            {stickers.length === 0 ? (
              <Text style={[styles.empty, { color: colors.sec }]}>表情仓库还是空的</Text>
            ) : (
              <View style={styles.grid}>
                {stickers.map((sticker) => (
                  <Pressable
                    key={sticker.id}
                    testID={`chat:sticker:${sticker.id}`}
                    accessibilityRole="button"
                    accessibilityLabel={sticker.name}
                    onPress={() => onStickerSelect?.(sticker)}
                    style={[styles.gridCell, styles.stickerCell, { backgroundColor: glass.wash }]}
                  >
                    <Image source={{ uri: sticker.imageUrl }} style={styles.stickerImage} resizeMode="contain" />
                  </Pressable>
                ))}
              </View>
            )}
          </View>
        ) : (
          <>
            <View style={styles.quick}>
              {QUICK_ACTIONS.map((action) => (
                <Pressable
                  key={action.id}
                  testID={`chat:attach-action:${action.id}`}
                  accessibilityRole="button"
                  accessibilityLabel={action.label}
                  onPress={() => onAttach(action.label)}
                  style={[styles.quickCard, { backgroundColor: glass.wash }]}
                >
                  <V9Icon name={action.icon} size={26} strokeWidth={1.7} color={colors.ink} />
                  <Text style={[styles.quickText, { color: colors.ink }]}>{action.label}</Text>
                </Pressable>
              ))}
              {showOffice && onOffice ? (
                <Pressable
                  testID="chat:attach-action:office"
                  accessibilityRole="button"
                  accessibilityLabel="制作文件"
                  onPress={onOffice}
                  style={[styles.quickCard, { backgroundColor: glass.wash }]}
                >
                  <V9Icon name="file" size={26} strokeWidth={1.7} color={colors.ink} />
                  <Text style={[styles.quickText, { color: colors.ink }]}>制作文件</Text>
                </Pressable>
              ) : null}
            </View>
            <View style={styles.recent}>
              {/* 第二排第一格：表情包。原「图片」标题已删除，避免与第一排的图片入口重复。 */}
              <View style={styles.grid}>
                <Pressable
                  testID="chat:sticker-entry"
                  accessibilityRole="button"
                  accessibilityLabel="表情"
                  onPress={onSticker}
                  style={[styles.gridCell, styles.stickerCell, { backgroundColor: glass.wash }]}
                >
                  <V9Icon name="sticker" size={28} strokeWidth={1.7} color={colors.ink} />
                  <Text style={[styles.stickerLabel, { color: colors.ink }]}>表情</Text>
                </Pressable>
                {onRecent && THUMBS.map((thumb) => (
                  <Pressable
                    key={thumb.id}
                    testID={`chat:recent-image:${thumb.id}`}
                    accessibilityRole="button"
                    accessibilityLabel={`图片 ${thumb.id}`}
                    onPress={() => onRecent(`图片 ${thumb.id}`)}
                    style={styles.gridCell}
                  >
                    <GradientThumb id={thumb.id} from={thumb.from} to={thumb.to} />
                  </Pressable>
                ))}
              </View>
            </View>
          </>
        )}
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
    // 不写死高度：内容增减时面板自适应，最多占屏幕四分之三。
    maxHeight: '75%',
    paddingBottom: 16,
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
    paddingTop: 10,
    paddingBottom: 4,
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
    paddingHorizontal: 16,
    paddingTop: 2,
  },
  // 自适应栅格：每个格子最少 64px，窄屏自动换行，不挤压内容。
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  gridCell: {
    flexGrow: 1,
    flexBasis: 64,
    aspectRatio: 1,
    borderRadius: 12,
    overflow: 'hidden',
  },
  stickerCell: {
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
  },
  stickerLabel: {
    fontSize: 11,
    fontWeight: '700',
  },
  stickerImage: {
    width: '82%',
    height: '82%',
  },
  pickerBody: {
    paddingHorizontal: 16,
    paddingTop: 10,
  },
  pickerBack: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingVertical: 4,
    marginBottom: 8,
  },
  pickerBackText: {
    fontSize: 13,
    fontWeight: '800',
  },
  empty: {
    fontSize: 13,
    paddingVertical: 24,
    textAlign: 'center',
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
