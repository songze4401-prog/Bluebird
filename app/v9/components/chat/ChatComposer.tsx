import React, { useEffect, useRef, useState, type ComponentRef } from 'react';
import { Image, Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { V9Icon } from '../../assets/icons';
import type { V9ChatAttachment } from '../../data/chat-mock';
import { V9_RADII, V9_SIZES } from '../../theme';
import { useV9 } from '../../V9Provider';
import { V9GlassSurface } from '../primitives/GlassSurface';

/**
 * 手机端输入条：单行胶囊 / 多行圆角，附件面板打开时整体上移。
 * 桌面端的方形输入卡在 desktop/chat/ChatComposerDesktop.tsx，两者共用 ChatScreen 的状态。
 */
export function ChatComposer({
  value,
  onChangeText,
  sending,
  attachOpen,
  attachments,
  onSend,
  onStop,
  onAttach,
  onRemoveAttachment,
  onImagePress,
}: {
  value: string;
  onChangeText: (value: string) => void;
  sending: boolean;
  attachOpen: boolean;
  attachments: V9ChatAttachment[];
  onSend: () => void;
  onStop: () => void;
  onAttach: () => void;
  onRemoveAttachment: (index: number) => void;
  onImagePress: (index: number) => void;
}) {
  const { colors, resolvedTheme, fontScale, keyboardOpen, keyboardHeight, setKeyboardOpen } = useV9();
  const [inputHeight, setInputHeight] = useState(36);
  const inputRef = useRef<ComponentRef<typeof TextInput>>(null);

  // 真机输入框随行数长高，上限放宽到 200；web 冻结上限仍是 104。
  const maxInputHeight = Platform.OS === 'web' ? 104 : 200;
  // 文字清空就强制回到单行胶囊，避免原生 onContentSizeChange 竞态把高度卡在展开态。
  const effectiveHeight = value ? inputHeight : 36;
  // 真机单行是胶囊圆角，多行长高后切成方形圆角；web 冻结模板不变。
  const multiline = Platform.OS !== 'web' && !!value && effectiveHeight > 44;

  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const style = document.createElement('style');
    style.textContent = [
      '[data-testid="chat:input"]{resize:none!important;scrollbar-width:none!important;-ms-overflow-style:none!important}',
      '[data-testid="chat:input"]::-webkit-resizer{display:none!important}',
      '[data-testid="chat:input"]::-webkit-scrollbar{display:none!important;width:0!important;height:0!important}',
      '[data-testid="chat:input"]::-webkit-scrollbar-button{display:none!important}',
      // 浏览器默认焦点框会画成一道亮黄描边，和玻璃卡不搭，直接关掉。
      '[data-testid="chat:input"]:focus{outline:none!important}',
    ].join('');
    document.head.appendChild(style);
    return () => style.remove();
  }, []);

  // 真机用系统键盘实际高度；web 保持冻结模板的假键盘偏移。
  const bottom = attachOpen
    ? V9_SIZES.attachmentSheet + 8
    : keyboardOpen
      ? (Platform.OS === 'web' ? 300 : keyboardHeight + 8)
      : 70;

  const inputField = (
    <TextInput
      ref={inputRef}
      testID="chat:input"
      accessibilityLabel="消息"
      placeholder="发送消息"
      placeholderTextColor={colors.mut}
      value={value}
      onChangeText={(nextValue) => {
        if (!nextValue) setInputHeight(36);
        onChangeText(nextValue);
      }}
      onSubmitEditing={onSend}
      onFocus={() => { if (Platform.OS === 'web') setKeyboardOpen(true); }}
      onBlur={() => { if (Platform.OS === 'web') setKeyboardOpen(false); }}
      onContentSizeChange={(event) => {
        if (!value) return;
        const nextHeight = event.nativeEvent.contentSize.height + 16;
        setInputHeight(Math.min(maxInputHeight, Math.max(36, nextHeight)));
      }}
      multiline
      style={[
        styles.input,
        {
          color: colors.ink,
          height: effectiveHeight,
          // 字号设置跟随聊天正文：输入框文字和行高一起缩放。
          fontSize: 14 * fontScale,
          lineHeight: 21 * fontScale,
          ...(multiline ? { textAlignVertical: 'top' as const } : null),
          // 冻结模板用 :focus-visible 画描边；捕获脚本的点击聚焦不触发
          // :focus-visible，所以 HTML 版没有黄框。RN Web 的 TextInput 默认
          // 走浏览器 :focus 描边，这里显式关掉以对齐模板。
          // zIndex：Chromium 里玻璃的 backdrop-filter 合成会盖住 textarea 的文字和
          // 光标（只显示占比不对，文字整个不绘制），抬高层级后文字才画得出来。
          ...(Platform.OS === 'web' ? { outlineWidth: 0, position: 'relative' as const, zIndex: 1 } : null),
        },
      ]}
    />
  );

  const attachButton = (
    <Pressable
      testID="chat:attach-button"
      accessibilityRole="button"
      accessibilityLabel="更多"
      accessibilityState={{ expanded: attachOpen }}
      onPress={onAttach}
      style={styles.roundButton}
    >
      <V9Icon name="plus" size={20} color={colors.ink} />
    </Pressable>
  );

  const sendButton = (
    <Pressable
      testID="chat:send-button"
      accessibilityRole="button"
      accessibilityLabel={sending ? '停止' : '发送'}
      onPress={sending ? onStop : onSend}
      style={[styles.roundButton, { backgroundColor: sending ? colors.down : colors.card }]}
    >
      <V9Icon name={sending ? 'stop' : 'send'} size={20} color={sending ? '#ffffff' : colors.on} />
    </Pressable>
  );

  return (
    <View testID="chat:composer" style={[styles.dock, { bottom }]}>
      {attachments.length > 0 && (
        <View testID="chat:pending-attachments" style={styles.pending}>
          {attachments.map((attachment, index) => (
            <View
              key={attachment.id}
              testID={`chat:pending-attachment:${index}`}
              accessibilityLabel={attachment.type === 'image' ? '图片附件' : attachment.name}
              style={[styles.pendingItem, attachment.type === 'image' && styles.pendingImage, { backgroundColor: colors.surface }]}
            >
              {attachment.type === 'image' && attachment.source ? (
                <Pressable
                  testID={`chat:pending-image:${index}`}
                  accessibilityRole="button"
                  accessibilityLabel="打开图片预览"
                  onPress={() => onImagePress(index)}
                  style={styles.pendingImagePress}
                >
                  <Image source={attachment.source} style={styles.pendingImageInner} resizeMode="cover" />
                </Pressable>
              ) : (
                <View style={styles.pendingFileIcon}>
                  <V9Icon name="file" size={20} color={colors.mut} />
                  {attachment.type === 'file' && attachment.docStatus === 'failed' && (
                    <View
                      testID={`chat:doc-status:${attachment.id}`}
                      style={[styles.docStatusDot, { backgroundColor: colors.down }]}
                    />
                  )}
                  {attachment.type === 'file' &&
                    (attachment.docStatus === 'queued' || attachment.docStatus === 'parsing') && (
                      <View
                        testID={`chat:doc-status:${attachment.id}`}
                        style={[styles.docStatusDot, { backgroundColor: colors.mut }]}
                      />
                    )}
                </View>
              )}
              <Pressable
                testID={`chat:remove-attachment:${index}`}
                accessibilityRole="button"
                accessibilityLabel="移除"
                onPress={() => onRemoveAttachment(index)}
                style={[styles.remove, { backgroundColor: colors.card }]}
              >
                <Text style={[styles.removeText, { color: colors.on }]}>×</Text>
              </Pressable>
            </View>
          ))}
        </View>
      )}
      <V9GlassSurface
        testID="chat:composer-pill"
        mode={resolvedTheme}
        radius={multiline ? 20 : V9_RADII.pill}
        style={[styles.composer, { height: effectiveHeight + 13 }]}
      >
        {attachButton}
        {inputField}
        {sendButton}
      </V9GlassSurface>
    </View>
  );
}

