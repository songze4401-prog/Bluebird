/* global module, Buffer, process */
/**
 * 阶段 6B+2：分页预览私有磁盘缓存。
 *
 * 只存派生数据（私有 PDF、页面 PNG、文本索引、元数据），不写任务产物目录，
 * 也不进入备份（`server/backup.js` 显式跳过 `cache/office-preview/`）。
 *
 * 约束：
 *   - 缓存键由原件 SHA-256、引擎版本、字体版本、转换参数、渲染配置与 schema 版本派生；
 *   - 临时目录写完 fsync 后整体 rename 原子发布；页面/文本索引同样临时文件 + rename；
 *   - 总预算（默认 256 MiB）与 TTL（默认 24h）同时约束，按最近访问 LRU 回收；
 *   - 回收/失效跳过正在使用（pin）的条目；空间不足返回 cache_full 由上层明确降级；
 *   - 读取时校验 meta 结构、PDF 长度/哈希/魔数、PNG 头、文本索引哈希；损坏单条失效。
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { previewError } = require('./engine');
const { decodePng } = require('./pdf-pages');

const CACHE_SCHEMA_VERSION = 1;
const DEFAULT_MAX_BYTES = 256 * 1024 * 1024;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const VERSION_PREFIX = 'pv1_';
const KEY_RE = /^[0-9a-f]{64}$/;
const VERSION_RE = /^pv1_[0-9a-f]{64}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const ENTRY_DIR = 'entries';
const TMP_DIR = 'tmp';
const WORK_DIR = 'work';
const PDF_FILE = 'document.pdf';
const META_FILE = 'meta.json';
const TEXT_FILE = 'text.json';
const PAGES_DIR = 'pages';

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function versionForKey(key) {
  if (!KEY_RE.test(String(key || ''))) {
    throw previewError('office_preview_version_invalid', '预览版本无效');
  }
  return `${VERSION_PREFIX}${key}`;
}

function keyFromVersion(version) {
  const value = String(version || '');
  if (!VERSION_RE.test(value)) return null;
  return value.slice(VERSION_PREFIX.length);
}

function isVersion(value) {
  return VERSION_RE.test(String(value || ''));
}

function writeFileDurable(file, buffer) {
  const fd = fs.openSync(file, 'w');
  try {
    fs.writeSync(fd, buffer);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function atomicWriteFile(file, buffer) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  try {
    writeFileDurable(tmp, buffer);
    fs.renameSync(tmp, file);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch (_) {
      /* ignore */
    }
    throw error;
  }
}

function dirSize(dir) {
  let total = 0;
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (_) {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += dirSize(full);
    else if (entry.isFile()) {
      try {
        total += fs.statSync(full).size;
      } catch (_) {
        /* 并发删除忽略 */
      }
    }
  }
  return total;
}

