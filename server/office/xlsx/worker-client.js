/* global module, Buffer, process */
/**
 * 阶段 6C1：XLSX Worker 客户端（父线程）。
 *
 * 与 DOCX 保持同一调用边界与错误映射：
 *   - 只在可终止的 worker_threads 里规范化、组装与压缩；父线程独占发布权；
 *   - 取消、超时、崩溃都 terminate 并等待线程退出后才 settle，绝不返回半成品；
 *   - 迟到消息在 settled 后一律忽略；
 *   - 本模块不申请 conversion-queue 槽位：调用方（prepareBundleAsync 或测试）
 *     已在整次转换外层占槽，渲染器内部再占槽会让同一任务重复计数。
 *
 * 时间预算（架构复核 P1）：
 *   - 只有一个绝对单调截止时间（performance.now() 时基）：worker 启动、等待结果、
 *     terminate 清理都按它计算，不对短预算做「至少 500ms」之类放大；
 *   - 仅当 timeoutMs 与 deadlineAt 都省略时才使用 20000ms 默认值；显式 0/负数/
 *     NaN/Infinity/非数字立即以 office_timeout 失败，不启动 Worker；
 *   - 至少保留 CLEANUP_MARGIN_MS 清理余量：剩余预算 <= 800ms 时启动前直接超时；
 *     结果必须在 deadline - 800ms 之前到达，随后 terminate 等待退出且总耗时不得超过
 *     绝对截止时间，否则按超时拒绝（取消错误语义优先保留）。
 */
const path = require('path');
const { performance } = require('perf_hooks');
const { Worker } = require('worker_threads');
const { OfficeError } = require('../errors');

const WORKER_PATH = path.join(__dirname, 'worker.js');
const CLEANUP_MARGIN_MS = 800;
const DEFAULT_TIMEOUT_MS = 20000;
const MEMORY_LIMIT_MB = 192;
const TEST_HOOKS = String(process.env.BLUEBIRD_OFFICE_WORKER_TEST_HOOKS || '').trim() === '1';

function cancelled() {
  return new OfficeError('office_cancelled', '文件生成已取消', 409);
}

function timedOut() {
  return new OfficeError('office_timeout', '工作簿渲染超时', 504);
}

function workerFailed(message, details = null) {
  return new OfficeError('office_worker_failed', message || '工作簿渲染进程异常退出', 500, details);
}

function statusFor(code, reported) {
  if (Number.isInteger(reported) && reported >= 400 && reported <= 599) return reported;
  if (code === 'office_timeout') return 504;
  if (code === 'office_cancelled') return 409;
  if (code === 'office_limit_exceeded' || code === 'office_workbook_limit_exceeded') return 413;
  if (code === 'office_workbook_invalid') return 400;
  return 500;
}

function resolveDeadline(deadlineAt, timeoutMs) {
  if (deadlineAt !== undefined) {
    if (typeof deadlineAt !== 'number' || !Number.isFinite(deadlineAt)) throw timedOut();
    return deadlineAt;
  }
  if (timeoutMs === undefined) return performance.now() + DEFAULT_TIMEOUT_MS;
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw timedOut();
  }
  return performance.now() + timeoutMs;
}

/**
 * 在可终止的 Worker 里渲染 XLSX。
 *
 * @param {{workbook: object, timeoutMs?: number, deadlineAt?: number,
 *          signal?: AbortSignal|null, test?: object|null}} options
 *   timeoutMs 为相对毫秒预算；deadlineAt 为 performance.now() 时基的绝对截止时间
 *   （两者同时给出时以 deadlineAt 为准）。任意显式非正/非法预算在启动前失败。
 * @returns {Promise<Buffer>}
 */
function renderXlsxInWorker({ workbook, timeoutMs, deadlineAt, signal = null, test = null } = {}) {
  if (signal && signal.aborted) return Promise.reject(cancelled());
  let deadline;
  try {
    deadline = resolveDeadline(deadlineAt, timeoutMs);
  } catch (error) {
    return Promise.reject(error);
  }
  const startedAt = performance.now();
  const workDeadline = deadline - CLEANUP_MARGIN_MS;
  // 清理余量不够（含显式 0/负数/1ms/正好 800ms）直接失败，绝不启动 Worker。
  if (!(workDeadline > startedAt)) return Promise.reject(timedOut());

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    let worker = null;

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const finish = async (error, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (worker) {
        try {
          // 等待线程真正退出：队列槽在 terminate 完成后才释放。
          await worker.terminate();
        } catch (_) {
          /* 已经退出或无法终止时继续收口 */
        }
      }
      // 成功路径也受同一个绝对截止时间约束（清理耗时计入总预算）。
      if (!error && performance.now() > deadline) error = timedOut();
      if (error) reject(error);
      else resolve(value);
    };

    const onAbort = () => {
      finish(cancelled());
    };

    try {
      worker = new Worker(WORKER_PATH, {
        resourceLimits: {
          maxOldGenerationSizeMb: MEMORY_LIMIT_MB,
          maxYoungGenerationSizeMb: 32,
        },
      });
    } catch (error) {
      reject(workerFailed('工作簿渲染进程启动失败', { reason: (error && error.message) || null }));
      return;
    }

    worker.once('message', message => {
      if (settled) return;
      // 结果接收也必须落在工作窗口内（留足清理余量后的绝对截止时间）。
      if (performance.now() >= workDeadline) {
        finish(timedOut());
        return;
      }
      if (signal && signal.aborted) {
        finish(cancelled());
        return;
      }
      if (message && message.ok === true && message.bytes) {
        finish(null, Buffer.from(message.bytes));
        return;
      }
      const code = (message && message.code) || 'office_render_failed';
      const detail = (message && message.message) || '工作簿渲染失败';
      finish(
        new OfficeError(code, detail, statusFor(code, message && message.status), message && message.details)
      );
    });
    worker.once('error', error => {
      if (settled) return;
      const code = error && error.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'office_worker_oom' : null;
      finish(
        code
          ? new OfficeError(code, '工作簿渲染进程内存超限', 413)
          : workerFailed('工作簿渲染进程异常退出', { reason: (error && error.code) || null })
      );
    });
    worker.once('exit', code => {
      if (settled) return;
      finish(workerFailed('工作簿渲染进程提前退出', { exitCode: code }));
    });

    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    // 不做任何下限放大：计算到「绝对截止时间 - 清理余量」的精确剩余时间。
    const workDelay = Math.max(0, workDeadline - performance.now());
    timer = setTimeout(() => {
      finish(timedOut());
    }, workDelay);
    if (typeof timer.unref === 'function') timer.unref();

    try {
      worker.postMessage({
        workbook,
        test: TEST_HOOKS && test && typeof test === 'object' ? test : null,
      });
    } catch (error) {
      finish(workerFailed('工作簿渲染任务下发失败', { reason: (error && error.message) || null }));
    }
  });
}

module.exports = {
  WORKER_PATH,
  CLEANUP_MARGIN_MS,
  DEFAULT_TIMEOUT_MS,
  MEMORY_LIMIT_MB,
  TEST_HOOKS,
  timedOut,
  renderXlsxInWorker,
};
