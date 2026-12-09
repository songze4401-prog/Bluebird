'use strict';

// 设备中心：心跳登记 + 设备列表（按心跳计算在线/后台/离线）。
// 路由族工厂显式注入 requireAuth / resolveUserId / auditAction，挂载点见 server/index.js。
const express = require('express');
const {
  devicesEnabled,
  heartbeat,
  listDevices,
  toPublicDevice,
} = require('../devices');

function createDevicesRouter(deps) {
  const { requireAuth, resolveUserId, auditAction } = deps;
  const router = express.Router();

  router.post('/devices/heartbeat', requireAuth, (req, res) => {
    if (!devicesEnabled()) {
      return res.status(404).json({
        error: '设备中心未启用',
        code: 'devices_disabled',
      });
    }

    const body =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? req.body
        : null;

    if (!body) {
      return res.status(400).json({
        error: '设备参数无效',
        code: 'invalid_device',
      });
    }

    try {
      const outcome = heartbeat({
        ...body,
        userId: resolveUserId(req),
      });

      if (outcome.created && typeof auditAction === 'function') {
        try {
          auditAction(req, 'device.register', { target: 'device' });
        } catch (_) {
          /* 审计失败不影响登记 */
        }
      }

      return res.json({
        ok: true,
        device: toPublicDevice(outcome.device),
      });
    } catch (error) {
      const code = error && error.code;

      if (code === 'invalid_device') {
        return res.status(400).json({ error: '设备参数无效', code });
      }
      if (code === 'device_limit') {
        return res.status(409).json({ error: '设备数量已达上限', code });
      }
      if (code === 'device_revoked') {
        return res.status(403).json({ error: '该设备已被移除', code });
      }
      if (code === 'forbidden') {
        return res.status(403).json({ error: '无权操作该设备', code });
      }
      if (code === 'device_store_unavailable') {
        return res.status(503).json({ error: '设备存储不可用', code });
      }

      console.error('Device heartbeat error:', error);
      return res.status(500).json({
        error: '设备心跳失败',
        code: 'device_heartbeat_failed',
      });
    }
  });

  router.get('/devices', requireAuth, (req, res) => {
    if (!devicesEnabled()) {
      return res.json({
        devices: [],
        serverTime: new Date().toISOString(),
        disabled: true,
      });
    }

    try {
      return res.json(listDevices({ userId: resolveUserId(req) }));
    } catch (error) {
      console.error('Device list error:', error);
      return res.status(500).json({
        error: '读取设备列表失败',
        code: 'device_list_failed',
      });
    }
  });

  return router;
}

module.exports = { createDevicesRouter };
