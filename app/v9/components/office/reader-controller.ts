/**
 * 阶段 6B+3：内置 DOCX 分页阅读器控制器（与 UI 解耦，可确定性单测）。
 *
 * 职责：
 *   - 显式打开才 POST /page-preview；202 按 retryAfterMs 与 leaseTtlMs/2 中较小正值轮询 GET；
 *   - 后台暂停停止轮询/取消本地请求，回前台先 GET 对账；失败/租约过期只允许显式重试；
 *   - 页图按「打开代次 + 版本 + 页码 + 宽度 + 请求序号」隔离，最多 2 并发（低内存 1 并发、仅当前页）；
 *   - 解码资源只保留当前页与前后各一页；缩放先本地变换，手势结束防抖后仅当前页请求 1600；
 *   - 搜索按查询代次隔离、防抖、游标分页；409 version_stale 清空旧页/搜索/游标后刷新；
 *   - 401/403/原件缺失或撤销立即清屏并释放全部资源；dispose 释放对象 URL、定时器与订阅。
 *
 * 不直接 fetch：所有网络访问经 V9OfficeSource（lib/api → lib/adapters）。
 */
import type {
  V9OfficePagePreviewBox,
  V9OfficePagePreviewCapabilities,
  V9OfficePagePreviewImageResource,
  V9OfficePagePreviewImageResult,
  V9OfficePagePreviewPageMeta,
  V9OfficePagePreviewSearchResult,
  V9OfficePagePreviewStatusView,
  V9OfficePreviewView,
  V9OfficeSource,
} from '../../backend/types';

export const READER_POLL_FALLBACK_MS = 800;
export const READER_LONG_WAIT_MS = 5000;
export const READER_MAX_NETWORK_ERRORS = 3;
export const READER_SEARCH_DEBOUNCE_MS = 300;
export const READER_HD_DEBOUNCE_MS = 250;
export const READER_MAX_CONCURRENT_PAGES = 2;
export const READER_LOW_MEMORY_CONCURRENT = 1;
export const READER_ZOOM_STEPS = [0.75, 1, 1.25, 1.5, 2] as const;
export const READER_MAX_QUERY_LENGTH = 64;
const CLIENT_WIDTHS = [960, 1600] as const;

export type ReaderPhase = 'preparing' | 'ready' | 'failed' | 'unsupported' | 'error';

export interface ReaderPageImage {
  uri: string;
  requestWidth: number;
  etag: string | null;
  width: number | null;
  height: number | null;
}

export interface ReaderHighlight {
  page: number;
  boxes: V9OfficePagePreviewBox[];
}

export interface ReaderSnapshot {
  phase: ReaderPhase;
  message: string | null;
  code: string | null;
  reason: string | null;
  canRetry: boolean;
  fatal: boolean;
  preparingLong: boolean;
  version: string | null;
  pageCount: number;
  pages: V9OfficePagePreviewPageMeta[];
  pageRatios: number[];
  widths: number[];
  searchable: boolean;
  canSearch: boolean;
  currentPage: number;
  zoom: number;
  fitWidth: boolean;
  hdActive: boolean;
  images: Record<number, ReaderPageImage>;
  pageLoading: Record<number, boolean>;
  pageErrors: Record<number, string>;
  navToken: number;
  scrollTargetPage: number | null;
  summaryMode: boolean;
  menuOpen: boolean;
  searchOpen: boolean;
  searchQuery: string;
  searchCommittedQuery: string;
  searchResults: V9OfficePagePreviewSearchResult[];
  searchLoading: boolean;
  searchLoadingMore: boolean;
  searchError: string | null;
  searchNextCursor: string | null;
  searchTruncated: boolean;
  searchUnavailable: boolean;
  highlight: ReaderHighlight | null;
  lowMemory: boolean;
  activeResources: number;
  inFlightPageRequests: number;
}

export interface ReaderControllerOptions {
  source: V9OfficeSource;
  taskId: string;
  fileId: string;
  summary: V9OfficePreviewView | null;
  capability: V9OfficePagePreviewCapabilities | null;
  lowMemory?: boolean;
  /**
   * 6D2B：被阅读文件的格式。服务端按格式声明分页能力（docx / pdf），
   * 控制器必须按本文件的格式判定可用性，不能一律只看 docx。
   * 缺省按 docx 处理，旧调用方行为不变。
   */
  format?: string;
}

interface HeldResource {
  page: number;
  requestWidth: number;
  uri: string;
  etag: string | null;
  pixelWidth: number | null;
  pixelHeight: number | null;
  release: () => void;
}

interface InflightItem {
  key: string;
  page: number;
  width: number;
  controller: AbortController;
  epoch: number;
  version: string;
  seq: number;
  etag: string | null;
  revalidate: boolean;
}

interface QueueItem {
  page: number;
  width: number;
}

function initialSnapshot(lowMemory: boolean): ReaderSnapshot {
  return {
    phase: 'preparing',
    message: null,
    code: null,
    reason: null,
    canRetry: false,
    fatal: false,
    preparingLong: false,
    version: null,
    pageCount: 0,
    pages: [],
    pageRatios: [],
    widths: [],
    searchable: false,
    canSearch: false,
    currentPage: 1,
    zoom: 1,
    fitWidth: true,
    hdActive: false,
    images: {},
    pageLoading: {},
    pageErrors: {},
    navToken: 0,
    scrollTargetPage: null,
    summaryMode: false,
    menuOpen: false,
    searchOpen: false,
    searchQuery: '',
    searchCommittedQuery: '',
    searchResults: [],
    searchLoading: false,
    searchLoadingMore: false,
    searchError: null,
    searchNextCursor: null,
    searchTruncated: false,
    searchUnavailable: false,
    highlight: null,
    lowMemory,
    activeResources: 0,
    inFlightPageRequests: 0,
  };
}

function searchResetPatch(): Partial<ReaderSnapshot> {
  return {
    searchOpen: false,
    searchQuery: '',
    searchCommittedQuery: '',
    searchResults: [],
    searchLoading: false,
    searchLoadingMore: false,
    searchError: null,
    searchNextCursor: null,
    searchTruncated: false,
    searchUnavailable: false,
    highlight: null,
  };
}

function errorField(error: unknown, key: string): unknown {
  if (!error || typeof error !== 'object') return undefined;
  return (error as Record<string, unknown>)[key];
}

function errorStatus(error: unknown): number {
  const value = Number(errorField(error, 'status'));
  return Number.isFinite(value) ? value : 0;
}

function errorCode(error: unknown): string | null {
  const value = errorField(error, 'code');
  return typeof value === 'string' && value ? value : null;
}

function errorMessage(error: unknown): string | null {
  const value = errorField(error, 'message');
  return typeof value === 'string' && value ? value : null;
}

