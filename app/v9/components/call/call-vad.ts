/**
 * 通话 VAD 判定（纯函数）。
 *
 * expo-audio 的 metering 是 dB（静音约为 -60，说话通常高于 -35）。
 * 轮次制下不需要流式端点检测，只要判断「说过话之后安静了多久」。
 */

export interface CallVadConfig {
  /** 判定为「有声音」的 dB 下限。 */
  thresholdDb: number;
  /** 连续静音多久自动结束本轮。 */
  silenceMs: number;
  /** 最短录音时长，防止误触。 */
  minMs: number;
  /** 最长录音时长，到点强制结束。 */
  maxMs: number;
}

export interface CallVadState {
  startedAt: number;
  speechStarted: boolean;
  lastVoiceAt: number;
}

export const CALL_VAD: CallVadConfig = {
  thresholdDb: -35,
  silenceMs: 800,
  minMs: 300,
  maxMs: 30_000,
};

export function isVoiceLevel(
  metering: number | null | undefined,
  thresholdDb = CALL_VAD.thresholdDb
): boolean {
  return typeof metering === 'number' && Number.isFinite(metering) && metering >= thresholdDb;
}

export function beginVad(now: number): CallVadState {
  return { startedAt: now, speechStarted: false, lastVoiceAt: now };
}

/**
 * 推进 VAD 状态并给出是否应停止本轮。
 * 规则：达到最短时长 + 曾检测到语音 + 连续静音超过 silenceMs，或到达最长时长。
 */
export function advanceVad(
  state: CallVadState,
  input: { metering?: number | null; now: number; config?: CallVadConfig }
): { state: CallVadState; shouldStop: boolean } {
  const config = input.config || CALL_VAD;
  const now = input.now;
  const voiced = isVoiceLevel(input.metering, config.thresholdDb);
  const next: CallVadState = voiced
    ? { ...state, speechStarted: true, lastVoiceAt: now }
    : { ...state };

  const elapsed = now - next.startedAt;
  if (elapsed >= config.maxMs) return { state: next, shouldStop: true };

  const silentFor = now - next.lastVoiceAt;
  const shouldStop =
    elapsed >= config.minMs &&
    next.speechStarted &&
    silentFor >= config.silenceMs;

  return { state: next, shouldStop };
}
