'use strict';

// 自定义联网搜索（远程 MCP）：配置读取 / 草稿测试 / 保存启用 / 停用。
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

  /** 草稿补全：token 缺省时沿用已存 Token（仅 Bearer 模式且地址未变时）。 */
  function resolveDraft(body) {
    const current = searchMcpConfig.getPublicConfig();
    const authMode = body && body.authMode === 'bearer' ? 'bearer' : (body && body.authMode === 'none' ? 'none' : '');
    const token = typeof (body && body.token) === 'string' ? body.token.trim() : '';
    const sameTarget = Boolean(current.url) && String(body && body.url || '').trim() === current.url
      && authMode === current.authMode;
    return {
      name: typeof (body && body.name) === 'string' ? body.name.trim() : '',
      url: typeof (body && body.url) === 'string' ? body.url.trim() : '',
      authMode,
      token: authMode === 'bearer' ? (token || (sameTarget ? searchMcpConfig.getStoredToken() : '')) : '',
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

  // 保存并启用：只有与最近一次测试通过的组合一致才启用；否则保存但停用。
  router.put('/search-mcp', requireAuth, (req, res) => {
    const body = req.body || {};
    const draft = resolveDraft(body);
    const saved = searchMcpConfig.saveConfig({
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
      detail: { enabled: saved.config.enabled, source },
    });
    res.json({ ...saved, source });
  });

  // 启停：启用前重新核对验证状态；停用立即注销 web 工具。
  router.patch('/search-mcp/enabled', requireAuth, (req, res) => {
    const enabled = Boolean(req.body && req.body.enabled);
    const result = searchMcpConfig.setEnabled(enabled);
    if (result.error) {
      const status = result.error === 'config_corrupted' ? 409 : 400;
      return res.status(status).json(result);
    }
    const source = refresh();
    auditAction(req, 'search_mcp.enabled', {
      target: 'search_mcp',
      reason: 'configuration_changed',
      detail: { enabled, source },
    });
    res.json({ ...result, source });
  });

  return router;
}

module.exports = { createSearchMcpRouter };
