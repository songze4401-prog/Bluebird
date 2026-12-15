/// <reference types="jest" />
/**
 * 阶段 6C3：内置 XLSX 只读阅读器界面、制作入口与两入口集成测试。
 *
 * 覆盖：
 *  - 制作面板：Excel 仅在 officeTools 开且格式交集含 xlsx 时出现；旧默认选择不变；
 *    Word→Excel 清除模板；提交只带名称/格式；混合组与幂等键；
 *  - 交付卡/聊天/任务中心：显式预览才取摘要、历史读取不受生成开关影响、
 *    旧服务缺能力不发窗口请求、下载/另存沿用原件接口；
 *  - 阅读器：只读网格、行号/列头对齐、虚拟化（大表不建全量单元格）、切表、滚动、
 *    合计只显示一次、单元格详情/复制/截断提示/不执行公式、键盘与 Esc 分层、
 *    深浅主题、窄屏、错误/过期刷新、关闭释放与焦点恢复。
 */
import React from 'react';
import { Animated, Dimensions, Platform, StyleSheet } from 'react-native';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';

import { OfficeWorkbookReader } from '../../app/v9/components/office/OfficeWorkbookReader';
import {
  OfficeComposeSheet,
  officeComposeSignature,
  officeDefaultFileName,
  officeFormatOptions,
  OFFICE_FORMAT_MIME,
} from '../../app/v9/components/chat/OfficeComposeSheet';
import { OfficeDeliveryCard } from '../../app/v9/components/chat/OfficeDeliveryCard';
import { TasksScreen } from '../../app/v9/screens/TasksScreen';
import { ChatScreen } from '../../app/v9/screens/ChatScreen';
import { V9Provider } from '../../app/v9/V9Provider';
import { V9Toast } from '../../app/v9/components/primitives/Toast';
import { getV9Colors } from '../../app/v9/theme';
import type {
  V9ChatSource,
  V9HistorySource,
  V9OfficeDeliveryView,
  V9OfficeFileView,
  V9OfficePreviewView,
  V9OfficeSource,
  V9OfficeWorkbookCapabilities,
  V9OfficeWorkbookCell,
  V9OfficeWorkbookColumn,
  V9OfficeWorkbookSheet,
  V9OfficeWorkbookTotal,
  V9OfficeWorkbookWindowView,
} from '../../app/v9/backend/types';

jest.mock('react-native-safe-area-context', () =>
  jest.requireActual('react-native-safe-area-context/jest/mock').default
);
jest.mock('expo-sharing', () => ({ isAvailableAsync: jest.fn().mockResolvedValue(false) }));
jest.mock('expo-file-system', () => ({ File: jest.fn(), Paths: { cache: '/tmp' } }));
jest.mock('expo-document-picker', () => ({ getDocumentAsync: jest.fn() }));
jest.mock('expo-file-system/legacy', () => ({
  readAsStringAsync: jest.fn(),
  uploadAsync: jest.fn(),
  FileSystemUploadType: { BINARY_CONTENT: 'binary-content' },
}));
jest.mock('../../lib/api/client', () => ({
  API_BASE: 'http://127.0.0.1:3000',
  TIMEOUTS: { default: 15_000, chat: 200_000, stream: 200_000, presence: 10_000, upload: 60_000 },
  apiFetch: jest.fn(),
}));

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function ticks(count = 2): Promise<void> {
  for (let i = 0; i < count; i += 1) await tick();
}

function capability(
  overrides: Partial<V9OfficeWorkbookCapabilities> = {}
): V9OfficeWorkbookCapabilities {
  return {
    available: true,
    usable: true,
    formats: ['xlsx'],
    maxRows: 100,
    maxColumns: 32,
    maxCells: 2000,
    ...overrides,
  };
}

type Cell = V9OfficeWorkbookCell | null;

interface MockSheetDef {
  name: string;
  rowCount: number;
  columnCount: number;
  columns: V9OfficeWorkbookColumn[];
  freezeHeader?: boolean;
  autoFilter?: boolean;
  hasTotals?: boolean;
  cell?: (row: number, col: number) => Cell;
  total?: (col: number) => V9OfficeWorkbookTotal | null;
  rows?: Cell[][];
}

interface WindowParams {
  version: string;
  sheetIndex: number;
  rowOffset: number;
  rowLimit: number;
  colOffset: number;
  colLimit: number;
  signal?: AbortSignal;
}

type WindowHandler = (params: WindowParams) => V9OfficeWorkbookWindowView | Promise<V9OfficeWorkbookWindowView>;

function makeTableSheet(
  name: string,
  columns: V9OfficeWorkbookColumn[],
  rows: Cell[][],
  options: {
    freezeHeader?: boolean;
    autoFilter?: boolean;
    totals?: (V9OfficeWorkbookTotal | null)[];
    titleTruncatedCol?: number;
  } = {}
): MockSheetDef {
  const cols = columns.map((column, index) =>
    options.titleTruncatedCol === index ? { ...column, titleTruncated: true } : { ...column }
  );
  const totals = options.totals ?? [];
  const hasTotals = totals.some((item) => item !== null);
  return {
    name,
    rowCount: rows.length,
    columnCount: cols.length,
    columns: cols,
    freezeHeader: options.freezeHeader ?? true,
    autoFilter: options.autoFilter ?? false,
    hasTotals,
    rows,
    cell: (row, col) => {
      const value = rows[row]?.[col];
      return value === undefined ? null : value;
    },
    total: (col) => totals[col] ?? null,
  };
}

function ledgerSheets(): MockSheetDef[] {
  const s0 = makeTableSheet(
    '费用明细',
    [
      { title: '日期', type: 'date' },
      { title: '部门', type: 'text' },
      { title: '费用科目', type: 'text' },
      { title: '金额（元）', type: 'money' },
      { title: '占比', type: 'percent' },
      { title: '说明', type: 'text' },
    ],
    [
      [
        { type: 'date', value: '2026-12-01', text: '2026-12-01' },
        { type: 'text', value: '研发部', text: '研发部' },
        { type: 'text', value: '云服务器', text: '云服务器' },
        { type: 'money', value: 1250.5, text: '¥1,250.50' },
        { type: 'percent', value: 0.25, text: '25.0%' },
        { type: 'text', value: '华东节点月度结算', text: '华东节点月度结算' },
      ],
      [
        { type: 'date', value: '2026-12-02', text: '2026-12-02' },
        { type: 'text', value: '设计部', text: '设计部' },
        { type: 'text', value: '字体授权', text: '字体授权' },
        { type: 'money', value: -50, text: '-¥50.00' },
        { type: 'percent', value: -0.01, text: '-1.0%' },
        { type: 'text', value: '供应商误扣款冲销', text: '供应商误扣款冲销' },
      ],
      ...Array.from({ length: 6 }, (_, offset) => {
        const row = offset + 2;
        return [
          { type: 'date', value: '2026-12-03', text: '2026-12-03' },
          { type: 'text', value: `部门${row}`, text: `部门${row}` },
          { type: 'text', value: `科目${row}`, text: `科目${row}` },
          { type: 'money', value: (row + 1) * 100.25, text: `¥${((row + 1) * 100.25).toFixed(2)}` },
          { type: 'percent', value: 0.1, text: '10.0%' },
          { type: 'text', value: `说明${row}`, text: `说明${row}` },
        ];
      }),
    ],
    {
      freezeHeader: true,
      autoFilter: true,
      totals: [
        null,
        null,
        null,
        { op: 'SUM', type: 'money', value: 4580.24, text: '¥4,580.24' },
        { op: 'AVERAGE', type: 'percent', value: 0.11449999999999999, text: '11.45%' },
        null,
      ],
    }
  );
  const s1 = makeTableSheet(
    '部门汇总',
    [
      { title: '部门', type: 'text' },
      { title: '人数', type: 'number' },
      { title: '预算金额', type: 'money' },
    ],
    [
      [
        { type: 'text', value: '研发部', text: '研发部' },
        { type: 'number', value: 18, text: '18' },
        { type: 'money', value: 120000, text: '¥120,000.00' },
      ],
      [
        { type: 'text', value: '设计部', text: '设计部' },
        { type: 'number', value: 6, text: '6' },
        { type: 'money', value: 56000.5, text: '¥56,000.50' },
      ],
      [
        { type: 'text', value: '市场部', text: '市场部' },
        { type: 'number', value: 0, text: '0' },
        { type: 'money', value: 0, text: '¥0.00' },
      ],
      [
        { type: 'text', value: '行政部', text: '行政部' },
        { type: 'number', value: 3, text: '3' },
        { type: 'money', value: 8800.25, text: '¥8,800.25' },
      ],
    ],
    {
      freezeHeader: true,
      autoFilter: false,
      totals: [
        null,
        { op: 'SUM', type: 'number', value: 27, text: '27' },
        { op: 'SUM', type: 'money', value: 184800.75, text: '¥184,800.75' },
      ],
    }
  );
  return [s0, s1];
}

