/* global module, Buffer, Date */
/**
 * 阶段 6D1：内部 PDF 生成服务。
 *
 * 只接受同一份合法 DocumentSpec（或本次已校验的 DOCX 字节），复用 DOCX Worker
 * 与共享排版 runner 的 exportPdf()，再由 PDF.js 回读校验后分块写入 sink。
 * 不注册生产格式、不经 HTTP、不读预览缓存、不发布临时 DOCX、不记录正文或字节。
 */
const { normalizeDocumentSpec } = require('../document-spec');
const { isTemplate } = require('../docx/templates');
const { verifyDocx } = require('../docx/container');
const {
  renderDocxInWorker,
  CLEANUP_MARGIN_MS,
  MIN_TIMEOUT_MS,
} = require('../docx/worker-client');
const { remainingMs } = require('../preview/engine');
const {
  resolveSoffice,
  resolveFontsDir,
  fontStatus,
} = require('../preview/libreoffice');
const {
  getSharedLayoutResource,
  hasSharedLayoutResource,
} = require('../preview/shared-layout');
const { pdfError, fromWorkerError, fromPreviewError } = require('./errors');
const { verifyPdf } = require('./validate');

const DEFAULT_TIMEOUT_MS = 90000;
const CHUNK_BYTES = 64 * 1024;
const MAX_DOCX_BYTES = 8 * 1024 * 1024;
const MAX_PDF_BYTES = 10 * 1024 * 1024;
const MAX_PAGES = 200;
const MAX_TOTAL_PIXELS = 12000000;

function assertLive(signal) {
  if (signal && signal.aborted) throw pdfError('office_pdf_cancelled', '文件生成已取消');
}

function assertBudget(deadlineAt) {
  if (remainingMs(deadlineAt) <= 0) {
    throw pdfError('office_pdf_timeout', 'PDF 生成预算已耗尽');
  }
}

/**
 * 统一所有预算字段：deadlineAt（绝对）/ timeoutMs（本轮总预算）/
 * remainingMs（上层传入的剩余预算）都折算成绝对截止时间，取最早的一个。
 * 显式给出的字段必须合法；只有完全省略时才使用内部默认预算。
 */
function resolveDeadline(ctx = {}) {
  const { deadlineAt, timeoutMs, remainingMs } = ctx;
  const now = Date.now();
  const candidates = [];

  if (deadlineAt !== undefined) {
    if (typeof deadlineAt !== 'number' || !Number.isFinite(deadlineAt) || deadlineAt <= 0) {
      throw pdfError('office_pdf_invalid_argument', '截止时间必须是正数', {
        field: 'deadlineAt',
        value: deadlineAt === null ? 'null' : String(deadlineAt),
      });
    }
    candidates.push(deadlineAt);
  }
  for (const [field, value] of [['timeoutMs', timeoutMs], ['remainingMs', remainingMs]]) {
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      throw pdfError('office_pdf_invalid_argument', '预算必须是正数', {
        field,
        value: value === null ? 'null' : String(value),
      });
    }
    candidates.push(now + value);
  }

  if (!candidates.length) candidates.push(now + DEFAULT_TIMEOUT_MS);
  return Math.min(...candidates);
}

function validateInput(file) {
  if (!file || typeof file !== 'object' || Array.isArray(file)) {
    throw pdfError('office_pdf_invalid_argument', 'PDF 输入必须是对象');
  }
  const hasBytes = Buffer.isBuffer(file.docxBytes) && file.docxBytes.length > 0;
  const hasDocument = file.document && typeof file.document === 'object' && !Array.isArray(file.document);
  if (hasBytes === hasDocument) {
    throw pdfError(
      'office_pdf_invalid_argument',
      '必须且只能提供 document 或本次生成的 docxBytes',
      { hasBytes, hasDocument }
    );
  }
  if (!hasBytes && !isTemplate(file.template)) {
    throw pdfError('office_pdf_document_invalid', '不支持的文档模板', {
      template: file.template || null,
    });
  }
}

