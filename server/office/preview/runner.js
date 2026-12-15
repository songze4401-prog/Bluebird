/* global module, Buffer, process */
/**
 * 阶段 6B+1：预览运行器（验收 P1-2 / P2-1 / P2-2 修订）。
 *
 * 职责：
 *   - 每实例最多 1 个重型转换（与 6A 共用 conversion-queue 原语，不新造队列）；
 *   - 排队时间计入预算，预算用**绝对截止时间**贯穿排队、版本探测、启动、转换；
 *   - 校验元数据（页数>0、逐页尺寸、引擎/字体版本）；校验或会话初始化失败时
 *     必须 dispose 引擎 handle（否则临时目录泄漏）；
 *   - 按需渲染单页并做会话内缓存（缩放不重新排版 DOCX）；
 *   - 页面/宽度越界、像素超限在这里与 pdf-pages 双重拒绝；
 *   - 记录 Node 侧渲染内存（rss 采样）与引擎侧进程树 RSS（来自 handle.meta）。
 *
 * 不负责：HTTP、鉴权、磁盘缓存、跨会话去重（6B+2）。
 */
const { assertEngineContract, validateMeta, previewError, remainingMs } = require('./engine');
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
    swept = sweepStaleJobs(workRoot, { olderThanMs: staleJobMs });
  }
  const queue = conversionQueue.createConversionQueue({ max: maxConcurrent });
  const stats = {
    opened: 0,
    failed: 0,
    disposed: 0,
    disposedOnInitFailure: 0,
    closed: 0,
    activeLayouts: 0,
    peakLayouts: 0,
    pagesRendered: 0,
    pagesFromCache: 0,
    reopened: 0,
    nodeRssBaselineKb: null,
    nodeRssPeakKb: null,
    nodeRenderPeakDeltaKb: null,
  };

  function noteNodeRss() {
    const rssKb = Math.round(process.memoryUsage().rss / 1024);
    if (stats.nodeRssBaselineKb === null) stats.nodeRssBaselineKb = rssKb;
    if (stats.nodeRssPeakKb === null || rssKb > stats.nodeRssPeakKb) stats.nodeRssPeakKb = rssKb;
    stats.nodeRenderPeakDeltaKb = Math.max(0, stats.nodeRssPeakKb - stats.nodeRssBaselineKb);
    return rssKb;
  }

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
        noteNodeRss();
        const key = `${width}:${page}`;
        if (pageCache.has(key)) {
          stats.pagesFromCache += 1;
          return pageCache.get(key);
        }
        const result = await engine.renderPage(handle, page, width, signal);
        noteNodeRss();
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
      /** 内部接口：导出私有 PDF 的独立副本（缓存发布先复制，再释放句柄）。 */
      exportPdf() {
        assertOpen();
        if (!Buffer.isBuffer(handle.pdfBuffer) || handle.pdfBuffer.length === 0) {
          throw previewError('office_preview_layout_failed', '排版结果缺少私有 PDF');
        }
        return Buffer.from(handle.pdfBuffer);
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
    const startedAt = Date.now();
    const total = Math.max(1, Math.min(timeoutMs, budget));
    const deadlineAt = startedAt + total;
    const release = await queue.acquire({ signal, timeoutMs: total });
    stats.activeLayouts += 1;
    stats.peakLayouts = Math.max(stats.peakLayouts, stats.activeLayouts);
    let handle = null;
    let session = null;
    try {
      if (engine.assertHealthy) engine.assertHealthy();
      // 预算已包含排队时间：排队后剩余多少就用多少，不做任何放大。
      const remaining = remainingMs(deadlineAt);
      if (remaining <= 0) {
        throw previewError('office_preview_timeout', '预览排版预算已耗尽', {
          phase: 'after_queue',
          deadlineAt,
        });
      }
      handle = await layoutDocx(engine, bytes, {
        signal,
        timeoutMs: remaining,
        deadlineAt,
        workRoot,
        maxPixels,
      });
      validateMeta(handle.meta);
      session = createSession(handle);
      stats.opened += 1;
      return session;
    } catch (error) {
      // P2-2：拿到 handle 之后的任何失败（元数据校验/会话初始化）都必须释放。
      if (handle && !session) {
        try {
          await engine.dispose(handle);
          stats.disposedOnInitFailure += 1;
        } catch (_) {
          /* 释放失败不覆盖原始错误 */
        }
      }
      stats.failed += 1;
      throw error;
    } finally {
      stats.activeLayouts -= 1;
      release();
    }
  }

  /**
   * 阶段 6B+2：从私有 PDF 重新打开一个预览会话（不启动排版进程、不占重型槽）。
   * 供磁盘缓存命中/重启后按页渲染与提取文本；句柄销毁不会删除缓存文件。
   */
  async function openFromPdf(pdfBuffer, meta, { signal = null } = {}) {
    if (signal && signal.aborted) {
      throw previewError('office_preview_cancelled', '预览已取消');
    }
    let handle = null;
    let session = null;
    try {
      handle = await engine.reopenPdf(pdfBuffer, { meta });
      if (signal && signal.aborted) {
        throw previewError('office_preview_cancelled', '预览已取消');
      }
      validateMeta(handle.meta);
      session = createSession(handle);
      stats.reopened += 1;
      return session;
    } catch (error) {
      if (handle && !session) {
        try {
          await engine.dispose(handle);
          stats.disposedOnInitFailure += 1;
        } catch (_) {
          /* 释放失败不覆盖原始错误 */
        }
      }
      throw error;
    }
  }

  return {
    open,
    openFromPdf,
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
