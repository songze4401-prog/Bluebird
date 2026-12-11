/**
 * 通话页（实时）：麦克风常开、边说边出字，只有挂断一个操作。
 *
 * 与旧 CallOverlay 的差别：不再是弹层，也没有「开始说话 / 说完了」按钮——
 * 断句由服务端按句末判定，播完自动回到倾听。
 */
import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { V9Icon } from '../../assets/icons';
import { useV9 } from '../../V9Provider';
import type { V9CallSource, V9VoiceSource } from '../../backend/types';
import { useRealtimeCall, type RealtimeCallPhase } from './useRealtimeCall';

const PHASE_TEXT: Record<RealtimeCallPhase, string> = {
  connecting: '正在接通…',
  listening: '我在听，你直接说',
  thinking: '正在想…',
  speaking: '正在说…',
  error: '通话中断',
};

export function CallScreen({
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
  const { phase, transcript, reply, error, hangup } = useRealtimeCall({
    callSource,
    voiceSource,
    sessionId,
    onClose,
  });

  return (
    <View testID="call:screen" style={[styles.root, { backgroundColor: colors.bg }]}>
      <View style={styles.head}>
        <Text style={[styles.title, { color: colors.ink }]}>语音通话</Text>
        <Text testID="call:phase" style={[styles.phase, { color: colors.mut }]}>
          {PHASE_TEXT[phase]}
        </Text>
      </View>

      <View style={styles.body}>
        <Text style={[styles.label, { color: colors.mut }]}>你说</Text>
        <Text testID="call:transcript" style={[styles.speech, { color: colors.ink }]}>
          {transcript || '…'}
        </Text>

        {reply ? (
          <>
            <Text style={[styles.label, { color: colors.mut, marginTop: 18 }]}>Bluebird</Text>
            <Text testID="call:reply" style={[styles.speech, { color: colors.ink }]}>
              {reply}
            </Text>
          </>
        ) : null}

        {error ? (
          <Text testID="call:error" style={styles.error}>
            {error}
          </Text>
        ) : null}
      </View>

      <View style={styles.footer}>
        <Pressable
          testID="call:hangup"
          accessibilityRole="button"
          accessibilityLabel="挂断"
          onPress={hangup}
          style={[styles.hangup, { backgroundColor: colors.surface, borderColor: colors.line }]}
        >
          <V9Icon name="phone" size={26} strokeWidth={2} color="#e5484d" />
        </Pressable>
        <Text style={[styles.hint, { color: colors.mut }]}>点一下挂断</Text>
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
    paddingTop: 72,
    paddingBottom: 44,
    paddingHorizontal: 24,
    zIndex: 40,
    justifyContent: 'space-between',
  },
  head: {
    alignItems: 'center',
  },
  title: {
    fontSize: 20,
    fontWeight: '600',
    letterSpacing: 0.4,
  },
  phase: {
    marginTop: 8,
    fontSize: 13,
  },
  body: {
    flex: 1,
    justifyContent: 'center',
  },
  label: {
    fontSize: 12,
    letterSpacing: 0.6,
    marginBottom: 6,
  },
  speech: {
    fontSize: 17,
    lineHeight: 26,
  },
  error: {
    marginTop: 18,
    fontSize: 13,
    color: '#e5484d',
  },
  footer: {
    alignItems: 'center',
  },
  hangup: {
    width: 64,
    height: 64,
    borderRadius: 32,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
  },
  hint: {
    marginTop: 10,
    fontSize: 12,
  },
});
