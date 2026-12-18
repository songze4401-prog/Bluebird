import React, { useEffect, useState } from 'react';
import {
  Image,
  Platform,
  Pressable,
  StyleSheet,
  useWindowDimensions,
  View,
  type ImageSourcePropType,
} from 'react-native';

import { isV9DesktopLayout } from '../../desktop/detect';
import { V9_GLASS, V9_RADII } from '../../theme';
import { useV9 } from '../../V9Provider';

type ImageSize = { width: number; height: number };

/** 打包资源（require）自带尺寸；网络图 / Blob 还要靠 Image.getSize 补。 */
function bundledSize(source: ImageSourcePropType): ImageSize | null {
  try {
    const resolved = Image.resolveAssetSource(source as never) as
      | { width?: number; height?: number }
      | null;
    if (
      resolved &&
      typeof resolved.width === 'number' &&
      typeof resolved.height === 'number' &&
      resolved.width > 0 &&
      resolved.height > 0
    ) {
      return { width: resolved.width, height: resolved.height };
    }
  } catch {
    // 解析不了就等 getSize / onLoad 再补。
  }
  return null;
}

/**
 * 图片预览。
 *
 * 桌面端做成「悬浮图窗」：外层变暗，图片按原比例完整显示，不再裁成 9:16 卡片。
 * 窗口只留图片本身，不带工具栏；点遮罩或按 Esc 关闭。
 * 手机端保留原来的 9:16 卡片，避免影响手机壳的视觉与单测。
 */
export function ChatImagePreview({
  source,
  name,
  onClose,
}: {
  source: ImageSourcePropType;
  name?: string;
  onClose: () => void;
}) {
  const { resolvedTheme } = useV9();
  const glass = V9_GLASS[resolvedTheme];
  const desktop = isV9DesktopLayout();
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const [size, setSize] = useState<ImageSize | null>(() => bundledSize(source));
  const [stage, setStage] = useState<ImageSize>({ width: 0, height: 0 });

  useEffect(() => {
    if (!desktop || size) return undefined;
    // 尺寸探测对 blob / data URI 也有效，和「打开原图」只认 http(s) 不同。
    const uri = source && typeof source === 'object' ? (source as { uri?: string }).uri : undefined;
    if (typeof uri !== 'string' || !uri) return undefined;
    let alive = true;
    Image.getSize(
      uri,
      (width, height) => {
        if (alive && width > 0 && height > 0) setSize({ width, height });
      },
      () => {
        // 尺寸读不出来时用默认比例兜底，不影响显示。
      }
    );
    return () => {
      alive = false;
    };
  }, [desktop, size, source]);

  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  if (!desktop) {
    return (
      <>
        <Pressable
          testID="chat:image-preview-scrim"
          accessibilityRole="button"
          accessibilityLabel="关闭弹层"
          onPress={onClose}
          style={styles.scrim}
        />
        <View
          testID="chat:image-preview"
          accessibilityRole="image"
          accessibilityLabel={name ?? '图片预览'}
          style={styles.preview}
        >
          <Image testID="chat:image-preview-image" source={source} resizeMode="cover" style={styles.image} />
        </View>
      </>
    );
  }

  const ratio = size ? size.width / size.height : 16 / 10;
  // 画布尺寸以聊天区为准（窗口减去左栏和标题栏），选完后才知道真实可用空间。
  const stageWidth = stage.width || Math.max(420, windowWidth - 248 - 96);
  const stageHeight = stage.height || Math.max(320, windowHeight - 96);
  const maxImageWidth = Math.max(300, Math.min(stageWidth - 96, 1000));
  const maxImageHeight = Math.max(220, stageHeight - 96);
  let imageWidth = Math.min(maxImageWidth, Math.max(360, size ? size.width : maxImageWidth));
  let imageHeight = imageWidth / ratio;
  if (imageHeight > maxImageHeight) {
    imageHeight = maxImageHeight;
    imageWidth = imageHeight * ratio;
  }
  const cardWidth = Math.max(320, Math.min(maxImageWidth, imageWidth));
  const cardImageHeight = Math.max(140, imageHeight);

  return (
    <View
      style={styles.host}
      onLayout={(event) => {
        const { width, height } = event.nativeEvent.layout;
        setStage((previous) =>
          previous.width === width && previous.height === height ? previous : { width, height }
        );
      }}
    >
      <Pressable
        testID="chat:image-preview-scrim"
        accessibilityRole="button"
        accessibilityLabel="关闭弹层"
        onPress={onClose}
        style={styles.scrim}
      />
      <View
        testID="chat:image-preview"
        accessibilityRole="image"
        accessibilityLabel={name ?? '图片预览'}
        style={[
          styles.window,
          {
            width: cardWidth,
            height: cardImageHeight,
            backgroundColor: resolvedTheme === 'dark' ? '#0d0f12' : '#f2f3f0',
            borderColor: glass.hairline,
            shadowColor: resolvedTheme === 'dark' ? '#000000' : '#151715',
            shadowOpacity: resolvedTheme === 'dark' ? 0.5 : 0.22,
          },
        ]}
      >
        <Image
          testID="chat:image-preview-image"
          source={source}
          resizeMode="contain"
          style={styles.windowImage}
        />
      </View>
    </View>
  );
}

const FILL = { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 } as const;

const styles = StyleSheet.create({
  scrim: {
    ...FILL,
    zIndex: 20,
    backgroundColor: 'rgba(0,0,0,.58)',
  },
  preview: {
    position: 'absolute',
    left: '50%',
    top: '50%',
    height: '76%',
    maxHeight: '76%',
    aspectRatio: 9 / 16,
    zIndex: 21,
    overflow: 'hidden',
    borderRadius: 18,
    transform: [{ translateX: '-50%' }, { translateY: '-50%' }],
  },
  image: {
    position: 'absolute',
    left: '5.86%',
    top: '2.31%',
    width: '88.27%',
    height: '88.27%',
    borderRadius: V9_RADII.message,
  },
  host: {
    ...FILL,
    zIndex: 20,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 36,
  },
  window: {
    zIndex: 21,
    borderRadius: 14,
    borderWidth: 1,
    overflow: 'hidden',
    shadowRadius: 36,
    shadowOffset: { width: 0, height: 18 },
    elevation: 24,
  },
  windowImage: {
    width: '100%',
    height: '100%',
  },
});
