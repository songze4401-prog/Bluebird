/// <reference types="jest" />
// @ts-nocheck
/**
 * 桌面内置网页预览总线：会话归属、代次与迟到状态处理。
 *
 * 覆盖：
 *   - 打开后订阅者收到请求与状态；折叠只清挂载、保留重开地址；
 *   - 上下文失效（切会话/退出）清掉当前与最近地址并递增代次；
 *   - 主进程迟到的状态按 viewId 身份过滤，不覆盖当前视图；
 *   - 双打开时旧视图的迟到结果被关闭、不串台。
 */
import {
  collapseWebPreview,
  disposeWebPreviewBus,
  getLastWebPreviewRequest,
  getWebPreviewContextEpoch,
  getWebPreviewState,
  hasReopenableWebPreview,
  invalidateWebPreview,
  openWebPreview,
  subscribeWebPreviewRequest,
  subscribeWebPreviewState,
} from '../../app/v9/desktop/web-preview-bus';

const bounds = { x: 660, y: 40, width: 620, height: 800 };

jest.mock('../../app/v9/desktop/detect', () => {
  const mockListeners = new Set();
  const mockBridge = {
    open: jest.fn(),
    layout: jest.fn(),
    back: jest.fn(),
    reload: jest.fn(),
    close: jest.fn(),
    openExternal: jest.fn(),
    setHidden: jest.fn(),
    onState: jest.fn((listener) => {
      mockListeners.add(listener);
      return () => mockListeners.delete(listener);
    }),
  };
  return {
    hasWebPreviewBridge: () => true,
    webPreviewBridge: () => mockBridge,
    __emit: (s) => { mockListeners.forEach(function (l) { l(s); }); },
    __bridge: mockBridge,
  };
});

// eslint-disable-next-line @typescript-eslint/no-var-requires
const detectMock = require('../../app/v9/desktop/detect') as any;

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

beforeEach(() => {
  jest.clearAllMocks();
  invalidateWebPreview();
});

afterAll(() => {
  disposeWebPreviewBus();
});

describe('web-preview-bus', () => {
  it('打开后订阅者收到请求与状态，折叠保留重开地址', async () => {
    detectMock.__bridge.open.mockResolvedValue({ ok: true, viewId: 1, url: 'https://example.com/', domain: 'example.com' });
    const seen: (string | null)[] = [];
    const unsub = subscribeWebPreviewRequest(req => seen.push(req ? req.url : null));
    const result = await openWebPreview('https://example.com/', 'Example', bounds);
    expect(result).toBe('opened');
    expect(seen[seen.length - 1]).toBe('https://example.com/');
    expect(getWebPreviewState()?.viewId).toBe(1);
    expect(hasReopenableWebPreview()).toBe(true);

    collapseWebPreview();
    expect(getWebPreviewState()).toBeNull();
    expect(hasReopenableWebPreview()).toBe(true);
    unsub();
  });

  it('上下文失效清掉当前与最近地址并递增代次', async () => {
    detectMock.__bridge.open.mockResolvedValue({ ok: true, viewId: 2, url: 'https://a.com/', domain: 'a.com' });
    await openWebPreview('https://a.com/', 'A', bounds);
    const epoch = getWebPreviewContextEpoch();
    expect(hasReopenableWebPreview()).toBe(true);

    invalidateWebPreview();
    expect(getWebPreviewContextEpoch()).toBe(epoch + 1);
    expect(hasReopenableWebPreview()).toBe(false);
    expect(getLastWebPreviewRequest()).toBeNull();
    expect(detectMock.__bridge.close).toHaveBeenCalledWith(2);
  });

  it('迟到状态按 viewId 身份过滤，不覆盖当前视图', async () => {
    detectMock.__bridge.open.mockResolvedValue({ ok: true, viewId: 3, url: 'https://b.com/', domain: 'b.com' });
    const states: (number | null)[] = [];
    const unsub = subscribeWebPreviewState(s => states.push(s ? s.viewId : null));
    await openWebPreview('https://b.com/', 'B', bounds);

    // 旧视图 viewId=2 的迟到 ready 状态不得写入
    detectMock.__emit({ active: true, viewId: 2, url: 'https://old.com/', status: 'ready' });
    expect(getWebPreviewState()?.viewId).toBe(3);
    expect(getWebPreviewState()?.url).toBe('https://b.com/');

    // 当前视图 viewId=3 的状态被接受
    detectMock.__emit({ active: true, viewId: 3, url: 'https://b.com/', status: 'ready' });
    expect(getWebPreviewState()?.status).toBe('ready');
    unsub();
  });

  it('双打开时旧视图的迟到结果被关闭、不串台', async () => {
    const first = deferred<any>();
    detectMock.__bridge.open.mockReturnValueOnce(first.promise);
    const p1 = openWebPreview('https://slow.com/', 'Slow', bounds);
    detectMock.__bridge.open.mockResolvedValueOnce({ ok: true, viewId: 5, url: 'https://fast.com/', domain: 'fast.com' });
    const p2 = openWebPreview('https://fast.com/', 'Fast', bounds);
    expect(await p2).toBe('opened');

    // 第一个打开现在才返回：旧视图必须被关闭
    first.resolve({ ok: true, viewId: 4, url: 'https://slow.com/', domain: 'slow.com' });
    expect(await p1).toBe('error');
    expect(detectMock.__bridge.close).toHaveBeenCalledWith(4);
    expect(getWebPreviewState()?.viewId).toBe(5);
  });

  it('主进程主动关闭时清挂载但保留重开地址', async () => {
    detectMock.__bridge.open.mockResolvedValue({ ok: true, viewId: 6, url: 'https://c.com/', domain: 'c.com' });
    await openWebPreview('https://c.com/', 'C', bounds);
    detectMock.__emit({ active: false, viewId: 6 });
    expect(getWebPreviewState()).toBeNull();
    expect(hasReopenableWebPreview()).toBe(true);
  });

  it('无 viewId 的迟到关闭状态不能清掉当前视图', async () => {
    detectMock.__bridge.open.mockResolvedValue({ ok: true, viewId: 7, url: 'https://current.com/', domain: 'current.com' });
    await openWebPreview('https://current.com/', 'Current', bounds);

    detectMock.__emit({ active: false, viewId: null });
    expect(getWebPreviewState()?.viewId).toBe(7);
    expect(getLastWebPreviewRequest()?.url).toBe('https://current.com/');
  });

  it('新打开待处理时旧视图关闭事件不能使新请求失效', async () => {
    detectMock.__bridge.open.mockResolvedValueOnce({ ok: true, viewId: 8, url: 'https://old.com/', domain: 'old.com' });
    await openWebPreview('https://old.com/', 'Old', bounds);

    const second = deferred<any>();
    detectMock.__bridge.open.mockReturnValueOnce(second.promise);
    const pendingOpen = openWebPreview('https://new.com/', 'New', bounds);
    detectMock.__emit({ active: false, viewId: 8 });
    expect(getWebPreviewState()?.viewId).toBe(8);

    second.resolve({ ok: true, viewId: 9, url: 'https://new.com/', domain: 'new.com' });
    expect(await pendingOpen).toBe('opened');
    expect(getWebPreviewState()?.viewId).toBe(9);
  });
});
