/// <reference types="jest" />

import { advanceVad, beginVad, isVoiceLevel, CALL_VAD } from '../../app/v9/components/call/call-vad';

test('声音阈值判定', () => {
  expect(isVoiceLevel(-20)).toBe(true);
  expect(isVoiceLevel(-35)).toBe(true);
  expect(isVoiceLevel(-36)).toBe(false);
  expect(isVoiceLevel(null)).toBe(false);
});

test('一直安静、从未说话时不会自动结束', () => {
  let state = beginVad(0);
  let result = advanceVad(state, { metering: -60, now: 1000 });
  expect(result.shouldStop).toBe(false);
  state = result.state;
  result = advanceVad(state, { metering: -60, now: 5000 });
  expect(result.shouldStop).toBe(false);
});

test('说过话后连续静音 800ms 自动结束', () => {
  let state = beginVad(0);
  state = advanceVad(state, { metering: -20, now: 200 }).state;
  expect(state.speechStarted).toBe(true);

  let result = advanceVad(state, { metering: -60, now: 900 });
  expect(result.shouldStop).toBe(false);
  state = result.state;

  result = advanceVad(state, { metering: -60, now: 1000 });
  expect(result.shouldStop).toBe(true);
});

test('到达最长录音时长强制结束', () => {
  const state = beginVad(0);
  const result = advanceVad(state, {
    metering: -20,
    now: CALL_VAD.maxMs,
  });
  expect(result.shouldStop).toBe(true);
});
