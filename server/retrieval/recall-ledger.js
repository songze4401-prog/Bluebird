'use strict';

/**
 * 召回有效性账本：记录本轮注入了哪些记忆，回复结束后检查这些片段是否
 * 在工具输入或回复里留下了锚点。只给“注入→被引用”的后验指标，不评价真伪。
 * 默认关闭；数据只在本机内存，最多保留 2000 条，重启即清空。
 */
const ENABLED = String(process.env.BLUEBIRD_RETRIEVAL_RECALL_LEDGER || '').trim() === '1';
const MAX_RECORDS = 2000;

const pending = new Map();
const finished = [];

function normalize(value) {
  return String(value || '').replace(/\s+/g, '').toLocaleLowerCase();
}

function record(sessionId, requestId, items = []) {
  if (!ENABLED || !Array.isArray(items) || !items.length) return;
  const entry = {
    sessionId: sessionId || null,
    requestId: requestId || null,
    at: new Date().toISOString(),
    items: items.slice(0, 20).map(item => ({
      id: String(item.id || ''),
      content: String(item.content || '').slice(0, 300),
    })).filter(item => item.content),
  };
  if (!entry.items.length) return;
  pending.set(String(requestId || sessionId || entry.at), entry);
  if (pending.size > MAX_RECORDS) {
    const oldest = pending.keys().next().value;
    pending.delete(oldest);
  }
}

function observe(sessionId, text) {
  if (!ENABLED || !text) return null;
  const keys = [...pending.keys()].filter(key => {
    const entry = pending.get(key);
    return entry && (!sessionId || !entry.sessionId || entry.sessionId === sessionId);
  });
  const haystack = normalize(text);
  let matched = 0;
  let total = 0;
  let observed = 0;

  for (const key of keys) {
    const entry = pending.get(key);
    pending.delete(key);
    observed += 1;
    for (const item of entry.items) {
      total += 1;
      // 用内容前 24 个归一化字符作锚点：足够独特，又不会被格式差异干扰。
      const anchor = normalize(item.content).slice(0, 24);
      if (anchor && haystack.includes(anchor)) matched += 1;
    }
    finished.push({ ...entry, matched: entry.items.filter(item => {
      const anchor = normalize(item.content).slice(0, 24);
      return anchor && haystack.includes(anchor);
    }).length });
  }
  if (finished.length > MAX_RECORDS) finished.splice(0, finished.length - MAX_RECORDS);
  return { observed, total, matched };
}

function stats() {
  const total = finished.reduce((sum, item) => sum + item.items.length, 0);
  const matched = finished.reduce((sum, item) => sum + (item.matched || 0), 0);
  return {
    enabled: ENABLED,
    observedTurns: finished.length,
    injectedItems: total,
    anchoredItems: matched,
    usefulRate: total ? Number((matched / total).toFixed(4)) : null,
    recent: finished.slice(-10).map(item => ({
      sessionId: item.sessionId,
      requestId: item.requestId,
      injected: item.items.length,
      matched: item.matched || 0,
      at: item.at,
    })),
  };
}

module.exports = { ENABLED, record, observe, stats };
