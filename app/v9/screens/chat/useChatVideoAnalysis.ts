import { useCallback, useEffect, useRef } from 'react';
import type { MutableRefObject } from 'react';

import type { V9ChatMessage } from '../../data/chat-mock';
import { v9Timestamp } from '../../data/chat-mock';
import { formatVideoSummary, videoFailureMessage } from '../../data/video-summary';
import type { V9ChatSource } from '../../backend/types';

/**
 * 视频画面分析轮询：独立于文本生成，不占用发送锁；切会话后不再更新任何气泡。
 * 定时器由本 hook 持有，切会话/卸载时统一清理。
 */
export function useChatVideoAnalysis({
  chatSource,
  generationRef,
  nextId,
  setMessages,
  scrollToBottom,
}: {
  chatSource?: V9ChatSource;
  generationRef: MutableRefObject<number>;
  nextId: (prefix: string) => string;
  setMessages: React.Dispatch<React.SetStateAction<V9ChatMessage[]>>;
  scrollToBottom: () => void;
}) {
  // 视频分析轮询定时器：与文本生成的 timers 分开，切会话/卸载时统一清。
  const videoTimers = useRef<ReturnType<typeof setTimeout>[]>([]);

  const clearVideoTimers = useCallback(() => {
    videoTimers.current.forEach(clearTimeout);
    videoTimers.current = [];
  }, []);

  useEffect(() => clearVideoTimers, [clearVideoTimers]);

  /**
   * 视频画面分析：轮询 /video/jobs/:id 到终态。
   * 原始时间线不给用户看（内部上下文）：成功时撤掉「分析中」占位，把摘要
   * 通过 onFinished 交给调用方；失败/超时时占位换成失败气泡。
   * 不占用 sending 锁——用户在分析期间可以继续聊天。
   * 切会话后不再更新任何气泡，避免把结果写进别的会话。
   */
  function runVideoAnalysis(
    jobId: string,
    name: string,
    onFinished: (result: { ok: boolean; summary?: string }) => void
  ) {
    if (!chatSource?.getVideoJob) return;
    const assistantId = nextId('m-assistant');
    const epoch = generationRef.current;
    const startedAt = Date.now();
    const POLL_MS = 5_000;
    const POLL_LIMIT_MS = 8 * 60_000;
    let timer: ReturnType<typeof setTimeout>;
    const clearTimers = () => {
      clearTimeout(timer);
      videoTimers.current = videoTimers.current.filter(item => item !== timer);
    };
    const clearPlaceholder = () => {
      if (generationRef.current !== epoch) return;
      setMessages((previous) => previous.filter((message) => message.id !== assistantId));
    };
    const showFailure = (text: string) => {
      if (generationRef.current !== epoch) return;
      setMessages((previous) =>
        previous.map((message) => message.id === assistantId ? { ...message, text } : message)
      );
      requestAnimationFrame(() => scrollToBottom());
    };
    setMessages((previous) => [
      ...previous,
      { id: assistantId, role: 'assistant', text: `「${name}」的画面分析中…`, time: v9Timestamp() },
    ]);
    scrollToBottom();
    const stop = (failureText: string) => {
      clearTimers();
      showFailure(failureText);
      onFinished({ ok: false });
    };
    const poll = () => {
      clearTimers();
      if (generationRef.current !== epoch) return;
      chatSource.getVideoJob!(jobId).then((job) => {
        if (generationRef.current !== epoch) return;
        if (job.status === 'done') {
          if (!chatSource.getVideoTimeline) {
            stop('当前服务不支持读取视频时间线。');
            return;
          }
          chatSource.getVideoTimeline(jobId).then(({ timeline, partial }) => {
            clearTimers();
            clearPlaceholder();
            onFinished({ ok: true, summary: formatVideoSummary(name, timeline, partial) });
          }).catch(() => {
            stop('视频时间线读取失败，可稍后重试。');
          });
          return;
        }
        if (job.status === 'failed' || job.status === 'cancelled') {
          stop(videoFailureMessage(job.error?.code, job.error?.message));
          return;
        }
        if (Date.now() - startedAt > POLL_LIMIT_MS) {
          stop('视频分析超时，可稍后在任务控制台查看结果。');
          return;
        }
        timer = setTimeout(poll, POLL_MS);
        videoTimers.current.push(timer);
      }).catch(() => {
        if (generationRef.current !== epoch) return;
        // 单次轮询失败不终止：网络抖动时继续等下一轮，直到总上限。
        if (Date.now() - startedAt > POLL_LIMIT_MS) {
          stop('视频分析超时，可稍后在任务控制台查看结果。');
          return;
        }
        timer = setTimeout(poll, POLL_MS);
        videoTimers.current.push(timer);
      });
    };
    timer = setTimeout(poll, POLL_MS);
    videoTimers.current.push(timer);
  }

  return { runVideoAnalysis, clearVideoTimers };
}