function makeBigSheet(name: string, rowCount = 200, columnCount = 24, prefix = ''): MockSheetDef {
  return {
    name,
    rowCount,
    columnCount,
    columns: Array.from({ length: columnCount }, (_, col) => ({
      title: `列${col + 1}`,
      type: 'text',
    })),
    freezeHeader: true,
    autoFilter: false,
    hasTotals: false,
    cell: (row, col) => {
      const text = `${prefix}R${row}C${col}`;
      return { type: 'text', value: text, text };
    },
  };
}

function makeWorkbookSource(
  options: {
    sheets?: MockSheetDef[];
    version?: string;
    cap?: V9OfficeWorkbookCapabilities | null;
    noWorkbookMethod?: boolean;
    officeTools?: boolean;
    officeFormats?: string[];
    title?: string;
  } = {}
) {
  const sheets = options.sheets ?? ledgerSheets();
  let version = options.version ?? 'wb1_test_hash';
  const calls: WindowParams[] = [];
  let handler: WindowHandler | null = null;
  let previewError: unknown = null;
  const previewCalls: number[] = [];
  const capabilityMock = jest.fn(async () =>
    options.cap === undefined ? capability() : options.cap
  );
  const pagePreviewCapabilities = jest.fn(async () => null);

  const buildWindow = (params: WindowParams): V9OfficeWorkbookWindowView => {
    const def = sheets[params.sheetIndex];
    if (!def) throw Object.assign(new Error('bad sheet'), { status: 400, code: 'office_workbook_query_invalid' });
    const windowColumns = Math.min(params.colLimit, Math.max(0, def.columnCount - params.colOffset));
    const maxTake = Math.min(params.rowLimit, Math.max(0, def.rowCount - params.rowOffset));
    const take = params.rowOffset >= def.rowCount ? 0 : maxTake;
    const rows: Cell[][] = [];
    for (let r = 0; r < take; r += 1) {
      const row: Cell[] = [];
      for (let c = 0; c < windowColumns; c += 1) {
        const cell = def.cell
          ? def.cell(params.rowOffset + r, params.colOffset + c)
          : { type: 'text', value: `R${params.rowOffset + r}C${params.colOffset + c}`, text: `R${params.rowOffset + r}C${params.colOffset + c}` };
        row.push(cell);
      }
      rows.push(row);
    }
    const columns = def.columns.slice(params.colOffset, params.colOffset + windowColumns);
    let totals: (V9OfficeWorkbookTotal | null)[] | undefined;
    if (def.hasTotals) {
      const slice = Array.from({ length: windowColumns }, (_, offset) =>
        def.total ? def.total(params.colOffset + offset) : null
      );
      if (slice.some((item) => item !== null)) totals = slice;
    }
    const body: V9OfficeWorkbookWindowView = {
      version: params.version,
      sheetIndex: params.sheetIndex,
      rowOffset: params.rowOffset,
      colOffset: params.colOffset,
      windowRows: take,
      windowColumns,
      rowCount: def.rowCount,
      columnCount: def.columnCount,
      columns,
      rows,
      nextRowOffset:
        take > 0 && params.rowOffset + take < def.rowCount ? params.rowOffset + take : null,
      nextColOffset:
        windowColumns > 0 && params.colOffset + windowColumns < def.columnCount
          ? params.colOffset + windowColumns
          : null,
    };
    if (totals) body.totals = totals;
    return body;
  };

  const previewView = (): V9OfficePreviewView => ({
    fileId: 'f_xlsx',
    name: options.title ?? '费用台账.xlsx',
    format: 'xlsx',
    mime: XLSX_MIME,
    sizeBytes: 6161,
    sizeLabel: '6 KB',
    kind: 'workbook',
    columns: [],
    rows: [],
    truncated: false,
    rowCount: 0,
    columnCount: 0,
    version,
    sheets: sheets.map((def, index) => ({
      sheetIndex: index,
      name: def.name,
      rowCount: def.rowCount,
      columnCount: def.columnCount,
      columns: def.columns,
      freezeHeader: def.freezeHeader ?? true,
      autoFilter: def.autoFilter ?? false,
      hasTotals: def.hasTotals ?? false,
    })),
  });

  const fetchSheetWindow = jest.fn(async (_taskId: string, _fileId: string, params: WindowParams) => {
    calls.push({ ...params });
    if (handler) return handler(params);
    return buildWindow(params);
  });

  const source = {
    isEnabled: jest.fn(async () => options.officeTools === true),
    formats: jest.fn(async () => options.officeFormats ?? []),
    listSessionDeliveries: jest.fn(async () => ({ deliveries: [], nextCursor: null })),
    listForTask: jest.fn(async () => null),
    preview: jest.fn(async () => {
      previewCalls.push(Date.now());
      if (previewError) throw previewError;
      return previewView();
    }),
    download: jest.fn(async () => undefined),
    saveToWorkspace: jest.fn(async () => ({ path: '交付/费用台账.xlsx', idempotent: false })),
    subscribeTaskEvents: jest.fn(async () => undefined),
    createTask: jest.fn(async () => ({
      taskId: 'task_new',
      parentMessageId: null,
      parentMessage: null,
    })),
    pagePreviewCapabilities,
    workbookPreviewCapabilities: capabilityMock,
    fetchSheetWindow,
  } as unknown as V9OfficeSource;
  if (options.noWorkbookMethod) {
    delete (source as unknown as Record<string, unknown>).workbookPreviewCapabilities;
  }

  return {
    source,
    calls,
    fetchSheetWindow,
    buildWindow,
    previewView,
    previewCalls,
    capabilityMock,
    pagePreviewCapabilities,
    setHandler: (next: WindowHandler | null) => {
      handler = next;
    },
    setPreviewError: (error: unknown) => {
      previewError = error;
    },
    setVersion: (next: string) => {
      version = next;
    },
  };
}

function xlsxFile(fileId = 'f_xlsx', name = '费用台账.xlsx'): V9OfficeFileView {
  return {
    fileId,
    name,
    format: 'xlsx',
    mime: XLSX_MIME,
    sizeBytes: 6161,
    sizeLabel: '6 KB',
    previewable: true,
  };
}

function deliveryOf(files: V9OfficeFileView[] = [xlsxFile()], taskId = 'task_1'): V9OfficeDeliveryView {
  return {
    taskId,
    taskType: 'office.file.generate',
    state: 'ready',
    stateLabel: '制作完成',
    message: '文件已生成，可预览或下载。',
    fileCount: files.length,
    files,
    parentMessageId: null,
    refreshFailed: false,
  };
}

function wrap(element: React.ReactElement, initialState?: Record<string, unknown>) {
  return <V9Provider initialState={initialState as never}>{element}</V9Provider>;
}

async function renderCard(
  source: V9OfficeSource,
  delivery: V9OfficeDeliveryView = deliveryOf(),
  initialState?: Record<string, unknown>
) {
  const onToast = jest.fn();
  const utils = await render(
    wrap(
      <OfficeDeliveryCard delivery={delivery} officeSource={source} onToast={onToast} />,
      initialState
    )
  );
  return { utils, onToast };
}

async function openXlsxSummary(utils: Awaited<ReturnType<typeof render>>, fileId = 'f_xlsx') {
  await fireEvent.press(utils.getByTestId(`office:preview:${fileId}`));
  await waitFor(() => expect(utils.getByTestId('office:preview-sheet')).toBeTruthy());
}

async function openReaderFromSummary(utils: Awaited<ReturnType<typeof render>>) {
  await waitFor(() => expect(utils.getByTestId('office:workbook-reader-open')).toBeTruthy());
  await fireEvent.press(utils.getByTestId('office:workbook-reader-open'));
  await waitFor(() => expect(utils.getByTestId('office:workbook-reader')).toBeTruthy());
}

async function renderReader(
  source: V9OfficeSource,
  options: {
    lowMemory?: boolean;
    theme?: 'light' | 'dark';
    onDownload?: () => void | Promise<void>;
    onRequestSave?: () => void;
    capabilityOverride?: V9OfficeWorkbookCapabilities | null;
  } = {}
) {
  const theme = options.theme ?? 'light';
  const colors = getV9Colors(theme);
  const onClose = jest.fn();
  const onToast = jest.fn();
  const request = {
    openId: 1,
    source,
    taskId: 'task_1',
    fileId: 'f_xlsx',
    file: xlsxFile(),
    summary: null,
    capability: null,
    workbookCapability:
      'capabilityOverride' in options ? options.capabilityOverride ?? null : capability(),
    lowMemory: options.lowMemory,
    readerKind: 'workbook' as const,
    onDownload: options.onDownload,
    onRequestSave: options.onRequestSave,
  };
  const utils = await render(
    <V9Provider initialState={{ themePreference: theme } as never}>
      <OfficeWorkbookReader
        request={request as never}
        colors={colors}
        resolvedTheme={theme}
        onClose={onClose}
        onToast={onToast}
      />
    </V9Provider>
  );
  return { utils, onClose, onToast, colors };
}

