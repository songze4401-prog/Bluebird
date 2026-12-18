import React, { useEffect, useRef, useState, type ComponentRef } from 'react';
import { Image, Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { V9Icon } from '../../assets/icons';
import type { V9ChatAttachment } from '../../data/chat-mock';
import { V9_GLASS } from '../../theme';
import { useV9 } from '../../V9Provider';
import { V9GlassSurface } from '../../components/primitives/GlassSurface';

/** 空态长条的高度（用于空态问候语定位，保持与输入条上方固定间距）。 */
export const DESKTOP_COMPOSER_BAR_HEIGHT = 48;

/**
 * 桌面端输入框（独立前端）：没有附件时是单行长条（加号 / 输入 / 发送同一行），
 * 添加附件后竖向展开成长方形（附件区在上、输入与参数行在下）。
 * 模型 / 权限 / 上下文三个会话级参数收进加号弹层（ChatAttachPopover）。
 * 与手机端 ChatComposer 共用 ChatScreen 的状态与发送逻辑，不共用渲染。
 */
export function ChatComposerDesktop({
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
  bottomOffset,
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
  /** 输入卡距画布底部的偏移（空态时抬到画面中部）。 */
  bottomOffset: number;
}) {
  const { colors, resolvedTheme, fontScale } = useV9();
  const glass = V9_GLASS[resolvedTheme];
  // 有附件就切成长方形：附件区在上、输入与参数行在下。
  const hasAttachments = attachments.length > 0;
  // 长条模式下输入框随行数长高；文字清空就回到单行，避免卡在展开态。
  const [inputHeight, setInputHeight] = useState(36);
  const effectiveInputHeight = value ? inputHeight : 36;
  const inputRef = useRef<ComponentRef<typeof TextInput>>(null);
  const dockRef = useRef<ComponentRef<typeof View>>(null);

  // 桌面端回车发送：Enter 直接发，Shift+Enter 换行；输入法组合期间的 Enter 不拦。
  // 走 TextInput 的 onKeyPress（RN Web 内部就是 keydown），不用一次性 DOM 监听：
  // textarea 会随主题/附件布局重挂载，挂一次的 addEventListener 会静默丢失。
  type ComposerKeyPressEvent = Parameters<
    NonNullable<React.ComponentProps<typeof TextInput>['onKeyPress']>
  >[0];
  const handleInputKeyPress = (event: ComposerKeyPressEvent) => {
    if (Platform.OS !== 'web') return;
    // RN Web 把原生键盘事件透传进来：key/shiftKey/isComposing/keyCode 都在这里。
    const native = event.nativeEvent as unknown as KeyboardEvent & { keyCode?: number };
    if (!native || native.key !== 'Enter') return;
    if (native.shiftKey || native.altKey || native.ctrlKey || native.metaKey) return;
    // 中文/日文输入法用 Enter 选词，组合期间不能当成发送。
    if (native.isComposing || native.keyCode === 229) return;
    // 生成中、附件面板展开、或没有可发送内容时保持默认行为。
    if (sending || attachOpen) return;
    if (!value.trim() && attachments.length === 0) return;
    (event as unknown as { preventDefault?: () => void }).preventDefault?.();
    onSend();
  };

  // 方形卡：工具行和卡片留白也是点击区，点哪都能把光标放进输入框。
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const node = dockRef.current as unknown as HTMLElement | null;
    if (!node || typeof node.addEventListener !== 'function') return;
    const focusInput = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      // 加号/发送/附件这些按钮自己处理点击，不抢焦点。
      if (target?.closest('[role="button"],[data-testid="chat:input"]')) {
        return;
      }
      (inputRef.current as unknown as { focus?: () => void } | null)?.focus?.();
    };
    node.addEventListener('click', focusInput);
    return () => node.removeEventListener('click', focusInput);
  }, []);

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
      onKeyPress={handleInputKeyPress}
      onContentSizeChange={(event) => {
        // 只在不带附件的长条里按内容长高；长方形模式由卡片高度决定。
        if (!value || hasAttachments) return;
        // web 的 contentSize 直接是 textarea 的 scrollHeight（含上下内边距）。
        setInputHeight(Math.min(120, Math.max(36, event.nativeEvent.contentSize.height)));
      }}
      multiline
      style={[
        styles.input,
        hasAttachments
          ? styles.inputStacked
          : [styles.inputBar, { height: effectiveInputHeight }],
        {
          color: colors.ink,
          // 字号设置跟随聊天正文：输入框文字和行高一起缩放，避免裁切。
          fontSize: 14.5 * fontScale,
          lineHeight: 22 * fontScale,
          // 长方形里输入多行时从顶部排；长条里单行垂直居中。
          ...(hasAttachments ? { textAlignVertical: 'top' as const } : null),
          // RN Web 的 TextInput 默认走浏览器 :focus 描边，这里显式关掉。
          // zIndex：Chromium 里玻璃的 backdrop-filter 合成会盖住 textarea 的文字和光标，
          // 抬高层级后文字才画得出来。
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
      style={({ pressed }) => [
        styles.attachPill,
        // 长条里和输入框底对齐，30 的圆按钮视觉上居中。
        !hasAttachments && styles.attachPillBar,
        { backgroundColor: pressed ? glass.washStrong : glass.wash, borderColor: glass.hairline },
      ]}
    >
      <V9Icon name="plus" size={16} color={colors.ink} />
    </Pressable>
  );

  // 发送与加号同风格同大小：30 的圆形玻璃按钮，只换图标与警示色。
  const sendButton = (
    <Pressable
      testID="chat:send-button"
      accessibilityRole="button"
      accessibilityLabel={sending ? '停止' : '发送'}
      onPress={sending ? onStop : onSend}
      style={({ pressed }) => [
        styles.attachPill,
        !hasAttachments && styles.attachPillBar,
        { backgroundColor: pressed ? glass.washStrong : glass.wash, borderColor: glass.hairline },
      ]}
    >
      <V9Icon name={sending ? 'stop' : 'send'} size={16} color={sending ? colors.down : colors.ink} />
    </Pressable>
  );

  return (
    <View ref={dockRef} testID="chat:composer" style={[styles.dock, { bottom: bottomOffset }]}>
      <V9GlassSurface
        testID="chat:composer-pill"
        mode={resolvedTheme}
        radius={hasAttachments ? 18 : effectiveInputHeight > 44 ? 20 : 24}
        tint={glass.tintStrong}
        style={[styles.composer, hasAttachments ? styles.composerStacked : styles.composerBar]}
      >
        {hasAttachments && (
          <View testID="chat:pending-attachments" style={styles.pending}>
            {attachments.map((attachment, index) => (
              <View
                key={attachment.id}
                testID={`chat:pending-attachment:${index}`}
                accessibilityLabel={attachment.type === 'image' ? '图片附件' : attachment.name}
                style={[
                  styles.pendingItem,
                  { backgroundColor: glass.wash, borderColor: glass.hairline },
                ]}
              >
                {attachment.type === 'image' && attachment.source ? (
                  <Pressable
                    testID={`chat:pending-image:${index}`}
                    accessibilityRole="button"
                    accessibilityLabel="打开图片预览"
                    onPress={() => onImagePress(index)}
                    style={styles.pendingThumb}
                  >
                    <Image source={attachment.source} style={styles.pendingThumbImage} resizeMode="cover" />
                  </Pressable>
                ) : (
                  <View style={[styles.pendingThumb, { backgroundColor: glass.washStrong }]}>
                    <V9Icon name="file" size={18} color={colors.sec} />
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
                <View style={styles.pendingText}>
                  <Text
                    numberOfLines={1}
                    ellipsizeMode="tail"
                    style={[styles.pendingName, { color: colors.ink }]}
                  >
                    {attachment.name}
                  </Text>
                  <Text numberOfLines={1} style={[styles.pendingMeta, { color: colors.mut }]}>
                    {attachmentMeta(attachment)}
                  </Text>
                </View>
                <Pressable
                  testID={`chat:remove-attachment:${index}`}
                  accessibilityRole="button"
                  accessibilityLabel="移除"
                  onPress={() => onRemoveAttachment(index)}
                  style={[styles.remove, { backgroundColor: glass.washStrong }]}
                >
                  <Text style={[styles.removeText, { color: colors.sec }]}>×</Text>
                </Pressable>
              </View>
            ))}
          </View>
        )}
        {hasAttachments ? (
          <>
            {inputField}
            {/* 长方形：附件区在上，参数行留在底部。 */}
            <View testID="chat:param-row" style={styles.paramRow}>
              {attachButton}
              <View style={styles.toolbarGrow} />
              {sendButton}
            </View>
          </>
        ) : (
          /* 空态长条：加号 / 输入 / 发送同一行。 */
          <View testID="chat:param-row" style={styles.barRow}>
            {attachButton}
            {inputField}
            {sendButton}
          </View>
        )}
      </V9GlassSurface>
    </View>
  );
}

/** 附件副标题：类型 · 大小（文档解析中/失败时补状态）。 */
function attachmentMeta(attachment: V9ChatAttachment): string {
  const typeLabel = attachmentTypeLabel(attachment);
  const sizeLabel = formatBytes(attachment.size);
  const statusLabel =
    attachment.type === 'file' && attachment.docStatus === 'failed'
      ? '解析失败'
      : attachment.type === 'file' &&
          (attachment.docStatus === 'queued' || attachment.docStatus === 'parsing')
        ? '解析中'
        : '';
  return [typeLabel, sizeLabel, statusLabel].filter(Boolean).join(' · ');
}

function attachmentTypeLabel(attachment: V9ChatAttachment): string {
  const mime = (attachment.mime || '').toLowerCase();
  if (mime && mime !== 'application/octet-stream') {
    const subtype = mime.split('/')[1]?.split(';')[0]?.trim().toUpperCase();
    if (subtype) return subtype === 'MARKDOWN' ? 'MD' : subtype;
  }
  const extension = attachment.name.includes('.')
    ? attachment.name.split('.').pop()?.toUpperCase() || ''
    : '';
  if (extension && extension.length <= 5) return extension;
  if (attachment.type === 'image') return '图片';
  if (attachment.type === 'video') return '视频';
  return '文件';
}

function formatBytes(size?: number): string {
  if (!size || !Number.isFinite(size) || size <= 0) return '';
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

const styles = StyleSheet.create({
  dock: {
    position: 'absolute',
    left: 0,
    right: 0,
    width: '100%',
    zIndex: 7,
    paddingHorizontal: 24,
    alignItems: 'center',
  },
  pending: {
    width: '100%',
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
    paddingHorizontal: 8,
    paddingTop: 8,
    // 与下方输入文字留出呼吸感，避免附件卡「压」在占位文字上。
    paddingBottom: 12,
  },
  pendingItem: {
    position: 'relative',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    height: 52,
    maxWidth: 260,
    paddingLeft: 6,
    paddingRight: 30,
    borderRadius: 12,
    borderWidth: 1,
  },
  pendingThumb: {
    width: 40,
    height: 40,
    borderRadius: 9,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
  },
  pendingThumbImage: {
    width: '100%',
    height: '100%',
  },
  pendingText: {
    flexShrink: 1,
    minWidth: 0,
  },
  pendingName: {
    fontSize: 13,
    fontWeight: '500',
  },
  pendingMeta: {
    fontSize: 11,
    marginTop: 2,
  },
  docStatusDot: {
    position: 'absolute',
    bottom: 2,
    right: 2,
    width: 7,
    height: 7,
    borderRadius: 3.5,
  },
  remove: {
    position: 'absolute',
    // 卡片高度固定 52，按钮 18：垂直居中，视觉上不再「顶」在文件名右上角。
    top: 17,
    right: 6,
    width: 18,
    height: 18,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 9,
  },
  removeText: {
    fontSize: 12,
    lineHeight: 14,
  },
  composer: {
    width: '100%',
    // 772 = 消息列 820 - 左右各 24：卡片边缘和时间戳、气泡落在同一条竖线上。
    maxWidth: 772,
    shadowColor: '#151715',
    shadowOpacity: 0.08,
    shadowRadius: 34,
    shadowOffset: { width: 0, height: 14 },
    elevation: 12,
  },
  // 空态长条：单行胶囊，加号 / 输入 / 发送并排。
  composerBar: {
    minHeight: DESKTOP_COMPOSER_BAR_HEIGHT,
    maxHeight: 132,
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 8,
    paddingHorizontal: 8,
    paddingVertical: 6,
    borderRadius: 24,
  },
  // 有附件：竖向长方形，附件在上、输入与参数行在下。
  composerStacked: {
    minHeight: 120,
    maxHeight: 260,
    flexDirection: 'column',
    alignItems: 'stretch',
    justifyContent: 'space-between',
    gap: 4,
    paddingHorizontal: 10,
    paddingTop: 12,
    paddingBottom: 10,
    borderRadius: 18,
  },
  input: {
    flex: 1,
    minWidth: 0,
    paddingHorizontal: 8,
    fontSize: 14.5,
    lineHeight: 22,
  },
  // 长方形里的输入区：卡片高度撑开，最多显示约 7 行。
  inputStacked: {
    minHeight: 46,
    maxHeight: 170,
    paddingVertical: 2,
  },
  // 长条里的输入区：单行 36 高，随内容长高到 120。
  inputBar: {
    minHeight: 36,
    maxHeight: 120,
    paddingVertical: 7,
  },
  // 加号跟模型/权限一样做成卡片，贴在参数行最左。
  // 加号与发送共用：30 的圆形玻璃按钮。
  attachPill: {
    width: 30,
    height: 30,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderRadius: 15,
  },
  // 长条里和 36 高的输入框底对齐，30 的圆按钮视觉上居中。
  attachPillBar: {
    marginBottom: 3,
  },
  toolbarGrow: {
    flex: 1,
  },
  barRow: {
    // flex:1 让这一行占满卡片内容区；否则行宽按内容收缩，输入框只剩一小段。
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'flex-end',
    gap: 8,
  },
  paramRow: {
    // 原来靠一条横线分隔输入区和参数行；线去掉后用留白保持同样的呼吸感。
    marginTop: 9,
    height: 36,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
});
