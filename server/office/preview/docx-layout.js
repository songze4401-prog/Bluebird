/* global module, Buffer */
/**
 * 阶段 6B+1：DOCX 排版入口。
 *
 * 只接受「已确认原件」的字节：先做 DOCX 容器校验（必需部件/主文档结构），
 * 再交给引擎排版。损坏文件在这里就失败，不会把垃圾字节喂给转换进程。
 * 6B+2 的 PDF/PPTX 适配器在 runner 层接入，不改变引擎契约。
 */
const { verifyDocx } = require('../docx/container');
const { previewError } = require('./engine');

const SUPPORTED_FORMATS = Object.freeze(['docx']);

async function layoutDocx(engine, bytes, options = {}) {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
    throw previewError('office_preview_layout_failed', 'DOCX 字节为空');
  }
  try {
    verifyDocx(bytes);
  } catch (error) {
    throw previewError('office_preview_layout_failed', 'DOCX 容器无效，无法排版', {
      reason: (error && error.code) || 'invalid_docx',
    });
  }
  return engine.layout(bytes, { ...options, format: 'docx' });
}

module.exports = {
  SUPPORTED_FORMATS,
  layoutDocx,
};
