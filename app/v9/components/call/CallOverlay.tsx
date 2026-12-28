import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { V9Icon } from '../../assets/icons';
import { V9_SIZES } from '../../theme';
import { useV9 } from '../../V9Provider';
import type { V9CallSource, V9VoiceSource } from '../../backend/types';
import { useCallSession } from './useCallSession';

const PHASE_TEXT: Record<string, string> = {
  idle: '准备好了就说',
  'requesting-permission': '正在请求麦克风权限',
  listening: '我在听，说完停一下',
  thinking: '正在处理',
  speaking: '正在播报',
  announcing: '正在播报结果',
  error: '出了点问题',
};

/**
 * 通话弹层（P1）：左下角挂断，主按钮按状态切换「开始说话 / 说完了 / 重试」。
 * 挂断只停录音与播放，不取消已派任务（决策 4）。
 */
export function CallOverlay({
  callSource,
  voiceSource,
  sessionId,
  onClose,
}: {
  callSource?: V9CallSource;
  voiceSource?: V9VoiceSource;
  sessionId: string;
  onClose: () => void;
}) {
  const { colors } = useV9();
  const {
    phase,
    error,
    transcript,
    reply,
    announceText,
    pendingCount,
    startListening,
    stopAndSend,
    hangup,
  } = useCallSession({ callSource, voiceSource, sessionId });

  const primary =
    phase === 'idle'
      ? { label: '开始说话', onPress: startListening }
      : phase === 'listening'
        ? { label: '说完了', onPress: stopAndSend }
        : phase === 'error'
          ? { label: '重试', onPress: startListening }
          : null;

  return (
    <View testID="call:overlay" style={styles.root}>
      <Pressable style={styles.backdrop} onPress={hangup} accessibilityLabel="结束通话" />
      <View
        testID="call:card"
        style={[styles.card, { backgroundColor: colors.surface, borderColor: colors.line }]}
      >
        <View style={styles.header}>
          <View style={[styles.badge, { backgroundColor: colors.soft }]}>
            <V9Icon name="phone" size={24} strokeWidth={1.9} color={colors.ink} />
          </View>
          <View style={styles.grow}>
            <Text style={[styles.title, { color: colors.ink }]}>语音通话</Text>
            <Text testID="call:phase" style={[styles.phase, { color: colors.mut }]}>
              {PHASE_TEXT[phase] || ''}
            </Text>
          </View>
          <Pressable
            testID="call:hangup"
            accessibilityRole="button"
            accessibilityLabel="挂断"
            onPress={() => {
              hangup();
              onClose();
            }}
            style={[styles.close, { backgroundColor: colors.soft }]}
          >
            <Text style={[styles.closeText, { color: colors.ink }]}>挂断</Text>
          </Pressable>
        </View>

        <View style={[styles.transcriptBox, { borderColor: colors.line }]}>
          <Text style={[styles.label, { color: colors.mut }]}>你说</Text>
          <Text testID="call:transcript" style={[styles.body, { color: colors.ink }]}>
            {transcript || '—'}
          </Text>
          <Text style={[styles.label, { color: colors.mut, marginTop: 10 }]}>回复</Text>
          <Text testID="call:reply" style={[styles.body, { color: colors.ink }]}>
            {reply || '—'}
          </Text>
          {announceText ? (
            <>
              <Text style={[styles.label, { color: colors.mut, marginTop: 10 }]}>播报</Text>
              <Text testID="call:announce" style={[styles.body, { color: colors.ink }]}>
                {announceText}
              </Text>
            </>
          ) : null}
          {pendingCount > 0 ? (
            <Text testID="call:pending" style={[styles.pending, { color: colors.mut }]}>
              还有 {pendingCount} 个结果待播报
            </Text>
          ) : null}
        </View>

        {error ? (
          <Text testID="call:error" style={styles.error}>
            {error}
          </Text>
        ) : null}

        <View style={styles.actions}>
          {primary ? (
            <Pressable
              testID="call:primary"
              accessibilityRole="button"
              accessibilityLabel={primary.label}
              onPress={primary.onPress}
              style={[styles.primary, { backgroundColor: colors.ink }]}
            >
              <V9Icon
                name={phase === 'listening' ? 'phone' : 'nav-chat'}
                size={20}
                strokeWidth={2}
                color={colors.on}
              />
              <Text style={[styles.primaryText, { color: colors.on }]}>{primary.label}</Text>
            </Pressable>
          ) : (
            <View style={[styles.primary, styles.primaryDisabled, { backgroundColor: colors.soft }]}>
              <Text style={[styles.primaryText, { color: colors.mut }]}>
                {phase === 'requesting-permission' ? '请允许麦克风' : '请稍候'}
              </Text>
            </View>
          )}
        </View>

        {!callSource ? (
          <Text style={[styles.hint, { color: colors.mut }]}>
            通话服务未连接：请在「设置 → 连接」中配置 Bluebird 服务器。
          </Text>
        ) : (
          <Text style={[styles.hint, { color: colors.mut }]}>
            音频只用于本次识别，不保存；挂断不会取消已派任务。
          </Text>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    justifyContent: 'flex-end',
    zIndex: 30,
  },
  backdrop: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: 'rgba(0,0,0,0.35)',
  },
  card: {
    marginHorizontal: 14,
    marginBottom: V9_SIZES.navHeight + 16,
    borderRadius: 24,
    borderWidth: 1,
    padding: 18,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  badge: {
    width: 42,
    height: 42,
    borderRadius: 21,
    alignItems: 'center',
    justifyContent: 'center',
  },
  grow: { flex: 1 },
  title: { fontSize: 17, fontWeight: '700' },
  phase: { fontSize: 13, marginTop: 2 },
  close: {
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 16,
  },
  closeText: { fontSize: 13, fontWeight: '600' },
  transcriptBox: {
    marginTop: 16,
    borderTopWidth: 1,
    paddingTop: 14,
  },
  label: { fontSize: 12, marginBottom: 4 },
  body: { fontSize: 15, lineHeight: 22 },
  pending: { marginTop: 8, fontSize: 12 },
  error: { marginTop: 12, color: '#b23a2f', fontSize: 13 },
  actions: { marginTop: 16 },
  primary: {
    height: 48,
    borderRadius: 24,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  primaryDisabled: { justifyContent: 'center' },
  primaryText: { fontSize: 15, fontWeight: '700' },
  hint: { marginTop: 12, fontSize: 12, lineHeight: 18 },
});