const styles = StyleSheet.create({
  dock: {
    position: 'absolute',
    left: 0,
    right: 0,
    width: '100%',
    zIndex: 7,
    paddingHorizontal: 18,
  },
  pending: {
    flexDirection: 'row',
    gap: 8,
    paddingHorizontal: 2,
    paddingBottom: 8,
  },
  pendingItem: {
    position: 'relative',
    width: 48,
    height: 48,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 12,
    shadowOpacity: 0.07,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 7 },
    elevation: 6,
  },
  pendingImage: {
    width: 45,
    height: 80,
  },
  pendingImagePress: {
    width: '100%',
    height: '100%',
    borderRadius: 12,
    overflow: 'hidden',
  },
  pendingImageInner: {
    width: '100%',
    height: '100%',
  },
  pendingFileIcon: {
    position: 'relative',
    width: 28,
    height: 28,
    alignItems: 'center',
    justifyContent: 'center',
  },
  docStatusDot: {
    position: 'absolute',
    bottom: -2,
    right: -4,
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  remove: {
    position: 'absolute',
    top: -6,
    right: -6,
    width: 20,
    height: 20,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 10,
  },
  removeText: {
    fontSize: 12,
    lineHeight: 14,
  },
  composer: {
    width: '100%',
    minHeight: 49,
    maxHeight: 117,
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 7,
    padding: 6,
    borderRadius: V9_RADII.pill,
    shadowColor: '#151715',
    shadowOpacity: 0.08,
    shadowRadius: 34,
    shadowOffset: { width: 0, height: 14 },
    elevation: 12,
  },
  input: {
    flex: 1,
    minWidth: 0,
    minHeight: 36,
    maxHeight: 104,
    paddingHorizontal: 5,
    paddingVertical: 8,
    fontSize: 14,
    lineHeight: 21,
  },
  roundButton: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 18,
  },
});
