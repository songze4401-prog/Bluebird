/// <reference types="jest" />
/**
 * 阶段 6B+3：阅读器控制器确定性单测。
 *
 * 全部使用可控 Promise 与 Jest 假定时器：断言请求次数、轮询间隔、并发峰值、
 * 资源释放（release 调用）、晚到回调与错误降级。
 */
import type {
  V9OfficePagePreviewCapabilities,
  V9OfficePagePreviewImageResult,
  V9OfficePagePreviewStatusView,
  V9OfficeSource,
} from '../../app/v9/backend/types';
import {
  OfficePageReaderController,
  READER_HD_DEBOUNCE_MS,
  READER_LONG_WAIT_MS,
  READER_MAX_QUERY_LENGTH,
  READER_POLL_FALLBACK_MS,
  READER_SEARCH_DEBOUNCE_MS,
  computePollDelay,
  detectLowMemoryDevice,
  reliablePreviewBoxes,
} from '../../app/v9/components/office/reader-controller';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flush(rounds = 4) {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

function makeCapability(
  overrides: Partial<V9OfficePagePreviewCapabilities> = {}
): V9OfficePagePreviewCapabilities {
  return {
    enabled: true,
    available: true,
    formats: ['docx'],
    widths: [960, 1600],
    search: true,
    leaseTtlMs: 10000,
    retryAfterMs: 800,
    reason: null,
    usable: true,
    ...overrides,
  };
}

function pagesMeta(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    page: index + 1,
    widthPt: 595.3,
    heightPt: 841.9,
    aspectRatio: 0.7071,
  }));
}

function preparingStatus(
  overrides: Partial<V9OfficePagePreviewStatusView> = {}
): V9OfficePagePreviewStatusView {
  return {
    status: 'preparing',
    version: 'pv1',
    pageCount: 0,
    pages: [],
    pageRatios: [],
    searchable: false,
    widths: [960, 1600],
    retryAfterMs: 800,
    leaseTtlMs: 10000,
    reason: null,
    code: null,
    retryable: true,
    message: null,
    degraded: null,
    format: 'docx',
    ...overrides,
  };
}

function readyStatus(
  count = 3,
  overrides: Partial<V9OfficePagePreviewStatusView> = {}
): V9OfficePagePreviewStatusView {
  const pages = pagesMeta(count);
  return {
    status: 'ready',
    version: 'pv1',
    pageCount: count,
    pages,
    pageRatios: pages.map((page) => page.aspectRatio),
    searchable: true,
    widths: [960, 1600],
    retryAfterMs: null,
    leaseTtlMs: null,
    reason: null,
    code: null,
    retryable: true,
    message: null,
    degraded: null,
    format: 'docx',
    ...overrides,
  };
}

function failedStatus(
  overrides: Partial<V9OfficePagePreviewStatusView> = {}
): V9OfficePagePreviewStatusView {
  return {
    status: 'failed',
    version: null,
    pageCount: 0,
    pages: [],
    pageRatios: [],
    searchable: false,
    widths: [960, 1600],
    retryAfterMs: null,
    leaseTtlMs: null,
    reason: 'office_preview_cancelled',
    code: 'office_preview_cancelled',
    retryable: true,
    message: null,
    degraded: null,
    format: 'docx',
    ...overrides,
  };
}

function unsupportedStatus(reason = 'office_preview_engine_missing') {
  return {
    status: 'unsupported',
    version: null,
    pageCount: 0,
    pages: [],
    pageRatios: [],
    searchable: false,
    widths: [960, 1600],
    retryAfterMs: null,
    leaseTtlMs: null,
    reason,
    code: null,
    retryable: false,
    message: null,
    degraded: 'true',
    format: 'docx',
  } as V9OfficePagePreviewStatusView;
}

function apiError(status: number, code: string | null, body: Record<string, unknown> | null = null) {
  return Object.assign(new Error(code || 'request failed'), {
    name: 'ApiError',
    status,
    code,
    body,
  });
}

interface FetchCall {
  page: number;
  width: number;
  version: string;
  etag?: string | null;
  signal?: AbortSignal;
  deferred: ReturnType<typeof deferred<V9OfficePagePreviewImageResult>>;
}

function makeSource(overrides: Partial<V9OfficeSource> = {}) {
  const fetchCalls: FetchCall[] = [];
  const releases: jest.Mock[] = [];
  const source: V9OfficeSource = {
    isEnabled: jest.fn(),
    listSessionDeliveries: jest.fn(),
    listForTask: jest.fn(),
    preview: jest.fn(),
    download: jest.fn(),
    saveToWorkspace: jest.fn(),
    subscribeTaskEvents: jest.fn(),
    createTask: jest.fn(),
    pagePreviewCapabilities: jest.fn(),
    preparePagePreview: jest.fn(),
    getPagePreviewStatus: jest.fn(),
    fetchPagePreviewImage: jest.fn((_taskId, _fileId, params) => {
      const pending = deferred<V9OfficePagePreviewImageResult>();
      fetchCalls.push({ ...params, deferred: pending });
      return pending.promise;
    }),
    searchPagePreview: jest.fn(),
    ...overrides,
  };
  const resolveImage = (
    call: FetchCall,
    options: { uri?: string; etag?: string | null } = {}
  ) => {
    const release = jest.fn();
    releases.push(release);
    call.deferred.resolve({
      kind: 'image',
      resource: {
        uri: options.uri ?? `blob:page-${call.page}-${call.width}-${fetchCalls.indexOf(call)}`,
        etag: options.etag === undefined ? `"etag-${call.page}-${call.width}"` : options.etag,
        width: call.width,
        height: Math.round(call.width * 1.414),
        release,
      },
    });
    return release;
  };
  return { source, fetchCalls, releases, resolveImage };
}

