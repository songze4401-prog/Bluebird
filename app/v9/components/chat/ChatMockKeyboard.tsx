import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { V9Icon } from '../../assets/icons';
import { V9_SIZES } from '../../theme';

const ROWS = [
  ['Q', 'W', 'E', 'R', 'T', 'Y', 'U', 'I', 'O', 'P'],
  ['A', 'S', 'D', 'F', 'G', 'H', 'J', 'K', 'L'],
  ['⇧', 'Z', 'X', 'C', 'V', 'B', 'N', 'M', '⌫'],
];

export function ChatMockKeyboard({ onDismiss }: { onDismiss: () => void }) {
  return (
    <View testID="chat:keyboard" accessibilityLabel="模拟键盘" style={styles.keyboard}>
      <View style={styles.toolbar}>
        {['搜', '▤', '文A', '繁', 'AI', '✋'].map((label, index) => (
          <Pressable key={label} accessibilityRole="button" accessibilityLabel={['输入法', '剪贴板', '中英转换', '繁体', 'AI', '手写'][index]} style={styles.tool}>
            <Text style={[styles.toolText, index === 0 && styles.logo]}>{label}</Text>
          </Pressable>
        ))}
        <Pressable testID="chat:keyboard-dismiss" accessibilityRole="button" accessibilityLabel="收起键盘" onPress={onDismiss} style={[styles.tool, styles.collapse]}>
          <Text style={styles.collapseText}>⌄</Text>
        </Pressable>
      </View>
      <View style={styles.keys}>
        {ROWS.map((row, rowIndex) => (
          <View key={row.join('')} style={[styles.row, rowIndex === 1 && styles.indent]}>
            {row.map((key) => (
              <Pressable key={key} accessibilityRole="button" accessibilityLabel={key === '⇧' ? '上档' : key === '⌫' ? '删除' : key} style={[styles.key, (key === '⇧' || key === '⌫') && styles.wide]}>
                <Text style={[styles.keyText, (key === '⇧' || key === '⌫') && styles.fnText]}>{key}</Text>
              </Pressable>
            ))}
          </View>
        ))}
        <View style={styles.row}>
          <Pressable accessibilityRole="button" style={[styles.key, styles.fn]}><Text style={styles.fnText}>123</Text></Pressable>
          <Pressable accessibilityRole="button" style={styles.key}><Text style={styles.keyText}>，</Text></Pressable>
          <Pressable accessibilityRole="button" style={[styles.key, styles.space]}>
            <V9Icon name="wave" size={16} color="#5b6069" />
            <Text style={styles.spaceText}>空格</Text>
          </Pressable>
          <Pressable accessibilityRole="button" style={[styles.key, styles.lang]}><Text style={styles.langText}>中/英</Text></Pressable>
          <Pressable accessibilityRole="button" style={[styles.key, styles.enter]}><Text style={styles.fnText}>换行</Text></Pressable>
        </View>
        <View style={[styles.row, styles.bottom]}>
          <Pressable accessibilityRole="button" accessibilityLabel="切换输入法" style={[styles.key, styles.smallKey]}><V9Icon name="globe" size={16} color="#20242b" /></Pressable>
          <View style={styles.spacer} />
          <Pressable accessibilityRole="button" accessibilityLabel="收起键盘" onPress={onDismiss} style={[styles.key, styles.smallKey]}><Text style={styles.smallKeyText}>⌄</Text></Pressable>
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  keyboard: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    height: V9_SIZES.keyboard,
    zIndex: 5,
    paddingHorizontal: 6,
    paddingBottom: 6,
    backgroundColor: '#d6dae2',
  },
  toolbar: {
    height: 38,
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 4,
  },
  tool: {
    minWidth: 32,
    height: 30,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 5,
    borderRadius: 7,
  },
  toolText: {
    fontSize: 11,
    fontWeight: '800',
    color: '#2b2f36',
  },
  logo: {
    fontSize: 15,
    color: '#16a34a',
  },
  collapse: {
    marginLeft: 'auto',
  },
  collapseText: {
    fontSize: 16,
    color: '#2b2f36',
  },
  keys: {
    gap: 6,
  },
  row: {
    flexDirection: 'row',
    justifyContent: 'center',
    gap: 5,
  },
  indent: {
    paddingHorizontal: 17,
  },
  key: {
    height: 42,
    flex: 1,
    minWidth: 0,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 6,
    backgroundColor: '#ffffff',
    shadowColor: '#000000',
    shadowOpacity: 0.18,
    shadowRadius: 0,
    shadowOffset: { width: 0, height: 1 },
  },
  wide: {
    flexGrow: 1.55,
  },
  keyText: {
    fontSize: 14,
    fontWeight: '700',
    color: '#151515',
  },
  fn: {
    backgroundColor: '#b9bfca',
  },
  fnText: {
    fontSize: 12,
    color: '#20242b',
  },
  space: {
    flexGrow: 4.5,
    flexDirection: 'row',
    gap: 4,
  },
  spaceText: {
    fontSize: 11,
    color: '#5b6069',
  },
  lang: {
    flexGrow: 1.1,
  },
  langText: {
    fontSize: 10,
    color: '#20242b',
  },
  enter: {
    flexGrow: 1.5,
  },
  bottom: {
    marginTop: 2,
    paddingHorizontal: 2,
    justifyContent: 'space-between',
  },
  smallKey: {
    flex: 0,
    width: 38,
    height: 30,
  },
  smallKeyText: {
    fontSize: 15,
    color: '#20242b',
  },
  spacer: {
    flex: 1,
  },
});
