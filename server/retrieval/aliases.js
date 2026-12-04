'use strict';

/**
 * 跨形式确定性对齐：只生成少量等价别名，不做语义扩散。
 * 目标：把 "2025-05-12"/"May 12, 2025"、"500ms"/"0.5s"、"v1.2.3"/"1.2.3"
 * 接到同一组检索词项；精确项（err_code_4012 等）原样保留，不参与合并。
 */
function pad(value) {
  return String(value).padStart(2, '0');
}

const MONTHS = Object.freeze({
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3,
  apr: 4, april: 4, may: 5, jun: 6, june: 6, jul: 7, july: 7,
  aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10,
  october: 10, nov: 11, november: 11, dec: 12, december: 12,
});

function dateAliases(text) {
  const out = [];
  const iso = /\b(\d{4})[-/](\d{1,2})[-/](\d{1,2})\b/g;
  let match = null;
  while ((match = iso.exec(text)) !== null) {
    const [, year, month, day] = match;
    out.push(`${year}-${pad(month)}-${pad(day)}`, `${year}年${Number(month)}月${Number(day)}日`);
  }
  const cn = /(\d{4})年(\d{1,2})月(\d{1,2})日/g;
  while ((match = cn.exec(text)) !== null) {
    const [, year, month, day] = match;
    out.push(`${year}-${pad(month)}-${pad(day)}`);
  }
  const en = /\b([A-Za-z]{3,9})\s+(\d{1,2}),?\s+(\d{4})\b/g;
  while ((match = en.exec(text)) !== null) {
    const month = MONTHS[match[1].toLowerCase()];
    if (!month) continue;
    out.push(`${match[3]}-${pad(month)}-${pad(match[2])}`);
  }
  return out;
}

function unitAliases(text) {
  const out = [];
  const ms = /\b(\d+(?:\.\d+)?)\s*ms\b/gi;
  let match = null;
  while ((match = ms.exec(text)) !== null) {
    const seconds = Number(match[1]) / 1000;
    out.push(`${Number(seconds.toFixed(4))}s`);
  }
  const seconds = /\b(\d+(?:\.\d+)?)\s*s\b/gi;
  while ((match = seconds.exec(text)) !== null) {
    out.push(`${Math.round(Number(match[1]) * 1000)}ms`);
  }
  return out;
}

function versionAliases(text) {
  const out = [];
  const version = /\b[vV]?(\d+\.\d+\.\d+)\b/g;
  let match = null;
  while ((match = version.exec(text)) !== null) {
    out.push(match[1], `v${match[1]}`);
  }
  return out;
}

/** 返回去重后的别名数组（最多 48 项，防止长文档把索引撑爆）。 */
function expandAliases(value) {
  const text = String(value || '');
  if (!text) return [];
  return [...new Set([
    ...dateAliases(text),
    ...unitAliases(text),
    ...versionAliases(text),
  ])].filter(Boolean).slice(0, 48);
}

module.exports = { expandAliases };