function makeController(
  source: V9OfficeSource,
  overrides: Partial<ConstructorParameters<typeof OfficePageReaderController>[0]> = {}
) {
  return new OfficePageReaderController({
    source,
    taskId: 't1',
    fileId: 'f1',
    summary: null,
    capability: makeCapability(),
    ...overrides,
  });
}

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('轮询间隔与低内存探测', () => {
  it('computePollDelay 取 retryAfterMs 与 leaseTtlMs/2 中较小正值，缺失安全回退', () => {
    expect(computePollDelay(800, 10000)).toBe(800);
    expect(computePollDelay(5000, 4000)).toBe(2000);
    expect(computePollDelay(0, 10000)).toBe(5000);
    expect(computePollDelay(undefined, undefined)).toBe(READER_POLL_FALLBACK_MS);
    expect(computePollDelay(NaN, -5)).toBe(READER_POLL_FALLBACK_MS);
    expect(computePollDelay('800', 10000)).toBe(5000);
    expect(computePollDelay(null, Infinity)).toBe(READER_POLL_FALLBACK_MS);
    expect(computePollDelay(120, 100)).toBe(50);
  });

  it('detectLowMemoryDevice 依据 navigator.deviceMemory 保守判断', () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    try {
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { deviceMemory: 2 } });
      expect(detectLowMemoryDevice()).toBe(true);
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { deviceMemory: 8 } });
      expect(detectLowMemoryDevice()).toBe(false);
      Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {} });
      expect(detectLowMemoryDevice()).toBe(false);
    } finally {
      if (original) Object.defineProperty(globalThis, 'navigator', original);
      else delete (globalThis as { navigator?: unknown }).navigator;
    }
  });
});

describe('显式打开与 200 / 202 流程', () => {
  it('能力缺失/不可用：直接降级摘要，不发 POST', async () => {
    const { source } = makeSource();
    const controller = makeController(source, { capability: null });
    controller.start();
    await flush();
    expect(source.preparePagePreview).not.toHaveBeenCalled();
    expect(controller.getSnapshot().phase).toBe('unsupported');
    expect(controller.getSnapshot().reason).toBe('capability_unavailable');
    expect(controller.getSnapshot().canRetry).toBe(false);

    const disabled = makeSource();
    const controller2 = makeController(disabled.source, {
      capability: makeCapability({ enabled: false, usable: false }),
    });
    controller2.start();
    await flush();
    expect(disabled.source.preparePagePreview).not.toHaveBeenCalled();
    expect(controller2.getSnapshot().phase).toBe('unsupported');
  });

  it('初始立即处于 preparing；200 ready 直接取首页且不轮询 GET', async () => {
    const { source, fetchCalls } = makeSource();
    (source.preparePagePreview as jest.Mock).mockResolvedValue(readyStatus(3));
    const controller = makeController(source);
    // 构造后首帧即准备界面，尚未发请求
    expect(controller.getSnapshot().phase).toBe('preparing');
    expect(source.preparePagePreview).not.toHaveBeenCalled();
    controller.start();
    expect(source.preparePagePreview).toHaveBeenCalledTimes(1);
    await flush();
    expect(source.getPagePreviewStatus).not.toHaveBeenCalled();
    const snap = controller.getSnapshot();
    expect(snap.phase).toBe('ready');
    expect(snap.pageCount).toBe(3);
    expect(snap.currentPage).toBe(1);
    // 当前页优先：第一笔页图请求是第 1 页 960
    expect(fetchCalls[0]).toMatchObject({ page: 1, width: 960, version: 'pv1' });
    expect(fetchCalls.length).toBe(2);
    expect(fetchCalls[1].page).toBe(2);
  });

  it('202 轮询续租：每次返回 preparing 按较小正值安排下一次；GET 在途不重叠；ready 后取页', async () => {
    const { source, fetchCalls } = makeSource();
    (source.preparePagePreview as jest.Mock).mockResolvedValue(
      preparingStatus({ retryAfterMs: 5000, leaseTtlMs: 4000 })
    );
    const firstPoll = deferred<V9OfficePagePreviewStatusView>();
    const secondPoll = deferred<V9OfficePagePreviewStatusView>();
    const getStatus = source.getPagePreviewStatus as jest.Mock;
    getStatus.mockReturnValueOnce(firstPoll.promise).mockReturnValueOnce(secondPoll.promise);
    const controller = makeController(source);
    controller.start();
    await flush();
    // min(5000, 4000/2=2000) = 2000
    await jest.advanceTimersByTimeAsync(1999);
    expect(getStatus).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(getStatus).toHaveBeenCalledTimes(1);
    // 在途期间推进时间不重叠
    await jest.advanceTimersByTimeAsync(5000);
    expect(getStatus).toHaveBeenCalledTimes(1);
    firstPoll.resolve(preparingStatus({ retryAfterMs: 300, leaseTtlMs: 10000 }));
    await flush();
    await jest.advanceTimersByTimeAsync(299);
    expect(getStatus).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect(getStatus).toHaveBeenCalledTimes(2);
    secondPoll.resolve(readyStatus(4));
    await flush();
    expect(controller.getSnapshot().phase).toBe('ready');
    expect(controller.getSnapshot().pageCount).toBe(4);
    expect(fetchCalls[0]).toMatchObject({ page: 1, width: 960 });
    expect(source.preparePagePreview).toHaveBeenCalledTimes(1);
  });

  it('长等待提示：5 秒后明示首次排版较慢，不伪造百分比；ready 后清除', async () => {
    const { source } = makeSource();
    (source.preparePagePreview as jest.Mock).mockResolvedValue(preparingStatus());
    const getStatus = source.getPagePreviewStatus as jest.Mock;
    getStatus.mockResolvedValue(preparingStatus());
    const controller = makeController(source);
    controller.start();
    await flush();
    expect(controller.getSnapshot().preparingLong).toBe(false);
    await jest.advanceTimersByTimeAsync(READER_LONG_WAIT_MS - 1);
    expect(controller.getSnapshot().preparingLong).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(controller.getSnapshot().preparingLong).toBe(true);
    // 下一次轮询返回 ready
    getStatus.mockResolvedValue(readyStatus(1));
    await jest.advanceTimersByTimeAsync(800);
    await flush();
    expect(controller.getSnapshot().phase).toBe('ready');
    expect(controller.getSnapshot().preparingLong).toBe(false);
  });
});

