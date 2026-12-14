/* global module, Buffer */
/**
 * 阶段 6B：DOCX 渲染器（父线程侧）。
 *
 * 真正的排版在 Worker 里完成（docx 库只在 worker.js 加载）；这里只负责
 * 参数校验、调用可终止的 Worker、把字节写进 sink 并做容器回读校验。
 */
const { OfficeError } = require('../errors');
const { renderDocxInWorker } = require('../docx/worker-client');
const { verifyDocx } = require('../docx/container');
const { isTemplate } = require('../docx/templates');

const CHUNK_BYTES = 64 * 1024;
const DEFAULT_BUDGET_MS = 20000;

function assertLive(signal) {
  if (signal && signal.aborted) {
    throw new OfficeError('office_cancelled', '文件生成已取消', 409);
  }
}

/** 归一化后的 docx 文件必须带 DocumentSpec 与合法模板。 */
function validate(file) {
  if (!file || !file.document || typeof file.document !== 'object') {
    throw new OfficeError('office_document_invalid', '缺少文档内容（document）', 400);
  }
  if (!isTemplate(file.template)) {
    throw new OfficeError('office_template_invalid', '不支持的文档模板', 400, {
      template: file.template || null,
    });
  }
  return true;
}

async function renderAsync(file, sink, ctx = {}) {
  const signal = ctx.signal || null;
  const remaining =
    Number.isFinite(ctx.remainingMs) && ctx.remainingMs > 0 ? ctx.remainingMs : DEFAULT_BUDGET_MS;
  const buffer = await renderDocxInWorker({
    document: file.document,
    template: file.template,
    timeoutMs: remaining,
    signal,
    test: file.workerTest || null,
  });
  assertLive(signal);
  let written = 0;
  for (let offset = 0; offset < buffer.length; offset += CHUNK_BYTES) {
    assertLive(signal);
    sink.write(buffer.subarray(offset, offset + CHUNK_BYTES));
    written += Math.min(CHUNK_BYTES, buffer.length - offset);
    await new Promise(resolve => setImmediate(resolve));
  }
  return { bytes: written };
}

/** 回读校验：必需部件 + 主文档结构 + 正文非空，绝不只看 ZIP 头。 */
function verify(buffer) {
  verifyDocx(buffer);
  return true;
}

module.exports = {
  CHUNK_BYTES,
  DEFAULT_BUDGET_MS,
  validate,
  renderAsync,
  verify,
};