describe('制作面板 Excel 入口与输入约束', () => {
  it('Excel 仅在 officeTools 开且格式交集含 xlsx 时展示；旧默认选择不变', async () => {
    expect(officeFormatOptions(['txt', 'md', 'csv'])).toEqual(['md', 'csv', 'txt']);
    expect(officeFormatOptions(['txt', 'md', 'csv', 'docx'])).toEqual(['docx', 'md', 'csv', 'txt']);
    expect(officeFormatOptions(['docx', 'xlsx', 'md'])).toEqual(['docx', 'xlsx', 'md']);
    expect(officeFormatOptions(['docx', 'xlsx', 'md'], { officeTools: false })).toEqual([
      'docx',
      'md',
    ]);
    expect(officeFormatOptions(undefined)).toEqual(['md', 'csv', 'txt']);
    expect(officeDefaultFileName('xlsx')).toBe('工作簿.xlsx');
    expect(OFFICE_FORMAT_MIME.xlsx).toBe(XLSX_MIME);

    const onSubmit = jest.fn().mockResolvedValue(false);
    const onClose = jest.fn();
    const utils = await render(
      <V9Provider>
        <OfficeComposeSheet
          onClose={onClose}
          onSubmit={onSubmit}
          formats={['docx', 'xlsx', 'md', 'csv', 'txt']}
          officeTools
        />
      </V9Provider>
    );
    // UI 顺序：Word、Excel、Markdown、CSV、TXT；默认行仍是 Word + Markdown。
    expect(utils.getByTestId('office:format:1:docx')).toBeTruthy();
    expect(utils.getByTestId('office:format:1:xlsx')).toBeTruthy();
    expect(utils.getAllByText('Excel').length).toBeGreaterThan(0);
    expect(utils.getByTestId('office:file-name:1').props.value).toBe('文档.docx');
    expect(utils.getByTestId('office:file-name:2').props.value).toBe('文档.md');

    const off = await render(
      <V9Provider>
        <OfficeComposeSheet
          onClose={jest.fn()}
          onSubmit={onSubmit}
          formats={['docx', 'xlsx', 'md']}
          officeTools={false}
        />
      </V9Provider>
    );
    expect(off.queryByTestId('office:format:1:xlsx')).toBeNull();
    expect(off.queryByText('Excel')).toBeNull();
    expect(off.getByTestId('office:format:1:docx')).toBeTruthy();

    // 服务端仅支持 xlsx 且工具开启：默认落到 Excel，文件名使用默认工作簿名。
    const only = await render(
      <V9Provider>
        <OfficeComposeSheet
          onClose={jest.fn()}
          onSubmit={onSubmit}
          formats={['xlsx']}
          officeTools
        />
      </V9Provider>
    );
    expect(only.getByTestId('office:format:1:xlsx')).toBeTruthy();
    expect(only.getByTestId('office:file-name:1').props.value).toBe('工作簿.xlsx');
  });

  it('Word→Excel 清除模板与残留字段；提交仅给名称/格式；Word+Excel 混合组逐份正确', async () => {
    const onSubmit = jest.fn().mockResolvedValue(false);
    const utils = await render(
      <V9Provider>
        <OfficeComposeSheet
          onClose={jest.fn()}
          onSubmit={onSubmit}
          formats={['docx', 'xlsx', 'md', 'csv', 'txt']}
          officeTools
        />
      </V9Provider>
    );
    await fireEvent.changeText(utils.getByTestId('office:compose-goal'), '制作月度费用台账');
    // 默认第 1 行 Word 有模板；切到 Excel 后模板区域消失、扩展名对齐、模板字段彻底清除。
    expect(utils.getByTestId('office:template:1:minutes')).toBeTruthy();
    await fireEvent.press(utils.getByTestId('office:format:1:xlsx'));
    expect(utils.queryByTestId('office:template:1:minutes')).toBeNull();
    expect(utils.getByTestId('office:file-name:1').props.value).toBe('文档.xlsx');
    // 切回 Word：模板恢复默认；再切回 Excel 再次清除。
    await fireEvent.press(utils.getByTestId('office:format:1:docx'));
    expect(utils.getByTestId('office:template:1:minutes')).toBeTruthy();
    await fireEvent.press(utils.getByTestId('office:format:1:xlsx'));
    expect(utils.queryByTestId('office:template:1:minutes')).toBeNull();

    // 保留第 1 行 Excel + 第 2 行 Word（切到 docx 带模板），形成混合组。
    await fireEvent.press(utils.getByTestId('office:format:2:docx'));
    expect(utils.getByTestId('office:template:2:minutes')).toBeTruthy();
    await fireEvent.changeText(utils.getByTestId('office:file-name:1'), '费用台账.xlsx');
    await fireEvent.changeText(utils.getByTestId('office:file-name:2'), '说明.docx');

    await fireEvent.press(utils.getByTestId('office:compose-submit'));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const submitted = onSubmit.mock.calls[0][0];
    expect(submitted.files).toEqual([
      { name: '费用台账.xlsx', format: 'xlsx' },
      { name: '说明.docx', format: 'docx', template: 'minutes' },
    ]);
    for (const file of submitted.files) {
      expect(Object.keys(file).sort()).toEqual(
        file.format === 'docx' ? ['format', 'name', 'template'] : ['format', 'name']
      );
    }
    expect(submitted.files[0]).not.toHaveProperty('template');
    // 前端绝不提交 workbook、原始字节或公式字段。
    const serialized = JSON.stringify(submitted);
    expect(serialized).not.toContain('workbook');
    expect(serialized).not.toContain('version');
    expect(serialized).not.toContain('bytes');
  });

  it('幂等键：原样重试复用；Word↔Excel 切换视为新请求换新键', async () => {
    const onSubmit = jest.fn().mockResolvedValue(false);
    const utils = await render(
      <V9Provider>
        <OfficeComposeSheet
          onClose={jest.fn()}
          onSubmit={onSubmit}
          formats={['docx', 'xlsx', 'md']}
          officeTools
        />
      </V9Provider>
    );
    await fireEvent.changeText(utils.getByTestId('office:compose-goal'), '制作费用台账');
    await fireEvent.press(utils.getByTestId('office:format:1:xlsx'));
    await fireEvent.press(utils.getByTestId('office:compose-submit'));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    const firstKey = onSubmit.mock.calls[0][0].clientMessageId;
    // 原样重试（例如网络失败后再次点击）复用同一个键。
    await fireEvent.press(utils.getByTestId('office:compose-submit'));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2));
    expect(onSubmit.mock.calls[1][0].clientMessageId).toBe(firstKey);
    // 切换 Excel → Word：模板出现且签名/幂等键必须变化。
    await fireEvent.press(utils.getByTestId('office:format:1:docx'));
    expect(utils.getByTestId('office:template:1:minutes')).toBeTruthy();
    await fireEvent.press(utils.getByTestId('office:compose-submit'));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(3));
    expect(onSubmit.mock.calls[2][0].clientMessageId).not.toBe(firstKey);
    expect(onSubmit.mock.calls[2][0].files[0]).toMatchObject({
      format: 'docx',
      template: 'minutes',
    });
    const xlsxSig = officeComposeSignature('制作费用台账', [{ name: '文档.xlsx', format: 'xlsx' }]);
    const docxSig = officeComposeSignature('制作费用台账', [
      { name: '文档.docx', format: 'docx', template: 'minutes' },
    ]);
    expect(xlsxSig).not.toBe(docxSig);
  });

  it('ChatScreen 制作入口按 officeTools 与 officeFormats 展示 Excel 选项', async () => {
    jest.spyOn(Animated, 'timing').mockImplementation(
      (() => ({
        start: (callback?: (result: { finished: boolean }) => void) =>
          callback?.({ finished: true }),
        stop: () => undefined,
        reset: () => undefined,
      }) as unknown as ReturnType<typeof Animated.timing>)
    );
    const chatSource = {
      loadHistory: jest.fn().mockResolvedValue([]),
      loadHistoryPage: jest.fn().mockResolvedValue({ messages: [], hasMore: false, nextCursor: null }),
      uploadImage: jest.fn(),
      send: jest.fn(),
      newSession: jest.fn().mockResolvedValue('s1'),
      latestSessionId: jest.fn().mockResolvedValue('s1'),
    } as unknown as V9ChatSource;
    const server = makeWorkbookSource({ officeTools: true, officeFormats: ['docx', 'xlsx', 'md'] });
    const utils = await render(
      wrap(<ChatScreen chatSource={chatSource} officeSource={server.source} />)
    );
    await waitFor(() => expect(utils.getByTestId('chat:attach-button')).toBeTruthy());
    await waitFor(() => expect(server.source.isEnabled).toHaveBeenCalled());
    await fireEvent.press(utils.getByTestId('chat:attach-button'));
    await fireEvent.press(utils.getByTestId('chat:attach-action:office'));
    await waitFor(() => expect(utils.getByTestId('office:compose-sheet')).toBeTruthy());
    expect(utils.getByTestId('office:format:1:xlsx')).toBeTruthy();
    // 旧默认选择仍为 Word + Markdown。
    expect(utils.getByTestId('office:file-name:1').props.value).toBe('文档.docx');
    expect(utils.getByTestId('office:file-name:2').props.value).toBe('文档.md');
    jest.restoreAllMocks();
  });
});