describe('后台暂停 / 回前台对账 / 网络错误', () => {
  it('后台停止轮询并取消本地 POST；回前台立即 GET 对账，租约过期需显式重试', async () => {
    const { source } = makeSource();
    const prepare = deferred<V9OfficePagePreviewStatusView>();
    (source.preparePagePreview as jest.Mock).mockReturnValue(prepare.promise);
    const getStatus = source.getPagePreviewStatus as jest.Mock;
    const controller = makeController(source);
    controller.start();
    const signal = (source.preparePagePreview as jest.Mock).mock.calls[0][2].signal as AbortSignal;
    expect(signal.aborted).toBe(false);

    controller.handleBackground();
    expect(signal.aborted).toBe(true);
    await jest.advanceTimersByTimeAsync(30000);
    expect(getStatus).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);

    const foreground = deferred<V9OfficePagePreviewStatusView>();
    getStatus.mockReturnValueOnce(foreground.promise);
    const foregroundPromise = controller.handleForeground();
    expect(getStatus).toHaveBeenCalledTimes(1);
    foreground.resolve(failedStatus({ retryable: true }));
    await foregroundPromise;
    await flush();
    expect(controller.getSnapshot().phase).toBe('failed');
    expect(controller.getSnapshot().canRetry).toBe(true);
    // 禁止自动循环 POST
    await jest.advanceTimersByTimeAsync(20000);
    expect(source.preparePagePreview).toHaveBeenCalledTimes(1);
    controller.retry();
    await flush();
    expect(source.preparePagePreview).toHaveBeenCalledTimes(2);
  });

  it('ready 时后台取消在途页图请求，回前台 GET 对账后补取', async () => {
    const { source, fetchCalls, resolveImage } = makeSource();
    (source.preparePagePreview as jest.Mock).mockResolvedValue(readyStatus(3));
    const getStatus = source.getPagePreviewStatus as jest.Mock;
    const controller = makeController(source);
    controller.start();
    await flush();
    expect(fetchCalls.length).toBe(2);
    const firstSignal = fetchCalls[0].signal as AbortSignal;
    controller.handleBackground();
    expect(firstSignal.aborted).toBe(true);
    expect(controller.getSnapshot().inFlightPageRequests).toBe(0);
    expect(controller.getSnapshot().activeResources).toBe(0);

    getStatus.mockResolvedValueOnce(readyStatus(3));
    const foreground = controller.handleForeground();
    await flush();
    await foreground;
    expect(getStatus).toHaveBeenCalledTimes(1);
    // 无本地资源：重新排队当前页（无需 304 条件请求）
    expect(fetchCalls.length).toBeGreaterThan(2);
    const retryCall = fetchCalls[fetchCalls.length - 1];
    expect(retryCall.etag == null).toBe(true);
    resolveImage(retryCall);
    await flush();
    expect(controller.getSnapshot().images[retryCall.page]).toBeTruthy();
  });

  it('连续 3 次网络错误停止轮询并提供显式重试；重试重新 POST', async () => {
    const { source } = makeSource();
    (source.preparePagePreview as jest.Mock).mockResolvedValue(preparingStatus());
    const getStatus = source.getPagePreviewStatus as jest.Mock;
    getStatus.mockRejectedValue(apiError(0, null));
    const controller = makeController(source);
    controller.start();
    await flush();
    await jest.advanceTimersByTimeAsync(800);
    await flush();
    expect(getStatus).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(800);
    await flush();
    expect(getStatus).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(800);
    await flush();
    expect(getStatus).toHaveBeenCalledTimes(3);
    const snap = controller.getSnapshot();
    expect(snap.phase).toBe('error');
    expect(snap.canRetry).toBe(true);
    expect(snap.message).toContain('网络');
    await jest.advanceTimersByTimeAsync(10000);
    expect(getStatus).toHaveBeenCalledTimes(3);
    expect(jest.getTimerCount()).toBe(0);
    controller.retry();
    await flush();
    expect(source.preparePagePreview).toHaveBeenCalledTimes(2);
  });
});

describe('失败 / 不支持 / 访问撤销降级', () => {
  it('failed 明确降级且不自动 POST；retryable=false 不提供重试', async () => {
    const { source } = makeSource();
    (source.preparePagePreview as jest.Mock).mockResolvedValue(preparingStatus());
    const getStatus = source.getPagePreviewStatus as jest.Mock;
    getStatus.mockResolvedValueOnce(failedStatus({ retryable: false, code: 'office_preview_layout_failed', reason: 'office_preview_layout_failed' }));
    const controller = makeController(source);
    controller.start();
    await flush();
    await jest.advanceTimersByTimeAsync(800);
    await flush();
    expect(controller.getSnapshot().phase).toBe('failed');
    expect(controller.getSnapshot().canRetry).toBe(false);
    await jest.advanceTimersByTimeAsync(5000);
    expect(source.preparePagePreview).toHaveBeenCalledTimes(1);
  });

  it('unsupported 状态与错误码（关闭开关/缺引擎）明确降级', async () => {
    const { source } = makeSource();
    (source.preparePagePreview as jest.Mock).mockResolvedValue(unsupportedStatus());
    const controller = makeController(source);
    controller.start();
    await flush();
    expect(controller.getSnapshot().phase).toBe('unsupported');
    expect(controller.getSnapshot().reason).toBe('office_preview_engine_missing');
    expect(controller.getSnapshot().message).toContain('排版引擎');

    const disabled = makeSource();
    (disabled.source.preparePagePreview as jest.Mock).mockRejectedValue(
      apiError(409, 'office_preview_disabled')
    );
    const controller2 = makeController(disabled.source);
    controller2.start();
    await flush();
    expect(controller2.getSnapshot().phase).toBe('unsupported');
    expect(controller2.getSnapshot().reason).toBe('office_preview_disabled');

    const cacheFull = makeSource();
    (cacheFull.source.preparePagePreview as jest.Mock).mockRejectedValue(
      apiError(507, 'office_preview_cache_full')
    );
    const controller3 = makeController(cacheFull.source);
    controller3.start();
    await flush();
    expect(controller3.getSnapshot().phase).toBe('error');
    expect(controller3.getSnapshot().canRetry).toBe(true);
  });

  it('401/403/404/409 原件撤销：立即清屏并释放全部图片资源与搜索状态', async () => {
    for (const status of [401, 403, 404, 409]) {
      const { source, fetchCalls, resolveImage } = makeSource();
      (source.preparePagePreview as jest.Mock).mockResolvedValue(readyStatus(5, { searchable: true }));
      (source.searchPagePreview as jest.Mock).mockResolvedValue({
        version: 'pv1',
        results: [{ page: 1, snippets: [{ text: '命中', boxes: [] }] }],
        nextCursor: null,
        truncated: false,
        searchable: true,
      });
      const controller = makeController(source);
      controller.start();
      await flush();
      const release1 = resolveImage(fetchCalls[0]);
      resolveImage(fetchCalls[1]);
      await flush();
      expect(controller.getSnapshot().activeResources).toBe(2);
      controller.openSearch();
      controller.setSearchQuery('命中');
      await jest.advanceTimersByTimeAsync(READER_SEARCH_DEBOUNCE_MS);
      await flush();
      expect(controller.getSnapshot().searchResults.length).toBe(1);

      controller.nextPage();
      await flush();
      // 找到第 2 页的请求并让它失败（第 2 页已加载则取第 3 页）
      const pending = fetchCalls[fetchCalls.length - 1];
      const code = status === 409 ? 'office_files_unavailable' : status === 404 ? 'office_file_not_found' : null;
      pending.deferred.reject(apiError(status, code));
      await flush();
      const snap = controller.getSnapshot();
      expect(snap.phase).toBe('error');
      expect(snap.fatal).toBe(true);
      expect(snap.canRetry).toBe(false);
      expect(snap.activeResources).toBe(0);
      expect(snap.images).toEqual({});
      expect(snap.searchResults).toEqual([]);
      expect(snap.searchQuery).toBe('');
      expect(snap.highlight).toBeNull();
      expect(release1).toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
    }
  });
});

