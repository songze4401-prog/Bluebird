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
const {
  CACHE_SCHEMA_VERSION,
  versionForKey,
  isVersion,
  createPreviewCache,
} = require('./cache-store');

const SUPPORTED_FORMATS = Object.freeze(['docx']);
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
  const stats = {
    prepareRequests: 0,
    statusRequests: 0,
    pageRequests: 0,
    searchRequests: 0,
    probeCalls: 0,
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
    let reason = null;
    if (!enabled) reason = 'office_preview_disabled';
    else if (!info.enginePresent) reason = 'office_preview_engine_missing';
    else if (info.fontsStatus !== 'ok') reason = 'office_preview_fonts_missing';
    else if (markerPresent) reason = 'office_preview_engine_unhealthy';
    return {
      enabled,
      available: reason === null,
      formats: SUPPORTED_FORMATS.slice(),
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

  async function resolveIdentity({ allowProbe = false } = {}) {
    const cached = resolveIdentityCached();
    if (cached) return cached;
    if (!allowProbe) return null;
    ensureInit();
    const signature = computeSignature();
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
    const identity = {
      signature,
      engine: info.engine || engine.name || 'libreoffice',
      engineVersion: info.version,
      fontVersion: fonts.version || info.fontVersion || 'unknown',
      fonts: {
        status: fonts.status || 'ok',
        version: fonts.version || info.fontVersion || 'unknown',
        families: Array.isArray(fonts.families)
          ? fonts.families.map(item => (typeof item === 'string' ? item : item && item.family)).filter(Boolean)
          : [],
        missing: Array.isArray(fonts.missing) ? fonts.missing : [],
      },
      probedAt: new Date(clock()).toISOString(),
    };
    cache.writeIdentity(identity);
    identityMemo = identity;
    return identity;
  }

  function buildKey(sourceSha256, identity) {
    const payload = {
      schemaVersion: CACHE_SCHEMA_VERSION,
      format: 'docx',
      sourceSha256,
      engine: identity.engine,
      engineVersion: identity.engineVersion,
      fontVersion: identity.fontVersion,
      conversionParams: CONVERSION_PARAMS,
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
    // 缓存已发布后工作即完成，不再受租约取消影响。
    if (job.published) return;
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

  async function runJob(job, file, sourceSha) {
    let session = null;
    let reopened = null;
    const { key, generation, version } = job;
    try {
      if (job.controller.signal.aborted) {
        throw previewError('office_preview_cancelled', '预览已取消');
      }
      stats.layoutStarts += 1;
      session = await runner.open(file.bytes, {
        signal: job.controller.signal,
        timeoutMs: layoutTimeoutMs,
      });
      const meta = {
        ...session.meta,
        sourceSha256: sourceSha,
        sourceBytes: file.bytes.length,
      };
      const pdfCopy = session.exportPdf();
      const isCurrent = () =>
        jobs.get(key) === job &&
        job.generation === generation &&
        job.status === 'preparing' &&
        !job.controller.signal.aborted;
      if (!isCurrent()) throw previewError('office_preview_cancelled', '预览已取消');
      // 先把独立 PDF 副本发布到缓存（fsync + rename），再释放排版句柄/临时目录。
      const published = await cache.publishEntry({
        key,
        meta,
        pdfBuffer: pdfCopy,
        isCurrent,
      });
      if (!published || published.ok !== true) {
        throw previewError('office_preview_cancelled', '预览已取消');
      }
      job.meta = published.meta;
      job.published = true;
      await session.dispose();
      session = null;

      // 从已发布的私有 PDF 重新打开，提取文本索引（不重新排版）。
      let searchable = false;
      let degraded = null;
      try {
        reopened = await runner.openFromPdf(pdfCopy, published.meta);
        const pages = [];
        for (let page = 1; page <= published.meta.pageCount; page += 1) {
          const extracted = await reopened.extractPageText(page);
          pages.push({
            page,
            text: String((extracted && extracted.text) || ''),
            items: Array.isArray(extracted && extracted.items)
              ? extracted.items.slice(0, 200)
              : [],
          });
        }
        await reopened.dispose();
        reopened = null;
        const written = cache.writeTextIndex(key, { pages });
        searchable = written.stored ? Boolean(written.searchable) : false;
        if (!written.stored) {
          degraded = written.reason === 'cache_full' ? 'office_preview_cache_full' : 'text_unavailable';
        } else if (!written.searchable) {
          degraded = 'no_text_layer';
        }
        job.meta = written.meta || job.meta;
      } catch (_) {
        if (reopened) {
          try {
            await reopened.dispose();
          } catch (__) {
            /* ignore */
          }
          reopened = null;
        }
        const updated = cache.updateMeta(key, { searchable: false, degraded: 'text_unavailable' });
        job.meta = updated || job.meta;
        degraded = 'text_unavailable';
      }
      if (jobs.get(key) === job && job.generation === generation) {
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
      if (reopened) {
        try {
          await reopened.dispose();
        } catch (_) {
          /* ignore */
        }
      }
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
    if (!file || file.format !== 'docx') {
      throw previewError('office_preview_unsupported', '该格式暂不支持分页预览', {
        format: file && file.format ? file.format : null,
      });
    }
    ensureInit();
    // 重启后内存 quarantine 已丢失：先检查工作根目录持久化标记，再探测/排版。
    assertWorkRootHealthy();
    if (typeof engine.assertHealthy === 'function') engine.assertHealthy();
    const identity = await resolveIdentity({ allowProbe: true });
    const sourceSha = sha256Hex(file.bytes);
    const key = buildKey(sourceSha, identity);
    const version = versionForKey(key);

    const existing = cache.getEntry(key, { verifyPdf: true, touch: false });
    if (existing.ok) {
      let reopenOk = false;
      try {
        const probeSession = await runner.openFromPdf(existing.pdfBuffer, existing.meta);
        await probeSession.dispose();
        reopenOk = true;
      } catch (_) {
        reopenOk = false;
      }
      if (reopenOk) {
        cache.touch(key);
        stats.cacheHits += 1;
        const meta = cache.readMeta(key) || existing.meta;
        return { httpStatus: 200, body: statusBodyFromEntry({ meta }) };
      }
      cache.invalidate(key, 'pdf_unparseable');
    }

    const active = jobs.get(key);
    if (active && active.status === 'preparing') {
      renewLease(active);
      return { httpStatus: 202, body: preparingBody(active) };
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
    jobs.set(key, job);
    renewLease(job);
    stats.cacheMisses += 1;
    job.promise = runJob(job, file, sourceSha).catch(() => {});
    return { httpStatus: 202, body: preparingBody(job) };
  }

  /** GET /page-preview：状态查询；准备中续租；不启动 LibreOffice。 */
  async function status({ file }) {
    stats.statusRequests += 1;
    if (!enabled) return { httpStatus: 200, body: unsupportedBody(file, 'office_preview_disabled') };
    if (!file || file.format !== 'docx') {
      return { httpStatus: 200, body: unsupportedBody(file, 'office_preview_unsupported') };
    }
    ensureInit();
    const info = staticEngineInfo();
    if (!info.enginePresent) {
      return { httpStatus: 200, body: unsupportedBody(file, 'office_preview_engine_missing') };
    }
    if (info.fontsStatus !== 'ok') {
      return { httpStatus: 200, body: unsupportedBody(file, 'office_preview_fonts_missing') };
    }
    if (fs.existsSync(rootQuarantinePath(workRoot))) {
      // 仅做文件系统层面的恢复判定；仍存活/无法确认时返回降级，不触发 LibreOffice。
      const recovered = recoverWorkRoot(workRoot, {
        isAlive: typeof options.isAlive === 'function' ? options.isAlive : isPidAlive,
      });
      if (!recovered.healthy) {
        return { httpStatus: 200, body: unsupportedBody(file, 'office_preview_engine_unhealthy') };
      }
    }
    const identity = resolveIdentityCached();
    if (!identity) {
      return {
        httpStatus: 200,
        body: failedBody(null, 'office_preview_not_prepared', { retryable: true }),
      };
    }
    const sourceSha = sha256Hex(file.bytes);
    const key = buildKey(sourceSha, identity);
    const version = versionForKey(key);
    const job = jobs.get(key);
    if (job && job.status === 'preparing') {
      renewLease(job);
      return { httpStatus: 200, body: preparingBody(job) };
    }
    if (job && job.status === 'failed') {
      return {
        httpStatus: 200,
        body: failedBody(version, (job.error && job.error.code) || 'office_preview_layout_failed', {
          message: job.error && job.error.message,
          retryable: true,
        }),
      };
    }
    const entry = cache.getEntry(key, { verifyPdf: true, touch: true });
    if (entry.ok) {
      stats.cacheHits += 1;
      return { httpStatus: 200, body: statusBodyFromEntry(entry) };
    }
    const reason =
      entry.reason === 'corrupt'
        ? 'office_preview_cache_corrupted'
        : 'office_preview_not_prepared';
    return { httpStatus: 200, body: failedBody(version, reason, { retryable: true }) };
  }

  function resolveRequestVersion({ file, version }) {
    if (!isVersion(version)) {
      throw previewError('office_preview_version_invalid', '预览版本无效');
    }
    const identity = resolveIdentityCached();
    const sourceSha = sha256Hex(file.bytes);
    if (!identity) {
      throw previewError('office_preview_version_stale', '预览版本已过期，请重新打开', {
        currentVersion: null,
      });
    }
    const key = buildKey(sourceSha, identity);
    const expected = versionForKey(key);
    if (version !== expected) {
      throw previewError('office_preview_version_stale', '预览版本已过期，请重新打开', {
        currentVersion: expected,
      });
    }
    return { key, version: expected, sourceSha, identity };
  }

  function assertDocxEnabled(file) {
    if (!enabled) throw previewError('office_preview_disabled', '分页预览未开启');
    if (!file || file.format !== 'docx') {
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
    assertDocxEnabled(file);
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
    const job = jobs.get(key);
    if (job && (job.status === 'preparing' || job.status === 'failed')) {
      throw notReadyError(job);
    }
    const entry = cache.getEntry(key, { verifyPdf: true, touch: false });
    if (!entry.ok) {
      throw notReadyError(
        null,
        entry.reason === 'corrupt'
          ? 'office_preview_cache_corrupted'
          : 'office_preview_not_prepared'
      );
    }
    if (pageNumber > entry.meta.pageCount) {
      throw previewError('office_preview_page_invalid', '页码超出文档范围', {
        page: pageNumber,
        pageCount: entry.meta.pageCount,
      });
    }
    cache.pin(key);
    try {
      const cached = cache.readPage(key, pageNumber, targetWidth);
      if (cached.ok) {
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

      const dedupKey = `${key}:${pageNumber}:${targetWidth}`;
      let task = pageInflight.get(dedupKey);
      let owner = false;
      if (!task) {
        owner = true;
        task = (async () => {
          const fresh = cache.getEntry(key, { verifyPdf: true, touch: false });
          if (!fresh.ok) {
            throw notReadyError(
              null,
              fresh.reason === 'corrupt'
                ? 'office_preview_cache_corrupted'
                : 'office_preview_not_prepared'
            );
          }
          const pageMeta = fresh.meta.pages[pageNumber - 1];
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
          const session = await runner.openFromPdf(fresh.pdfBuffer, fresh.meta, { signal });
          try {
            const image = await renderLimiter.run(estimatedPixels, { signal }, () =>
              session.renderPage(pageNumber, targetWidth, { signal })
            );
            stats.pageRenders += 1;
            const stored = cache.putPage(key, pageNumber, targetWidth, image.buffer, {
              isCurrent: () => Boolean(cache.readMeta(key)),
            });
            return { image, stored };
          } finally {
            try {
              await session.dispose();
            } catch (_) {
              /* ignore */
            }
          }
        })();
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
      return imageResponse({
        buffer: rendered.image.buffer,
        width: rendered.image.width,
        height: rendered.image.height,
        version: currentVersion,
        ifNoneMatch,
        cacheState: rendered.stored && rendered.stored.stored ? 'miss' : 'bypass',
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
    assertDocxEnabled(file);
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
    const job = jobs.get(key);
    if (job && (job.status === 'preparing' || job.status === 'failed')) {
      throw notReadyError(job);
    }
    const entry = cache.getEntry(key, { verifyPdf: true, touch: false });
    if (!entry.ok) {
      throw notReadyError(
        null,
        entry.reason === 'corrupt'
          ? 'office_preview_cache_corrupted'
          : 'office_preview_not_prepared'
      );
    }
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
