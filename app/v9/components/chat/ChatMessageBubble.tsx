import React, { useState } from 'react';
import {
  ActivityIndicator,
  Image,
  Pressable,
  StyleSheet,
  Text,
  View,
  type ImageSourcePropType,
} from 'react-native';
import type { AudioSource } from 'expo-audio';

import { V9Icon } from '../../assets/icons';
import { openWebLink } from '../../desktop/open-web-link';
import { AgentStepsList } from './AgentSteps';
import { VoiceBubble } from './VoiceBubble';
import type { V9ChatMessage } from '../../data/chat-mock';
import { formatStepDuration, stepsOverview } from '../../data/agent-steps';
import { formatTimecode } from '../../data/video-summary';
import { V9_RADII, V9_GLASS } from '../../theme';
import { useV9 } from '../../V9Provider';

/** 文件卡片上的大小文案：小于 1KB 显示字节，其余保留一位小数。 */
function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

/**
 * 单条图片/表情包附件。表情包按小尺寸完整展示（contain），普通图片保持竖屏大图。
 * 贴图仓库的文件可能已被物理删除（接口 410）：加载失败直接不渲染，
 * 避免留下一整块空白图片框。
 */
function MessageImage({
  messageId,
  image,
  index,
  onPress,
  backgroundColor,
}: {
  messageId: string;
  image: { source: ImageSourcePropType; name: string; kind?: 'image' | 'sticker' };
  index: number;
  onPress: () => void;
  backgroundColor: string;
}) {
  const [failed, setFailed] = useState(false);
  if (failed) return null;

  const isSticker = image.kind === 'sticker';
  return (
    <Pressable
      testID={`chat:sent-image:${messageId}:${index}`}
      accessibilityRole="button"
      accessibilityLabel={isSticker ? '打开表情包预览' : '打开图片预览'}
      onPress={onPress}
      style={isSticker ? styles.stickerImage : [styles.sentImage, { backgroundColor }]}
    >
      <Image
        testID={`chat:image-inner:${messageId}:${index}`}
        source={image.source}
        style={styles.sentImageInner}
        resizeMode={isSticker ? 'contain' : 'cover'}
        onError={() => setFailed(true)}
      />
    </Pressable>
  );
}