describe('409 分支：not_ready 回查 / version_stale 清空刷新', () => {
  it('页图 409 not_ready：回查 GET 状态（不 POST），preparing 时继续轮询', async () => {
    const { source, fetchCalls } = makeSource();
    (source.preparePagePreview as jest.Mock).mockResolvedValue(readyStatus(3));
    const getStatus = source.getPagePreviewStatus as jest.Mock;
    const controller = makeController(source);
    controller.start();
    await flush();
    const page1 = fetchCalls[0];
    const page2 = fetchCalls[1];
    getStatus.mockResolvedValueOnce(preparingStatus({ version: 'pv1', retryAfterMs: 500, leaseTtlMs: 10000 }));
    page1.deferred.reject(apiError(409, 'office_preview_not_ready', { status: 'preparing' }));
    await flush();
    expect(getStatus).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().phase).toBe('preparing');
    expect(controller.getSnapshot().activeResources).toBe(0);
    expect(source.preparePagePreview).toHaveBeenCalledTimes(1);
    // 邻居请求也被取消
    expect((page2.signal as AbortSignal).aborted).toBe(true);

    getStatus.mockResolvedValueOnce(readyStatus(3));
    await jest.advanceTimersByTimeAsync(500);
    await flush();
    expect(controller.getSnapshot().phase).toBe('ready');
    expect(source.preparePagePreview).toHaveBeenCalledTimes(1);
    // 重新取页
    expect(fetchCalls.length).toBeGreaterThan(2);
  });

  it('页图 409 version_stale：清空旧页/搜索/游标，GET 刷新后按新版本取页，不自动 POST', async () => {
    const { source, fetchCalls, resolveImage, releases } = makeSource();
    (source.preparePagePreview as jest.Mock).mockResolvedValue(readyStatus(4));
    (source.searchPagePreview as jest.Mock).mockResolvedValue({
      version: 'pv1',
      results: [{ page: 1, snippets: [{ text: '命中', boxes: [] }] }],
      nextCursor: 'cur1',
      truncated: true,
      searchable: true,
    });
    const getStatus = source.getPagePreviewStatus as jest.Mock;
    const controller = makeController(source);
    controller.start();
    await flush();
    const release1 = resolveImage(fetchCalls[0]);
    await flush();
    controller.openSearch();
    controller.setSearchQuery('命中');
    await jest.advanceTimersByTimeAsync(READER_SEARCH_DEBOUNCE_MS);
    await flush();
    expect(controller.getSnapshot().searchResults.length).toBe(1);
    expect(controller.getSnapshot().searchNextCursor).toBe('cur1');

    // 触发第 2 页取图错误：version_stale
    controller.nextPage();
    await flush();
    const staleCall = fetchCalls[fetchCalls.length - 1];
    const refreshed = deferred<V9OfficePagePreviewStatusView>();
    getStatus.mockReturnValueOnce(refreshed.promise);
    staleCall.deferred.reject(
      apiError(409, 'office_preview_version_stale', { currentVersion: 'pv2' })
    );
    await flush();
    expect(release1).toHaveBeenCalled();
    let snap = controller.getSnapshot();
    expect(snap.phase).toBe('preparing');
    expect(snap.version).toBe('pv2');
    expect(snap.images).toEqual({});
    expect(snap.activeResources).toBe(0);
    expect(snap.searchResults).toEqual([]);
    expect(snap.searchQuery).toBe('');
    expect(snap.searchNextCursor).toBeNull();
    expect(snap.highlight).toBeNull();
    expect(getStatus).toHaveBeenCalledTimes(1);
    expect(source.preparePagePreview).toHaveBeenCalledTimes(1);

    refreshed.resolve(readyStatus(4, { version: 'pv2' }));
    await flush();
    snap = controller.getSnapshot();
    expect(snap.phase).toBe('ready');
    expect(snap.version).toBe('pv2');
    const after = fetchCalls[fetchCalls.length - 1];
    expect(after.version).toBe('pv2');
    expect(source.preparePagePreview).toHaveBeenCalledTimes(1);
    expect(releases.length).toBeGreaterThanOrEqual(1);
  });
});

describe('304 条件请求与本地资源', () => {
  it('回前台对账同版本：带 ETag 条件请求，本地仍持有且 304 时复用不重取', async () => {
    const { source, fetchCalls, resolveImage, releases } = makeSource();
    (source.preparePagePreview as jest.Mock).mockResolvedValue(readyStatus(3));
    const getStatus = source.getPagePreviewStatus as jest.Mock;
    const controller = makeController(source);
    controller.start();
    await flush();
    const call1 = fetchCalls[0];
    const release1 = resolveImage(call1, { etag: '"e1"' });
    resolveImage(fetchCalls[1], { etag: '"e2"' });
    await flush();
    expect(controller.getSnapshot().images[1]?.uri).toBe('blob:page-1-960-0');
    const beforeCalls = fetchCalls.length;

    controller.handleBackground();
    getStatus.mockResolvedValueOnce(readyStatus(3));
    const foreground = controller.handleForeground();
    await flush();
    await foreground;
    // 条件请求：page1 960 带 If-None-Match
    expect(fetchCalls.length).toBe(beforeCalls + 1);
    const revalidate = fetchCalls[fetchCalls.length - 1];
    expect(revalidate.page).toBe(1);
    expect(revalidate.etag).toBe('"e1"');
    revalidate.deferred.resolve({ kind: 'not_modified', etag: '"e1"' });
    await flush();
    expect(release1).not.toHaveBeenCalled();
    expect(releases.filter((spy) => spy === release1)).toHaveLength(1);
    expect(controller.getSnapshot().images[1]?.uri).toBe('blob:page-1-960-0');
    // 304 复用后不再重取：总请求数只多了这一条条件请求
    expect(fetchCalls.length).toBe(beforeCalls + 1);
  });

  it('304 到达时本地图片已被释放：无条件重取一次（不带 ETag），再 304 不循环', async () => {
    const { source, fetchCalls, resolveImage, releases } = makeSource();
    (source.preparePagePreview as jest.Mock).mockResolvedValue(readyStatus(3));
    const getStatus = source.getPagePreviewStatus as jest.Mock;
    const controller = makeController(source);
    controller.start();
    await flush();
    const call1 = fetchCalls[0];
    const release1 = resolveImage(call1, { etag: '"e1"' });
    resolveImage(fetchCalls[1], { etag: '"e2"' });
    await flush();
    const beforeCalls = fetchCalls.length;

    controller.handleBackground();
    getStatus.mockResolvedValueOnce(readyStatus(3));
    const foreground = controller.handleForeground();
    await flush();
    await foreground;
    expect(fetchCalls.length).toBe(beforeCalls + 1);
    const revalidate = fetchCalls[fetchCalls.length - 1];
    expect(revalidate.etag).toBe('"e1"');

    // 模拟本地对应图片在条件请求在途时被释放（白盒：释放后仍保持当前页/宽度）
    (controller as unknown as { releaseResource: (page: number) => void }).releaseResource(1);
    expect(release1).toHaveBeenCalledTimes(1);
    revalidate.deferred.resolve({ kind: 'not_modified', etag: '"e1"' });
    await flush();
    // 触发一次无条件重取（不带 If-None-Match）
    const retry = fetchCalls[fetchCalls.length - 1];
    expect(fetchCalls.length).toBe(beforeCalls + 2);
    expect(retry.etag == null).toBe(true);
    // 第二次仍 304（未带 ETag）→ 页面错误，不循环重试
    retry.deferred.resolve({ kind: 'not_modified', etag: '"e1"' });
    await flush();
    expect(controller.getSnapshot().pageErrors[1]).toContain('校验失败');
    expect(fetchCalls.length).toBe(beforeCalls + 2);
    expect(releases).toContain(release1);
  });
});

