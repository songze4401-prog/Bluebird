/**
 * 视频分析摘要格式化（纯函数）测试。
 * 与 lib/adapters/chat.ts 的归一化输出对接，不碰网络与 React。
 */
import {
  formatTimecode,
  formatVideoSummary,
  videoFailureMessage,
} from '../../app/v9/data/video-summary';

describe('formatTimecode', () => {
  it('秒 → mm:ss，负数与非法值收敛为 00:00', () => {
    expect(formatTimecode(0)).toBe('00:00');
    expect(formatTimecode(65)).toBe('01:05');
    expect(formatTimecode(600)).toBe('10:00');
    expect(formatTimecode(-3)).toBe('00:00');
    expect(formatTimecode(Number.NaN)).toBe('00:00');
  });

  it('超过 1 小时进位到 h:mm:ss', () => {
    expect(formatTimecode(3661)).toBe('1:01:01');
  });
});

describe('formatVideoSummary', () => {
  const events = [
    { start: 12, end: 20, text: '人物走进房间' },
    { start: 2, end: 8, text: '门被推开' },
  ];

  it('按时间升序输出带时间点的要点，包含视频名', () => {
    const text = formatVideoSummary('clip.mp4', events);
    expect(text).toContain('「clip.mp4」的画面分析');
    const timecodes = text.match(/\[[\d:]+-[\d:]+\]/g) ?? [];
    expect(timecodes[0]).toBe('[00:02-00:08]');
    expect(timecodes[1]).toBe('[00:12-00:20]');
    expect(text).toContain('人物走进房间');
  });

  it('空时间线给兜底说明，不输出空列表', () => {
    const text = formatVideoSummary('clip.mp4', []);
    expect(text).toContain('没有识别出画面事件');
  });

  it('partial=true 追加「可能不完整」注记', () => {
    const text = formatVideoSummary('clip.mp4', events, true);
    expect(text).toContain('部分画面帧分析失败');
    expect(formatVideoSummary('clip.mp4', events, false)).not.toContain('可能不完整');
  });
});

describe('videoFailureMessage', () => {
  it('已知错误码给具体原因', () => {
    expect(videoFailureMessage('video_ffmpeg_missing')).toContain('缺少 ffmpeg');
    expect(videoFailureMessage('video_too_large')).toContain('300MB');
    expect(videoFailureMessage('video_unsupported_content_type')).toContain('mp4/mov');
  });

  it('未知错误码带服务端 message，不编造原因', () => {
    expect(videoFailureMessage('weird_code', '炸了')).toBe('视频分析失败（炸了）。');
    expect(videoFailureMessage()).toBe('视频分析失败。');
  });
});
