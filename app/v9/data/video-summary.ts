/**
 * 视频画面分析结果的聊天文本格式化（纯函数，不依赖 React / 网络层）。
 *
 * 输入是 lib/adapters/chat.ts 归一化后的时间线事件；输出直接作为
 * assistant 气泡文本。失败码文案与服务端 server/video/errors.js 的
 * 公开错误码对齐。
 */
import type { V9VideoTimelineEvent } from '../backend/types';

/** 秒 → mm:ss（超过 1 小时进位到 hh:mm:ss）。 */
export function formatTimecode(totalSeconds: number): string {
  const safe = Number.isFinite(totalSeconds) && totalSeconds > 0 ? Math.floor(totalSeconds) : 0;
  const hh = Math.floor(safe / 3600);
  const mm = Math.floor((safe % 3600) / 60);
  const ss = safe % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return hh > 0 ? `${hh}:${two(mm)}:${two(ss)}` : `${two(mm)}:${two(ss)}`;
}

/**
 * 时间线 → 聊天摘要文本。
 * 事件按 start 升序输出「[mm:ss-mm:ss] 描述」；空时间线兜底说明；
 * partial=true 时追加部分帧失败的注记，如实告知而非假装完整。
 */
export function formatVideoSummary(
  name: string,
  events: V9VideoTimelineEvent[],
  partial = false
): string {
  const lines: string[] = [`「${name}」的画面分析：`];
  if (events.length === 0) {
    lines.push('没有识别出画面事件。可能画面信息太少，或视频内容不适合画面分析。');
  } else {
    const ordered = [...events].sort((a, b) => a.start - b.start);
    for (const event of ordered) {
      lines.push(`[${formatTimecode(event.start)}-${formatTimecode(event.end)}] ${event.text}`);
    }
  }
  if (partial) {
    lines.push('注：部分画面帧分析失败，以上内容可能不完整。');
  }
  return lines.join('\n');
}

/**
 * 任务失败 → 用户可读文案。已知错误码给具体解释，
 * 其余按「原因 + 服务端 message」兜底，不编造原因。
 */
export function videoFailureMessage(code?: string, message?: string): string {
  if (code === 'video_ffmpeg_missing') {
    return '视频分析失败：服务器缺少 ffmpeg，无法解析视频画面。';
  }
  if (code === 'video_too_large') {
    return '视频分析失败：视频超过大小上限（300MB）。';
  }
  if (code === 'video_unsupported_content_type') {
    return '视频分析失败：不支持的视频格式（仅支持 mp4/mov/mkv/webm/avi/flv/ts）。';
  }
  const suffix = message ? `（${message}）` : '';
  return `视频分析失败${suffix}。`;
}
