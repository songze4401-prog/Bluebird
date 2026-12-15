/* global module */
/**
 * 阶段 6B+1：文档分页预览引擎契约。
 *
 * 引擎只消费「已授权的原件字节」，返回不透明的 handle 与分页能力；
 * 访问校验、缓存、开关、HTTP 都在 6B+2，不在这一层。
 *
 * 契约（全部异步）：
 *   probe()                              → { available, engine, version, fonts, reason? }
 *   layout(bytes, options)               → handle（meta: pageCount/pages/engineVersion/fontVersion）
 *   renderPage(handle, page, width, signal) → { buffer(PNG), width, height, page, mime }
 *   extractPageText(handle, page, signal)   → { page, text, items }
 *   dispose(handle)                      → 释放 PDF 文档与临时目录
 *
 * 页码一律从 1 开始；handle 只在服务内部持有，不进入 API/日志/任务清单。
 */
const { OfficeError } = require('../errors');

const STATUS = Object.freeze({
  office_preview_engine_missing: 503,
  office_preview_layout_failed: 500,
  office_preview_timeout: 504,
  office_preview_cancelled: 409,
  office_preview_page_invalid: 400,
  office_preview_width_invalid: 400,
  office_preview_budget_exceeded: 413,
  office_preview_render_failed: 500,
  office_preview_text_failed: 500,
  office_preview_unsupported: 415,
  office_preview_fonts_missing: 503,
  office_preview_kill_failed: 500,
  office_preview_engine_unhealthy: 503,
  // 阶段 6B+2：服务契约（分页预览服务）。
  office_preview_disabled: 409,
  office_preview_not_ready: 409,
  office_preview_version_invalid: 400,
  office_preview_version_stale: 409,
  office_preview_search_invalid: 400,
  office_preview_search_cursor_invalid: 400,
  office_preview_search_unavailable: 409,
  office_preview_cache_full: 507,
});

function previewError(code, message, details = null) {
  return new OfficeError(code, message, STATUS[code] || 500, details);
}

const CONTRACT_METHODS = Object.freeze([
  'probe',
  'layout',
  'renderPage',
  'extractPageText',
  'dispose',
  // 阶段 6B+2：从私有 PDF 重新打开（不启动排版进程、不读写临时目录）。
  'reopenPdf',
]);

/**
 * 绝对截止时间预算：排队、版本探测、启动、转换共用同一 deadlineAt。
 * 返回剩余毫秒；已耗尽返回 0（调用方必须立即失败，不得把预算放大）。
 */
function remainingMs(deadlineAt, now = Date.now()) {
  if (!Number.isFinite(deadlineAt)) return Number.POSITIVE_INFINITY;
  return Math.max(0, deadlineAt - now);
}

function assertEngineContract(engine) {
  if (!engine || typeof engine !== 'object') {
    throw new TypeError('预览引擎必须是对象');
  }
  for (const method of CONTRACT_METHODS) {
    if (typeof engine[method] !== 'function') {
      throw new TypeError(`预览引擎缺少 ${method}()`);
    }
  }
  return engine;
}

/** 元数据合法性：页数 > 0、逐页宽高有效、版本字段存在。 */
function validateMeta(meta) {
  if (!meta || typeof meta !== 'object') {
    throw previewError('office_preview_layout_failed', '排版结果缺少元数据');
  }
  if (!Number.isInteger(meta.pageCount) || meta.pageCount <= 0) {
    throw previewError('office_preview_layout_failed', '排版结果页数无效', {
      pageCount: meta.pageCount,
    });
  }
  if (!Array.isArray(meta.pages) || meta.pages.length !== meta.pageCount) {
    throw previewError('office_preview_layout_failed', '逐页尺寸数量与页数不一致', {
      pageCount: meta.pageCount,
      pages: Array.isArray(meta.pages) ? meta.pages.length : null,
    });
  }
  for (const page of meta.pages) {
    if (
      !page ||
      !Number.isInteger(page.page) ||
      page.page < 1 ||
      !(page.widthPt > 0) ||
      !(page.heightPt > 0)
    ) {
      throw previewError('office_preview_layout_failed', '逐页尺寸无效', { page: page && page.page });
    }
  }
  if (!meta.engineVersion) {
    throw previewError('office_preview_layout_failed', '排版结果缺少引擎版本');
  }
  if (!meta.fontVersion) {
    throw previewError('office_preview_layout_failed', '排版结果缺少字体版本');
  }
  return meta;
}

module.exports = {
  STATUS,
  CONTRACT_METHODS,
  previewError,
  remainingMs,
  assertEngineContract,
  validateMeta,
};
