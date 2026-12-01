import React from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { V9_SIZES } from '../../theme';
import { useV9 } from '../../V9Provider';

export function V9StatusBar() {
  const { colors, overlayOpen } = useV9();
  const foreground = overlayOpen ? '#ffffff' : colors.ink;

  return (
    <View testID="v9-status-bar" style={styles.bar}>
      <Text style={[styles.time, { color: foreground }]}>9:41</Text>
      <Text style={[styles.icons, { color: foreground }]}>● ● ●   5G   ▰</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    height: V9_SIZES.statusBar,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 24,
    zIndex: 2,
  },
  time: {
    fontSize: 11,
    fontWeight: '800',
  },
  icons: {
    fontSize: 9,
    letterSpacing: 1,
  },
});
