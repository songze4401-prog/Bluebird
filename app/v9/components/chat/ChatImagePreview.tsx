import React, { useEffect } from 'react';
import { Image, Platform, Pressable, StyleSheet, View, type ImageSourcePropType } from 'react-native';

import { V9_RADII } from '../../theme';

export function ChatImagePreview({
  source,
  name,
  onClose,
}: {
  source: ImageSourcePropType;
  name?: string;
  onClose: () => void;
}) {
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  return (
    <>
      <Pressable
        testID="chat:image-preview-scrim"
        accessibilityRole="button"
        accessibilityLabel="关闭弹层"
        onPress={onClose}
        style={styles.scrim}
      />
      <View testID="chat:image-preview" accessibilityRole="image" accessibilityLabel={name ?? '图片预览'} style={styles.preview}>
        <Image testID="chat:image-preview-image" source={source} resizeMode="cover" style={styles.image} />
      </View>
    </>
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
});
