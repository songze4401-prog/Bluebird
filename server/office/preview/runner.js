/* global module, Buffer */
/**
 * 阶段 6B+1：预览运行器。
 *
 * 职责：
 *   - 每实例最多 1 个重型转换（与 6A 共用 conversion-queue 原语，不新造队列）；
 *   - 排队时间计入预算；取消/超时由引擎终止进程树并清理临时目录；
 *   - 校验元数据（页数>0、逐页尺寸、引擎/字体版本）；
 *   - 按需渲染单页并做会话内缓存（缩放不重新排版 DOCX）；
 *   - 页面/宽度越界、像素超限在这里与 pdf-pages 双重拒绝。
 *
 * 不负责：HTTP、鉴权、磁盘缓存、跨会话去重（6B+2）。
 */
const { assertEngineContract, validateMeta, previewError } = require('./engine');
const { layoutDocx } = require('./docx-layout');
const { sweepStaleJobs } = require('./libreoffice');
const conversionQueue = require('../conversion-queue');

const DEFAULT_TIMEOUT_MS = 60000;
const MAX_CACHED_PAGES = 8;

function createPreviewRunner({
  engine,
  maxConcurrent = 1,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  workRoot = undefined,
  maxPixels = undefined,
  sweepOnStart = true,
  staleJobMs = 10 * 60 * 1000,
} = {}) {
  assertEngineContract(engine);
  let swept = { removed: [], scanned: 0 };
  if (sweepOnStart && workRoot) {
    // 重启残留清理：只删过期的 job-* 目录，不动正在进行的转换。
    swept = sweepStaleJobs(workRoot, { olderThanMs: staleJobMs });
  }
  const queue = conversionQueue.createConversionQueue({ max: maxConcurrent });
  const stats = {
    opened: 0,
    failed: 0,
    closed: 0,
    activeLayouts: 0,
    peakLayouts: 0,
    pagesRendered: 0,
    pagesFromCache: 0,
  };

  function createSession(handle) {
    let disposed = false;
    const pageCache = new Map();
    const meta = handle.meta;

    const assertOpen = () => {
      if (disposed) throw previewError('office_preview_render_failed', '预览会话已释放');
    };

    return {
      meta,
      get disposed() {
        return disposed;
      },
      async renderPage(page, width, { signal = null } = {}) {
        assertOpen();
        const key = `${width}:${page}`;
        if (pageCache.has(key)) {
          stats.pagesFromCache += 1;
          return pageCache.get(key);
        }
        const result = await engine.renderPage(handle, page, width, signal);
        stats.pagesRendered += 1;
        if (pageCache.size >= MAX_CACHED_PAGES) {
          const oldest = pageCache.keys().next().value;
          pageCache.delete(oldest);
        }
        pageCache.set(key, result);
        return result;
      },
      async extractPageText(page, { signal = null } = {}) {
        assertOpen();
        return engine.extractPageText(handle, page, signal);
      },
      async dispose() {
        if (disposed) return { removed: true };
        disposed = true;
        pageCache.clear();
        stats.closed += 1;
        return engine.dispose(handle);
      },
    };
  }

  async function open(bytes, { signal = null, timeoutMs: budget = timeoutMs } = {}) {
    const started = Date.now();
    const total = Math.max(1, Math.min(timeoutMs, budget));
    const release = await queue.acquire({ signal, timeoutMs: total });
    stats.activeLayouts += 1;
    stats.peakLayouts = Math.max(stats.peakLayouts, stats.activeLayouts);
    try {
      const remaining = Math.max(1, total - (Date.now() - started));
      const handle = await layoutDocx(engine, bytes, {
        signal,
        timeoutMs: remaining,
        workRoot,
        maxPixels,
      });
      validateMeta(handle.meta);
      stats.opened += 1;
      return createSession(handle);
    } catch (error) {
      stats.failed += 1;
      throw error;
    } finally {
      stats.activeLayouts -= 1;
      release();
    }
  }

  return {
    open,
    swept,
    stats() {
      return { ...stats, queue: queue.stats() };
    },
  };
}

module.exports = {
  DEFAULT_TIMEOUT_MS,
  MAX_CACHED_PAGES,
  createPreviewRunner,
};
