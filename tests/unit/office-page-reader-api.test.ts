/// <reference types="jest" />
/**
 * 阶段 6B+3：分页预览 API / 适配器契约。
 *
 * 覆盖：
 *   - capabilities.pagePreview 与客户端支持取交集，字段缺失保守退回摘要；
 *   - 四个接口路径与真实响应字段（200/202/304/错误体附加字段）；
 *   - PNG 走 arrayBuffer 且校验 PNG 魔数，绝不经 JSON 解码；
 *   - Web Blob URL 释放后 revoke、原生私有临时文件释放后删除且 URL 不含 token。
 */
import { Platform } from 'react-native';

jest.mock('expo-file-system', () => {
  const files: Array<{ name: string; deleted: boolean; written?: Uint8Array }> = [];
  const instances: Array<{ uri: string; exists: boolean; create: jest.Mock; write: jest.Mock; delete: jest.Mock }> = [];
  const File = jest.fn().mockImplementation(function (this: any, _dir: unknown, name: string) {
    const record = { name, deleted: false, written: undefined as Uint8Array | undefined };
    const instance = {
      uri: `file:///cache/${name}`,
      exists: true,
      create: jest.fn(),
      write: jest.fn(async (bytes: Uint8Array) => {
        record.written = bytes;
      }),
      delete: jest.fn(() => {
        record.deleted = true;
        instance.exists = false;
      }),
    };
    files.push(record);
    instances.push(instance);
    return instance;
  });
  return {
    File,
    Paths: { cache: '/cache' },
    __files: files,
    __instances: instances,
  };
});
jest.mock('expo-sharing', () => ({ isAvailableAsync: jest.fn().mockResolvedValue(false) }));
jest.mock('../../lib/api/client', () => ({
  API_BASE: 'http://127.0.0.1:3000',
  TIMEOUTS: {
    default: 15_000,
    chat: 200_000,
    stream: 200_000,
    presence: 10_000,
    upload: 60_000,
  },
  apiFetch: jest.fn(),
}));

import { apiFetch } from '../../lib/api/client';
import { ApiError } from '../../lib/api/errors';
import {
  fetchServerCapabilities,
  fetchTaskOfficePagePreviewPage,
  getTaskOfficePagePreview,
  parsePagePreviewCapabilities,
  prepareTaskOfficePagePreview,
  searchTaskOfficePagePreview,
} from '../../lib/api/office-files';
import {
  createOfficeTaskSource,
  normalizeOfficePagePreviewSearch,
  normalizeOfficePagePreviewStatus,
} from '../../lib/adapters/office-files';

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

function headersOf(entries: Record<string, string>) {
  const lower = new Map(Object.entries(entries).map(([key, value]) => [key.toLowerCase(), value]));
  return { get: (name: string) => lower.get(name.toLowerCase()) ?? null };
}

function responseOf(options: {
  status: number;
  jsonBody?: unknown;
  bytes?: Uint8Array;
  headers?: Record<string, string>;
  jsonThrows?: boolean;
}) {
  return {
    ok: options.status >= 200 && options.status < 300,
    status: options.status,
    headers: headersOf(options.headers ?? {}),
    json: jest.fn(async () => {
      if (options.jsonThrows) throw new Error('PNG 不能经 JSON 解码');
      return options.jsonBody;
    }),
    arrayBuffer: jest.fn(async () => {
      const bytes = options.bytes ?? new Uint8Array();
      const copy = new ArrayBuffer(bytes.byteLength);
      new Uint8Array(copy).set(bytes);
      return copy;
    }),
    text: jest.fn(async () => ''),
  };
}

const ENV_KEY = 'EXPO_PUBLIC_API_URL';
const originalEnv = process.env[ENV_KEY];

beforeEach(() => {
  (apiFetch as jest.Mock).mockReset();
  process.env[ENV_KEY] = 'http://127.0.0.1:3000';
});

afterEach(() => {
  if (originalEnv === undefined) delete process.env[ENV_KEY];
  else process.env[ENV_KEY] = originalEnv;
  const fs = jest.requireMock('expo-file-system') as {
    __files: unknown[];
    __instances: unknown[];
  };
  fs.__files.length = 0;
  fs.__instances.length = 0;
});

