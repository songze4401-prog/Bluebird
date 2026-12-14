/* global module, Buffer */
/**
 * 渲染器注册表：格式 → 实现。新增格式（阶段 6 的 docx/xlsx/pdf）在这里挂载，
 * 上层（service / 工具 / 路由）不感知具体实现，只按 format 取用。
 *
 * 统一契约：`render(file, sink, signal) -> { bytes }`
 *   - file 是 spec.normalizeSpec 规范化后的单个文件；
 *   - sink 只需实现 `write(buffer)`（同步），由 blob-store 提供带预算与哈希的
 *     落盘实现，测试里可以是纯计数 sink；
 *   - signal 是可选 AbortSignal，渲染器在块边界检查并在取消时抛 office_cancelled；
 *   - 返回实际写入的字节数（与 sink 累计一致，由调用方交叉核对）。
 */
const { OfficeError } = require('../errors');
const textRenderer = require('./text');
const csvRenderer = require('./csv');

const RENDERERS = Object.freeze({
  txt: textRenderer,
  md: textRenderer,
  csv: csvRenderer,
});

function rendererFor(format) {
  const renderer = RENDERERS[format];
  if (!renderer) {
    throw new OfficeError('office_format_unsupported', '不支持的文件格式', 400, {
      format: format || null,
    });
  }
  return renderer;
}

function render(file, sink, signal) {
  return rendererFor(file.format).render(file, sink, signal);
}

/** 只计数不落盘的 sink：用于「渲染前」的精确字节预算检查。 */
function createCountingSink() {
  let bytes = 0;
  return {
    write(buffer) {
      bytes += Buffer.isBuffer(buffer) ? buffer.length : Buffer.byteLength(String(buffer), 'utf8');
    },
    get bytes() {
      return bytes;
    },
  };
}

module.exports = {
  RENDERERS,
  rendererFor,
  render,
  createCountingSink,
};
