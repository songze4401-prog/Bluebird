/* global module, Buffer, globalThis */
/**
 * 阶段 6B+1：PDF 页面服务（按页光栅化 + 按页文本）。
 *
 * 依赖评估（任务书 §2）：
 *   - pdfjs-dist 负责解析/文本/页面渲染指令，但**不自带光栅化后端**；
 *   - 光栅化用 @napi-rs/canvas（MIT，预编译原生模块，无需系统安装）；
 *   - 两者都不联网、不调用外部进程。
 *
 * 像素预算：宽度只能取允许档位（默认 960 / 1600），且单页总像素不超过上限，
 * 防止极端页面比例把内存打满。
 */
const { previewError } = require('./engine');

const ALLOWED_WIDTHS = Object.freeze([960, 1600]);
const DEFAULT_MAX_PIXELS = 6000000;
const MAX_TEXT_ITEMS = 5000;

let pdfjsPromise = null;

function ensureCanvasGlobals() {
  if (globalThis.DOMMatrix && globalThis.ImageData && globalThis.Path2D) return;
  const canvas = require('@napi-rs/canvas');
  globalThis.DOMMatrix = globalThis.DOMMatrix || canvas.DOMMatrix;
  globalThis.ImageData = globalThis.ImageData || canvas.ImageData;
  globalThis.Path2D = globalThis.Path2D || canvas.Path2D;
}

async function loadPdfjs() {
  if (!pdfjsPromise) {
    ensureCanvasGlobals();
    pdfjsPromise = import('pdfjs-dist/legacy/build/pdf.mjs');
  }
  return pdfjsPromise;
}

function embeddedFonts(buffer) {
  const raw = Buffer.isBuffer(buffer) ? buffer.toString('latin1') : String(buffer || '');
  const names = new Set();
  const re = /\/BaseFont\s*\/([A-Za-z0-9+\-_,]+)/g;
  let match = re.exec(raw);
  while (match) {
    const name = match[1].replace(/^[A-Z]{6}\+/, '');
    if (name) names.add(name);
    match = re.exec(raw);
  }
  return Array.from(names);
}

/** 校验 PNG 签名并读取 IHDR 宽高（不解码整图，只验证容器头）。 */
function decodePng(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 24) return null;
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!buffer.subarray(0, 8).equals(sig)) return null;
  if (buffer.toString('latin1', 12, 16) !== 'IHDR') return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

/**
 * 打开 PDF（内存字节），返回 { doc, pageCount, pages, fonts }。
 * pages: [{ page, widthPt, heightPt }]（PDF 点，1/72 英寸）。
 */
async function openPdf(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw previewError('office_preview_layout_failed', 'PDF 字节为空');
  }
  const pdfjs = await loadPdfjs();
  const task = pdfjs.getDocument({
    data: new Uint8Array(buffer),
    disableFontFace: true,
    useSystemFonts: false,
    isEvalSupported: false,
    verbosity: 0,
  });
  let doc;
  try {
    doc = await task.promise;
  } catch (error) {
    throw previewError('office_preview_layout_failed', 'PDF 无法解析', {
      reason: (error && error.message) || 'parse_failed',
    });
  }
  const pages = [];
  for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber += 1) {
    const page = await doc.getPage(pageNumber);
    const viewport = page.getViewport({ scale: 1 });
    pages.push({
      page: pageNumber,
      widthPt: Math.round(viewport.width * 100) / 100,
      heightPt: Math.round(viewport.height * 100) / 100,
    });
  }
  return {
    doc,
    pageCount: doc.numPages,
    pages,
    fonts: embeddedFonts(buffer),
  };
}

function assertPageNumber(doc, page) {
  const value = Number(page);
  if (!Number.isInteger(value) || value < 1 || value > doc.numPages) {
    throw previewError('office_preview_page_invalid', '页码无效', {
      page: value,
      pageCount: doc.numPages,
    });
  }
  return value;
}

