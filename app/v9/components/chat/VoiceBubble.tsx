import React, { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { useVoicePlayer } from '../voice/useVoicePlayer';

/** 社交 App 风格的语音条：时长、播放/暂停、单条关闭。 */
export function VoiceBubble({
  uri,
  onMute,
}: {
  uri: string;
  onMute?: () => void;
}) {
  const player = useVoicePlayer(uri);
  const [playing, setPlaying] = useState(false);
  const seconds = Number.isFinite(player.duration) ? Math.max(1, Math.round(player.duration)) : 1;

  function toggle() {
    if (playing) {
      player.pause();
      setPlaying(false);
    } else {
      player.play();
      setPlaying(true);
    }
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
      <Text style={styles.duration}>{seconds}″</Text>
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
  duration: { fontSize: 11, color: '#151715' },
  mute: { width: 20, height: 20, alignItems: 'center', justifyContent: 'center' },
  muteText: { fontSize: 14, color: '#6b6d68' },
});
