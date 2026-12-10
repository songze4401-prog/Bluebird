'use strict';

/**
 * 千问（DashScope）语音识别（P1）。
 *
 * 与 voice-tts.js 同构：Key 只从服务端 voice-config 读取，请求走 DashScope 的
 * multimodal-generation 端点，音频以 base64 data URI 发送，不落盘、不写会话。
 *
 * 端点与模型名来自 P0 实测（2026-12-10）：qwen3-asr-flash 返回
 * output.choices[0].message.content[0].text。实际部署如更换区域/模型，
 * 只需改 config.endpoint / ASR_MODEL。
 */

const voiceConfig = require('./voice-config');

const ASR_MODEL = 'qwen3-asr-flash';
const MAX_BYTES = 10 * 1024 * 1024;
const MAX_SECONDS = 60;
const MAX_CHARS = 4000;

const ENDPOINTS = Object.freeze({
  beijing: 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation',
  singapore: 'https://dashscope-intl.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation',
});

const MIME_ALIASES = new Map([
  ['audio/wav', 'audio/wav'],
  ['audio/x-wav', 'audio/wav'],
  ['audio/wave', 'audio/wav'],
  ['audio/mpeg', 'audio/mpeg'],
  ['audio/mp3', 'audio/mpeg'],
  ['audio/mp4', 'audio/mp4'],
  ['audio/m4a', 'audio/mp4'],
  ['audio/x-m4a', 'audio/mp4'],
  ['audio/webm', 'audio/webm'],
  ['audio/ogg', 'audio/ogg'],
  ['audio/amr', 'audio/amr'],
]);

function asrError(code, message, status = 500, detail = null) {
  const error = new Error(message || code);
  error.code = code;
  error.status = status;
  if (detail) error.detail = String(detail).slice(0, 300);
  return error;
}

function normalizeMime(raw) {
  const value = String(raw || '').split(';')[0].trim().toLowerCase();
  if (!value) return 'audio/wav';
  const normalized = MIME_ALIASES.get(value);
  if (!normalized) {
    throw asrError(
      'voice_asr_audio_invalid',
      '不支持的音频格式（支持 wav/mp3/m4a/webm/ogg/amr）',
      400,
      value
    );
  }
  return normalized;
}

function extractText(payload) {
  const choices = payload && payload.output && Array.isArray(payload.output.choices)
    ? payload.output.choices
    : [];
  for (const choice of choices) {
    const content = choice && choice.message ? choice.message.content : null;
    if (typeof content === 'string' && content.trim()) return content.trim();
    if (Array.isArray(content)) {
      const text = content
        .map(part => (part && typeof part.text === 'string' ? part.text : ''))
        .join('')
        .trim();
      if (text) return text;
    }
  }
  return '';
}

/**
 * 识别一段音频。
 *
 * @param {Buffer} audioBuffer
 * @param {{ mime?: string, config?: object, durationSec?: number,
 *           fetchImpl?: Function, timeoutMs?: number }} options
 * @returns {Promise<{text: string, model: string, usage: object|null, requestId: string|null}>}
 */
async function transcribe(audioBuffer, options = {}) {
  const {
    mime = 'audio/wav',
    config = voiceConfig.getConfig(),
    durationSec = null,
    fetchImpl = global.fetch,
    timeoutMs = null,
  } = options;

  if (!Buffer.isBuffer(audioBuffer) || audioBuffer.length === 0) {
    throw asrError('voice_asr_audio_invalid', '音频为空或无法读取', 400);
  }
  if (audioBuffer.length > MAX_BYTES) {
    throw asrError(
      'voice_asr_too_large',
      `音频超过 ${Math.floor(MAX_BYTES / 1024 / 1024)}MB 上限`,
      413
    );
  }
  if (Number.isFinite(durationSec) && durationSec > MAX_SECONDS) {
    throw asrError('voice_asr_too_large', `音频超过 ${MAX_SECONDS} 秒上限`, 413);
  }

  const audioMime = normalizeMime(mime);
  if (!config || !config.apiKey) {
    throw asrError('voice_asr_key_missing', '未配置千问语音 API Key', 400);
  }

  const endpoint =
    config.endpoint || ENDPOINTS[config.region] || ENDPOINTS.beijing;
  const limitMs = timeoutMs || config.timeoutMs || 15000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), limitMs);
  if (timer.unref) timer.unref();

  let response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: ASR_MODEL,
        input: {
          messages: [
            {
              role: 'user',
              content: [
                {
                  audio: `data:${audioMime};base64,${audioBuffer.toString('base64')}`,
                },
              ],
            },
          ],
        },
        parameters: { asr_options: { enable_itn: false } },
      }),
      signal: controller.signal,
    });
  } catch (error) {
    if (error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
      throw asrError('voice_asr_timeout', '语音识别超时', 504);
    }
    throw asrError(
      'voice_asr_upstream_error',
      '语音识别服务连接失败',
      502,
      (error && error.message) || ''
    );
  } finally {
    clearTimeout(timer);
  }

  let payload = null;
  try {
    payload = await response.json();
  } catch (_) {
    payload = null;
  }

  if (!response.ok) {
    const upstream = payload && (payload.message || payload.code);
    throw asrError(
      'voice_asr_upstream_error',
      upstream
        ? `语音识别失败：${String(upstream).slice(0, 120)}`
        : `语音识别返回 ${response.status}`,
      502,
      `status:${response.status}`
    );
  }

  const text = extractText(payload).slice(0, MAX_CHARS);
  if (!text) {
    throw asrError('voice_asr_no_text', '没有识别到语音内容', 422);
  }

  return {
    text,
    model: ASR_MODEL,
    usage: (payload && payload.usage) || null,
    requestId: (payload && payload.request_id) || null,
  };
}

module.exports = {
  ASR_MODEL,
  ENDPOINTS,
  MAX_BYTES,
  MAX_SECONDS,
  normalizeMime,
  extractText,
  transcribe,
};
