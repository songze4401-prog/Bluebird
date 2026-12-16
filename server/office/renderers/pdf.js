/* global module, Buffer */
/**
 * 阶段 6D2A：PDF 渲染器（6D1 内部引擎的交付适配）。
 *
 * 同步 verify 只做清单/长度/文件头/尾标记这类确定性检查，保持 service、
 * manifest、备份等既有同步契约不变；PDF.js 深校验必须通过 verifyDeep 显式 await，
 * 在发布前、任务提交/恢复、备份验收与恢复、下载/另存的异步路径上执行。
 */
const { normalizeDocumentSpec } = require('../document-spec');
const { isTemplate } = require('../docx/templates');
const { pdfError } = require('../pdf/errors');
const { createPdfGenerator } = require('../pdf/service');

const generator = createPdfGenerator();
const PDF_HEADER = Buffer.from('%PDF-', 'ascii');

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

/** 同步清单级校验：绝不因为 verifyDeep 是 Promise 就伪装成通过。 */
function verify(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 1024) {
    throw pdfError('office_pdf_corrupt', 'PDF 长度无效');
  }
  if (!buffer.subarray(0, 5).equals(PDF_HEADER)) {
    throw pdfError('office_pdf_corrupt', 'PDF 文件头无效');
  }
  if (buffer.length > generator.limits.maxPdfBytes) {
    throw pdfError('office_pdf_limit_exceeded', 'PDF 字节数超过上限', {
      bytes: buffer.length,
      maxBytes: generator.limits.maxPdfBytes,
    });
  }
  if (!buffer.subarray(Math.max(0, buffer.length - 2048)).includes(Buffer.from('%%EOF'))) {
    throw pdfError('office_pdf_corrupt', 'PDF 缺少结束标记');
  }
  return true;
}

/** 异步深校验：由调用方显式 await，PDF.js 解析、页数与尺寸都在这里完成。 */
async function verifyDeep(buffer, ctx = {}) {
  verify(buffer);
  return generator.verify(buffer, {
    maxBytes: ctx.maxBytes || generator.limits.maxPdfBytes,
  });
}

module.exports = {
  validate,
  renderAsync,
  verify,
  verifyDeep,
};
