/* global module */
/**
 * 阶段 6D1：内部 PDF 渲染器（不注册到生产格式表）。
 *
 * 形状与 docx 渲染器一致，便于 6D2 在同一条 prepareBundleAsync 链路上复用，
 * 但本轮不开放格式、不改 capabilities、不改请求指纹。
 */
const { normalizeDocumentSpec } = require('../document-spec');
const { isTemplate } = require('../docx/templates');
const { pdfError } = require('../pdf/errors');
const { createPdfGenerator } = require('../pdf/service');

const generator = createPdfGenerator();

function validate(file) {
  if (!file || typeof file !== 'object' || Array.isArray(file)) {
    throw pdfError('office_pdf_invalid_argument', 'PDF 输入必须是对象');
  }
  const hasBytes = Buffer.isBuffer(file.docxBytes) && file.docxBytes.length > 0;
  const hasDocument = file.document && typeof file.document === 'object' && !Array.isArray(file.document);
  if (hasBytes === hasDocument) {
    throw pdfError(
      'office_pdf_invalid_argument',
      '必须且只能提供 document 或本次生成的 docxBytes'
    );
  }
  if (!hasBytes) {
    normalizeDocumentSpec(file.document);
    if (!isTemplate(file.template)) {
      throw pdfError('office_pdf_document_invalid', '不支持的文档模板', {
        template: file.template || null,
      });
    }
  }
  return true;
}

async function renderAsync(file, sink, ctx = {}) {
  validate(file);
  return generator.render(file, sink, ctx);
}

function verify(buffer) {
  return generator.verify(buffer, { maxBytes: generator.limits.maxPdfBytes });
}

module.exports = {
  validate,
  renderAsync,
  verify,
};
