import { StyleSheet, Text, View } from 'react-native';

import { V9Icon } from '../../assets/icons';
import { V9_GLASS } from '../../theme';
import { useV9 } from '../../V9Provider';

/**
 * 桌面整窗拖放提示：拖入文件时盖一层半透明遮罩 + 中间虚线卡片，
 * 明确告诉用户「松手就会加到输入框」。pointerEvents 关闭，不打断拖拽事件。
 */
export function DesktopDropOverlay({ visible }: { visible: boolean }) {
  const { colors, resolvedTheme } = useV9();
  const glass = V9_GLASS[resolvedTheme];

  if (!visible) return null;

  return (
    <View
      testID="desktop:drop-overlay"
      pointerEvents="none"
      style={[
        styles.overlay,
        { backgroundColor: resolvedTheme === 'dark' ? 'rgba(6, 9, 19, 0.55)' : 'rgba(237, 242, 247, 0.6)' },
      ]}
    >
      <View
        style={[
          styles.card,
          { backgroundColor: glass.card, borderColor: colors.mut },
        ]}
      >
        <View style={[styles.iconWrap, { backgroundColor: glass.washStrong }]}>
          <V9Icon name="file" size={24} color={colors.ink} />
        </View>
        <Text style={[styles.title, { color: colors.ink }]}>松开以添加附件</Text>
        <Text style={[styles.hint, { color: colors.sec }]}>支持图片、文档、视频，最多 4 个</Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  overlay: {
    position: 'absolute',
    left: 0,
    right: 0,
    top: 0,
    bottom: 0,
    alignItems: 'center',
    justifyContent: 'center',
    zIndex: 60,
  },
  card: {
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 36,
    paddingVertical: 28,
    borderRadius: 24,
    borderWidth: 1.5,
    borderStyle: 'dashed',
  },
  iconWrap: {
    width: 48,
    height: 48,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  title: {
    fontSize: 15,
    fontWeight: '600',
  },
  hint: {
    fontSize: 12,
  },
});
