/**
 * 云岫 Bluebird — 长文档解析（doc-parse.js）
 *
 * 按扩展名分派到各格式 extractor，产出归一化全文 + 页映射 + 目录。
 * 解析函数依赖注入：extractDocument({ buffer, ext, deps })，deps 默认懒加载
 * 真实库，单测可传假实现。解析器全部懒加载，某个库缺失只禁用对应格式。
 */
'use strict';

const { config } = require('./doc-config');
const { normalizeContent } = require('./retrieval/contract');

// 文本类扩展名：直接读 Buffer → UTF-8。与 uploads.js TEXT_EXTS 对齐。
const DOC_TEXT_EXTS = new Set([
  'txt', 'md', 'markdown', 'csv', 'tsv', 'json', 'jsonl', 'log', 'yaml', 'yml',
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'py', 'rb', 'go', 'java', 'kt', 'rs',
  'c', 'h', 'cpp', 'hpp', 'cs', 'php', 'swift', 'sh', 'bash', 'zsh', 'sql',
  'html', 'htm', 'css', 'scss', 'less', 'xml', 'svg', 'ini', 'conf', 'toml',
  'env', 'properties', 'diff', 'patch',
]);

const PDF_EXTS = new Set(['pdf']);
const DOCX_EXTS = new Set(['docx']);
const XLSX_EXTS = new Set(['xlsx', 'xls']);

const ERROR_MESSAGES = {
  doc_unsupported_format: '不支持的文档格式',
  doc_too_large: '文档超过大小上限',
  doc_no_text: '扫描版 PDF 暂不支持 OCR',
  doc_password_protected: 'PDF 已加密，需要密码',
  doc_corrupt: '文档已损坏，无法解析',
  doc_parse_timeout: '文档解析超时',
  doc_empty: '文档内容为空',
  doc_binary_mismatch: '文件扩展名与实际内容不符（疑似二进制）',
  doc_library_full: '文档库已满，请先删除旧文档',
};

function fail(errorCode) {
  return { ok: false, errorCode, error: ERROR_MESSAGES[errorCode] || errorCode };
}

function formatForExt(ext) {
  if (PDF_EXTS.has(ext)) return 'pdf';
  if (DOCX_EXTS.has(ext) || ext === 'md' || ext === 'markdown') return 'section';
  return 'line';
}

function stripBom(text) {
  return text.replace(/^﻿/, '');
}

function hasNul(buffer) {
  for (let i = 0; i < buffer.length; i += 1) {
    if (buffer[i] === 0) return true;
  }
  return false;
}

function truncateChars(text, max) {
  if (text.length <= max) return { text, truncated: false };
  return { text: text.slice(0, max), truncated: true };
}

function buildOutlineFromMarkdown(text, maxEntries = 60) {
  const lines = text.split('\n');
  const outline = [];
  const stack = [];
  for (const line of lines) {
    const match = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (match) {
      const level = match[1].length;
      while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
      stack.push({ level, text: match[2].trim() });
      outline.push({
        level,
        title: match[2].trim().slice(0, 80),
        page: null,
        locator: `§${stack.map(item => item.text).join(' > ')}`.slice(0, 120),
      });
      if (outline.length >= maxEntries) break;
    }
  }
  return outline;
}

async function extractText(buffer, ext) {
  if (hasNul(buffer)) return fail('doc_binary_mismatch');
  const raw = stripBom(buffer.toString('utf8'));
  const text = normalizeContent(raw);
  if (!text) return fail('doc_empty');
  const { text: limited, truncated } = truncateChars(text, config.maxChars);
  const outline =
    ext === 'md' || ext === 'markdown' ? buildOutlineFromMarkdown(limited) : [];
  return {
    ok: true,
    text: limited,
    pages: 0,
    outline,
    truncated,
    format: formatForExt(ext),
  };
}

// DOCX：mammoth 转 HTML，再用极简状态机把标题转成 markdown `#` 行，
// 既产出可被 section 切块的文本，也抽出目录。
function docxHtmlToMarkdown(html) {
  let body = String(html || '');
  body = body.replace(/<(script|style|noscript|svg|template)[\s\S]*?<\/\1>/gi, ' ');
  body = body.replace(/<!--[\s\S]*?-->/g, ' ');
  body = body.replace(/<(h[1-6])[^>]*>([\s\S]*?)<\/\1>/gi, (_, tag, inner) => {
    const level = Number(tag.slice(1));
    const text = inner.replace(/<[^>]+>/g, '').trim();
    return text ? `\n${'#'.repeat(level)} ${text}\n` : '';
  });
  body = body.replace(/<(br|hr)\s*\/?>/gi, '\n');
  body = body.replace(/<\/(p|div|li|tr|blockquote|pre|section|article)>/gi, '\n');
  body = body.replace(/<[^>]+>/g, ' ');
  body = body
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ');
  return normalizeContent(body);
}

