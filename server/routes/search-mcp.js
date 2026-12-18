'use strict';

// 自定义联网搜索（远程 MCP）：服务列表读取 / 草稿测试 / 新增或编辑 / 切换使用中 / 删除。
// 凭据只进不出：响应仅返回 hasToken 与状态；测试失败不覆盖已保存配置。
const express = require('express');

// 配置与客户端由组装根注入：它们经 api-configs / model-adapter 与既有
// 循环依赖圈相连，本路由不直接 require（scc 基线门禁）。
function createSearchMcpRouter(deps) {
  const { requireAuth, auditAction, refreshWebTools, searchMcpConfig, searchMcpClient } = deps;
  const router = express.Router();

  const refresh = () => {
    if (typeof refreshWebTools === 'function') return refreshWebTools();
    return 'unavailable';
  };

  /**
   * 草稿补全：带 id 且地址/认证方式没变时，token 留空沿用该服务已存的 Token。
   * 这样编辑名称不会把凭据清掉，也不会把旧 Token 静默发往新地址。
   */
  function resolveDraft(body) {
    const id = typeof (body && body.id) === 'string' ? body.id : '';
    const current = id
      ? searchMcpConfig.getPublicConfig().services.find((service) => service.id === id) || null
      : null;
    const url = typeof (body && body.url) === 'string' ? body.url.trim() : '';
    const authMode = body && body.authMode === 'bearer' ? 'bearer' : (body && body.authMode === 'none' ? 'none' : '');
    const token = typeof (body && body.token) === 'string' ? body.token.trim() : '';
    const sameTarget = Boolean(current && current.url) && url === current.url && authMode === current.authMode;
    return {
      id,
      name: typeof (body && body.name) === 'string' ? body.name.trim() : '',
      url,
      authMode,
      token: authMode === 'bearer' ? (token || (sameTarget ? searchMcpConfig.getStoredToken(id) : '')) : '',
    };
  }

  router.get('/search-mcp', requireAuth, (req, res) => {
    res.json({
      config: searchMcpConfig.getPublicConfig(),
      configCorrupted: searchMcpConfig.isConfigCorrupted(),
    });
  });

  // 草稿测试：握手 + 工具发现 + 固定公开查询试搜；不修改已保存配置。
  router.post('/search-mcp/test', requireAuth, async (req, res) => {
    const draft = resolveDraft(req.body || {});
    if (!draft.url) return res.status(400).json({ error: 'MCP 服务地址不能为空' });
    if (!draft.authMode) return res.status(400).json({ error: '认证方式只能是无需认证或 Bearer Token' });
    if (draft.authMode === 'bearer' && !draft.token) {
      return res.status(400).json({ error: 'Bearer Token 不能为空' });
    }

    const result = await searchMcpClient.testConnection({
      name: draft.name,
      url: draft.url,
      token: draft.token,
    });
    if (result.ok) {
      searchMcpConfig.markVerified(draft, result);
    }
    auditAction(req, 'search_mcp.test', {
      target: 'search_mcp',
      reason: 'connection_test',
      detail: {
        ok: result.ok === true,
        search: Boolean(result.capabilities && result.capabilities.search),
        fetch: Boolean(result.capabilities && result.capabilities.fetch),
        error: result.error ? result.error.code : null,
      },
    });
    res.json(result);
  });

  // 新增或编辑：只有与最近一次测试通过的组合一致才设为使用中；否则保存但未使用。
  router.put('/search-mcp', requireAuth, (req, res) => {
    const body = req.body || {};
    const draft = resolveDraft(body);
    const saved = searchMcpConfig.saveConfig({
      id: draft.id || undefined,
      name: draft.name,
      url: draft.url,
      authMode: draft.authMode,
      token: draft.token,
      enable: body.enable !== false,
    });
    if (saved.error) {
      const status = saved.error === 'config_corrupted' ? 409 : 400;
      return res.status(status).json(saved);
    }
    const source = refresh();
    auditAction(req, 'search_mcp.save', {
      target: 'search_mcp',
      reason: 'configuration_changed',
      detail: {
        serviceId: saved.service ? saved.service.id : null,
        enabled: Boolean(saved.service && saved.service.enabled),
        services: saved.config.services.length,
        source,
      },
    });
    res.json({ ...saved, source });
  });

  // 切换使用中：同一时间只有一个服务在用；停用立即注销 web 工具。
  router.patch('/search-mcp/enabled', requireAuth, (req, res) => {
    const body = req.body || {};
    const enabled = Boolean(body.enabled);
    const requestedId = typeof body.id === 'string' ? body.id : '';
    let targetId = requestedId;
    if (enabled && !targetId) {
      const services = searchMcpConfig.getPublicConfig().services;
      if (services.length !== 1) return res.status(400).json({ error: '请指定要启用的搜索服务' });
      targetId = services[0].id;
    }
    if (!enabled) {
      // 停用一个本来就没在用的服务：状态不变，直接回当前配置。
      const activeId = searchMcpConfig.getPublicConfig().activeId;
      if (requestedId && requestedId !== activeId) {
        return res.json({ ok: true, config: searchMcpConfig.getPublicConfig() });
      }
      targetId = '';
    }
    const result = enabled
      ? searchMcpConfig.setActive(targetId)
      : searchMcpConfig.setActive(null);
    if (result.error) {
      const status = result.error === 'config_corrupted' ? 409 : 400;
      return res.status(status).json(result);
    }
    const source = refresh();
    auditAction(req, 'search_mcp.enabled', {
      target: 'search_mcp',
      reason: 'configuration_changed',
      detail: { enabled, serviceId: targetId || null, source },
    });
    res.json({ ...result, source });
  });

  // 删除一个搜索服务；正在使用的会被同时停用。
  router.delete('/search-mcp/:id', requireAuth, (req, res) => {
    const id = typeof req.params.id === 'string' ? req.params.id : '';
    const result = searchMcpConfig.removeService(id);
    if (result.error) {
      const status = result.error === 'config_corrupted' ? 409 : (result.error === '搜索服务不存在' ? 404 : 400);
      return res.status(status).json(result);
    }
    const source = refresh();
    auditAction(req, 'search_mcp.remove', {
      target: 'search_mcp',
      reason: 'configuration_changed',
      detail: { serviceId: id, services: result.config.services.length, source },
    });
    res.json({ ...result, source });
  });

  return router;
}

module.exports = { createSearchMcpRouter };
