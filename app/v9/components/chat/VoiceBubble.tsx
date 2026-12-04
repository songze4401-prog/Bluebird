import React, { useEffect, useRef } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { AudioSource } from 'expo-audio';

import { useV9 } from '../../V9Provider';
import { useVoicePlayer, useVoicePlayerStatus } from '../voice/useVoicePlayer';

/** 社交 App 风格的语音条：时长、播放/暂停、单条关闭。 */
export function VoiceBubble({
  source,
  onMute,
}: {
  source: AudioSource;
  onMute?: () => void;
}) {
  const { showToast } = useV9();
  const player = useVoicePlayer(source);
  const status = useVoicePlayerStatus(player);
  const lastError = useRef<string | null>(null);
  const playing = status.playing === true;
  const seconds = status.duration > 0 ? Math.max(1, Math.round(status.duration)) : 1;

  useEffect(() => {
    if (status.error && status.error !== lastError.current) {
      lastError.current = status.error;
      showToast(`播放失败：${status.error}`);
    }
    if (!status.error) lastError.current = null;
  }, [status.error, showToast]);

  function toggle() {
    if (playing) {
      player.pause();
      return;
    }
    // 从头播放：再次点击同一条语音也能重播。
    player.seekTo(0);
    player.play();
  }

  return (
    <View testID="chat:voice-bubble" style={styles.bubble}>
      <Pressable
        testID="chat:voice-play"
        accessibilityRole="button"
        accessibilityLabel={playing ? '暂停语音' : '播放语音'}
        onPress={toggle}
        style={styles.play}
      >
        <Text style={styles.playText}>{playing ? '❚❚' : '▶'}</Text>
      </Pressable>
      <View testID="chat:voice-wave" style={styles.wave}>
        {[6, 10, 14, 9, 16, 8, 12].map((height, index) => (
          <View key={index} style={[styles.bar, { height }]} />
        ))}
      </View>
      <Text style={[styles.duration, status.error && styles.durationError]} numberOfLines={1}>
        {status.error ? '播放失败' : `${seconds}″`}
      </Text>
      {onMute && (
        <Pressable
          testID="chat:voice-mute"
          accessibilityRole="button"
          accessibilityLabel="关闭这条语音"
          onPress={onMute}
          style={styles.mute}
        >
          <Text style={styles.muteText}>×</Text>
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  bubble: { flexDirection: 'row', alignItems: 'center', gap: 10, minWidth: 168, maxWidth: 260, minHeight: 42, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 18, backgroundColor: '#ffffff' },
  play: { width: 26, height: 26, alignItems: 'center', justifyContent: 'center', borderRadius: 13, backgroundColor: '#151715' },
  playText: { fontSize: 10, color: '#ffffff' },
  wave: { flex: 1, flexDirection: 'row', alignItems: 'center', gap: 3 },
  bar: { width: 2, borderRadius: 1, backgroundColor: '#151715' },
  duration: { fontSize: 11, color: '#151715', flexShrink: 1 },
  durationError: { color: '#d64545' },
  mute: { width: 20, height: 20, alignItems: 'center', justifyContent: 'center' },
  muteText: { fontSize: 14, color: '#6b6d68' },
});