describe('页图并发、保留窗口与低内存模式', () => {
  it('普通模式：最多 2 并发、当前页优先、只保留当前及前后各一页并释放离屏资源', async () => {
    const { source, fetchCalls, resolveImage, releases } = makeSource();
    (source.preparePagePreview as jest.Mock).mockResolvedValue(readyStatus(10));
    const controller = makeController(source);
    controller.start();
    await flush();
    expect(fetchCalls.map((call) => call.page)).toEqual([1, 2]);
    expect(controller.getSnapshot().inFlightPageRequests).toBe(2);
    const release1 = resolveImage(fetchCalls[0]);
    const release2 = resolveImage(fetchCalls[1]);
    await flush();
    expect(controller.getSnapshot().activeResources).toBe(2);
    expect(controller.getSnapshot().images[1]).toBeTruthy();
    expect(controller.getSnapshot().images[2]).toBeTruthy();

    // 翻到第 2 页：窗口 [1,2,3]，只新增第 3 页请求
    controller.nextPage();
    await flush();
    expect(fetchCalls.map((call) => call.page)).toEqual([1, 2, 3]);
    const release3 = resolveImage(fetchCalls[2]);
    await flush();
    expect(controller.getSnapshot().activeResources).toBe(3);

    // 翻到第 3 页：窗口 [2,3,4]，释放第 1 页，新增第 4 页
    controller.nextPage();
    await flush();
    expect(release1).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().activeResources).toBe(2);
    expect(fetchCalls.map((call) => call.page)).toEqual([1, 2, 3, 4]);
    const release4 = resolveImage(fetchCalls[3]);
    await flush();
    expect(controller.getSnapshot().activeResources).toBe(3);
    expect(controller.getSnapshot().images[1]).toBeUndefined();

    // 跳到第 6 页：当前页优先，先请求 6，再请求邻居（并发 2）
    controller.jumpToPage(6);
    await flush();
    const newCalls = fetchCalls.slice(4);
    expect(newCalls[0].page).toBe(6);
    expect(newCalls[1].page).toBe(5);
    expect(release2).toHaveBeenCalled();
    expect(release3).toHaveBeenCalled();
    expect(release4).toHaveBeenCalled();
    // 快速连续翻页：在途过期请求被取消
    const call6 = newCalls[0];
    const call5 = newCalls[1];
    controller.jumpToPage(9);
    await flush();
    expect((call6.signal as AbortSignal).aborted).toBe(true);
    expect((call5.signal as AbortSignal).aborted).toBe(true);
    expect(fetchCalls.slice(6).map((call) => call.page)).toEqual([9, 8]);
    expect(releases.length).toBe(4);
  });

  it('晚到的页图响应：已取消/已切换版本时立即释放资源且不写入状态', async () => {
    const { source, fetchCalls } = makeSource();
    (source.preparePagePreview as jest.Mock).mockResolvedValue(readyStatus(10));
    const controller = makeController(source);
    controller.start();
    await flush();
    const call1 = fetchCalls[0];
    controller.jumpToPage(8);
    await flush();
    // 旧请求被取消后仍返回图片：资源必须释放，不得显示
    const staleRelease = jest.fn();
    call1.deferred.resolve({
      kind: 'image',
      resource: {
        uri: 'blob:stale',
        etag: '"stale"',
        width: 960,
        height: 1358,
        release: staleRelease,
      },
    });
    await flush();
    expect(staleRelease).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().images[1]).toBeUndefined();
    expect(controller.getSnapshot().currentPage).toBe(8);
  });

  it('低内存模式：仅当前页、单请求、禁用预取，切换页面释放旧图', async () => {
    const { source, fetchCalls, resolveImage } = makeSource();
    (source.preparePagePreview as jest.Mock).mockResolvedValue(readyStatus(10));
    const controller = makeController(source, { lowMemory: true });
    controller.start();
    await flush();
    expect(fetchCalls.length).toBe(1);
    expect(fetchCalls[0]).toMatchObject({ page: 1, width: 960 });
    expect(controller.getSnapshot().inFlightPageRequests).toBe(1);
    const release1 = resolveImage(fetchCalls[0]);
    await flush();
    expect(controller.getSnapshot().activeResources).toBe(1);
    expect(fetchCalls.length).toBe(1);

    controller.nextPage();
    await flush();
    expect(release1).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().activeResources).toBe(0);
    expect(fetchCalls.length).toBe(2);
    expect(fetchCalls[1].page).toBe(2);
    // 请求在途时快速翻页：同时最多 1 个在途
    controller.nextPage();
    await flush();
    expect((fetchCalls[1].signal as AbortSignal).aborted).toBe(true);
    expect(fetchCalls.length).toBe(3);
    expect(fetchCalls[2].page).toBe(3);
    expect(controller.getSnapshot().inFlightPageRequests).toBe(1);
    resolveImage(fetchCalls[2]);
    await flush();
    expect(controller.getSnapshot().activeResources).toBe(1);
    expect(controller.getSnapshot().images[3]).toBeTruthy();
  });

  it('低内存开关切换：开启立即释放邻居并取消非当前请求；关闭恢复预取', async () => {
    const { source, fetchCalls, resolveImage } = makeSource();
    (source.preparePagePreview as jest.Mock).mockResolvedValue(readyStatus(6));
    const controller = makeController(source);
    controller.start();
    await flush();
    const release1 = resolveImage(fetchCalls[0]);
    const release2 = resolveImage(fetchCalls[1]);
    await flush();
    expect(controller.getSnapshot().activeResources).toBe(2);
    controller.setLowMemory(true);
    await flush();
    expect(controller.getSnapshot().lowMemory).toBe(true);
    expect(controller.getSnapshot().activeResources).toBe(1);
    expect(release2).toHaveBeenCalledTimes(1);
    expect(release1).not.toHaveBeenCalled();
    controller.setLowMemory(false);
    await flush();
    // 邻居重新预取
    expect(fetchCalls.length).toBe(3);
    expect(fetchCalls[2].page).toBe(2);
  });
});

