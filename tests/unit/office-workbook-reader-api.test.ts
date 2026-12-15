/// <reference types="jest" />
/**
 * 阶段 6C3：XLSX 只读阅读器 API / 适配器契约。
 *
 * 覆盖 capabilities.workbookPreview 交集解析、sheet-window 路径编码与错误体、
 * 工作簿摘要 DTO 归一（不把 xlsx 送进 text/table），以及 LiveSource 透传。
 */
jest.mock('expo-file-system', () => ({ File: jest.fn(), Paths: { cache: '/tmp' } }));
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
import { API_PATHS } from '../../lib/api/endpoints';
import {
  CLIENT_OFFICE_WORKBOOK_LIMITS,
  fetchServerCapabilities,
  fetchTaskOfficeFileSheetWindow,
  parseWorkbookPreviewCapabilities,
} from '../../lib/api/office-files';
import {
  createOfficeTaskSource,
  normalizeWorkbookSheets,
  toOfficePreviewView,
} from '../../lib/adapters/office-files';
import { isOfficeWorkbookPreviewUsable } from '../../app/v9/components/office/workbook-preview-utils';

function headersOf(entries: Record<string, string> = {}) {
  const lower = new Map(Object.entries(entries).map(([key, value]) => [key.toLowerCase(), value]));
  return { get: (name: string) => lower.get(name.toLowerCase()) ?? null };
}

function responseOf(status: number, jsonBody: unknown, headers: Record<string, string> = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: headersOf(headers),
    json: jest.fn(async () => jsonBody),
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
});

const WRONG_VERSION = {
  error: '工作簿版本已过期',
  code: 'office_workbook_version_stale',
  currentVersion: 'wb1_new',
  version: 'wb1_new',
  suppliedVersion: 'wb1_old',
};

describe('capabilities.workbookPreview 交集与上限', () => {
  it('完整字段：只保留 xlsx，上限与服务端取较小值', () => {
    const cap = parseWorkbookPreviewCapabilities({
      available: true,
      formats: ['XLSX', 'docx', 'xlsx', 'pdf'],
      maxRows: 80,
      maxColumns: 64,
      maxCells: 1500,
    });
    expect(cap).toEqual({
      available: true,
      usable: true,
      formats: ['xlsx'],
      maxRows: 80,
      maxColumns: 32,
      maxCells: 1500,
    });
  });

  it('字段缺失 / 非对象返回 null；不可用或格式不含 xlsx 时 usable=false', () => {
    expect(parseWorkbookPreviewCapabilities(null)).toBeNull();
    expect(parseWorkbookPreviewCapabilities(undefined)).toBeNull();
    expect(parseWorkbookPreviewCapabilities('yes')).toBeNull();
    expect(parseWorkbookPreviewCapabilities([])).toBeNull();
    expect(parseWorkbookPreviewCapabilities({ available: true })).toBeNull();
    expect(parseWorkbookPreviewCapabilities({ formats: ['xlsx'] })).toBeNull();
    expect(
      parseWorkbookPreviewCapabilities({ available: false, formats: ['xlsx'] })?.usable
    ).toBe(false);
    const otherFormat = parseWorkbookPreviewCapabilities({
      available: true,
      formats: ['docx', 'pdf'],
    });
    expect(otherFormat?.formats).toEqual([]);
    expect(otherFormat?.usable).toBe(false);
    const badNumbers = parseWorkbookPreviewCapabilities({
      available: true,
      formats: ['xlsx'],
      maxRows: 0,
      maxColumns: -3,
      maxCells: 'large',
    });
    expect(badNumbers?.maxRows).toBe(CLIENT_OFFICE_WORKBOOK_LIMITS.maxRows);
    expect(badNumbers?.maxColumns).toBe(CLIENT_OFFICE_WORKBOOK_LIMITS.maxColumns);
    expect(badNumbers?.maxCells).toBe(CLIENT_OFFICE_WORKBOOK_LIMITS.maxCells);
    expect(badNumbers?.usable).toBe(true);
  });

  it('isOfficeWorkbookPreviewUsable 只看 workbookPreview.available 与 formats', () => {
    const good = parseWorkbookPreviewCapabilities({
      available: true,
      formats: ['xlsx'],
      maxRows: 100,
      maxColumns: 32,
      maxCells: 2000,
    });
    expect(isOfficeWorkbookPreviewUsable(good)).toBe(true);
    expect(isOfficeWorkbookPreviewUsable(null)).toBe(false);
    expect(isOfficeWorkbookPreviewUsable({ ...good!, available: false })).toBe(false);
    expect(isOfficeWorkbookPreviewUsable({ ...good!, formats: ['docx'] })).toBe(false);
    expect(isOfficeWorkbookPreviewUsable({ ...good!, maxRows: 0 })).toBe(false);
  });

  it('fetchServerCapabilities 透传 workbookPreview；与生成开关独立；老服务缺字段为 null', async () => {
    (apiFetch as jest.Mock).mockResolvedValueOnce(
      responseOf(200, {
        capabilities: {
          officeTools: false,
          officeFormats: [],
          workbookPreview: {
            available: true,
            formats: ['xlsx'],
            maxRows: 100,
            maxColumns: 32,
            maxCells: 2000,
          },
        },
      })
    );
    const caps = await fetchServerCapabilities();
    expect(caps.officeTools).toBe(false);
    expect(caps.officeFormats).toEqual([]);
    expect(caps.workbookPreview).toMatchObject({
      available: true,
      usable: true,
      formats: ['xlsx'],
      maxRows: 100,
      maxColumns: 32,
      maxCells: 2000,
    });

    (apiFetch as jest.Mock).mockResolvedValueOnce(
      responseOf(200, { capabilities: { officeTools: true, officeFormats: ['txt'] } })
    );
    const old = await fetchServerCapabilities();
    expect(old.workbookPreview).toBeNull();
  });
});