function errorBody(error: unknown): Record<string, unknown> | null {
  const value = errorField(error, 'body');
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isAbortError(error: unknown): boolean {
  return errorField(error, 'name') === 'AbortError';
}

const UNSUPPORTED_CODES = new Set([
  'office_preview_disabled',
  'office_preview_unsupported',
  'office_preview_engine_missing',
  'office_preview_fonts_missing',
  'office_preview_engine_unhealthy',
  'office_preview_format_unsupported',
]);

export function isFatalAccessError(error: unknown): boolean {
  const status = errorStatus(error);
  const code = errorCode(error) || '';
  if (status === 401 || status === 403 || status === 404) return true;
  if (code === 'task_not_found' || code === 'office_file_not_found') return true;
  if (
    status === 409 &&
    (code === 'office_files_unavailable' ||
      code === 'office_files_empty' ||
      code === 'office_files_confirming')
  ) {
    return true;
  }
  return false;
}

export function isUnsupportedError(error: unknown): boolean {
  const status = errorStatus(error);
  const code = errorCode(error) || '';
  if (status === 415) return true;
  return UNSUPPORTED_CODES.has(code);
}

function unsupportedMessage(reason: string | null, message: string | null): string {
  if (message) return message;
  switch (reason) {
    case 'office_preview_disabled':
      return '当前服务未开启分页预览，可查看内容摘要或下载原件。';
    case 'office_preview_engine_missing':
      return '排版引擎不可用，暂时无法分页阅读；内容摘要与原件下载不受影响。';
    case 'office_preview_fonts_missing':
      return '预览字体不完整，暂时无法分页阅读；内容摘要与原件下载不受影响。';
    case 'office_preview_engine_unhealthy':
      return '排版引擎正在恢复，暂时无法分页阅读；请稍后重试或下载原件。';
    case 'office_preview_unsupported':
      return '该文档暂不支持分页阅读，可查看内容摘要或下载原件。';
    case 'capability_unavailable':
      return '当前服务或客户端暂不支持分页阅读，已提供内容摘要与原件下载。';
    case 'client_unsupported':
      return '当前客户端不支持分页阅读，请更新后重试。';
    default:
      return '当前无法分页阅读，可查看内容摘要或下载原件。';
  }
}

function failedMessage(code: string | null, reason: string | null, message: string | null): string {
  if (message) return message;
  const key = code || reason;
  switch (key) {
    case 'office_preview_cancelled':
      return '预览准备已取消（阅读租约已过期），请点击重试重新准备。';
    case 'office_preview_timeout':
      return '预览排版超时，请点击重试。';
    case 'office_preview_cache_full':
      return '预览缓存空间不足，请稍后重试。';
    case 'office_preview_layout_failed':
      return '预览排版失败，请点击重试。';
    default:
      return '预览准备失败，请点击重试或返回内容摘要。';
  }
}

/** 轮询间隔：retryAfterMs 与 leaseTtlMs/2 中较小的正值；缺失/非法回退到 800ms。 */
export function computePollDelay(
  retryAfterMs: unknown,
  leaseTtlMs: unknown,
  fallback = READER_POLL_FALLBACK_MS
): number {
  const candidates: number[] = [];
  if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    candidates.push(retryAfterMs);
  }
  if (typeof leaseTtlMs === 'number' && Number.isFinite(leaseTtlMs) && leaseTtlMs > 0) {
    candidates.push(leaseTtlMs / 2);
  }
  if (!candidates.length) return fallback;
  return Math.min(...candidates);
}

/** 低内存设备探测（仅浏览器 deviceMemory 提示，保守为 false）。 */
export function detectLowMemoryDevice(): boolean {
  try {
    const nav = (globalThis as { navigator?: { deviceMemory?: unknown } }).navigator;
    const memory = nav && typeof nav.deviceMemory === 'number' ? nav.deviceMemory : null;
    return memory !== null && Number.isFinite(memory) && memory > 0 && memory <= 2;
  } catch {
    return false;
  }
}

/** 命中框坐标可靠性：有限正尺寸且落在页面（PDF 点，左下原点）范围内。 */
export function reliablePreviewBoxes(
  boxes: V9OfficePagePreviewBox[],
  meta: V9OfficePagePreviewPageMeta
): V9OfficePagePreviewBox[] {
  const tolerance = 1.5;
  if (!Array.isArray(boxes)) return [];
  return boxes.filter((box) => {
    if (!box || typeof box !== 'object') return false;
    const { x, y, width, height } = box;
    if (![x, y, width, height].every((value) => typeof value === 'number' && Number.isFinite(value))) {
      return false;
    }
    if (width <= 0 || height <= 0) return false;
    if (x < -tolerance || y < -tolerance) return false;
    if (x + width > meta.widthPt + tolerance) return false;
    if (y + height > meta.heightPt + tolerance) return false;
    return true;
  });
}

interface NormalizedReady {
  version: string;
  pageCount: number;
  pages: V9OfficePagePreviewPageMeta[];
  pageRatios: number[];
  widths: number[];
  searchable: boolean;
  canSearch: boolean;
}

export class OfficePageReaderController {
  readonly taskId: string;
  readonly fileId: string;
  readonly summary: V9OfficePreviewView | null;
  readonly format: string;
  private readonly source: V9OfficeSource;
  private readonly capability: V9OfficePagePreviewCapabilities | null;
  private readonly listeners = new Set<() => void>();
  private snapshot: ReaderSnapshot;
  private started = false;
  private disposed = false;
  private background = false;

  private prepareController: AbortController | null = null;
  private pollController: AbortController | null = null;
  private searchController: AbortController | null = null;
  private reconcileController: AbortController | null = null;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private longWaitTimer: ReturnType<typeof setTimeout> | null = null;
  private searchTimer: ReturnType<typeof setTimeout> | null = null;
  private zoomTimer: ReturnType<typeof setTimeout> | null = null;

  private pollInFlight = false;
  private networkErrorCount = 0;
  private lastRetryAfterMs: number | null = null;
  private lastLeaseTtlMs: number | null = null;
  private pageEpoch = 0;
  private pageSeq = 0;
  private versionValue: string | null = null;
  private currentPageValue = 1;
  private zoomValue = 1;
  private hdRequested = false;
  private lowMemoryValue: boolean;
  private allowedWidths: number[] = [960, 1600];

  private readonly resources = new Map<number, HeldResource>();
  private readonly inflight = new Map<string, InflightItem>();
  private queue: QueueItem[] = [];

  private searchQueryGen = 0;
  private staleRefreshCount = 0;
  private staleRefreshInFlight = false;
  private notReadyReconcileInFlight = false;

  constructor(options: ReaderControllerOptions) {
    this.source = options.source;
    this.taskId = options.taskId;
    this.fileId = options.fileId;
    this.summary = options.summary;
    this.format = String(options.format || 'docx').toLowerCase();
    this.capability = options.capability;
    this.lowMemoryValue = options.lowMemory === true;
    this.snapshot = initialSnapshot(this.lowMemoryValue);
    if (options.capability && Array.isArray(options.capability.widths)) {
      const filtered = options.capability.widths.filter((width) =>
        (CLIENT_WIDTHS as readonly number[]).includes(width)
      );
      if (filtered.length) this.allowedWidths = Array.from(new Set(filtered));
    }
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): ReaderSnapshot => this.snapshot;