describe('交付卡 / 任务中心 / 聊天入口与能力降级', () => {
  it('显式预览才取摘要与能力；挂载/刷新不预取；阅读器打开重新取摘要；不调用 Word 能力', async () => {
    const server = makeWorkbookSource();
    const { utils } = await renderCard(server.source);
    expect(server.source.preview).not.toHaveBeenCalled();
    expect(server.fetchSheetWindow).not.toHaveBeenCalled();
    expect(server.capabilityMock).not.toHaveBeenCalled();
    expect(server.pagePreviewCapabilities).not.toHaveBeenCalled();

    await openXlsxSummary(utils);
    expect(server.source.preview).toHaveBeenCalledTimes(1);
    expect(server.capabilityMock).toHaveBeenCalledTimes(1);
    expect(server.pagePreviewCapabilities).not.toHaveBeenCalled();
    expect(server.fetchSheetWindow).not.toHaveBeenCalled();
    expect(utils.getByTestId('office:preview-workbook-sheet:0')).toBeTruthy();
    expect(utils.getByTestId('office:preview-workbook-sheet:1')).toBeTruthy();
    expect(utils.getByText('费用明细')).toBeTruthy();

    // 显式点击「阅读表格」才进入统一阅读器并请求窗口；每次进入重新取摘要。
    await openReaderFromSummary(utils);
    await waitFor(() => expect(utils.getByTestId('office:workbook-reader:title').props.children).toBe('费用台账.xlsx'));
    await waitFor(() => expect(utils.getByTestId('office:workbook-cell:0:0')).toBeTruthy());
    await waitFor(() => expect(utils.getByTestId('office:workbook-cell-text:0:0').props.children).toContain('2026-12-01'));
    expect(server.source.preview).toHaveBeenCalledTimes(2);
    expect(server.fetchSheetWindow).toHaveBeenCalled();
    expect(server.pagePreviewCapabilities).not.toHaveBeenCalled();
    // 只读标记与只请求当前表。
    expect(utils.getByTestId('office:workbook-reader:readonly').props.children).toBe('只读');
    expect(server.calls.every((call) => call.sheetIndex === 0)).toBe(true);
    expect(server.calls[0].version).toBe('wb1_test_hash');
  });

  it('旧服务缺 workbookPreview / 能力关闭：保留下载另存、提示不支持、不发窗口请求', async () => {
    for (const variant of ['null-cap', 'unavailable', 'formats-other', 'missing-method'] as const) {
      const server = makeWorkbookSource({
        cap:
          variant === 'null-cap'
            ? null
            : variant === 'unavailable'
              ? capability({ available: false, usable: false })
              : variant === 'formats-other'
                ? capability({ formats: ['pdf'], usable: false })
                : capability(),
        noWorkbookMethod: variant === 'missing-method',
      });
      const { utils } = await renderCard(server.source);
      await openXlsxSummary(utils);
      await waitFor(() => expect(utils.getByTestId('office:workbook-unsupported')).toBeTruthy());
      expect(utils.queryByTestId('office:workbook-reader-open')).toBeNull();
      expect(server.fetchSheetWindow).not.toHaveBeenCalled();
      expect(utils.getByText('下载原件')).toBeTruthy();
      // 不把 xlsx 送进文本/CSV/Word 预览组件或分页能力。
      expect(utils.queryByTestId('office:preview-text')).toBeNull();
      expect(utils.queryByTestId('office:preview-table')).toBeNull();
      expect(utils.queryByTestId('office:page-reader-open')).toBeNull();
      expect(server.pagePreviewCapabilities).not.toHaveBeenCalled();
      // 下载与另存仍走卡片原动作。
      await fireEvent.press(utils.getByTestId('office:download:f_xlsx'));
      await waitFor(() =>
        expect(server.source.download).toHaveBeenCalledWith('task_1', 'f_xlsx', '费用台账.xlsx', XLSX_MIME)
      );
      await fireEvent.press(utils.getByTestId('office:save:f_xlsx'));
      await waitFor(() => expect(utils.getByTestId('office:save-directory')).toBeTruthy());
      await utils.unmount();
    }
  });

  it('关闭生成开关后历史 XLSX 仍可摘要和阅读（workbookPreview 独立）', async () => {
    const server = makeWorkbookSource({ officeTools: false, officeFormats: [] });
    const { utils } = await renderCard(server.source);
    await openXlsxSummary(utils);
    await openReaderFromSummary(utils);
    await waitFor(() => expect(utils.getByTestId('office:workbook-cell-text:0:3').props.children).toContain('¥1,250.50'));
    // 生成入口能力关闭不影响已交付文件读取。
    expect(server.source.isEnabled).not.toHaveBeenCalled();
  });

  it('聊天交付卡与任务中心打开同一阅读器；下载/另存复用原 XLSX 原件动作', async () => {
    const server = makeWorkbookSource();
    const delivery = deliveryOf();
    // 聊天页
    (server.source.listSessionDeliveries as jest.Mock).mockResolvedValue({
      deliveries: [delivery],
      nextCursor: null,
    });
    const chatSource = {
      loadHistory: jest.fn().mockResolvedValue([]),
      loadHistoryPage: jest.fn().mockResolvedValue({ messages: [], hasMore: false, nextCursor: null }),
      uploadImage: jest.fn(),
      send: jest.fn(),
      newSession: jest.fn().mockResolvedValue('s1'),
      latestSessionId: jest.fn().mockResolvedValue('s1'),
    } as unknown as V9ChatSource;
    const chat = await render(wrap(<ChatScreen chatSource={chatSource} officeSource={server.source} />));
    await waitFor(() => expect(chat.getByTestId('office:preview:f_xlsx')).toBeTruthy());
    await openXlsxSummary(chat);
    await openReaderFromSummary(chat);
    await waitFor(() => expect(chat.getByTestId('office:workbook-cell:0:0')).toBeTruthy());
    expect(chat.getAllByTestId('office:workbook-reader')).toHaveLength(1);
    // 阅读器内下载走原件接口，文件名/MIME 与清单一致。
    await fireEvent.press(chat.getByTestId('office:workbook-reader:more'));
    await fireEvent.press(chat.getByTestId('office:workbook-reader:menu-download'));
    await waitFor(() =>
      expect(server.source.download).toHaveBeenCalledWith('task_1', 'f_xlsx', '费用台账.xlsx', XLSX_MIME)
    );
    // 另存：关闭阅读器回到卡片另存面板，再由原接口保存。
    await fireEvent.press(chat.getByTestId('office:workbook-reader:back'));
    await waitFor(() => expect(chat.queryByTestId('office:workbook-reader')).toBeNull());
    await fireEvent.press(chat.getByTestId('office:save:f_xlsx'));
    await waitFor(() => expect(chat.getByTestId('office:save-directory')).toBeTruthy());
    await fireEvent.press(chat.getByTestId('office:conflict-save'));
    await waitFor(() =>
      expect(server.source.saveToWorkspace).toHaveBeenCalledWith('task_1', 'f_xlsx', {
        directory: '.',
        name: '费用台账.xlsx',
      })
    );
    await chat.unmount();

    // 任务中心
    const server2 = makeWorkbookSource();
    (server2.source.listForTask as jest.Mock).mockResolvedValue(delivery);
    const taskSource = {
      listActive: jest.fn().mockResolvedValue([]),
      listDone: jest.fn().mockResolvedValue([
        {
          id: 'task_1',
          title: '制作费用台账',
          agent: 'executor',
          badge: 'EX',
          status: '结果已回传',
          taskType: 'office.file.generate',
        },
      ]),
      cancel: jest.fn(),
      subscribeResults: jest.fn(async () => undefined),
    };
    const tasks = await render(
      wrap(<TasksScreen taskSource={taskSource} approvalSource={undefined} officeSource={server2.source} />)
    );
    await waitFor(() => expect(tasks.getByTestId('tasks:completed-task')).toBeTruthy());
    await fireEvent.press(tasks.getByTestId('tasks:completed-task'));
    await waitFor(() => expect(tasks.getByTestId('office:preview:f_xlsx')).toBeTruthy());
    await openXlsxSummary(tasks);
    await openReaderFromSummary(tasks);
    await waitFor(() => expect(tasks.getByTestId('office:workbook-cell:0:0')).toBeTruthy());
    expect(server2.calls.length).toBeGreaterThan(0);
    // 阅读器内另存：request.onRequestSave 关闭阅读器并回到卡片另存面板。
    await fireEvent.press(tasks.getByTestId('office:workbook-reader:more'));
    await fireEvent.press(tasks.getByTestId('office:workbook-reader:menu-save'));
    await waitFor(() => expect(tasks.queryByTestId('office:workbook-reader')).toBeNull());
    await waitFor(() => expect(tasks.getByTestId('office:save-directory')).toBeTruthy());
  });
});

