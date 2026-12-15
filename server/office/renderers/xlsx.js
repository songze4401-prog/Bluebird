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
 *
 * 时间预算（架构复核 P1）：
 *   - 只在 ctx.remainingMs 省略（undefined）时使用 20000ms 默认值；显式 0、负数、
 *     NaN、Infinity、null、字符串等非法/非正值在启动 Worker 前以 office_timeout 失败；
 *   - 在入口把相对预算换算成 performance.now() 时基的绝对截止时间，Worker 启动、
 *     结果接收、terminate 清理与 sink 写入共用同一个 deadline，不做最小预算放大；
 *   - 剩余预算不足以覆盖 800ms 清理余量时启动前提前失败；sink 每个分块前与全部
 *     写完后都检查同一 deadline 与 AbortSignal，失败不返回成功字节数。
 */
const { performance } = require('perf_hooks');
const spec = require('../spec');
const { OfficeError } = require('../errors');
const workbookSpec = require('../workbook-spec');
const {
  renderXlsxInWorker,
  CLEANUP_MARGIN_MS,
  timedOut,
} = require('../xlsx/worker-client');
const { verifyXlsx } = require('../xlsx/container');

const CHUNK_BYTES = 64 * 1024;
const DEFAULT_BUDGET_MS = 20000;

function assertLive(signal) {
  if (signal && signal.aborted) {
    throw new OfficeError('office_cancelled', '文件生成已取消', 409);
  }
}

function resolveBudgetMs(remainingMs) {
  if (remainingMs === undefined) return DEFAULT_BUDGET_MS;
  if (typeof remainingMs !== 'number' || !Number.isFinite(remainingMs) || remainingMs <= 0) {
    throw timedOut();
  }
  return remainingMs;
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
  const options = ctx && typeof ctx === 'object' ? ctx : {};
  const signal = options.signal || null;
  // 已取消优先保持取消语义（与旧适配器一致）。
  assertLive(signal);
  const budgetMs = resolveBudgetMs(options.remainingMs);
  // 清理余量不够时启动前直接失败，不启动 Worker、不写任何字节。
  if (budgetMs <= CLEANUP_MARGIN_MS) throw timedOut();
  const deadlineAt = performance.now() + budgetMs;

  const buffer = await renderXlsxInWorker({
    workbook: file.workbook,
    deadlineAt,
    signal,
    test: file.workerTest || null,
  });
  assertLive(signal);
  // 结果接收后先对同一绝对截止时间复核：预算已耗尽时一个字节都不写。
  if (performance.now() >= deadlineAt) throw timedOut();
  // Worker 内已按 5 MiB 拦截；父线程再按当前规格上限核对一次，绝不写超限字节。
  if (buffer.length > spec.LIMITS.maxFileBytes) {
    throw new OfficeError('office_limit_exceeded', 'XLSX 文件超过单文件大小上限', 413, {
      bytes: buffer.length,
      maxBytes: spec.LIMITS.maxFileBytes,
    });
  }
  let written = 0;
  // sink 写入在单次事件循环片段中同步完成（不 await 让出），写入前后逐块检查
  // 同一绝对截止时间，避免超时/取消在写了一半后返回成功。
  for (let offset = 0; offset < buffer.length; offset += CHUNK_BYTES) {
    assertLive(signal);
    if (performance.now() >= deadlineAt) throw timedOut();
    const chunk = buffer.subarray(offset, offset + CHUNK_BYTES);
    sink.write(chunk);
    written += chunk.length;
  }
  if (performance.now() >= deadlineAt) throw timedOut();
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
  CLEANUP_MARGIN_MS,
  validate,
  renderAsync,
  verify,
};
