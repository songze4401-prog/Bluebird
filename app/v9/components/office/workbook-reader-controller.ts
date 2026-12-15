/**
 * 阶段 6C3：内置 XLSX 只读网格控制器（与 UI 解耦，可确定性单测）。
 *
 * 职责：
 *   - 每次进入阅读器都重新 GET /preview 取摘要与不透明版本（重新授权）；
 *   - 只按当前视口请求 /sheet-window：同键合并、优先视口、正常最多 2 个在途窗口，
 *     低内存 1 个且不预取；被取消的传输真正结束后才归还并发槽；
 *   - 核对响应版本/工作表/偏移/实际矩形/行数/列数/游标/合计；按真实矩形写入，
 *     每个列块独立追踪覆盖区间，绝不按请求行数跳页，防止游标不前进/空行死循环；
 *   - 会话内有界 LRU（普通 6 块 / 3 MiB，低内存 2 块 / 1 MiB，按序列化字节估算，
 *     不是设备 RSS）；视口覆盖的块受保护，避免大视口互相驱逐造成请求风暴；
 *   - 409 version_stale 立即清空旧数据，重取摘要后最多自动重试一次；
 *     401/403/404/撤销/原件失效立即清屏；网络错误保留合法内容并允许局部重试；
 *   - dispose 清空缓存、请求、订阅与视图引用，不写任何持久存储。
 *
 * 不直接 fetch：所有网络访问经 V9OfficeSource（lib/api → lib/adapters）。
 */
import type {
  V9OfficePreviewView,
  V9OfficeSource,
  V9OfficeWorkbookCapabilities,
  V9OfficeWorkbookCell,
  V9OfficeWorkbookColumn,
  V9OfficeWorkbookSheet,
  V9OfficeWorkbookTotal,
  V9OfficeWorkbookWindowView,
} from '../../backend/types';
import { isFatalAccessError, isUnsupportedError } from './reader-controller';

export const WORKBOOK_DEFAULT_ROW_LIMIT = 50;
export const WORKBOOK_DEFAULT_COL_LIMIT = 12;
export const WORKBOOK_MAX_ROW_LIMIT = 100;
export const WORKBOOK_MAX_COL_LIMIT = 32;
export const WORKBOOK_MAX_WINDOW_CELLS = 2000;
export const WORKBOOK_MAX_CONCURRENT = 2;
export const WORKBOOK_LOW_MEMORY_CONCURRENT = 1;
export const WORKBOOK_CACHE_MAX_ENTRIES = 6;
export const WORKBOOK_CACHE_MAX_BYTES = 3 * 1024 * 1024;
export const WORKBOOK_LOW_MEMORY_CACHE_ENTRIES = 2;
export const WORKBOOK_LOW_MEMORY_CACHE_BYTES = 1024 * 1024;

export type WorkbookReaderPhase = 'loading' | 'ready' | 'error' | 'unsupported' | 'fatal';

export interface WorkbookViewport {
  /** 数据行偏移（0 起，不含表头/合计）。 */
  rowStart: number;
  rowEnd: number;
  colStart: number;
  colEnd: number;
  /** 合计行是否可见（用于按需读取整表合计缓存）。 */
  includeTotals: boolean;
}

export interface WorkbookChunkError {
  key: string;
  sheetIndex: number;
  rowOffset: number;
  rowLimit: number;
  colOffset: number;
  colLimit: number;
  message: string;
  code: string | null;
  retryable: boolean;
}

export interface WorkbookReaderSnapshot {
  phase: WorkbookReaderPhase;
  message: string | null;
  code: string | null;
  fatal: boolean;
  canRetry: boolean;
  canRefresh: boolean;
  refreshing: boolean;
  staleRetryUsed: boolean;
  version: string | null;
  sheets: V9OfficeWorkbookSheet[];
  sheetIndex: number;
  rowCount: number;
  columnCount: number;
  columns: V9OfficeWorkbookColumn[];
  freezeHeader: boolean;
  autoFilter: boolean;
  hasTotals: boolean;
  viewport: WorkbookViewport | null;
  /** 每列合计：undefined 未加载，null 该列无合计，对象为缓存合计（含 op）。 */
  totals: (V9OfficeWorkbookTotal | null | undefined)[];
  chunkErrors: Record<string, WorkbookChunkError>;
  revision: number;
  inFlight: number;
  pending: number;
  activeTransports: number;
  cacheEntries: number;
  cacheBytes: number;
  cacheMaxEntries: number;
  cacheMaxBytes: number;
  lowMemory: boolean;
  peakConcurrent: number;
  windowRequests: number;
  previewRequests: number;
}

export interface WorkbookReaderControllerOptions {
  source: V9OfficeSource;
  taskId: string;
  fileId: string;
  capability: V9OfficeWorkbookCapabilities | null;
  lowMemory?: boolean;
}

export type WorkbookCellLookup =
  | { status: 'ok'; cell: V9OfficeWorkbookCell | null }
  | { status: 'loading' }
  | { status: 'error'; message: string; retryKey: string; retryable: boolean };

export type WorkbookTotalLookup =
  | { status: 'ok'; total: V9OfficeWorkbookTotal | null }
  | { status: 'loading' }
  | { status: 'error'; message: string; retryKey: string; retryable: boolean };

export interface WorkbookBlockLimits {
  rowLimit: number;
  colLimit: number;
  maxRows: number;
  maxColumns: number;
  maxCells: number;
}

function finiteInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

/** 窗口分块尺寸：默认 50×12，能力与本地上限取较小值，乘积不超过 maxCells。 */
export function resolveWorkbookBlockLimits(
  capability: V9OfficeWorkbookCapabilities | null | undefined
): WorkbookBlockLimits {
  const maxRows = finiteInt(
    capability?.maxRows,
    WORKBOOK_MAX_ROW_LIMIT,
    1,
    WORKBOOK_MAX_ROW_LIMIT
  );
  const maxColumns = finiteInt(
    capability?.maxColumns,
    WORKBOOK_MAX_COL_LIMIT,
    1,
    WORKBOOK_MAX_COL_LIMIT
  );
  const maxCells = finiteInt(
    capability?.maxCells,
    WORKBOOK_MAX_WINDOW_CELLS,
    1,
    WORKBOOK_MAX_WINDOW_CELLS
  );
  let rowLimit = Math.min(WORKBOOK_DEFAULT_ROW_LIMIT, maxRows);
  let colLimit = Math.min(WORKBOOK_DEFAULT_COL_LIMIT, maxColumns);
  while (rowLimit * colLimit > maxCells) {
    if (colLimit > 1) colLimit -= 1;
    else if (rowLimit > 1) rowLimit -= 1;
    else break;
  }
  return { rowLimit, colLimit, maxRows, maxColumns, maxCells };
}

/** Excel 列字母：0→A、25→Z、26→AA、63→BL（最多 64 列）。 */
export function columnLetter(index: number): string {
  let n = Math.max(0, Math.floor(index));
  let out = '';
  do {
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return out;
}

/** UTF-8 字节长度（不依赖 Node Buffer；用于估算缓存条目序列化字节）。 */
export function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index += 1;
      } else {
        bytes += 3;
      }
    } else bytes += 3;
  }
  return bytes;
}