function normalizeMeta(raw, key) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.schemaVersion !== CACHE_SCHEMA_VERSION) return null;
  if (raw.key !== key) return null;
  if (raw.version !== versionForKey(key)) return null;
  if (!SHA256_RE.test(String(raw.sourceSha256 || ''))) return null;
  if (raw.format !== 'docx' && raw.format !== 'pdf') return null;
  if (!Number.isInteger(raw.pageCount) || raw.pageCount <= 0) return null;
  if (!Array.isArray(raw.pages) || raw.pages.length !== raw.pageCount) return null;
  const pages = [];
  for (let index = 0; index < raw.pages.length; index += 1) {
    const page = raw.pages[index];
    if (
      !page ||
      page.page !== index + 1 ||
      !(page.widthPt > 0) ||
      !(page.heightPt > 0)
    ) {
      return null;
    }
    pages.push({
      page: page.page,
      widthPt: Number(page.widthPt),
      heightPt: Number(page.heightPt),
    });
  }
  if (!raw.engineVersion || !raw.fontVersion) return null;
  if (!raw.pdf || typeof raw.pdf !== 'object') return null;
  if (raw.pdf.file !== PDF_FILE) return null;
  if (!Number.isInteger(raw.pdf.bytes) || raw.pdf.bytes <= 0) return null;
  if (!SHA256_RE.test(String(raw.pdf.sha256 || ''))) return null;
  const pdfMtimeMs = Number.isFinite(raw.pdf.mtimeMs) ? raw.pdf.mtimeMs : null;
  if (!Number.isFinite(raw.createdAt) || !Number.isFinite(raw.lastAccessAt)) return null;
  const text =
    raw.text && typeof raw.text === 'object' && raw.text.file === TEXT_FILE
      ? {
          file: TEXT_FILE,
          bytes: Number.isInteger(raw.text.bytes) ? raw.text.bytes : 0,
          sha256: SHA256_RE.test(String(raw.text.sha256 || '')) ? raw.text.sha256 : null,
          pages: Number.isInteger(raw.text.pages) ? raw.text.pages : raw.pageCount,
        }
      : null;
  const pageFiles = {};
  if (raw.pageFiles && typeof raw.pageFiles === 'object' && !Array.isArray(raw.pageFiles)) {
    for (const [name, info] of Object.entries(raw.pageFiles)) {
      if (!/^p\d{3}-w(960|1600)\.png$/.test(name)) return null;
      if (!info || typeof info !== 'object') return null;
      if (!Number.isInteger(info.bytes) || info.bytes <= 0) return null;
      if (!SHA256_RE.test(String(info.sha256 || ''))) return null;
      pageFiles[name] = { bytes: info.bytes, sha256: info.sha256 };
    }
  }
  return {
    schemaVersion: CACHE_SCHEMA_VERSION,
    key,
    version: raw.version,
    sourceSha256: raw.sourceSha256,
    sourceBytes: Number.isInteger(raw.sourceBytes) ? raw.sourceBytes : 0,
    format: raw.format,
    engine: typeof raw.engine === 'string' ? raw.engine : 'libreoffice',
    engineVersion: String(raw.engineVersion),
    fontVersion: String(raw.fontVersion),
    fonts: raw.fonts && typeof raw.fonts === 'object' ? raw.fonts : null,
    embeddedFonts: Array.isArray(raw.embeddedFonts) ? raw.embeddedFonts.map(String) : [],
    pageCount: raw.pageCount,
    pages,
    layoutMs: Number.isFinite(raw.layoutMs) ? raw.layoutMs : null,
    rssPeakKb: Number.isFinite(raw.rssPeakKb) ? raw.rssPeakKb : null,
    createdAt: raw.createdAt,
    lastAccessAt: raw.lastAccessAt,
    pdf: {
      file: PDF_FILE,
      bytes: raw.pdf.bytes,
      sha256: raw.pdf.sha256,
      ...(pdfMtimeMs === null ? {} : { mtimeMs: pdfMtimeMs }),
    },
    searchable: raw.searchable === true,
    text,
    pageFiles,
    degraded: typeof raw.degraded === 'string' ? raw.degraded : null,
  };
}