describe('sheet-window 接口路径与错误体', () => {
  it('路径逐项编码 version/工作表和规范十进制整数，透传 AbortSignal', async () => {
    const signal = new AbortController().signal;
    const dto = {
      version: 'wb1_v',
      sheetIndex: 1,
      rowOffset: 7,
      colOffset: 12,
      windowRows: 1,
      windowColumns: 1,
      rowCount: 8,
      columnCount: 13,
      columns: [{ title: '列', type: 'text' }],
      rows: [[{ type: 'text', value: '值', text: '值' }]],
      nextRowOffset: null,
      nextColOffset: null,
    };
    (apiFetch as jest.Mock).mockResolvedValueOnce(responseOf(200, dto));
    const result = await fetchTaskOfficeFileSheetWindow('t 1', 'f/1', {
      version: 'wb1_a+b c',
      sheetIndex: 1,
      rowOffset: 7,
      rowLimit: 50,
      colOffset: 12,
      colLimit: 12,
      signal,
    });
    expect(result).toEqual(dto);
    const [path, init] = (apiFetch as jest.Mock).mock.calls[0];
    expect(path).toBe(
      API_PATHS.agentTaskOfficeFileSheetWindow('t 1', 'f/1', {
        version: 'wb1_a+b c',
        sheetIndex: 1,
        rowOffset: 7,
        rowLimit: 50,
        colOffset: 12,
        colLimit: 12,
      })
    );
    expect(path).toContain('/agent-tasks/t%201/office-files/f%2F1/sheet-window?');
    expect(path).toContain('version=wb1_a%2Bb%20c');
    expect(path).toContain('&sheetIndex=1&rowOffset=7&rowLimit=50&colOffset=12&colLimit=12');
    expect(init.signal).toBe(signal);
  });

  it('409 version_stale 保留 currentVersion/suppliedVersion 错误体', async () => {
    (apiFetch as jest.Mock).mockResolvedValueOnce(responseOf(409, WRONG_VERSION));
    let caught: unknown = null;
    try {
      await fetchTaskOfficeFileSheetWindow('t1', 'f1', {
        version: 'wb1_old',
        sheetIndex: 0,
        rowOffset: 0,
        rowLimit: 50,
        colOffset: 0,
        colLimit: 12,
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ApiError);
    const apiError = caught as ApiError;
    expect(apiError.status).toBe(409);
    expect(apiError.code).toBe('office_workbook_version_stale');
    expect(apiError.body?.currentVersion).toBe('wb1_new');
    expect(apiError.body?.suppliedVersion).toBe('wb1_old');
  });

  it('415 / 401 / 400 等错误映射保留 status 与 code', async () => {
    for (const [status, code] of [
      [415, 'office_workbook_unsupported'],
      [401, 'unauthorized'],
      [400, 'office_workbook_query_invalid'],
    ] as const) {
      (apiFetch as jest.Mock).mockResolvedValueOnce(
        responseOf(status, { error: '失败', code })
      );
      await expect(
        fetchTaskOfficeFileSheetWindow('t1', 'f1', {
          version: 'v',
          sheetIndex: 0,
          rowOffset: 0,
          rowLimit: 50,
          colOffset: 0,
          colLimit: 12,
        })
      ).rejects.toMatchObject({ status, code });
    }
  });
});

describe('预览模型与 LiveSource 接线', () => {
  it('toOfficePreviewView：kind=workbook 只暴露版本与工作表摘要，不残留 text/rows', () => {
    const view = toOfficePreviewView({
      fileId: 'f_xlsx',
      name: '台账.xlsx',
      format: 'xlsx',
      mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      sizeBytes: 2048,
      kind: 'workbook',
      version: 'wb1_hash',
      columns: ['不应保留'],
      rows: [['x']],
      truncated: false,
      sheets: [
        {
          sheetIndex: 0,
          name: '费用明细',
          rowCount: 8,
          columnCount: 2,
          columns: [
            { title: '金额', type: 'money' },
            { title: '长标题', type: 'text', titleTruncated: true },
          ],
          freezeHeader: true,
          autoFilter: true,
          hasTotals: true,
        },
        { sheetIndex: 'bad', name: '坏表' } as never,
      ],
    });
    expect(view.kind).toBe('workbook');
    expect(view.version).toBe('wb1_hash');
    expect(view.text).toBeUndefined();
    expect(view.columns).toEqual([]);
    expect(view.rows).toEqual([]);
    expect(view.sheets).toHaveLength(2);
    expect(view.sheets?.[0]).toMatchObject({
      sheetIndex: 0,
      name: '费用明细',
      rowCount: 8,
      columnCount: 2,
      freezeHeader: true,
      autoFilter: true,
      hasTotals: true,
    });
    expect(view.sheets?.[0].columns[1].titleTruncated).toBe(true);
    expect(view.sheets?.[1].sheetIndex).toBe(1);
    expect(normalizeWorkbookSheets('bad')).toEqual([]);
  });

  it('旧文本/表格预览映射保持不变', () => {
    const csv = toOfficePreviewView({
      fileId: 'f_csv',
      name: '表.csv',
      format: 'csv',
      mime: 'text/csv',
      sizeBytes: 10,
      kind: 'table',
      columns: ['a'],
      rows: [['1']],
      truncated: true,
      rowCount: 120,
      columnCount: 31,
    });
    expect(csv.kind).toBe('table');
    expect(csv.rows).toEqual([['1']]);
    expect(csv.sheets).toBeUndefined();
    expect(csv.version).toBeUndefined();
  });

  it('createOfficeTaskSource：能力、预览、sheet-window 透传并归一视图', async () => {
    const source = createOfficeTaskSource()!;
    (apiFetch as jest.Mock)
      .mockResolvedValueOnce(
        responseOf(200, {
          capabilities: {
            officeTools: false,
            officeFormats: [],
            workbookPreview: {
              available: true,
              formats: ['xlsx'],
              maxRows: 100,
              maxColumns: 32,
              maxCells: 2000,
            },
          },
        })
      )
      .mockResolvedValueOnce(
        responseOf(200, {
          fileId: 'f_xlsx',
          name: '台账.xlsx',
          format: 'xlsx',
          mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          sizeBytes: 6161,
          kind: 'workbook',
          version: 'wb1_v',
          sheets: [
            {
              sheetIndex: 0,
              name: '费用明细',
              rowCount: 8,
              columnCount: 1,
              columns: [{ title: '金额', type: 'money' }],
              freezeHeader: true,
              autoFilter: true,
              hasTotals: true,
            },
          ],
        })
      )
      .mockResolvedValueOnce(
        responseOf(200, {
          version: 'wb1_v',
          sheetIndex: 0,
          rowOffset: 0,
          colOffset: 0,
          windowRows: 1,
          windowColumns: 1,
          rowCount: 8,
          columnCount: 1,
          columns: [{ title: '金额', type: 'money' }],
          rows: [[{ type: 'money', value: 1.005, text: '¥1.01' }]],
          totals: [{ op: 'SUM', type: 'money', value: 1.005, text: '¥1.01' }],
          nextRowOffset: 1,
          nextColOffset: null,
        })
      );
    const cap = await source.workbookPreviewCapabilities!();
    expect(cap?.usable).toBe(true);
    expect(cap?.formats).toEqual(['xlsx']);
    const preview = await source.preview('t1', 'f1');
    expect(preview.kind).toBe('workbook');
    expect(preview.sheets?.[0].hasTotals).toBe(true);
    const controller = new AbortController();
    const win = await source.fetchSheetWindow!('t1', 'f1', {
      version: 'wb1_v',
      sheetIndex: 0,
      rowOffset: 0,
      rowLimit: 50,
      colOffset: 0,
      colLimit: 12,
      signal: controller.signal,
    });
    expect(win.rows[0][0]).toEqual({ type: 'money', value: 1.005, text: '¥1.01' });
    expect(win.totals?.[0]?.value).toBe(1.005);
    expect((apiFetch as jest.Mock).mock.calls[2][1].signal).toBe(controller.signal);
    expect(String((apiFetch as jest.Mock).mock.calls[2][0])).toContain('rowLimit=50&colOffset=0&colLimit=12');
  });

  it('能力读取失败/老服务缺失时返回 null，不影响历史摘要与下载', async () => {
    const source = createOfficeTaskSource()!;
    (apiFetch as jest.Mock).mockResolvedValueOnce(
      responseOf(200, { capabilities: { officeTools: false } })
    );
    expect(await source.workbookPreviewCapabilities!()).toBeNull();
    (apiFetch as jest.Mock).mockRejectedValueOnce(new ApiError('网络异常', { status: 0 }));
    expect(await source.workbookPreviewCapabilities!()).toBeNull();
  });
});
