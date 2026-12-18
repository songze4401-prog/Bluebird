import type { AudioSource } from 'expo-audio';
import { useAudioPlayer, useAudioPlayerStatus } from 'expo-audio';

/**
 * 语音气泡与试听共用的播放器；source 为 null 时得到一个空播放器。
 * 远程音频必须带 Authorization 头：Web 端 AudioPlayer 只会把 uri 直接塞给
 * <audio>，不会转发 source.headers（preloadAsync 才会），所以裸 uri 会 401。
 * 用 downloadFirst 让 expo-audio 先带 headers 取回 blob 再替换播放源。
 */
export function useVoicePlayer(source: AudioSource) {
  return useAudioPlayer(source, { updateInterval: 250, downloadFirst: true });
}

/** 订阅播放状态：时长/播放中/播完都要靠它触发重渲染。 */
export function useVoicePlayerStatus(player: ReturnType<typeof useAudioPlayer>) {
  return useAudioPlayerStatus(player);
}