describe('阅读器网格、详情与数据保真', () => {
  it('费用台账：表头第 1 行、数据从第 2 行、行号对齐、合计只显示一次并标注 op', async () => {
    const server = makeWorkbookSource();
    const { utils } = await renderReader(server.source);
    await waitFor(() => expect(utils.getByTestId('office:workbook-cell-text:0:0').props.children).toContain('2026-12-01'));
    // 表头第 1 行（列字母+标题），数据行号 2 起。
    expect(utils.getByTestId('office:workbook-header:0').props.accessibilityLabel).toContain('列 A 日期');
    expect(utils.getByTestId('office:workbook-rownum:0').props.children).toBeDefined();
    expect(utils.getByText('2')).toBeTruthy();
    expect(utils.getByTestId('office:workbook-cell-text:0:3').props.children).toContain('¥1,250.50');
    expect(utils.getByTestId('office:workbook-cell-text:0:4').props.children).toContain('25.0%');
    // 合计行在末尾只出现一次；显示 op 与服务端缓存文本。
    expect(utils.getAllByTestId('office:workbook-totals-row')).toHaveLength(1);
    await waitFor(() =>
      expect(utils.getByTestId('office:workbook-total-text:3').props.children).toContain('¥4,580.24')
    );
    expect(utils.getByTestId('office:workbook-total:3').props.accessibilityLabel).toContain('SUM');
    expect(utils.getByTestId('office:workbook-total-text:4').props.children).toContain('11.45%');
    expect(utils.getByTestId('office:workbook-total:4').props.accessibilityLabel).toContain('AVERAGE');
    // autoFilter 仅说明原件能力，不显示可操作筛选按钮。
    expect(utils.getByTestId('office:workbook-reader:autofilter-note').props.children).toContain('只读');
    expect(utils.queryAllByLabelText(/筛选/)).toHaveLength(0); // 仅文本说明，无可点击筛选控件
  });

  it('选中单元格显示地址/类型/可复制文本；0/false/null/空串/前导零/_x0041_/公式样文本/#DIV/0! 分别处理', async () => {
    const typesSheet = makeTableSheet(
      '类型测试',
      [
        { title: '文本', type: 'text' },
        { title: '金额', type: 'money' },
        { title: '百分比', type: 'percent' },
        { title: '日期', type: 'date' },
        { title: '布尔', type: 'boolean' },
        { title: '空白', type: 'text' },
        { title: '错误', type: 'text' },
        { title: '长文', type: 'text' },
        { title: '编号', type: 'text' },
      ],
      [
        [
          { type: 'text', value: '', text: '' },
          { type: 'money', value: 1.005, text: '¥1.01' },
          { type: 'percent', value: 0.125, text: '12.5%' },
          { type: 'date', value: '2026-12-01', text: '2026-12-01' },
          { type: 'boolean', value: true, text: 'TRUE' },
          null,
          { type: 'error', value: '#DIV/0!', text: '#DIV/0!' },
          { type: 'text', value: '长文本'.repeat(120), text: '长文本'.repeat(120) },
          { type: 'text', value: '00123', text: '00123' },
        ],
        [
          { type: 'number', value: 0, text: '0' },
          { type: 'money', value: 0, text: '¥0.00' },
          { type: 'percent', value: 0, text: '0.0%' },
          { type: 'date', value: '1900-01-01', text: '1900-01-01' },
          { type: 'boolean', value: false, text: 'FALSE' },
          null,
          { type: 'text', value: '_x0041_', text: '_x0041_' },
          { type: 'text', value: '=SUM(A1:A2)', text: '=SUM(A1:A2)' },
          { type: 'text', value: '<img src=x onerror=alert(1)>', text: '<img src=x onerror=alert(1)>' },
        ],
      ],
      { titleTruncatedCol: 7 }
    );
    const server = makeWorkbookSource({ sheets: [typesSheet], cap: capability() });
    const { utils, colors } = await renderReader(server.source);
    await waitFor(() => expect(utils.getByTestId('office:workbook-cell-text:0:1').props.children).toContain('¥1.01'));

    const select = async (row: number, col: number) => {
      // 目标列可能因虚拟化不在当前视口，先横向滚动到该列。
      if (col >= 7) {
        await fireEvent.scroll(utils.getByTestId('office:workbook-grid-horizontal'), {
          nativeEvent: { contentOffset: { x: 54 + 6 * 116, y: 0 } },
        });
        await waitFor(() => expect(utils.getByTestId(`office:workbook-cell:${row}:${col}`)).toBeTruthy());
      } else if (col <= 1) {
        await fireEvent.scroll(utils.getByTestId('office:workbook-grid-horizontal'), {
          nativeEvent: { contentOffset: { x: 0, y: 0 } },
        });
        await waitFor(() => expect(utils.getByTestId(`office:workbook-cell:${row}:${col}`)).toBeTruthy());
      }
      await fireEvent.press(utils.getByTestId(`office:workbook-cell:${row}:${col}`));
      await waitFor(() => expect(utils.getByTestId('office:workbook-reader:detail')).toBeTruthy());
    };
    // 金额 1.005 保留原值、显示按服务端格式；地址 B2。
    await select(0, 1);
    expect(utils.getByTestId('office:workbook-reader:detail-address').props.children).toBe('B2');
    expect(utils.getByTestId('office:workbook-reader:detail-type').props.children).toContain('money');
    expect(utils.getByTestId('office:workbook-reader:detail-text').props.children).toBe('¥1.01');
    expect(utils.getByTestId('office:workbook-reader:detail-value').props.children).toContain('1.005');

    // 百分比 / 日期 / 布尔（true/false）按服务端 text 显示。
    await select(0, 2);
    expect(utils.getByTestId('office:workbook-reader:detail-text').props.children).toBe('12.5%');
    await select(0, 3);
    expect(utils.getByTestId('office:workbook-reader:detail-address').props.children).toBe('D2');
    expect(utils.getByTestId('office:workbook-reader:detail-text').props.children).toBe('2026-12-01');
    await select(0, 4);
    expect(utils.getByTestId('office:workbook-reader:detail-text').props.children).toBe('TRUE');
    await select(1, 4);
    expect(utils.getByTestId('office:workbook-reader:detail-text').props.children).toBe('FALSE');
    expect(utils.getByTestId('office:workbook-reader:detail-value').props.children).toContain('false');

    // 空白 null：与 0 / false / 空串严格区分。
    await select(0, 5);
    expect(utils.getByTestId('office:workbook-reader:detail-type').props.children).toContain('blank');
    expect(utils.getByTestId('office:workbook-reader:detail-text').props.children).toBe('');
    expect(utils.getByTestId('office:workbook-reader:detail-value').props.children).toContain('null');
    expect(utils.queryByTestId('office:workbook-reader:copy')).toBeNull();
    await select(1, 0);
    expect(utils.getByTestId('office:workbook-reader:detail-type').props.children).toContain('number');
    expect(utils.getByTestId('office:workbook-reader:detail-text').props.children).toBe('0');
    await select(0, 0);
    expect(utils.getByTestId('office:workbook-reader:detail-type').props.children).toContain('text');
    expect(utils.getByTestId('office:workbook-reader:detail-text').props.children).toBe('');
    expect(utils.getByTestId('office:workbook-reader:detail-value').props.children).toContain('""');

    // 缓存错误 #DIV/0!、前导零、_x0041_、公式样文本原样展示（不执行公式）。
    await select(0, 6);
    expect(utils.getByTestId('office:workbook-reader:detail-type').props.children).toContain('error');
    expect(utils.getByTestId('office:workbook-reader:detail-text').props.children).toBe('#DIV/0!');
    await select(0, 8);
    expect(utils.getByTestId('office:workbook-reader:detail-text').props.children).toBe('00123');
    await select(1, 6);
    expect(utils.getByTestId('office:workbook-reader:detail-text').props.children).toBe('_x0041_');
    await select(1, 7);
    expect(utils.getByTestId('office:workbook-reader:detail-text').props.children).toBe('=SUM(A1:A2)');
    expect(utils.getByTestId('office:workbook-reader:detail-value').props.children).toContain('=SUM(A1:A2)');
    // HTML 注入只作为纯文本渲染，不执行/不解析为元素。
    await select(1, 8);
    expect(utils.getByTestId('office:workbook-reader:detail-text').props.children).toBe(
      '<img src=x onerror=alert(1)>'
    );

    // 列标题已截断：表头与详情明确提示并提供下载原件。
    expect(utils.getByTestId('office:workbook-reader:title-truncated')).toBeTruthy();
    await select(0, 7);
    expect(utils.getByTestId('office:workbook-reader:detail-title-truncated')).toBeTruthy();
    expect(utils.getByTestId('office:workbook-reader:detail-download')).toBeTruthy();
    // 长文详情在可滚动区域展示。
    expect(utils.getByTestId('office:workbook-reader:detail-text').props.children.length).toBeGreaterThan(100);

    // 复制走文本复制接口；只复制服务端 text。
    const writeText = jest.fn().mockResolvedValue(undefined);
    const originalNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { clipboard: { writeText } },
    });
    try {
      await select(0, 1);
      await fireEvent.press(utils.getByTestId('office:workbook-reader:copy'));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith('¥1.01'));
      await waitFor(() => expect(utils.getByTestId('office:workbook-reader:copy-notice')).toBeTruthy());
    } finally {
      if (originalNav) Object.defineProperty(globalThis, 'navigator', originalNav);
      else delete (globalThis as { navigator?: unknown }).navigator;
    }
    expect(colors.ink).toBeTruthy();
  });

  it('truncated 单元格（服务端截断标记）提示已截断并可下载原件，不宣称全文', async () => {
    const truncatedSheet = makeTableSheet(
      '截断表',
      [
        { title: '长文', type: 'text' },
        { title: '同列', type: 'number' },
      ],
      [
        [
          { type: 'text', value: '很长的前缀文本', text: '很长的前缀文本', truncated: true },
          { type: 'number', value: 1, text: '1' },
        ],
      ]
    );
    const server = makeWorkbookSource({ sheets: [truncatedSheet] });
    const onDownload = jest.fn();
    const { utils } = await renderReader(server.source, { onDownload });
    await waitFor(() => expect(utils.getByTestId('office:workbook-cell-text:0:0').props.children).toBe('很长的前缀文本…'));
    await fireEvent.press(utils.getByTestId('office:workbook-cell:0:0'));
    await waitFor(() => expect(utils.getByTestId('office:workbook-reader:detail-truncated')).toBeTruthy());
    expect(utils.getByTestId('office:workbook-reader:detail-truncated').props.children).toContain('已截断');
    await fireEvent.press(utils.getByTestId('office:workbook-reader:detail-download'));
    await waitFor(() => expect(onDownload).toHaveBeenCalledTimes(1));
  });

  it('多工作表标签高亮当前表、按表记住滚动位置、切表请求对应 sheetIndex；单表不渲染标签', async () => {
    const server = makeWorkbookSource({
      sheets: [makeBigSheet('表一', 200, 24, 'S0_'), makeBigSheet('表二', 120, 24, 'S1_')],
    });
    const { utils, colors } = await renderReader(server.source);
    await waitFor(() => expect(utils.getByTestId('office:workbook-cell:0:0')).toBeTruthy());
    expect(utils.getByTestId('office:workbook-reader:sheet-tabs')).toBeTruthy();
    const tab0 = utils.getByTestId('office:workbook-reader:sheet-tab:0');
    const tab1 = utils.getByTestId('office:workbook-reader:sheet-tab:1');
    expect(tab0.props.accessibilityState).toMatchObject({ selected: true });
    expect(tab1.props.accessibilityState).toMatchObject({ selected: false });
    expect(StyleSheet.flatten(tab0.props.style).backgroundColor).toBe(colors.ink);

    // 表 0 横向滚动到远端列（col18）与纵向行（row60）：请求只针对表 0。
    await fireEvent.scroll(utils.getByTestId('office:workbook-grid-horizontal'), {
      nativeEvent: { contentOffset: { x: 54 + 18 * 116, y: 0 } },
    });
    await waitFor(() => expect(utils.getByTestId('office:workbook-cell:0:18')).toBeTruthy());
    await fireEvent.scroll(utils.getByTestId('office:workbook-grid-vertical'), {
      nativeEvent: { contentOffset: { x: 54 + 18 * 116, y: 60 * 34 } },
    });
    await waitFor(() => expect(utils.getByTestId('office:workbook-cell-text:60:18').props.children).toBe('S0_R60C18'));
    expect(server.calls.every((call) => call.sheetIndex === 0)).toBe(true);

    // 切到表 1：请求切到 sheetIndex=1，显示表 1 数据且标签高亮切换。
    await fireEvent.press(tab1);
    await waitFor(() => expect(server.calls.some((call) => call.sheetIndex === 1)).toBe(true));
    await waitFor(() => expect(utils.getByTestId('office:workbook-cell-text:0:0').props.children).toBe('S1_R0C0'));
    expect(utils.getByTestId('office:workbook-reader:sheet-tab:1').props.accessibilityState).toMatchObject({
      selected: true,
    });
    expect(StyleSheet.flatten(utils.getByTestId('office:workbook-reader:sheet-tab:1').props.style).backgroundColor).toBe(
      colors.ink
    );
    // 表 1 记住自己的滚动位置（滚动到第 40 行附近）。
    await fireEvent.scroll(utils.getByTestId('office:workbook-grid-vertical'), {
      nativeEvent: { contentOffset: { x: 0, y: 40 * 34 } },
    });
    await waitFor(() => expect(utils.getByTestId('office:workbook-cell-text:40:0').props.children).toBe('S1_R40C0'));

    // 切回表 0：恢复表 0 的滚动位置（col18 / row60 可见）。
    await fireEvent.press(utils.getByTestId('office:workbook-reader:sheet-tab:0'));
    await waitFor(() => expect(utils.getByTestId('office:workbook-cell-text:60:18').props.children).toBe('S0_R60C18'));
    expect(utils.queryByTestId('office:workbook-cell:0:0')).toBeNull();

    // 单表隐藏多余标签。
    const single = makeWorkbookSource({ sheets: [makeBigSheet('唯一表', 20, 4)] });
    const singleReader = await renderReader(single.source);
    await waitFor(() => expect(singleReader.utils.getByTestId('office:workbook-cell:0:0')).toBeTruthy());
    expect(singleReader.utils.queryByTestId('office:workbook-reader:sheet-tabs')).toBeNull();
  });

  it('空表显示表头与空状态；不存在的加载占位不伪装为空值', async () => {
    const emptySheet = makeTableSheet(
      '空表',
      [
        { title: '名称', type: 'text' },
        { title: '数值', type: 'number' },
      ],
      []
    );
    const server = makeWorkbookSource({ sheets: [emptySheet] });
    const gate = deferred<V9OfficeWorkbookWindowView>();
    const { utils } = await renderReader(server.source);
    await waitFor(() => expect(utils.getByTestId('office:workbook-reader:empty')).toBeTruthy());
    expect(utils.getByTestId('office:workbook-header:0').props.accessibilityLabel).toContain('列 A 名称');
    expect(utils.getByTestId('office:workbook-header:1').props.accessibilityLabel).toContain('列 B 数值');
    expect(utils.getByTestId('office:workbook-reader:empty').props.children).toBe('该工作表暂无数据行');
    expect(server.calls).toHaveLength(0);
    expect(gate).toBeTruthy();
  });

  it('加载占位与真实空白/空串不同：加载中显示占位，完成后真实空白为空', async () => {
    const sheet = makeTableSheet(
      '表',
      [{ title: '值', type: 'text' }],
      [[null]]
    );
    const server = makeWorkbookSource({ sheets: [sheet] });
    const gate = deferred<V9OfficeWorkbookWindowView>();
    server.setHandler(async (params) => {
      const built = server.buildWindow(params);
      return gate.promise.then(() => built);
    });
    const { utils } = await renderReader(server.source);
    await waitFor(() => expect(utils.getByTestId('office:workbook-cell-loading:0:0')).toBeTruthy());
    expect(utils.getByTestId('office:workbook-cell-loading:0:0').props.children).toBe('…');
    gate.resolve({} as V9OfficeWorkbookWindowView);
    await waitFor(() => expect(utils.getByTestId('office:workbook-cell:0:0')).toBeTruthy());
    await waitFor(() => expect(utils.queryByTestId('office:workbook-cell-loading:0:0')).toBeNull());
    expect(utils.queryByTestId('office:workbook-cell-text:0:0')).toBeNull();
  });
});

