'use strict';

// 语音模块配置：单独文件存放，跟聊天 Provider 体系解耦（TTS 走 DashScope 原生协议）。
// API Key 只在服务端使用；对外读取时只暴露 apiKeySet，不回传明文。
//
// v2（2026-12-12）：模型/音色从顶层单值改成「模型档案」列表，支持并存多条、
// 随手切换，添加新模型不再覆盖原来那条。顶层 model/voice/languageType 仅作为
// 激活档案的运行时投影，不再落盘，避免双源。
const fs = require('fs');
const path = require('path');
const { assertPublicUrl } = require('./model-adapter');
const crypto = require('crypto');
const { writeFileAtomicSync } = require('./atomic-write');

const { DATA_DIR } = require('./data-dir');
const CONFIG_FILE = path.join(DATA_DIR, 'voice-config.json');
const AUDIO_DIR = path.join(DATA_DIR, 'voice-audio');
const SCHEMA_VERSION = 2;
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

// 与服务端 model ID 规则一致：聚合供应商的官方命名带 `/`。
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/;
const MAX_PROFILES = 10;
const PROFILE_NAME_MAX = 20;
const DEFAULT_PROFILE_ID = 'p_default';

// v1 的顶层默认值，迁移旧配置时用作兜底。
const LEGACY_DEFAULTS = Object.freeze({
  model: 'qwen3-tts-flash',
  voice: 'Cherry',
  languageType: 'Chinese',
});

const DEFAULT_PROFILES = Object.freeze([
  Object.freeze({
    id: DEFAULT_PROFILE_ID,
    name: '千问语音',
    model: LEGACY_DEFAULTS.model,
    voice: LEGACY_DEFAULTS.voice,
    languageType: LEGACY_DEFAULTS.languageType,
    createdAt: null,
  }),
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
  timeoutMs: 15000,
  activeProfileId: DEFAULT_PROFILE_ID,
  profiles: DEFAULT_PROFILES,
});

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function ensureDirs() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(AUDIO_DIR, { recursive: true });
}

function makeProfileId() {
  return `p_${crypto.randomBytes(6).toString('hex')}`;
}

function normalizeModel(value, fallback) {
  if (value === undefined || value === null || value === '') {
    if (fallback !== undefined) return fallback;
    throw new Error('invalid_model');
  }
  if (typeof value !== 'string') throw new Error('invalid_model');
  const model = value.trim();
  if (!model || model.length > 120 || !MODEL_ID_RE.test(model)) throw new Error('invalid_model');
  return model;
}

function normalizeVoice(value, fallback) {
  if (value === undefined || value === null || value === '') {
    if (fallback !== undefined) return fallback;
    throw new Error('invalid_voice');
  }
  if (typeof value !== 'string' || !VOICES.some(item => item.id === value)) {
    throw new Error('invalid_voice');
  }
  return value;
}

function normalizeLanguageType(value, fallback = LEGACY_DEFAULTS.languageType) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value !== 'string') throw new Error('invalid_languageType');
  const language = value.trim();
  if (language.length > 20) throw new Error('invalid_languageType');
  return language || fallback;
}

function normalizeName(value, fallbackModel) {
  const raw = typeof value === 'string' ? value.trim() : '';
  const name = raw || fallbackModel || '未命名';
  if (name.length > PROFILE_NAME_MAX) throw new Error('invalid_profile_name');
  return name;
}

/** 读坏的单条档案降级成默认组合，不让一条脏数据废掉整个配置。 */
function normalizeProfile(raw, index) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  let model = LEGACY_DEFAULTS.model;
  try {
    model = normalizeModel(source.model, LEGACY_DEFAULTS.model);
  } catch {
    /* 用默认模型兜底 */
  }
  let voice = LEGACY_DEFAULTS.voice;
  try {
    voice = normalizeVoice(source.voice, LEGACY_DEFAULTS.voice);
  } catch {
    /* 用默认音色兜底 */
  }
  let languageType = LEGACY_DEFAULTS.languageType;
  try {
    languageType = normalizeLanguageType(source.languageType);
  } catch {
    /* 用默认语言兜底 */
  }
  return {
    id: typeof source.id === 'string' && source.id ? source.id : makeProfileId(),
    name: typeof source.name === 'string' && source.name.trim()
      ? source.name.trim().slice(0, PROFILE_NAME_MAX)
      : `模型 ${index + 1}`,
    model,
    voice,
    languageType,
    createdAt: typeof source.createdAt === 'string' ? source.createdAt : null,
  };
}

