/* global module, Buffer, process */
/**
 * 阶段 6C2：工作簿解析 Worker 客户端。
 *
 * 与生成 Worker 相同的终止/清理契约：取消、超时、崩溃都 terminate 并等待线程退出；
 * 迟到消息忽略；不申请转换队列槽（调用方是工作簿预览服务的独立 1 并发闸门）。
 */
const path = require('path');
const { performance } = require('perf_hooks');
const { Worker } = require('worker_threads');
const { OfficeError } = require('../errors');

const WORKER_PATH = path.join(__dirname, 'workbook-worker.js');
const DEFAULT_TIMEOUT_MS = 15000;
const CLEANUP_MARGIN_MS = 300;
const MEMORY_LIMIT_MB = 192;
const TEST_HOOKS = String(process.env.BLUEBIRD_OFFICE_WORKER_TEST_HOOKS || '').trim() === '1';

function cancelled() {
  return new OfficeError('office_cancelled', '工作簿解析已取消', 409);
}

function timedOut() {
  return new OfficeError('office_timeout', '工作簿解析超时', 504);
}

function parseFailed(message, details = null) {
  return new OfficeError('office_workbook_parse_failed', message || '工作簿解析失败', 500, details);
}

function statusFor(code, reported) {
  if (Number.isInteger(reported) && reported >= 400 && reported <= 599) return reported;
  if (code === 'office_timeout') return 504;
  if (code === 'office_cancelled') return 409;
  if (code === 'office_format_mismatch') return 409;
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
 * 在可终止 Worker 中校验并提取工作簿结构。
 * @param {{buffer: Buffer, timeoutMs?: number, deadlineAt?: number, signal?: AbortSignal|null, test?: object|null}} options
 * @returns {Promise<{extractVersion:number, sheets:object[]}>}
 */
function extractWorkbookInWorker({ buffer, timeoutMs, deadlineAt, signal = null, test = null } = {}) {
  if (signal && signal.aborted) return Promise.reject(cancelled());
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    return Promise.reject(new OfficeError('office_format_mismatch', 'XLSX 内容为空', 409));
  }
  let deadline;
  try {
    deadline = resolveDeadline(deadlineAt, timeoutMs);
  } catch (error) {
    return Promise.reject(error);
  }
  const startedAt = performance.now();
  const workDeadline = deadline - CLEANUP_MARGIN_MS;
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
          await worker.terminate();
        } catch (_) {
          /* 已退出时继续收口 */
        }
      }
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
      reject(parseFailed('工作簿解析进程启动失败', { reason: (error && error.message) || null }));
      return;
    }

    worker.once('message', message => {
      if (settled) return;
      if (performance.now() >= workDeadline) {
        finish(timedOut());
        return;
      }
      if (signal && signal.aborted) {
        finish(cancelled());
        return;
      }
      if (message && message.ok === true && message.workbook) {
        finish(null, message.workbook);
        return;
      }
      const code = (message && message.code) || 'office_render_failed';
      const detail = (message && message.message) || '工作簿解析失败';
      finish(
        new OfficeError(code, detail, statusFor(code, message && message.status), message && message.details)
      );
    });
    worker.once('error', error => {
      if (settled) return;
      const oom = error && error.code === 'ERR_WORKER_OUT_OF_MEMORY';
      finish(
        oom
          ? new OfficeError('office_worker_oom', '工作簿解析进程内存超限', 413)
          : parseFailed('工作簿解析进程异常退出', { reason: (error && error.code) || null })
      );
    });
    worker.once('exit', code => {
      if (settled) return;
      finish(parseFailed('工作簿解析进程提前退出', { exitCode: code }));
    });

    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const workDelay = Math.max(0, workDeadline - performance.now());
    timer = setTimeout(() => {
      finish(timedOut());
    }, workDelay);
    if (typeof timer.unref === 'function') timer.unref();

    try {
      // 复制独立 ArrayBuffer 并转移给 Worker，避免共享池被带走。
      const copy = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
      worker.postMessage(
        { buffer: copy, test: TEST_HOOKS && test && typeof test === 'object' ? test : null },
        [copy]
      );
    } catch (error) {
      finish(parseFailed('工作簿解析任务下发失败', { reason: (error && error.message) || null }));
    }
  });
}

module.exports = {
  WORKER_PATH,
  DEFAULT_TIMEOUT_MS,
  CLEANUP_MARGIN_MS,
  MEMORY_LIMIT_MB,
  extractWorkbookInWorker,
};