describe('缩放与高清页图', () => {
  it('缩放先本地变换，防抖后仅当前页请求 1600；缩小释放高清图回退 960', async () => {
    const { source, fetchCalls, resolveImage } = makeSource();
    (source.preparePagePreview as jest.Mock).mockResolvedValue(readyStatus(6));
    const controller = makeController(source);
    controller.start();
    await flush();
    const release1 = resolveImage(fetchCalls[0]);
    resolveImage(fetchCalls[1]);
    await flush();
    const baseCalls = fetchCalls.length;

    controller.zoomIn();
    expect(controller.getSnapshot().zoom).toBe(1.25);
    expect(controller.getSnapshot().fitWidth).toBe(false);
    // 立即本地变换，不马上请求高清
    expect(fetchCalls.length).toBe(baseCalls);
    await jest.advanceTimersByTimeAsync(READER_HD_DEBOUNCE_MS - 1);
    expect(fetchCalls.length).toBe(baseCalls);
    await jest.advanceTimersByTimeAsync(1);
    await flush();
    expect(fetchCalls.length).toBe(baseCalls + 1);
    const hdCall = fetchCalls[fetchCalls.length - 1];
    expect(hdCall).toMatchObject({ page: 1, width: 1600 });
    expect(controller.getSnapshot().hdActive).toBe(true);
    const releaseHd = resolveImage(hdCall, { etag: '"e-hd"' });
    await flush();
    expect(release1).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().images[1]?.requestWidth).toBe(1600);

    // 连续缩放只发一次 1600
    controller.zoomIn();
    await jest.advanceTimersByTimeAsync(READER_HD_DEBOUNCE_MS);
    await flush();
    expect(fetchCalls.length).toBe(baseCalls + 1);

    // 回到适宽：立即释放高清图并回退 960（释放高清资源）
    controller.setFitWidth();
    await flush();
    expect(releaseHd).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().zoom).toBe(1);
    expect(controller.getSnapshot().fitWidth).toBe(true);
    expect(controller.getSnapshot().hdActive).toBe(false);
    const refetch960 = fetchCalls[fetchCalls.length - 1];
    expect(refetch960).toMatchObject({ page: 1, width: 960 });
    resolveImage(refetch960, { etag: '"e-960"' });
    await flush();
    expect(controller.getSnapshot().images[1]?.requestWidth).toBe(960);
  });

  it('只支持 960 宽度时缩放不请求 1600', async () => {
    const { source, fetchCalls, resolveImage } = makeSource();
    (source.preparePagePreview as jest.Mock).mockResolvedValue(readyStatus(2, { widths: [960] }));
    const controller = makeController(source, {
      capability: makeCapability({ widths: [960] }),
    });
    controller.start();
    await flush();
    resolveImage(fetchCalls[0]);
    resolveImage(fetchCalls[1]);
    await flush();
    controller.zoomIn();
    await jest.advanceTimersByTimeAsync(READER_HD_DEBOUNCE_MS + 10);
    await flush();
    expect(fetchCalls.every((call) => call.width === 960)).toBe(true);
    expect(controller.getSnapshot().hdActive).toBe(false);
  });
});