function errorField(error: unknown, key: string): unknown {
  if (!error || typeof error !== 'object') return undefined;
  return (error as Record<string, unknown>)[key];
}

function errorCode(error: unknown): string | null {
  const value = errorField(error, 'code');
  return typeof value === 'string' && value ? value : null;
}

function errorMessage(error: unknown): string | null {
  const value = errorField(error, 'message');
  return typeof value === 'string' && value ? value : null;
}

export function isWorkbookStaleError(error: unknown): boolean {
  return errorCode(error) === 'office_workbook_version_stale';
}

export function isWorkbookFatalError(error: unknown): boolean {
  return isFatalAccessError(error);
}

export function isWorkbookUnsupportedError(error: unknown): boolean {
  if (isUnsupportedError(error)) return true;
  return errorCode(error) === 'office_workbook_unsupported';
}

interface WindowRequestSpec {
  key: string;
  sheetIndex: number;
  rowOffset: number;
  rowLimit: number;
  colOffset: number;
  colLimit: number;
  totalsOnly: boolean;
  prefetch: boolean;
  priority: number;
}

interface WindowJob {
  spec: WindowRequestSpec;
  controller: AbortController;
  workbookEpoch: number;
  sheetEpoch: number;
  version: string;
  seq: number;
  aborted: boolean;
}

interface ChunkEntry {
  key: string;
  sheetIndex: number;
  rowOffset: number;
  colOffset: number;
  windowRows: number;
  windowColumns: number;
  rows: (V9OfficeWorkbookCell | null)[][];
  bytes: number;
  lastUsed: number;
}

interface SummaryView {
  version: string;
  sheets: V9OfficeWorkbookSheet[];
}

const CHUNK_ERROR = '该区域加载失败，点击重试';

function makeInitialSnapshot(lowMemory: boolean, maxEntries: number, maxBytes: number): WorkbookReaderSnapshot {
  return {
    phase: 'loading',
    message: null,
    code: null,
    fatal: false,
    canRetry: false,
    canRefresh: false,
    refreshing: false,
    staleRetryUsed: false,
    version: null,
    sheets: [],
    sheetIndex: 0,
    rowCount: 0,
    columnCount: 0,
    columns: [],
    freezeHeader: true,
    autoFilter: false,
    hasTotals: false,
    viewport: null,
    totals: [],
    chunkErrors: {},
    revision: 0,
    inFlight: 0,
    pending: 0,
    activeTransports: 0,
    cacheEntries: 0,
    cacheBytes: 0,
    cacheMaxEntries: maxEntries,
    cacheMaxBytes: maxBytes,
    lowMemory,
    peakConcurrent: 0,
    windowRequests: 0,
    previewRequests: 0,
  };
}

function isCellValue(value: unknown): value is string | number | boolean {
  if (typeof value === 'string' || typeof value === 'boolean') return true;
  return typeof value === 'number' && Number.isFinite(value);
}

function normalizeColumn(raw: unknown): V9OfficeWorkbookColumn | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const item = raw as Record<string, unknown>;
  if (typeof item.title !== 'string') return null;
  if (typeof item.type !== 'string' || !item.type) return null;
  const column: V9OfficeWorkbookColumn = { title: item.title, type: item.type };
  if (item.titleTruncated === true) column.titleTruncated = true;
  else if (item.titleTruncated !== undefined && item.titleTruncated !== false) return null;
  return column;
}

/** 校验并归一 /preview 的 kind=workbook 摘要；不合法返回 null。 */
export function validateWorkbookSummary(view: V9OfficePreviewView | null | undefined): SummaryView | null {
  if (!view || typeof view !== 'object') return null;
  if (view.kind !== 'workbook') return null;
  if (typeof view.version !== 'string' || !view.version || /\s/.test(view.version)) return null;
  if (view.version.length > 128) return null;
  if (!Array.isArray(view.sheets) || view.sheets.length < 1 || view.sheets.length > 8) return null;
  const sheets: V9OfficeWorkbookSheet[] = [];
  for (let index = 0; index < view.sheets.length; index += 1) {
    const raw = view.sheets[index] as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const item = raw as Record<string, unknown>;
    if (item.sheetIndex !== index) return null;
    if (typeof item.name !== 'string' || !item.name) return null;
    if (
      typeof item.rowCount !== 'number' ||
      !Number.isInteger(item.rowCount) ||
      item.rowCount < 0 ||
      item.rowCount > 10000
    ) {
      return null;
    }
    if (
      typeof item.columnCount !== 'number' ||
      !Number.isInteger(item.columnCount) ||
      item.columnCount < 1 ||
      item.columnCount > 64
    ) {
      return null;
    }
    if (!Array.isArray(item.columns) || item.columns.length !== item.columnCount) return null;
    const columns: V9OfficeWorkbookColumn[] = [];
    for (const rawColumn of item.columns) {
      const column = normalizeColumn(rawColumn);
      if (!column) return null;
      columns.push(column);
    }
    if (
      typeof item.freezeHeader !== 'boolean' ||
      typeof item.autoFilter !== 'boolean' ||
      typeof item.hasTotals !== 'boolean'
    ) {
      return null;
    }
    if (item.hasTotals && item.rowCount === 0) return null;
    sheets.push({
      sheetIndex: index,
      name: item.name,
      rowCount: item.rowCount,
      columnCount: item.columnCount,
      columns,
      freezeHeader: item.freezeHeader,
      autoFilter: item.autoFilter,
      hasTotals: item.hasTotals,
    });
  }
  return { version: view.version, sheets };
}

export class OfficeWorkbookReaderController {
  readonly taskId: string;
  readonly fileId: string;
  private readonly source: V9OfficeSource;
  private readonly capability: V9OfficeWorkbookCapabilities | null;
  private readonly limits: WorkbookBlockLimits;
  private readonly listeners = new Set<() => void>();
  private snapshot: WorkbookReaderSnapshot;
  private started = false;
  private disposed = false;

  private lowMemoryValue: boolean;
  private maxEntries: number;
  private maxBytes: number;
  private summaryController: AbortController | null = null;
  private summaryEpoch = 0;
  private workbookEpoch = 0;
  private sheetEpoch = 0;
  private requestSeq = 0;
  private accessClock = 0;
  private staleRefreshInFlight = false;
  private staleRetryUsed = false;
  private staleTarget: WindowRequestSpec | null = null;
  private previewRequests = 0;
  private windowRequests = 0;
  private activeTransports = 0;
  private peakConcurrent = 0;

  private versionValue: string | null = null;
  private sheetsValue: V9OfficeWorkbookSheet[] = [];
  private sheetIndexValue = 0;
  private viewportValue: WorkbookViewport | null = null;
  private viewportBySheet = new Map<number, WorkbookViewport>();
  private pendingCount = 0;

  private readonly chunks = new Map<string, ChunkEntry>();
  private readonly totalsBySheet = new Map<number, Map<number, V9OfficeWorkbookTotal | null>>();
  private readonly chunkErrors = new Map<string, WorkbookChunkError>();
  private readonly inFlight = new Map<string, WindowJob>();