  private emit() {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener();
      } catch {
        /* 订阅者异常不影响控制器 */
      }
    }
  }

  private updateSnapshot(partial: Partial<ReaderSnapshot>) {
    this.snapshot = { ...this.snapshot, ...partial };
    this.emit();
  }

  private syncRuntime(extra: Partial<ReaderSnapshot> = {}) {
    const images: Record<number, ReaderPageImage> = {};
    for (const [page, resource] of this.resources) {
      images[page] = {
        uri: resource.uri,
        requestWidth: resource.requestWidth,
        etag: resource.etag,
        width: resource.pixelWidth,
        height: resource.pixelHeight,
      };
    }
    const pageLoading: Record<number, boolean> = {};
    for (const item of this.queue) pageLoading[item.page] = true;
    for (const item of this.inflight.values()) pageLoading[item.page] = true;
    this.snapshot = {
      ...this.snapshot,
      images,
      pageLoading,
      activeResources: this.resources.size,
      inFlightPageRequests: this.inflight.size,
      ...extra,
    };
    this.emit();
  }

  // ---- 生命周期 ----

  start() {
    if (this.started || this.disposed) return;
    this.started = true;
    const cap = this.capability;
    // 6D2B：按被阅读文件的格式判定能力（docx / pdf），不能一律只看 docx，
    // 否则 PDF 入口点开后会误进"不支持分页阅读"降级。
    const formatAvailable = !cap || !Array.isArray(cap.formats)
      ? false
      : cap.formats.includes(this.format);
    if (
      !cap ||
      cap.usable !== true ||
      !Array.isArray(cap.formats) ||
      !formatAvailable ||
      !Array.isArray(cap.widths) ||
      cap.widths.length === 0
    ) {
      this.enterUnsupported('capability_unavailable', null);
      return;
    }
    if (
      typeof this.source.preparePagePreview !== 'function' ||
      typeof this.source.getPagePreviewStatus !== 'function' ||
      typeof this.source.fetchPagePreviewImage !== 'function'
    ) {
      this.enterUnsupported('client_unsupported', null);
      return;
    }
    void this.prepare();
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.clearPollTimer();
    this.clearLongWaitTimer();
    this.clearSearchTimer();
    this.clearZoomTimer();
    if (this.prepareController) {
      this.prepareController.abort();
      this.prepareController = null;
    }
    if (this.pollController) {
      this.pollController.abort();
      this.pollController = null;
    }
    if (this.searchController) {
      this.searchController.abort();
      this.searchController = null;
    }
    if (this.reconcileController) {
      this.reconcileController.abort();
      this.reconcileController = null;
    }
    this.cancelAllPageRequests();
    this.releaseAllResources();
    this.listeners.clear();
    this.snapshot = {
      ...this.snapshot,
      images: {},
      pageLoading: {},
      activeResources: 0,
      inFlightPageRequests: 0,
      searchLoading: false,
      searchLoadingMore: false,
    };
  }

  private clearPollTimer() {
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private clearLongWaitTimer() {
    if (this.longWaitTimer) {
      clearTimeout(this.longWaitTimer);
      this.longWaitTimer = null;
    }
  }

  private clearSearchTimer() {
    if (this.searchTimer) {
      clearTimeout(this.searchTimer);
      this.searchTimer = null;
    }
  }

  private clearZoomTimer() {
    if (this.zoomTimer) {
      clearTimeout(this.zoomTimer);
      this.zoomTimer = null;
    }
  }

  private startLongWaitTimer() {
    this.clearLongWaitTimer();
    if (this.disposed) return;
    this.longWaitTimer = setTimeout(() => {
      this.longWaitTimer = null;
      if (this.disposed || this.background) return;
      if (this.snapshot.phase === 'preparing' && !this.snapshot.preparingLong) {
        this.updateSnapshot({ preparingLong: true });
      }
    }, READER_LONG_WAIT_MS);
  }

  // ---- 首次打开 / 显式重试：POST ----

  private async prepare() {
    if (this.disposed) return;
    this.clearPollTimer();
    this.clearLongWaitTimer();
    this.clearZoomTimer();
    if (this.prepareController) {
      this.prepareController.abort();
      this.prepareController = null;
    }
    if (this.pollController) {
      this.pollController.abort();
      this.pollController = null;
    }
    this.cancelAllPageRequests();
    this.releaseAllResources();
    this.clearSearchState();
    this.pageEpoch += 1;
    this.versionValue = null;
    this.currentPageValue = 1;
    this.zoomValue = 1;
    this.hdRequested = false;
    this.networkErrorCount = 0;
    this.staleRefreshInFlight = false;
    this.staleRefreshCount = 0;
    this.notReadyReconcileInFlight = false;
    this.lastRetryAfterMs = this.capability?.retryAfterMs ?? null;
    this.lastLeaseTtlMs = this.capability?.leaseTtlMs ?? null;
    this.snapshot = {
      ...this.snapshot,
      ...searchResetPatch(),
      phase: 'preparing',
      message: null,
      code: null,
      reason: null,
      canRetry: false,
      fatal: false,
      preparingLong: false,
      version: null,
      pageCount: 0,
      pages: [],
      pageRatios: [],
      widths: [],
      searchable: false,
      canSearch: false,
      currentPage: 1,
      zoom: 1,
      fitWidth: true,
      hdActive: false,
      pageErrors: {},
      menuOpen: false,
    };
    this.syncRuntime();
    this.startLongWaitTimer();

    const controller = new AbortController();
    this.prepareController = controller;
    const epoch = this.pageEpoch;
    try {
      const status = await this.source.preparePagePreview!(this.taskId, this.fileId, {
        signal: controller.signal,
      });
      if (
        this.disposed ||
        this.background ||
        controller.signal.aborted ||
        this.prepareController !== controller
      ) {
        return;
      }
      this.prepareController = null;
      if (epoch !== this.pageEpoch) return;
      this.applyStatus(status);
    } catch (error) {
      if (
        this.disposed ||
        this.background ||
        controller.signal.aborted ||
        this.prepareController !== controller
      ) {
        return;
      }
      this.prepareController = null;
      this.handlePrepareError(error);
    }
  }

  private handlePrepareError(error: unknown) {
    if (isFatalAccessError(error)) {
      this.enterFatal(errorMessage(error) || '文件不可用或访问已失效，请返回。', errorCode(error));
      return;
    }
    if (isUnsupportedError(error)) {
      this.enterUnsupported(errorCode(error), errorMessage(error));
      return;
    }
    if (errorCode(error) === 'office_preview_not_ready') {
      void this.handleNotReadyReconcile();
      return;
    }
    this.enterRetryableError(
      errorMessage(error) || '无法连接预览服务，请检查网络后重试。',
      errorCode(error) || (isAbortError(error) ? 'timeout' : 'network_error')
    );
  }

  private enterRetryableError(message: string, code: string) {
    this.clearPollTimer();
    this.clearLongWaitTimer();
    if (this.pollController) {
      this.pollController.abort();
      this.pollController = null;
    }
    this.cancelAllPageRequests();
    this.releaseAllResources();
    this.clearSearchState();
    this.updateSnapshot({
      phase: 'error',
      message,
      code,
      reason: code,
      canRetry: true,
      fatal: false,
      preparingLong: false,
      pageErrors: {},
    });
    this.syncRuntime();
  }

  retry() {
    if (this.disposed) return;
    const phase = this.snapshot.phase;
    if (
      phase === 'failed' ||
      phase === 'unsupported' ||
      (phase === 'error' && this.snapshot.canRetry && !this.snapshot.fatal)
    ) {
      void this.prepare();
    }
  }

  // ---- 状态轮询（GET 续租）----

  private schedulePoll(delay: number) {
    this.clearPollTimer();
    if (this.disposed || this.background) return;
    const phase = this.snapshot.phase;
    const canPoll =
      phase === 'preparing' || (phase === 'error' && this.snapshot.canRetry && !this.snapshot.fatal);
    if (!canPoll) return;
    const ms = Number.isFinite(delay) && delay > 0 ? delay : READER_POLL_FALLBACK_MS;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.pollStatus();
    }, ms);
  }

  private async pollStatus() {
    if (this.disposed || this.background || this.pollInFlight) return;
    const phase = this.snapshot.phase;
    const canPoll =
      phase === 'preparing' || (phase === 'error' && this.snapshot.canRetry && !this.snapshot.fatal);
    if (!canPoll) return;
    if (typeof this.source.getPagePreviewStatus !== 'function') return;
    this.pollInFlight = true;
    this.clearPollTimer();
    const controller = new AbortController();
    this.pollController = controller;
    try {
      const status = await this.source.getPagePreviewStatus(this.taskId, this.fileId, {
        signal: controller.signal,
      });
      if (
        this.disposed ||
        this.background ||
        controller.signal.aborted ||
        this.pollController !== controller
      ) {
        return;
      }
      this.pollController = null;
      this.networkErrorCount = 0;
      this.applyStatus(status);
    } catch (error) {
      if (
        this.disposed ||
        this.background ||
        controller.signal.aborted ||
        this.pollController !== controller
      ) {
        return;
      }
      this.pollController = null;
      this.handlePollError(error);
    } finally {
      if (this.pollController === controller) this.pollController = null;
      this.pollInFlight = false;
    }
  }

  private handlePollError(error: unknown) {
    if (isFatalAccessError(error)) {
      this.enterFatal(errorMessage(error) || '文件不可用或访问已失效，请返回。', errorCode(error));
      return;
    }
    if (isUnsupportedError(error)) {
      this.enterUnsupported(errorCode(error), errorMessage(error));
      return;
    }
    const code = errorCode(error);
    if (code === 'office_preview_not_ready') {
      this.schedulePoll(computePollDelay(this.lastRetryAfterMs, this.lastLeaseTtlMs));
      return;
    }
    this.networkErrorCount += 1;
    if (this.networkErrorCount >= READER_MAX_NETWORK_ERRORS) {
      this.enterRetryableError(
        '网络异常，已暂停刷新预览状态，请检查网络后重试。',
        code || 'network_error'
      );
      return;
    }
    this.schedulePoll(computePollDelay(this.lastRetryAfterMs, this.lastLeaseTtlMs));
  }

  private applyStatus(status: V9OfficePagePreviewStatusView) {
    if (this.disposed) return;
    if (status.retryAfterMs) this.lastRetryAfterMs = status.retryAfterMs;
    if (status.leaseTtlMs) this.lastLeaseTtlMs = status.leaseTtlMs;
    if (status.status === 'ready') {
      this.applyReady(status);
      return;
    }
    if (status.status === 'preparing') {
      if (this.snapshot.phase !== 'preparing') {
        this.cancelAllPageRequests();
        this.releaseAllResources();
        this.clearSearchState();
        this.pageEpoch += 1;
        this.versionValue = status.version ?? null;
        this.hdRequested = false;
        this.updateSnapshot({
          ...searchResetPatch(),
          phase: 'preparing',
          message: null,
          code: null,
          reason: null,
          canRetry: false,
          fatal: false,
          preparingLong: false,
          version: this.versionValue,
          pageCount: 0,
          pages: [],
          pageRatios: [],
          searchable: false,
          canSearch: false,
          pageErrors: {},
          hdActive: false,
        });
        this.syncRuntime();
      } else {
        this.updateSnapshot({
          phase: 'preparing',
          message: null,
          code: null,
          reason: null,
          canRetry: false,
          fatal: false,
          version: status.version ?? this.versionValue,
        });
      }
      if (!this.longWaitTimer) this.startLongWaitTimer();
      this.schedulePoll(
        computePollDelay(
          status.retryAfterMs ?? this.lastRetryAfterMs,
          status.leaseTtlMs ?? this.lastLeaseTtlMs,
          READER_POLL_FALLBACK_MS
        )
      );
      return;
    }
    if (status.status === 'failed') {
      this.enterFailed(status);
      return;
    }
    this.enterUnsupported(status.reason || status.code, status.message);
  }

  // ---- ready / failed / unsupported / fatal ----

  private baseWidth(): number {
    return this.allowedWidths.includes(960) ? 960 : this.allowedWidths[0] ?? 960;
  }

  private supports1600(): boolean {
    return this.allowedWidths.includes(1600);
  }

  private normalizeReady(status: V9OfficePagePreviewStatusView): NormalizedReady | null {
    if (!status.version) return null;
    const byPage = new Map<number, V9OfficePagePreviewPageMeta>();
    for (const page of status.pages) {
      if (page && Number.isInteger(page.page) && page.page >= 1) byPage.set(page.page, page);
    }
    const pageCount = status.pageCount > 0 ? status.pageCount : status.pages.length;
    if (pageCount < 1) return null;
    const pages: V9OfficePagePreviewPageMeta[] = Array.from({ length: pageCount }, (_, index) => {
      const existing = byPage.get(index + 1);
      const ratioRaw =
        existing && existing.aspectRatio > 0
          ? existing.aspectRatio
          : status.pageRatios[index] && status.pageRatios[index] > 0
            ? status.pageRatios[index]
            : 0.7071;
      if (existing) return { ...existing, aspectRatio: ratioRaw };
      return { page: index + 1, widthPt: 595.3, heightPt: 841.9, aspectRatio: ratioRaw };
    });
    const statusWidths = status.widths.filter((width) =>
      (CLIENT_WIDTHS as readonly number[]).includes(width)
    );
    const intersected = this.allowedWidths.filter((width) => statusWidths.includes(width));
    const widths = intersected.length
      ? intersected
      : statusWidths.length
        ? statusWidths
        : this.allowedWidths.slice();
    if (!widths.length) return null;
    const searchable = status.searchable === true;
    const canSearch = searchable && this.capability?.search === true;
    return {
      version: status.version,
      pageCount,
      pages,
      pageRatios: pages.map((page) => page.aspectRatio),
      widths,
      searchable,
      canSearch,
    };
  }

  private applyReady(status: V9OfficePagePreviewStatusView) {
    const ready = this.normalizeReady(status);
    if (!ready) {
      this.enterRetryableError('预览服务返回异常，请重试。', 'office_preview_invalid_response');
      return;
    }
    this.clearPollTimer();
    this.clearLongWaitTimer();
    this.networkErrorCount = 0;
    this.staleRefreshCount = 0;
    this.staleRefreshInFlight = false;
    this.notReadyReconcileInFlight = false;
    const versionChanged = this.versionValue !== ready.version;
    if (versionChanged) {
      this.cancelAllPageRequests();
      this.releaseAllResources();
      this.clearSearchState();
      this.pageEpoch += 1;
      this.hdRequested = false;
    }
    this.versionValue = ready.version;
    this.allowedWidths = ready.widths;
    this.currentPageValue = Math.min(Math.max(1, this.currentPageValue), ready.pageCount);
    if (!ready.canSearch && this.snapshot.searchOpen) {
      this.clearSearchState();
    }
    this.updateSnapshot({
      ...(versionChanged || !ready.canSearch ? searchResetPatch() : {}),
      phase: 'ready',
      message: null,
      code: null,
      reason: null,
      canRetry: false,
      fatal: false,
      preparingLong: false,
      version: ready.version,
      pageCount: ready.pageCount,
      pages: ready.pages,
      pageRatios: ready.pageRatios,
      widths: ready.widths,
      searchable: ready.searchable,
      canSearch: ready.canSearch,
      currentPage: this.currentPageValue,
      hdActive: this.hdRequested && this.zoomValue > 1 && this.supports1600(),
      pageErrors: versionChanged ? {} : this.snapshot.pageErrors,
    });
    this.syncRuntime();
    this.schedulePageLoads();
  }

  private applyReadyMetadata(status: V9OfficePagePreviewStatusView) {
    const ready = this.normalizeReady(status);
    if (!ready || ready.version !== this.versionValue) return;
    this.allowedWidths = ready.widths;
    this.currentPageValue = Math.min(Math.max(1, this.currentPageValue), ready.pageCount);
    if (!ready.canSearch) {
      this.clearSearchState();
    }
    this.updateSnapshot({
      pageCount: ready.pageCount,
      pages: ready.pages,
      pageRatios: ready.pageRatios,
      widths: ready.widths,
      searchable: ready.searchable,
      canSearch: ready.canSearch,
      currentPage: this.currentPageValue,
    });
    this.syncRuntime();
  }

  private enterFailed(status: V9OfficePagePreviewStatusView) {
    this.clearPollTimer();
    this.clearLongWaitTimer();
    this.cancelAllPageRequests();
    this.releaseAllResources();
    this.clearSearchState();
    this.pageEpoch += 1;
    this.versionValue = null;
    this.hdRequested = false;
    this.networkErrorCount = 0;
    const code = status.code || status.reason || null;
    const message = failedMessage(status.code, status.reason, status.message);
    const canRetry = status.retryable !== false;
    this.updateSnapshot({
      ...searchResetPatch(),
      phase: 'failed',
      message,
      code,
      reason: status.reason || status.code || null,
      canRetry,
      fatal: false,
      preparingLong: false,
      version: null,
      pageCount: 0,
      pages: [],
      pageRatios: [],
      searchable: false,
      canSearch: false,
      pageErrors: {},
      hdActive: false,
    });
    this.syncRuntime();
  }

  private enterUnsupported(reason: string | null, message: string | null) {
    this.clearPollTimer();
    this.clearLongWaitTimer();
    this.cancelAllPageRequests();
    this.releaseAllResources();
    this.clearSearchState();
    this.pageEpoch += 1;
    this.versionValue = null;
    this.hdRequested = false;
    this.networkErrorCount = 0;
    this.updateSnapshot({
      ...searchResetPatch(),
      phase: 'unsupported',
      message: unsupportedMessage(reason, message),
      code: reason,
      reason,
      canRetry: false,
      fatal: false,
      preparingLong: false,
      version: null,
      pageCount: 0,
      pages: [],
      pageRatios: [],
      searchable: false,
      canSearch: false,
      pageErrors: {},
      hdActive: false,
    });
    this.syncRuntime();
  }

  private enterFatal(message: string, code: string | null) {
    this.clearPollTimer();
    this.clearLongWaitTimer();
    this.clearZoomTimer();
    this.cancelAllPageRequests();
    this.releaseAllResources();
    this.clearSearchState();
    this.pageEpoch += 1;
    this.versionValue = null;
    this.hdRequested = false;
    this.networkErrorCount = 0;
    this.updateSnapshot({
      ...searchResetPatch(),
      phase: 'error',
      message: message || '文件不可用或访问已失效，请返回。',
      code: code || 'access_denied',
      reason: code || 'access_denied',
      canRetry: false,
      fatal: true,
      preparingLong: false,
      version: null,
      pageCount: 0,
      pages: [],
      pageRatios: [],
      searchable: false,
      canSearch: false,
      pageErrors: {},
      hdActive: false,
    });
    this.syncRuntime();
  }

  // ---- 后台 / 前台 ----

  handleBackground() {
    if (this.disposed || this.background) return;
    this.background = true;
    this.clearPollTimer();
    this.clearLongWaitTimer();
    this.clearSearchTimer();
    this.clearZoomTimer();
    if (this.prepareController) {
      this.prepareController.abort();
      this.prepareController = null;
    }
    if (this.pollController) {
      this.pollController.abort();
      this.pollController = null;
    }
    if (this.searchController) {
      this.searchController.abort();
      this.searchController = null;
    }
    if (this.reconcileController) {
      this.reconcileController.abort();
      this.reconcileController = null;
    }
    this.cancelAllPageRequests();
    this.updateSnapshot({ searchLoading: false, searchLoadingMore: false });
    this.syncRuntime();
  }

  async handleForeground(): Promise<void> {
    if (this.disposed || !this.background) return;
    this.background = false;
    this.networkErrorCount = 0;
    const phase = this.snapshot.phase;
    if (phase === 'preparing' || (phase === 'error' && this.snapshot.canRetry && !this.snapshot.fatal)) {
      this.clearPollTimer();
      await this.pollStatus();
      return;
    }
    if (phase === 'ready' && this.versionValue) {
      await this.reconcileReady();
      return;
    }
    // failed / unsupported / fatal：不自动 POST，等待用户显式重试。
  }

  private async reconcileReady() {
    if (
      this.disposed ||
      this.background ||
      typeof this.source.getPagePreviewStatus !== 'function' ||
      !this.versionValue
    ) {
      return;
    }
    const controller = new AbortController();
    this.reconcileController = controller;
    let status: V9OfficePagePreviewStatusView;
    try {
      status = await this.source.getPagePreviewStatus(this.taskId, this.fileId, {
        signal: controller.signal,
      });
    } catch (error) {
      if (
        this.disposed ||
        this.background ||
        controller.signal.aborted ||
        this.reconcileController !== controller
      ) {
        return;
      }
      this.reconcileController = null;
      if (isFatalAccessError(error)) {
        this.enterFatal(errorMessage(error) || '文件不可用或访问已失效，请返回。', errorCode(error));
        return;
      }
      if (isUnsupportedError(error)) {
        this.enterUnsupported(errorCode(error), errorMessage(error));
        return;
      }
      // 网络异常时保留当前页面，补齐缺失页图。
      this.schedulePageLoads();
      return;
    }
    if (
      this.disposed ||
      this.background ||
      controller.signal.aborted ||
      this.reconcileController !== controller
    ) {
      return;
    }
    this.reconcileController = null;
    if (status.status === 'ready') {
      if (status.version && this.versionValue && status.version !== this.versionValue) {
        this.applyReady(status);
        return;
      }
      this.applyReadyMetadata(status);
      this.revalidateCurrentPage();
      this.schedulePageLoads();
      return;
    }
    if (status.status === 'preparing') {
      this.applyStatus(status);
      return;
    }
    if (status.status === 'failed') {
      this.enterFailed(status);
      return;
    }
    this.enterUnsupported(status.reason || status.code, status.message);
  }

  // ---- 页图资源与并发 ----

  private wantedEntries(): QueueItem[] {
    if (this.snapshot.phase !== 'ready' || !this.versionValue) return [];
    const count = this.snapshot.pageCount;
    if (count < 1) return [];
    const base = this.baseWidth();
    const current = Math.min(Math.max(1, this.currentPageValue), count);
    const hd = this.zoomValue > 1 && this.hdRequested && this.supports1600();
    const list: QueueItem[] = [{ page: current, width: hd ? 1600 : base }];
    if (!this.lowMemoryValue) {
      if (current - 1 >= 1) list.push({ page: current - 1, width: base });
      if (current + 1 <= count) list.push({ page: current + 1, width: base });
    }
    return list;
  }

  private isPageWidthAcceptable(page: number, width: number): boolean {
    const entry = this.wantedEntries().find((item) => item.page === page);
    if (!entry) return false;
    if (entry.width === width) return true;
    const current = Math.min(Math.max(1, this.currentPageValue), Math.max(1, this.snapshot.pageCount));
    if (page === current && entry.width === 1600 && width === this.baseWidth()) return true;
    return false;
  }

  private isPageWidthWanted(page: number, width: number): boolean {
    return this.isPageWidthAcceptable(page, width);
  }

  private hasInflightFor(page: number, width: number): boolean {
    if (this.inflight.has(`${page}:${width}`)) return true;
    return this.inflight.has(`revalidate:${page}:${width}`);
  }

  private releaseResource(page: number) {
    const resource = this.resources.get(page);
    if (!resource) return;
    this.resources.delete(page);
    try {
      resource.release();
    } catch {
      /* ignore */
    }
  }

  private releaseAllResources() {
    for (const page of Array.from(this.resources.keys())) {
      this.releaseResource(page);
    }
  }

  private storeResource(page: number, requestWidth: number, resource: V9OfficePagePreviewImageResource) {
    const held: HeldResource = {
      page,
      requestWidth,
      uri: resource.uri,
      etag: resource.etag,
      pixelWidth: resource.width,
      pixelHeight: resource.height,
      release: resource.release,
    };
    this.resources.set(page, held);
    const errors = { ...this.snapshot.pageErrors };
    if (errors[page]) {
      delete errors[page];
      this.updateSnapshot({ pageErrors: errors });
    }
  }

  private cancelAllPageRequests() {
    for (const item of this.inflight.values()) {
      try {
        item.controller.abort();
      } catch {
        /* ignore */
      }
    }
    this.inflight.clear();
    this.queue = [];
  }

  private schedulePageLoads() {
    if (this.disposed || this.background || this.snapshot.phase !== 'ready' || !this.versionValue) {
      return;
    }
    const wanted = this.wantedEntries();
    for (const page of Array.from(this.resources.keys())) {
      const resource = this.resources.get(page);
      if (!resource || !this.isPageWidthAcceptable(page, resource.requestWidth)) {
        this.releaseResource(page);
      }
    }
    const wantedPages = new Set(wanted.map((item) => item.page));
    for (const [key, item] of Array.from(this.inflight.entries())) {
      if (!wantedPages.has(item.page) || !this.isPageWidthAcceptable(item.page, item.width)) {
        try {
          item.controller.abort();
        } catch {
          /* ignore */
        }
        this.inflight.delete(key);
      }
    }
    const queue: QueueItem[] = [];
    for (const entry of wanted) {
      const held = this.resources.get(entry.page);
      if (held && held.requestWidth === entry.width) continue;
      if (this.hasInflightFor(entry.page, entry.width)) continue;
      if (this.snapshot.pageErrors[entry.page]) continue;
      queue.push({ page: entry.page, width: entry.width });
    }
    this.queue = queue;
    this.launchQueued();
    this.syncRuntime();
  }

  private launchQueued() {
    const limit = this.lowMemoryValue ? READER_LOW_MEMORY_CONCURRENT : READER_MAX_CONCURRENT_PAGES;
    while (this.inflight.size < limit && this.queue.length > 0) {
      const next = this.queue.shift() as QueueItem;
      if (this.hasInflightFor(next.page, next.width)) continue;
      const held = this.resources.get(next.page);
      if (held && held.requestWidth === next.width) continue;
      this.startPageRequest(next.page, next.width);
    }
  }

  private startPageRequest(page: number, width: number) {
    if (this.disposed || !this.versionValue) return;
    const key = `${page}:${width}`;
    if (this.inflight.has(key)) return;
    const held = this.resources.get(page);
    const etag = held && held.requestWidth === width ? held.etag : null;
    const controller = new AbortController();
    const item: InflightItem = {
      key,
      page,
      width,
      controller,
      epoch: this.pageEpoch,
      version: this.versionValue,
      seq: ++this.pageSeq,
      etag,
      revalidate: false,
    };
    this.inflight.set(key, item);
    void this.runPageFetch(item);
  }

  private finishInflight(item: InflightItem) {
    const current = this.inflight.get(item.key);
    if (current === item) this.inflight.delete(item.key);
  }

  private async runPageFetch(item: InflightItem) {
    const fetchPage = this.source.fetchPagePreviewImage;
    if (typeof fetchPage !== 'function') return;
    let result: V9OfficePagePreviewImageResult;
    try {
      result = await fetchPage(this.taskId, this.fileId, {
        page: item.page,
        width: item.width,
        version: item.version,
        etag: item.etag,
        lowMemory: this.lowMemoryValue,
        signal: item.controller.signal,
      });
    } catch (error) {
      this.finishInflight(item);
      if (
        this.disposed ||
        this.background ||
        item.controller.signal.aborted ||
        item.epoch !== this.pageEpoch ||
        this.versionValue !== item.version
      ) {
        return;
      }
      this.handlePageError(item, error);
      return;
    }
    const stale =
      this.disposed ||
      this.background ||
      item.controller.signal.aborted ||
      item.epoch !== this.pageEpoch ||
      this.versionValue !== item.version;
    this.finishInflight(item);
    if (stale) {
      if (result.kind === 'image') {
        try {
          result.resource.release();
        } catch {
          /* ignore */
        }
      }
      this.syncRuntime();
      return;
    }
    if (result.kind === 'not_modified') {
      const held = this.resources.get(item.page);
      if (
        held &&
        held.requestWidth === item.width &&
        held.etag &&
        result.etag &&
        held.etag === result.etag
      ) {
        // 本地仍持有对应图片：304 复用，不重新解码。
        this.schedulePageLoads();
        return;
      }
      if (item.etag) {
        // 本地已不再持有对应图片（或 ETag 不匹配）：释放旧图并无条件重取一次。
        if (held && held.requestWidth === item.width) this.releaseResource(item.page);
        if (this.isPageWidthWanted(item.page, item.width)) {
          this.schedulePageLoads();
        } else {
          this.syncRuntime();
        }
        return;
      }
      // 未带 If-None-Match 仍收到 304：视为异常，不循环重试。
      this.setPageError(item.page, '预览页图校验失败，请重试');
      return;
    }
    const resource = result.resource;
    if (!this.isPageWidthAcceptable(item.page, item.width)) {
      try {
        resource.release();
      } catch {
        /* ignore */
      }
      this.syncRuntime();
      return;
    }
    const existing = this.resources.get(item.page);
    if (existing && existing.requestWidth === 1600 && item.width === 960) {
      try {
        resource.release();
      } catch {
        /* ignore */
      }
    } else {
      if (existing) this.releaseResource(item.page);
      this.storeResource(item.page, item.width, resource);
    }
    this.syncRuntime();
    this.schedulePageLoads();
  }

  private handlePageError(item: InflightItem, error: unknown) {
    if (isFatalAccessError(error)) {
      this.enterFatal(errorMessage(error) || '文件不可用或访问已失效，请返回。', errorCode(error));
      return;
    }
    if (isUnsupportedError(error)) {
      this.enterUnsupported(errorCode(error), errorMessage(error));
      return;
    }
    const code = errorCode(error);
    if (code === 'office_preview_version_stale') {
      void this.handleVersionStale(error);
      return;
    }
    if (code === 'office_preview_not_ready') {
      void this.handleNotReadyReconcile();
      return;
    }
    if (isAbortError(error) && !item.controller.signal.aborted) {
      this.setPageError(item.page, '该页加载超时，点击重试');
      return;
    }
    this.setPageError(item.page, '该页加载失败，点击重试');
  }

  private setPageError(page: number, message: string) {
    this.updateSnapshot({
      pageErrors: { ...this.snapshot.pageErrors, [page]: message },
    });
    this.syncRuntime();
  }

  retryPage(page: number) {
    if (this.disposed) return;
    if (!this.snapshot.pageErrors[page]) return;
    const next = { ...this.snapshot.pageErrors };
    delete next[page];
    this.updateSnapshot({ pageErrors: next });
    this.schedulePageLoads();
  }

  private async handleNotReadyReconcile() {
    if (
      this.disposed ||
      this.notReadyReconcileInFlight ||
      typeof this.source.getPagePreviewStatus !== 'function'
    ) {
      return;
    }
    this.notReadyReconcileInFlight = true;
    const controller = new AbortController();
    this.reconcileController = controller;
    try {
      const status = await this.source.getPagePreviewStatus(this.taskId, this.fileId, {
        signal: controller.signal,
      });
      if (
        this.disposed ||
        this.background ||
        controller.signal.aborted ||
        this.reconcileController !== controller
      ) {
        return;
      }
      this.reconcileController = null;
      this.applyStatus(status);
    } catch (error) {
      if (
        this.disposed ||
        this.background ||
        controller.signal.aborted ||
        this.reconcileController !== controller
      ) {
        return;
      }
      this.reconcileController = null;
      if (isFatalAccessError(error)) {
        this.enterFatal(errorMessage(error) || '文件不可用或访问已失效，请返回。', errorCode(error));
        return;
      }
      if (isUnsupportedError(error)) {
        this.enterUnsupported(errorCode(error), errorMessage(error));
        return;
      }
      this.enterRetryableError('预览状态读取失败，请重试。', errorCode(error) || 'network_error');
    } finally {
      this.notReadyReconcileInFlight = false;
    }
  }

  private async handleVersionStale(error: unknown) {
    if (this.disposed || this.staleRefreshInFlight) return;
    if (this.staleRefreshCount >= 2) {
      this.enterRetryableError('文档版本变化过于频繁，请重试。', 'office_preview_version_stale');
      return;
    }
    this.staleRefreshInFlight = true;
    this.staleRefreshCount += 1;
    const body = errorBody(error);
    const currentVersion =
      body && typeof body.currentVersion === 'string' && body.currentVersion
        ? body.currentVersion
        : null;
    this.clearPollTimer();
    this.clearLongWaitTimer();
    this.clearZoomTimer();
    this.cancelAllPageRequests();
    this.releaseAllResources();
    this.clearSearchState();
    this.pageEpoch += 1;
    this.versionValue = currentVersion;
    this.hdRequested = false;
    this.updateSnapshot({
      ...searchResetPatch(),
      phase: 'preparing',
      message: null,
      code: null,
      reason: null,
      canRetry: false,
      fatal: false,
      preparingLong: false,
      version: currentVersion,
      pageCount: 0,
      pages: [],
      pageRatios: [],
      searchable: false,
      canSearch: false,
      pageErrors: {},
      hdActive: false,
    });
    this.syncRuntime();
    this.startLongWaitTimer();
    if (typeof this.source.getPagePreviewStatus !== 'function') {
      this.staleRefreshInFlight = false;
      this.enterRetryableError('刷新预览版本失败，请重试。', 'office_preview_version_stale');
      return;
    }
    const controller = new AbortController();
    this.reconcileController = controller;
    try {
      const status = await this.source.getPagePreviewStatus(this.taskId, this.fileId, {
        signal: controller.signal,
      });
      if (
        this.disposed ||
        this.background ||
        controller.signal.aborted ||
        this.reconcileController !== controller
      ) {
        this.staleRefreshInFlight = false;
        return;
      }
      this.reconcileController = null;
      this.staleRefreshInFlight = false;
      this.applyStatus(status);
    } catch (refreshError) {
      if (
        this.disposed ||
        this.background ||
        controller.signal.aborted ||
        this.reconcileController !== controller
      ) {
        this.staleRefreshInFlight = false;
        return;
      }
      this.reconcileController = null;
      this.staleRefreshInFlight = false;
      if (isFatalAccessError(refreshError)) {
        this.enterFatal(
          errorMessage(refreshError) || '文件不可用或访问已失效，请返回。',
          errorCode(refreshError)
        );
        return;
      }
      if (isUnsupportedError(refreshError)) {
        this.enterUnsupported(errorCode(refreshError), errorMessage(refreshError));
        return;
      }
      this.enterRetryableError('刷新预览版本失败，请重试。', errorCode(refreshError) || 'network_error');
    }
  }

  private revalidateCurrentPage() {
    if (
      this.disposed ||
      this.background ||
      this.snapshot.phase !== 'ready' ||
      !this.versionValue ||
      typeof this.source.fetchPagePreviewImage !== 'function'
    ) {
      return;
    }
    const page = this.currentPageValue;
    const held = this.resources.get(page);
    if (!held || !held.etag) return;
    const width = held.requestWidth;
    const key = `revalidate:${page}:${width}`;
    if (this.inflight.has(key)) return;
    const controller = new AbortController();
    const item: InflightItem = {
      key,
      page,
      width,
      controller,
      epoch: this.pageEpoch,
      version: this.versionValue,
      seq: ++this.pageSeq,
      etag: held.etag,
      revalidate: true,
    };
    this.inflight.set(key, item);
    this.syncRuntime();
    void this.runPageFetch(item);
  }

  // ---- 页面导航 / 缩放 / 低内存 ----

  private clampPage(page: number): number {
    const count = Math.max(1, this.snapshot.pageCount);
    if (!Number.isFinite(page)) return this.currentPageValue;
    return Math.min(Math.max(1, Math.round(page)), count);
  }

  setCurrentPage(page: number, options: { scroll?: boolean } = {}) {
    if (this.snapshot.phase !== 'ready') return;
    const next = this.clampPage(page);
    if (next === this.currentPageValue) {
      if (options.scroll) {
        this.updateSnapshot({
          scrollTargetPage: next,
          navToken: this.snapshot.navToken + 1,
        });
      }
      return;
    }
    this.currentPageValue = next;
    const highlight =
      this.snapshot.highlight && this.snapshot.highlight.page !== next
        ? null
        : this.snapshot.highlight;
    const patch: Partial<ReaderSnapshot> = { currentPage: next, highlight };
    if (options.scroll) {
      patch.scrollTargetPage = next;
      patch.navToken = this.snapshot.navToken + 1;
    }
    this.updateSnapshot(patch);
    this.schedulePageLoads();
  }

  setCurrentPageFromScroll(page: number) {
    this.setCurrentPage(page, { scroll: false });
  }

  nextPage() {
    this.setCurrentPage(this.currentPageValue + 1, { scroll: true });
  }

  prevPage() {
    this.setCurrentPage(this.currentPageValue - 1, { scroll: true });
  }

  jumpToPage(page: number): boolean {
    if (this.snapshot.phase !== 'ready') return false;
    if (!Number.isFinite(page) || !Number.isInteger(page)) return false;
    if (page < 1 || page > this.snapshot.pageCount) return false;
    this.setCurrentPage(page, { scroll: true });
    return true;
  }

  setZoom(zoom: number) {
    if (!Number.isFinite(zoom)) return;
    const next = Math.min(3, Math.max(0.5, Math.round(zoom * 100) / 100));
    if (next === this.zoomValue) return;
    this.zoomValue = next;
    const keepHd = this.hdRequested && next > 1 && this.supports1600();
    this.hdRequested = keepHd;
    this.updateSnapshot({
      zoom: next,
      fitWidth: Math.abs(next - 1) < 0.001,
      hdActive: keepHd,
    });
    this.schedulePageLoads();
    this.clearZoomTimer();
    if (this.disposed) return;
    if (next > 1 && this.supports1600()) {
      this.zoomTimer = setTimeout(() => {
        this.zoomTimer = null;
        this.settleZoom();
      }, READER_HD_DEBOUNCE_MS);
    } else if (this.hdRequested) {
      this.hdRequested = false;
      this.updateSnapshot({ hdActive: false });
      this.schedulePageLoads();
    }
  }

  zoomIn() {
    const next = READER_ZOOM_STEPS.find((step) => step > this.zoomValue + 0.001);
    this.setZoom(next ?? READER_ZOOM_STEPS[READER_ZOOM_STEPS.length - 1]);
  }

  zoomOut() {
    let next: number = READER_ZOOM_STEPS[0];
    for (let index = READER_ZOOM_STEPS.length - 1; index >= 0; index -= 1) {
      if (READER_ZOOM_STEPS[index] < this.zoomValue - 0.001) {
        next = READER_ZOOM_STEPS[index];
        break;
      }
    }
    this.setZoom(next);
  }

  setFitWidth() {
    this.setZoom(1);
  }

  private settleZoom() {
    if (this.disposed || this.background || this.snapshot.phase !== 'ready') return;
    const wantHd = this.zoomValue > 1 && this.supports1600();
    this.hdRequested = wantHd;
    this.updateSnapshot({ hdActive: wantHd });
    this.schedulePageLoads();
  }

  setLowMemory(value: boolean) {
    if (this.lowMemoryValue === value) return;
    this.lowMemoryValue = value;
    this.updateSnapshot({ lowMemory: value });
    this.schedulePageLoads();
  }

  // ---- 搜索 ----

  openSearch() {
    if (this.snapshot.phase !== 'ready' || !this.snapshot.canSearch) return;
    this.updateSnapshot({ searchOpen: true });
  }

  closeSearch() {
    if (!this.snapshot.searchOpen && !this.snapshot.searchLoading && !this.snapshot.searchLoadingMore) {
      return;
    }
    this.clearSearchTimer();
    if (this.searchController) {
      this.searchController.abort();
      this.searchController = null;
    }
    this.updateSnapshot({
      searchOpen: false,
      searchLoading: false,
      searchLoadingMore: false,
    });
  }

  private clearSearchState() {
    this.searchQueryGen += 1;
    this.clearSearchTimer();
    if (this.searchController) {
      this.searchController.abort();
      this.searchController = null;
    }
    this.updateSnapshot(searchResetPatch());
  }

  setSearchQuery(text: string) {
    const value = typeof text === 'string' ? text : '';
    this.clearSearchTimer();
    this.searchQueryGen += 1;
    const gen = this.searchQueryGen;
    if (this.searchController) {
      this.searchController.abort();
      this.searchController = null;
    }
    const trimmed = value.trim();
    const reset: Partial<ReaderSnapshot> = {
      searchQuery: value,
      searchCommittedQuery: '',
      searchResults: [],
      searchNextCursor: null,
      searchTruncated: false,
      searchLoading: false,
      searchLoadingMore: false,
      searchError: null,
      searchUnavailable: false,
      highlight: null,
    };
    if (!trimmed) {
      this.updateSnapshot(reset);
      return;
    }
    if (trimmed.length > READER_MAX_QUERY_LENGTH) {
      this.updateSnapshot({
        ...reset,
        searchError: `搜索词最多 ${READER_MAX_QUERY_LENGTH} 个字符`,
      });
      return;
    }
    if (this.snapshot.phase !== 'ready' || !this.snapshot.canSearch || !this.versionValue) {
      this.updateSnapshot({
        ...reset,
        searchUnavailable: true,
        searchError: this.snapshot.searchable
          ? '当前暂不支持搜索，请稍后重试'
          : '该文档暂无文本层，无法搜索',
      });
      return;
    }
    this.updateSnapshot(reset);
    this.searchTimer = setTimeout(() => {
      this.searchTimer = null;
      void this.runSearch(trimmed, null, 'new', gen);
    }, READER_SEARCH_DEBOUNCE_MS);
  }

  private async runSearch(
    query: string,
    cursor: string | null,
    mode: 'new' | 'more',
    gen: number
  ) {
    if (
      this.disposed ||
      this.background ||
      this.snapshot.phase !== 'ready' ||
      !this.snapshot.canSearch ||
      !this.versionValue ||
      typeof this.source.searchPagePreview !== 'function'
    ) {
      return;
    }
    if (gen !== this.searchQueryGen) return;
    if (mode === 'more' && (this.snapshot.searchLoading || this.snapshot.searchLoadingMore)) return;
    const controller = new AbortController();
    this.searchController = controller;
    const version = this.versionValue;
    this.updateSnapshot(
      mode === 'new'
        ? { searchLoading: true, searchLoadingMore: false, searchError: null }
        : { searchLoadingMore: true, searchError: null }
    );
    try {
      const result = await this.source.searchPagePreview(this.taskId, this.fileId, {
        query,
        version,
        cursor: cursor ?? null,
        signal: controller.signal,
      });
      if (
        this.disposed ||
        this.background ||
        controller.signal.aborted ||
        this.searchController !== controller ||
        gen !== this.searchQueryGen ||
        this.versionValue !== version ||
        this.snapshot.phase !== 'ready'
      ) {
        return;
      }
      this.searchController = null;
      if (result.searchable === false) {
        this.updateSnapshot({
          searchLoading: false,
          searchLoadingMore: false,
          searchUnavailable: true,
          searchError: '该文档暂无文本层，无法搜索',
          searchResults: [],
          searchNextCursor: null,
          searchTruncated: false,
        });
        return;
      }
      const results =
        mode === 'new'
          ? result.results
          : [...this.snapshot.searchResults, ...result.results];
      this.updateSnapshot({
        searchLoading: false,
        searchLoadingMore: false,
        searchError: null,
        searchUnavailable: false,
        searchCommittedQuery: query,
        searchResults: results,
        searchNextCursor: result.nextCursor,
        searchTruncated: result.truncated,
      });
    } catch (error) {
      if (
        this.disposed ||
        this.background ||
        controller.signal.aborted ||
        this.searchController !== controller ||
        gen !== this.searchQueryGen ||
        this.versionValue !== version
      ) {
        return;
      }
      this.searchController = null;
      if (isFatalAccessError(error)) {
        this.enterFatal(errorMessage(error) || '文件不可用或访问已失效，请返回。', errorCode(error));
        return;
      }
      if (isUnsupportedError(error)) {
        this.enterUnsupported(errorCode(error), errorMessage(error));
        return;
      }
      const code = errorCode(error);
      if (code === 'office_preview_version_stale') {
        void this.handleVersionStale(error);
        return;
      }
      if (code === 'office_preview_search_unavailable') {
        this.updateSnapshot({
          searchLoading: false,
          searchLoadingMore: false,
          searchUnavailable: true,
          searchError: '该文档暂无文本层，无法搜索',
          searchResults: [],
          searchNextCursor: null,
          searchTruncated: false,
        });
        return;
      }
      if (code === 'office_preview_not_ready') {
        this.updateSnapshot({
          searchLoading: false,
          searchLoadingMore: false,
          searchError: '预览尚未就绪，请稍后重试',
        });
        return;
      }
      this.updateSnapshot({
        searchLoading: false,
        searchLoadingMore: false,
        searchError: '搜索失败，请重试',
      });
    }
  }

  loadMoreSearch() {
    if (
      this.disposed ||
      !this.snapshot.searchNextCursor ||
      !this.snapshot.searchCommittedQuery ||
      this.snapshot.searchLoading ||
      this.snapshot.searchLoadingMore ||
      !this.snapshot.canSearch
    ) {
      return;
    }
    void this.runSearch(
      this.snapshot.searchCommittedQuery,
      this.snapshot.searchNextCursor,
      'more',
      this.searchQueryGen
    );
  }

  selectSearchResult(result: V9OfficePagePreviewSearchResult, boxes?: V9OfficePagePreviewBox[]) {
    if (!result || !Number.isInteger(result.page) || result.page < 1) return;
    if (this.snapshot.phase !== 'ready') return;
    const page = Math.min(Math.max(1, result.page), Math.max(1, this.snapshot.pageCount));
    const meta = this.snapshot.pages.find((item) => item.page === page);
    const candidate =
      boxes !== undefined
        ? boxes
        : result.snippets.flatMap((snippet) => snippet.boxes || []);
    const reliable = meta ? reliablePreviewBoxes(candidate, meta) : [];
    this.setCurrentPage(page, { scroll: true });
    this.updateSnapshot({
      highlight: reliable.length ? { page, boxes: reliable } : null,
    });
  }

  // ---- 摘要 / 菜单 ----

  setSummaryMode(value: boolean) {
    if (this.snapshot.summaryMode === value) return;
    this.updateSnapshot({ summaryMode: value, menuOpen: false });
  }

  setMenuOpen(value: boolean) {
    if (this.snapshot.menuOpen === value) return;
    this.updateSnapshot({ menuOpen: value });
  }
}
