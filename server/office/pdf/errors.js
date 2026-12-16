/* global module */
/**
 * 阶段 6D1：内部 PDF 生成的领域错误。
 *
 * 沿用 OfficeError 的 { code, message, status, details } 形状，但不注册生产格式、
 * 不参与 HTTP 映射。错误码按阶段区分：引擎不可用、预算、取消、损坏、超限、清理。
 */
const { OfficeError } = require('../errors');

const STATUS = Object.freeze({
  office_pdf_invalid_argument: 400,
  office_pdf_document_invalid: 400,
  office_pdf_cancelled: 409,
  office_pdf_corrupt: 409,
  office_pdf_engine_missing: 503,
  office_pdf_timeout: 504,
  office_pdf_limit_exceeded: 413,
  office_pdf_layout_failed: 500,
  office_pdf_write_failed: 500,
  office_pdf_cleanup_failed: 500,
});

function pdfError(code, message, details = null) {
  return new OfficeError(code, message, STATUS[code] || 500, details);
}

function fromWorkerError(error) {
  if (!error || typeof error !== 'object') {
    return pdfError('office_pdf_layout_failed', 'DOCX 渲染失败', {
      reason: error && error.message ? error.message : null,
    });
  }
  if (error.code === 'office_cancelled') return pdfError('office_pdf_cancelled', '文件生成已取消');
  if (error.code === 'office_timeout') return pdfError('office_pdf_timeout', 'DOCX 渲染超时');
  if (error.code === 'office_worker_oom' || error.code === 'office_document_limit_exceeded') {
    return pdfError('office_pdf_limit_exceeded', 'DOCX 渲染超出资源上限', { reason: error.code });
  }
  return pdfError('office_pdf_layout_failed', 'DOCX 渲染失败', { reason: error.code || null });
}

function fromPreviewError(error) {
  if (!error || typeof error !== 'object') {
    return pdfError('office_pdf_layout_failed', 'PDF 排版失败');
  }
  switch (error.code) {
    case 'office_preview_cancelled':
      return pdfError('office_pdf_cancelled', '文件生成已取消');
    case 'office_preview_timeout':
      return pdfError('office_pdf_timeout', 'PDF 排版超时', error.details);
    case 'office_preview_engine_missing':
    case 'office_preview_fonts_missing':
    case 'office_preview_engine_unhealthy':
      return pdfError('office_pdf_engine_missing', 'PDF 排版引擎不可用', { reason: error.code });
    case 'office_preview_kill_failed':
      return pdfError('office_pdf_cleanup_failed', '排版进程清理失败', error.details);
    case 'office_preview_budget_exceeded':
      return pdfError('office_pdf_limit_exceeded', 'PDF 排版超出预算', error.details);
    default:
      return pdfError('office_pdf_layout_failed', 'PDF 排版失败', {
        reason: error.code || null,
      });
  }
}

module.exports = {
  STATUS,
  pdfError,
  fromWorkerError,
  fromPreviewError,
};