describe('capabilities.pagePreview 交集解析', () => {
  it('完整字段：formats/widths 与客户端支持取交集', () => {
    const cap = parsePagePreviewCapabilities({
      enabled: true,
      available: true,
      formats: ['docx', 'pdf', 'DOCX'],
      search: true,
      widths: [960, 1600, 3200, '960'],
      leaseTtlMs: 10000,
      retryAfterMs: 800,
      reason: null,
    });
    expect(cap).toEqual({
      enabled: true,
      available: true,
      formats: ['docx', 'pdf'],
      widths: [960, 1600],
      search: true,
      leaseTtlMs: 10000,
      retryAfterMs: 800,
      reason: null,
      usable: true,
    });
  });

  it('字段缺失 / 非对象保守返回 null；开关关闭或交集为空不可用', () => {
    expect(parsePagePreviewCapabilities(null)).toBeNull();
    expect(parsePagePreviewCapabilities(undefined)).toBeNull();
    expect(parsePagePreviewCapabilities('on')).toBeNull();
    expect(parsePagePreviewCapabilities({ enabled: true })).toBeNull();
    expect(parsePagePreviewCapabilities({ enabled: false, available: true, formats: ['docx'], widths: [960] })?.usable).toBe(false);
    expect(parsePagePreviewCapabilities({ enabled: true, available: false, formats: ['docx'], widths: [960] })?.usable).toBe(false);
    expect(parsePagePreviewCapabilities({ enabled: true, available: true, formats: ['pdf'], widths: [960] })?.usable).toBe(true);
    expect(parsePagePreviewCapabilities({ enabled: true, available: true, formats: ['pptx'], widths: [960] })?.usable).toBe(false);
    expect(parsePagePreviewCapabilities({ enabled: true, available: true, formats: ['docx'], widths: [3200] })?.usable).toBe(false);
    const badNumbers = parsePagePreviewCapabilities({
      enabled: true,
      available: true,
      formats: ['docx'],
      widths: [960],
      leaseTtlMs: -1,
      retryAfterMs: '800',
      search: 'yes',
    });
    expect(badNumbers?.leaseTtlMs).toBeNull();
    expect(badNumbers?.retryAfterMs).toBeNull();
    expect(badNumbers?.search).toBe(false);
  });

  it('fetchServerCapabilities 透传 pagePreview；老服务缺字段为 null', async () => {
    (apiFetch as jest.Mock).mockResolvedValueOnce(
      responseOf({
        status: 200,
        jsonBody: {
          capabilities: {
            officeTools: true,
            officeFormats: ['docx', 'md'],
            pagePreview: {
              enabled: true,
              available: true,
              formats: ['docx'],
              widths: [960, 1600],
              search: true,
              leaseTtlMs: 10000,
              retryAfterMs: 800,
            },
          },
        },
      })
    );
    const caps = await fetchServerCapabilities();
    expect(caps.officeTools).toBe(true);
    expect(caps.officeFormats).toEqual(['docx', 'md']);
    expect(caps.pagePreview?.usable).toBe(true);
    expect(caps.pagePreview?.widths).toEqual([960, 1600]);

    (apiFetch as jest.Mock).mockResolvedValueOnce(
      responseOf({ status: 200, jsonBody: { capabilities: { officeTools: true, officeFormats: null } } })
    );
    const old = await fetchServerCapabilities();
    expect(old.pagePreview).toBeNull();
  });
});

