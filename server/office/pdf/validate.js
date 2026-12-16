/* global module, Buffer */
/**
 * 阶段 6D1：PDF 交付字节回读校验（只读，不写缓存、不发布）。
 *
 * 用仓库已有的 pdfjs-dist 解析：可解析、未加密、页数/尺寸有效、总页面面积受控；
 * 字体与任务身份不在这里判定。doc.destroy() 在所有路径上收口，失败不吞掉主错误。
 */
const { loadPdfjs, closePdf } = require('../preview/pdf-pages');
const { remainingMs } = require('../preview/engine');
const { pdfError } = require('./errors');

const PDF_HEADER = Buffer.from('%PDF-', 'ascii');
const MAX_PAGE_POINTS = 2000;
const AREA_TOLERANCE_POINTS = 2;

function assertLive(signal) {
  if (signal && signal.aborted) throw pdfError('office_pdf_cancelled', '文件生成已取消');
}

function assertBudget(deadlineAt) {
  if (remainingMs(deadlineAt) <= 0) {
    throw pdfError('office_pdf_timeout', 'PDF 校验预算已耗尽');
  }
}

/**
 * @param {Buffer} buffer 待校验 PDF 字节
 * @param {object} options
 * @param {object|null} options.expectedMeta 排版会话元数据（页数/逐页尺寸）
 * @param {number} options.maxBytes 单文件字节上限
 * @param {number} options.maxPages 页数上限
 * @param {number} options.maxTotalPixels 总页面面积上限（pt²）
 * @param {number} options.deadlineAt 绝对截止时间
 * @param {AbortSignal|null} options.signal 取消信号
 */
async function verifyPdf(buffer, options = {}) {
  const {
    expectedMeta = null,
    maxBytes = 10 * 1024 * 1024,
    maxPages = 200,
    maxTotalPixels = 12000000,
    deadlineAt = Number.POSITIVE_INFINITY,
    signal = null,
  } = options;
  assertLive(signal);
  assertBudget(deadlineAt);
  if (!Buffer.isBuffer(buffer) || buffer.length < 8 || !buffer.subarray(0, 5).equals(PDF_HEADER)) {
    throw pdfError('office_pdf_corrupt', 'PDF 文件头无效');
  }
  if (buffer.length > maxBytes) {
    throw pdfError('office_pdf_limit_exceeded', 'PDF 字节数超过上限', {
      bytes: buffer.length,
      maxBytes,
    });
  }

  const pdfjs = await loadPdfjs();
  assertLive(signal);
  assertBudget(deadlineAt);
  let task = null;
  let doc = null;
  try {
    task = pdfjs.getDocument({
      data: new Uint8Array(buffer),
      disableFontFace: true,
      useSystemFonts: false,
      isEvalSupported: false,
      verbosity: 0,
    });
    doc = await task.promise;
    assertLive(signal);
    assertBudget(deadlineAt);
    if (doc.isEncrypted === true || /\/Encrypt\b/.test(buffer.toString('latin1', 0, Math.min(buffer.length, 4096)))) {
      throw pdfError('office_pdf_corrupt', 'PDF 已加密，不能作为交付文件');
    }
    const pageCount = doc.numPages;
    if (!Number.isInteger(pageCount) || pageCount < 1 || pageCount > maxPages) {
      throw pdfError('office_pdf_limit_exceeded', 'PDF 页数无效或超过上限', {
        pageCount,
        maxPages,
      });
    }
    if (expectedMeta && Number.isInteger(expectedMeta.pageCount) && expectedMeta.pageCount !== pageCount) {
      throw pdfError('office_pdf_corrupt', 'PDF 页数与排版结果不一致', {
        pageCount,
        expectedPageCount: expectedMeta.pageCount,
      });
    }
    const pages = [];
    let totalPixels = 0;
    for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
      assertLive(signal);
      assertBudget(deadlineAt);
      const page = await doc.getPage(pageNumber);
      const viewport = page.getViewport({ scale: 1 });
      const widthPt = Math.round(viewport.width * 100) / 100;
      const heightPt = Math.round(viewport.height * 100) / 100;
      if (
        !(widthPt > 0) ||
        !(heightPt > 0) ||
        widthPt > MAX_PAGE_POINTS ||
        heightPt > MAX_PAGE_POINTS
      ) {
        throw pdfError('office_pdf_corrupt', 'PDF 页面尺寸无效', {
          page: pageNumber,
          widthPt,
          heightPt,
        });
      }
      const expectedPage = expectedMeta && Array.isArray(expectedMeta.pages)
        ? expectedMeta.pages[pageNumber - 1]
        : null;
      if (
        expectedPage &&
        (Math.abs(Number(expectedPage.widthPt) - widthPt) > AREA_TOLERANCE_POINTS ||
          Math.abs(Number(expectedPage.heightPt) - heightPt) > AREA_TOLERANCE_POINTS)
      ) {
        throw pdfError('office_pdf_corrupt', 'PDF 页面尺寸与排版结果不一致', {
          page: pageNumber,
          widthPt,
          heightPt,
        });
      }
      totalPixels += widthPt * heightPt;
      pages.push({ page: pageNumber, widthPt, heightPt });
    }
    if (totalPixels > maxTotalPixels) {
      throw pdfError('office_pdf_limit_exceeded', 'PDF 总页面面积超过上限', {
        totalPixels: Math.round(totalPixels),
        maxTotalPixels,
      });
    }
    return { pageCount, pages, bytes: buffer.length, totalPixels: Math.round(totalPixels) };
  } catch (error) {
    if (error && error.code && String(error.code).startsWith('office_pdf_')) throw error;
    throw pdfError('office_pdf_corrupt', 'PDF 无法解析', {
      reason: (error && error.name) || 'parse_failed',
    });
  } finally {
    if (doc) await closePdf(doc);
    else if (task && typeof task.destroy === 'function') {
      try {
        await task.destroy();
      } catch (_) {
        /* 解析失败时不覆盖原始错误 */
      }
    }
  }
}

module.exports = {
  PDF_HEADER,
  MAX_PAGE_POINTS,
  AREA_TOLERANCE_POINTS,
  verifyPdf,
};
