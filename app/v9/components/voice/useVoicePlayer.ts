import type { AudioSource } from 'expo-audio';
import { useAudioPlayer, useAudioPlayerStatus } from 'expo-audio';

/**
 * 语音气泡与试听共用的播放器；source 为 null 时得到一个空播放器。
 * 远程音频必须直接流式播放并携带 Authorization 头：
 * - expo-asset 的 downloadAsync 不会转发 headers，downloadFirst 会 401；
 * - seek/play 由调用方在 ready 后执行，避免下载期点击被吞。
 */
export function useVoicePlayer(source: AudioSource) {
  return useAudioPlayer(source, { updateInterval: 250 });
}

/** 订阅播放状态：时长/播放中/播完都要靠它触发重渲染。 */
export function useVoicePlayerStatus(player: ReturnType<typeof useAudioPlayer>) {
  return useAudioPlayerStatus(player);
}
