/**
 * 桌面内置浏览器：从 web_search / web_fetch 工具结果收集结构化出处（标题+URL）。
 *
 * 纯函数，无副作用：只收公开 http(s) 地址，去重、限量；不拼进模型正文，
 * 不作为不可信内容执行。title 来自工具结果（服务端已 neutralize），
 * 缺省用域名；URL 拒绝携带凭据。
 */
'use strict';

const MAX_SOURCES = 20;
const BLOCKED_HOSTNAMES = new Set(['localhost', 'ip6-localhost', 'ip6-loopback', 'metadata.google.internal']);
const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa'];

function ipLiteral(host) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':');
}

function isPublicHttpUrl(parsed) {
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || BLOCKED_HOSTNAMES.has(host) || BLOCKED_SUFFIXES.some(s => host.endsWith(s))) return false;
  if (ipLiteral(host)) {
    let literal = host.startsWith('::ffff:') ? host.slice(7) : host;
    try {
      // 惰性 require 避免本模块加载即拉起完整后端配置；仅字面量判断，无 DNS。
      const { isPrivateAddress } = require('../model-adapter');
      if (isPrivateAddress(literal)) return false;
    } catch (_) { return false; }
  }
  return true;
}

function extractWebSources(name, result, target) {
  if (!result || result.ok !== true || !Array.isArray(target)) return target;
  let items = [];
  if (name === 'web_search' && Array.isArray(result.results)) items = result.results;
  else if (name === 'web_fetch' && typeof result.url === 'string') {
    items = [{ title: result.title, url: result.url }];
  }
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const rawUrl = typeof item.url === 'string' ? item.url.trim() : '';
    let parsed;
    try { parsed = new URL(rawUrl); } catch (_) { continue; }
    if (!isPublicHttpUrl(parsed)) continue;
    if (target.some(entry => entry.url === parsed.href)) continue;
    const title = typeof item.title === 'string' && item.title.trim()
      ? item.title.trim().slice(0, 200)
      : parsed.hostname;
    target.push({ title, url: parsed.href });
    if (target.length >= MAX_SOURCES) break;
  }
  return target;
}

module.exports = { extractWebSources, MAX_SOURCES };