describe('搜索：防抖、查询代次、游标与定位', () => {
  async function readySearchable() {
    const { source, fetchCalls, resolveImage } = makeSource();
    (source.preparePagePreview as jest.Mock).mockResolvedValue(readyStatus(10));
    const controller = makeController(source);
    controller.start();
    await flush();
    resolveImage(fetchCalls[0]);
    resolveImage(fetchCalls[1]);
    await flush();
    return { source, fetchCalls, controller, resolveImage };
  }

  it('防抖 300ms、换词清空分页并取消旧请求、旧响应不覆盖新结果', async () => {
    const { source, controller } = await readySearchable();
    const search = source.searchPagePreview as jest.Mock;
    const first = deferred<Awaited<ReturnType<NonNullable<V9OfficeSource['searchPagePreview']>>>>();
    const second = deferred<Awaited<ReturnType<NonNullable<V9OfficeSource['searchPagePreview']>>>>();
    search.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    controller.openSearch();
    controller.setSearchQuery('项目');
    await jest.advanceTimersByTimeAsync(READER_SEARCH_DEBOUNCE_MS - 1);
    expect(search).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(search).toHaveBeenCalledTimes(1);
    expect(search.mock.calls[0][2]).toMatchObject({ query: '项目', version: 'pv1', cursor: null });
    expect(controller.getSnapshot().searchLoading).toBe(true);

    // 换词：清空分页并取消旧请求
    controller.setSearchQuery('会议');
    expect(controller.getSnapshot().searchResults).toEqual([]);
    expect(controller.getSnapshot().searchNextCursor).toBeNull();
    expect(controller.getSnapshot().searchLoading).toBe(false);
    expect((search.mock.calls[0][2].signal as AbortSignal).aborted).toBe(true);
    // 旧响应晚到被忽略
    first.resolve({
      version: 'pv1',
      results: [{ page: 1, snippets: [{ text: '旧结果', boxes: [] }] }],
      nextCursor: 'old',
      truncated: true,
      searchable: true,
    });
    await flush();
    expect(controller.getSnapshot().searchResults).toEqual([]);
    await jest.advanceTimersByTimeAsync(READER_SEARCH_DEBOUNCE_MS);
    expect(search).toHaveBeenCalledTimes(2);
    second.resolve({
      version: 'pv1',
      results: [{ page: 3, snippets: [{ text: '新结果', boxes: [] }] }],
      nextCursor: null,
      truncated: false,
      searchable: true,
    });
    await flush();
    expect(controller.getSnapshot().searchResults[0].snippets[0].text).toBe('新结果');
    expect(controller.getSnapshot().searchLoading).toBe(false);
    expect(controller.getSnapshot().searchCommittedQuery).toBe('会议');

    // 清空输入：不请求，清空结果
    controller.setSearchQuery('   ');
    await jest.advanceTimersByTimeAsync(1000);
    expect(search).toHaveBeenCalledTimes(2);
    expect(controller.getSnapshot().searchResults).toEqual([]);
    expect(controller.getSnapshot().searchQuery).toBe('   ');
  });

  it('超长搜索词（>64）与空词不发请求；游标分页追加且换词清空游标', async () => {
    const { source, controller } = await readySearchable();
    const search = source.searchPagePreview as jest.Mock;
    controller.openSearch();
    controller.setSearchQuery('字'.repeat(READER_MAX_QUERY_LENGTH + 1));
    await jest.advanceTimersByTimeAsync(1000);
    expect(search).not.toHaveBeenCalled();
    expect(controller.getSnapshot().searchError).toContain(String(READER_MAX_QUERY_LENGTH));

    const page1 = {
      version: 'pv1',
      results: [{ page: 1, snippets: [{ text: '第一页', boxes: [] }] }],
      nextCursor: 'cursor-2',
      truncated: true,
      searchable: true,
    };
    const page2 = {
      version: 'pv1',
      results: [{ page: 8, snippets: [{ text: '第八页', boxes: [] }] }],
      nextCursor: null,
      truncated: false,
      searchable: true,
    };
    search.mockResolvedValueOnce(page1).mockResolvedValueOnce(page2);
    controller.setSearchQuery('纪要');
    await jest.advanceTimersByTimeAsync(READER_SEARCH_DEBOUNCE_MS);
    await flush();
    expect(controller.getSnapshot().searchNextCursor).toBe('cursor-2');
    expect(controller.getSnapshot().searchTruncated).toBe(true);
    controller.loadMoreSearch();
    await flush();
    expect(search).toHaveBeenCalledTimes(2);
    expect(search.mock.calls[1][2]).toMatchObject({ query: '纪要', cursor: 'cursor-2' });
    expect(controller.getSnapshot().searchResults.map((result) => result.page)).toEqual([1, 8]);
    expect(controller.getSnapshot().searchNextCursor).toBeNull();
    expect(controller.getSnapshot().searchTruncated).toBe(false);

    controller.setSearchQuery('新词');
    expect(controller.getSnapshot().searchNextCursor).toBeNull();
    expect(controller.getSnapshot().searchResults).toEqual([]);
  });

  it('搜索失败不阻断翻页；无文本层明确提示；能力关闭时禁用', async () => {
    const { source, controller } = await readySearchable();
    const search = source.searchPagePreview as jest.Mock;
    search.mockRejectedValueOnce(apiError(500, 'boom'));
    controller.openSearch();
    controller.setSearchQuery('项目');
    await jest.advanceTimersByTimeAsync(READER_SEARCH_DEBOUNCE_MS);
    await flush();
    expect(controller.getSnapshot().searchError).toBe('搜索失败，请重试');
    expect(controller.getSnapshot().phase).toBe('ready');
    controller.nextPage();
    await flush();
    expect(controller.getSnapshot().currentPage).toBe(2);

    search.mockRejectedValueOnce(apiError(409, 'office_preview_search_unavailable'));
    controller.setSearchQuery('另一词');
    await jest.advanceTimersByTimeAsync(READER_SEARCH_DEBOUNCE_MS);
    await flush();
    expect(controller.getSnapshot().searchUnavailable).toBe(true);
    expect(controller.getSnapshot().searchError).toContain('文本层');

    const disabled = makeSource();
    (disabled.source.preparePagePreview as jest.Mock).mockResolvedValue(readyStatus(2));
    const controller2 = makeController(disabled.source, {
      capability: makeCapability({ search: false }),
    });
    controller2.start();
    await flush();
    expect(controller2.getSnapshot().canSearch).toBe(false);
    controller2.openSearch();
    expect(controller2.getSnapshot().searchOpen).toBe(false);
    controller2.setSearchQuery('项目');
    await jest.advanceTimersByTimeAsync(READER_SEARCH_DEBOUNCE_MS);
    expect(disabled.source.searchPagePreview).not.toHaveBeenCalled();

    const noText = makeSource();
    (noText.source.preparePagePreview as jest.Mock).mockResolvedValue(
      readyStatus(2, { searchable: false })
    );
    const controller3 = makeController(noText.source);
    controller3.start();
    await flush();
    expect(controller3.getSnapshot().canSearch).toBe(false);
    expect(controller3.getSnapshot().searchable).toBe(false);
    controller3.setSearchQuery('项目');
    await jest.advanceTimersByTimeAsync(READER_SEARCH_DEBOUNCE_MS);
    expect(noText.source.searchPagePreview).not.toHaveBeenCalled();
    expect(controller3.getSnapshot().searchError).toContain('文本层');
  });

  it('点击结果跳到正确页，仅可靠坐标显示命中框；无可靠坐标不显示', async () => {
    const { controller } = await readySearchable();
    const page = 5;
    controller.selectSearchResult({
      page,
      snippets: [
        {
          text: '命中',
          boxes: [
            { x: 10, y: 20, width: 100, height: 12 },
            { x: 550, y: 20, width: 100, height: 12 },
            { x: -10, y: 20, width: 10, height: 12 },
            { x: 10, y: 20, width: 0, height: 12 },
          ],
        },
      ],
    });
    const snap = controller.getSnapshot();
    expect(snap.currentPage).toBe(page);
    expect(snap.scrollTargetPage).toBe(page);
    expect(snap.navToken).toBe(1);
    expect(snap.highlight).toEqual({
      page,
      boxes: [{ x: 10, y: 20, width: 100, height: 12 }],
    });

    // 所有坐标不可靠：仍跳页，但不显示命中框
    controller.selectSearchResult({
      page: 2,
      snippets: [{ text: '无框', boxes: [{ x: 999, y: 999, width: 50, height: 10 }] }],
    });
    expect(controller.getSnapshot().currentPage).toBe(2);
    expect(controller.getSnapshot().highlight).toBeNull();

    // 显式传入空数组：不回退到其他片段坐标
    controller.selectSearchResult(
      { page: 3, snippets: [{ text: '甲', boxes: [{ x: 10, y: 20, width: 20, height: 10 }] }] },
      []
    );
    expect(controller.getSnapshot().currentPage).toBe(3);
    expect(controller.getSnapshot().highlight).toBeNull();

    // 离开命中页清除命中框
    controller.selectSearchResult(
      { page: 4, snippets: [{ text: '乙', boxes: [{ x: 10, y: 20, width: 20, height: 10 }] }] },
      [{ x: 10, y: 20, width: 20, height: 10 }]
    );
    expect(controller.getSnapshot().highlight).not.toBeNull();
    controller.nextPage();
    expect(controller.getSnapshot().highlight).toBeNull();
    expect(
      reliablePreviewBoxes([{ x: 10, y: 20, width: 20, height: 10 }], {
        page: 1,
        widthPt: 100,
        heightPt: 100,
        aspectRatio: 1,
      })
    ).toEqual([{ x: 10, y: 20, width: 20, height: 10 }]);
  });

  it('版本变化清空搜索与游标；关闭搜索取消在途请求', async () => {
    const { source, controller } = await readySearchable();
    const search = source.searchPagePreview as jest.Mock;
    const pending = deferred<Awaited<ReturnType<NonNullable<V9OfficeSource['searchPagePreview']>>>>();
    search.mockReturnValueOnce(pending.promise);
    controller.openSearch();
    controller.setSearchQuery('项目');
    await jest.advanceTimersByTimeAsync(READER_SEARCH_DEBOUNCE_MS);
    expect(controller.getSnapshot().searchLoading).toBe(true);
    controller.closeSearch();
    expect(controller.getSnapshot().searchOpen).toBe(false);
    expect(controller.getSnapshot().searchLoading).toBe(false);
    expect((search.mock.calls[0][2].signal as AbortSignal).aborted).toBe(true);
    pending.resolve({
      version: 'pv1',
      results: [{ page: 1, snippets: [{ text: '迟到', boxes: [] }] }],
      nextCursor: null,
      truncated: false,
      searchable: true,
    });
    await flush();
    expect(controller.getSnapshot().searchResults).toEqual([]);
  });
});

