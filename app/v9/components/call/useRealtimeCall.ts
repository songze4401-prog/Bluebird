/**
 * 实时通话 Hook：麦克风常开、边说边出字、服务端断句后自动提交回合。
 *
 * 与轮次制（useCallSession）的差别：
 * - 不再录音到文件，也不再有「开始说话 / 说完了」按钮；
 * - 采集用 expo-audio 的 AudioStream，持续把 16k int16 PCM 经 WebSocket 上行；
 * - 断句由服务端 sentence_end 决定，本 Hook 只做「多句合并 + 静默窗口后提交」；
 * - 回答按句合成、边合成边播，播完自动回到倾听；
 * - 播报时检测到你开口就停播（本地能量 + 连续两帧），不需要点任何按钮。
 *
 * 边界：思考期间不上行音频；播报期间上行是为了听见插话，戴耳机时不会把
 * 播报声录回去；打断判定用本地能量，外放场景需要回声消除支持。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  requestRecordingPermissionsAsync,
  setAudioModeAsync,
  useAudioPlayer,
  useAudioPlayerStatus,
  useAudioStream,
} from 'expo-audio';

import type { V9CallSource, V9CallStream, V9VoiceSource } from '../../backend/types';
import {
  appendSegment,
  isSpeechFrame,
  joinSegments,
  splitSentences,
  toRecognitionPcm,
} from './call-segments';

export type RealtimeCallPhase = 'connecting' | 'listening' | 'thinking' | 'speaking' | 'error';

/** 一句定稿后再等这么久，把同一段话里的多句并成一次提交。 */
const FLUSH_DELAY_MS = 600;
/** 连续多少帧判定为「用户在插话」：约 200ms，避免咳嗽或噪声误触发。 */
const BARGE_IN_FRAMES = 2;

function makeId(prefix: string): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

type PcmBuffer = {
  data: ArrayBuffer;
  sampleRate: number;
  channels: number;
};