/** v1 → v2：没有档案列表时，用顶层 model/voice 生成唯一一条档案。幂等。 */
function migrate(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const next = { ...clone(DEFAULT_CONFIG), ...source };

  const list = Array.isArray(source.profiles) ? source.profiles : [];
  let profiles = list
    .filter(item => item && typeof item === 'object')
    .slice(0, MAX_PROFILES)
    .map((item, index) => normalizeProfile(item, index));

  if (profiles.length === 0) {
    profiles = [normalizeProfile({
      id: DEFAULT_PROFILE_ID,
      name: '千问语音',
      model: source.model,
      voice: source.voice,
      languageType: source.languageType,
      createdAt: source.savedAt || null,
    }, 0)];
  }

  // id 去重：损坏数据里重复 id 会让「切换」指向错误档案。
  const seen = new Set();
  profiles = profiles.map(profile => {
    let id = profile.id;
    while (seen.has(id)) id = makeProfileId();
    seen.add(id);
    return id === profile.id ? profile : { ...profile, id };
  });

  next.profiles = profiles;
  // 激活档案失效时回到第一条，避免整页无可用配置。
  next.activeProfileId = profiles.some(item => item.id === next.activeProfileId)
    ? next.activeProfileId
    : profiles[0].id;
  // 顶层不再落 model/voice/languageType：双源会让「切换档案」和「改模型」互相打架。
  delete next.model;
  delete next.voice;
  delete next.languageType;
  next.version = SCHEMA_VERSION;
  return next;
}

function readRaw() {
  // 与仓库其它配置文件一致：损坏时停写，不静默回退默认后覆盖坏文件。
  if (!fs.existsSync(CONFIG_FILE)) return migrate(null);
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
  return migrate(parsed);
}

function writeConfig(next) {
  ensureDirs();
  writeFileAtomicSync(CONFIG_FILE, JSON.stringify(next, null, 2) + '\n');
}

function findProfile(config, id) {
  return config.profiles.find(item => item.id === id) || null;
}

/** 把激活档案的模型参数投影到顶层；TTS/ASR/缓存 key 都读顶层，无需感知档案。 */
function withActiveProfile(config) {
  const profile = findProfile(config, config.activeProfileId) || config.profiles[0];
  return {
    ...config,
    profileId: profile.id,
    model: profile.model,
    voice: profile.voice,
    languageType: profile.languageType,
  };
}

function getConfig() {
  return withActiveProfile(readRaw());
}

function getPublicConfig() {
  const config = getConfig();
  const { apiKey, ...rest } = config;
  return { ...rest, apiKeySet: Boolean(apiKey), voices: VOICES };
}

