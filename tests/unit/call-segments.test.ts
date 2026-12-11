/// <reference types="jest" />

import {
  appendSegment,
  frameRms,
  isSpeechFrame,
  joinSegments,
  splitSentences,
  toRecognitionPcm,
} from '../../app/v9/components/call/call-segments';

test('句子合并去空、去重并保持顺序', () => {
  let buffer: string[] = [];
  buffer = appendSegment(buffer, '  你好 ');
  buffer = appendSegment(buffer, '');
  buffer = appendSegment(buffer, '你好');
  buffer = appendSegment(buffer, '我是 Bluebird');

  expect(buffer).toEqual(['你好', '我是 Bluebird']);
  expect(joinSegments(buffer)).toBe('你好我是 Bluebird');
});

test('英文句子之间补空格，中文直接相连', () => {
  expect(joinSegments(['hello', 'world'])).toBe('hello world');
  expect(joinSegments(['你好', '世界'])).toBe('你好世界');
  expect(joinSegments(['版本 2', '更新完成'])).toBe('版本 2更新完成');
});

test('空缓冲返回空串', () => {
  expect(joinSegments([])).toBe('');
});

test('16k 单声道原样返回，不做拷贝', () => {
  const data = new Int16Array([1, 2, 3]).buffer;
  expect(toRecognitionPcm({ data, sampleRate: 16000, channels: 1 })).toBe(data);
});

test('48k 双声道降到 16k 单声道并保留左声道', () => {
  // 48 帧立体声：左声道是序号，右声道固定 999。
  const frames = 48;
  const samples = new Int16Array(frames * 2);
  for (let index = 0; index < frames; index += 1) {
    samples[index * 2] = index;
    samples[index * 2 + 1] = 999;
  }

  const output = new Int16Array(
    toRecognitionPcm({ data: samples.buffer, sampleRate: 48000, channels: 2 })
  );

  expect(output.length).toBe(16);
  expect(output[0]).toBe(0);
  expect(output[1]).toBe(3);
  expect(Array.from(output)).not.toContain(999);
});

test('回答按中文句末切句并保留标点', () => {
  expect(splitSentences('你好。我是Bluebird！今天天气不错？')).toEqual([
    '你好。',
    '我是Bluebird！',
    '今天天气不错？',
  ]);
});

test('英文句点不切分，避免切碎小数', () => {
  expect(splitSentences('版本 1.2 已发布。请查收。')).toEqual(['版本 1.2 已发布。', '请查收。']);
  expect(splitSentences('   ')).toEqual([]);
});

test('静音帧不判定为说话，高能量帧判定为说话', () => {
  const silence = new Int16Array(1600);
  const speech = new Int16Array(1600).fill(3000);

  expect(frameRms(silence.buffer)).toBe(0);
  expect(isSpeechFrame(silence.buffer)).toBe(false);
  expect(isSpeechFrame(speech.buffer)).toBe(true);
});
