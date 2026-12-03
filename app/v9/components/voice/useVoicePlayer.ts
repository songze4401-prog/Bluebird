import { useAudioPlayer } from 'expo-audio';

/** 语音气泡与试听共用的播放器；uri 为 null 时得到一个空播放器。 */
export function useVoicePlayer(uri: string | null) {
  return useAudioPlayer(uri);
}