export function ChatMessageBubble({
  message,
  onLongPress,
  onImagePress,
  toolOpen = false,
  onToolToggle,
  stepsOpen = false,
  onStepsToggle,
  onConfirmPending,
  onRejectPending,
  pendingBusyId,
  voiceAudioSource,
  hideVoiceText = false,
}: {
  message: V9ChatMessage;
  onLongPress: () => void;
  onImagePress: () => void;
  toolOpen?: boolean;
  onToolToggle?: () => void;
  stepsOpen?: boolean;
  onStepsToggle?: () => void;
  /** 待确认步骤的确认 / 取消回调；不传时步骤行不渲染按钮。 */
  onConfirmPending?: (id: string) => void;
  onRejectPending?: (id: string) => void;
  pendingBusyId?: string | null;
  voiceAudioSource?: AudioSource;
  hideVoiceText?: boolean;
}) {
  const { colors, fontScale, resolvedTheme, showToast } = useV9();
  const fontSize = 14 * fontScale;
  const material = V9_GLASS[resolvedTheme];

  const onOpenSource = async (url: string, title: string) => {
    const result = await openWebLink(url, title);
    if (result === 'invalid') showToast('链接不可用，请检查地址');
  };

  const steps = message.steps ?? [];
  const overview = stepsOverview(steps);
  const stepsRunning = overview.running > 0;
  const stepsFailed = !stepsRunning && overview.failed > 0;
  const stepsPending = !stepsRunning && overview.pending > 0;
  const stepsLabel = stepsRunning
    ? `执行中 ${overview.total - overview.running}/${overview.total}`
    : stepsFailed && stepsPending
      ? `${overview.total} 步 · ${overview.failed} 失败 · ${overview.pending} 待确认`
      : stepsFailed
      ? `${overview.total} 步 · ${overview.failed} 失败`
      : stepsPending
        ? `${overview.total} 步 · ${overview.pending} 待确认`
        : `已完成 ${overview.total} 步`;
  const stepsColor = stepsFailed ? colors.down : stepsPending ? colors.warn : colors.sec;
  const stepsDuration =
    !stepsRunning && overview.durationMs > 0
      ? ` · ${formatStepDuration(overview.durationMs)}`
      : '';

  return (
    <Pressable
      testID={`chat:message:${message.id}`}
      accessibilityRole="button"
      accessibilityLabel={
        message.role === 'user'
          ? message.images?.length && !message.text
            ? '图片消息，长按或按回车打开操作'
            : '用户消息，长按或按回车打开操作'
          : '模型回复，长按或按回车打开操作'
      }
      onLongPress={onLongPress}
      style={[styles.message, message.role === 'user' ? styles.user : styles.assistant]}
    >
      <View
        style={[
          styles.metaRow,
          message.role === 'user' ? styles.metaRowUser : styles.metaRowAssistant,
        ]}
      >
        <Text style={[styles.meta, { color: colors.mut }]}>
          {message.time}{message.favorite ? ' ★' : ''}
        </Text>
        {steps.length > 0 && (
          <Pressable
            testID={`chat:steps-toggle:${message.id}`}
            accessibilityRole="button"
            accessibilityState={{ expanded: stepsOpen }}
            accessibilityLabel={`${stepsLabel}${stepsDuration}，点击${stepsOpen ? '收起' : '展开'}每一步`}
            hitSlop={8}
            onPress={onStepsToggle}
            style={styles.stepsToggle}
          >
            {stepsRunning ? (
              <ActivityIndicator size="small" color={colors.warn} style={styles.stepsSpinner} />
            ) : (
              <V9Icon
                name={stepsFailed || stepsPending ? 'alert' : 'check'}
                size={10}
                strokeWidth={2.2}
                color={stepsFailed ? colors.down : stepsPending ? colors.warn : colors.up}
              />
            )}
            <Text style={[styles.stepsToggleText, { color: stepsColor }]}>
              {stepsLabel}{stepsDuration}
            </Text>
          </Pressable>
        )}
      </View>
      {!!steps.length && stepsOpen && (
        <View style={styles.stepsWrap}>
          <AgentStepsList
            steps={steps}
            listTestID={`chat:steps-list:${message.id}`}
            stepTestID={(index) => `chat:step:${message.id}:${index}`}
            onConfirmPending={onConfirmPending}
            onRejectPending={onRejectPending}
            pendingBusyId={pendingBusyId}
          />
        </View>
      )}
      {message.images?.map((image, index) => (
        <MessageImage
          key={`${message.id}-image-${index}`}
          messageId={message.id}
          image={image}
          index={index}
          onPress={() => onImagePress()}
          backgroundColor={colors.soft}
        />
      ))}
      {message.videos?.map((video, index) => (
        <View
          key={`${message.id}-video-${index}`}
          testID={`chat:sent-video:${message.id}:${index}`}
          style={[styles.sentVideo, { backgroundColor: colors.soft }]}
        >
          <V9Icon name="file" size={30} strokeWidth={1.7} color={colors.ink} />
          <View style={styles.sentVideoMeta}>
            <Text numberOfLines={1} style={[styles.sentVideoName, { color: colors.ink }]}>
              {video.name}
            </Text>
            {typeof video.durationMs === 'number' && video.durationMs > 0 && (
              <Text style={[styles.sentVideoDuration, { color: colors.sec }]}>
                {formatTimecode(video.durationMs / 1000)}
              </Text>
            )}
          </View>
        </View>
      ))}
      {message.files?.map((file, index) => (
        <View
          key={`${message.id}-file-${index}`}
          testID={`chat:sent-file:${message.id}:${index}`}
          style={[styles.sentVideo, { backgroundColor: colors.soft }]}
        >
          <V9Icon name="file" size={30} strokeWidth={1.7} color={colors.ink} />
          <View style={styles.sentVideoMeta}>
            <Text numberOfLines={1} style={[styles.sentVideoName, { color: colors.ink }]}>
              {file.name}
            </Text>
            {typeof file.size === 'number' && file.size > 0 && (
              <Text style={[styles.sentVideoDuration, { color: colors.sec }]}>
                {formatFileSize(file.size)}
              </Text>
            )}
            {(typeof file.pages === 'number' || typeof file.chunkCount === 'number') && (
              <Text style={[styles.sentVideoDuration, { color: colors.sec }]}>
                {typeof file.pages === 'number' ? `${file.pages} 页` : ''}
                {typeof file.pages === 'number' && typeof file.chunkCount === 'number' ? ' · ' : ''}
                {typeof file.chunkCount === 'number' ? `${file.chunkCount} 段` : ''}
              </Text>
            )}
          </View>
        </View>
      ))}
      {voiceAudioSource && !message.voice?.muted && (
        <VoiceBubble source={voiceAudioSource} />
      )}
      {(message.text || message.numbered) && !(voiceAudioSource && !message.voice?.muted && hideVoiceText) && (
        <View
          style={[
            styles.bubble,
            message.role === 'user' ? styles.userBubble : styles.assistantBubble,
            {
              backgroundColor: message.role === 'user' ? colors.card : material.bubble,
              // 模型回复是实色气泡：不带发丝描边和阴影，避免玻璃质感。
              borderWidth: 0,
              ...(message.role === 'user' ? { shadowColor: colors.ink } : null),
            },
          ]}
        >
          {message.numbered ? (
            <View style={styles.numbered}>
              {message.numbered.map((item, index) => (
                <View key={item} style={styles.numberRow}>
                  <View style={[styles.numberBadge, { backgroundColor: colors.soft }]}>
                    <Text style={[styles.numberText, { color: colors.sec }]}>{index + 1}</Text>
                  </View>
                  <Text style={[styles.numberLabel, { color: colors.ink, fontSize, lineHeight: fontSize * 1.68 }]}>
                    {item}
                  </Text>
                </View>
              ))}
            </View>
          ) : (
            <Text style={[styles.text, { color: message.role === 'user' ? colors.on : colors.ink, fontSize, lineHeight: fontSize * 1.68 }]}>
              {message.text}
            </Text>
          )}
        </View>
      )}
      {!!message.webSources?.length && (
        <View testID={`chat:web-sources:${message.id}`} style={styles.sourcesWrap}>
          <Text style={[styles.sourcesLabel, { color: colors.mut }]}>来源</Text>
          {message.webSources.map((source, index) => (
            <Pressable
              key={`${source.url}-${index}`}
              testID={`chat:web-source:${message.id}:${index}`}
              accessibilityRole="link"
              accessibilityLabel={`打开来源：${source.title}`}
              onPress={() => void onOpenSource(source.url, source.title)}
              style={[styles.sourceChip, { backgroundColor: colors.soft }]}
            >
              <V9Icon name="globe" size={11} color={colors.sec} />
              <Text numberOfLines={1} style={[styles.sourceText, { color: colors.ink }]}>
                {source.title}
              </Text>
            </Pressable>
          ))}
        </View>
      )}
      {message.tool && (
        <View style={styles.toolWrap}>
          <Pressable
            testID={`chat:tool-badge:${message.tool.id}`}
            accessibilityRole="button"
            accessibilityState={{ expanded: toolOpen }}
            onPress={onToolToggle}
            style={[styles.toolTag, { backgroundColor: colors.surface, borderColor: colors.line }]}
          >
            <V9Icon name="github" size={12} strokeWidth={1.8} color={colors.ink} />
            <Text style={[styles.toolText, { color: colors.ink }]}>{message.tool.label}</Text>
          </Pressable>
        </View>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  sourcesWrap: {
    width: '100%',
    gap: 4,
    marginTop: 2,
  },
  sourcesLabel: {
    fontSize: 10,
    marginBottom: 2,
  },
  sourceChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    alignSelf: 'flex-start',
    maxWidth: '100%',
    paddingHorizontal: 8,
    paddingVertical: 5,
    borderRadius: 7,
  },
  sourceText: {
    fontSize: 11,
    flexShrink: 1,
  },
  message: {
    width: '86%',
    gap: 4,
    borderRadius: V9_RADII.message,
  },
  user: {
    alignSelf: 'flex-end',
    alignItems: 'flex-end',
  },
  assistant: {
    alignSelf: 'flex-start',
    alignItems: 'flex-start',
  },
  meta: {
    fontSize: 11,
  },
  metaRow: {
    width: '100%',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexWrap: 'wrap',
  },
  metaRowUser: {
    justifyContent: 'flex-end',
  },
  metaRowAssistant: {
    justifyContent: 'flex-start',
  },
  stepsToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
  },
  stepsToggleText: {
    fontSize: 10,
    fontWeight: '600',
    lineHeight: 12,
  },
  stepsSpinner: {
    transform: [{ scale: 0.55 }],
  },
  stepsWrap: {
    width: '100%',
    marginTop: 2,
    marginBottom: 2,
  },
  bubble: {
    maxWidth: '100%',
    paddingHorizontal: 14,
    paddingVertical: 12,
  },
  userBubble: {
    borderTopLeftRadius: 16,
    borderTopRightRadius: 4,
    borderBottomLeftRadius: 16,
    borderBottomRightRadius: 16,
    shadowOpacity: 0.18,
    shadowRadius: 28,
    shadowOffset: { width: 0, height: 12 },
    elevation: 10,
  },
  assistantBubble: {
    borderTopLeftRadius: 4,
    borderTopRightRadius: 16,
    borderBottomLeftRadius: 16,
    borderBottomRightRadius: 16,
  },
  text: {},
  sentImage: {
    width: 188,
    aspectRatio: 9 / 16,
    overflow: 'hidden' as const,
    borderTopLeftRadius: 16,
    borderTopRightRadius: 4,
    borderBottomLeftRadius: 16,
    borderBottomRightRadius: 16,
    shadowOpacity: 0.18,
    shadowRadius: 28,
    shadowOffset: { width: 0, height: 12 },
    elevation: 10,
  },
  sentImageInner: {
    width: '100%',
    height: '100%',
  },
  // 表情包：小尺寸正方形区域 + contain，完整显示不裁切。
  // 之前沿用 sentImage 的 188px / 9:16 竖屏大图规格，贴图被放得过大。
  stickerImage: {
    width: 132,
    height: 132,
    overflow: 'hidden' as const,
    borderTopLeftRadius: 16,
    borderTopRightRadius: 4,
    borderBottomLeftRadius: 16,
    borderBottomRightRadius: 16,
    shadowOpacity: 0.18,
    shadowRadius: 28,
    shadowOffset: { width: 0, height: 12 },
    elevation: 10,
  },
  sentVideo: {
    width: 188,
    height: 106,
    overflow: 'hidden' as const,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
    paddingHorizontal: 10,
    // 与 sentImage 同一套圆角与阴影，视觉上和图片消息同规格。
    borderTopLeftRadius: 16,
    borderTopRightRadius: 4,
    borderBottomLeftRadius: 16,
    borderBottomRightRadius: 16,
    shadowOpacity: 0.18,
    shadowRadius: 28,
    shadowOffset: { width: 0, height: 12 },
    elevation: 10,
  },
  sentVideoMeta: {
    flexShrink: 1,
    gap: 2,
  },
  sentVideoName: {
    fontSize: 12,
    fontWeight: '600',
  },
  sentVideoDuration: {
    fontSize: 10,
  },
  numbered: {
    gap: 7,
  },
  numberRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  numberBadge: {
    width: 20,
    height: 20,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: 6,
  },
  numberText: {
    fontSize: 10,
  },
  numberLabel: {
    flex: 1,
    transform: [{ translateY: -1 }],
  },
  toolWrap: {
    width: '100%',
    marginTop: 2,
  },
  toolTag: {
    height: 24,
    maxWidth: '72%',
    // HTML 模板 .tool-tag 是 inline-flex，按内容收缩宽度；
    // RN Pressable 默认 stretch，在 width:100% 的 toolWrap 里会被拉伸到 209px。
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 7,
    borderWidth: 1,
    borderRadius: V9_RADII.pill,
    shadowOpacity: 0.07,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 7 },
    elevation: 6,
  },
  toolText: {
    fontSize: 9,
    fontWeight: '800',
    lineHeight: 11.7,
  },
});