describe('虚拟化、滚动与规模模拟', () => {
  it('10000×10 模拟大表：不创建全量单元格组件；纵向滚动到远处只请求对应窗口', async () => {
    const defs: MockSheetDef[] = [
      {
        name: '大表',
        rowCount: 10000,
        columnCount: 10,
        columns: Array.from({ length: 10 }, (_, col) => ({ title: `列${col + 1}`, type: 'text' })),
        freezeHeader: true,
        autoFilter: false,
        hasTotals: false,
        cell: (row, col) => ({
          type: 'text',
          value: `R${row}C${col}`,
          text: `R${row}C${col}`,
        }),
      },
    ];
    const server = makeWorkbookSource({ sheets: defs });
    const { utils } = await renderReader(server.source);
    await waitFor(() => expect(utils.getByTestId('office:workbook-cell:0:0')).toBeTruthy());
    // 组件数量受视口限制，远小于 10000×10=100000。
    const renderedCells = utils.queryAllByTestId(/^office:workbook-cell:\d+:\d+$/);
    expect(renderedCells.length).toBeGreaterThan(0);
    expect(renderedCells.length).toBeLessThan(400);
    expect(utils.queryByTestId('office:workbook-cell:9999:9')).toBeNull();

    // 纵向滚到远处行（约 8000），只请求对应窗口，不下载之前所有行。
    const callsBeforeScroll = server.calls.length;
    const y = 8000 * 34;
    await fireEvent.scroll(utils.getByTestId('office:workbook-grid-vertical'), {
      nativeEvent: { contentOffset: { x: 0, y } },
    });
    await waitFor(() =>
      expect(server.calls.some((call) => call.rowOffset >= 7990 && call.rowOffset <= 8050)).toBe(true)
    );
    await waitFor(() => expect(utils.getByTestId('office:workbook-cell-text:8005:0')).toBeTruthy());
    expect(utils.getByTestId('office:workbook-cell-text:8005:0').props.children).toBe('R8005C0');
    expect(utils.getByText('8007')).toBeTruthy();
    const afterScrollCalls = server.calls.slice(callsBeforeScroll);
    expect(afterScrollCalls.length).toBeLessThanOrEqual(3);
    expect(afterScrollCalls.some((call) => call.rowOffset < 7000)).toBe(false);
  });

  it('1000×64 宽表：横向滚动到远端列显示 BL 表头与对应列数据，不串列', async () => {
    const defs: MockSheetDef[] = [
      {
        name: '宽表',
        rowCount: 1000,
        columnCount: 64,
        columns: Array.from({ length: 64 }, (_, col) => ({
          title: `列${col + 1}`,
          type: 'text',
        })),
        freezeHeader: true,
        autoFilter: false,
        hasTotals: false,
        cell: (row, col) => ({
          type: 'text',
          value: `R${row}C${col}`,
          text: `R${row}C${col}`,
        }),
      },
    ];
    const server = makeWorkbookSource({ sheets: defs });
    const { utils } = await renderReader(server.source);
    await waitFor(() => expect(utils.getByTestId('office:workbook-cell:0:0')).toBeTruthy());
    const callsBeforeScroll = server.calls.length;
    const x = 54 + 60 * 116;
    await fireEvent.scroll(utils.getByTestId('office:workbook-grid-horizontal'), {
      nativeEvent: { contentOffset: { x, y: 0 } },
    });
    await waitFor(() => expect(utils.getByTestId('office:workbook-header:63')).toBeTruthy());
    expect(utils.getByTestId('office:workbook-header:63').props.accessibilityLabel).toContain('列 BL');
    await waitFor(() => expect(utils.getByTestId('office:workbook-cell-text:0:63')).toBeTruthy());
    expect(utils.getByTestId('office:workbook-cell-text:0:63').props.children).toBe('R0C63');
    const afterScrollCalls = server.calls.slice(callsBeforeScroll);
    expect(afterScrollCalls.some((call) => call.colOffset === 48 || call.colOffset === 60)).toBe(true);
    // 横向滚到远端后才请求对应远端列块，不会回拉所有之前的列。
    expect(afterScrollCalls.every((call) => call.colOffset >= 36)).toBe(true);
    const renderedCells = utils.queryAllByTestId(/^office:workbook-cell:\d+:\d+$/);
    expect(renderedCells.length).toBeLessThan(400);
  });
});