function createPreviewCache(options = {}) {
  const rootDir = path.resolve(options.rootDir || path.join(process.cwd(), '.preview-cache'));
  const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0
    ? options.maxBytes
    : DEFAULT_MAX_BYTES;
  const ttlMs = Number.isFinite(options.ttlMs) && options.ttlMs > 0
    ? options.ttlMs
    : DEFAULT_TTL_MS;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const entriesDir = path.join(rootDir, ENTRY_DIR);
  const tmpDir = path.join(rootDir, TMP_DIR);
  const workDir = path.join(rootDir, WORK_DIR);
  const pinned = new Map();
  const stats = {
    published: 0,
    evicted: 0,
    expired: 0,
    invalidated: 0,
    cacheFull: 0,
    pagesWritten: 0,
    textWritten: 0,
    hits: 0,
    misses: 0,
  };
  let initialized = false;

  function init() {
    if (initialized) return;
    fs.mkdirSync(entriesDir, { recursive: true });
    fs.mkdirSync(tmpDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });
    // 启动时清掉上次异常中断留下的临时目录（entries 里的半成品从不对外可见）。
    try {
      for (const name of fs.readdirSync(tmpDir)) {
        fs.rmSync(path.join(tmpDir, name), { recursive: true, force: true });
      }
    } catch (_) {
      /* 清理失败不影响启动 */
    }
    initialized = true;
  }

  function entryDir(key) {
    if (!KEY_RE.test(String(key || ''))) {
      throw previewError('office_preview_version_invalid', '预览版本无效');
    }
    return path.join(entriesDir, key);
  }

  function listKeys() {
    init();
    try {
      return fs
        .readdirSync(entriesDir, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && KEY_RE.test(entry.name))
        .map(entry => entry.name);
    } catch (_) {
      return [];
    }
  }

  function readMeta(key) {
    try {
      const file = path.join(entryDir(key), META_FILE);
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      return normalizeMeta(raw, key);
    } catch (_) {
      return null;
    }
  }

  function writeMeta(key, meta) {
    const file = path.join(entryDir(key), META_FILE);
    atomicWriteFile(file, Buffer.from(`${JSON.stringify(meta, null, 2)}\n`, 'utf8'));
  }

  function invalidate(key, reason = 'invalid') {
    let dir;
    try {
      dir = entryDir(key);
    } catch (_) {
      return false;
    }
    let removed = false;
    try {
      if (fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
        removed = true;
      }
    } catch (_) {
      /* 删除失败留给下次回收 */
    }
    if (removed) stats.invalidated += 1;
    return removed;
  }

  function evict(key, reason) {
    if (pinned.get(key) > 0) return false;
    const removed = invalidate(key, reason);
    if (removed) {
      if (reason === 'expired') stats.expired += 1;
      else stats.evicted += 1;
    }
    return removed;
  }

  function sweepExpired() {
    init();
    const current = now();
    const expiredKeys = [];
    for (const key of listKeys()) {
      const meta = readMeta(key);
      if (!meta) {
        // 元数据损坏：单条失效，不拖累其他条目。
        invalidate(key, 'meta_corrupt');
        stats.evicted += 0;
        continue;
      }
      if (current - meta.lastAccessAt > ttlMs) expiredKeys.push(key);
    }
    for (const key of expiredKeys) evict(key, 'expired');
    return expiredKeys.length;
  }

  function totalBytes(excludeKey = null) {
    let total = 0;
    for (const key of listKeys()) {
      if (excludeKey && key === excludeKey) continue;
      total += dirSize(entryDir(key));
    }
    return total;
  }

  /** 确保再写入 neededBytes 后不超过总预算；按 LRU 回收未 pin 的其他条目。 */
  function ensureSpace(neededBytes, { excludeKey = null } = {}) {
    init();
    sweepExpired();
    const needed = Math.max(0, Math.round(Number(neededBytes) || 0));
    let total = totalBytes(null);
    if (total + needed <= maxBytes) return true;
    const candidates = [];
    for (const key of listKeys()) {
      if (excludeKey && key === excludeKey) continue;
      if (pinned.get(key) > 0) continue;
      const meta = readMeta(key);
      if (!meta) {
        invalidate(key, 'meta_corrupt');
        continue;
      }
      candidates.push({ key, lastAccessAt: meta.lastAccessAt });
    }
    candidates.sort((a, b) => a.lastAccessAt - b.lastAccessAt || (a.key < b.key ? -1 : 1));
    for (const candidate of candidates) {
      if (total + needed <= maxBytes) break;
      const size = dirSize(entryDir(candidate.key));
      if (evict(candidate.key, 'lru')) total -= size;
    }
    total = totalBytes(null);
    if (total + needed > maxBytes) {
      stats.cacheFull += 1;
      return false;
    }
    return true;
  }

  function pin(key) {
    if (!KEY_RE.test(String(key || ''))) return;
    pinned.set(key, (pinned.get(key) || 0) + 1);
  }

  function unpin(key) {
    const count = pinned.get(key) || 0;
    if (count <= 1) pinned.delete(key);
    else pinned.set(key, count - 1);
  }

  function isPinned(key) {
    return (pinned.get(key) || 0) > 0;
  }

  function verifyPdf(key, meta) {
    const file = path.join(entryDir(key), PDF_FILE);
    try {
      const stat = fs.statSync(file);
      if (stat.size !== meta.pdf.bytes) return { ok: false, reason: 'size' };
      const buffer = fs.readFileSync(file);
      if (buffer.length < 5 || buffer.subarray(0, 5).toString('latin1') !== '%PDF-') {
        return { ok: false, reason: 'magic' };
      }
      if (sha256Hex(buffer) !== meta.pdf.sha256) return { ok: false, reason: 'sha256' };
      return { ok: true, buffer };
    } catch (_) {
      return { ok: false, reason: 'missing' };
    }
  }

  /**
   * 轻量 PDF 文件状态检查（不读整份 PDF）：页图缓存命中快速路径在占槽前
   * 用来发现 PDF 被删除/改写；哈希与可解析性在进入重型槽后复验。
   */
  function isPdfStatValid(key, meta) {
    try {
      const stat = fs.statSync(path.join(entryDir(key), PDF_FILE));
      if (stat.size !== meta.pdf.bytes) return false;
      if (Number.isFinite(meta.pdf.mtimeMs)) {
        if (Math.abs(stat.mtimeMs - meta.pdf.mtimeMs) > 2) return false;
      }
      return true;
    } catch (_) {
      return false;
    }
  }

  /**
   * 读取并校验一条缓存；损坏/过期单条失效，返回明确原因。
   * verifyPdf=true 时校验 PDF 长度/哈希/魔数并返回字节。
   */
  function getEntry(key, { verifyPdf: checkPdf = true, touch = false } = {}) {
    init();
    if (!KEY_RE.test(String(key || ''))) return { ok: false, reason: 'invalid_key' };
    const meta = readMeta(key);
    if (!meta) {
      stats.misses += 1;
      invalidate(key, 'meta_corrupt');
      return { ok: false, reason: 'corrupt' };
    }
    if (now() - meta.lastAccessAt > ttlMs) {
      stats.misses += 1;
      evict(key, 'expired');
      return { ok: false, reason: 'expired' };
    }
    let pdfBuffer = null;
    if (checkPdf) {
      const verified = verifyPdf(key, meta);
      if (!verified.ok) {
        stats.misses += 1;
        invalidate(key, `pdf_${verified.reason}`);
        return { ok: false, reason: 'corrupt' };
      }
      pdfBuffer = verified.buffer;
    }
    let nextMeta = meta;
    if (touch) {
      nextMeta = { ...meta, lastAccessAt: now() };
      try {
        writeMeta(key, nextMeta);
      } catch (_) {
        /* 访问时间写失败不影响读取 */
        nextMeta = meta;
      }
    }
    stats.hits += 1;
    return { ok: true, meta: nextMeta, pdfBuffer };
  }

  function touch(key) {
    const meta = readMeta(key);
    if (!meta) return null;
    const next = { ...meta, lastAccessAt: now() };
    try {
      writeMeta(key, next);
    } catch (_) {
      return meta;
    }
    return next;
  }

  /**
   * 原子发布一条新缓存：先在 tmp/entry-* 写独立 PDF 副本与 meta，fsync 后 rename 到 entries/<key>。
   * 发布完成后才允许调用方释放原句柄（原临时目录与缓存目录完全独立）。
   */
  function publishEntry({ key, meta, pdfBuffer, isCurrent = null } = {}) {
    init();
    if (!KEY_RE.test(String(key || ''))) {
      throw previewError('office_preview_version_invalid', '预览版本无效');
    }
    if (!Buffer.isBuffer(pdfBuffer) || pdfBuffer.length < 5 ||
        pdfBuffer.subarray(0, 5).toString('latin1') !== '%PDF-') {
      throw previewError('office_preview_layout_failed', '私有 PDF 无效，不能发布缓存');
    }
    const pdfSha = sha256Hex(pdfBuffer);
    const timestamp = now();
    const candidate = {
      schemaVersion: CACHE_SCHEMA_VERSION,
      key,
      version: versionForKey(key),
      sourceSha256: meta && meta.sourceSha256,
      sourceBytes: Number.isInteger(meta && meta.sourceBytes) ? meta.sourceBytes : 0,
      format: (meta && (meta.format === 'pdf' ? 'pdf' : 'docx')),
      engine: (meta && meta.engine) || 'libreoffice',
      engineVersion: meta && meta.engineVersion,
      fontVersion: meta && meta.fontVersion,
      fonts: (meta && meta.fonts) || null,
      embeddedFonts: Array.isArray(meta && meta.embeddedFonts) ? meta.embeddedFonts.map(String) : [],
      pageCount: meta && meta.pageCount,
      pages: meta && meta.pages,
      layoutMs: meta && Number.isFinite(meta.layoutMs) ? meta.layoutMs : null,
      rssPeakKb: meta && Number.isFinite(meta.rssPeakKb) ? meta.rssPeakKb : null,
      createdAt: timestamp,
      lastAccessAt: timestamp,
      pdf: { file: PDF_FILE, bytes: pdfBuffer.length, sha256: pdfSha },
      searchable: false,
      text: null,
      pageFiles: {},
      degraded: null,
    };
    // 先做一次结构校验估算所需空间；PDF 落临时目录后再补 mtime 并写 meta。
    const prelim = normalizeMeta(candidate, key);
    if (!prelim) {
      throw previewError('office_preview_layout_failed', '缓存元数据无效');
    }
    const prelimMetaBytes = Buffer.byteLength(JSON.stringify(prelim), 'utf8') + 512;
    const needed = pdfBuffer.length + prelimMetaBytes + 256;
    if (!ensureSpace(needed, { excludeKey: key })) {
      throw previewError('office_preview_cache_full', '预览缓存空间不足，请稍后重试', {
        maxBytes,
      });
    }
    const target = entryDir(key);
    const tempDir = path.join(tmpDir, `entry-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`);
    fs.mkdirSync(tempDir, { recursive: true });
    try {
      const tempPdf = path.join(tempDir, PDF_FILE);
      writeFileDurable(tempPdf, pdfBuffer);
      const pdfStat = fs.statSync(tempPdf);
      candidate.pdf = { ...candidate.pdf, mtimeMs: pdfStat.mtimeMs };
      const normalized = normalizeMeta(candidate, key);
      if (!normalized) {
        throw previewError('office_preview_layout_failed', '缓存元数据无效');
      }
      const metaBuffer = Buffer.from(`${JSON.stringify(normalized, null, 2)}\n`, 'utf8');
      writeFileDurable(path.join(tempDir, META_FILE), metaBuffer);
      if (typeof isCurrent === 'function' && !isCurrent()) {
        fs.rmSync(tempDir, { recursive: true, force: true });
        return { ok: false, stale: true };
      }
      if (fs.existsSync(target)) {
        // 并发发布：已有有效条目则复用，不覆盖；损坏则单条失效后重试。
        const existing = getEntry(key, { verifyPdf: true, touch: false });
        if (existing.ok) {
          fs.rmSync(tempDir, { recursive: true, force: true });
          return { ok: true, meta: existing.meta, pdfBuffer: existing.pdfBuffer, reused: true };
        }
        invalidate(key, 'replace_corrupt');
      }
      fs.renameSync(tempDir, target);
      stats.published += 1;
      return { ok: true, meta: normalized, pdfBuffer, reused: false };
    } catch (error) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch (_) {
        /* ignore */
      }
      if (error && typeof error.code === 'string' && error.code.startsWith('office_preview_')) {
        throw error;
      }
      throw previewError('office_preview_layout_failed', '预览缓存发布失败', {
        reason: (error && error.code) || 'publish_failed',
      });
    }
  }

  function updateMeta(key, patch, { isCurrent = null } = {}) {
    const current = () => typeof isCurrent !== 'function' || isCurrent();
    if (!current()) return null;
    const meta = readMeta(key);
    if (!meta) return null;
    const next = normalizeMeta({ ...meta, ...patch, key, version: versionForKey(key) }, key);
    if (!next) return null;
    if (!current()) return null;
    try {
      writeMeta(key, next);
      return next;
    } catch (_) {
      return null;
    }
  }

  /**
   * 写入文本索引（计入缓存预算）；空间不足返回 stored:false，由上层降级为不可搜索。
   * isCurrent 用于防止过期回调把旧索引写回已被替换/失效的条目。
   */
  function writeTextIndex(key, index, { isCurrent = null } = {}) {
    init();
    const current = () => typeof isCurrent !== 'function' || isCurrent();
    if (!current()) return { stored: false, reason: 'stale' };
    const meta = readMeta(key);
    if (!meta) return { stored: false, reason: 'missing' };
    const payload = {
      schemaVersion: CACHE_SCHEMA_VERSION,
      pages: Array.isArray(index && index.pages) ? index.pages : [],
    };
    const buffer = Buffer.from(JSON.stringify(payload), 'utf8');
    const searchable = payload.pages.some(page => String(page.text || '').trim().length > 0);
    if (!ensureSpace(buffer.length + 512, { excludeKey: key })) {
      const degraded = updateMeta(
        key,
        { searchable: false, degraded: 'office_preview_cache_full' },
        { isCurrent: current }
      );
      return { stored: false, reason: 'cache_full', meta: degraded || meta };
    }
    if (!current()) return { stored: false, reason: 'stale' };
    try {
      atomicWriteFile(path.join(entryDir(key), TEXT_FILE), buffer);
    } catch (_) {
      return { stored: false, reason: 'write_failed', meta };
    }
    if (!current()) return { stored: false, reason: 'stale' };
    const textInfo = {
      file: TEXT_FILE,
      bytes: buffer.length,
      sha256: sha256Hex(buffer),
      pages: payload.pages.length,
    };
    const updated = updateMeta(
      key,
      {
        text: textInfo,
        searchable,
        degraded: searchable ? null : 'no_text_layer',
      },
      { isCurrent: current }
    );
    if (!updated) return { stored: false, reason: 'stale' };
    stats.textWritten += 1;
    return { stored: true, meta: updated, searchable };
  }

  function readTextIndex(key, meta) {
    const entry = meta || readMeta(key);
    if (!entry) return { ok: false, reason: 'corrupt' };
    if (!entry.searchable || !entry.text) {
      return { ok: false, reason: entry.degraded === 'no_text_layer' ? 'unavailable' : 'unavailable' };
    }
    let buffer;
    try {
      buffer = fs.readFileSync(path.join(entryDir(key), TEXT_FILE));
    } catch (_) {
      invalidate(key, 'text_missing');
      return { ok: false, reason: 'corrupt' };
    }
    if (entry.text.sha256 && sha256Hex(buffer) !== entry.text.sha256) {
      invalidate(key, 'text_sha_mismatch');
      return { ok: false, reason: 'corrupt' };
    }
    try {
      const parsed = JSON.parse(buffer.toString('utf8'));
      if (
        !parsed ||
        parsed.schemaVersion !== CACHE_SCHEMA_VERSION ||
        !Array.isArray(parsed.pages) ||
        parsed.pages.length !== entry.pageCount
      ) {
        invalidate(key, 'text_shape');
        return { ok: false, reason: 'corrupt' };
      }
      return { ok: true, index: parsed };
    } catch (_) {
      invalidate(key, 'text_json');
      return { ok: false, reason: 'corrupt' };
    }
  }

  function pageFileName(page, width) {
    return `p${String(page).padStart(3, '0')}-w${width}.png`;
  }

  function readPage(key, page, width) {
    const meta = readMeta(key);
    if (!meta) return { ok: false, reason: 'missing' };
    const name = pageFileName(page, width);
    const file = path.join(entryDir(key), PAGES_DIR, name);
    if (!fs.existsSync(file)) return { ok: false, reason: 'missing' };
    let buffer;
    try {
      buffer = fs.readFileSync(file);
    } catch (_) {
      return { ok: false, reason: 'missing' };
    }
    // 页文件哈希（写入时记录）能发现头部仍合法但像素数据被改坏的条目。
    const recorded = meta.pageFiles && meta.pageFiles[name];
    if (recorded) {
      if (buffer.length !== recorded.bytes || sha256Hex(buffer) !== recorded.sha256) {
        invalidate(key, 'page_sha_mismatch');
        return { ok: false, reason: 'corrupt' };
      }
    }
    const decoded = decodePng(buffer);
    if (!decoded || decoded.width !== width || decoded.height <= 0) {
      invalidate(key, 'page_corrupt');
      return { ok: false, reason: 'corrupt' };
    }
    return { ok: true, buffer, width: decoded.width, height: decoded.height };
  }

  /** 原子写入单页 PNG；空间不足返回 stored:false（上层仍可返回图像但明确不缓存）。 */
  function putPage(key, page, width, buffer, { isCurrent = null } = {}) {
    init();
    const meta = readMeta(key);
    if (!meta) return { stored: false, reason: 'missing' };
    const decoded = decodePng(buffer);
    if (!decoded || decoded.width !== width) {
      return { stored: false, reason: 'invalid_png' };
    }
    if (!ensureSpace(buffer.length + 64, { excludeKey: key })) {
      return { stored: false, reason: 'cache_full' };
    }
    if (typeof isCurrent === 'function' && !isCurrent()) {
      return { stored: false, reason: 'stale' };
    }
    try {
      const pagesDir = path.join(entryDir(key), PAGES_DIR);
      fs.mkdirSync(pagesDir, { recursive: true });
      const name = pageFileName(page, width);
      atomicWriteFile(path.join(pagesDir, name), buffer);
      const pageFiles = {
        ...(meta.pageFiles || {}),
        [name]: { bytes: buffer.length, sha256: sha256Hex(buffer) },
      };
      updateMeta(key, { pageFiles });
      stats.pagesWritten += 1;
      return { stored: true };
    } catch (_) {
      return { stored: false, reason: 'write_failed' };
    }
  }

  function readIdentity() {
    init();
    try {
      const file = path.join(rootDir, 'engine-identity.json');
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch (_) {
      return null;
    }
  }

  function writeIdentity(identity) {
    init();
    try {
      atomicWriteFile(
        path.join(rootDir, 'engine-identity.json'),
        Buffer.from(`${JSON.stringify(identity, null, 2)}\n`, 'utf8')
      );
      return true;
    } catch (_) {
      return false;
    }
  }

  function statsSnapshot() {
    init();
    const keys = listKeys();
    return {
      ...stats,
      entries: keys.length,
      bytes: totalBytes(null),
      maxBytes,
      ttlMs,
      pinned: pinned.size,
    };
  }

  return {
    rootDir,
    entriesDir,
    tmpDir,
    workDir,
    maxBytes,
    ttlMs,
    init,
    listKeys,
    entryDir,
    readMeta,
    isPdfStatValid,
    getEntry,
    touch,
    publishEntry,
    updateMeta,
    writeTextIndex,
    readTextIndex,
    readPage,
    putPage,
    invalidate,
    pin,
    unpin,
    isPinned,
    ensureSpace,
    sweepExpired,
    totalBytes,
    readIdentity,
    writeIdentity,
    stats: statsSnapshot,
  };
}

module.exports = {
  CACHE_SCHEMA_VERSION,
  DEFAULT_MAX_BYTES,
  DEFAULT_TTL_MS,
  VERSION_PREFIX,
  versionForKey,
  keyFromVersion,
  isVersion,
  normalizeMeta,
  createPreviewCache,
};
