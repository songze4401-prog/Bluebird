'use strict';

// 语音路由：配置读写/TTS 合成挂 requireAuth；音频读取虽未单独挂 requireAuth，
// 但仍受 index.js 全局鉴权保护（hash 文件名不可猜只是额外纵深）。
const express = require('express');
const fs = require('fs');
const path = require('path');
const voiceConfig = require('../voice-config');
const voiceTts = require('../voice-tts');

const AUDIO_NAME_RE = /^[a-f0-9]{64}\.wav$/;

/** 档案相关错误的状态码：找不到是 404，业务冲突（最后一条/超上限）是 409。 */
function profileErrorStatus(code) {
  if (code === 'profile_not_found') return 404;
  if (code === 'last_profile' || code === 'too_many_profiles') return 409;
  return 400;
}

function createVoiceRouter({ requireAuth }) {
  const router = express.Router();

  router.get('/voice/config', requireAuth, (_req, res) => {
    try {
      res.json({ config: voiceConfig.getPublicConfig() });
    } catch (error) {
      res.status(500).json({ error: error.message || '配置读取失败' });
    }
  });

  router.put('/voice/config', requireAuth, async (req, res) => {
    try {
      // 保存前先做 SSRF 校验：endpoint 指向私网/元数据地址时直接 400，
      // 不会把危险地址写进配置、更不会在 TTS 时把 API Key 发出去。
      await voiceConfig.validateEndpoint((req.body || {}).endpoint);
      res.json({ config: voiceConfig.updateConfig(req.body || {}) });
    } catch (error) {
      res.status(400).json({ error: error.message || '配置无效' });
    }
  });

  // 模型档案：添加不覆盖已有档案，切换只改 activeProfileId。
  router.post('/voice/profiles', requireAuth, (req, res) => {
    try {
      res.json({ config: voiceConfig.addProfile(req.body || {}) });
    } catch (error) {
      res.status(profileErrorStatus(error.message)).json({ error: error.message || '新增语音模型失败' });
    }
  });

  router.put('/voice/profiles/:id', requireAuth, (req, res) => {
    try {
      res.json({ config: voiceConfig.updateProfile(String(req.params.id || ''), req.body || {}) });
    } catch (error) {
      res.status(profileErrorStatus(error.message)).json({ error: error.message || '更新语音模型失败' });
    }
  });

  router.delete('/voice/profiles/:id', requireAuth, (req, res) => {
    try {
      res.json({ config: voiceConfig.removeProfile(String(req.params.id || '')) });
    } catch (error) {
      res.status(profileErrorStatus(error.message)).json({ error: error.message || '删除语音模型失败' });
    }
  });

  router.post('/voice/tts', requireAuth, async (req, res) => {
    const text = typeof (req.body || {}).text === 'string' ? req.body.text : '';
    try {
      // 配置读取同样可能失败（voice-config.json 损坏），必须走统一错误出口。
      const config = voiceConfig.getConfig();
      if (!config.enabled) return res.status(409).json({ error: '语音功能未开启' });
      if (!voiceConfig.shouldSpeak(text, config)) {
        return res.status(409).json({ error: '当前模式不需要朗读这条消息' });
      }
      res.json(await voiceTts.synthesize(text, config));
    } catch (error) {
      res.status(error.status || 500).json({ error: error.message, code: error.code || 'voice_failed' });
    }
  });

  // 连通性测试：忽略模式/开关与本地缓存，真实打一次合成接口。
  router.post('/voice/connect', requireAuth, async (_req, res) => {
    try {
      const config = voiceConfig.getConfig();
      if (!config.apiKey) return res.status(400).json({ ok: false, error: '未配置 API Key' });
      const started = Date.now();
      const result = await voiceTts.synthesize('你好', config, { force: true });
      res.json({
        ok: true,
        endpoint: config.endpoint || voiceTts.ENDPOINTS[config.region || 'beijing'],
        elapsedMs: Date.now() - started,
        ...result,
      });
    } catch (error) {
      res.status(error.status || 500).json({
        ok: false,
        error: error.message,
        code: error.code || 'voice_connect_failed',
      });
    }
  });

  // 设置页试听：忽略模式与开关，只校验 Key。
  // profileId 用于「试听某一档案但不切换」：不传则试听当前激活档案。
  router.post('/voice/test', requireAuth, async (req, res) => {
    try {
      const profileId = typeof (req.body || {}).profileId === 'string' ? req.body.profileId : '';
      const config = profileId
        ? voiceConfig.getProfileConfig(profileId)
        : voiceConfig.getConfig();
      if (!config.apiKey) return res.status(400).json({ error: '未配置千问语音 API Key' });
      const text = typeof (req.body || {}).text === 'string' && req.body.text.trim()
        ? req.body.text
        : '你好，这是语音试听。';
      res.json(await voiceTts.synthesize(text, config));
    } catch (error) {
      res.status(error.status || profileErrorStatus(error.message)).json({ error: error.message, code: error.code || 'voice_failed' });
    }
  });

  router.get('/voice/audio/:name', (req, res) => {
    const name = String(req.params.name || '');
    if (!AUDIO_NAME_RE.test(name)) return res.status(404).json({ error: '音频不存在' });
    const target = path.join(voiceConfig.AUDIO_DIR, name);
    if (!fs.existsSync(target)) return res.status(404).json({ error: '音频不存在' });
    res.type('audio/wav').sendFile(target);
  });

  return router;
}

module.exports = { createVoiceRouter };
