/* global module, setImmediate */
/**
 * 阶段 6A：转换并发闸门。
 *
 * 目的：CPU/内存密集的渲染最多同时跑 N 个（首版每实例 2 个），其余排队。
 * 排队不是"无限等"：等待期间同时受两个条件约束——
 *   1. 调用方的 AbortSignal（任务取消、运行超时、服务关闭）；
 *   2. 剩余转换预算 timeoutMs（排队时间计入任务期限）。
 * 任一条件先到，排队者立刻以 office_cancelled / office_timeout 退出，
 * 不会留下"已经排队但还会突然开始写盘"的幽灵任务。
 *
 * 实现刻意不用 Promise.race 兜底：race 只会让等待先返回，后台工作照跑；
 * 这里的等待者被移出队列后不会再被唤醒，资源计数也不会为它加一。
 */
const spec = require('./spec');
const { OfficeError } = require('./errors');

function cancelled() {
  return new OfficeError('office_cancelled', '文件生成已取消', 409);
}

function timedOut() {
  return new OfficeError('office_timeout', '文件生成超时', 504);
}

function createConversionQueue({ max = spec.LIMITS.maxConcurrentConversions } = {}) {
  const limit = Math.max(1, Number(max) || 1);
  let active = 0;
  const waiters = [];
  const stats = { active: 0, queued: 0, peak: 0, total: 0 };

  function syncStats() {
    stats.active = active;
    stats.queued = waiters.length;
  }

  function makeRelease() {
    let released = false;
    return function release() {
      if (released) return;
      released = true;
      active -= 1;
      if (active < 0) active = 0;
      syncStats();
      // 唤醒一个排队者：先出队、再占槽，保证不会超发。
      while (active < limit && waiters.length) {
        const waiter = waiters.shift();
        if (!waiter) break;
        waiter.cleanup();
        active += 1;
        stats.total += 1;
        stats.peak = Math.max(stats.peak, active);
        syncStats();
        waiter.resolve(makeRelease());
      }
    };
  }

  function acquire({ signal = null, timeoutMs = 0 } = {}) {
    if (signal && signal.aborted) return Promise.reject(cancelled());
    if (active < limit) {
      active += 1;
      stats.total += 1;
      stats.peak = Math.max(stats.peak, active);
      syncStats();
      return Promise.resolve(makeRelease());
    }
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, cleanup: () => {} };
      let settled = false;
      let timer = null;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        remove();
        reject(cancelled());
      };
      const remove = () => {
        const index = waiters.indexOf(waiter);
        if (index >= 0) waiters.splice(index, 1);
        waiter.cleanup();
        syncStats();
      };
      waiter.cleanup = () => {
        if (timer) clearTimeout(timer);
        timer = null;
        if (signal) signal.removeEventListener('abort', onAbort);
      };
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          remove();
          reject(timedOut());
        }, timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      }
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      // 包一层：被唤醒时清理监听器，并防止重复 settle。
      const originalResolve = waiter.resolve;
      waiter.resolve = release => {
        if (settled) {
          release();
          return;
        }
        settled = true;
        originalResolve(release);
      };
      waiters.push(waiter);
      syncStats();
    });
  }

  return {
    acquire,
    stats() {
      syncStats();
      return { ...stats, limit };
    },
    /** 仅供测试：把队列恢复到初始状态（不改变已发出的 release 语义）。 */
    reset() {
      active = 0;
      waiters.length = 0;
      stats.active = 0;
      stats.queued = 0;
      stats.peak = 0;
      stats.total = 0;
    },
  };
}

module.exports = {
  createConversionQueue,
};
