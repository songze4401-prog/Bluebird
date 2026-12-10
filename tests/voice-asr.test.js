/* global process */
/**
 * ASR 与 multipart（P1）：错误码、尺寸限制、响应解析、single-file 解析。
 * 不触网：fetch 全部注入。
 */
const test = require('node:test');
const assert = require('node:assert');

const asr = require('../server/voice-asr');
const multipart = require('../server/call-multipart');

function fakeResponse(status, payload) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  };
}

const CONFIG = { apiKey: 'test-key', region: 'beijing', endpoint: '', timeoutMs: 5000 };

test('mime 归一与拒绝', () => {
  assert.equal(asr.normalizeMime('audio/x-wav'), 'audio/wav');
  assert.equal(asr.normalizeMime('audio/m4a; codecs=mp4'), 'audio/mp4');
  assert.throws(
    () => asr.normalizeMime('video/mp4'),
    error => error.code === 'voice_asr_audio_invalid' && error.status === 400
  );
});

test('响应文本兼容数组与字符串', () => {
  assert.equal(
    asr.extractText({ output: { choices: [{ message: { content: [{ text: '你好' }, { text: '。' }] } }] } }),
    '你好。'
  );
  assert.equal(
    asr.extractText({ output: { choices: [{ message: { content: '直接文本' } }] } }),
    '直接文本'
  );
  assert.equal(asr.extractText({}), '');
});

test('识别成功：base64 data URI、模型与文本都正确', async () => {
  let seen = null;
  const result = await asr.transcribe(Buffer.from('fake-audio'), {
    mime: 'audio/wav',
    config: CONFIG,
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return fakeResponse(200, {
        request_id: 'r1',
        output: { choices: [{ message: { content: [{ text: '帮我查天气' }] } }] },
        usage: { total_tokens: 3 },
      });
    },
  });

  assert.equal(result.text, '帮我查天气');
  assert.equal(result.model, 'qwen3-asr-flash');
  assert.equal(seen.url, asr.ENDPOINTS.beijing);
  const body = JSON.parse(seen.init.body);
  assert.equal(body.model, 'qwen3-asr-flash');
  assert.ok(body.input.messages[0].content[0].audio.startsWith('data:audio/wav;base64,'));
  assert.equal(seen.init.headers.Authorization, 'Bearer test-key');
});

test('Key 缺失、空音频、超限、超时长分别给确定性错误码', async () => {
  await assert.rejects(
    () => asr.transcribe(Buffer.from('x'), { config: { ...CONFIG, apiKey: '' } }),
    error => error.code === 'voice_asr_key_missing'
  );
  await assert.rejects(
    () => asr.transcribe(Buffer.alloc(0), { config: CONFIG }),
    error => error.code === 'voice_asr_audio_invalid'
  );
  await assert.rejects(
    () => asr.transcribe(Buffer.alloc(asr.MAX_BYTES + 1), { config: CONFIG }),
    error => error.code === 'voice_asr_too_large' && error.status === 413
  );
  await assert.rejects(
    () => asr.transcribe(Buffer.from('x'), { config: CONFIG, durationSec: 61 }),
    error => error.code === 'voice_asr_too_large'
  );
});

test('上游 401 归一到 voice_asr_upstream_error，不吞成空文本', async () => {
  await assert.rejects(
    () =>
      asr.transcribe(Buffer.from('x'), {
        config: CONFIG,
        fetchImpl: async () => fakeResponse(401, { message: 'Invalid API-key' }),
      }),
    error =>
      error.code === 'voice_asr_upstream_error' &&
      error.status === 502 &&
      error.message.includes('Invalid API-key')
  );
});

test('超时与空文本', async () => {
  await assert.rejects(
    () =>
      asr.transcribe(Buffer.from('x'), {
        config: CONFIG,
        fetchImpl: async () => {
          const error = new Error('aborted');
          error.name = 'AbortError';
          throw error;
        },
      }),
    error => error.code === 'voice_asr_timeout' && error.status === 504
  );

  await assert.rejects(
    () =>
      asr.transcribe(Buffer.from('x'), {
        config: CONFIG,
        fetchImpl: async () => fakeResponse(200, { output: { choices: [] } }),
      }),
    error => error.code === 'voice_asr_no_text'
  );
});

function multipartBody(field, bytes, mime = 'audio/wav') {
  const boundary = '----bluebird-test-boundary';
  const head = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="a.wav"\r\n` +
      `Content-Type: ${mime}\r\n\r\n`
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return { boundary, body: Buffer.concat([head, bytes, tail]) };
}

test('multipart 解析出单个 audio 文件', () => {
  const { boundary, body } = multipartBody('audio', Buffer.from('wav-bytes'));
  const parsed = multipart.parseMultipart(body, boundary, { field: 'audio' });
  assert.equal(parsed.buffer.toString(), 'wav-bytes');
  assert.equal(parsed.mime, 'audio/wav');
  assert.equal(parsed.filename, 'a.wav');
});

test('multipart 缺字段或 boundary 时报 400', () => {
  const { boundary, body } = multipartBody('other', Buffer.from('x'));
  assert.throws(
    () => multipart.parseMultipart(body, boundary, { field: 'audio' }),
    error => error.code === 'voice_asr_audio_invalid' && error.status === 400
  );
  assert.throws(
    () => multipart.parseMultipart(body, 'no-such-boundary', { field: 'audio' }),
    error => error.code === 'voice_asr_audio_invalid'
  );
});

test('非 multipart 请求被拒绝', async () => {
  const req = { headers: { 'content-type': 'application/json' }, on: () => {} };
  await assert.rejects(
    () => multipart.readAudioMultipart(req),
    error => error.code === 'voice_asr_audio_invalid' && error.status === 415
  );
});
