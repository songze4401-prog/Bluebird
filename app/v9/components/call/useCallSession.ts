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

import type { V9CallSource, V9CallVoice, V9VoiceSource } from '../../backend/types';
import { advanceVad, beginVad, type CallVadState } from './call-vad';
import {
  applyConsent,
  completeAnnouncement,
  countPending,
  createQueue,
  fallbackText,
  markAsked,
  markStillTold,
  noteResult,
  noteTurnTasks,
  planAnnouncement,
  type CallQueueState,
} from './call-queue';

export type CallPhase =
  | 'idle'
  | 'requesting-permission'
  | 'listening'
  | 'thinking'
  | 'speaking'
  | 'announcing'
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

function makeCallId(): string {
  return `call_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * 轮次制通话：录音 → 上传识别 → 前台回合 → 播放 → 再录音。
 *
 * P2 增加结果播报：订阅本会话结果流，按 call-queue 的规则决定何时开口。
 * 播报只走服务端 /call/announce（它读任务、生成 ≤200 字口语稿并合成语音），
 * 失败时退到通用 TTS 朗读本地兜底稿，保证「失败/超时必须说出来」。
 *
 * 仍然不是真双工：录音时不播报，播报时不录音。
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
  const [announceText, setAnnounceText] = useState('');
  const [pendingCount, setPendingCount] = useState(0);
  // 通话 id 只在挂载时生成一次，用于把播报复用到同一次通话上。
  const [callId] = useState(makeCallId);

  const vadRef = useRef<CallVadState>({ startedAt: 0, speechStarted: false, lastVoiceAt: 0 });
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const finishingRef = useRef(false);
  const phaseRef = useRef<CallPhase>('idle');
  const queueRef = useRef<CallQueueState>(createQueue());
  const announcingRef = useRef(false);
  const sseRef = useRef<AbortController | null>(null);
  /** 播报结束后是否自动回到倾听：只有「刚聊完一轮」才自动开麦。 */
  const resumeRef = useRef<'idle' | 'listen'>('idle');
  /** 这一轮通话是否已经报过结束；再开口说话会重置，允许「挂断—又说—再挂断」。 */
  const endedRef = useRef(false);

  // 给 AppState / 定时器回调读最新阶段；render 期间不写 ref。
  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

  const finishTurnRef = useRef<() => Promise<void>>(async () => {});

  const syncQueue = useCallback(() => {
    setPendingCount(countPending(queueRef.current));
  }, []);

  const clearPoll = useCallback(() => {
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
  }, []);

  const playVoice = useCallback(
    async (url: string): Promise<boolean> => {
      if (!voiceSource) return false;
      try {
        player.replace(voiceSource.audioSource(url));
        player.play();
        setPhase('announcing');
        return true;
      } catch {
        return false;
      }
    },
    [player, voiceSource]
  );

  /** 服务端合成失败时，用通用 TTS 端点朗读一段短文本。 */
  const speakLocally = useCallback(
    async (text: string): Promise<boolean> => {
      if (!voiceSource || !text.trim()) return false;
      try {
        const result = await voiceSource.synthesize(text);
        if (!result || !result.url) return false;
        return await playVoice(result.url);
      } catch {
        return false;
      }
    },
    [playVoice, voiceSource]
  );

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

  /**
   * 按队列计划开口。phaseOverride 用于「刚播完/刚说完」这类阶段还没落库的时刻。
   * 返回 true 表示已进入播报（或已把文本播出去），调用方不要再开麦。
   */
  const runAnnouncement = useCallback(
    async (phaseOverride?: CallPhase): Promise<boolean> => {
      if (announcingRef.current || !callSource) return false;
      const now = Date.now();
      const plan = planAnnouncement(queueRef.current, now, phaseOverride || phaseRef.current);
      if (plan.kind === 'none') return false;

      announcingRef.current = true;
      try {
        if (plan.kind === 'still-checking') {
          let text = '';
          let voice: V9CallVoice | null = null;
          try {
            const result = await callSource.announce({
              sessionId,
              callId,
              taskIds: plan.taskIds,
            });
            text = result.text;
            voice = result.voice || null;
          } catch {
            text = '还在查，有结果我马上说。';
          }
          queueRef.current = markStillTold(queueRef.current, plan.taskIds);
          syncQueue();
          setAnnounceText(text);
          if (voice && voice.url) return await playVoice(voice.url);
          return await speakLocally(text);
        }

        if (plan.kind === 'ask-long') {
          queueRef.current = markAsked(queueRef.current, plan.taskIds, now);
          syncQueue();
          const asked = '有个结果挺长的，现在方便听吗？';
          setAnnounceText(asked);
          return await speakLocally(asked);
        }

        let text = '';
        let voice: V9CallVoice | null = null;
        // 以服务端实际播报的 taskId 为准出队；服务端有条数上限，客户端不能抢跑。
        let announcedIds = plan.taskIds;
        try {
          const result = await callSource.announce({
            sessionId,
            callId,
            taskIds: plan.taskIds,
          });
          text = result.text;
          voice = result.voice || null;
          if (Array.isArray(result.taskIds) && result.taskIds.length) {
            announcedIds = result.taskIds;
          }
        } catch {
          text = fallbackText(queueRef.current, plan.taskIds);
        }

        queueRef.current = completeAnnouncement(queueRef.current, announcedIds);
        syncQueue();
        if (!text) return false;
        setAnnounceText(text);
        if (voice && voice.url) return await playVoice(voice.url);
        return await speakLocally(text);
      } finally {
        announcingRef.current = false;
      }
    },
    [callId, callSource, playVoice, sessionId, speakLocally, syncQueue]
  );

  const runAnnouncementRef = useRef(runAnnouncement);
  useEffect(() => {
    runAnnouncementRef.current = runAnnouncement;
  }, [runAnnouncement]);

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

      // 长结果确认：用户这句话是对「方便听吗」的答复，不当作普通指令。
      const consent = applyConsent(queueRef.current, asr.text, Date.now());
      if (consent.kind !== 'none') {
        queueRef.current = consent.state;
        syncQueue();
      }
      if (consent.kind === 'granted') {
        setReply('好，我念一下。');
        resumeRef.current = 'listen';
        const played = await runAnnouncementRef.current('idle');
        if (!played) setPhase('idle');
        return;
      }

      const turn = await callSource.turn({
        sessionId,
        callId,
        text: asr.text,
        clientMessageId: makeClientMessageId(),
      });
      setReply(turn.reply);

      // 又说了一轮：这通电话还没结束，允许下次挂断再报一次结束。
      endedRef.current = false;

      if (turn.tasks && turn.tasks.length) {
        queueRef.current = noteTurnTasks(queueRef.current, turn.tasks, Date.now());
        syncQueue();
      }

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
  }, [callSource, callId, clearPoll, player, recorder, sessionId, syncQueue, voiceSource]);

  // 在 effect 里同步最新实现，避免 render 期写 ref。
  useEffect(() => {
    finishTurnRef.current = finishTurn;
  }, [finishTurn]);

  const stopAndSend = useCallback(() => {
    if (phase !== 'listening') return;
    void finishTurn();
  }, [finishTurn, phase]);

  // 报结束：只记结束时间，不取消任务；失败不影响挂断本身（服务端也算不出更多）。
  const postEnd = useCallback(() => {
    if (!callSource || !callSource.end || endedRef.current) return;
    endedRef.current = true;
    void callSource
      .end({ sessionId, callId })
      .catch(() => {
        /* 结束时间没记上只影响下次进入的提示，不阻断挂断 */
      });
  }, [callId, callSource, sessionId]);

  const hangup = useCallback(() => {
    clearPoll();
    postEnd();
    setPhase('idle');
    // 挂断只停本地：停录音、停播放、断开结果流；不取消任何任务（决策 4）。
    sseRef.current?.abort();
    try {
      player.pause();
    } catch {
      /* 未播放时忽略 */
    }
    if (recorder.isRecording) {
      recorder.stop().catch(() => {});
    }
  }, [clearPoll, player, postEnd, recorder]);

  // 弹层被关掉（返回键 / 切页）也要报结束，否则下次进入算不出「通话以来」。
  const postEndRef = useRef(postEnd);
  useEffect(() => {
    postEndRef.current = postEnd;
  }, [postEnd]);
  useEffect(() => () => postEndRef.current(), []);

  // 结果流：任务完成/失败由服务端 push；snapshot 重连时按 taskId 去重覆盖。
  useEffect(() => {
    if (!callSource) return undefined;
    const controller = new AbortController();
    sseRef.current = controller;
    void callSource
      .subscribeResults(
        sessionId,
        events => {
          let changed = false;
          for (const event of events) {
            if (event.type !== 'result') continue;
            queueRef.current = noteResult(
              queueRef.current,
              {
                taskId: event.taskId,
                status: event.status,
                summary: event.summary,
                errorCode: event.errorCode,
              },
              Date.now()
            );
            changed = true;
          }
          if (changed) syncQueue();
        },
        controller.signal
      )
      .catch(() => {
        /* 订阅失败只是没有实时播报；任务结果仍在任务页 */
      });
    return () => {
      controller.abort();
      if (sseRef.current === controller) sseRef.current = null;
    };
  }, [callSource, sessionId, syncQueue]);

  // 空闲时每秒看一次：该播结果 / 该说「还在查」。忙碌阶段不安排，避免插嘴。
  useEffect(() => {
    if (phase !== 'idle' || !callSource) return undefined;
    const timer = setInterval(() => {
      // 无人触发的结果播报结束后留在 idle，不擅自开麦。
      resumeRef.current = 'idle';
      void runAnnouncementRef.current();
    }, 1000);
    return () => clearInterval(timer);
  }, [phase, callSource]);

  // 前台回复播完：先把积压的播报说完，再决定是否继续听。
  useEffect(() => {
    if (phase !== 'speaking' || !playerStatus.didJustFinish) return;
    queueMicrotask(() => {
      void (async () => {
        resumeRef.current = 'listen';
        const played = await runAnnouncementRef.current('idle');
        if (!played) await startListening();
      })();
    });
  }, [phase, playerStatus.didJustFinish, startListening]);

  // 播报播完：队列里还有就接着播；否则按来源决定回倾听还是留在 idle。
  useEffect(() => {
    if (phase !== 'announcing' || !playerStatus.didJustFinish) return;
    queueMicrotask(() => {
      void (async () => {
        const played = await runAnnouncementRef.current('idle');
        if (played) return;
        if (resumeRef.current === 'listen') {
          await startListening();
        } else {
          setPhase('idle');
        }
      })();
    });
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
        if (
          phaseRef.current === 'listening' ||
          phaseRef.current === 'speaking' ||
          phaseRef.current === 'announcing'
        ) {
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
      sseRef.current?.abort();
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
    announceText,
    pendingCount,
    startListening,
    stopAndSend,
    hangup,
  };
}