/** 指定档案的配置投影：试听用，不改变激活档案。 */
function getProfileConfig(id) {
  const config = readRaw();
  const profile = findProfile(config, id);
  if (!profile) throw new Error('profile_not_found');
  return withActiveProfile({ ...config, activeProfileId: profile.id });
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
  for (const key of ['apiKey', 'endpoint']) {
    if (patch[key] !== undefined) {
      if (typeof patch[key] !== 'string') throw new Error(`invalid_${key}`);
      next[key] = patch[key].trim();
    }
  }
  if (next.endpoint && !/^https?:\/\//i.test(next.endpoint)) {
    throw new Error('invalid_endpoint');
  }
  if (next.endpoint.length > 500) throw new Error('invalid_endpoint');
  if (patch.timeoutMs !== undefined) {
    if (!Number.isInteger(patch.timeoutMs) || patch.timeoutMs < 1000 || patch.timeoutMs > 60000) {
      throw new Error('invalid_timeoutMs');
    }
    next.timeoutMs = patch.timeoutMs;
  }

  // 兼容旧前端：顶层 model/voice/languageType 仍可写，落到激活档案上，不新增档案。
  const profilePatch = {};
  if (patch.model !== undefined) profilePatch.model = normalizeModel(patch.model);
  if (patch.voice !== undefined) profilePatch.voice = normalizeVoice(patch.voice);
  if (patch.languageType !== undefined) {
    profilePatch.languageType = normalizeLanguageType(patch.languageType);
  }
  if (Object.keys(profilePatch).length > 0) {
    next.profiles = next.profiles.map(profile =>
      profile.id === next.activeProfileId ? { ...profile, ...profilePatch } : profile
    );
  }

  if (patch.activeProfileId !== undefined) {
    if (typeof patch.activeProfileId !== 'string' || !findProfile(next, patch.activeProfileId)) {
      throw new Error('invalid_active_profile');
    }
    next.activeProfileId = patch.activeProfileId;
  }

  next.savedAt = new Date().toISOString();
  next.version = SCHEMA_VERSION;
  writeConfig(next);
  return getPublicConfig();
}

function addProfile(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('invalid_profile');
  }
  const current = readRaw();
  if (current.profiles.length >= MAX_PROFILES) throw new Error('too_many_profiles');

  const model = normalizeModel(input.model);
  const profile = {
    id: makeProfileId(),
    name: normalizeName(input.name, model),
    model,
    voice: normalizeVoice(input.voice),
    languageType: normalizeLanguageType(input.languageType),
    createdAt: new Date().toISOString(),
  };
  current.profiles = [...current.profiles, profile];
  current.savedAt = new Date().toISOString();
  current.version = SCHEMA_VERSION;
  writeConfig(current);
  return getPublicConfig();
}

function updateProfile(id, patch = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('invalid_profile');
  }
  const current = readRaw();
  if (!findProfile(current, id)) throw new Error('profile_not_found');

  const nextPatch = {};
  if (patch.name !== undefined) nextPatch.name = normalizeName(patch.name, findProfile(current, id).model);
  if (patch.model !== undefined) nextPatch.model = normalizeModel(patch.model);
  if (patch.voice !== undefined) nextPatch.voice = normalizeVoice(patch.voice);
  if (patch.languageType !== undefined) {
    nextPatch.languageType = normalizeLanguageType(patch.languageType);
  }
  if (Object.keys(nextPatch).length === 0) throw new Error('invalid_profile');

  current.profiles = current.profiles.map(profile =>
    profile.id === id ? { ...profile, ...nextPatch } : profile
  );
  current.savedAt = new Date().toISOString();
  current.version = SCHEMA_VERSION;
  writeConfig(current);
  return getPublicConfig();
}

function removeProfile(id) {
  const current = readRaw();
  if (!findProfile(current, id)) throw new Error('profile_not_found');
  // 最后一条不允许删：删掉之后没有任何可用的语音模型。
  if (current.profiles.length <= 1) throw new Error('last_profile');

  current.profiles = current.profiles.filter(profile => profile.id !== id);
  if (current.activeProfileId === id) {
    current.activeProfileId = current.profiles[0].id;
  }
  current.savedAt = new Date().toISOString();
  current.version = SCHEMA_VERSION;
  writeConfig(current);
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
  DEFAULT_PROFILE_ID,
  MAX_PROFILES,
  PROFILE_NAME_MAX,
  SCHEMA_VERSION,
  getConfig,
  getPublicConfig,
  getProfileConfig,
  updateConfig,
  addProfile,
  updateProfile,
  removeProfile,
  validateEndpoint,
  shouldSpeak,
  countChars,
  speakableText,
  audioKey,
  audioFile,
  ensureDirs,
};