describe('键盘、Esc 分层、主题与移动端适配', () => {
  it('Web 方向键/PageUp/PageDown/Home/End 移动选中并滚动；输入框不抢键；Esc 分层', async () => {
    const listeners = new Map<string, Set<(event: unknown) => void>>();
    const fakeWindow = {
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        const set = listeners.get(type) ?? new Set();
        set.add(fn);
        listeners.set(type, set);
      },
      removeEventListener: (type: string, fn: (event: unknown) => void) => {
        listeners.get(type)?.delete(fn);
      },
      scrollTo: jest.fn(),
    };
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    const originalOS = Object.getOwnPropertyDescriptor(Platform, 'OS');
    Object.defineProperty(globalThis, 'window', { configurable: true, value: fakeWindow });
    Object.defineProperty(Platform, 'OS', { configurable: true, value: 'web' });
    const dispatch = (key: string, target: Record<string, unknown> = { tagName: 'DIV' }) => {
      const event = { key, target, preventDefault: jest.fn() };
      for (const fn of listeners.get('keydown') ?? []) fn(event);
      return event;
    };
    try {
      const server = makeWorkbookSource();
      const { utils, onClose } = await renderReader(server.source);
      await waitFor(() => expect(utils.getByTestId('office:workbook-cell:0:0')).toBeTruthy());

      await act(async () => {
        dispatch('ArrowRight');
      });
      await waitFor(() => expect(utils.getByTestId('office:workbook-reader:detail-address').props.children).toBe('A2'));
      await act(async () => {
        dispatch('ArrowRight');
      });
      await waitFor(() => expect(utils.getByTestId('office:workbook-reader:detail-address').props.children).toBe('B2'));
      await act(async () => {
        dispatch('ArrowDown');
      });
      await waitFor(() => expect(utils.getByTestId('office:workbook-reader:detail-address').props.children).toBe('B3'));
      await act(async () => {
        dispatch('PageDown');
      });
      await waitFor(() => expect(utils.getByTestId('office:workbook-reader:detail-address').props.children).toBe('B9'));
      await act(async () => {
        dispatch('PageUp');
      });
      await waitFor(() => expect(utils.getByTestId('office:workbook-reader:detail-address').props.children).toBe('B2'));
      await act(async () => {
        dispatch('End');
      });
      await waitFor(() => expect(utils.getByTestId('office:workbook-reader:detail-address').props.children).toBe('F2'));
      await act(async () => {
        dispatch('Home');
      });
      await waitFor(() => expect(utils.getByTestId('office:workbook-reader:detail-address').props.children).toBe('A2'));

      // 输入框编辑时不抢方向键/Esc。
      await act(async () => {
        dispatch('ArrowRight', { tagName: 'INPUT' });
      });
      expect(utils.getByTestId('office:workbook-reader:detail-address').props.children).toBe('A2');

      // Esc 分层：单元格详情 → 菜单 → 关闭阅读器。
      dispatch('Escape');
      await waitFor(() => expect(utils.queryByTestId('office:workbook-reader:detail')).toBeNull());
      expect(utils.getByTestId('office:workbook-reader')).toBeTruthy();

      await fireEvent.press(utils.getByTestId('office:workbook-reader:more'));
      await waitFor(() => expect(utils.getByTestId('office:workbook-reader:menu')).toBeTruthy());
      await act(async () => {
        dispatch('Escape');
      });
      await waitFor(() => expect(utils.queryByTestId('office:workbook-reader:menu')).toBeNull());
      expect(onClose).not.toHaveBeenCalled();
      await act(async () => {
        dispatch('Escape');
      });
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      // 在替换全局 window 之前卸载，避免清理 effect 访问被恢复后的 window。
      await utils.unmount();
    } finally {
      if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
      else delete (globalThis as { window?: unknown }).window;
      if (originalOS) Object.defineProperty(Platform, 'OS', originalOS);
    }
  });

  it('深色主题使用主题色；窄屏（360）仍可操作且不创建全量组件', async () => {
    const server = makeWorkbookSource();
    const dark = await renderReader(server.source, { theme: 'dark' });
    await waitFor(() => expect(dark.utils.getByTestId('office:workbook-cell:0:0')).toBeTruthy());
    const darkColors = getV9Colors('dark');
    expect(StyleSheet.flatten(dark.utils.getByTestId('office:workbook-reader').props.style).backgroundColor).toBe(
      darkColors.bg
    );
    expect(dark.colors.ink).toBe(darkColors.ink);

    const originalWidth = Dimensions.get('window').width;
    try {
      await act(async () => {
        Dimensions.set({
          window: { width: 360, height: 720, scale: 2, fontScale: 1 },
          screen: { width: 360, height: 720, scale: 2, fontScale: 1 },
        });
      });
      await waitFor(() => expect(dark.utils.getByTestId('office:workbook-cell:0:0')).toBeTruthy());
      // 窄屏选中详情仍可打开、复制/关闭按钮可用。
      await fireEvent.press(dark.utils.getByTestId('office:workbook-cell:0:1'));
      await waitFor(() => expect(dark.utils.getByTestId('office:workbook-reader:detail')).toBeTruthy());
      expect(StyleSheet.flatten(dark.utils.getByTestId('office:workbook-reader:detail').props.style).maxHeight).toBe(160);
      expect(dark.utils.getByTestId('office:workbook-reader:detail-close')).toBeTruthy();
    } finally {
      await act(async () => {
        Dimensions.set({
          window: { width: originalWidth, height: 800, scale: 2, fontScale: 1 },
          screen: { width: originalWidth, height: 800, scale: 2, fontScale: 1 },
        });
      });
    }
  });

  it('打开阅读器不预取其他表；关闭后释放请求并恢复触发点焦点；10 次连续开关无泄漏', async () => {
    const trigger = { focus: jest.fn(), isConnected: true, tagName: 'BUTTON' };
    const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { activeElement: trigger },
    });
    try {
      const server = makeWorkbookSource();
      const { utils } = await renderCard(server.source);
      for (let round = 0; round < 10; round += 1) {
        await openXlsxSummary(utils);
        await openReaderFromSummary(utils);
        await waitFor(() => expect(utils.getByTestId('office:workbook-cell:0:0')).toBeTruthy());
        expect(server.fetchSheetWindow.mock.calls.every((call) => call[2].sheetIndex === 0)).toBe(true);
        await fireEvent.press(utils.getByTestId('office:workbook-reader:back'));
        await waitFor(() => expect(utils.queryByTestId('office:workbook-reader')).toBeNull());
        await fireEvent.press(utils.getByTestId('office:preview-scrim'));
        await waitFor(() => expect(utils.queryByTestId('office:preview-sheet')).toBeNull());
      }
      expect(trigger.focus).toHaveBeenCalledTimes(10);
      expect(server.source.preview).toHaveBeenCalledTimes(20);
    } finally {
      if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument);
      else delete (globalThis as { document?: unknown }).document;
    }
  });
});