async function extractDocx(buffer, deps) {
  const mammoth = deps.mammoth || (await import('mammoth')).default || (await import('mammoth'));
  let result;
  try {
    result = await mammoth.convertToHtml({ buffer });
  } catch (error) {
    return fail('doc_corrupt');
  }
  const text = docxHtmlToMarkdown(result.value || '');
  if (!text) return fail('doc_no_text');
  const { text: limited, truncated } = truncateChars(text, config.maxChars);
  const outline = buildOutlineFromMarkdown(limited);
  return { ok: true, text: limited, pages: 0, outline, truncated, format: 'section' };
}

async function extractPdf(buffer, deps) {
  const pdfjs =
    deps.pdfjs || (await import('pdfjs-dist/legacy/build/pdf.mjs'));
  let doc;
  try {
    doc = await pdfjs.getDocument({
      data: new Uint8Array(buffer),
      isEvalSupported: false,
      useSystemFonts: false,
    }).promise;
  } catch (error) {
    const msg = String((error && error.message) || error || '');
    if (/password|encrypt|encrypted/i.test(msg)) return fail('doc_password_protected');
    return fail('doc_corrupt');
  }

  const numPages = doc.numPages;
  if (numPages > config.maxPages) {
    try { await doc.destroy(); } catch (_) { /* 忽略 */ }
    return fail('doc_too_large');
  }

  const pages = [];
  for (let i = 1; i <= numPages; i += 1) {
    let page;
    try {
      page = await doc.getPage(i);
    } catch (_) {
      continue;
    }
    const content = await page.getTextContent();
    const pageText = content.items
      .map(item => (typeof item.str === 'string' ? item.str : ''))
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    pages.push(pageText);
    try { await page.cleanup(); } catch (_) { /* 忽略 */ }
  }
  try { await doc.destroy(); } catch (_) { /* 忽略 */ }

  const fullText = pages.join('\f');
  if (!fullText.trim()) return fail('doc_no_text');

  const { text: limited, truncated } = truncateChars(fullText, config.maxChars);
  const outline = [];
  const pageLines = limited.split('\f');
  for (let i = 0; i < pageLines.length && outline.length < 60; i += 1) {
    const title = pageLines[i].split('\n')[0].trim().slice(0, 40);
    outline.push({
      level: 1,
      title,
      page: i + 1,
      locator: `p.${i + 1}`,
    });
  }
  return { ok: true, text: limited, pages: numPages, outline, truncated, format: 'pdf' };
}

async function extractXlsx(buffer, deps, ext) {
  const XLSX = deps.xlsx || (await import('xlsx')).default || (await import('xlsx'));
  let book;
  try {
    book = XLSX.read(buffer, { type: 'buffer' });
  } catch (_) {
    return fail('doc_corrupt');
  }
  const sheetNames = book.SheetNames || [];
  if (!sheetNames.length) return fail('doc_empty');
  const parts = [];
  const outline = [];
  for (const name of sheetNames) {
    const sheet = book.Sheets[name];
    if (!sheet) continue;
    const csv = XLSX.utils.sheet_to_csv(sheet);
    parts.push(`[Sheet: ${name}]\n${csv}`);
    outline.push({ level: 1, title: name, page: null, locator: `Sheet!${name}` });
    if (outline.length >= 60) break;
  }
  const text = normalizeContent(parts.join('\n\n'));
  if (!text) return fail('doc_empty');
  const { text: limited, truncated } = truncateChars(text, config.maxChars);
  return { ok: true, text: limited, pages: 0, outline, truncated, format: 'line' };
}

async function extractDocument({ buffer, ext, deps = {} } = {}) {
  if (!buffer || !Buffer.isBuffer(buffer)) return fail('doc_empty');
  const e = String(ext || '').toLowerCase().replace(/^\./, '');

  if (PDF_EXTS.has(e)) {
    return withTimeout(extractPdf(buffer, deps), 'doc_parse_timeout');
  }
  if (DOCX_EXTS.has(e)) {
    return withTimeout(extractDocx(buffer, deps), 'doc_parse_timeout');
  }
  if (XLSX_EXTS.has(e)) {
    return withTimeout(extractXlsx(buffer, deps, e), 'doc_parse_timeout');
  }
  if (DOC_TEXT_EXTS.has(e)) {
    return extractText(buffer, e);
  }
  return fail('doc_unsupported_format');
}

// 超时兜底：pdfjs 不能强杀，超时返回失败码，底层 promise 挂 catch 防未处理拒绝。
function withTimeout(promise, errorCode) {
  let timer;
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => resolve(fail(errorCode)), config.parseTimeoutMs);
  });
  const guarded = Promise.resolve(promise).catch(error => fail(errorCode === 'doc_parse_timeout' ? errorCode : (error && error.errorCode) || 'doc_corrupt'));
  return Promise.race([guarded, timeout]).finally(() => clearTimeout(timer));
}

function parserAvailable() {
  // 启动自检：文本类始终可用；二进制解析器缺失只禁用对应格式，不阻塞启动。
  return { text: true };
}

module.exports = {
  extractDocument,
  parserAvailable,
  formatForExt,
  DOC_TEXT_EXTS,
  PDF_EXTS,
  DOCX_EXTS,
  XLSX_EXTS,
  ERROR_MESSAGES,
  docxHtmlToMarkdown,
  buildOutlineFromMarkdown,
};