  constructor(options: WorkbookReaderControllerOptions) {
    this.source = options.source;
    this.taskId = options.taskId;
    this.fileId = options.fileId;
    this.capability = options.capability;
    this.limits = resolveWorkbookBlockLimits(options.capability);
    this.lowMemoryValue = options.lowMemory === true;
    this.maxEntries = this.lowMemoryValue
      ? WORKBOOK_LOW_MEMORY_CACHE_ENTRIES
      : WORKBOOK_CACHE_MAX_ENTRIES;
    this.maxBytes = this.lowMemoryValue
      ? WORKBOOK_LOW_MEMORY_CACHE_BYTES
      : WORKBOOK_CACHE_MAX_BYTES;
    this.snapshot = makeInitialSnapshot(this.lowMemoryValue, this.maxEntries, this.maxBytes);
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): WorkbookReaderSnapshot => this.snapshot;

  stats() {
    return {
      disposed: this.disposed,
      inFlight: this.inFlight.size,
      activeTransports: this.activeTransports,
      pending: this.pendingCount,
      cacheEntries: this.chunks.size,
      cacheBytes: this.sumBytes(),
      cacheMaxEntries: this.maxEntries,
      cacheMaxBytes: this.maxBytes,
      peakConcurrent: this.peakConcurrent,
      windowRequests: this.windowRequests,
      previewRequests: this.previewRequests,
      revisions: this.snapshot.revision,
    };
  }

