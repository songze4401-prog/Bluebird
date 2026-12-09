'use strict';

// DashScope 非实时 TTS：文本 → 音频文件 → 本地缓存。
// 文档：POST /api/v1/services/aigc/multimodal-generation/generation
// 响应 output.audio.url 有效期 24h，必须立刻下载落盘；缓存 key = 文本+模型+音色+地域。
const fs = require('fs');
const path = require('path');
const voiceConfig = require('./voice-config');
const { stripMoodTags } = require('./stream-strip');
const { stripRemindTags } = require('./remind-strip');
const { assertPublicUrl, createPinnedFetch } = require('./model-adapter');

const ENDPOINTS = Object.freeze({
  beijing: 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation',
  singapore: 'https://dashscope-intl.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation',
});
const MAX_CHARS = 600;

function ttsError(code, message, status = 500) {
  const error = new Error(message || code);
  error.code = code;
  error.status = status;
  return error;
}

async function fetchWithTimeout(url, options, timeoutMs, fetchImpl = global.fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...options, signal: controller.signal });
  } catch (error) {
    if (error && error.name === 'AbortError') throw ttsError('voice_timeout', '语音合成超时', 504);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// 测试缝隙：默认用 model-adapter 的 DNS-pinning fetch；单测注入 global.fetch 桩时
// 可临时替换 fetch 实现，但 SSRF 地址校验（assertPublicUrl）始终执行。
let pinnedFetchFactory = null;
function setPinnedFetchFactoryForTests(factory) {
  pinnedFetchFactory = typeof factory === 'function' ? factory : null;
}

async function safeTtsFetch(rawUrl, options, timeoutMs) {
  let checked;
  try {
    checked = await assertPublicUrl(rawUrl);
  } catch (error) {
    throw ttsError('voice_unsafe_endpoint', '语音端点或音频地址不安全', 400);
  }
  const url = checked.url.toString();
  const fetchImpl = pinnedFetchFactory
    ? await pinnedFetchFactory(checked)
    : createPinnedFetch(url, checked.addresses);
  return fetchWithTimeout(url, options, timeoutMs, fetchImpl);
}

function writeBinaryAtomic(target, bytes) {
  voiceConfig.ensureDirs();
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'wx');
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, target);
  } catch (error) {
    if (fd !== null) { try { fs.closeSync(fd); } catch (_) { /* ignore */ } }
    try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    throw error;
  }
}

/**
 * 朗读前先剥掉不可见标签：情绪标签与定时提醒标签。
 * /chat 已改用 result.reply（已清洗），这里再做一层兜底，保证直接调用
 * /voice/tts 时也不会把 [mood:...] / [remind:...] 读出来。
 */
function cleanSpeechText(text) {
  const withoutMood = stripMoodTags(String(text == null ? '' : text)).reply;
  return stripRemindTags(withoutMood).reply;
}

async function synthesize(text, config = voiceConfig.getConfig(), { force = false } = {}) {
  const speechText = cleanSpeechText(text);
  const content = voiceConfig.speakableText(speechText);
  if (!content) throw ttsError('voice_empty_text', '没有可朗读的文本', 400);
  if (Array.from(content).length > MAX_CHARS) {
    throw ttsError('voice_text_too_long', `文本超过 ${MAX_CHARS} 字符上限`, 400);
  }
  if (!config.apiKey) throw ttsError('voice_key_missing', '未配置千问语音 API Key', 400);

  const target = voiceConfig.audioFile(speechText, config);
  if (!force && fs.existsSync(target) && fs.statSync(target).size > 0) {
    return {
      url: `/voice/audio/${path.basename(target)}`,
      cached: true,
      characters: Array.from(content).length,
      model: config.model,
      voice: config.voice,
    };
  }

  const endpoint = config.endpoint || ENDPOINTS[config.region] || ENDPOINTS.beijing;
  const response = await safeTtsFetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: config.model,
      input: {
        text: content,
        voice: config.voice,
        language_type: config.languageType || 'Auto',
      },
    }),
  }, config.timeoutMs || 15000);

  let payload = null;
  try { payload = await response.json(); } catch { /* ignore */ }
  if (!response.ok) {
    throw ttsError(
      'voice_upstream_error',
      (payload && (payload.message || payload.code)) || `千问语音返回 ${response.status}`,
      response.status >= 400 && response.status < 500 ? 400 : 502
    );
  }

  const audio = payload && payload.output && payload.output.audio;
  if (!audio) throw ttsError('voice_no_audio', '千问语音没有返回音频', 502);

  let bytes = null;
  if (typeof audio.data === 'string' && audio.data.length > 0) {
    bytes = Buffer.from(audio.data, 'base64');
  } else if (typeof audio.url === 'string' && audio.url) {
    const download = await safeTtsFetch(audio.url, {}, config.timeoutMs || 15000);
    if (!download.ok) throw ttsError('voice_download_failed', '音频下载失败', 502);
    bytes = Buffer.from(await download.arrayBuffer());
  } else {
    throw ttsError('voice_no_audio', '千问语音没有返回音频内容', 502);
  }
  if (!bytes.length) throw ttsError('voice_no_audio', '千问语音返回空音频', 502);

  writeBinaryAtomic(target, bytes);
  return {
    url: `/voice/audio/${path.basename(target)}`,
    cached: false,
    characters: Array.from(content).length,
    model: config.model,
    voice: config.voice,
  };
}

module.exports = {
  synthesize,
  cleanSpeechText,
  ENDPOINTS,
  MAX_CHARS,
  ttsError,
  setPinnedFetchFactoryForTests,
};
