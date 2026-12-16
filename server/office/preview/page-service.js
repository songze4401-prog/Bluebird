/* global module, Buffer, process, setTimeout, clearTimeout */
/**
 * 阶段 6B+2：文档分页预览服务（服务端）。
 *
 * 职责：
 *   - 权限校验后的原件字节 → 私有磁盘缓存（PDF + 按页 PNG + 文本索引）；
 *   - 全服务共享 1 个重型排版槽（runner.open），按页渲染另有并发与像素预算；
 *   - 同键并发只排版一次；同页同宽去重；失败显式重试；过期回调不覆盖新版本；
 *   - 短期阅读租约：POST 202 后连接关闭不取消，状态轮询续租；租约过期取消未完成工作；
 *   - 重启后从私有缓存重新打开（reopenPdf），不启动 LibreOffice、不重新排版；
 *   - 能力开关独立于 DOCX 生成开关；GET/列表/摘要/能力查询都不触发 LibreOffice。
 *
 * 不负责：HTTP 路由与鉴权（routes/office-files.js 先 requireReadyFile 再调用本层）。
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('../../data-dir');
const { previewError } = require('./engine');
const {
  resolveSoffice,
  resolveFontsDir,
  fontStatus,
  createLibreOfficeEngine,
  rootQuarantinePath,
  recoverWorkRoot,
} = require('./libreoffice');
const { isPidAlive } = require('./process-tree');
const { createPreviewRunner } = require('./runner');
const { getSharedLayoutResource } = require('./shared-layout');
const officeSpec = require('../spec');
const { verifyPdf } = require('../pdf/validate');
const {
  CACHE_SCHEMA_VERSION,
  versionForKey,
  isVersion,
  createPreviewCache,
} = require('./cache-store');

const SUPPORTED_FORMATS = Object.freeze(['docx', 'pdf']);
const ALLOWED_WIDTHS = Object.freeze([960, 1600]);
const DEFAULT_MAX_PIXELS = 6000000;
const DEFAULT_LEASE_TTL_MS = 10000;
const DEFAULT_RETRY_AFTER_MS = 800;
const DEFAULT_RENDER_CONCURRENCY = 2;
const DEFAULT_MAX_IN_FLIGHT_PIXELS = 12000000;
const DEFAULT_LAYOUT_TIMEOUT_MS = 60000;
const DEFAULT_FAILURE_RETENTION_MS = 5 * 60 * 1000;
const SEARCH_MAX_QUERY_LENGTH = 64;
const SEARCH_SNIPPETS_PER_PAGE = 3;
const SEARCH_TOTAL_LIMIT = 20;
const SEARCH_SNIPPET_RADIUS = 32;
const CONVERSION_PARAMS = Object.freeze({
  format: 'docx',
  exporter: 'writer_pdf_Export',
  argsVersion: 1,
});
// PDF 走 6D1 校验层直接读原件：不探测/启动 LibreOffice，不依赖字体包。
const PDF_CONVERSION_PARAMS = Object.freeze({
  format: 'pdf',
  reader: 'pdfjs',
  parserVersion: officeSpec.PDF_RENDERER_VERSION,
  argsVersion: 1,
});

function isPdfFile(file) {
  return Boolean(file && file.format === 'pdf');
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function normalizeQuery(q) {
  return String(q === undefined || q === null ? '' : q).trim();
}

/** 游标绑定版本与查询（查询只存哈希，不存原文）。 */
function encodeCursor({ version, qHash, nextPage }) {
  const payload = { v: 1, version, qh: qHash, nextPage };
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodeCursor(cursor) {
  try {
    const raw = Buffer.from(String(cursor), 'base64url').toString('utf8');
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.v !== 1 ||
      typeof parsed.version !== 'string' ||
      typeof parsed.qh !== 'string' ||
      !Number.isInteger(parsed.nextPage) ||
      parsed.nextPage < 1
    ) {
      return null;
    }
    return parsed;
  } catch (_) {
    return null;
  }
}

/** 访问/错误日志脱敏：去掉查询串里的 q、cursor 等值，只保留路径与参数名。 */
function redactPreviewUrl(url) {
  const raw = String(url || '');
  const question = raw.indexOf('?');
  if (question < 0) return raw;
  const base = raw.slice(0, question);
  const params = raw
    .slice(question + 1)
    .split('&')
    .filter(Boolean)
    .map(pair => {
      const eq = pair.indexOf('=');
      const key = eq < 0 ? pair : pair.slice(0, eq);
      const decodedKey = (() => {
        try {
          return decodeURIComponent(key);
        } catch (_) {
          return key;
        }
      })();
      if (['q', 'query', 'cursor', 'token', 'authorization'].includes(decodedKey.toLowerCase())) {
        return `${key}=[redacted]`;
      }
      return pair;
    });
  return `${base}?${params.join('&')}`;
}

function createRenderLimiter({
  maxConcurrent = DEFAULT_RENDER_CONCURRENCY,
  maxPixels = DEFAULT_MAX_IN_FLIGHT_PIXELS,
} = {}) {
  const limit = Math.max(1, Number(maxConcurrent) || 1);
  const pixelLimit = Math.max(1, Number(maxPixels) || DEFAULT_MAX_IN_FLIGHT_PIXELS);
  let active = 0;
  let activePixels = 0;
  let peak = 0;
  let total = 0;
  const waiters = [];

  function makeRelease(pixels) {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      active -= 1;
      activePixels -= pixels;
      if (active < 0) active = 0;
      if (activePixels < 0) activePixels = 0;
      pump();
    };
  }

  function pump() {
    while (active < limit && waiters.length) {
      const waiter = waiters[0];
      if (active > 0 && activePixels + waiter.pixels > pixelLimit) break;
      waiters.shift();
      waiter.cleanup();
      active += 1;
      activePixels += waiter.pixels;
      peak = Math.max(peak, active);
      total += 1;
      waiter.resolve(makeRelease(waiter.pixels));
    }
  }

  function acquire(pixels, { signal = null } = {}) {
    const amount = Math.max(1, Math.round(Number(pixels) || 1));
    if (signal && signal.aborted) {
      return Promise.reject(previewError('office_preview_cancelled', '预览已取消'));
    }
    return new Promise((resolve, reject) => {
      const waiter = { pixels: amount, resolve, reject, cleanup: () => {} };
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        const index = waiters.indexOf(waiter);
        if (index >= 0) waiters.splice(index, 1);
        waiter.cleanup();
        reject(previewError('office_preview_cancelled', '预览已取消'));
      };
      waiter.cleanup = () => {
        if (signal) signal.removeEventListener('abort', onAbort);
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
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
      pump();
    });
  }

  return {
    async run(pixels, options, fn) {
      const release = await acquire(pixels, options);
      try {
        return await fn();
      } finally {
        release();
      }
    },
    stats() {
      return {
        limit,
        pixelLimit,
        active,
        activePixels,
        peak,
        queued: waiters.length,
        total,
      };
    },
  };
}