function createPdfGenerator(options = {}) {
  const renderDocx = typeof options.renderDocx === 'function'
    ? options.renderDocx
    : renderDocxInWorker;
  const verifyGeneratedPdf = typeof options.verifyPdf === 'function'
    ? options.verifyPdf
    : verifyPdf;
  const maxDocxBytes =
    Number.isFinite(options.maxDocxBytes) && options.maxDocxBytes > 0
      ? options.maxDocxBytes
      : MAX_DOCX_BYTES;
  const maxPdfBytes =
    Number.isFinite(options.maxPdfBytes) && options.maxPdfBytes > 0
      ? options.maxPdfBytes
      : MAX_PDF_BYTES;
  const maxPages =
    Number.isInteger(options.maxPages) && options.maxPages > 0 ? options.maxPages : MAX_PAGES;
  const maxTotalPixels =
    Number.isFinite(options.maxTotalPixels) && options.maxTotalPixels > 0
      ? options.maxTotalPixels
      : MAX_TOTAL_PIXELS;

  function resolveRunner() {
    if (options.runner) return options.runner;
    return getSharedLayoutResource(options.layout || {}).runner;
  }

  function assertEngineAvailable() {
    // 注入的 runner 或显式设置的共享资源属于测试/调用方责任，不做进程探测。
    if (options.runner || options.engine || hasSharedLayoutResource()) return;
    const sofficePath = options.sofficePath || resolveSoffice({});
    if (!sofficePath) {
      throw pdfError('office_pdf_engine_missing', 'PDF 排版引擎不可用', { reason: 'soffice_missing' });
    }
    const fontsDir = options.fontsDir || resolveFontsDir(sofficePath, options);
    const fonts = fontStatus(fontsDir);
    if (fonts && fonts.status !== 'ok') {
      throw pdfError('office_pdf_engine_missing', 'PDF 排版字体不可用', {
        reason: 'fonts_missing',
        missing: Array.isArray(fonts.missing) ? fonts.missing : [],
      });
    }
  }

  async function obtainDocxBytes(file, deadlineAt, signal) {
    assertLive(signal);
    assertBudget(deadlineAt);
    if (Buffer.isBuffer(file.docxBytes)) {
      const bytes = file.docxBytes;
      if (bytes.length > maxDocxBytes) {
        throw pdfError('office_pdf_limit_exceeded', 'DOCX 字节数超过上限', {
          bytes: bytes.length,
          maxBytes: maxDocxBytes,
        });
      }
      try {
        verifyDocx(bytes);
      } catch (error) {
        throw pdfError('office_pdf_document_invalid', '提供的 DOCX 字节未通过容器校验', {
          reason: (error && error.code) || 'invalid_docx',
        });
      }
      return bytes;
    }

    const document = normalizeDocumentSpec(file.document);
    const remaining = remainingMs(deadlineAt);
    // 绝不让短预算被 Worker 的 MIN_TIMEOUT_MS  quietly 放大后启动新线程。
    if (remaining <= MIN_TIMEOUT_MS + CLEANUP_MARGIN_MS) {
      throw pdfError('office_pdf_timeout', 'DOCX 渲染预算不足，未启动 Worker');
    }
    let buffer;
    try {
      buffer = await renderDocx({
        document,
        template: file.template,
        timeoutMs: remaining,
        signal,
        test: file.workerTest || null,
      });
    } catch (error) {
      throw fromWorkerError(error);
    }
    assertLive(signal);
    assertBudget(deadlineAt);
    if (!Buffer.isBuffer(buffer)) {
      throw pdfError('office_pdf_layout_failed', 'DOCX 渲染未返回字节');
    }
    if (buffer.length > maxDocxBytes) {
      throw pdfError('office_pdf_limit_exceeded', 'DOCX 字节数超过上限', {
        bytes: buffer.length,
        maxBytes: maxDocxBytes,
      });
    }
    try {
      verifyDocx(buffer);
    } catch (error) {
      throw pdfError('office_pdf_document_invalid', 'DOCX 渲染结果未通过容器校验', {
        reason: (error && error.code) || 'invalid_docx',
      });
    }
    return buffer;
  }

  async function render(file, sink, ctx = {}) {
    const deadlineAt = resolveDeadline(ctx);
    const signal = ctx.signal || null;
    assertLive(signal);
    assertBudget(deadlineAt);
    validateInput(file);
    if (!sink || typeof sink.write !== 'function') {
      throw pdfError('office_pdf_invalid_argument', 'sink 必须提供 write()');
    }
    assertEngineAvailable();

    const docxBytes = await obtainDocxBytes(file, deadlineAt, signal);
    const runner = resolveRunner();
    let session = null;
    let primaryError = null;
    let output = null;
    try {
      assertLive(signal);
      assertBudget(deadlineAt);
      const layoutBudget = remainingMs(deadlineAt);
      try {
        session = await runner.open(docxBytes, { signal, timeoutMs: layoutBudget });
      } catch (error) {
        throw fromPreviewError(error);
      }
      assertLive(signal);
      assertBudget(deadlineAt);
      let pdfBuffer;
      try {
        pdfBuffer = session.exportPdf();
      } catch (error) {
        throw pdfError('office_pdf_layout_failed', '排版结果没有可导出的 PDF', {
          reason: (error && error.code) || 'export_failed',
        });
      }
      if (!Buffer.isBuffer(pdfBuffer) || pdfBuffer.length === 0) {
        throw pdfError('office_pdf_corrupt', '导出的 PDF 字节为空');
      }
      if (pdfBuffer.length > maxPdfBytes) {
        throw pdfError('office_pdf_limit_exceeded', 'PDF 字节数超过上限', {
          bytes: pdfBuffer.length,
          maxBytes: maxPdfBytes,
        });
      }
      const verified = await verifyGeneratedPdf(pdfBuffer, {
        expectedMeta: session.meta || null,
        maxBytes: maxPdfBytes,
        maxPages,
        maxTotalPixels,
        deadlineAt,
        signal,
      });
      assertLive(signal);
      assertBudget(deadlineAt);
      let written = 0;
      for (let offset = 0; offset < pdfBuffer.length; offset += CHUNK_BYTES) {
        assertLive(signal);
        assertBudget(deadlineAt);
        try {
          const result = sink.write(pdfBuffer.subarray(offset, offset + CHUNK_BYTES));
          if (result && typeof result.then === 'function') await result;
        } catch (error) {
          throw pdfError('office_pdf_write_failed', 'PDF 写入失败', {
            reason: (error && error.code) || 'write_failed',
          });
        }
        written += Math.min(CHUNK_BYTES, pdfBuffer.length - offset);
        // 同步/异步写入完成后立即复核，末块同样覆盖；已交给 sink 的字节不声明可撤销。
        assertLive(signal);
        assertBudget(deadlineAt);
      }
      output = {
        bytes: written,
        pageCount: verified.pageCount,
        // 只透传排版元数据（页数/尺寸/引擎 RSS），不含字节或正文。
        layoutMeta: session.meta || null,
        sha256: null, // 由上层 blob-store 统一计算，避免重复持有正文摘要。
      };
    } catch (error) {
      primaryError = error && error.code && String(error.code).startsWith('office_pdf_')
        ? error
        : pdfError('office_pdf_layout_failed', 'PDF 生成失败', {
            reason: (error && error.code) || (error && error.name) || null,
          });
      throw primaryError;
    } finally {
      if (session) {
        try {
          await session.dispose();
        } catch (error) {
          const cleanup = pdfError('office_pdf_cleanup_failed', 'PDF 排版会话释放失败', {
            reason: (error && error.code) || 'dispose_failed',
          });
          if (!primaryError) throw cleanup;
          if (primaryError.details && typeof primaryError.details === 'object') {
            primaryError.details.cleanup = cleanup.code;
          }
        }
      }
    }
    // 会话释放完成、成功返回之前最后复核一次：写后取消/过期不能报成功。
    assertLive(signal);
    assertBudget(deadlineAt);
    return output;
  }

  return {
    render,
    verify: verifyGeneratedPdf,
    limits: Object.freeze({ maxDocxBytes, maxPdfBytes, maxPages, maxTotalPixels }),
  };
}

const defaultGenerator = createPdfGenerator();

function renderPdf(file, sink, ctx = {}) {
  return defaultGenerator.render(file, sink, ctx);
}

function verifyPdfBytes(buffer, ctx = {}) {
  return defaultGenerator.verify(buffer, ctx);
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  CHUNK_BYTES,
  MAX_DOCX_BYTES,
  MAX_PDF_BYTES,
  MAX_PAGES,
  MAX_TOTAL_PIXELS,
  createPdfGenerator,
  renderPdf,
  verifyPdfBytes,
};
