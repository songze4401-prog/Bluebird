import { useAudioPlayer, useAudioPlayerStatus } from 'expo-audio';

/** 语音气泡与试听共用的播放器；uri 为 null 时得到一个空播放器。 */
export function useVoicePlayer(uri: string | null) {
  // 远程语音必须先下载再加载，否则首次 play() 可能被忽略（点开没声音）。
  return useAudioPlayer(uri, { downloadFirst: true, updateInterval: 250 });
}

/** 订阅播放状态：时长/播放中/播完都要靠它触发重渲染。 */
export function useVoicePlayerStatus(player: ReturnType<typeof useAudioPlayer>) {
  return useAudioPlayerStatus(player);
}