describe('分页预览四个接口', () => {
  it('POST /page-preview：202 准备中与 200 已就绪均保留字段', async () => {
    (apiFetch as jest.Mock).mockResolvedValueOnce(
      responseOf({
        status: 202,
        jsonBody: {
          status: 'preparing',
          version: 'pv1_abc',
          retryAfterMs: 800,
          leaseTtlMs: 10000,
          pageCount: null,
        },
      })
    );
    const preparing = await prepareTaskOfficePagePreview('t1', 'f1');
    expect(preparing.httpStatus).toBe(202);
    expect(preparing.dto.status).toBe('preparing');
    expect(preparing.dto.retryAfterMs).toBe(800);
    expect(preparing.dto.leaseTtlMs).toBe(10000);
    const [path, init] = (apiFetch as jest.Mock).mock.calls[0];
    expect(path).toBe('/agent-tasks/t1/office-files/f1/page-preview');
    expect(init.method).toBe('POST');

    (apiFetch as jest.Mock).mockResolvedValueOnce(
      responseOf({
        status: 200,
        jsonBody: { status: 'ready', version: 'pv1_abc', pageCount: 3, pages: [], searchable: true },
      })
    );
    const ready = await prepareTaskOfficePagePreview('t1', 'f1');
    expect(ready.httpStatus).toBe(200);
    expect(ready.dto.status).toBe('ready');
  });

  it('GET /page-preview 与 GET /search：路径编码查询词、游标与版本', async () => {
    (apiFetch as jest.Mock).mockResolvedValueOnce(
      responseOf({ status: 200, jsonBody: { status: 'ready', version: 'pv1', pageCount: 1, pages: [] } })
    );
    await getTaskOfficePagePreview('t 1', 'f/1');
    expect((apiFetch as jest.Mock).mock.calls[0][0]).toBe(
      '/agent-tasks/t%201/office-files/f%2F1/page-preview'
    );

    (apiFetch as jest.Mock).mockResolvedValueOnce(
      responseOf({
        status: 200,
        jsonBody: { version: 'pv1', results: [], nextCursor: null, truncated: false, searchable: true },
      })
    );
    await searchTaskOfficePagePreview('t1', 'f1', {
      query: '项目 会议',
      version: 'pv1_a',
      cursor: 'cur+1',
    });
    const searchPath = (apiFetch as jest.Mock).mock.calls[1][0];
    expect(searchPath).toBe(
      '/agent-tasks/t1/office-files/f1/page-preview/search?q=%E9%A1%B9%E7%9B%AE%20%E4%BC%9A%E8%AE%AE&version=pv1_a&cursor=cur%2B1'
    );
  });

  it('页图 200：按 arrayBuffer 读取并校验 PNG 魔数，不调用 json', async () => {
    (apiFetch as jest.Mock).mockResolvedValueOnce(
      responseOf({
        status: 200,
        bytes: PNG_BYTES,
        jsonThrows: true,
        headers: {
          'content-type': 'image/png',
          ETag: '"pv-1"',
          'X-Preview-Width': '960',
          'X-Preview-Height': '1358',
          'X-Preview-Version': 'pv1_abc',
        },
      })
    );
    const result = await fetchTaskOfficePagePreviewPage('t1', 'f1', {
      page: 2,
      width: 960,
      version: 'pv1_abc',
      etag: '"pv-0"',
    });
    expect(result.kind).toBe('image');
    if (result.kind === 'image') {
      expect(new Uint8Array(result.bytes)).toEqual(PNG_BYTES);
      expect(result.etag).toBe('"pv-1"');
      expect(result.width).toBe(960);
      expect(result.height).toBe(1358);
      expect(result.version).toBe('pv1_abc');
    }
    const [path, init] = (apiFetch as jest.Mock).mock.calls[0];
    expect(path).toBe(
      '/agent-tasks/t1/office-files/f1/page-preview/pages/2?width=960&version=pv1_abc'
    );
    expect(init.headers['If-None-Match']).toBe('"pv-0"');
    const response = await (apiFetch as jest.Mock).mock.results[0].value;
    expect(response.json).not.toHaveBeenCalled();
    expect(response.arrayBuffer).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('取消后等传输结束才复用页图槽，低内存 %s', async (lowMemory) => {
    const limit = lowMemory ? 1 : 2;
    const aborted = new AbortController();
    let finish!: () => void;
    const draining = new Promise<void>((done) => { finish = done; });
    const fetch = apiFetch as jest.Mock;
    fetch.mockClear();
    for (let i = 0; i <= limit; i++) {
      fetch.mockImplementationOnce(async () => {
        await draining;
        return responseOf({ status: 304 });
      });
    }
    const load = (page: number, signal?: AbortSignal) =>
      fetchTaskOfficePagePreviewPage('t1', 'f1', { page, width: 960, version: 'pv1', signal, lowMemory });
    const pending = Array.from({ length: limit }, (_, index) => load(index + 1, aborted.signal));
    aborted.abort();
    pending.push(load(5));
    expect(fetch).toHaveBeenCalledTimes(limit);
    finish();
    await Promise.all(pending);
    expect(fetch).toHaveBeenCalledTimes(limit + 1);
  });

  it('页图 304：返回 not_modified 且不读取 body', async () => {
    (apiFetch as jest.Mock).mockResolvedValueOnce(
      responseOf({
        status: 304,
        jsonThrows: true,
        headers: { ETag: '"pv-1"' },
      })
    );
    const result = await fetchTaskOfficePagePreviewPage('t1', 'f1', {
      page: 1,
      width: 1600,
      version: 'pv1',
      etag: '"pv-1"',
    });
    expect(result).toEqual({ kind: 'not_modified', etag: '"pv-1"' });
    const response = await (apiFetch as jest.Mock).mock.results[0].value;
    expect(response.arrayBuffer).not.toHaveBeenCalled();
    expect(response.json).not.toHaveBeenCalled();
  });

  it('页图异常：非 PNG Content-Type 或坏魔数报错；409 保留 currentVersion', async () => {
    (apiFetch as jest.Mock).mockResolvedValueOnce(
      responseOf({
        status: 200,
        headers: { 'content-type': 'application/json' },
        jsonBody: { error: '预览尚未就绪', code: 'office_preview_not_ready' },
      })
    );
    await expect(
      fetchTaskOfficePagePreviewPage('t1', 'f1', { page: 1, width: 960, version: 'pv1' })
    ).rejects.toMatchObject({ code: 'office_preview_not_ready' });

    (apiFetch as jest.Mock).mockResolvedValueOnce(
      responseOf({
        status: 200,
        bytes: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
        headers: { 'content-type': 'image/png' },
      })
    );
    await expect(
      fetchTaskOfficePagePreviewPage('t1', 'f1', { page: 1, width: 960, version: 'pv1' })
    ).rejects.toMatchObject({ code: 'office_preview_page_invalid' });

    (apiFetch as jest.Mock).mockResolvedValueOnce(
      responseOf({
        status: 409,
        jsonBody: {
          error: '预览版本已过期，请重新打开',
          code: 'office_preview_version_stale',
          currentVersion: 'pv1_new',
        },
      })
    );
    await expect(
      fetchTaskOfficePagePreviewPage('t1', 'f1', { page: 1, width: 960, version: 'pv1_old' })
    ).rejects.toMatchObject({
      status: 409,
      code: 'office_preview_version_stale',
      body: expect.objectContaining({ currentVersion: 'pv1_new' }),
    });
  });
});

describe('适配器归一与页图资源', () => {
  it('状态响应归一：缺字段保守 failed、过滤非法页与宽度、计算比例', () => {
    const ready = normalizeOfficePagePreviewStatus({
      status: 'ready',
      version: 'pv1',
      pageCount: 2,
      pages: [
        { page: 1, widthPt: 600, heightPt: 800, aspectRatio: 0.75 },
        { page: 2, widthPt: 600, heightPt: 800 },
        { page: 0, widthPt: 1, heightPt: 1 },
      ],
      pageRatios: [0.75],
      searchable: true,
      widths: [960, 1600, 3200],
      retryAfterMs: 0,
      leaseTtlMs: 10000,
    });
    expect(ready.status).toBe('ready');
    expect(ready.pageCount).toBe(2);
    expect(ready.pages.map((page) => page.page)).toEqual([1, 2]);
    expect(ready.pageRatios).toEqual([0.75, 0.75]);
    expect(ready.widths).toEqual([960, 1600]);
    expect(ready.retryAfterMs).toBeNull();
    expect(ready.leaseTtlMs).toBe(10000);

    const unknown = normalizeOfficePagePreviewStatus({});
    expect(unknown.status).toBe('failed');
    expect(unknown.version).toBeNull();
    expect(unknown.retryable).toBe(true);

    const unsupported = normalizeOfficePagePreviewStatus({
      status: 'unsupported',
      reason: 'office_preview_engine_missing',
      retryable: false,
      degraded: true,
    });
    expect(unsupported.status).toBe('unsupported');
    expect(unsupported.reason).toBe('office_preview_engine_missing');
    expect(unsupported.retryable).toBe(false);
  });

  it('搜索响应归一：过滤非法片段与坐标，保留可靠候选', () => {
    const view = normalizeOfficePagePreviewSearch(
      {
        version: 'pv1',
        results: [
          {
            page: 2,
            snippets: [
              {
                text: '…命中片段…',
                boxes: [
                  { x: 10, y: 20, width: 30, height: 12 },
                  { x: 'bad', y: 0, width: 1, height: 1 },
                ],
              },
              { page: 9 },
            ],
          },
          { page: 0, snippets: [{ text: 'bad' }] },
        ],
        nextCursor: 'next',
        truncated: true,
        searchable: true,
      },
      'fallback'
    );
    expect(view.version).toBe('pv1');
    expect(view.results).toEqual([
      {
        page: 2,
        snippets: [{ text: '…命中片段…', boxes: [{ x: 10, y: 20, width: 30, height: 12 }] }],
      },
    ]);
    expect(view.nextCursor).toBe('next');
    expect(view.truncated).toBe(true);
  });

  it('createOfficeTaskSource：能力读取失败/老服务返回 null，不影响摘要下载', async () => {
    const source = createOfficeTaskSource()!;
    (apiFetch as jest.Mock).mockResolvedValueOnce(
      responseOf({
        status: 200,
        jsonBody: {
          capabilities: {
            pagePreview: {
              enabled: true,
              available: true,
              formats: ['docx'],
              widths: [960, 1600],
              search: true,
            },
          },
        },
      })
    );
    const cap = await source.pagePreviewCapabilities!();
    expect(cap?.usable).toBe(true);
    expect(cap?.formats).toEqual(['docx']);

    (apiFetch as jest.Mock).mockResolvedValueOnce(
      responseOf({ status: 200, jsonBody: { capabilities: { officeTools: true } } })
    );
    expect(await source.pagePreviewCapabilities!()).toBeNull();

    (apiFetch as jest.Mock).mockRejectedValueOnce(new ApiError('网络异常', { status: 0 }));
    expect(await source.pagePreviewCapabilities!()).toBeNull();
  });

  it('Web 页图资源：Blob URL 且 release 幂等 revoke，URL 不含 token', async () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(Platform, 'OS');
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'web' });
    const originalCreate = URL.createObjectURL;
    const originalRevoke = URL.revokeObjectURL;
    const create = jest.fn(() => 'blob:office-page-1');
    const revoke = jest.fn();
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: create });
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revoke });
    try {
      const source = createOfficeTaskSource()!;
      (apiFetch as jest.Mock).mockResolvedValueOnce(
        responseOf({
          status: 200,
          bytes: PNG_BYTES,
          headers: {
            'content-type': 'image/png',
            ETag: '"pv-1"',
            'X-Preview-Width': '960',
            'X-Preview-Height': '1358',
          },
        })
      );
      const result = await source.fetchPagePreviewImage!('t1', 'f1', {
        page: 1,
        width: 960,
        version: 'pv1',
      });
      expect(result.kind).toBe('image');
      if (result.kind !== 'image') return;
      expect(result.resource.uri).toBe('blob:office-page-1');
      expect(result.resource.uri).not.toContain('token');
      expect(result.resource.etag).toBe('"pv-1"');
      expect(create).toHaveBeenCalledTimes(1);
      result.resource.release();
      result.resource.release();
      expect(revoke).toHaveBeenCalledTimes(1);
      expect(revoke).toHaveBeenCalledWith('blob:office-page-1');
    } finally {
      Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: originalCreate });
      Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: originalRevoke });
      if (originalDescriptor) Object.defineProperty(Platform, 'OS', originalDescriptor);
    }
  });

  it('原生页图资源：写入私有临时文件，释放时删除且清理失败不抛错', async () => {
    const originalDescriptor = Object.getOwnPropertyDescriptor(Platform, 'OS');
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'ios' });
    try {
      const fs = jest.requireMock('expo-file-system') as {
        __files: Array<{ deleted: boolean; written?: Uint8Array; name: string }>;
        __instances: Array<{ write: jest.Mock; delete: jest.Mock; uri: string }>;
      };
      const source = createOfficeTaskSource()!;
      (apiFetch as jest.Mock).mockResolvedValueOnce(
        responseOf({
          status: 200,
          bytes: PNG_BYTES,
          headers: { 'content-type': 'image/png', ETag: '"pv-1"' },
        })
      );
      const result = await source.fetchPagePreviewImage!('t1', 'f1', {
        page: 1,
        width: 960,
        version: 'pv1',
      });
      expect(result.kind).toBe('image');
      if (result.kind !== 'image') return;
      expect(result.resource.uri.startsWith('file:///cache/office-preview-')).toBe(true);
      expect(result.resource.uri).not.toContain('token');
      expect(fs.__instances[0].write).toHaveBeenCalledTimes(1);
      expect(Array.from(fs.__files[0].written ?? [])).toEqual(Array.from(PNG_BYTES));
      result.resource.release();
      result.resource.release();
      expect(fs.__instances[0].delete).toHaveBeenCalledTimes(1);
      expect(fs.__files[0].deleted).toBe(true);

      // 写入失败：清理已创建文件并抛出
      fs.__instances.length = 0;
      fs.__files.length = 0;
      const { File } = jest.requireMock('expo-file-system') as { File: jest.Mock };
      File.mockImplementationOnce(function (this: any) {
        return {
          uri: 'file:///cache/office-preview-fail.png',
          exists: true,
          create: jest.fn(),
          write: jest.fn(async () => {
            throw new Error('disk full');
          }),
          delete: jest.fn(),
        };
      });
      (apiFetch as jest.Mock).mockResolvedValueOnce(
        responseOf({
          status: 200,
          bytes: PNG_BYTES,
          headers: { 'content-type': 'image/png' },
        })
      );
      await expect(
        source.fetchPagePreviewImage!('t1', 'f1', { page: 1, width: 960, version: 'pv1' })
      ).rejects.toThrow('disk full');
    } finally {
      if (originalDescriptor) Object.defineProperty(Platform, 'OS', originalDescriptor);
    }
  });

  it('适配器四个方法：归一状态、页图、搜索，并透传 AbortSignal', async () => {
    const source = createOfficeTaskSource()!;
    const controller = new AbortController();
    (apiFetch as jest.Mock).mockResolvedValueOnce(
      responseOf({
        status: 202,
        jsonBody: { status: 'preparing', version: 'pv1', retryAfterMs: 800, leaseTtlMs: 10000 },
      })
    );
    const prepared = await source.preparePagePreview!('t1', 'f1', { signal: controller.signal });
    expect(prepared.status).toBe('preparing');
    expect(prepared.retryAfterMs).toBe(800);
    expect((apiFetch as jest.Mock).mock.calls[0][1].signal).toBe(controller.signal);

    (apiFetch as jest.Mock).mockResolvedValueOnce(
      responseOf({
        status: 200,
        jsonBody: {
          status: 'ready',
          version: 'pv1',
          pageCount: 1,
          pages: [{ page: 1, widthPt: 600, heightPt: 800, aspectRatio: 0.75 }],
          pageRatios: [0.75],
          searchable: true,
          widths: [960, 1600],
        },
      })
    );
    const status = await source.getPagePreviewStatus!('t1', 'f1', { signal: controller.signal });
    expect(status.status).toBe('ready');
    expect(status.pages[0].aspectRatio).toBe(0.75);

    (apiFetch as jest.Mock).mockResolvedValueOnce(
      responseOf({
        status: 200,
        jsonBody: {
          version: 'pv1',
          results: [{ page: 1, snippets: [{ text: '命中' }] }],
          nextCursor: null,
          truncated: false,
          searchable: true,
        },
      })
    );
    const search = await source.searchPagePreview!('t1', 'f1', {
      query: '命中',
      version: 'pv1',
      signal: controller.signal,
    });
    expect(search.results[0].snippets[0].text).toBe('命中');
    expect(search.results[0].snippets[0].boxes).toEqual([]);
  });
});