function assertWidth(width, { maxPixels = DEFAULT_MAX_PIXELS } = {}) {
  const value = Number(width);
  if (!Number.isInteger(value) || !ALLOWED_WIDTHS.includes(value)) {
    throw previewError('office_preview_width_invalid', '预览宽度只支持 960 或 1600', {
      width: value,
      allowed: ALLOWED_WIDTHS.slice(),
    });
  }
  return value;
}

async function renderPagePng(doc, page, width, { maxPixels = DEFAULT_MAX_PIXELS } = {}) {
  const pageNumber = assertPageNumber(doc, page);
  const targetWidth = assertWidth(width, { maxPixels });
  const { createCanvas } = require('@napi-rs/canvas');
  const pdfPage = await doc.getPage(pageNumber);
  const base = pdfPage.getViewport({ scale: 1 });
  const scale = targetWidth / base.width;
  const viewport = pdfPage.getViewport({ scale });
  const pixelWidth = Math.max(1, Math.round(viewport.width));
  const pixelHeight = Math.max(1, Math.round(viewport.height));
  if (pixelWidth * pixelHeight > maxPixels) {
    throw previewError('office_preview_budget_exceeded', '单页像素超过上限', {
      page: pageNumber,
      width: pixelWidth,
      height: pixelHeight,
      maxPixels,
    });
  }
  const canvas = createCanvas(pixelWidth, pixelHeight);
  const context = canvas.getContext('2d');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, pixelWidth, pixelHeight);
  await pdfPage.render({
    canvasContext: context,
    viewport,
    canvasFactory: {
      create: (w, h) => {
        const created = createCanvas(w, h);
        return { canvas: created, context: created.getContext('2d') };
      },
      reset: () => {},
      destroy: () => {},
    },
  }).promise;
  const buffer = canvas.toBuffer('image/png');
  const decoded = decodePng(buffer);
  if (!decoded || decoded.width !== pixelWidth || decoded.height !== pixelHeight) {
    throw previewError('office_preview_render_failed', 'PNG 编码校验失败', { page: pageNumber });
  }
  return {
    page: pageNumber,
    width: pixelWidth,
    height: pixelHeight,
    mime: 'image/png',
    buffer,
  };
}

async function extractPageText(doc, page) {
  const pageNumber = assertPageNumber(doc, page);
  const pdfPage = await doc.getPage(pageNumber);
  const content = await pdfPage.getTextContent();
  const items = Array.isArray(content.items) ? content.items : [];
  const lines = [];
  const boxes = [];
  let current = '';
  let lastY = null;
  for (const item of items) {
    if (typeof item.str !== 'string') continue;
    const y = Array.isArray(item.transform) ? item.transform[5] : null;
    if (lastY !== null && y !== null && Math.abs(y - lastY) > 2 && current) {
      lines.push(current);
      current = '';
    }
    current += item.str;
    if (item.hasEOL) {
      lines.push(current);
      current = '';
    }
    if (boxes.length < MAX_TEXT_ITEMS && item.str.trim()) {
      boxes.push({
        text: item.str,
        x: Array.isArray(item.transform) ? Math.round(item.transform[4] * 100) / 100 : null,
        y: y === null ? null : Math.round(y * 100) / 100,
        width: typeof item.width === 'number' ? Math.round(item.width * 100) / 100 : null,
        height: typeof item.height === 'number' ? Math.round(item.height * 100) / 100 : null,
      });
    }
    lastY = y;
  }
  if (current) lines.push(current);
  const text = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return { page: pageNumber, text, items: boxes, truncated: boxes.length >= MAX_TEXT_ITEMS };
}

async function closePdf(doc) {
  if (!doc) return;
  try {
    if (typeof doc.destroy === 'function') await doc.destroy();
  } catch (_) {
    /* 关闭失败不影响收尾 */
  }
}

module.exports = {
  ALLOWED_WIDTHS,
  DEFAULT_MAX_PIXELS,
  loadPdfjs,
  embeddedFonts,
  decodePng,
  openPdf,
  renderPagePng,
  extractPageText,
  closePdf,
};