describe('退出清理与资源释放', () => {
  it('dispose：释放所有页图资源、取消在途请求、清理定时器与订阅；晚到回调不生效', async () => {
    const { source, fetchCalls, resolveImage } = makeSource();
    (source.preparePagePreview as jest.Mock).mockResolvedValue(readyStatus(10));
    const controller = makeController(source);
    let notifications = 0;
    const unsubscribe = controller.subscribe(() => {
      notifications += 1;
    });
    controller.start();
    await flush();
    const release1 = resolveImage(fetchCalls[0]);
    resolveImage(fetchCalls[1]);
    await flush();
    controller.openSearch();
    controller.setSearchQuery('项目');
    controller.zoomIn();
    expect(controller.getSnapshot().activeResources).toBe(2);
    expect(jest.getTimerCount()).toBeGreaterThan(0);
    const pendingCall = fetchCalls[1];
    // 翻页产生新的在途请求 + 定时器
    controller.jumpToPage(9);
    await flush();
    const inFlight = fetchCalls[fetchCalls.length - 1];
    const releaseInFlight = jest.fn();

    controller.dispose();
    expect(release1).toHaveBeenCalledTimes(1);
    expect(controller.getSnapshot().activeResources).toBe(0);
    expect(controller.getSnapshot().inFlightPageRequests).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
    expect((inFlight.signal as AbortSignal).aborted).toBe(true);

    const before = notifications;
    inFlight.deferred.resolve({
      kind: 'image',
      resource: {
        uri: 'blob:late',
        etag: '"late"',
        width: 960,
        height: 1358,
        release: releaseInFlight,
      },
    });
    await flush();
    expect(releaseInFlight).toHaveBeenCalledTimes(1);
    expect(notifications).toBe(before);
    expect(controller.getSnapshot().images).toEqual({});
    expect(pendingCall).toBeTruthy();
    unsubscribe();
    // 重复 dispose 幂等
    expect(() => controller.dispose()).not.toThrow();
  });

  it('prepare 重试会先清空旧资源与搜索；旧代次响应不覆盖新代次', async () => {
    const { source, fetchCalls, resolveImage } = makeSource();
    (source.preparePagePreview as jest.Mock)
      .mockResolvedValueOnce(readyStatus(2))
      .mockResolvedValueOnce(readyStatus(2, { version: 'pv2' }));
    const controller = makeController(source);
    controller.start();
    await flush();
    const release1 = resolveImage(fetchCalls[0]);
    resolveImage(fetchCalls[1]);
    await flush();
    expect(controller.getSnapshot().activeResources).toBe(2);

    // 模拟显式重试（先进入 failed）
    (controller as unknown as { enterFailed: (s: V9OfficePagePreviewStatusView) => void }).enterFailed(
      failedStatus()
    );
    expect(release1).toHaveBeenCalled();
    expect(controller.getSnapshot().activeResources).toBe(0);
    controller.retry();
    await flush();
    expect(controller.getSnapshot().phase).toBe('ready');
    expect(controller.getSnapshot().version).toBe('pv2');
    expect(fetchCalls[fetchCalls.length - 1].version).toBe('pv2');
  });

  it('单页失败提供页内重试，不自动循环', async () => {
    const { source, fetchCalls, resolveImage } = makeSource();
    (source.preparePagePreview as jest.Mock).mockResolvedValue(readyStatus(3));
    const controller = makeController(source);
    controller.start();
    await flush();
    resolveImage(fetchCalls[0]);
    resolveImage(fetchCalls[1]);
    await flush();
    controller.jumpToPage(3);
    await flush();
    const failing = fetchCalls[fetchCalls.length - 1];
    failing.deferred.reject(apiError(500, 'boom'));
    await flush();
    expect(controller.getSnapshot().pageErrors[3]).toContain('重试');
    const countAfterError = fetchCalls.length;
    await jest.advanceTimersByTimeAsync(5000);
    expect(fetchCalls.length).toBe(countAfterError);
    controller.retryPage(3);
    await flush();
    expect(fetchCalls.length).toBe(countAfterError + 1);
    resolveImage(fetchCalls[fetchCalls.length - 1]);
    await flush();
    expect(controller.getSnapshot().pageErrors[3]).toBeUndefined();
    expect(controller.getSnapshot().images[3]).toBeTruthy();
  });
});