describe('错误、过期刷新与网络安全降级', () => {
  it('409 version_stale：清空旧网格→自动刷新并重试一次；再次失败显示刷新按钮', async () => {
    let currentVersion = 'wb1_v1';
    const defs = ledgerSheets();
    // 用更大的行数触发远方窗口请求。
    defs[0] = {
      ...defs[0],
      rowCount: 300,
      cell: (row, col) => (defs[0].cell ? defs[0].cell(row % 8, col) : null),
    };
    const server2 = makeWorkbookSource({ sheets: defs });
    (server2.source.preview as jest.Mock).mockImplementation(async () => ({
      ...server2.previewView(),
      version: currentVersion,
    }));
    server2.setHandler(async (params) => {
      if (params.version !== currentVersion) {
        throw Object.assign(new Error('工作簿版本已过期'), {
          status: 409,
          code: 'office_workbook_version_stale',
          body: { currentVersion, suppliedVersion: params.version },
        });
      }
      if (params.rowOffset >= 100 && currentVersion === 'wb1_v1') {
        currentVersion = 'wb1_v2';
        throw Object.assign(new Error('工作簿版本已过期'), {
          status: 409,
          code: 'office_workbook_version_stale',
          body: { currentVersion, suppliedVersion: params.version },
        });
      }
      if (params.rowOffset >= 100 && params.version === 'wb1_v2') {
        currentVersion = 'wb1_v3';
        throw Object.assign(new Error('工作簿版本已过期'), {
          status: 409,
          code: 'office_workbook_version_stale',
          body: { currentVersion, suppliedVersion: params.version },
        });
      }
      if (params.version !== currentVersion) {
        throw Object.assign(new Error('工作簿版本已过期'), {
          status: 409,
          code: 'office_workbook_version_stale',
          body: { currentVersion, suppliedVersion: params.version },
        });
      }
      return server2.buildWindow(params);
    });
    const { utils } = await renderReader(server2.source);
    await waitFor(() => expect(utils.getByTestId('office:workbook-cell:0:0')).toBeTruthy());
    // 滚动到远处行触发 stale：自动刷新摘要一次后重试仍 stale → 清屏并显示刷新按钮。
    await fireEvent.scroll(utils.getByTestId('office:workbook-grid-vertical'), {
      nativeEvent: { contentOffset: { x: 0, y: 100 * 34 } },
    });
    await waitFor(() => expect(utils.queryByTestId('office:workbook-cell:0:0')).toBeNull(), {
      timeout: 3000,
    });
    await waitFor(() => expect(utils.getByTestId('office:workbook-reader:refresh')).toBeTruthy());
    expect(utils.getByTestId('office:workbook-reader:message').props.children).toContain('刷新');
    // 显式刷新后恢复可读。
    currentVersion = 'wb1_v4';
    await fireEvent.press(utils.getByTestId('office:workbook-reader:refresh'));
    await waitFor(() => expect(utils.getByTestId('office:workbook-cell:0:0')).toBeTruthy());
  });

  it('401/404：立即清屏，不展示下载/另存；网络错误保留现有内容并提供局部重试', async () => {
    const server = makeWorkbookSource({ sheets: [makeBigSheet('大表', 400, 12)] });
    const { utils } = await renderReader(server.source, { onDownload: jest.fn(), onRequestSave: jest.fn() });
    await waitFor(() => expect(utils.getByTestId('office:workbook-cell:0:0')).toBeTruthy());

    // 网络错误：保留已有区域内容、显示局部错误与重试横幅。
    server.setHandler(() => {
      throw new Error('网络断开');
    });
    await fireEvent.scroll(utils.getByTestId('office:workbook-grid-vertical'), {
      nativeEvent: { contentOffset: { x: 0, y: 100 * 34 } },
    });
    await waitFor(() => expect(utils.getByTestId('office:workbook-reader:partial-error')).toBeTruthy());
    // 滚回顶部旧内容仍合法可见。
    await fireEvent.scroll(utils.getByTestId('office:workbook-grid-vertical'), {
      nativeEvent: { contentOffset: { x: 0, y: 0 } },
    });
    await waitFor(() => expect(utils.getByTestId('office:workbook-cell-text:0:0').props.children).toBe('R0C0'));
    // 恢复服务后点「全部重试」。
    server.setHandler(null);
    await fireEvent.press(utils.getByTestId('office:workbook-reader:retry-errors'));
    await ticks(2);
    await waitFor(() => expect(utils.queryByTestId('office:workbook-reader:partial-error')).toBeNull());

    // 401：立即清屏并隐藏下载/另存入口。
    server.setHandler(() => {
      throw Object.assign(new Error('未授权'), { status: 401, code: 'unauthorized' });
    });
    await fireEvent.scroll(utils.getByTestId('office:workbook-grid-vertical'), {
      nativeEvent: { contentOffset: { x: 0, y: 250 * 34 } },
    });
    await waitFor(() => expect(utils.getByTestId('office:workbook-reader:fatal')).toBeTruthy());
    expect(utils.queryByTestId('office:workbook-cell:0:0')).toBeNull();
    expect(utils.queryByTestId('office:workbook-reader:more')).toBeNull();
    expect(utils.queryByTestId('office:workbook-reader:state-download')).toBeNull();
    expect(utils.queryByTestId('office:workbook-reader:state-back')).toBeTruthy();
    // 不可重试/刷新。
    expect(utils.queryByTestId('office:workbook-reader:retry')).toBeNull();
    expect(utils.queryByTestId('office:workbook-reader:refresh')).toBeNull();
  });

  it('摘要阶段 401 立即清屏；旧服务能力缺失不进入网格、不发窗口请求', async () => {
    const server = makeWorkbookSource();
    server.setPreviewError(Object.assign(new Error('未授权'), { status: 401, code: 'unauthorized' }));
    const { utils } = await renderReader(server.source);
    await waitFor(() => expect(utils.getByTestId('office:workbook-reader:fatal')).toBeTruthy());
    expect(server.calls).toHaveLength(0);
    expect(utils.queryByTestId('office:workbook-reader:state-download')).toBeNull();

    const noCapServer = makeWorkbookSource();
    const noCap = await renderReader(noCapServer.source, { capabilityOverride: null });
    await waitFor(() => expect(noCap.utils.getByTestId('office:workbook-reader:unsupported')).toBeTruthy());
    expect(noCapServer.source.preview).not.toHaveBeenCalled();
    expect(noCapServer.calls).toHaveLength(0);
  });
});
