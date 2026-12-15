/* global module, Buffer */
/**
 * 阶段 6C1：XLSX 渲染器（父线程内部适配，尚未注册进生产格式表）。
 *
 * 对外形状对齐 DOCX 渲染器：validate / renderAsync / verify。
 *   - 真正的规范化、OOXML 组装与 ZIP 压缩都在可终止 Worker 里完成；
 *     主线程只做轻量容器核验与分块写 sink，生成库不进客户端包。
 *   - 并发边界：本模块不申请 conversion-queue；调用方在整次转换外层占槽
 *     （与 service.prepareBundleAsync 调用 DOCX 的方式一致），避免重复计槽。
 *   - 写 sink 是唯一产生输出的路径；取消/超时/崩溃直接抛错，不写半成品，
 *     格式容器校验由 verify（提交前）与独立读取库（测试/样例）复核。
 */
const spec = require('../spec');
const { OfficeError } = require('../errors');
const workbookSpec = require('../workbook-spec');
const { renderXlsxInWorker } = require('../xlsx/worker-client');
const { verifyXlsx } = require('../xlsx/container');

const CHUNK_BYTES = 64 * 1024;
const DEFAULT_BUDGET_MS = 20000;

function assertLive(signal) {
  if (signal && signal.aborted) {
    throw new OfficeError('office_cancelled', '文件生成已取消', 409);
  }
}

/** 归一化后的 xlsx 文件必须带 WorkbookSpec；这里做完整校验并定位字段路径。 */
function validate(file) {
  if (!file || !file.workbook || typeof file.workbook !== 'object' || Array.isArray(file.workbook)) {
    throw new OfficeError('office_workbook_invalid', '缺少工作簿内容（workbook）', 400, {
      path: 'workbook',
    });
  }
  workbookSpec.normalizeWorkbookSpec(file.workbook);
  return true;
}

async function renderAsync(file, sink, ctx = {}) {
  const signal = ctx.signal || null;
  const remaining =
    Number.isFinite(ctx.remainingMs) && ctx.remainingMs > 0 ? ctx.remainingMs : DEFAULT_BUDGET_MS;
  const buffer = await renderXlsxInWorker({
    workbook: file.workbook,
    timeoutMs: remaining,
    signal,
    test: file.workerTest || null,
  });
  assertLive(signal);
  // Worker 内已按 5 MiB 拦截；父线程再按当前规格上限核对一次，绝不写超限字节。
  if (buffer.length > spec.LIMITS.maxFileBytes) {
    throw new OfficeError('office_limit_exceeded', 'XLSX 文件超过单文件大小上限', 413, {
      bytes: buffer.length,
      maxBytes: spec.LIMITS.maxFileBytes,
    });
  }
  let written = 0;
  for (let offset = 0; offset < buffer.length; offset += CHUNK_BYTES) {
    assertLive(signal);
    const chunk = buffer.subarray(offset, offset + CHUNK_BYTES);
    sink.write(chunk);
    written += chunk.length;
    await new Promise(resolve => setImmediate(resolve));
  }
  return { bytes: written };
}

/** 回读校验：OOXML 关键部件、关系/数量、内容类型、公式范围与缓存值。 */
function verify(buffer) {
  verifyXlsx(buffer);
  return true;
}

module.exports = {
  CHUNK_BYTES,
  DEFAULT_BUDGET_MS,
  validate,
  renderAsync,
  verify,
};
