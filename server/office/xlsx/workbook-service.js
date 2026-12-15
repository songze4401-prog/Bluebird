/* global module, Buffer, process */
/**
 * 阶段 6C2：XLSX 只读摘要 / 工作表窗口服务。
 *
 * 边界（任务书 §C/§D）：
 *   - 只处理交付路由已确认归属、清单与字节哈希的 XLSX 原件；
 *   - 首次重型容器校验与结构提取在可终止 Worker；按「实际字节 SHA-256 + 提取器版本」
 *     缓存验证/解析结果，后续页不重复解压整本 XLSX；
 *   - 全服务同一时刻最多 1 个在途解析；相同键并发只启动一次，其余等待同一结果；
 *   - 缓存仅内存：总预算 32 MiB、空闲 5 分钟、LRU；单条超过 8 MiB 或总预算的条目
 *     绕过缓存；不写磁盘、不进备份、无新依赖；
 *   - 响应严格按 512 KiB UTF-8 预算裁剪：文本/标题按完整 Unicode 字符截断并标记，
 *     必要时减少实际返回行数并推进游标，至少保留一行（若请求有数据行）。
 */
const crypto = require('crypto');
const v8 = require('v8');
const { performance } = require('perf_hooks');
const { OfficeError } = require('../errors');
const workbookSpec = require('../workbook-spec');
const container = require('./container');
const workbookWorkerClient = require('./workbook-worker-client');

const INDEX_VERSION = `xlsx-extract-v${container.EXTRACT_VERSION}`;
const MAX_CACHE_BYTES = 32 * 1024 * 1024;
const MAX_ENTRY_BYTES = 8 * 1024 * 1024;
const CACHE_IDLE_MS = 5 * 60 * 1000;
const PARSE_TIMEOUT_MS = 15000;
const WAIT_TIMEOUT_MS = 20000;
const PARSE_CONCURRENCY = 1;

const MAX_RESPONSE_BYTES = 512 * 1024;
const MAX_CELL_TEXT_BYTES = 4096;
const MAX_TITLE_BYTES = 256;
const MAX_ROW_LIMIT = 100;
const MAX_COL_LIMIT = 32;
const MAX_WINDOW_CELLS = 2000;
const MAX_SHEETS = container.MAX_SHEETS;

const QUERY_DEFAULTS = Object.freeze({
  sheetIndex: 0,
  rowOffset: 0,
  rowLimit: 50,
  colOffset: 0,
  colLimit: 12,
});
const QUERY_KEYS = Object.freeze([
  'version',
  'sheetIndex',
  'rowOffset',
  'rowLimit',
  'colOffset',
  'colLimit',
]);

function queryInvalid(message, details = {}) {
  return new OfficeError('office_workbook_query_invalid', message, 400, details);
}

function staleVersion(currentVersion, supplied) {
  return new OfficeError('office_workbook_version_stale', '工作簿版本已过期，请重新获取摘要', 409, {
    currentVersion,
    version: currentVersion,
    suppliedVersion: supplied || null,
  });
}

function timeoutError(message = '工作簿解析超时') {
  return new OfficeError('office_timeout', message, 504);
}

function cancelledError() {
  return new OfficeError('office_cancelled', '工作簿解析已取消', 409);
}

function workbookVersionOf(buffer) {
  return `wb1_${crypto.createHash('sha256').update(buffer).digest('hex')}`;
}

/** 512 KiB 响应预算；长文本/标题按完整 Unicode 码点截断，不劈开代理对。 */
function truncateToUtf8Bytes(value, maxBytes) {
  const text = String(value);
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated: false };
  let out = '';
  let bytes = 0;
  for (const char of text) {
    const size = Buffer.byteLength(char, 'utf8');
    if (bytes + size > maxBytes) break;
    out += char;
    bytes += size;
  }
  return { text: out, truncated: true };
}

