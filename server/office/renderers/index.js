/* global module, Buffer */
/**
 * 渲染器注册表：格式 → 实现。新增格式（6B docx / 6C xlsx / 6D pdf）在这里挂载，
 * 上层（service / 工具 / 路由）不感知具体实现，只按 format 取用。
 *
 * 统一契约（阶段 6A）：
 *   - validate(file)                     归一化后的规格二次校验（入口即失败，不等到写盘）
 *   - render(file, sink, signal)          同步渲染（5A/5B 旧调用保留）
 *   - renderAsync(file, sink, ctx)        异步渲染；ctx = { signal }
 *   - verify(buffer)                      回读校验（容器/编码），下载、备份、提交前共用
 *
 * 同步与异步都只遍历一次：调用方要么用 measure+render（旧的同步两遍），
 * 要么用 prepareBundleAsync（单遍 + 实际字节计量），不存在第三条路径。
 */
const spec = require('../spec');
const { OfficeError } = require('../errors');
const textRenderer = require('./text');
const csvRenderer = require('./csv');
const docxRenderer = require('./docx');
const xlsxRenderer = require('./xlsx');
const pdfRenderer = require('./pdf');

// 测试格式只在显式开关下注册；生产进程拿不到 testbin 实现，也就生成不了。
const IMPLEMENTATIONS = Object.freeze({
  txt: textRenderer,
  md: textRenderer,
  csv: csvRenderer,
  // DOCX 始终注册：历史文件的回读校验/下载/备份不依赖生成开关。
  docx: docxRenderer,
  // XLSX 始终注册：历史文件校验/读取/备份不依赖生成开关。
  xlsx: xlsxRenderer,
  // PDF 始终注册：历史文件读取/下载/备份不依赖 BLUEBIRD_OFFICE_PDF 生成开关。
  pdf: pdfRenderer,
  ...(spec.testFormatsEnabled() ? { testbin: require('./test-binary') } : {}),
});

function rendererFor(format) {
  const renderer = IMPLEMENTATIONS[format];
  if (!renderer) {
    throw new OfficeError('office_format_unsupported', '不支持的文件格式', 400, {
      format: format || null,
    });
  }
  return renderer;
}

/** 当前真正可生成的格式 = 格式表声明可生成 ∩ 有实现，且排除测试格式。 */
function availableFormats() {
  return spec.capabilityFormats().filter(format => Boolean(IMPLEMENTATIONS[format]));
}

function validate(file) {
  return rendererFor(file.format).validate(file);
}

function render(file, sink, signal) {
  return rendererFor(file.format).render(file, sink, signal);
}

async function renderAsync(file, sink, ctx = {}) {
  const impl = rendererFor(file.format);
  if (typeof impl.renderAsync === 'function') {
    return impl.renderAsync(file, sink, ctx);
  }
  // 只有同步实现的格式：仍然只渲染一次，只是没有块间让出点。
  return impl.render(file, sink, ctx.signal || null);
}

/**
 * 回读校验：未知格式显式失败，绝不按 UTF-8 文本兜底。
 * 返回 true 表示容器/编码符合该格式的约定。
 */
function verify(format, buffer) {
  const impl = rendererFor(format);
  if (typeof impl.verify !== 'function') {
    throw new OfficeError('office_format_mismatch', '该格式没有回读校验实现', 409, { format });
  }
  return impl.verify(buffer);
}

/** 只计数不落盘的 sink：用于「渲染前」的精确字节预算检查。 */
/**
 * 异步深校验：同步实现直接返回布尔值；PDF 等异步实现由调用方显式 await。
 * 绝不在这里把 Promise 当成 true，也不改变同步 verify 的既有契约。
 */
async function verifyDeep(format, buffer, ctx = {}) {
  const impl = rendererFor(format);
  if (typeof impl.verifyDeep === 'function') return impl.verifyDeep(buffer, ctx);
  return verify(format, buffer);
}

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
  IMPLEMENTATIONS,
  availableFormats,
  rendererFor,
  validate,
  render,
  renderAsync,
  verify,
  verifyDeep,
  createCountingSink,
};
