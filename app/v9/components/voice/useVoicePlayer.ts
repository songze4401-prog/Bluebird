import { useAudioPlayer, useAudioPlayerStatus } from 'expo-audio';

/** 语音气泡与试听共用的播放器；uri 为 null 时得到一个空播放器。 */
export function useVoicePlayer(uri: string | null) {
  return useAudioPlayer(uri);
}

/** 订阅播放状态：时长/播放中/播完都要靠它触发重渲染。 */
export function useVoicePlayerStatus(player: ReturnType<typeof useAudioPlayer>) {
  return useAudioPlayerStatus(player);
}