function decimalParts(value) {
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(String(value));
  if (!match) throw new Error('数值格式无效');
  const intPart = match[2];
  const fracPart = match[3] || '';
  const exponent = match[4] ? Number(match[4]) : 0;
  return {
    negative: match[1] === '-',
    digits: intPart + fracPart,
    point: intPart.length + exponent,
  };
}

/** 按十进制字面量 half away from zero 舍入到 decimals 位，返回正 BigInt。 */
function roundedMagnitude(value, decimals) {
  const absolute = Math.abs(value);
  const { digits, point } = decimalParts(absolute);
  const raw = BigInt(digits);
  const shift = decimals + point - digits.length;
  if (shift >= 0) return raw * 10n ** BigInt(shift);
  const divisor = 10n ** BigInt(-shift);
  let quotient = raw / divisor;
  const remainder = raw % divisor;
  if (remainder * 2n >= divisor) quotient += 1n;
  return quotient;
}

function formatMoney(value) {
  const rounded = roundedMagnitude(value, 2);
  const negative = value < 0 && rounded !== 0n;
  const text = rounded.toString().padStart(3, '0');
  const intPart = text.slice(0, -2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${negative ? '-' : ''}¥${intPart}.${text.slice(-2)}`;
}

function formatPercent(value) {
  // 0.0#%：百分比最多两位小数 → 原值放大 10000 倍后 half away 舍入。
  const rounded = roundedMagnitude(value, 4);
  const negative = value < 0 && rounded !== 0n;
  const text = rounded.toString().padStart(3, '0');
  const intPart = text.slice(0, -2);
  const twoDigits = text.slice(-2);
  const fraction = twoDigits[1] === '0' ? twoDigits[0] : twoDigits;
  return `${negative ? '-' : ''}${intPart}.${fraction}%`;
}

function normalizeZero(value) {
  return Object.is(value, -0) ? 0 : value;
}

function formatNumeric(value, kind) {
  if (kind === 'money') return formatMoney(value);
  if (kind === 'percent') return formatPercent(value);
  return String(normalizeZero(value));
}

function cellToJson(compact, maxTextBytes = MAX_CELL_TEXT_BYTES) {
  if (!compact) return null;
  const kind = compact[0];
  let value = compact[1];
  if (typeof value === 'number') value = normalizeZero(value);
  switch (kind) {
    case 'text': {
      const cut = truncateToUtf8Bytes(String(value), maxTextBytes);
      return cut.truncated
        ? { type: 'text', value: cut.text, text: cut.text, truncated: true }
        : { type: 'text', value: cut.text, text: cut.text };
    }
    case 'number':
    case 'money':
    case 'percent':
      return { type: kind, value, text: formatNumeric(value, kind) };
    case 'date': {
      const iso = workbookSpec.serialToDateString(value);
      if (iso) return { type: 'date', value: iso, text: iso };
      return { type: 'unknown', value, text: String(value) };
    }
    case 'boolean':
      return { type: 'boolean', value: value === true, text: value === true ? 'TRUE' : 'FALSE' };
    case 'error':
      return { type: 'error', value: String(value), text: String(value) };
    default:
      return { type: 'unknown', value, text: String(value) };
  }
}

function totalToJson(total) {
  if (total.kind === 'error') {
    const value = String(total.value);
    return { op: total.op, type: 'error', value, text: value };
  }
  const value = normalizeZero(total.value);
  return { op: total.op, type: total.kind, value, text: formatNumeric(value, total.kind) };
}

function columnSummary(sheet, columnIndex) {
  const cut = truncateToUtf8Bytes(sheet.titles[columnIndex] || '', MAX_TITLE_BYTES);
  const summary = {
    title: cut.text,
    type: sheet.columnTypes[columnIndex] || 'unknown',
  };
  if (cut.truncated) summary.titleTruncated = true;
  return summary;
}

function buildSummarySheets(sheets) {
  return sheets.map((sheet, sheetIndex) => ({
    sheetIndex,
    name: sheet.name,
    rowCount: sheet.rowCount,
    columnCount: sheet.columnCount,
    columns: Array.from({ length: sheet.columnCount }, (_, col) => columnSummary(sheet, col)),
    freezeHeader: sheet.freezeHeader === true,
    autoFilter: sheet.autoFilter === true,
    hasTotals: sheet.hasTotals === true,
  }));
}

function buildSummary(sheets) {
  return { sheets: buildSummarySheets(sheets) };
}

/** 严格解析窗口查询：单值、规范十进制整数、上限在解析工作簿前拒绝。 */
function parseWindowQuery(query) {
  if (!query || typeof query !== 'object' || Array.isArray(query)) {
    throw queryInvalid('查询参数必须是对象', { field: 'query' });
  }
  for (const key of Object.keys(query)) {
    if (!QUERY_KEYS.includes(key)) {
      throw queryInvalid('不支持的查询参数', { field: key });
    }
    const raw = query[key];
    if (Array.isArray(raw) || (raw !== null && typeof raw === 'object')) {
      throw queryInvalid('查询参数必须且只能出现一次', { field: key });
    }
  }
  const rawVersion = query.version;
  if (
    typeof rawVersion !== 'string' ||
    !rawVersion ||
    rawVersion.length > 128 ||
    /\s/.test(rawVersion)
  ) {
    throw queryInvalid('version 必填且必须是单个非空版本标识', { field: 'version' });
  }
  const parseInteger = (field, { min, max, fallback }) => {
    const raw = query[field];
    if (raw === undefined) {
      if (fallback !== undefined) return fallback;
      throw queryInvalid(`${field} 必填`, { field });
    }
    let value;
    if (typeof raw === 'number') {
      // 仅内部程序化调用可直接传安全整数；HTTP 查询值始终是字符串并走严格正则。
      if (!Number.isSafeInteger(raw) || raw < 0) {
        throw queryInvalid(`${field} 必须是规范的十进制非负整数`, { field });
      }
      value = raw;
    } else {
      if (typeof raw !== 'string' || !/^(?:0|[1-9][0-9]*)$/.test(raw)) {
        throw queryInvalid(`${field} 必须是规范的十进制非负整数`, { field });
      }
      value = Number(raw);
      if (!Number.isSafeInteger(value)) {
        throw queryInvalid(`${field} 超出安全整数范围`, { field });
      }
    }
    if (value < min || (Number.isFinite(max) && value > max)) {
      throw queryInvalid(`${field} 超出允许范围`, {
        field,
        min,
        ...(Number.isFinite(max) ? { max } : {}),
      });
    }
    return value;
  };
  const sheetIndex = parseInteger('sheetIndex', {
    min: 0,
    max: MAX_SHEETS - 1,
    fallback: QUERY_DEFAULTS.sheetIndex,
  });
  const rowOffset = parseInteger('rowOffset', {
    min: 0,
    max: Number.MAX_SAFE_INTEGER,
    fallback: QUERY_DEFAULTS.rowOffset,
  });
  const rowLimit = parseInteger('rowLimit', {
    min: 1,
    max: MAX_ROW_LIMIT,
    fallback: QUERY_DEFAULTS.rowLimit,
  });
  const colOffset = parseInteger('colOffset', {
    min: 0,
    max: Number.MAX_SAFE_INTEGER,
    fallback: QUERY_DEFAULTS.colOffset,
  });
  const colLimit = parseInteger('colLimit', {
    min: 1,
    max: MAX_COL_LIMIT,
    fallback: QUERY_DEFAULTS.colLimit,
  });
  if (rowLimit * colLimit > MAX_WINDOW_CELLS) {
    throw queryInvalid(`单次最多请求 ${MAX_WINDOW_CELLS} 个数据单元格`, {
      field: 'rowLimit',
      rowLimit,
      colLimit,
      maxCells: MAX_WINDOW_CELLS,
    });
  }
  return {
    version: rawVersion,
    sheetIndex,
    rowOffset,
    rowLimit,
    colOffset,
    colLimit,
  };
}

function buildWindowResponse(sheet, query, sheetIndex, version) {
  const windowColumns = Math.min(query.colLimit, Math.max(0, sheet.columnCount - query.colOffset));
  const columns = Array.from({ length: windowColumns }, (_, offset) =>
    columnSummary(sheet, query.colOffset + offset)
  );
  let windowTotals = null;
  if (windowColumns > 0) {
    const slice = [];
    let any = false;
    for (let offset = 0; offset < windowColumns; offset += 1) {
      const total = sheet.totals[query.colOffset + offset];
      if (total) {
        any = true;
        slice.push(totalToJson(total));
      } else {
        slice.push(null);
      }
    }
    if (any) windowTotals = slice;
  }
  const availableRows = Math.max(0, sheet.rowCount - query.rowOffset);
  const maxTake = Math.min(query.rowLimit, availableRows);
  const nextColOffset =
    windowColumns > 0 && query.colOffset + windowColumns < sheet.columnCount
      ? query.colOffset + windowColumns
      : null;

  const makeBody = (take, maxTextBytes = MAX_CELL_TEXT_BYTES) => {
    const rows = [];
    for (let rowOffset = 0; rowOffset < take; rowOffset += 1) {
      const source = sheet.rows[query.rowOffset + rowOffset];
      const row = new Array(windowColumns);
      for (let col = 0; col < windowColumns; col += 1) {
        const cell = source ? source[query.colOffset + col] : null;
        row[col] = cellToJson(cell, maxTextBytes);
      }
      rows.push(row);
    }
    const body = {
      version,
      sheetIndex,
      rowOffset: query.rowOffset,
      colOffset: query.colOffset,
      windowRows: take,
      windowColumns,
      rowCount: sheet.rowCount,
      columnCount: sheet.columnCount,
      columns,
      rows,
      nextRowOffset:
        take > 0 && query.rowOffset + take < sheet.rowCount ? query.rowOffset + take : null,
      nextColOffset,
    };
    if (windowTotals) body.totals = windowTotals;
    return body;
  };

  if (windowColumns === 0) {
    const body = makeBody(0);
    body.nextColOffset = null;
    return body;
  }
  if (maxTake === 0) return makeBody(0);

  const full = makeBody(maxTake);
  if (Buffer.byteLength(JSON.stringify(full), 'utf8') <= MAX_RESPONSE_BYTES) return full;

  // 先二分查找可容纳的最大行数；始终至少保留 1 行，避免长行造成 0 行死循环。
  let best = null;
  let low = 1;
  let high = maxTake;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = makeBody(mid);
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= MAX_RESPONSE_BYTES) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  if (best) return best;
  // 单行仍超 512 KiB 的极端转义场景：进一步缩短单元格显示文本，但仍返回一行。
  let cap = MAX_CELL_TEXT_BYTES;
  while (cap > 64) {
    cap = Math.floor(cap / 2);
    const candidate = makeBody(1, cap);
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= MAX_RESPONSE_BYTES) return candidate;
  }
  return makeBody(1, 64);
}

function defaultMeasureEntry({ summary, sheets }) {
  return v8.serialize({ summary, sheets }).byteLength;
}

function mapParseError(error) {
  if (error instanceof OfficeError) return error;
  return new OfficeError('office_workbook_parse_failed', '工作簿解析失败', 500, {
    reason: (error && error.code) || null,
  });
}

function createWorkbookPreviewService(options = {}) {
  const maxCacheBytes = Number.isInteger(options.maxCacheBytes)
    ? Math.max(0, options.maxCacheBytes)
    : MAX_CACHE_BYTES;
  const maxEntryBytes = Number.isInteger(options.maxEntryBytes)
    ? Math.max(0, options.maxEntryBytes)
    : MAX_ENTRY_BYTES;
  const idleMs = Number.isFinite(options.idleMs) ? Math.max(0, options.idleMs) : CACHE_IDLE_MS;
  const parseTimeoutMs = Number.isFinite(options.parseTimeoutMs)
    ? Math.max(1, options.parseTimeoutMs)
    : PARSE_TIMEOUT_MS;
  const waiterTimeoutMs = Number.isFinite(options.waiterTimeoutMs)
    ? Math.max(1, options.waiterTimeoutMs)
    : WAIT_TIMEOUT_MS;
  const parseConcurrency = Number.isInteger(options.parseConcurrency)
    ? Math.max(1, options.parseConcurrency)
    : PARSE_CONCURRENCY;
  const runner =
    typeof options.workerRunner === 'function'
      ? options.workerRunner
      : args => workbookWorkerClient.extractWorkbookInWorker(args);
  const workerTest = options.workerTest && typeof options.workerTest === 'object' ? options.workerTest : null;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const measureEntry =
    typeof options.measureEntry === 'function' ? options.measureEntry : defaultMeasureEntry;

  const cache = new Map();
  const inflight = new Map();
  const queue = [];
  let cacheBytes = 0;
  let active = 0;
  const stats = {
    hits: 0,
    misses: 0,
    parses: 0,
    parseErrors: 0,
    bypassed: 0,
    evictions: 0,
    expired: 0,
    waiterTimeouts: 0,
    waiterCancels: 0,
    abandoned: 0,
    lateIgnored: 0,
    lastParseMs: null,
    lastEntryBytes: null,
  };

  function removeEntry(key) {
    const entry = cache.get(key);
    if (!entry) return;
    cache.delete(key);
    cacheBytes -= entry.entryBytes;
    if (cacheBytes < 0) cacheBytes = 0;
  }

  function pruneExpired() {
    const current = now();
    for (const [key, entry] of Array.from(cache.entries())) {
      if (current - entry.lastAccess > idleMs) {
        removeEntry(key);
        stats.expired += 1;
      }
    }
  }

  function cacheGet(key) {
    pruneExpired();
    const entry = cache.get(key);
    if (!entry) return null;
    const current = now();
    if (current - entry.lastAccess > idleMs) {
      removeEntry(key);
      stats.expired += 1;
      return null;
    }
    // LRU：访问后移到 Map 尾部。
    cache.delete(key);
    entry.lastAccess = current;
    cache.set(key, entry);
    return entry;
  }

  function cacheSet(key, summary, sheets, entryBytes) {
    pruneExpired();
    if (entryBytes > maxEntryBytes || entryBytes > maxCacheBytes) return false;
    while (cache.size > 0 && cacheBytes + entryBytes > maxCacheBytes) {
      const oldest = cache.keys().next().value;
      removeEntry(oldest);
      stats.evictions += 1;
    }
    if (cacheBytes + entryBytes > maxCacheBytes) return false;
    removeEntry(key);
    const current = now();
    cache.set(key, {
      key,
      summary,
      sheets,
      entryBytes,
      lastAccess: current,
      createdAt: current,
    });
    cacheBytes += entryBytes;
    return true;
  }

  function abandonJob(job) {
    if (!job || (job.state !== 'queued' && job.state !== 'running')) return;
    const wasQueued = job.state === 'queued';
    job.state = 'abandoned';
    stats.abandoned += 1;
    if (wasQueued) {
      const index = queue.indexOf(job);
      if (index >= 0) queue.splice(index, 1);
    } else if (job.controller) {
      job.controller.abort();
    }
    if (inflight.get(job.key) === job) inflight.delete(job.key);
  }

  function afterWaiterRemoved(job) {
    if (job.waiters.size === 0) abandonJob(job);
  }

  function addWaiter(job, requestOptions = {}) {
    return new Promise((resolve, reject) => {
      if (requestOptions.signal && requestOptions.signal.aborted) {
        reject(cancelledError());
        return;
      }
      const waiter = {
        settled: false,
        timer: null,
        abortHandler: null,
        signal: requestOptions.signal || null,
        settle(error, value) {
          if (waiter.settled) return;
          waiter.settled = true;
          if (waiter.timer) clearTimeout(waiter.timer);
          if (waiter.signal && waiter.abortHandler) {
            waiter.signal.removeEventListener('abort', waiter.abortHandler);
          }
          job.waiters.delete(waiter);
          if (error) reject(error);
          else resolve(value);
        },
      };
      waiter.abortHandler = () => {
        stats.waiterCancels += 1;
        waiter.settle(cancelledError());
        afterWaiterRemoved(job);
      };
      const waitMs =
        Number.isFinite(requestOptions.timeoutMs) && requestOptions.timeoutMs > 0
          ? requestOptions.timeoutMs
          : waiterTimeoutMs;
      waiter.timer = setTimeout(() => {
        stats.waiterTimeouts += 1;
        waiter.settle(timeoutError());
        afterWaiterRemoved(job);
      }, waitMs);
      if (waiter.signal) waiter.signal.addEventListener('abort', waiter.abortHandler, { once: true });
      job.waiters.add(waiter);
    });
  }

  async function runJob(job) {
    const startedAt = performance.now();
    const controller = new AbortController();
    job.controller = controller;
    try {
      const result = await runner({
        buffer: job.buffer,
        timeoutMs: parseTimeoutMs,
        signal: controller.signal,
        ...(workerTest ? { test: workerTest } : {}),
      });
      const elapsedMs = performance.now() - startedAt;
      if (job.state === 'abandoned') {
        stats.lateIgnored += 1;
        return { ok: false, abandoned: true, error: cancelledError() };
      }
      if (!result || !Array.isArray(result.sheets)) {
        throw new OfficeError('office_workbook_parse_failed', '工作簿结构无效', 500);
      }
      const summary = buildSummary(result.sheets);
      const entryBytes = measureEntry({ summary, sheets: result.sheets });
      let cached = false;
      if (entryBytes <= maxEntryBytes && entryBytes <= maxCacheBytes) {
        cached = cacheSet(job.key, summary, result.sheets, entryBytes);
      }
      if (!cached) stats.bypassed += 1;
      stats.parses += 1;
      stats.lastParseMs = Number(elapsedMs.toFixed(2));
      stats.lastEntryBytes = entryBytes;
      if (inflight.get(job.key) === job) inflight.delete(job.key);
      return {
        ok: true,
        data: { summary, sheets: result.sheets, version: job.version, cached },
      };
    } catch (error) {
      if (job.state === 'abandoned') {
        stats.lateIgnored += 1;
        return { ok: false, abandoned: true, error: cancelledError() };
      }
      if (inflight.get(job.key) === job) inflight.delete(job.key);
      stats.parseErrors += 1;
      return { ok: false, error: mapParseError(error) };
    }
  }

  function pump() {
    while (active < parseConcurrency && queue.length > 0) {
      const job = queue.shift();
      if (!job || job.state !== 'queued') continue;
      if (!job.waiters || job.waiters.size === 0) {
        job.state = 'abandoned';
        if (inflight.get(job.key) === job) inflight.delete(job.key);
        continue;
      }
      active += 1;
      job.state = 'running';
      runJob(job).then(outcome => {
        // 先释放并发槽并更新统计，再通知等待者：await 返回后 active/queued 已归零。
        active = Math.max(0, active - 1);
        if (job.state !== 'abandoned') {
          if (outcome && outcome.ok === true) {
            job.state = 'done';
            for (const waiter of Array.from(job.waiters)) waiter.settle(null, outcome.data);
          } else {
            job.state = 'failed';
            const error = (outcome && outcome.error) || mapParseError(null);
            for (const waiter of Array.from(job.waiters)) waiter.settle(error);
          }
        }
        pump();
      });
    }
  }

  async function ensureParsed(file, requestOptions = {}) {
    if (!file || !Buffer.isBuffer(file.bytes) || file.bytes.length === 0) {
      throw new OfficeError('office_format_mismatch', 'XLSX 内容为空', 409);
    }
    if (requestOptions.signal && requestOptions.signal.aborted) throw cancelledError();
    if (requestOptions.timeoutMs !== undefined) {
      if (
        typeof requestOptions.timeoutMs !== 'number' ||
        !Number.isFinite(requestOptions.timeoutMs) ||
        requestOptions.timeoutMs <= 0
      ) {
        throw timeoutError();
      }
    }
    const hash = crypto.createHash('sha256').update(file.bytes).digest('hex');
    const key = `${INDEX_VERSION}:${hash}`;
    const version = `wb1_${hash}`;
    const cached = cacheGet(key);
    if (cached) {
      stats.hits += 1;
      return { summary: cached.summary, sheets: cached.sheets, version, cached: true };
    }
    stats.misses += 1;
    let job = inflight.get(key);
    const created = !job;
    if (!job) {
      job = {
        key,
        version,
        buffer: file.bytes,
        waiters: new Set(),
        state: 'queued',
        controller: null,
      };
      inflight.set(key, job);
      queue.push(job);
    }
    const pending = addWaiter(job, requestOptions);
    if (created) pump();
    return pending;
  }

  async function preview(file, requestOptions = {}) {
    const entry = await ensureParsed(file, requestOptions);
    return { kind: 'workbook', version: entry.version, sheets: entry.summary.sheets };
  }

  function previewFromEntry(entry, version) {
    return { kind: 'workbook', version: version || entry.version, sheets: entry.summary.sheets };
  }

  function windowFromEntry(entry, normalizedQuery, version) {
    const normalized = normalizedQuery;
    if (!normalized || typeof normalized !== 'object' || typeof normalized.sheetIndex !== 'number') {
      throw queryInvalid('窗口查询尚未规范化', { field: 'query' });
    }
    if (normalized.version !== version) throw staleVersion(version, normalized.version);
    const sheet = entry.sheets[normalized.sheetIndex];
    if (!sheet) {
      throw queryInvalid('工作表索引超出范围', {
        field: 'sheetIndex',
        sheetIndex: normalized.sheetIndex,
        sheetCount: entry.sheets.length,
      });
    }
    return buildWindowResponse(sheet, normalized, normalized.sheetIndex, version);
  }

  function statsSnapshot() {
    pruneExpired();
    return {
      ...stats,
      cacheEntries: cache.size,
      cacheBytes,
      maxCacheBytes,
      idleMs,
      maxEntryBytes,
      active,
      queued: queue.length,
      inFlight: inflight.size,
      extractVersion: INDEX_VERSION,
    };
  }

  function clearCache() {
    cache.clear();
    cacheBytes = 0;
  }

  return {
    INDEX_VERSION,
    ensureParsed,
    preview,
    previewFromEntry,
    windowFromEntry,
    parseWindowQuery,
    versionOf: workbookVersionOf,
    buildSummary,
    stats: statsSnapshot,
    clearCache,
  };
}

let sharedService = null;
function getSharedWorkbookService() {
  if (!sharedService) sharedService = createWorkbookPreviewService();
  return sharedService;
}

module.exports = {
  INDEX_VERSION,
  MAX_CACHE_BYTES,
  MAX_ENTRY_BYTES,
  CACHE_IDLE_MS,
  PARSE_TIMEOUT_MS,
  PARSE_CONCURRENCY,
  MAX_RESPONSE_BYTES,
  MAX_CELL_TEXT_BYTES,
  MAX_TITLE_BYTES,
  MAX_ROW_LIMIT,
  MAX_COL_LIMIT,
  MAX_WINDOW_CELLS,
  QUERY_DEFAULTS,
  status: 'ready',
  truncateToUtf8Bytes,
  formatMoney,
  formatPercent,
  cellToJson,
  totalToJson,
  parseWindowQuery,
  buildWindowResponse,
  workbookVersionOf,
  staleVersion,
  createWorkbookPreviewService,
  getSharedWorkbookService,
};
