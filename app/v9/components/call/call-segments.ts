/**
 * 实时通话的纯逻辑：句子合并与音频降采样。
 *
 * 与 React、原生模块解耦，便于直接跑用例：
 * - 识别服务按句返回，一次说话可能被切多句，需要按顺序并成一段再提交回合；
 * - 硬件不一定接受 16k 采样率，这里统一降到识别服务要求的 16k 单声道 int16。
 */

/** 把一句定稿并入待提交缓冲：去空、去与上一句完全重复。 */
export function appendSegment(buffer: string[], text: string): string[] {
  const trimmed = typeof text === 'string' ? text.trim() : '';
  if (!trimmed) return buffer;
  if (buffer.length > 0 && buffer[buffer.length - 1] === trimmed) return buffer;
  return [...buffer, trimmed];
}

/** 拼接待提交句子：中文直接相连，两侧都是 ASCII 字母数字时补一个空格。 */
export function joinSegments(buffer: string[]): string {
  return buffer.reduce((acc, item) => {
    if (!acc) return item;
    const needsSpace = /[A-Za-z0-9]$/.test(acc) && /^[A-Za-z0-9]/.test(item);
    return needsSpace ? `${acc} ${item}` : `${acc}${item}`;
  }, '');
}

/**
 * 把回答切成可逐句合成的短句：按中文句末标点和换行切，保留标点。
 * 英文句点不切，避免把小数、缩写切碎。
 */
export function splitSentences(text: string): string[] {
  const normalized = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
  if (!normalized) return [];

  const parts = normalized.match(/[^。！？!?；;\n]+[。！？!?；;]?/g) || [];
  return parts.map(item => item.trim()).filter(Boolean);
}

/**
 * 一帧 PCM 的均方根能量。int16 采样，静音通常在 300 以下，正常说话在 800 以上。
 */
export function frameRms(pcm: ArrayBuffer): number {
  const samples = new Int16Array(pcm);
  if (samples.length === 0) return 0;

  let sum = 0;
  for (let index = 0; index < samples.length; index += 1) {
    sum += samples[index] * samples[index];
  }
  return Math.sqrt(sum / samples.length);
}

/**
 * 是否判定为「用户在说话」：用于播报中打断。
 * 阈值取保守值，避免呼吸声和环境噪声触发。
 */
export function isSpeechFrame(pcm: ArrayBuffer, threshold = 700): boolean {
  return frameRms(pcm) >= threshold;
}

/**
 * 把采集到的 PCM 转成识别服务要求的 16k 单声道 int16。
 * 已经是 16k 单声道就原样返回；否则按最近邻抽样重采样。
 */
export function toRecognitionPcm(input: {
  data: ArrayBuffer;
  sampleRate: number;
  channels: number;
}): ArrayBuffer {
  const channels = input.channels > 0 ? input.channels : 1;
  if (channels === 1 && input.sampleRate === 16000) return input.data;

  const samples = new Int16Array(input.data);
  const frames = Math.floor(samples.length / channels);
  if (frames <= 0) return new ArrayBuffer(0);

  const ratio = input.sampleRate > 0 ? input.sampleRate / 16000 : 1;
  const outLength = Math.max(1, Math.floor(frames / ratio));
  const output = new Int16Array(outLength);
  for (let index = 0; index < outLength; index += 1) {
    const frame = Math.min(frames - 1, Math.floor(index * ratio));
    output[index] = samples[frame * channels];
  }
  return output.buffer;
}
