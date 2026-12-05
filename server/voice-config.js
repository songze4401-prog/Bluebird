'use strict';

// 语音模块配置：单独文件存放，跟聊天 Provider 体系解耦（TTS 走 DashScope 原生协议）。
// API Key 只在服务端使用；对外读取时只暴露 apiKeySet，不回传明文。
const fs = require('fs');
const path = require('path');
const { assertPublicUrl } = require('./model-adapter');
const crypto = require('crypto');
const { writeFileAtomicSync } = require('./atomic-write');

const { DATA_DIR } = require('./data-dir');
const CONFIG_FILE = path.join(DATA_DIR, 'voice-config.json');
const AUDIO_DIR = path.join(DATA_DIR, 'voice-audio');
const SCHEMA_VERSION = 1;
const DEFAULT_ENDPOINT = 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation';

const MODES = new Set(['off', 'all', 'smart']);
const REGIONS = new Set(['beijing', 'singapore']);

// 硬编码少量常用系统音色，不拉全量列表；换音色后缓存 key 自然失效。
const VOICES = Object.freeze([
  { id: 'Cherry', label: 'Cherry（女声）' },
  { id: 'Ethan', label: 'Ethan（男声）' },
  { id: 'Chelsie', label: 'Chelsie（女声）' },
  { id: 'Serena', label: 'Serena（女声）' },
]);

const DEFAULT_CONFIG = Object.freeze({
  version: SCHEMA_VERSION,
  enabled: false,
  mode: 'all',
  threshold: 80,
  hideText: false,
  provider: 'dashscope',
  region: 'beijing',
  apiKey: '',
  endpoint: DEFAULT_ENDPOINT,
  savedAt: null,
  model: 'qwen3-tts-flash',
  voice: 'Cherry',
  languageType: 'Chinese',
  timeoutMs: 15000,
});

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function ensureDirs() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(AUDIO_DIR, { recursive: true });
}

function readRaw() {
  // 与仓库其它配置文件一致：损坏时停写，不静默回退默认后覆盖坏文件。
  if (!fs.existsSync(CONFIG_FILE)) return clone(DEFAULT_CONFIG);
  let raw = '';
  try {
    raw = fs.readFileSync(CONFIG_FILE, 'utf8');
  } catch {
    throw new Error('voice_config_unreadable');
  }
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('voice_config_corrupted');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('voice_config_corrupted');
  }
  return { ...clone(DEFAULT_CONFIG), ...parsed };
}

function getConfig() {
  return readRaw();
}

function getPublicConfig() {
  const config = readRaw();
  const { apiKey, ...rest } = config;
  return { ...rest, apiKeySet: Boolean(apiKey), voices: VOICES };
}

function updateConfig(patch = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('invalid_config');
  }
  const current = readRaw();
  const next = { ...current };

  for (const key of ['enabled', 'hideText']) {
    if (patch[key] !== undefined) {
      if (typeof patch[key] !== 'boolean') throw new Error(`invalid_${key}`);
      next[key] = patch[key];
    }
  }
  if (patch.mode !== undefined) {
    if (!MODES.has(patch.mode)) throw new Error('invalid_mode');
    next.mode = patch.mode;
  }
  if (patch.threshold !== undefined) {
    if (!Number.isInteger(patch.threshold) || patch.threshold < 1 || patch.threshold > 600) {
      throw new Error('invalid_threshold');
    }
    next.threshold = patch.threshold;
  }
  if (patch.region !== undefined) {
    if (!REGIONS.has(patch.region)) throw new Error('invalid_region');
    next.region = patch.region;
  }
  if (!VOICES.some(item => item.id === patch.voice) && patch.voice !== undefined) {
    throw new Error('invalid_voice');
  }
  for (const key of ['apiKey', 'model', 'languageType', 'endpoint']) {
    if (patch[key] !== undefined) {
      if (typeof patch[key] !== 'string') throw new Error(`invalid_${key}`);
      next[key] = patch[key].trim();
    }
  }
  if (next.endpoint && !/^https?:\/\//i.test(next.endpoint)) {
    throw new Error('invalid_endpoint');
  }
  if (next.endpoint.length > 500) throw new Error('invalid_endpoint');
  next.savedAt = new Date().toISOString();
  if (patch.timeoutMs !== undefined) {
    if (!Number.isInteger(patch.timeoutMs) || patch.timeoutMs < 1000 || patch.timeoutMs > 60000) {
      throw new Error('invalid_timeoutMs');
    }
    next.timeoutMs = patch.timeoutMs;
  }

  next.version = SCHEMA_VERSION;
  ensureDirs();
  writeFileAtomicSync(CONFIG_FILE, JSON.stringify(next, null, 2) + '\n');
  return getPublicConfig();
}

// 计数口径：剥掉 Markdown 标记、代码块和链接再数，避免代码块把短句挤成长句。
function speakableText(text) {
  return String(text || '')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/`[^`]*`/g, '')
    .replace(/!?\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/[#>*_~|\-]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function countChars(text) {
  return Array.from(speakableText(text)).length;
}

function shouldSpeak(text, config = getConfig()) {
  if (!config.enabled || config.mode === 'off') return false;
  if (config.mode === 'all') return countChars(text) > 0;
  if (config.mode === 'smart') return countChars(text) <= config.threshold;
  return false;
}

function audioKey(text, config = getConfig()) {
  return crypto
    .createHash('sha256')
    .update(`${config.endpoint || ''}\n${config.model}\n${config.voice}\n${config.region}\n${config.languageType || 'Auto'}\n${speakableText(text)}`)
    .digest('hex');
}

function audioFile(text, config = getConfig()) {
  return path.join(AUDIO_DIR, `${audioKey(text, config)}.wav`);
}

// SSRF：保存端点前复用 model-adapter 的公网地址校验（含 DNS pinning 用的地址清单）。
// updateConfig 保持同步以兼容现有调用方；路由在做 IO 前先 await 本函数。
async function validateEndpoint(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw !== 'string' || !/^https?:\/\//i.test(raw) || raw.length > 500) {
    throw new Error('invalid_endpoint');
  }
  try {
    return await assertPublicUrl(raw);
  } catch (error) {
    throw new Error('invalid_endpoint');
  }
}

module.exports = {
  CONFIG_FILE,
  AUDIO_DIR,
  VOICES,
  DEFAULT_CONFIG,
  DEFAULT_ENDPOINT,
  getConfig,
  getPublicConfig,
  updateConfig,
  validateEndpoint,
  shouldSpeak,
  countChars,
  speakableText,
  audioKey,
  audioFile,
  ensureDirs,
};