export function useRealtimeCall({
  callSource,
  voiceSource,
  sessionId,
  onClose,
}: {
  callSource?: V9CallSource;
  voiceSource?: V9VoiceSource;
  sessionId: string;
  onClose: () => void;
}) {
  const [phase, setPhase] = useState<RealtimeCallPhase>(() =>
    callSource && typeof callSource.stream === 'function' ? 'connecting' : 'error'
  );
  const [transcript, setTranscript] = useState('');
  const [reply, setReply] = useState('');
  const [error, setError] = useState<string | null>(() =>
    callSource && typeof callSource.stream === 'function'
      ? null
      : '通话服务未连接：当前后端不支持实时识别。'
  );
  const [callId] = useState(() => makeId('call'));

  const player = useAudioPlayer(null);
  const playerStatus = useAudioPlayerStatus(player);

  const streamRef = useRef<V9CallStream | null>(null);
  const readyRef = useRef(false);
  const closedRef = useRef(false);
  const busyRef = useRef(false);
  const segmentsRef = useRef<string[]>([]);
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const phaseRef = useRef<RealtimeCallPhase>('connecting');
  const playerRef = useRef(player);

  // 播报队列：分句合成，边合成边播；synthDone 标记「不再会有新句子」。
  const playQueueRef = useRef<string[]>([]);
  const playingRef = useRef(false);
  const synthDoneRef = useRef(true);
  const speakSeqRef = useRef(0);
  // 插话判定：连续命中帧数。
  const bargeFramesRef = useRef(0);

  const playNextRef = useRef<() => void>(() => {});
  const submitTurnRef = useRef<() => void>(() => {});

  useEffect(() => {
    playerRef.current = player;
  }, [player]);

  useEffect(() => {
    phaseRef.current = phase;
  }, [phase]);

  // 必须是稳定引用：它被 scheduleFlush → 建立识别流的 effect 依赖，
  // 每次渲染新建会让 effect 在通话中反复清理重建，通话直接失效。
  const clearFlushTimer = useCallback(() => {
    if (flushTimerRef.current) {
      clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
  }, []);

  /** 播下一句；队列空且合成结束时收尾回到倾听。 */
  const playNext = useCallback(() => {
    const next = playQueueRef.current.shift();
    if (next) {
      playingRef.current = true;
      setPhase('speaking');
      playerRef.current.replace(voiceSource!.audioSource(next));
      playerRef.current.play();
      return;
    }

    // 队列暂时空但后面还有句子在合成：保持播报态，等合成推进。
    if (!synthDoneRef.current) return;

    playingRef.current = false;
    busyRef.current = false;
    setPhase('listening');

    // 播报期间用户可能已经说了一句：播完立刻补交。
    if (segmentsRef.current.length > 0) {
      clearFlushTimer();
      flushTimerRef.current = setTimeout(() => {
        flushTimerRef.current = null;
        void submitTurnRef.current();
      }, FLUSH_DELAY_MS);
    }
  }, [clearFlushTimer, voiceSource]);

  useEffect(() => {
    playNextRef.current = playNext;
  }, [playNext]);

  /** 你开口即停播：作废未合成的句子、清空队列、回到倾听。 */
  const interrupt = useCallback(() => {
    speakSeqRef.current += 1;
    playQueueRef.current = [];
    synthDoneRef.current = true;
    playingRef.current = false;
    bargeFramesRef.current = 0;
    busyRef.current = false;

    try {
      playerRef.current.pause();
    } catch {
      /* 未在播放 */
    }

    setPhase('listening');
  }, []);

  /** 分句合成：第一句就绪立即播，其余边播边合成。 */
  const speakReply = useCallback(
    async (text: string) => {
      if (!voiceSource) {
        playNextRef.current();
        return;
      }

      const seq = speakSeqRef.current + 1;
      speakSeqRef.current = seq;
      playQueueRef.current = [];
      playingRef.current = false;
      synthDoneRef.current = false;

      const sentences = splitSentences(text);
      if (sentences.length === 0) {
        synthDoneRef.current = true;
        playNextRef.current();
        return;
      }

      for (const sentence of sentences) {
        if (speakSeqRef.current !== seq) return;

        let url = '';
        try {
          const voice = await voiceSource.synthesize(sentence);
          url = voice.url;
        } catch {
          continue;
        }

        if (speakSeqRef.current !== seq) return;
        playQueueRef.current.push(url);
        if (!playingRef.current) playNextRef.current();
      }

      if (speakSeqRef.current !== seq) return;
      synthDoneRef.current = true;
      // 全部合成完但播放器已空（例如只有一句且已播完）：走一次收尾。
      if (!playingRef.current) playNextRef.current();
    },
    [voiceSource]
  );

  const submitTurn = useCallback(async () => {
    if (!callSource || busyRef.current || closedRef.current) return;

    const text = joinSegments(segmentsRef.current);
    if (!text) return;

    segmentsRef.current = [];
    busyRef.current = true;
    setTranscript(text);
    setPhase('thinking');

    try {
      const turn = await callSource.turn({
        sessionId,
        callId,
        text,
        clientMessageId: makeId('msg'),
      });
      if (closedRef.current) return;

      const replyText = typeof turn.reply === 'string' ? turn.reply : '';
      setReply(replyText);

      if (replyText && voiceSource) {
        await speakReply(replyText);
        return;
      }

      busyRef.current = false;
      setPhase('listening');
    } catch (cause) {
      if (closedRef.current) return;
      busyRef.current = false;
      setError(cause instanceof Error ? cause.message : '这一轮回答失败');
      setPhase('listening');
    }
  }, [callId, callSource, sessionId, speakReply, voiceSource]);

  useEffect(() => {
    submitTurnRef.current = submitTurn;
  }, [submitTurn]);

  const scheduleFlush = useCallback(() => {
    clearFlushTimer();
    flushTimerRef.current = setTimeout(() => {
      flushTimerRef.current = null;
      void submitTurnRef.current();
    }, FLUSH_DELAY_MS);
  }, [clearFlushTimer]);

  const audioStream = useAudioStream({
    sampleRate: 16000,
    channels: 1,
    encoding: 'int16',
    onBuffer: (buffer: PcmBuffer) => {
      const stream = streamRef.current;
      if (!stream || !readyRef.current || closedRef.current) return;
      // 思考期间不上行，省流量也不把环境声送进识别。
      if (phaseRef.current === 'thinking') return;

      const pcm = toRecognitionPcm(buffer);
      stream.sendAudio(pcm);

      // 播报期间持续听：连续两帧有能量就停播，改听用户说。
      if (phaseRef.current === 'speaking') {
        if (isSpeechFrame(pcm)) {
          bargeFramesRef.current += 1;
          if (bargeFramesRef.current >= BARGE_IN_FRAMES) interrupt();
        } else {
          bargeFramesRef.current = 0;
        }
      }
    },
  });

  const audioStreamRef = useRef(audioStream.stream);

  useEffect(() => {
    audioStreamRef.current = audioStream.stream;
  }, [audioStream.stream]);

  const hangup = useCallback(() => {
    // 资源收尾只做一次；页面关闭必须无条件执行，否则任何一次提前收尾
    // （例如识别流被服务端断开）都会让挂断按钮变成死键。
    if (!closedRef.current) {
      closedRef.current = true;
      clearFlushTimer();
      readyRef.current = false;

      speakSeqRef.current += 1;
      playQueueRef.current = [];
      synthDoneRef.current = true;
      playingRef.current = false;

      try {
        audioStreamRef.current.stop();
      } catch {
        /* 已停止 */
      }
      streamRef.current?.cancel();
      streamRef.current = null;

      try {
        playerRef.current.pause();
      } catch {
        /* 未在播放 */
      }

      // 挂断只记结束时间，不取消已派任务（沿用决策 4）。
      if (callSource && callSource.end) {
        void callSource.end({ sessionId, callId }).catch(() => {});
      }
    }

    onClose();
  }, [callId, callSource, clearFlushTimer, onClose, sessionId]);

  // 建立识别流并开麦；卸载时统一收尾，避免麦克风泄漏。
  // 依赖必须稳定：effect 一旦在通话中重跑，旧连接会被清掉、新连接拿不到已置位的
  // 状态，表现为「在听」但不上行、且挂断按钮失效。
  useEffect(() => {
    let alive = true;

    if (!callSource || !callSource.stream) {
      // 初始状态已经由数据源推导成 error，这里只需要在卸载时收尾。
      return () => {
        alive = false;
      };
    }

    const start = async () => {
      const permission = await requestRecordingPermissionsAsync();
      if (!alive) return;
      if (!permission.granted) {
        setError('需要麦克风权限才能通话');
        setPhase('error');
        return;
      }

      await setAudioModeAsync({ allowsRecording: true, playsInSilentMode: true });
      if (!alive) return;

      const stream = callSource.stream?.(sessionId, {
        onReady: () => {
          if (!alive) return;
          readyRef.current = true;
          setPhase('listening');
        },
        onPartial: event => {
          if (!alive) return;
          const merged = joinSegments(segmentsRef.current);
          setTranscript(`${merged}${event.text}`);
        },
        onSentence: event => {
          if (!alive) return;
          segmentsRef.current = appendSegment(segmentsRef.current, event.text);
          setTranscript(joinSegments(segmentsRef.current));
          scheduleFlush();
        },
        onDone: () => {
          if (!alive) return;
          readyRef.current = false;
        },
        onError: event => {
          if (!alive || closedRef.current) return;
          readyRef.current = false;
          busyRef.current = false;
          playingRef.current = false;
          setError(event.message);
          setPhase('error');
        },
        onClose: () => {
          if (!alive || closedRef.current) return;
          readyRef.current = false;
          // 服务端主动收尾（例如到达单次通话上限）：保留已有内容，提示已断开。
          setError('识别连接已断开，请重新发起通话');
          setPhase('error');
        },
      });

      if (!stream) {
        setError('通话服务未连接：当前后端不支持实时识别。');
        setPhase('error');
        return;
      }

      streamRef.current = stream;

      try {
        await audioStreamRef.current.start();
      } catch (cause) {
        if (!alive) return;
        setError(cause instanceof Error ? cause.message : '无法打开麦克风');
        setPhase('error');
      }
    };

    void start();

    return () => {
      alive = false;
      // 这里不能动 closedRef：它只代表「用户已挂断」。effect 因依赖变化重跑时
      // 组件还挂在页面上，置位会让 hangup 走结束分支、页面再也关不掉。
      clearFlushTimer();
      readyRef.current = false;
      try {
        audioStreamRef.current.stop();
      } catch {
        /* 已停止 */
      }
      streamRef.current?.cancel();
      streamRef.current = null;
    };
  }, [callSource, clearFlushTimer, scheduleFlush, sessionId]);

  // 一句播完：队列里还有就继续，没有且合成结束就回到倾听。
  useEffect(() => {
    if (!playerStatus.didJustFinish) return;
    if (closedRef.current) return;
    playNextRef.current();
  }, [playerStatus.didJustFinish]);

  return {
    phase,
    transcript,
    reply,
    error,
    hangup,
  };
}
