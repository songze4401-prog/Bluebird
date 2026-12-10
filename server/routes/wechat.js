'use strict';

/**
 * 微信 ClawBot 通道路由（P1）。
 *
 * - 登录：生成二维码、轮询扫码状态；确认后保存 bot token 并启动监控
 * - 状态：只返回连接信息，绝不回传 token
 * - 断开：清账号与上下文，停止轮询
 *
 * 依赖全部显式注入，路由层不直接 require index.js。
 */

const express = require('express');
const { BASE_URL, DEFAULT_BOT_TYPE } = require('../wechat-ilink');

const QR_TTL_MS = 5 * 60 * 1000;
const MAX_PENDING = 5;

function createWechatRouter({
  requireAuth,
  auditAction = () => {},
  config,
  context,
  ilink,
  monitor = null,
  logger = console,
} = {}) {
  if (!config || !context || !ilink) {
    throw new Error('wechat_router_deps_missing');
  }

  const router = express.Router();
  const pending = new Map();

  function purgeExpired() {
    const now = Date.now();
    for (const [key, value] of pending) {
      if (now - value.startedAt > QR_TTL_MS) pending.delete(key);
    }
  }

  function fail(res, error, fallback = '微信通道请求失败') {
    const status =
      Number.isInteger(error && error.status) && error.status > 0 ? error.status : 500;
    const code = (error && error.code) || 'wechat_failed';
    const message = (error && error.message) || fallback;
    if (status >= 500) {
      logger.error(`[wechat] ${code}: ${message}`);
    }
    res.status(status).json({ error: message, code });
  }

  router.get('/status', requireAuth, (_req, res) => {
    try {
      res.json({
        ok: true,
        ...config.getPublicStatus(),
        monitor: monitor ? monitor.status() : null,
      });
    } catch (error) {
      fail(res, error, '微信通道状态读取失败');
    }
  });

  router.post('/login/qr', requireAuth, async (req, res) => {
    try {
      purgeExpired();

      // 已连接的 token 只作为服务端去重提示，不回传前端。
      const current = config.getConfig();
      const localTokenList =
        current.account && current.account.botToken ? [current.account.botToken] : [];

      const qr = await ilink.fetchQrCode({
        baseUrl: BASE_URL,
        botType: DEFAULT_BOT_TYPE,
        localTokenList,
      });

      pending.set(qr.qrcode, { startedAt: Date.now(), baseUrl: BASE_URL });
      while (pending.size > MAX_PENDING) {
        pending.delete(pending.keys().next().value);
      }

      auditAction(req, 'wechat.login.qr', { target: 'wechat' });
      res.json({ ok: true, qrcode: qr.qrcode, url: qr.url, expiresInMs: QR_TTL_MS });
    } catch (error) {
      fail(res, error, '微信二维码生成失败');
    }
  });

  router.get('/login/qr/status', requireAuth, async (req, res) => {
    const qrcode = typeof req.query.qrcode === 'string' ? req.query.qrcode.trim() : '';
    if (!qrcode) {
      res.status(400).json({ error: '缺少 qrcode', code: 'wechat_qrcode_required' });
      return;
    }

    const entry = pending.get(qrcode);
    if (!entry) {
      res.status(404).json({ error: '登录二维码不存在或已过期', code: 'wechat_qr_not_found' });
      return;
    }
    if (Date.now() - entry.startedAt > QR_TTL_MS) {
      pending.delete(qrcode);
      res.json({ ok: true, status: 'expired' });
      return;
    }

    try {
      const verifyCode =
        typeof req.query.verifyCode === 'string' ? req.query.verifyCode.trim() : '';
      const result = await ilink.pollQrStatus({
        baseUrl: entry.baseUrl,
        qrcode,
        verifyCode,
      });
      const status = typeof result.status === 'string' ? result.status : 'wait';

      // 扫码后服务端可能要求切换 IDC 域名，后续轮询跟随跳转。
      if (status === 'scaned_but_redirect' && typeof result.redirect_host === 'string') {
        entry.baseUrl = `https://${result.redirect_host}`;
      }

      if (status === 'confirmed') {
        if (!result.bot_token || !result.ilink_bot_id) {
          throw new Error('wechat_login_incomplete');
        }
        config.saveAccount({
          botToken: result.bot_token,
          botId: result.ilink_bot_id,
          userId: result.ilink_user_id || '',
          baseUrl: result.baseurl || entry.baseUrl || BASE_URL,
        });
        pending.delete(qrcode);
        if (monitor) monitor.start();
        auditAction(req, 'wechat.login.confirmed', {
          target: 'wechat',
          sessionId: config.getConfig().sessionId,
        });
        res.json({
          ok: true,
          status: 'confirmed',
          account: config.getPublicStatus().account,
        });
        return;
      }

      if (status === 'expired' || status === 'verify_code_blocked') {
        pending.delete(qrcode);
      }

      res.json({
        ok: true,
        status,
        needVerifyCode: status === 'need_verifycode',
      });
    } catch (error) {
      fail(res, error, '微信扫码状态查询失败');
    }
  });

  router.post('/disconnect', requireAuth, (req, res) => {
    try {
      if (monitor) monitor.stop();
      config.clearAccount();
      context.clearAll();
      auditAction(req, 'wechat.disconnect', { target: 'wechat' });
      res.json({ ok: true, ...config.getPublicStatus() });
    } catch (error) {
      fail(res, error, '微信通道断开失败');
    }
  });

  return router;
}

module.exports = { createWechatRouter, QR_TTL_MS };