function etagMatches(ifNoneMatch, etag) {
  if (!ifNoneMatch) return false;
  const target = String(etag);
  return String(ifNoneMatch)
    .split(',')
    .map(item => item.trim())
    .some(item => item === '*' || item === target || item === `W/${target}`);
}

function createPagePreviewService(options = {}) {
  const enabled =
    options.enabled !== undefined
      ? Boolean(options.enabled)
      : String(process.env.BLUEBIRD_OFFICE_PAGE_PREVIEW || '').trim() === '1';
  const cacheDir = options.cacheDir
    ? path.resolve(options.cacheDir)
    : path.join(DATA_DIR, 'cache', 'office-preview');
  const clock = typeof options.now === 'function' ? options.now : () => Date.now();
  const cache =
    options.cache ||
    createPreviewCache({
      rootDir: cacheDir,
      maxBytes: options.cacheMaxBytes,
      ttlMs: options.cacheTtlMs,
      now: clock,
    });
  const workRoot = cache.workDir;
  const leaseTtlMs =
    Number.isFinite(options.leaseTtlMs) && options.leaseTtlMs > 0
      ? options.leaseTtlMs
      : DEFAULT_LEASE_TTL_MS;
  const retryAfterMs =
    Number.isFinite(options.retryAfterMs) && options.retryAfterMs > 0
      ? options.retryAfterMs
      : DEFAULT_RETRY_AFTER_MS;
  const layoutTimeoutMs =
    Number.isFinite(options.layoutTimeoutMs) && options.layoutTimeoutMs > 0
      ? options.layoutTimeoutMs
      : DEFAULT_LAYOUT_TIMEOUT_MS;
  const maxPixels =
    Number.isFinite(options.maxPixels) && options.maxPixels > 0
      ? options.maxPixels
      : DEFAULT_MAX_PIXELS;
  const failureRetentionMs =
    Number.isFinite(options.failureRetentionMs) && options.failureRetentionMs >= 0
      ? options.failureRetentionMs
      : DEFAULT_FAILURE_RETENTION_MS;
  const renderLimiter = createRenderLimiter({
    maxConcurrent: options.renderConcurrency || DEFAULT_RENDER_CONCURRENCY,
    maxPixels: options.maxInFlightPixels || DEFAULT_MAX_IN_FLIGHT_PIXELS,
  });

  let engine = options.engine || null;
  let runner = options.runner || null;
  let initialized = false;
  let identityMemo = null;
  let generationSeq = 0;
  const jobs = new Map();
  const pageInflight = new Map();
  // 按引擎签名共享在途 probe；成功/失败都清理，过期签名不写回。
  const identityInflight = new Map();
  // 同一缓存条目的并发校验（缓存命中 POST 不重复打开 PDF）。
  const validationInflight = new Map();
  const stats = {
    prepareRequests: 0,
    statusRequests: 0,
    pageRequests: 0,
    searchRequests: 0,
    probeCalls: 0,
    pdfVerifications: 0,
    layoutStarts: 0,
    layoutSuccess: 0,
    layoutFailed: 0,
    layoutCancelled: 0,
    leaseExpirations: 0,
    cacheHits: 0,
    cacheMisses: 0,
    pageCacheHits: 0,
    pageRenders: 0,
    pageDedup: 0,
    searchServed: 0,
  };

  function isEnabled() {
    return enabled;
  }

  function staticEngineInfo() {
    if (options.capabilitiesHint) {
      return {
        engineName: options.capabilitiesHint.engineName || 'libreoffice',
        enginePresent: options.capabilitiesHint.enginePresent !== false,
        fontsStatus: options.capabilitiesHint.fontsStatus || 'ok',
        fontsVersion: options.capabilitiesHint.fontsVersion || 'fonts',
        sofficePath: options.capabilitiesHint.sofficePath || null,
        fontsDir: options.capabilitiesHint.fontsDir || null,
      };
    }
    const sofficePath = options.sofficePath || resolveSoffice({});
    const fontsDir = options.fontsDir || resolveFontsDir(sofficePath, options);
    const fonts = fontStatus(fontsDir);
    return {
      engineName: 'libreoffice',
      enginePresent: Boolean(sofficePath),
      fontsStatus: fonts.status,
      fontsVersion: fonts.version,
      sofficePath,
      fontsDir,
    };
  }

  /** 能力声明：纯文件系统检查，不启动 LibreOffice、不写缓存。 */
  function capabilities() {
    const info = staticEngineInfo();
    const markerPresent = fs.existsSync(rootQuarantinePath(workRoot));
    let docxReason = null;
    if (!enabled) docxReason = 'office_preview_disabled';
    else if (!info.enginePresent) docxReason = 'office_preview_engine_missing';
    else if (info.fontsStatus !== 'ok') docxReason = 'office_preview_fonts_missing';
    else if (markerPresent) docxReason = 'office_preview_engine_unhealthy';
    // 6D2B：按格式声明能力。PDF 只读原件，不依赖 LO/字体，因此无 LO 时仍可读；
    // formats 只列"当前可用"格式，老客户端不会把不可分页的 DOCX 误报为可用。
    const pdfReason = enabled ? null : 'office_preview_disabled';
    const availableFormats = [];
    if (docxReason === null) availableFormats.push('docx');
    if (pdfReason === null) availableFormats.push('pdf');
    const reason = availableFormats.length ? null : docxReason;
    return {
      enabled,
      available: availableFormats.length > 0,
      formats: availableFormats,
      supportedFormats: SUPPORTED_FORMATS.slice(),
      formatsAvailability: Object.freeze({
        docx: Object.freeze({ available: docxReason === null, reason: docxReason }),
        pdf: Object.freeze({ available: pdfReason === null, reason: pdfReason }),
      }),
      pdfReader: Object.freeze({ available: pdfReason === null, reason: pdfReason }),
      search: true,
      widths: ALLOWED_WIDTHS.slice(),
      engine: {
        name: info.engineName,
        present: info.enginePresent,
        fonts: info.fontsStatus,
      },
      leaseTtlMs,
      retryAfterMs,
      reason,
    };
  }

  /**
   * 专用工作根目录重启隔离检查：不杀旧 PID、不删除未确认退出的目录。
   * 全部确认退出时清理记录目录并移除标记；存活/无法确认则抛 unhealthy。
   */
  function assertWorkRootHealthy() {
    const recovered = recoverWorkRoot(workRoot, {
      isAlive: typeof options.isAlive === 'function' ? options.isAlive : isPidAlive,
    });
    if (!recovered.healthy) {
      throw previewError('office_preview_engine_unhealthy', '上次转换进程尚未确认退出', {
        remainingPids: recovered.remainingPids || [],
        reason: recovered.corrupt ? 'marker_corrupt' : 'residual_process',
      });
    }
    return recovered;
  }

  function ensureInit() {
    if (initialized) return;
    cache.init();
    // 启动时只做过期回收（纯文件系统操作），不启动 LibreOffice。
    cache.sweepExpired();
    if (!engine && !runner) {
      // 生产默认：预览与内部 PDF 生成共用同一 runner，合计只有一个重型排版槽。
      // 这里绝不能先创建私有 engine，否则下面的 runner 分支会误判成测试注入。
      const shared = options.sharedLayout || getSharedLayoutResource({
        cacheDir,
        workRoot,
        timeoutMs: layoutTimeoutMs,
        maxPixels,
        staleJobMs: options.staleJobMs,
        sweepOnStart: options.sweepOnStart !== false,
        sofficePath: options.sofficePath,
        fontsDir: options.fontsDir,
        profileTemplateDir: options.profileTemplateDir || null,
      });
      engine = shared.engine;
      runner = shared.runner;
    } else {
      if (!engine) {
        engine = createLibreOfficeEngine({
          workRoot,
          sofficePath: options.sofficePath,
          fontsDir: options.fontsDir,
          timeoutMs: layoutTimeoutMs,
          profileTemplateDir: options.profileTemplateDir || null,
        });
      }
      if (!runner) {
        // 显式注入引擎的隔离测试沿用私有 runner，不碰生产共享槽。
        runner = createPreviewRunner({
          engine,
          maxConcurrent: 1,
          timeoutMs: layoutTimeoutMs,
          workRoot,
          maxPixels,
          staleJobMs: options.staleJobMs,
          sweepOnStart: options.sweepOnStart !== false,
        });
      }
    }
    initialized = true;
  }

  function computeSignature() {
    if (engine && typeof engine.identitySignature === 'function') {
      return engine.identitySignature();
    }
    const info = staticEngineInfo();
    if (!info.sofficePath) return `missing:${info.engineName}`;
    try {
      const stat = fs.statSync(info.sofficePath);
      return JSON.stringify({
        engine: info.engineName,
        path: info.sofficePath,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        fonts: info.fontsVersion,
      });
    } catch (_) {
      return JSON.stringify({ engine: info.engineName, path: info.sofficePath, fonts: info.fontsVersion });
    }
  }

  /** 不探测的当前引擎身份（内存或磁盘缓存），供 GET/304/搜索校验版本。 */
  function resolveIdentityCached() {
    ensureInit();
    const signature = computeSignature();
    if (identityMemo && identityMemo.signature === signature) return identityMemo;
    const stored = cache.readIdentity();
    if (
      stored &&
      stored.signature === signature &&
      stored.engine &&
      stored.engineVersion &&
      stored.fontVersion
    ) {
      identityMemo = stored;
      return stored;
    }
    return null;
  }

  function identityFor(file) {
    if (isPdfFile(file)) {
      return {
        engine: 'pdfjs',
        engineVersion: officeSpec.PDF_RENDERER_VERSION,
        fontVersion: 'pdf-embedded',
        fonts: null,
      };
    }
    return resolveIdentityCached();
  }

  async function resolveIdentity({ allowProbe = false } = {}) {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const cached = resolveIdentityCached();
      if (cached) return cached;
      if (!allowProbe) return null;
      ensureInit();
      const signature = computeSignature();
      let inflight = identityInflight.get(signature);
      if (!inflight) {
        inflight = (async () => {
          stats.probeCalls += 1;
          const info = await engine.probe();
          if (!info || !info.available) {
            const reason = (info && info.reason) || 'office_preview_engine_missing';
            if (reason === 'office_preview_timeout') {
              throw previewError('office_preview_timeout', '排版引擎探测超时', { phase: 'probe' });
            }
            if (reason === 'office_preview_engine_unhealthy') {
              throw previewError('office_preview_engine_unhealthy', '上次转换进程尚未确认退出');
            }
            throw previewError('office_preview_engine_missing', '排版引擎不可用', { reason });
          }
          const fonts = info.fonts || {};
          if (fonts.status && fonts.status !== 'ok') {
            throw previewError('office_preview_fonts_missing', '预览字体不完整', {
              missing: Array.isArray(fonts.missing) ? fonts.missing : [],
            });
          }
          return {
            signature,
            engine: info.engine || engine.name || 'libreoffice',
            engineVersion: info.version,
            fontVersion: fonts.version || info.fontVersion || 'unknown',
            fonts: {
              status: fonts.status || 'ok',
              version: fonts.version || info.fontVersion || 'unknown',
              families: Array.isArray(fonts.families)
                ? fonts.families
                    .map(item => (typeof item === 'string' ? item : item && item.family))
                    .filter(Boolean)
                : [],
              missing: Array.isArray(fonts.missing) ? fonts.missing : [],
            },
            probedAt: new Date(clock()).toISOString(),
          };
        })();
        identityInflight.set(signature, inflight);
        const cleanup = () => {
          if (identityInflight.get(signature) === inflight) identityInflight.delete(signature);
        };
        inflight.then(cleanup, cleanup);
      }
      const identity = await inflight;
      // 过期签名不得写回：探测期间引擎身份已变化时丢弃结果，按当前签名重新解析。
      if (computeSignature() !== signature) continue;
      cache.writeIdentity(identity);
      identityMemo = identity;
      return identity;
    }
    throw previewError('office_preview_layout_failed', '引擎身份变化过于频繁，请稍后重试');
  }

  function sameEntryMeta(a, b) {
    return Boolean(
      a &&
        b &&
        a.createdAt === b.createdAt &&
        a.version === b.version &&
        a.pdf &&
        b.pdf &&
        a.pdf.sha256 === b.pdf.sha256 &&
        a.pdf.bytes === b.pdf.bytes
    );
  }

  /**
   * 所有端点共用的状态判定：活动任务优先于磁盘缓存。
   * 这样 PDF 已发布但文本索引仍在进行的阶段，POST/GET/页图/搜索看到的是同一状态。
   */
  /**
   * 旧版本 PDF 分支发布缓存时漏写 format，cache-store 会按 docx 归一化。
   * 这里只按「已鉴权原件对象的 format」纠正这一条缓存的 meta；不从文件名推断，
   * 不清其它缓存。纠正失败时只失效当前 key，让下一次显式 POST 选择性重建。
   */
  function reconcileReadyFormat(key, entry, expectedFormat) {
    if (!entry || !entry.meta || !expectedFormat || entry.meta.format === expectedFormat) {
      return { ok: true, entry };
    }
    const isCurrent = () => {
      const meta = cache.readMeta(key);
      return Boolean(meta && sameEntryMeta(meta, entry.meta));
    };
    const corrected = cache.updateMeta(key, { format: expectedFormat }, { isCurrent });
    if (corrected) return { ok: true, entry: { ...entry, meta: corrected } };
    if (!isCurrent()) return { ok: false, reason: 'changed' };
    cache.invalidate(key, 'format_mismatch');
    return { ok: false, reason: 'format_mismatch' };
  }

  function inspectState(key, { verifyPdf = true, touch = false, expectedFormat = null } = {}) {
    const job = jobs.get(key);
    if (job && job.status === 'preparing') return { state: 'preparing', job };
    if (job && job.status === 'failed') return { state: 'failed', job };
    const entry = cache.getEntry(key, { verifyPdf, touch });
    if (entry.ok) {
      const reconciled = reconcileReadyFormat(key, entry, expectedFormat);
      if (reconciled.ok) return { state: 'ready', entry: reconciled.entry };
      return { state: 'missing', reason: reconciled.reason };
    }
    return { state: 'missing', reason: entry.reason || 'missing' };
  }

  /**
   * 校验已就绪缓存条目：PDF 读取、解析与 dispose 都在重型槽内完成。
   * 同一条目并发 POST 共享同一次校验，避免重复打开绕过并发上限。
   */
  function validateCachedEntry(key, expectedMeta) {
    const token = `${expectedMeta.createdAt}|${expectedMeta.pdf.sha256}`;
    const existing = validationInflight.get(key);
    if (existing && existing.token === token) return existing.promise;
    const promise = (async () => {
      try {
        return await renderLimiter.run(1, {}, async () => {
          const entry = cache.getEntry(key, { verifyPdf: true, touch: false });
          if (!entry.ok) return { ok: false, reason: entry.reason || 'missing' };
          const currentMeta = cache.readMeta(key);
          if (!currentMeta || `${currentMeta.createdAt}|${currentMeta.pdf.sha256}` !== token) {
            return { ok: false, reason: 'changed' };
          }
          const session = await runner.openFromPdf(entry.pdfBuffer, entry.meta);
          await session.dispose();
          return { ok: true };
        });
      } catch (_) {
        return { ok: false, reason: 'reopen_failed' };
      }
    })();
    validationInflight.set(key, { token, promise });
    const cleanup = () => {
      const current = validationInflight.get(key);
      if (current && current.promise === promise) validationInflight.delete(key);
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  function buildKey(sourceSha256, identity, format = 'docx') {
    const pdf = format === 'pdf';
    const payload = {
      schemaVersion: CACHE_SCHEMA_VERSION,
      format,
      sourceSha256,
      engine: identity.engine,
      engineVersion: identity.engineVersion,
      fontVersion: identity.fontVersion,
      conversionParams: pdf ? PDF_CONVERSION_PARAMS : CONVERSION_PARAMS,
      renderConfig: { widths: ALLOWED_WIDTHS.slice(), maxPixels },
    };
    return sha256Hex(JSON.stringify(payload));
  }

  function unsupportedBody(file, reason, extra = {}) {
    return {
      status: 'unsupported',
      reason,
      degraded: true,
      retryable: false,
      version: null,
      pageCount: 0,
      pages: [],
      pageRatios: [],
      searchable: false,
      widths: ALLOWED_WIDTHS.slice(),
      format: file && file.format ? file.format : null,
      ...extra,
    };
  }

  function failedBody(version, reason, extra = {}) {
    return {
      status: 'failed',
      reason,
      code: reason,
      retryable: extra.retryable !== false,
      version: version || null,
      pageCount: extra.pageCount || 0,
      pages: [],
      pageRatios: [],
      searchable: false,
      widths: ALLOWED_WIDTHS.slice(),
      ...(extra.message ? { message: extra.message } : {}),
    };
  }

  function statusBodyFromEntry(entry) {
    const meta = entry.meta;
    const pages = meta.pages.map(page => ({
      page: page.page,
      widthPt: page.widthPt,
      heightPt: page.heightPt,
      aspectRatio: Math.round((page.widthPt / page.heightPt) * 10000) / 10000,
    }));
    return {
      status: 'ready',
      version: meta.version,
      format: meta.format || 'docx',
      pageCount: meta.pageCount,
      pages,
      pageRatios: pages.map(page => page.aspectRatio),
      searchable: meta.searchable === true,
      widths: ALLOWED_WIDTHS.slice(),
      engine: { name: meta.engine, version: meta.engineVersion },
      fontVersion: meta.fontVersion,
      degraded: meta.degraded || null,
      retryAfterMs: 0,
    };
  }

  function preparingBody(job) {
    return {
      status: 'preparing',
      version: job.version,
      pageCount: job.meta ? job.meta.pageCount : null,
      pages: [],
      pageRatios: [],
      searchable: false,
      widths: ALLOWED_WIDTHS.slice(),
      retryAfterMs,
      leaseTtlMs,
    };
  }

  function clearLease(job) {
    if (job && job.leaseTimer) {
      clearTimeout(job.leaseTimer);
      job.leaseTimer = null;
    }
  }

  function scheduleJobCleanup(job) {
    if (!job || failureRetentionMs <= 0) return;
    if (job.cleanupTimer) clearTimeout(job.cleanupTimer);
    job.cleanupTimer = setTimeout(() => {
      if (jobs.get(job.key) === job && job.status === 'failed') jobs.delete(job.key);
    }, failureRetentionMs);
    if (typeof job.cleanupTimer.unref === 'function') job.cleanupTimer.unref();
  }

  function onLeaseExpired(job) {
    if (jobs.get(job.key) !== job) return;
    if (job.status !== 'preparing') return;
    // 文本索引也是未完成工作：租约过期同样取消；已发布的 PDF 缓存保留，
    // 显式重试会复用已发布副本并重新建立索引（旧回调由条目身份守卫拦截）。
    stats.leaseExpirations += 1;
    job.leaseExpired = true;
    job.status = 'failed';
    job.error = {
      code: 'office_preview_cancelled',
      message: '预览准备已取消（阅读租约过期）',
      retryable: true,
    };
    job.finishedAt = clock();
    clearLease(job);
    try {
      job.controller.abort();
    } catch (_) {
      /* ignore */
    }
    scheduleJobCleanup(job);
  }

  function renewLease(job) {
    if (!job || job.status !== 'preparing') return;
    clearLease(job);
    job.leaseExpiresAt = clock() + leaseTtlMs;
    job.leaseTimer = setTimeout(() => onLeaseExpired(job), leaseTtlMs);
    if (typeof job.leaseTimer.unref === 'function') job.leaseTimer.unref();
  }

  async function runJob(job, file, sourceSha, resumeMeta) {
    let session = null;
    let pinned = false;
    const { key, generation } = job;
    const isCurrentJob = () =>
      jobs.get(key) === job &&
      job.generation === generation &&
      job.status === 'preparing' &&
      !job.controller.signal.aborted;
    const entryStillCurrent = publishedMeta => {
      if (
        jobs.get(key) !== job ||
        job.generation !== generation ||
        job.status !== 'preparing'
      ) {
        return false;
      }
      const current = cache.readMeta(key);
      if (!current) return false;
      return sameEntryMeta(current, publishedMeta);
    };
    const failCurrentJob = (code, message) => {
      if (jobs.get(key) !== job || job.generation !== generation || job.status !== 'preparing') {
        return;
      }
      job.status = 'failed';
      job.error = { code, message, retryable: true };
      job.finishedAt = clock();
      clearLease(job);
      stats.layoutFailed += 1;
      scheduleJobCleanup(job);
    };
    try {
      if (job.controller.signal.aborted) {
        throw previewError('office_preview_cancelled', '预览已取消');
      }
      // A cancelled index may leave a usable PDF. Validate inside the shared
      // limiter and recheck ownership after awaiting before pinning the entry.
      let publishedMeta = null;
      if (resumeMeta && entryStillCurrent(resumeMeta)) {
        const validation = await validateCachedEntry(key, resumeMeta);
        if (!isCurrentJob()) throw previewError('office_preview_cancelled', '预览已取消');
        if (validation.ok && entryStillCurrent(resumeMeta)) publishedMeta = resumeMeta;
      }
      if (!publishedMeta) {
        let meta;
        let pdfCopy;
        if (isPdfFile(file)) {
          // PDF 原件就是私有副本：只读页数/尺寸，绝不让 LibreOffice 重排或探测。
          const verified = await renderLimiter.run(1, {}, async () => {
            if (!isCurrentJob()) throw previewError('office_preview_cancelled', '预览已取消');
            return verifyPdf(file.bytes, {
              signal: job.controller.signal,
              deadlineAt: clock() + layoutTimeoutMs,
            });
          });
          stats.pdfVerifications += 1;
          meta = {
            // 6D2B：显式写入格式，不能依赖 cache-store 的默认 docx。
            format: 'pdf',
            engine: 'pdfjs',
            engineVersion: officeSpec.PDF_RENDERER_VERSION,
            fontVersion: 'pdf-embedded',
            fonts: null,
            pageCount: verified.pageCount,
            pages: verified.pages,
          };
          pdfCopy = file.bytes;
        } else {
          stats.layoutStarts += 1;
          session = await runner.open(file.bytes, {
            signal: job.controller.signal,
            timeoutMs: layoutTimeoutMs,
          });
          // DOCX 分支同样显式落格式，避免未来默认值变化造成跨格式错报。
          meta = { ...session.meta, format: 'docx' };
          pdfCopy = session.exportPdf();
        }
        meta.sourceSha256 = sourceSha;
        meta.sourceBytes = file.bytes.length;
        if (!isCurrentJob()) throw previewError('office_preview_cancelled', '预览已取消');
        // 先把独立 PDF 副本发布到缓存（fsync + rename），再释放排版句柄/临时目录。
        const published = await cache.publishEntry({
          key,
          meta,
          pdfBuffer: pdfCopy,
          isCurrent: isCurrentJob,
        });
        // 发布后不再在内存保留整份 PDF；后续索引在重型槽内从缓存读取。
        pdfCopy = null;
        if (!published || published.ok !== true) {
          throw previewError('office_preview_cancelled', '预览已取消');
        }
        publishedMeta = published.meta;
      }
      job.meta = publishedMeta;
      job.published = true;
      // 索引完成前固定缓存项（回收跳过），并释放原排版句柄。
      cache.pin(key);
      pinned = true;
      if (session) await session.dispose();
      session = null;

      // 从已发布的私有 PDF 重新打开并提取文本索引；解析与提取同样受重型槽限制。
      let searchable = false;
      let degraded = null;
      try {
        const indexed = await renderLimiter.run(1, {}, async () => {
          if (!entryStillCurrent(publishedMeta)) return { skipped: true };
          const entry = cache.getEntry(key, { verifyPdf: true, touch: false });
          if (!entry.ok || !sameEntryMeta(entry.meta, publishedMeta)) return { skipped: true };
          const indexSession = await runner.openFromPdf(entry.pdfBuffer, entry.meta);
          try {
            const pages = [];
            for (let page = 1; page <= entry.meta.pageCount; page += 1) {
              if (!entryStillCurrent(publishedMeta)) return { skipped: true };
              const extracted = await indexSession.extractPageText(page);
              pages.push({
                page,
                text: String((extracted && extracted.text) || ''),
                items: Array.isArray(extracted && extracted.items)
                  ? extracted.items.slice(0, 200)
                  : [],
              });
            }
            return { pages };
          } finally {
            try {
              await indexSession.dispose();
            } catch (_) {
              /* ignore */
            }
          }
        });
        if (indexed.skipped || !entryStillCurrent(publishedMeta)) {
          // 条目已被替换/失效：过期回调不写回，也不覆盖新代次状态。
          failCurrentJob('office_preview_layout_failed', '缓存条目已失效或被替换');
          return;
        }
        const written = cache.writeTextIndex(
          key,
          { pages: indexed.pages },
          { isCurrent: () => entryStillCurrent(publishedMeta) }
        );
        if (!written.stored && written.reason === 'stale') {
          failCurrentJob('office_preview_layout_failed', '缓存条目已失效或被替换');
          return;
        }
        searchable = written.stored ? Boolean(written.searchable) : false;
        if (!written.stored) {
          degraded = written.reason === 'cache_full' ? 'office_preview_cache_full' : 'text_unavailable';
        } else if (!written.searchable) {
          degraded = 'no_text_layer';
        }
        job.meta = written.meta || job.meta;
      } catch (_) {
        if (entryStillCurrent(publishedMeta)) {
          const updated = cache.updateMeta(
            key,
            { searchable: false, degraded: 'text_unavailable' },
            { isCurrent: () => entryStillCurrent(publishedMeta) }
          );
          job.meta = updated || job.meta;
        }
        degraded = 'text_unavailable';
      }
      if (jobs.get(key) === job && job.generation === generation && job.status === 'preparing') {
        if (!entryStillCurrent(publishedMeta)) {
          failCurrentJob('office_preview_layout_failed', '缓存条目已失效或被替换');
          return;
        }
        job.searchable = searchable;
        job.degraded = degraded;
        job.status = 'ready';
        job.finishedAt = clock();
        clearLease(job);
        stats.layoutSuccess += 1;
        jobs.delete(key);
      }
    } catch (error) {
      if (jobs.get(key) === job && job.generation === generation && job.status === 'preparing') {
        const code = (error && error.code) || 'office_preview_layout_failed';
        job.status = 'failed';
        job.error = {
          code,
          message: (error && error.message) || '预览准备失败',
          retryable: true,
          ...(error && error.details && typeof error.details === 'object'
            ? { details: error.details }
            : {}),
        };
        job.finishedAt = clock();
        clearLease(job);
        if (code === 'office_preview_cancelled') stats.layoutCancelled += 1;
        else stats.layoutFailed += 1;
        scheduleJobCleanup(job);
      }
    } finally {
      if (session) {
        try {
          await session.dispose();
        } catch (_) {
          /* ignore */
        }
      }
      if (pinned) cache.unpin(key);
      clearLease(job);
    }
  }

  /**
   * POST /page-preview：首次打开或显式重试。
   * 返回 { httpStatus, body }；未授权/格式/开关/引擎错误由上层路由按 OfficeError 输出。
   */
  async function prepare({ file }) {
    stats.prepareRequests += 1;
    if (!enabled) {
      throw previewError('office_preview_disabled', '分页预览未开启');
    }
    if (!file || !SUPPORTED_FORMATS.includes(file.format)) {
      throw previewError('office_preview_unsupported', '该格式暂不支持分页预览', {
        format: file && file.format ? file.format : null,
      });
    }
    ensureInit();
    let identity;
    if (isPdfFile(file)) {
      identity = identityFor(file);
    } else {
      // DOCX 才需要重启隔离、引擎健康与探测；PDF 不碰 LO。
      assertWorkRootHealthy();
      if (typeof engine.assertHealthy === 'function') engine.assertHealthy();
      identity = await resolveIdentity({ allowProbe: true });
    }
    const sourceSha = sha256Hex(file.bytes);
    const key = buildKey(sourceSha, identity, file.format);
    const version = versionForKey(key);

    let startJob = false;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      // 活动任务优先：PDF 已发布但索引未完成时，重复 POST 与 GET/页图看到同一状态。
      const state = inspectState(key, { verifyPdf: false, expectedFormat: file.format });
      if (state.state === 'preparing') {
        renewLease(state.job);
        return { httpStatus: 202, body: preparingBody(state.job) };
      }
      if (state.state === 'ready') {
        const beforeMeta = state.entry.meta;
        const validation = await validateCachedEntry(key, beforeMeta);
        // 异步 reopen 返回后重新确认状态/代次（期间可能有新任务或条目替换）。
        const after = inspectState(key, { verifyPdf: false, expectedFormat: file.format });
        if (after.state === 'preparing') {
          renewLease(after.job);
          return { httpStatus: 202, body: preparingBody(after.job) };
        }
        if (after.state === 'ready' && validation.ok) {
          if (sameEntryMeta(after.entry.meta, beforeMeta)) {
            cache.touch(key);
            stats.cacheHits += 1;
            return { httpStatus: 200, body: statusBodyFromEntry(after.entry) };
          }
          continue; // 条目在校验期间被替换：重新按新条目判定
        }
        if (after.state === 'ready' && !validation.ok) {
          if (validation.reason !== 'changed') cache.invalidate(key, 'pdf_unparseable');
          continue;
        }
        if (after.state === 'failed' || after.state === 'missing') {
          startJob = true;
          break;
        }
        continue;
      }
      // failed 或 missing：显式重试/首次准备，启动新代次。
      startJob = true;
      break;
    }
    if (!startJob) {
      throw previewError('office_preview_layout_failed', '预览状态变化过于频繁，请稍后重试');
    }

    // 显式重试：替换旧失败记录；旧代次的回调因 generation 不匹配不会覆盖新版本。
    const generation = ++generationSeq;
    const job = {
      key,
      version,
      generation,
      status: 'preparing',
      controller: new AbortController(),
      leaseTimer: null,
      leaseExpiresAt: 0,
      cleanupTimer: null,
      published: false,
      meta: null,
      error: null,
      createdAt: clock(),
      finishedAt: null,
    };
    const previous = jobs.get(key);
    const resumeMeta = previous && previous.status === 'failed' && previous.published
      ? previous.meta
      : null;
    jobs.set(key, job);
    renewLease(job);
    stats.cacheMisses += 1;
    job.promise = runJob(job, file, sourceSha, resumeMeta).catch(() => {});
    return { httpStatus: 202, body: preparingBody(job) };
  }

  /** GET /page-preview：状态查询；准备中续租；不启动 LibreOffice。 */
  async function status({ file }) {
    stats.statusRequests += 1;
    if (!enabled) return { httpStatus: 200, body: unsupportedBody(file, 'office_preview_disabled') };
    if (!file || !SUPPORTED_FORMATS.includes(file.format)) {
      return { httpStatus: 200, body: unsupportedBody(file, 'office_preview_unsupported') };
    }
    ensureInit();
    if (!isPdfFile(file)) {
      const info = staticEngineInfo();
      if (!info.enginePresent) {
        return { httpStatus: 200, body: unsupportedBody(file, 'office_preview_engine_missing') };
      }
      if (info.fontsStatus !== 'ok') {
        return { httpStatus: 200, body: unsupportedBody(file, 'office_preview_fonts_missing') };
      }
    }
    if (!isPdfFile(file) && fs.existsSync(rootQuarantinePath(workRoot))) {
      // 仅做文件系统层面的恢复判定；仍存活/无法确认时返回降级，不触发 LibreOffice。
      const recovered = recoverWorkRoot(workRoot, {
        isAlive: typeof options.isAlive === 'function' ? options.isAlive : isPidAlive,
      });
      if (!recovered.healthy) {
        return { httpStatus: 200, body: unsupportedBody(file, 'office_preview_engine_unhealthy') };
      }
    }
    const identity = identityFor(file);
    if (!identity) {
      return {
        httpStatus: 200,
        body: failedBody(null, 'office_preview_not_prepared', { retryable: true }),
      };
    }
    const sourceSha = sha256Hex(file.bytes);
    const key = buildKey(sourceSha, identity, file.format);
    const version = versionForKey(key);
    const state = inspectState(key, { verifyPdf: true, touch: true, expectedFormat: file.format });
    if (state.state === 'preparing') {
      renewLease(state.job);
      return { httpStatus: 200, body: preparingBody(state.job) };
    }
    if (state.state === 'failed') {
      return {
        httpStatus: 200,
        body: failedBody(version, (state.job.error && state.job.error.code) || 'office_preview_layout_failed', {
          message: state.job.error && state.job.error.message,
          retryable: true,
        }),
      };
    }
    if (state.state === 'ready') {
      stats.cacheHits += 1;
      return { httpStatus: 200, body: statusBodyFromEntry(state.entry) };
    }
    const reason =
      state.reason === 'corrupt'
        ? 'office_preview_cache_corrupted'
        : 'office_preview_not_prepared';
    return { httpStatus: 200, body: failedBody(version, reason, { retryable: true }) };
  }

  function resolveRequestVersion({ file, version }) {
    if (!isVersion(version)) {
      throw previewError('office_preview_version_invalid', '预览版本无效');
    }
    const identity = identityFor(file);
    const sourceSha = sha256Hex(file.bytes);
    if (!identity) {
      throw previewError('office_preview_version_stale', '预览版本已过期，请重新打开', {
        currentVersion: null,
      });
    }
    const key = buildKey(sourceSha, identity, file.format);
    const expected = versionForKey(key);
    if (version !== expected) {
      throw previewError('office_preview_version_stale', '预览版本已过期，请重新打开', {
        currentVersion: expected,
      });
    }
    return { key, version: expected, sourceSha, identity };
  }

  function assertFormatEnabled(file) {
    if (!enabled) throw previewError('office_preview_disabled', '分页预览未开启');
    if (!file || !SUPPORTED_FORMATS.includes(file.format)) {
      throw previewError('office_preview_unsupported', '该格式暂不支持分页预览', {
        format: file && file.format ? file.format : null,
      });
    }
  }

  function notReadyError(job, fallbackReason = 'office_preview_not_prepared') {
    if (job && job.status === 'preparing') {
      return previewError('office_preview_not_ready', '预览正在准备中，请稍后重试', {
        status: 'preparing',
        retryAfterMs,
      });
    }
    if (job && job.status === 'failed') {
      return previewError('office_preview_not_ready', '预览准备失败，请显式重试', {
        status: 'failed',
        reason: (job.error && job.error.code) || fallbackReason,
        retryable: true,
      });
    }
    return previewError('office_preview_not_ready', '预览尚未就绪，请先打开或重试', {
      status: 'failed',
      reason: fallbackReason,
      retryable: true,
    });
  }

  /**
   * GET /page-preview/pages/:page?width=960&version=…
   * 返回 { status: 200|304, headers, body(Buffer|null) }。
   */
  async function page({ file, page: pageInput, width = 960, version, ifNoneMatch = null, signal = null }) {
    stats.pageRequests += 1;
    assertFormatEnabled(file);
    const pageNumber = Number(pageInput);
    if (!Number.isInteger(pageNumber) || pageNumber < 1) {
      throw previewError('office_preview_page_invalid', '页码无效', { page: pageInput });
    }
    const targetWidth = Number(width);
    if (!Number.isInteger(targetWidth) || !ALLOWED_WIDTHS.includes(targetWidth)) {
      throw previewError('office_preview_width_invalid', '预览宽度只支持 960 或 1600', {
        width,
        allowed: ALLOWED_WIDTHS.slice(),
      });
    }
    ensureInit();
    const { key, version: currentVersion } = resolveRequestVersion({ file, version });

    // 排队前只用元数据：不读整份 PDF、不解析；先判定状态与像素预算。
    const state = inspectState(key, { verifyPdf: false, expectedFormat: file.format });
    if (state.state === 'preparing' || state.state === 'failed') {
      throw notReadyError(state.job);
    }
    if (state.state !== 'ready') {
      throw notReadyError(
        null,
        state.reason === 'corrupt'
          ? 'office_preview_cache_corrupted'
          : 'office_preview_not_prepared'
      );
    }
    const meta = state.entry.meta;
    if (pageNumber > meta.pageCount) {
      throw previewError('office_preview_page_invalid', '页码超出文档范围', {
        page: pageNumber,
        pageCount: meta.pageCount,
      });
    }
    const pageMeta = meta.pages[pageNumber - 1];
    const estimatedPixels = Math.round(
      targetWidth * ((targetWidth * pageMeta.heightPt) / pageMeta.widthPt)
    );
    if (estimatedPixels > maxPixels) {
      throw previewError('office_preview_budget_exceeded', '单页像素超过上限', {
        page: pageNumber,
        width: targetWidth,
        maxPixels,
      });
    }

    cache.pin(key);
    try {
      // 已缓存页图快速路径：只读 PNG 与其哈希，不占重型槽、不读整份 PDF。
      const cached = cache.readPage(key, pageNumber, targetWidth);
      if (cached.ok) {
        if (!cache.isPdfStatValid(key, meta)) {
          cache.invalidate(key, 'pdf_stat_mismatch');
          throw notReadyError(null, 'office_preview_cache_corrupted');
        }
        cache.touch(key);
        stats.pageCacheHits += 1;
        return imageResponse({
          buffer: cached.buffer,
          width: cached.width,
          height: cached.height,
          version: currentVersion,
          ifNoneMatch,
          cacheState: 'hit',
        });
      }
      if (cached.reason === 'corrupt') {
        throw notReadyError(null, 'office_preview_cache_corrupted');
      }

      // 同页同宽先去重，再占重型槽；排队期间不持有整份 PDF。
      const dedupKey = `${key}:${pageNumber}:${targetWidth}`;
      let task = pageInflight.get(dedupKey);
      let owner = false;
      if (!task) {
        owner = true;
        task = (async () =>
          renderLimiter.run(estimatedPixels, { signal }, async () => {
            // 进槽复验：状态、页界、像素预算、缓存页与 PDF 完整性都在槽内重新确认。
            const fresh = inspectState(key, { verifyPdf: true, expectedFormat: file.format });
            if (fresh.state === 'preparing' || fresh.state === 'failed') {
              throw notReadyError(fresh.job);
            }
            if (fresh.state !== 'ready') {
              throw notReadyError(
                null,
                fresh.reason === 'corrupt'
                  ? 'office_preview_cache_corrupted'
                  : 'office_preview_not_prepared'
              );
            }
            const freshEntry = fresh.entry;
            if (pageNumber > freshEntry.meta.pageCount) {
              throw previewError('office_preview_page_invalid', '页码超出文档范围', {
                page: pageNumber,
                pageCount: freshEntry.meta.pageCount,
              });
            }
            const freshPageMeta = freshEntry.meta.pages[pageNumber - 1];
            const freshPixels = Math.round(
              targetWidth * ((targetWidth * freshPageMeta.heightPt) / freshPageMeta.widthPt)
            );
            if (freshPixels > maxPixels) {
              throw previewError('office_preview_budget_exceeded', '单页像素超过上限', {
                page: pageNumber,
                width: targetWidth,
                maxPixels,
              });
            }
            const cachedNow = cache.readPage(key, pageNumber, targetWidth);
            if (cachedNow.ok) {
              return {
                image: {
                  buffer: cachedNow.buffer,
                  width: cachedNow.width,
                  height: cachedNow.height,
                },
                stored: { stored: true, existing: true },
              };
            }
            if (cachedNow.reason === 'corrupt') {
              throw notReadyError(null, 'office_preview_cache_corrupted');
            }
            const entrySnapshot = freshEntry.meta;
            const session = await runner.openFromPdf(freshEntry.pdfBuffer, freshEntry.meta, {
              signal,
            });
            try {
              const image = await session.renderPage(pageNumber, targetWidth, { signal });
              stats.pageRenders += 1;
              const stored = cache.putPage(key, pageNumber, targetWidth, image.buffer, {
                isCurrent: () => {
                  const current = cache.readMeta(key);
                  return Boolean(current && sameEntryMeta(current, entrySnapshot));
                },
              });
              return { image, stored };
            } finally {
              try {
                await session.dispose();
              } catch (_) {
                /* ignore */
              }
            }
          }))();
        pageInflight.set(dedupKey, task);
      } else {
        stats.pageDedup += 1;
      }
      let rendered;
      try {
        rendered = await task;
      } finally {
        if (owner) pageInflight.delete(dedupKey);
      }
      const cacheState =
        rendered.stored && rendered.stored.stored
          ? rendered.stored.existing
            ? 'hit'
            : 'miss'
          : 'bypass';
      return imageResponse({
        buffer: rendered.image.buffer,
        width: rendered.image.width,
        height: rendered.image.height,
        version: currentVersion,
        ifNoneMatch,
        cacheState,
      });
    } finally {
      cache.unpin(key);
    }
  }

  function imageResponse({ buffer, width, height, version, ifNoneMatch, cacheState }) {
    const etag = `"pv-${sha256Hex(buffer).slice(0, 32)}"`;
    const headers = {
      'Content-Type': 'image/png',
      ETag: etag,
      'Cache-Control': 'private, max-age=0, must-revalidate',
      'X-Preview-Version': version,
      'X-Preview-Cache': cacheState,
      'X-Preview-Width': String(width),
      'X-Preview-Height': String(height),
    };
    if (etagMatches(ifNoneMatch, etag)) {
      return { status: 304, headers, body: null };
    }
    return {
      status: 200,
      headers: { ...headers, 'Content-Length': String(buffer.length) },
      body: buffer,
    };
  }

  /**
   * GET /page-preview/search?q=…&cursor=…&version=…
   * 搜索词不写日志、不在错误里回显；游标绑定版本与查询哈希。
   */
  async function search({ file, q, cursor = null, version }) {
    stats.searchRequests += 1;
    assertFormatEnabled(file);
    const query = normalizeQuery(q);
    if (!query || query.length > SEARCH_MAX_QUERY_LENGTH) {
      throw previewError(
        'office_preview_search_invalid',
        `搜索词长度需在 1–${SEARCH_MAX_QUERY_LENGTH} 个字符之间`
      );
    }
    const needle = query.toLowerCase();
    const qHash = sha256Hex(Buffer.from(needle, 'utf8'));
    ensureInit();
    const { key, version: currentVersion } = resolveRequestVersion({ file, version });
    let startPage = 1;
    if (cursor !== undefined && cursor !== null && String(cursor).trim() !== '') {
      const decoded = decodeCursor(String(cursor));
      if (
        !decoded ||
        decoded.version !== currentVersion ||
        decoded.qh !== qHash ||
        decoded.nextPage < 1
      ) {
        throw previewError('office_preview_search_cursor_invalid', '搜索游标无效，请重新搜索');
      }
      startPage = decoded.nextPage;
    }
    const state = inspectState(key, { verifyPdf: true, touch: false, expectedFormat: file.format });
    if (state.state === 'preparing' || state.state === 'failed') {
      throw notReadyError(state.job);
    }
    if (state.state !== 'ready') {
      throw notReadyError(
        null,
        state.reason === 'corrupt'
          ? 'office_preview_cache_corrupted'
          : 'office_preview_not_prepared'
      );
    }
    const entry = state.entry;
    cache.pin(key);
    try {
      const text = cache.readTextIndex(key, entry.meta);
      if (!text.ok) {
        if (text.reason === 'corrupt') throw notReadyError(null, 'office_preview_cache_corrupted');
        throw previewError('office_preview_search_unavailable', '该文档暂无文本层，暂不支持搜索', {
          reason: entry.meta.degraded || 'no_text_layer',
        });
      }
      const pages = text.index.pages;
      const results = [];
      let total = 0;
      let truncated = false;
      let nextPage = null;
      for (let index = startPage - 1; index < pages.length; index += 1) {
        const pageEntry = pages[index];
        const pageText = String(pageEntry.text || '');
        const lower = pageText.toLowerCase();
        let position = lower.indexOf(needle);
        if (position < 0) continue;
        const snippets = [];
        const boxes = Array.isArray(pageEntry.items)
          ? pageEntry.items
              .filter(item => item && typeof item.text === 'string' && item.text.toLowerCase().includes(needle))
              .slice(0, 5)
              .map(item => ({
                x: item.x,
                y: item.y,
                width: item.width,
                height: item.height,
              }))
          .filter(box => box.x !== null && box.y !== null)
          : [];
        while (position >= 0 && snippets.length < SEARCH_SNIPPETS_PER_PAGE && total < SEARCH_TOTAL_LIMIT) {
          const from = Math.max(0, position - SEARCH_SNIPPET_RADIUS);
          const to = Math.min(pageText.length, position + query.length + SEARCH_SNIPPET_RADIUS);
          const raw = pageText.slice(from, to).replace(/\s+/g, ' ').trim();
          const prefix = from > 0 ? '…' : '';
          const suffix = to < pageText.length ? '…' : '';
          snippets.push({
            text: `${prefix}${raw}${suffix}`,
            ...(boxes.length ? { boxes } : {}),
          });
          total += 1;
          position = lower.indexOf(needle, position + Math.max(1, needle.length));
        }
        if (snippets.length) {
          results.push({ page: pageEntry.page, snippets });
        }
        if (total >= SEARCH_TOTAL_LIMIT) {
          truncated = true;
          if (index + 1 < pages.length) nextPage = index + 2;
          break;
        }
      }
      const nextCursor = nextPage
        ? encodeCursor({ version: currentVersion, qHash, nextPage })
        : null;
      stats.searchServed += 1;
      cache.touch(key);
      return {
        httpStatus: 200,
        body: {
          version: currentVersion,
          results,
          nextCursor,
          truncated,
          searchable: true,
        },
      };
    } finally {
      cache.unpin(key);
    }
  }

  function shutdown() {
    identityInflight.clear();
    validationInflight.clear();
    for (const job of jobs.values()) {
      if (job.cleanupTimer) clearTimeout(job.cleanupTimer);
      if (job.status === 'preparing') {
        clearLease(job);
        try {
          job.controller.abort();
        } catch (_) {
          /* ignore */
        }
        job.status = 'failed';
        job.error = { code: 'office_preview_cancelled', message: '服务关闭，预览准备已取消', retryable: true };
      }
    }
  }

  function statsSnapshot() {
    return {
      ...stats,
      jobs: jobs.size,
      pageInflight: pageInflight.size,
      cache: cache.stats(),
      runner: runner ? runner.stats() : null,
      renderLimiter: renderLimiter.stats(),
      leaseTtlMs,
      retryAfterMs,
    };
  }

  return {
    isEnabled,
    capabilities,
    prepare,
    status,
    page,
    search,
    shutdown,
    stats: statsSnapshot,
    cache,
    get workRoot() {
      return workRoot;
    },
    get cacheDir() {
      return cacheDir;
    },
    get engine() {
      return engine;
    },
    get runner() {
      return runner;
    },
  };
}

let sharedService = null;

function getSharedPagePreviewService() {
  if (!sharedService) sharedService = createPagePreviewService();
  return sharedService;
}

function setSharedPagePreviewServiceForTests(service) {
  sharedService = service || null;
}

module.exports = {
  SUPPORTED_FORMATS,
  ALLOWED_WIDTHS,
  DEFAULT_MAX_PIXELS,
  DEFAULT_LEASE_TTL_MS,
  DEFAULT_RETRY_AFTER_MS,
  DEFAULT_RENDER_CONCURRENCY,
  DEFAULT_MAX_IN_FLIGHT_PIXELS,
  SEARCH_MAX_QUERY_LENGTH,
  SEARCH_TOTAL_LIMIT,
  CONVERSION_PARAMS,
  normalizeQuery,
  encodeCursor,
  decodeCursor,
  redactPreviewUrl,
  etagMatches,
  createRenderLimiter,
  createPagePreviewService,
  getSharedPagePreviewService,
  setSharedPagePreviewServiceForTests,
};