  private emit() {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener();
      } catch {
        /* 订阅者异常不影响控制器 */
      }
    }
  }

  private sumBytes(): number {
    let bytes = 0;
    for (const chunk of this.chunks.values()) bytes += chunk.bytes;
    return bytes;
  }

  private runtimePatch(extra: Partial<WorkbookReaderSnapshot> = {}): Partial<WorkbookReaderSnapshot> {
    const errors: Record<string, WorkbookChunkError> = {};
    for (const [key, value] of this.chunkErrors) {
      if (value.sheetIndex === this.sheetIndexValue) errors[key] = value;
    }
    return {
      inFlight: this.activeTransports,
      activeTransports: this.activeTransports,
      pending: this.pendingCount,
      cacheEntries: this.chunks.size,
      cacheBytes: this.sumBytes(),
      cacheMaxEntries: this.maxEntries,
      cacheMaxBytes: this.maxBytes,
      peakConcurrent: this.peakConcurrent,
      windowRequests: this.windowRequests,
      previewRequests: this.previewRequests,
      lowMemory: this.lowMemoryValue,
      chunkErrors: errors,
      ...extra,
    };
  }

  private updateSnapshot(partial: Partial<WorkbookReaderSnapshot>) {
    if (this.disposed) return;
    this.snapshot = { ...this.snapshot, ...partial };
    this.emit();
  }

  private currentSheet(): V9OfficeWorkbookSheet | null {
    if (!this.versionValue) return null;
    return this.sheetsValue[this.sheetIndexValue] ?? null;
  }

  private totalsArrayFor(sheet: V9OfficeWorkbookSheet): (V9OfficeWorkbookTotal | null | undefined)[] {
    const loaded = this.totalsBySheet.get(sheet.sheetIndex);
    return Array.from({ length: sheet.columnCount }, (_, col) => {
      if (!loaded || !loaded.has(col)) return undefined;
      return loaded.get(col) ?? null;
    });
  }

  private sheetPatch(): Partial<WorkbookReaderSnapshot> {
    const sheet = this.currentSheet();
    if (!sheet) {
      return {
        sheetIndex: this.sheetIndexValue,
        rowCount: 0,
        columnCount: 0,
        columns: [],
        freezeHeader: true,
        autoFilter: false,
        hasTotals: false,
        totals: [],
      };
    }
    return {
      sheetIndex: sheet.sheetIndex,
      rowCount: sheet.rowCount,
      columnCount: sheet.columnCount,
      columns: sheet.columns,
      freezeHeader: sheet.freezeHeader,
      autoFilter: sheet.autoFilter,
      hasTotals: sheet.hasTotals,
      totals: this.totalsArrayFor(sheet),
    };
  }

  // ---- 生命周期 ----

  start() {
    if (this.started || this.disposed) return;
    this.started = true;
    if (
      !this.capability ||
      this.capability.available !== true ||
      this.capability.usable !== true ||
      !Array.isArray(this.capability.formats) ||
      !this.capability.formats.includes('xlsx')
    ) {
      this.enterUnsupported('capability_unavailable', '当前服务或客户端暂不支持表格阅读，可下载原件。');
      return;
    }
    if (
      typeof this.source.preview !== 'function' ||
      typeof this.source.fetchSheetWindow !== 'function'
    ) {
      this.enterUnsupported('client_unsupported', '当前客户端不支持表格阅读，请更新后重试。');
      return;
    }
    void this.loadSummary('initial');
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.summaryEpoch += 1;
    this.workbookEpoch += 1;
    this.sheetEpoch += 1;
    if (this.summaryController) {
      try {
        this.summaryController.abort();
      } catch {
        /* ignore */
      }
      this.summaryController = null;
    }
    this.abortJobs();
    this.chunks.clear();
    this.totalsBySheet.clear();
    this.chunkErrors.clear();
    this.inFlight.clear();
    this.viewportValue = null;
    this.viewportBySheet.clear();
    this.versionValue = null;
    this.sheetsValue = [];
    this.pendingCount = 0;
    this.listeners.clear();
    this.snapshot = {
      ...this.snapshot,
      phase: 'fatal',
      message: null,
      code: null,
      fatal: true,
      version: null,
      sheets: [],
      rowCount: 0,
      columnCount: 0,
      columns: [],
      viewport: null,
      totals: [],
      chunkErrors: {},
      cacheEntries: 0,
      cacheBytes: 0,
      inFlight: this.activeTransports,
      activeTransports: this.activeTransports,
      pending: 0,
    };
  }

  private abortSummary() {
    this.summaryEpoch += 1;
    if (this.summaryController) {
      try {
        this.summaryController.abort();
      } catch {
        /* ignore */
      }
      this.summaryController = null;
    }
  }

  private abortJobs() {
    for (const job of this.inFlight.values()) {
      job.aborted = true;
      try {
        job.controller.abort();
      } catch {
        /* ignore */
      }
    }
  }

  private clearData(keepViewport: boolean) {
    this.workbookEpoch += 1;
    this.sheetEpoch += 1;
    this.abortJobs();
    this.chunks.clear();
    this.totalsBySheet.clear();
    this.chunkErrors.clear();
    this.pendingCount = 0;
    this.versionValue = null;
    this.sheetsValue = [];
    if (!keepViewport) {
      this.viewportValue = null;
      this.viewportBySheet.clear();
    }
  }

  private clearSnapshotData(partial: Partial<WorkbookReaderSnapshot>): Partial<WorkbookReaderSnapshot> {
    return {
      version: null,
      sheets: [],
      rowCount: 0,
      columnCount: 0,
      columns: [],
      freezeHeader: true,
      autoFilter: false,
      hasTotals: false,
      totals: [],
      chunkErrors: {},
      ...partial,
    };
  }

  // ---- 摘要（每次进入重新授权） ----

  private async loadSummary(mode: 'initial' | 'retry' | 'refresh') {
    if (this.disposed) return;
    this.abortSummary();
    const epoch = ++this.summaryEpoch;
    const controller = new AbortController();
    this.summaryController = controller;
    if (mode !== 'initial') {
      this.staleTarget = null;
      this.staleRetryUsed = false;
      this.staleRefreshInFlight = false;
    }
    this.clearData(mode !== 'initial');
    const keepViewport = mode !== 'initial' ? this.viewportValue : null;
    this.snapshot = {
      ...this.snapshot,
      ...this.clearSnapshotData({
        phase: 'loading',
        message: mode === 'refresh' ? '正在刷新工作簿…' : null,
        code: null,
        fatal: false,
        canRetry: false,
        canRefresh: false,
        refreshing: mode === 'refresh',
        staleRetryUsed: this.staleRetryUsed,
        viewport: null,
      }),
      ...this.runtimePatch(),
    };
    this.emit();
    this.previewRequests += 1;
    try {
      const view = await this.source.preview(this.taskId, this.fileId);
      if (this.disposed || epoch !== this.summaryEpoch || controller.signal.aborted) return;
      this.summaryController = null;
      const summary = validateWorkbookSummary(view);
      if (!summary) {
        this.enterRetryableError('工作簿摘要格式异常，请重试。', 'office_workbook_invalid_response');
        return;
      }
      this.applySummary(summary, keepViewport);
    } catch (error) {
      if (this.disposed || epoch !== this.summaryEpoch || controller.signal.aborted) return;
      this.summaryController = null;
      this.handleSummaryError(error, mode);
    }
  }

  private handleSummaryError(error: unknown, mode: 'initial' | 'retry' | 'refresh') {
    if (isWorkbookFatalError(error)) {
      this.enterFatal(errorMessage(error) || '文件不可用或访问已失效，请返回。', errorCode(error));
      return;
    }
    if (isWorkbookUnsupportedError(error)) {
      this.enterUnsupported(errorCode(error), errorMessage(error));
      return;
    }
    if (mode === 'refresh' || isWorkbookStaleError(error)) {
      this.enterStaleError();
      return;
    }
    this.enterRetryableError(
      errorMessage(error) || '无法读取工作簿摘要，请检查网络后重试。',
      errorCode(error) || 'network_error'
    );
  }

  private applySummary(summary: SummaryView, keepViewport: WorkbookViewport | null) {
    const previousSheetIndex = this.sheetIndexValue;
    const nextSheetIndex =
      previousSheetIndex >= 0 && previousSheetIndex < summary.sheets.length ? previousSheetIndex : 0;
    this.versionValue = summary.version;
    this.sheetsValue = summary.sheets;
    this.sheetIndexValue = nextSheetIndex;
    this.workbookEpoch += 1;
    this.sheetEpoch += 1;
    const sheet = summary.sheets[nextSheetIndex];
    const restoredViewport =
      keepViewport ? this.clipViewport(keepViewport, sheet) : this.clipViewport(this.viewportValue, sheet);
    this.viewportValue = restoredViewport;
    if (restoredViewport) this.viewportBySheet.set(nextSheetIndex, restoredViewport);
    this.updateSnapshot({
      ...this.clearSnapshotData({
        phase: 'ready',
        message: null,
        code: null,
        fatal: false,
        canRetry: false,
        canRefresh: false,
        refreshing: false,
        staleRetryUsed: this.staleRetryUsed,
        version: this.versionValue,
        sheets: this.sheetsValue,
        viewport: this.viewportValue,
      }),
      ...this.sheetPatch(),
      revision: this.snapshot.revision + 1,
      ...this.runtimePatch(),
    });
    this.schedule();
  }

  private clipViewport(viewport: WorkbookViewport | null, sheet: V9OfficeWorkbookSheet): WorkbookViewport | null {
    if (!viewport) return null;
    const rowStart = Math.min(Math.max(0, Math.min(viewport.rowStart, viewport.rowEnd)), sheet.rowCount);
    const rowEnd = Math.min(Math.max(rowStart, Math.max(viewport.rowStart, viewport.rowEnd)), sheet.rowCount);
    const colStart = Math.min(
      Math.max(0, Math.min(viewport.colStart, viewport.colEnd)),
      sheet.columnCount
    );
    const colEnd = Math.min(
      Math.max(colStart, Math.max(viewport.colStart, viewport.colEnd)),
      sheet.columnCount
    );
    return { rowStart, rowEnd, colStart, colEnd, includeTotals: viewport.includeTotals === true };
  }

  private enterRetryableError(message: string, code: string) {
    this.clearData(true);
    this.updateSnapshot(
      this.clearSnapshotData({
        phase: 'error',
        message,
        code,
        fatal: false,
        canRetry: true,
        canRefresh: false,
        refreshing: false,
        staleRetryUsed: this.staleRetryUsed,
        viewport: null,
        ...this.runtimePatch(),
      })
    );
  }

  private enterUnsupported(reason: string | null, message: string | null) {
    this.clearData(false);
    this.updateSnapshot(
      this.clearSnapshotData({
        phase: 'unsupported',
        message: message || '当前无法表格阅读，可下载原件。',
        code: reason,
        fatal: false,
        canRetry: false,
        canRefresh: false,
        refreshing: false,
        staleRetryUsed: false,
        viewport: null,
        ...this.runtimePatch(),
      })
    );
  }

  private enterFatal(message: string, code: string | null) {
    this.clearData(false);
    this.updateSnapshot(
      this.clearSnapshotData({
        phase: 'fatal',
        message: message || '文件不可用或访问已失效，请返回。',
        code: code || 'access_denied',
        fatal: true,
        canRetry: false,
        canRefresh: false,
        refreshing: false,
        staleRetryUsed: false,
        viewport: null,
        ...this.runtimePatch(),
      })
    );
  }

  private enterStaleError() {
    this.clearData(true);
    this.updateSnapshot(
      this.clearSnapshotData({
        phase: 'error',
        message: '工作簿版本已变化，自动刷新后仍失败，请点击刷新重试。',
        code: 'office_workbook_version_stale',
        fatal: false,
        canRetry: false,
        canRefresh: true,
        refreshing: false,
        staleRetryUsed: true,
        viewport: null,
        ...this.runtimePatch(),
      })
    );
  }

  retry() {
    if (this.disposed) return;
    if (this.snapshot.phase === 'error' && this.snapshot.canRetry) {
      void this.loadSummary('retry');
    }
  }

  refresh() {
    if (this.disposed) return;
    if (this.snapshot.phase === 'error' && this.snapshot.canRefresh) {
      void this.loadSummary('refresh');
    }
  }

  // ---- 工作表与视口 ----

  setSheet(sheetIndex: number): boolean {
    if (this.disposed || this.snapshot.phase !== 'ready' || !this.versionValue) return false;
    if (!Number.isInteger(sheetIndex) || sheetIndex < 0 || sheetIndex >= this.sheetsValue.length) {
      return false;
    }
    if (sheetIndex === this.sheetIndexValue) return true;
    const sheet = this.sheetsValue[sheetIndex];
    this.sheetEpoch += 1;
    this.abortJobs();
    this.chunkErrors.clear();
    this.pendingCount = 0;
    this.sheetIndexValue = sheetIndex;
    const restored = this.clipViewport(this.viewportBySheet.get(sheetIndex) ?? null, sheet);
    this.viewportValue = restored;
    this.trimCache();
    this.updateSnapshot({
      ...this.sheetPatch(),
      viewport: restored,
      chunkErrors: {},
      revision: this.snapshot.revision + 1,
      ...this.runtimePatch(),
    });
    this.schedule();
    return true;
  }

  setViewport(viewport: WorkbookViewport | null): void {
    if (this.disposed) return;
    const sheet = this.currentSheet();
    if (!sheet) {
      this.viewportValue = null;
      return;
    }
    const clipped = viewport ? this.clipViewport(viewport, sheet) : null;
    this.viewportValue = clipped;
    if (clipped) this.viewportBySheet.set(sheet.sheetIndex, clipped);
    else this.viewportBySheet.delete(sheet.sheetIndex);
    this.trimCache();
    if (this.snapshot.phase === 'ready') {
      this.updateSnapshot({
        viewport: clipped,
        revision: this.snapshot.revision + 1,
        ...this.runtimePatch(),
      });
      this.schedule();
    } else {
      this.snapshot = { ...this.snapshot, viewport: clipped };
    }
  }

  // ---- 分块规划与并发 ----

  private chunkKey(spec: Omit<WindowRequestSpec, 'key' | 'prefetch' | 'priority'>): string {
    return spec.totalsOnly
      ? `t:${spec.sheetIndex}:${spec.rowOffset}:${spec.colOffset}:${spec.colLimit}`
      : `d:${spec.sheetIndex}:${spec.rowOffset}:${spec.rowLimit}:${spec.colOffset}:${spec.colLimit}`;
  }

  private chunksCovering(sheetIndex: number, colOffset: number, colLimit: number): ChunkEntry[] {
    const list: ChunkEntry[] = [];
    for (const chunk of this.chunks.values()) {
      if (chunk.sheetIndex !== sheetIndex) continue;
      if (chunk.colOffset > colOffset) continue;
      if (chunk.colOffset + chunk.windowColumns < colOffset + colLimit) continue;
      // 响应实际列数可能等于请求列数；以 cell 列矩形完整覆盖为准。
      if (chunk.colOffset !== colOffset || chunk.windowColumns < colLimit) continue;
      list.push(chunk);
    }
    return list;
  }

  /** 找到列块内 [rowStart,rowEnd) 中第一个未被缓存/在途/错误覆盖的数据行；无缺口返回 null。 */
  private nextCoveredBound(sheetIndex: number, colOffset: number, colLimit: number, rowStart: number): number {
    let cursor = rowStart;
    const intervals: [number, number][] = [];
    for (const chunk of this.chunksCovering(sheetIndex, colOffset, colLimit)) {
      intervals.push([chunk.rowOffset, chunk.rowOffset + chunk.windowRows]);
    }
    for (const error of this.chunkErrors.values()) {
      if (error.sheetIndex !== sheetIndex || error.colOffset !== colOffset || error.colLimit !== colLimit) {
        continue;
      }
      if (error.rowOffset >= 0) intervals.push([error.rowOffset, error.rowOffset + error.rowLimit]);
    }
    for (const job of this.inFlight.values()) {
      if (job.aborted) continue;
      const spec = job.spec;
      if (spec.sheetIndex !== sheetIndex || spec.colOffset !== colOffset || spec.colLimit !== colLimit) {
        continue;
      }
      intervals.push([spec.rowOffset, spec.rowOffset + spec.rowLimit]);
    }
    intervals.sort((left, right) => left[0] - right[0]);
    for (const [start, end] of intervals) {
      if (end <= cursor) continue;
      if (start > cursor) break;
      cursor = Math.max(cursor, end);
    }
    return cursor;
  }

  private planRequests(): WindowRequestSpec[] {
    const sheet = this.currentSheet();
    const viewport = this.viewportValue;
    if (!sheet || !viewport || !this.versionValue || this.snapshot.phase !== 'ready') return [];
    const { rowLimit, colLimit } = this.limits;
    const desired: WindowRequestSpec[] = [];
    const seen = new Set<string>();
    const add = (spec: WindowRequestSpec) => {
      if (seen.has(spec.key)) return;
      if (this.inFlight.has(spec.key)) return;
      if (this.chunkErrors.has(spec.key)) return;
      seen.add(spec.key);
      desired.push(spec);
    };

    const colBlocks: { colOffset: number; colLimit: number }[] = [];
    if (viewport.colEnd > viewport.colStart) {
      let col = Math.floor(viewport.colStart / colLimit) * colLimit;
      while (col < viewport.colEnd && col < sheet.columnCount) {
        const width = Math.min(colLimit, sheet.columnCount - col);
        colBlocks.push({ colOffset: col, colLimit: width });
        col += width;
      }
    }

    // 1) 视口内数据缺口：每个列块独立追踪覆盖区间，按真实返回行数推进。
    if (viewport.rowStart < viewport.rowEnd && sheet.rowCount > 0) {
      for (const block of colBlocks) {
        let cursor = viewport.rowStart;
        let guard = 0;
        while (cursor < viewport.rowEnd && cursor < sheet.rowCount && guard < 200) {
          guard += 1;
          const next = this.nextCoveredBound(sheet.sheetIndex, block.colOffset, block.colLimit, cursor);
          if (next > cursor) {
            cursor = Math.min(next, viewport.rowEnd, sheet.rowCount);
            if (cursor >= viewport.rowEnd || cursor >= sheet.rowCount) break;
            continue;
          }
          const remaining = sheet.rowCount - cursor;
          const rowLimitForRequest = Math.min(rowLimit, remaining);
          if (rowLimitForRequest < 1) break;
          const base = {
            sheetIndex: sheet.sheetIndex,
            rowOffset: cursor,
            rowLimit: rowLimitForRequest,
            colOffset: block.colOffset,
            colLimit: block.colLimit,
            totalsOnly: false,
          };
          add({
            ...base,
            key: this.chunkKey(base),
            prefetch: false,
            priority: 0,
          });
          // 未在途/未缓存的同一缺口只计划一次；真正的推进由响应落地后触发。
          break;
        }
      }
    }

    // 2) 合计行可见：按列块读取整表合计缓存（rowOffset=rowCount 返回 0 行 + totals）。
    if (viewport.includeTotals && sheet.hasTotals) {
      const loaded = this.totalsBySheet.get(sheet.sheetIndex);
      for (const block of colBlocks) {
        let missing = false;
        for (let offset = 0; offset < block.colLimit; offset += 1) {
          if (!loaded || !loaded.has(block.colOffset + offset)) {
            missing = true;
            break;
          }
        }
        if (!missing) continue;
        const base = {
          sheetIndex: sheet.sheetIndex,
          rowOffset: sheet.rowCount,
          rowLimit: 1,
          colOffset: block.colOffset,
          colLimit: block.colLimit,
          totalsOnly: true,
        };
        add({
          ...base,
          key: this.chunkKey(base),
          prefetch: false,
          priority: 0,
        });
      }
    }

    // 3) 普通模式允许至多一块紧随视口的预取；低内存模式不预取。
    // 只在没有可见数据请求在途且缓存还有余量时预取，避免与视口争抢槽位或被
    // LRU 立即淘汰后在同一位置反复预取造成请求风暴。
    if (!this.lowMemoryValue && colBlocks.length > 0 && viewport.rowEnd > 0) {
      const activeVisible = Array.from(this.inFlight.values()).some(
        (job) => !job.aborted && !job.spec.prefetch
      );
      let pinnedCount = 0;
      for (const chunk of this.chunks.values()) {
        if (this.isPinned(chunk)) pinnedCount += 1;
      }
      const hasVisiblePlanned = desired.some((spec) => !spec.prefetch);
      if (!activeVisible && !hasVisiblePlanned && pinnedCount < this.maxEntries) {
        const prefetchStart =
          Math.ceil(viewport.rowEnd / Math.max(1, rowLimit)) * Math.max(1, rowLimit);
        if (prefetchStart < sheet.rowCount) {
          const block = colBlocks[0];
          const next = this.nextCoveredBound(sheet.sheetIndex, block.colOffset, block.colLimit, prefetchStart);
          if (next === prefetchStart) {
            const rowLimitForRequest = Math.min(rowLimit, sheet.rowCount - prefetchStart);
            const base = {
              sheetIndex: sheet.sheetIndex,
              rowOffset: prefetchStart,
              rowLimit: rowLimitForRequest,
              colOffset: block.colOffset,
              colLimit: block.colLimit,
              totalsOnly: false,
            };
            add({
              ...base,
              key: this.chunkKey(base),
              prefetch: true,
              priority: 1,
            });
          }
        }
      }
    }

    desired.sort((left, right) => left.priority - right.priority);
    return desired;
  }

  private schedule() {
    if (this.disposed) return;
    if (this.snapshot.phase !== 'ready' || !this.versionValue) {
      this.pendingCount = 0;
      this.snapshot = { ...this.snapshot, ...this.runtimePatch() };
      this.emit();
      return;
    }
    const desired = this.planRequests();
    this.pendingCount = desired.length;
    const limit = this.lowMemoryValue ? WORKBOOK_LOW_MEMORY_CONCURRENT : WORKBOOK_MAX_CONCURRENT;
    for (const spec of desired) {
      if (this.activeTransports >= limit) break;
      if (this.inFlight.has(spec.key)) continue;
      this.launch(spec);
    }
    this.pendingCount = Math.max(0, desired.length - 0);
    // 已启动的请求不再计入 pending；重新计算剩余未启动数量。
    let pending = 0;
    for (const spec of desired) {
      if (!this.inFlight.has(spec.key)) pending += 1;
    }
    this.pendingCount = pending;
    this.snapshot = { ...this.snapshot, ...this.runtimePatch() };
    this.emit();
  }

  private launch(spec: WindowRequestSpec) {
    if (this.disposed || !this.versionValue) return;
    if (this.inFlight.has(spec.key)) return;
    const limit = this.lowMemoryValue ? WORKBOOK_LOW_MEMORY_CONCURRENT : WORKBOOK_MAX_CONCURRENT;
    if (this.activeTransports >= limit) return;
    const controller = new AbortController();
    const job: WindowJob = {
      spec,
      controller,
      workbookEpoch: this.workbookEpoch,
      sheetEpoch: this.sheetEpoch,
      version: this.versionValue,
      seq: ++this.requestSeq,
      aborted: false,
    };
    this.inFlight.set(spec.key, job);
    this.activeTransports += 1;
    this.windowRequests += 1;
    if (this.activeTransports > this.peakConcurrent) this.peakConcurrent = this.activeTransports;
    void this.runJob(job);
  }

  private async runJob(job: WindowJob) {
    const spec = job.spec;
    let response: V9OfficeWorkbookWindowView | null = null;
    let failure: unknown = null;
    try {
      const fetchWindow = this.source.fetchSheetWindow;
      if (typeof fetchWindow !== 'function') {
        throw Object.assign(new Error('窗口接口不可用'), { code: 'client_unsupported' });
      }
      response = await fetchWindow.call(this.source, this.taskId, this.fileId, {
        version: job.version,
        sheetIndex: spec.sheetIndex,
        rowOffset: spec.rowOffset,
        rowLimit: spec.rowLimit,
        colOffset: spec.colOffset,
        colLimit: spec.colLimit,
        signal: job.controller.signal,
      });
    } catch (error) {
      failure = error;
    }
    try {
      const stale =
        this.disposed ||
        job.aborted ||
        job.workbookEpoch !== this.workbookEpoch ||
        job.sheetEpoch !== this.sheetEpoch ||
        job.version !== this.versionValue ||
        job.spec.sheetIndex !== this.sheetIndexValue;
      if (!stale) {
        if (failure !== null) {
          this.handleWindowError(job, failure);
        } else {
          this.handleWindowResponse(job, response);
        }
      }
    } finally {
      if (this.inFlight.get(job.spec.key) === job) this.inFlight.delete(job.spec.key);
      this.activeTransports = Math.max(0, this.activeTransports - 1);
      if (this.disposed) {
        this.snapshot = {
          ...this.snapshot,
          inFlight: this.activeTransports,
          activeTransports: this.activeTransports,
        };
      } else {
        this.schedule();
      }
    }
  }

  private validateWindowResponse(job: WindowJob, view: V9OfficeWorkbookWindowView): boolean {
    const spec = job.spec;
    const sheet = this.currentSheet();
    if (!sheet || !view || typeof view !== 'object') return false;
    if (view.version !== job.version) return false;
    if (view.sheetIndex !== spec.sheetIndex) return false;
    if (view.rowOffset !== spec.rowOffset || view.colOffset !== spec.colOffset) return false;
    if (view.rowCount !== sheet.rowCount || view.columnCount !== sheet.columnCount) return false;
    if (typeof view.windowRows !== 'number' || !Number.isInteger(view.windowRows) || view.windowRows < 0) {
      return false;
    }
    if (
      typeof view.windowColumns !== 'number' ||
      !Number.isInteger(view.windowColumns) ||
      view.windowColumns < 1
    ) {
      return false;
    }
    const expectedCols = Math.min(spec.colLimit, sheet.columnCount - spec.colOffset);
    if (expectedCols < 1 || view.windowColumns !== expectedCols) return false;
    if (spec.colOffset < 0 || spec.colOffset >= sheet.columnCount) return false;
    const expectedRowsMax = Math.max(0, Math.min(spec.rowLimit, sheet.rowCount - spec.rowOffset));
    if (view.windowRows > expectedRowsMax) return false;
    if (spec.totalsOnly) {
      if (view.windowRows !== 0) return false;
    } else if (spec.rowOffset < sheet.rowCount) {
      // 请求非空数据区间却返回 0 行：拒绝，绝不当作合法空页死循环。
      if (view.windowRows < 1) return false;
    } else if (view.windowRows !== 0) {
      return false;
    }
    if (!Array.isArray(view.columns) || view.columns.length !== view.windowColumns) return false;
    for (const rawColumn of view.columns) {
      if (!normalizeColumn(rawColumn)) return false;
    }
    if (!Array.isArray(view.rows) || view.rows.length !== view.windowRows) return false;
    for (const row of view.rows) {
      if (!Array.isArray(row) || row.length !== view.windowColumns) return false;
      for (const cell of row) {
        if (cell === null) continue;
        if (!cell || typeof cell !== 'object' || Array.isArray(cell)) return false;
        if (typeof cell.type !== 'string' || !cell.type) return false;
        if (typeof cell.text !== 'string') return false;
        if (!isCellValue(cell.value)) return false;
        if (cell.truncated !== undefined && typeof cell.truncated !== 'boolean') return false;
      }
    }
    const expectedNextRow =
      view.windowRows > 0 && spec.rowOffset + view.windowRows < sheet.rowCount
        ? spec.rowOffset + view.windowRows
        : null;
    if (view.nextRowOffset !== expectedNextRow) return false;
    const expectedNextCol =
      spec.colOffset + view.windowColumns < sheet.columnCount
        ? spec.colOffset + view.windowColumns
        : null;
    if (view.nextColOffset !== expectedNextCol) return false;
    if (view.totals !== undefined && view.totals !== null) {
      if (!Array.isArray(view.totals) || view.totals.length !== view.windowColumns) return false;
      for (const total of view.totals) {
        if (total === null) continue;
        if (!total || typeof total !== 'object' || Array.isArray(total)) return false;
        if (typeof total.op !== 'string' || !total.op) return false;
        if (typeof total.type !== 'string' || !total.type) return false;
        if (typeof total.text !== 'string') return false;
        if (!isCellValue(total.value)) return false;
      }
    } else if (view.totals !== undefined && view.totals !== null) {
      return false;
    }
    return true;
  }

  private handleWindowResponse(job: WindowJob, view: V9OfficeWorkbookWindowView | null) {
    if (!view || !this.validateWindowResponse(job, view)) {
      this.setChunkError(job, '工作簿窗口响应格式异常，已停止加载该区域', 'office_workbook_invalid_response', true);
      return;
    }
    const spec = job.spec;
    const sheet = this.currentSheet();
    if (!sheet) return;
    // 合计按列写入工作表维度：只接受服务端已校验缓存与 op，不在客户端执行公式。
    if (Array.isArray(view.totals) || view.totals === null || view.totals === undefined) {
      let map = this.totalsBySheet.get(sheet.sheetIndex);
      if (!map) {
        map = new Map();
        this.totalsBySheet.set(sheet.sheetIndex, map);
      }
      for (let offset = 0; offset < view.windowColumns; offset += 1) {
        const total = Array.isArray(view.totals) ? view.totals[offset] ?? null : null;
        map.set(spec.colOffset + offset, total);
      }
    }
    if (!spec.totalsOnly && view.windowRows > 0) {
      const rows = view.rows;
      const bytes = utf8ByteLength(
        JSON.stringify({
          rows,
          windowRows: view.windowRows,
          windowColumns: view.windowColumns,
          rowOffset: spec.rowOffset,
          colOffset: spec.colOffset,
        })
      );
      this.chunks.set(spec.key, {
        key: spec.key,
        sheetIndex: sheet.sheetIndex,
        rowOffset: spec.rowOffset,
        colOffset: spec.colOffset,
        windowRows: view.windowRows,
        windowColumns: view.windowColumns,
        rows,
        bytes,
        lastUsed: ++this.accessClock,
      });
    }
    this.chunkErrors.delete(spec.key);
    // 相邻列或预取成功不能替过期窗口归还重试次数。
    const target = this.staleTarget;
    if (
      target && target.sheetIndex === spec.sheetIndex &&
      target.colOffset === spec.colOffset &&
      (target.totalsOnly
        ? Boolean(view.totals)
        : !spec.totalsOnly && spec.rowOffset <= target.rowOffset &&
          target.rowOffset < spec.rowOffset + view.windowRows)
    ) {
      this.staleTarget = null;
      this.staleRetryUsed = false;
      this.staleRefreshInFlight = false;
    }
    this.trimCache();
    this.updateSnapshot({
      ...this.sheetPatch(),
      staleRetryUsed: this.staleRetryUsed,
      revision: this.snapshot.revision + 1,
      ...this.runtimePatch(),
    });
  }

  private setChunkError(job: WindowJob, message: string, code: string | null, retryable: boolean) {
    const spec = job.spec;
    const entry: WorkbookChunkError = {
      key: spec.key,
      sheetIndex: spec.sheetIndex,
      rowOffset: spec.rowOffset,
      rowLimit: spec.rowLimit,
      colOffset: spec.colOffset,
      colLimit: spec.colLimit,
      message,
      code,
      retryable,
    };
    this.chunkErrors.set(spec.key, entry);
    this.updateSnapshot({
      ...this.runtimePatch(),
      revision: this.snapshot.revision + 1,
    });
  }

  private handleWindowError(job: WindowJob, error: unknown) {
    if (isWorkbookFatalError(error)) {
      this.enterFatal(errorMessage(error) || '文件不可用或访问已失效，请返回。', errorCode(error));
      return;
    }
    if (isWorkbookUnsupportedError(error)) {
      this.enterUnsupported(errorCode(error), errorMessage(error));
      return;
    }
    if (isWorkbookStaleError(error)) {
      void this.handleStale(job.spec);
      return;
    }
    const code = errorCode(error);
    const abortedByTimeout = errorField(error, 'name') === 'AbortError' && !job.controller.signal.aborted;
    this.setChunkError(
      job,
      abortedByTimeout ? '该区域加载超时，点击重试' : CHUNK_ERROR,
      code || (abortedByTimeout ? 'timeout' : 'network_error'),
      true
    );
  }

  private async handleStale(spec: WindowRequestSpec) {
    if (this.disposed) return;
    if (this.staleRefreshInFlight) return;
    if (this.staleRetryUsed) {
      // 自动刷新后再次过期：不再自动循环，提供明确刷新操作。
      this.enterStaleError();
      return;
    }
    this.staleTarget = spec;
    this.staleRetryUsed = true;
    this.staleRefreshInFlight = true;
    const keepViewport = this.viewportValue ? { ...this.viewportValue } : null;
    const keepSheetIndex = this.sheetIndexValue;
    this.clearData(true);
    this.updateSnapshot(
      this.clearSnapshotData({
        phase: 'loading',
        message: '工作簿已更新，正在刷新…',
        code: 'office_workbook_version_stale',
        fatal: false,
        canRetry: false,
        canRefresh: false,
        refreshing: true,
        staleRetryUsed: true,
        viewport: null,
        ...this.runtimePatch(),
      })
    );
    this.abortSummary();
    const epoch = ++this.summaryEpoch;
    const controller = new AbortController();
    this.summaryController = controller;
    this.previewRequests += 1;
    try {
      const view = await this.source.preview(this.taskId, this.fileId);
      if (this.disposed || epoch !== this.summaryEpoch || controller.signal.aborted) {
        this.staleRefreshInFlight = false;
        return;
      }
      this.summaryController = null;
      const summary = validateWorkbookSummary(view);
      if (!summary) {
        this.staleRefreshInFlight = false;
        this.enterStaleError();
        return;
      }
      this.staleRefreshInFlight = false;
      // 保持当前工作表索引（越界则回落 0），只自动重试一次。
      this.sheetIndexValue =
        keepSheetIndex >= 0 && keepSheetIndex < summary.sheets.length ? keepSheetIndex : 0;
      this.viewportValue = keepViewport
        ? this.clipViewport(keepViewport, summary.sheets[this.sheetIndexValue])
        : null;
      this.applySummary(summary, this.viewportValue);
    } catch (error) {
      if (this.disposed || epoch !== this.summaryEpoch || controller.signal.aborted) {
        this.staleRefreshInFlight = false;
        return;
      }
      this.summaryController = null;
      this.staleRefreshInFlight = false;
      if (isWorkbookFatalError(error)) {
        this.enterFatal(errorMessage(error) || '文件不可用或访问已失效，请返回。', errorCode(error));
        return;
      }
      if (isWorkbookUnsupportedError(error)) {
        this.enterUnsupported(errorCode(error), errorMessage(error));
        return;
      }
      this.enterStaleError();
    }
  }

  // ---- 有界 LRU（按序列化字节估算，不是设备 RSS） ----

  private isPinned(chunk: ChunkEntry): boolean {
    const viewport = this.viewportValue;
    if (!viewport) return false;
    const sheet = this.currentSheet();
    if (!sheet || chunk.sheetIndex !== sheet.sheetIndex) return false;
    const rowHit = chunk.rowOffset < viewport.rowEnd && chunk.rowOffset + chunk.windowRows > viewport.rowStart;
    const colHit = chunk.colOffset < viewport.colEnd && chunk.colOffset + chunk.windowColumns > viewport.colStart;
    return rowHit && colHit;
  }

  private trimCache() {
    while (this.chunks.size > this.maxEntries || this.sumBytes() > this.maxBytes) {
      let victim: ChunkEntry | null = null;
      for (const chunk of this.chunks.values()) {
        if (this.isPinned(chunk)) continue;
        if (!victim || chunk.lastUsed < victim.lastUsed) victim = chunk;
      }
      if (!victim) break;
      this.chunks.delete(victim.key);
    }
  }

  setLowMemory(value: boolean) {
    const next = value === true;
    if (next === this.lowMemoryValue) return;
    this.lowMemoryValue = next;
    this.maxEntries = next ? WORKBOOK_LOW_MEMORY_CACHE_ENTRIES : WORKBOOK_CACHE_MAX_ENTRIES;
    this.maxBytes = next ? WORKBOOK_LOW_MEMORY_CACHE_BYTES : WORKBOOK_CACHE_MAX_BYTES;
    if (next) {
      // 低内存：立即取消在途预取（不预取）。
      for (const job of this.inFlight.values()) {
        if (!job.spec.prefetch || job.aborted) continue;
        job.aborted = true;
        try {
          job.controller.abort();
        } catch {
          /* ignore */
        }
      }
    }
    this.trimCache();
    this.updateSnapshot({
      ...this.runtimePatch(),
      revision: this.snapshot.revision + 1,
    });
    this.schedule();
  }

  // ---- 单元格/合计查询与局部重试 ----

  private chunkForCell(row: number, col: number): ChunkEntry | null {
    const sheet = this.currentSheet();
    if (!sheet) return null;
    let found: ChunkEntry | null = null;
    for (const chunk of this.chunks.values()) {
      if (chunk.sheetIndex !== sheet.sheetIndex) continue;
      if (row < chunk.rowOffset || row >= chunk.rowOffset + chunk.windowRows) continue;
      if (col < chunk.colOffset || col >= chunk.colOffset + chunk.windowColumns) continue;
      found = chunk;
      break;
    }
    if (found) found.lastUsed = ++this.accessClock;
    return found;
  }

  private errorForRect(row: number, col: number): WorkbookChunkError | null {
    const sheet = this.currentSheet();
    if (!sheet) return null;
    for (const error of this.chunkErrors.values()) {
      if (error.sheetIndex !== sheet.sheetIndex || error.key.startsWith('t:')) continue;
      if (row < error.rowOffset || row >= error.rowOffset + error.rowLimit) continue;
      if (col < error.colOffset || col >= error.colOffset + error.colLimit) continue;
      return error;
    }
    return null;
  }

  getCell(row: number, col: number): WorkbookCellLookup {
    const sheet = this.currentSheet();
    if (!sheet || this.snapshot.phase !== 'ready') return { status: 'loading' };
    if (row < 0 || row >= sheet.rowCount || col < 0 || col >= sheet.columnCount) {
      return { status: 'ok', cell: null };
    }
    const chunk = this.chunkForCell(row, col);
    if (chunk) {
      const rowData = chunk.rows[row - chunk.rowOffset];
      const cell = rowData ? rowData[col - chunk.colOffset] ?? null : null;
      return { status: 'ok', cell };
    }
    const error = this.errorForRect(row, col);
    if (error) {
      return {
        status: 'error',
        message: error.message,
        retryKey: error.key,
        retryable: error.retryable,
      };
    }
    return { status: 'loading' };
  }

  private totalErrorForCol(col: number): WorkbookChunkError | null {
    const sheet = this.currentSheet();
    if (!sheet) return null;
    for (const error of this.chunkErrors.values()) {
      if (error.sheetIndex !== sheet.sheetIndex || !error.key.startsWith('t:')) continue;
      if (col >= error.colOffset && col < error.colOffset + error.colLimit) return error;
    }
    return null;
  }

  getTotal(col: number): WorkbookTotalLookup {
    const sheet = this.currentSheet();
    if (!sheet || this.snapshot.phase !== 'ready') return { status: 'loading' };
    if (col < 0 || col >= sheet.columnCount) return { status: 'ok', total: null };
    const loaded = this.totalsBySheet.get(sheet.sheetIndex);
    if (loaded && loaded.has(col)) {
      return { status: 'ok', total: loaded.get(col) ?? null };
    }
    const error = this.totalErrorForCol(col);
    if (error) {
      return {
        status: 'error',
        message: error.message,
        retryKey: error.key,
        retryable: error.retryable,
      };
    }
    return { status: 'loading' };
  }

  retryError(key: string): boolean {
    if (this.disposed || !this.chunkErrors.has(key)) return false;
    this.chunkErrors.delete(key);
    this.updateSnapshot({
      ...this.runtimePatch(),
      revision: this.snapshot.revision + 1,
    });
    this.schedule();
    return true;
  }

  retryVisibleErrors(): number {
    if (this.disposed) return 0;
    let removed = 0;
    for (const key of Array.from(this.chunkErrors.keys())) {
      this.chunkErrors.delete(key);
      removed += 1;
    }
    if (removed === 0) return 0;
    this.updateSnapshot({
      ...this.runtimePatch(),
      revision: this.snapshot.revision + 1,
    });
    this.schedule();
    return removed;
  }
}
