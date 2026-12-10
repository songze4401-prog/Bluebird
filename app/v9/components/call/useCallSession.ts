import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import {
  RecordingPresets,
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioPlayer,
  useAudioPlayerStatus,
  useAudioRecorder,
} from 'expo-audio';

import type { V9CallSource, V9VoiceSource } from '../../backend/types';
import { advanceVad, beginVad, type CallVadState } from './call-vad';

export type CallPhase =
  | 'idle'
  | 'requesting-permission'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'error';

function mimeFor(uri: string): string {
  const lower = uri.toLowerCase();
  if (lower.endsWith('.wav')) return 'audio/wav';
  if (lower.endsWith('.webm')) return 'audio/webm';
  return 'audio/m4a';
}

function makeClientMessageId(): string {
  return `call_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * 轮次制通话：录音 → 上传识别 → 前台回合 → 播放 → 再录音。
 *
 * P1 不做真正的边听边说：播放期间不录音，只能在用户挂断/手动重来时停止。
 * 音频文件由 expo-audio 写到临时目录，上传后即丢弃，不落业务盘。
 */
export function useCallSession({
  callSource,
  voiceSource,
  sessionId,
}: {
  callSource?: V9CallSource;
  voiceSource?: V9VoiceSource;
  sessionId: string;
}) {
  const recorder = useAudioRecorder({
    ...RecordingPresets.HIGH_QUALITY,
    isMeteringEnabled: true,
  });
  const player = useAudioPlayer(null);
  const playerStatus = useAudioPlayerStatus(player);

  const [phase, setPhase] = useState<CallPhase>('idle');
  const [error, setError] = useState<string | null>(null);
  const [transcript, setTranscript] = useState('');
  const [reply, setReply] = useState('');

  const vadRef = useRef<CallVadState>({ startedAt: 0, speechStarted: false, lastVoiceAt: 0 });
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const finishingRef = useRef(false);
  const phaseRef = useRef<CallPhase>('idle');

  // 给 AppState 回调读最新阶段；render 期间不写 ref。
  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

  const finishTurnRef = useRef<() => Promise<void>>(async () => {});

  const clearPoll = useCallback(() => {
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
  }, []);

  const startListening = useCallback(async () => {
    if (!callSource) {
      setError('通话服务未连接');
      setPhase('error');
      return;
    }
    setError(null);
    setPhase('requesting-permission');
    try {
      const permission = await requestRecordingPermissionsAsync();
      if (!permission.granted) {
        setError('没有麦克风权限，请到系统设置里开启');
        setPhase('error');
        return;
      }
      await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
      await recorder.prepareToRecordAsync();
      recorder.record();
      vadRef.current = beginVad(Date.now());
      setPhase('listening');

      clearPoll();
      pollRef.current = setInterval(() => {
        const status = recorder.getStatus();
        const advanced = advanceVad(vadRef.current, {
          metering: status.metering,
          now: Date.now(),
        });
        vadRef.current = advanced.state;
        if (advanced.shouldStop) {
          clearPoll();
          void finishTurnRef.current?.();
        }
      }, 100);
    } catch (cause) {
      clearPoll();
      setError(cause instanceof Error ? cause.message : '无法开始录音');
      setPhase('error');
    }
  }, [callSource, clearPoll, recorder]);

  const finishTurn = useCallback(async () => {
    if (finishingRef.current || !callSource) return;
    finishingRef.current = true;
    clearPoll();
    try {
      await recorder.stop();
      const uri = recorder.uri;
      if (!uri) throw new Error('录音文件不可用');

      setPhase('thinking');
      const asr = await callSource.transcribe(uri, mimeFor(uri));
      setTranscript(asr.text);
      if (!asr.text.trim()) throw new Error('没有听到内容，再说一次');

      const turn = await callSource.turn({
        sessionId,
        text: asr.text,
        clientMessageId: makeClientMessageId(),
      });
      setReply(turn.reply);

      if (turn.voice?.url && voiceSource) {
        player.replace(voiceSource.audioSource(turn.voice.url));
        player.play();
        setPhase('speaking');
      } else {
        setPhase('idle');
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '本轮通话失败');
      setPhase('error');
    } finally {
      finishingRef.current = false;
    }
  }, [callSource, clearPoll, player, recorder, sessionId, voiceSource]);

  // 在 effect 里同步最新实现，避免 render 期写 ref。
  useEffect(() => {
    finishTurnRef.current = finishTurn;
  }, [finishTurn]);

  const stopAndSend = useCallback(() => {
    if (phase !== 'listening') return;
    void finishTurn();
  }, [finishTurn, phase]);

  const hangup = useCallback(() => {
    clearPoll();
    setPhase('idle');
    try {
      player.pause();
    } catch {
      /* 未播放时忽略 */
    }
    if (recorder.isRecording) {
      recorder.stop().catch(() => {});
    }
  }, [clearPoll, player, recorder]);

  // 播放结束后自动回到倾听；P1 不在播放中检测打断。
  useEffect(() => {
    if (phase === 'speaking' && playerStatus.didJustFinish) {
      queueMicrotask(() => {
        void startListening();
      });
    }
  }, [phase, playerStatus.didJustFinish, startListening]);

  // 切后台立即停录音/播放，回前台要求用户重新开始（避免后台偷偷占麦克风）。
  useEffect(() => {
    const subscription = AppState.addEventListener('change', next => {
      if (next !== 'active') {
        clearPoll();
        if (recorder.isRecording) recorder.stop().catch(() => {});
        try {
          player.pause();
        } catch {
          /* ignore */
        }
        if (phaseRef.current === 'listening' || phaseRef.current === 'speaking') {
          // 用微任务避开「effect 内同步 setState」的级联渲染告警。
          queueMicrotask(() => setPhase('idle'));
        }
      }
    });
    return () => subscription.remove();
  }, [clearPoll, player, recorder]);

  useEffect(
    () => () => {
      clearPoll();
      if (recorder.isRecording) recorder.stop().catch(() => {});
      try {
        player.remove();
      } catch {
        /* 已释放 */
      }
    },
    [clearPoll, player, recorder]
  );

  return {
    phase,
    error,
    transcript,
    reply,
    startListening,
    stopAndSend,
    hangup,
  };
}
