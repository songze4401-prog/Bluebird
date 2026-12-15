/// <reference types="jest" />
/**
 * 阶段 6C3：XLSX 只读网格控制器确定性测试。
 *
 * 全部使用可控 Promise / 内存模拟工作簿服务（不启动服务端、不读真实文件）：
 *  - 真实矩形写入、每个列块独立追踪覆盖区间（请求 50 行仅返回 7 行，下一块从 7 开始）；
 *  - 10000×10 与 1000×64 模拟规模、远距离直接跳页、Z→AA→BL 列字母；
 *  - 并发上限（普通 2 / 低内存 1 且不预取）、同键合并、被取消传输结束前不归还槽；
 *  - 有界 LRU（6 块 3 MiB / 低内存 2 块 1 MiB）与大视口持续浏览不请求风暴；
 *  - 版本过期自动刷新最多一次、再失败要求显式刷新；
 *  - 401/403/404/撤销立即清屏；网络错误保留合法内容并可局部重试；
 *  - 切表乱序 A→B→A、连续开关 10 次、dispose 释放与迟到响应隔离。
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
} from '../../app/v9/backend/types';
import {
  OfficeWorkbookReaderController,
  WORKBOOK_CACHE_MAX_BYTES,
  WORKBOOK_CACHE_MAX_ENTRIES,
  WORKBOOK_DEFAULT_COL_LIMIT,
  WORKBOOK_DEFAULT_ROW_LIMIT,
  WORKBOOK_LOW_MEMORY_CACHE_BYTES,
  WORKBOOK_LOW_MEMORY_CACHE_ENTRIES,
  columnLetter,
  resolveWorkbookBlockLimits,
  utf8ByteLength,
  validateWorkbookSummary,
} from '../../app/v9/components/office/workbook-reader-controller';

const MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function capability(overrides: Partial<V9OfficeWorkbookCapabilities> = {}): V9OfficeWorkbookCapabilities {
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

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function ticks(count = 3): Promise<void> {
  for (let i = 0; i < count; i += 1) await tick();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface MockSheetDef {
  name: string;
  rowCount: number;
  columnCount: number;
  freezeHeader?: boolean;
  autoFilter?: boolean;
  hasTotals?: boolean;
  column?: (col: number) => V9OfficeWorkbookColumn;
  cell?: (row: number, col: number) => V9OfficeWorkbookCell | null;
  maxRowsForBlock?: (params: WindowParams) => number;
  total?: (col: number) => V9OfficeWorkbookTotal | null;
}

interface WindowParams {
  taskId?: string;
  fileId?: string;
  version: string;
  sheetIndex: number;
  rowOffset: number;
  rowLimit: number;
  colOffset: number;
  colLimit: number;
  signal?: AbortSignal;
}

type WindowHandler = (params: WindowParams) => Promise<V9OfficeWorkbookWindowView> | V9OfficeWorkbookWindowView;

function defaultColumn(_col: number): V9OfficeWorkbookColumn {
  return { title: `列${_col}`, type: 'text' };
}

function defaultCell(row: number, col: number): V9OfficeWorkbookCell {
  const text = `R${row}C${col}`;
  return { type: 'text', value: text, text };
}

function sheetSummary(def: MockSheetDef, index: number): V9OfficeWorkbookSheet {
  const columns = Array.from({ length: def.columnCount }, (_, col) =>
    def.column ? def.column(col) : defaultColumn(col)
  );
  return {
    sheetIndex: index,
    name: def.name,
    rowCount: def.rowCount,
    columnCount: def.columnCount,
    columns,
    freezeHeader: def.freezeHeader ?? true,
    autoFilter: def.autoFilter ?? false,
    hasTotals: def.hasTotals ?? false,
  };
}

function makeServer(
  sheets: MockSheetDef[],
  options: { version?: string; capability?: V9OfficeWorkbookCapabilities | null } = {}
) {
  let version = options.version ?? 'wb1_v1';
  const calls: WindowParams[] = [];
  let previewCalls = 0;
  let handler: WindowHandler | null = null;

  const buildWindow = (params: WindowParams): V9OfficeWorkbookWindowView => {
    const def = sheets[params.sheetIndex];
    if (!def) throw Object.assign(new Error('bad sheet'), { status: 400, code: 'office_workbook_query_invalid' });
    const windowColumns = Math.min(params.colLimit, Math.max(0, def.columnCount - params.colOffset));
    const maxTake = Math.min(params.rowLimit, Math.max(0, def.rowCount - params.rowOffset));
    const take =
      params.rowOffset >= def.rowCount
        ? 0
        : Math.min(maxTake, def.maxRowsForBlock ? def.maxRowsForBlock(params) : maxTake);
    const rows: (V9OfficeWorkbookCell | null)[][] = [];
    for (let r = 0; r < take; r += 1) {
      const row: (V9OfficeWorkbookCell | null)[] = [];
      for (let c = 0; c < windowColumns; c += 1) {
        const cell = def.cell
          ? def.cell(params.rowOffset + r, params.colOffset + c)
          : defaultCell(params.rowOffset + r, params.colOffset + c);
        row.push(cell);
      }
      rows.push(row);
    }
    const columns = Array.from({ length: windowColumns }, (_, offset) => {
      const col = params.colOffset + offset;
      return def.column ? def.column(col) : defaultColumn(col);
    });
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
    name: '台账.xlsx',
    format: 'xlsx',
    mime: MIME,
    sizeBytes: 4096,
    sizeLabel: '4 KB',
    kind: 'workbook',
    columns: [],
    rows: [],
    truncated: false,
    rowCount: 0,
    columnCount: 0,
    version,
    sheets: sheets.map((def, index) => sheetSummary(def, index)),
  });

  const source = {
    isEnabled: jest.fn().mockResolvedValue(false),
    formats: jest.fn().mockResolvedValue(['xlsx']),
    preview: jest.fn(async () => {
      previewCalls += 1;
      return previewView();
    }),
    fetchSheetWindow: jest.fn(async (_taskId: string, _fileId: string, params: WindowParams) => {
      const record: WindowParams = { ...params };
      calls.push(record);
      if (handler) return handler(params);
      return buildWindow(params);
    }),
    workbookPreviewCapabilities: jest.fn(async () => options.capability ?? capability()),
  } as unknown as V9OfficeSource;

  return {
    source,
    calls,
    windowCalls: () => (source.fetchSheetWindow as jest.Mock).mock.calls.length,
    previewCalls: () => previewCalls,
    getVersion: () => version,
    setVersion: (next: string) => {
      version = next;
    },
    setWindowHandler: (next: WindowHandler | null) => {
      handler = next;
    },
    buildWindow,
    previewView,
  };
}

function startController(
  source: V9OfficeSource,
  options: { capability?: V9OfficeWorkbookCapabilities | null; lowMemory?: boolean } = {}
) {
  const controller = new OfficeWorkbookReaderController({
    source,
    taskId: 't_office',
    fileId: 'f_xlsx',
    capability: options.capability === undefined ? capability() : options.capability,
    lowMemory: options.lowMemory,
  });
  controller.start();
  return controller;
}

describe('控制器纯规则：分块上限、列字母、字节估算与摘要校验', () => {
  it('默认块 50×12，能力与本地上限取较小值且乘积不超过 maxCells', () => {
    expect(resolveWorkbookBlockLimits(capability())).toEqual({
      rowLimit: WORKBOOK_DEFAULT_ROW_LIMIT,
      colLimit: WORKBOOK_DEFAULT_COL_LIMIT,
      maxRows: 100,
      maxColumns: 32,
      maxCells: 2000,
    });
    expect(
      resolveWorkbookBlockLimits(capability({ maxRows: 40, maxColumns: 20, maxCells: 300 }))
    ).toMatchObject({ rowLimit: 40, colLimit: 7 });
    expect(
      resolveWorkbookBlockLimits(capability({ maxRows: 100, maxColumns: 32, maxCells: 10 }))
    ).toMatchObject({ rowLimit: 10, colLimit: 1 });
    expect(
      resolveWorkbookBlockLimits(capability({ maxRows: 500, maxColumns: 500, maxCells: 99999 }))
    ).toMatchObject({ rowLimit: 50, colLimit: 12, maxRows: 100, maxColumns: 32, maxCells: 2000 });
  });

  it('列字母支持 Z→AA→BL；utf8 字节估算处理中文与 emoji', () => {
    expect(columnLetter(0)).toBe('A');
    expect(columnLetter(25)).toBe('Z');
    expect(columnLetter(26)).toBe('AA');
    expect(columnLetter(27)).toBe('AB');
    expect(columnLetter(51)).toBe('AZ');
    expect(columnLetter(52)).toBe('BA');
    expect(columnLetter(63)).toBe('BL');
    expect(utf8ByteLength('abc')).toBe(3);
    expect(utf8ByteLength('中文')).toBe(6);
    expect(utf8ByteLength('😀')).toBe(4);
  });

  it('摘要校验：kind/version/工作表/列/标志不合法时拒绝', () => {
    const base = makeServer([
      {
        name: '表1',
        rowCount: 2,
        columnCount: 2,
        hasTotals: true,
        total: (col) =>
          col === 0 ? { op: 'SUM', type: 'number', value: 3, text: '3' } : null,
      },
    ]);
    const valid = base.previewView();
    expect(validateWorkbookSummary(valid)).not.toBeNull();
    expect(validateWorkbookSummary({ ...valid, kind: 'text' })).toBeNull();
    expect(validateWorkbookSummary({ ...valid, version: '' })).toBeNull();
    expect(validateWorkbookSummary({ ...valid, version: 'has space' })).toBeNull();
    expect(validateWorkbookSummary({ ...valid, sheets: [] })).toBeNull();
    expect(
      validateWorkbookSummary({
        ...valid,
        sheets: [{ ...valid.sheets![0], sheetIndex: 3 }],
      })
    ).toBeNull();
    expect(
      validateWorkbookSummary({
        ...valid,
        sheets: [{ ...valid.sheets![0], columns: [{ title: 'x', type: 'text' }] }],
      })
    ).toBeNull();
    expect(
      validateWorkbookSummary({
        ...valid,
        sheets: [{ ...valid.sheets![0], hasTotals: true, rowCount: 0 }],
      })
    ).toBeNull();
  });
});

describe('每次进入重新取摘要、视口按需读取与首屏无预取', () => {
  it('start 只 GET preview；未设置视口不发窗口请求；第二次进入重新取摘要', async () => {
    const server = makeServer([{ name: '费用明细', rowCount: 8, columnCount: 4, hasTotals: true }]);
    const c1 = startController(server.source);
    await ticks();
    expect(server.previewCalls()).toBe(1);
    expect(server.windowCalls()).toBe(0);
    expect(c1.getSnapshot()).toMatchObject({
      phase: 'ready',
      version: 'wb1_v1',
      sheetIndex: 0,
      rowCount: 8,
      columnCount: 4,
      hasTotals: true,
    });

    c1.setViewport({ rowStart: 0, rowEnd: 4, colStart: 0, colEnd: 4, includeTotals: false });
    await ticks();
    expect(server.windowCalls()).toBe(1);
    expect(server.calls[0]).toMatchObject({
      version: 'wb1_v1',
      sheetIndex: 0,
      rowOffset: 0,
      rowLimit: 8,
      colOffset: 0,
      colLimit: 4,
    });
    expect(c1.getCell(0, 0)).toEqual({
      status: 'ok',
      cell: { type: 'text', value: 'R0C0', text: 'R0C0' },
    });

    const c2 = startController(server.source);
    await ticks();
    expect(server.previewCalls()).toBe(2);
    c1.dispose();
    c2.dispose();
  });

  it('能力缺失/不可用或客户端无窗口方法时不发任何请求', async () => {
    const server = makeServer([{ name: '表1', rowCount: 2, columnCount: 1 }]);
    const noCap = startController(server.source, { capability: null });
    await ticks();
    expect(noCap.getSnapshot().phase).toBe('unsupported');
    expect(server.previewCalls()).toBe(0);
    expect(server.windowCalls()).toBe(0);

    const unusable = startController(server.source, {
      capability: capability({ available: false, usable: false }),
    });
    await ticks();
    expect(unusable.getSnapshot().phase).toBe('unsupported');
    expect(server.windowCalls()).toBe(0);

    const oldSource = {
      preview: jest.fn(),
      fetchSheetWindow: undefined,
    } as unknown as V9OfficeSource;
    const old = new OfficeWorkbookReaderController({
      source: oldSource,
      taskId: 't',
      fileId: 'f',
      capability: capability(),
    });
    old.start();
    await ticks();
    expect(old.getSnapshot().phase).toBe('unsupported');
    expect(oldSource.preview).not.toHaveBeenCalled();
  });

  it('预览返回非 workbook/畸形摘要按可重试错误处理，不进入网格', async () => {
    const server = makeServer([{ name: '表1', rowCount: 2, columnCount: 1 }]);
    (server.source.preview as jest.Mock).mockResolvedValueOnce({
      ...server.previewView(),
      kind: 'text',
    });
    const controller = startController(server.source);
    await ticks();
    expect(controller.getSnapshot().phase).toBe('error');
    expect(controller.getSnapshot().canRetry).toBe(true);
    expect(controller.getSnapshot().code).toBe('office_workbook_invalid_response');
    expect(server.windowCalls()).toBe(0);
    controller.dispose();
  });
});

describe('真实矩形写入、独立列块覆盖与规模模拟', () => {
  it('请求 50 行只返回 7 行时下一块从 7 开始；相邻列块返回 50 行，不漏行不错列', async () => {
    const server = makeServer([
      {
        name: '截断表',
        rowCount: 80,
        columnCount: 24,
        maxRowsForBlock: (params) => (params.colOffset === 0 ? 7 : 50),
      },
    ]);
    const controller = startController(server.source);
    await ticks();
    controller.setViewport({ rowStart: 0, rowEnd: 50, colStart: 0, colEnd: 24, includeTotals: false });
    await ticks(6);

    const leftCalls = server.calls.filter((call) => call.colOffset === 0);
    const rightCalls = server.calls.filter((call) => call.colOffset === 12);
    const visibleLeft = leftCalls.filter((call) => call.rowOffset < 50);
    const prefetchCalls = leftCalls.filter((call) => call.rowOffset === 50);
    expect(visibleLeft.map((call) => call.rowOffset)).toEqual([0, 7, 14, 21, 28, 35, 42, 49]);
    expect(visibleLeft.every((call) => call.rowLimit === Math.min(50, 80 - call.rowOffset))).toBe(true);
    // 视口已覆盖 8 个受保护块（超过普通缓存上限 6），不再额外预取以免被淘汰后反复重发。
    expect(prefetchCalls).toHaveLength(0);
    expect(rightCalls).toHaveLength(1);
    expect(rightCalls[0]).toMatchObject({ rowOffset: 0, rowLimit: 50, colOffset: 12, colLimit: 12 });
    expect(visibleLeft.some((call) => call.rowOffset === 50)).toBe(false);

    // 左列块按 7 行一段覆盖到 50 行，右列块一次覆盖 50 行；逐点核对值不串列。
    for (const row of [0, 6, 7, 13, 14, 34, 49]) {
      for (const col of [0, 5, 11, 12, 17, 23]) {
        const lookup = controller.getCell(row, col);
        expect(lookup).toEqual({
          status: 'ok',
          cell: { type: 'text', value: `R${row}C${col}`, text: `R${row}C${col}` },
        });
      }
    }
    // 第 56 行不在已返回的真实矩形内，保持未加载占位而不是伪装成空值。
    expect(controller.getCell(56, 0)).toEqual({ status: 'loading' });
    controller.dispose();
  });

  it('10000×10：直接跳远处行 9000 只请求该窗口，无需下载之前所有行', async () => {
    const server = makeServer([{ name: '大表', rowCount: 10000, columnCount: 10 }]);
    const controller = startController(server.source);
    await ticks();
    controller.setViewport({ rowStart: 9000, rowEnd: 9010, colStart: 0, colEnd: 10, includeTotals: false });
    await ticks();
    const visible = server.calls.filter((call) => call.rowOffset === 9000);
    expect(visible).toHaveLength(1);
    expect(visible[0]).toMatchObject({
      rowOffset: 9000,
      rowLimit: 50,
      colOffset: 0,
      colLimit: 10,
    });
    // 普通模式只允许多预取一块紧随视口末尾的边界（9050），不会加载 9000 之前的行。
    expect(server.calls.every((call) => call.rowOffset === 9000 || call.rowOffset === 9050)).toBe(true);
    expect(server.calls.length).toBeLessThanOrEqual(2);
    expect(controller.getCell(9000, 0)).toEqual({
      status: 'ok',
      cell: { type: 'text', value: 'R9000C0', text: 'R9000C0' },
    });
    expect(controller.getCell(9049, 9)).toMatchObject({ status: 'ok' });
    expect(controller.getCell(8999, 0)).toEqual({ status: 'loading' });
    controller.dispose();
  });

  it('1000×64：远列块返回不同宽度（12 与 4），列字母到 BL 且不错列', async () => {
    const server = makeServer([{ name: '宽表', rowCount: 1000, columnCount: 64 }]);
    const controller = startController(server.source);
    await ticks();
    controller.setViewport({ rowStart: 0, rowEnd: 5, colStart: 52, colEnd: 64, includeTotals: false });
    await ticks();
    const first = server.calls.find((call) => call.colOffset === 48 && call.rowOffset === 0)!;
    const second = server.calls.find((call) => call.colOffset === 60 && call.rowOffset === 0)!;
    expect(first).toMatchObject({ rowOffset: 0, rowLimit: 50, colLimit: 12 });
    expect(second).toMatchObject({ rowOffset: 0, rowLimit: 50, colLimit: 4 });
    // 只允许对首个视口列块预取紧随视口末尾的一块（rowOffset=50）。
    expect(
      server.calls.filter((call) => call.rowOffset === 50 && call.colOffset === 48)
    ).toHaveLength(1);
    expect(server.calls.length).toBe(3);
    expect(columnLetter(63)).toBe('BL');
    expect(controller.getCell(0, 48)).toEqual({
      status: 'ok',
      cell: { type: 'text', value: 'R0C48', text: 'R0C48' },
    });
    expect(controller.getCell(0, 63)).toEqual({
      status: 'ok',
      cell: { type: 'text', value: 'R0C63', text: 'R0C63' },
    });
    expect(controller.getCell(0, 47)).toEqual({ status: 'loading' });
    controller.dispose();
  });

  it('合计行可见才读取整表 totals（rowOffset=rowCount、0 行），只返回一次且保留错误缓存', async () => {
    const server = makeServer([
      {
        name: '汇总表',
        rowCount: 4,
        columnCount: 3,
        hasTotals: true,
        cell: (row, col) => {
          if (row === 0 && col === 0) return { type: 'number', value: 0, text: '0' };
          if (row === 0 && col === 1) return { type: 'boolean', value: false, text: 'FALSE' };
          if (row === 0 && col === 2) return null;
          if (row === 1 && col === 0) return { type: 'text', value: '', text: '' };
          if (row === 1 && col === 1) return { type: 'text', value: '00123', text: '00123' };
          if (row === 1 && col === 2) return { type: 'text', value: '_x0041_', text: '_x0041_' };
          return defaultCell(row, col);
        },
        total: (col) => {
          if (col === 0) return { op: 'SUM', type: 'number', value: 0, text: '0' };
          if (col === 1) return { op: 'AVERAGE', type: 'error', value: '#DIV/0!', text: '#DIV/0!' };
          return null;
        },
      },
    ]);
    const controller = startController(server.source);
    await ticks();
    // 仅合计行可见（数据视口为空）：按 rowOffset=rowCount 读取 totals（0 行 + totals）。
    controller.setViewport({ rowStart: 4, rowEnd: 4, colStart: 0, colEnd: 3, includeTotals: true });
    await ticks();
    const totalsCall = server.calls.find((call) => call.rowOffset === 4);
    expect(totalsCall).toMatchObject({ rowOffset: 4, rowLimit: 1, colOffset: 0, colLimit: 3 });
    expect(server.calls.filter((call) => call.rowOffset === 4)).toHaveLength(1);
    expect(controller.getTotal(0)).toEqual({
      status: 'ok',
      total: { op: 'SUM', type: 'number', value: 0, text: '0' },
    });
    expect(controller.getTotal(1)).toEqual({
      status: 'ok',
      total: { op: 'AVERAGE', type: 'error', value: '#DIV/0!', text: '#DIV/0!' },
    });
    expect(controller.getTotal(2)).toEqual({ status: 'ok', total: null });
    expect(controller.getCell(0, 0)).toEqual({ status: 'loading' });

    // 合计行隐藏时先不显示；随后读取数据窗口（服务端同时返回 totals，不重复请求合计）。
    controller.setViewport({ rowStart: 0, rowEnd: 4, colStart: 0, colEnd: 3, includeTotals: false });
    await ticks();
    expect(controller.getCell(0, 0)).toEqual({
      status: 'ok',
      cell: { type: 'number', value: 0, text: '0' },
    });
    expect(controller.getCell(0, 1)).toEqual({
      status: 'ok',
      cell: { type: 'boolean', value: false, text: 'FALSE' },
    });
    expect(controller.getCell(0, 2)).toEqual({ status: 'ok', cell: null });
    expect(controller.getCell(1, 0)).toEqual({
      status: 'ok',
      cell: { type: 'text', value: '', text: '' },
    });
    expect(controller.getCell(1, 1)).toMatchObject({ status: 'ok', cell: { text: '00123' } });
    expect(controller.getCell(1, 2)).toMatchObject({ status: 'ok', cell: { text: '_x0041_' } });

    const before = server.windowCalls();
    controller.setViewport({ rowStart: 0, rowEnd: 4, colStart: 0, colEnd: 3, includeTotals: true });
    await ticks();
    expect(server.windowCalls()).toBe(before);
    controller.dispose();
  });

});

describe('响应校验与防死循环', () => {
  const invalidCases: Array<[string, (view: V9OfficeWorkbookWindowView) => V9OfficeWorkbookWindowView]> = [
    ['version 不匹配', (view) => ({ ...view, version: 'wb1_other' })],
    ['sheetIndex 不匹配', (view) => ({ ...view, sheetIndex: 5 })],
    ['rowOffset 不匹配', (view) => ({ ...view, rowOffset: 1 })],
    ['colOffset 不匹配', (view) => ({ ...view, colOffset: 1 })],
    ['windowRows 与 rows 长度不一致', (view) => ({ ...view, rows: view.rows.slice(0, 0) })],
    ['windowColumns 超出请求', (view) => ({ ...view, windowColumns: view.windowColumns + 1 })],
    ['windowRows 超出请求', (view) => ({ ...view, windowRows: view.windowRows + 1 })],
    ['非空区间返回 0 行', (view) => ({ ...view, windowRows: 0, rows: [], nextRowOffset: null })],
    ['nextRowOffset 不前进', (view) => ({ ...view, nextRowOffset: null })],
    ['nextColOffset 不一致', (view) => ({ ...view, nextColOffset: null })],
    ['第 5 行每行长度不一致', (view) => ({ ...view, rows: [[{ type: 'text', value: 'x', text: 'x' }]] })],
    ['单元格类型缺失', (view) => ({ ...view, rows: [[null, { type: '', value: '', text: '' }]] })],
    [
      'totals 长度不一致',
      (view) => ({ ...view, totals: [null] }),
    ],
  ];

  for (const [label, tamper] of invalidCases) {
    it(`非法响应被拒绝且不进入请求死循环：${label}`, async () => {
      const server = makeServer([{ name: '表1', rowCount: 100, columnCount: 20 }]);
      server.setWindowHandler((params) => {
        const view = server.buildWindow(params);
        const bad = tamper(view);
        if (label === 'windowColumns 超出请求') {
          // 构造 rows 与 length 不一致但让 windowRows/windowColumns 变化后被拒绝。
          return { ...bad, columns: [], rows: [] };
        }
        return bad;
      });
      const controller = startController(server.source, { lowMemory: true });
      await ticks();
      controller.setViewport({ rowStart: 0, rowEnd: 2, colStart: 0, colEnd: 2, includeTotals: false });
      await ticks(4);
      expect(server.windowCalls()).toBe(1);
      const snap = controller.getSnapshot();
      expect(snap.phase).toBe('ready');
      expect(Object.keys(snap.chunkErrors)).toHaveLength(1);
      expect(Object.values(snap.chunkErrors)[0].code).toBe('office_workbook_invalid_response');
      const lookup = controller.getCell(0, 0);
      expect(lookup.status).toBe('error');
      // 重复设置同一视口不会自动重试已失败区域。
      controller.setViewport({ rowStart: 0, rowEnd: 2, colStart: 0, colEnd: 2, includeTotals: false });
      await ticks();
      expect(server.windowCalls()).toBe(1);

      // 修复服务端后显式局部重试只重发该窗口并成功。
      server.setWindowHandler(null);
      const errorKey = Object.keys(snap.chunkErrors)[0];
      expect(controller.retryError(errorKey)).toBe(true);
      await ticks();
      expect(server.windowCalls()).toBe(2);
      expect(controller.getCell(0, 0)).toEqual({
        status: 'ok',
        cell: { type: 'text', value: 'R0C0', text: 'R0C0' },
      });
      expect(controller.getSnapshot().chunkErrors).toEqual({});
      controller.dispose();
    });
  }
});

describe('并发控制、同键合并、取消归还与低内存模式', () => {
  it('普通模式最多 2 个在途窗口；同键重复视口合并且优先视口', async () => {
    const server = makeServer([{ name: '表1', rowCount: 200, columnCount: 30 }]);
    const pending: Array<ReturnType<typeof deferred<V9OfficeWorkbookWindowView>>> = [];
    server.setWindowHandler((params) => {
      const item = deferred<V9OfficeWorkbookWindowView>();
      pending.push(item);
      expect(params).toBeTruthy();
      return item.promise;
    });
    const controller = startController(server.source);
    await ticks();
    const viewport = { rowStart: 0, rowEnd: 60, colStart: 0, colEnd: 30, includeTotals: false };
    controller.setViewport(viewport);
    await ticks();
    // 同一视口反复设置（同键）不重复发请求。
    controller.setViewport({ ...viewport });
    controller.setViewport({ ...viewport });
    await ticks();
    expect(server.windowCalls()).toBe(2);
    expect(controller.getSnapshot().inFlight).toBe(2);
    expect(controller.getSnapshot().peakConcurrent).toBe(2);
    for (const call of server.calls) expect(call.version).toBe('wb1_v1');

    const firstParams = server.calls[0];
    pending[0].resolve(server.buildWindow(firstParams));
    await ticks();
    // 一个完成释放槽后按视口缺口继续调度，但不重复同键。
    expect(server.windowCalls()).toBe(3);
    expect(controller.getSnapshot().peakConcurrent).toBe(2);
    controller.dispose();
    for (let i = 1; i < pending.length; i += 1) {
      pending[i].resolve(server.buildWindow(server.calls[i]));
    }
    await ticks();
  });

  it('低内存模式最多 1 个在途且不预取；取消的传输真正结束前不归还并发槽', async () => {
    const server = makeServer([{ name: '表1', rowCount: 300, columnCount: 12 }]);
    const pending: Array<ReturnType<typeof deferred<V9OfficeWorkbookWindowView>>> = [];
    server.setWindowHandler((params) => {
      const item = deferred<V9OfficeWorkbookWindowView>();
      pending.push(item);
      return item.promise;
    });
    const controller = startController(server.source, { lowMemory: true });
    await ticks();
    controller.setViewport({ rowStart: 0, rowEnd: 20, colStart: 0, colEnd: 12, includeTotals: false });
    await ticks();
    expect(server.windowCalls()).toBe(1);
    expect(controller.getSnapshot().peakConcurrent).toBe(1);
    expect(controller.getSnapshot().cacheMaxEntries).toBe(WORKBOOK_LOW_MEMORY_CACHE_ENTRIES);
    expect(controller.getSnapshot().cacheMaxBytes).toBe(WORKBOOK_LOW_MEMORY_CACHE_BYTES);

    // 恢复普通模式前不完成请求，检查低内存 1 个在途下不会启动预取第二个请求。
    const firstCall = server.calls[0];
    pending[0].resolve(server.buildWindow(firstCall));
    await ticks();
    // 20 行视口已被 50 行块覆盖；低内存不得预取下一块。
    expect(server.windowCalls()).toBe(1);

    // 切到工作表 1 时旧表在途请求被取消；传输未真正结束前不归还槽，新表请求不得启动。
    const server2 = makeServer([
      { name: 'A', rowCount: 100, columnCount: 12 },
      { name: 'B', rowCount: 100, columnCount: 12 },
    ]);
    const pending2: Array<ReturnType<typeof deferred<V9OfficeWorkbookWindowView>>> = [];
    server2.setWindowHandler(() => {
      const item = deferred<V9OfficeWorkbookWindowView>();
      pending2.push(item);
      return item.promise;
    });
    const c2 = startController(server2.source, { lowMemory: true });
    await ticks();
    c2.setViewport({ rowStart: 0, rowEnd: 10, colStart: 0, colEnd: 12, includeTotals: false });
    await ticks();
    expect(server2.windowCalls()).toBe(1);
    expect(c2.setSheet(1)).toBe(true);
    await ticks();
    expect(c2.getSnapshot().activeTransports).toBe(1);
    expect(c2.getSnapshot().inFlight).toBe(1);
    expect(server2.calls.some((call) => call.sheetIndex === 1)).toBe(false);
    c2.setViewport({ rowStart: 0, rowEnd: 10, colStart: 0, colEnd: 12, includeTotals: false });
    await ticks();
    expect(server2.calls.some((call) => call.sheetIndex === 1)).toBe(false);

    // 旧传输真正 settle 后才启动新表请求（仍受低内存 1 并发限制）。
    pending2[0].resolve(server2.buildWindow(server2.calls[0]));
    await ticks();
    expect(server2.calls.some((call) => call.sheetIndex === 1)).toBe(true);
    expect(c2.getSnapshot().peakConcurrent).toBeLessThanOrEqual(1);
    c2.dispose();
    controller.dispose();
    server.setWindowHandler(null);
  });

  it('关闭低内存后恢复 2 并发并允许预取（预取只超前一块，不无限蔓延）', async () => {
    const server = makeServer([{ name: '表1', rowCount: 500, columnCount: 12 }]);
    const pending: Array<ReturnType<typeof deferred<V9OfficeWorkbookWindowView>>> = [];
    server.setWindowHandler((params) => {
      const item = deferred<V9OfficeWorkbookWindowView>();
      pending.push(item);
      return item.promise;
    });
    const controller = startController(server.source, { lowMemory: true });
    await ticks();
    controller.setViewport({ rowStart: 0, rowEnd: 50, colStart: 0, colEnd: 12, includeTotals: false });
    await ticks();
    // 低内存：只请求首块，不预取 50..100。
    expect(server.calls.map((call) => call.rowOffset)).toEqual([0]);
    pending[0].resolve(server.buildWindow(server.calls[0]));
    await ticks();
    expect(server.calls.map((call) => call.rowOffset)).toEqual([0]);

    controller.setLowMemory(false);
    await ticks();
    // 普通模式：预取紧随视口末尾的块 50..100。
    expect(server.calls.map((call) => call.rowOffset)).toEqual([0, 50]);
    const prefetchIndex = server.calls.findIndex((call) => call.rowOffset === 50);
    pending[prefetchIndex].resolve(server.buildWindow(server.calls[prefetchIndex]));
    await ticks();
    // 预取块已覆盖，不再继续预取 100..150。
    expect(server.calls.map((call) => call.rowOffset)).toEqual([0, 50]);
    controller.dispose();
  });
});

describe('有界 LRU、大视口持续浏览与释放', () => {
  it('普通模式缓存最多 6 块，LRU 淘汰非视口旧块；视口大于单块持续浏览不请求风暴', async () => {
    const server = makeServer([{ name: '表1', rowCount: 1000, columnCount: 12 }]);
    const controller = startController(server.source);
    await ticks();
    // 视口跨越 3 个行块（120 行）：3 个块都受保护，即使低内存上限 2 也持续保留。
    controller.setLowMemory(true);
    controller.setViewport({ rowStart: 0, rowEnd: 120, colStart: 0, colEnd: 12, includeTotals: false });
    await ticks(8);
    const rowsRequested = server.calls.map((call) => call.rowOffset);
    expect(rowsRequested.slice(0, 3)).toEqual([0, 50, 100]);
    expect(controller.getCell(0, 0)).toMatchObject({ status: 'ok' });
    expect(controller.getCell(119, 11)).toMatchObject({ status: 'ok' });
    const countAfterCoverage = server.windowCalls();
    // 同一视口反复重算不会重新请求已覆盖块（无请求风暴）。
    controller.setViewport({ rowStart: 0, rowEnd: 120, colStart: 0, colEnd: 12, includeTotals: false });
    await ticks();
    expect(server.windowCalls()).toBe(countAfterCoverage);
    expect(controller.stats().cacheEntries).toBeGreaterThanOrEqual(3);

    // 切回普通模式，大跨度跳页 8 次，仅保留最近 6 块；旧块被淘汰后查询为 loading。
    controller.setLowMemory(false);
    controller.setLowMemory(true);
    // 低内存上限 2：离开原视口后，旧 pinned 块变为可淘汰。
    controller.setLowMemory(false);
    for (let step = 0; step < 8; step += 1) {
      const start = 200 + step * 50;
      controller.setViewport({ rowStart: start, rowEnd: start + 10, colStart: 0, colEnd: 12, includeTotals: false });
      await ticks();
    }
    const stats = controller.stats();
    expect(stats.cacheEntries).toBeLessThanOrEqual(WORKBOOK_CACHE_MAX_ENTRIES);
    expect(stats.cacheBytes).toBeLessThanOrEqual(WORKBOOK_CACHE_MAX_BYTES);
    expect(controller.getCell(0, 0)).toEqual({ status: 'loading' });
    expect(controller.getCell(550, 0)).toMatchObject({ status: 'ok' });

    // 低内存上限 2 且字节上限 1 MiB。
    controller.setLowMemory(true);
    expect(controller.getSnapshot().cacheMaxEntries).toBe(WORKBOOK_LOW_MEMORY_CACHE_ENTRIES);
    expect(controller.getSnapshot().cacheMaxBytes).toBe(WORKBOOK_LOW_MEMORY_CACHE_BYTES);
    expect(controller.stats().cacheEntries).toBeLessThanOrEqual(WORKBOOK_LOW_MEMORY_CACHE_ENTRIES);
    expect(controller.stats().cacheBytes).toBeLessThanOrEqual(WORKBOOK_LOW_MEMORY_CACHE_BYTES);
    controller.dispose();
    expect(controller.stats().cacheEntries).toBe(0);
  });

  it('dispose 清空缓存/视图/订阅并忽略迟到响应；连续开关 10 次请求数、峰值与释放正确', async () => {
    const server = makeServer([{ name: '表1', rowCount: 200, columnCount: 12 }]);
    const pending: Array<ReturnType<typeof deferred<V9OfficeWorkbookWindowView>>> = [];
    server.setWindowHandler(() => {
      const item = deferred<V9OfficeWorkbookWindowView>();
      pending.push(item);
      return item.promise;
    });
    let totalWindows = 0;
    let peak = 0;
    for (let round = 0; round < 10; round += 1) {
      const controller = startController(server.source, { lowMemory: true });
      await ticks();
      expect(controller.getSnapshot().phase).toBe('ready');
      controller.setViewport({ rowStart: 0, rowEnd: 10, colStart: 0, colEnd: 12, includeTotals: false });
      await ticks();
      const state = controller.getSnapshot();
      totalWindows += state.windowRequests;
      peak = Math.max(peak, state.peakConcurrent);
      controller.dispose();
      expect(controller.getSnapshot().version).toBeNull();
      expect(controller.stats().cacheEntries).toBe(0);
      expect(controller.stats().cacheBytes).toBe(0);
    }
    // 每轮开启 1 次 preview，未完成窗口请求被 abort 且迟到结果不写缓存。
    expect(server.previewCalls()).toBe(10);
    expect(totalWindows).toBe(10);
    expect(peak).toBe(1);
    expect(server.windowCalls()).toBe(10);
    // 所有旧请求迟到 resolve：控制器已 dispose，缓存仍为 0、不抛错。
    for (let i = 0; i < pending.length; i += 1) {
      pending[i].resolve(server.buildWindow({ ...server.calls[i] }));
    }
    await ticks();
    const last = startController(server.source);
    await ticks();
    expect(last.getSnapshot().phase).toBe('ready');
    last.dispose();
  });

  it('A→B→A 切表：旧表迟到响应不污染；按表记住视口并只加载当前表', async () => {
    const server = makeServer([
      { name: 'A', rowCount: 100, columnCount: 12 },
      { name: 'B', rowCount: 50, columnCount: 12 },
    ]);
    const pending: Array<ReturnType<typeof deferred<V9OfficeWorkbookWindowView>>> = [];
    const paramByIndex: WindowParams[] = [];
    server.setWindowHandler((params) => {
      paramByIndex.push({ ...params });
      const item = deferred<V9OfficeWorkbookWindowView>();
      pending.push(item);
      return item.promise;
    });
    const controller = startController(server.source, { lowMemory: true });
    await ticks();
    controller.setViewport({ rowStart: 0, rowEnd: 10, colStart: 0, colEnd: 12, includeTotals: false });
    await ticks();
    expect(paramByIndex[0].sheetIndex).toBe(0);
    // 切到 B：A 的在途请求被取消，但传输未真正结束前并发槽（低内存 1）不归还。
    expect(controller.setSheet(1)).toBe(true);
    // 切换后控制器按表恢复视口（B 尚未有记录，需要显式设置）。
    controller.setViewport({ rowStart: 20, rowEnd: 30, colStart: 0, colEnd: 12, includeTotals: false });
    await ticks();
    expect(paramByIndex.some((p) => p.sheetIndex === 1)).toBe(false);
    // A 的迟到成功响应被中止标记丢弃，同时释放槽位启动 B 请求。
    pending[0].resolve(server.buildWindow(paramByIndex[0]));
    await ticks(3);
    const bIndex = paramByIndex.findIndex((p) => p.sheetIndex === 1);
    expect(bIndex).toBeGreaterThan(0);
    expect(paramByIndex[bIndex]).toMatchObject({ rowOffset: 20, sheetIndex: 1 });
    // 在 B 请求未完成时切回 A（A→B→A）：B 也被取消，新 A 请求在 B settle 后启动。
    expect(controller.setSheet(0)).toBe(true);
    await ticks();
    // A 记住之前的视口 0..10。
    expect(controller.getSnapshot().viewport).toMatchObject({ rowStart: 0, rowEnd: 10 });
    expect(controller.getSnapshot().activeTransports).toBe(1);
    const beforeResolveB = paramByIndex.length;
    pending[bIndex].resolve(server.buildWindow(paramByIndex[bIndex]));
    await ticks(3);
    expect(paramByIndex.length).toBe(beforeResolveB + 1);
    const latestIndex = paramByIndex.length - 1;
    expect(paramByIndex[latestIndex]).toMatchObject({ sheetIndex: 0, rowOffset: 0 });
    pending[latestIndex].resolve(server.buildWindow(paramByIndex[latestIndex]));
    await ticks(3);
    expect(controller.getCell(0, 0)).toEqual({
      status: 'ok',
      cell: { type: 'text', value: 'R0C0', text: 'R0C0' },
    });
    // B 的旧数据没有进入当前视图。
    expect(controller.getSnapshot().sheetIndex).toBe(0);
    expect(controller.getSnapshot().rowCount).toBe(100);
    expect(controller.getSnapshot().activeTransports).toBe(0);
    controller.dispose();
  });
});

describe('版本过期、权限失效与可重试错误', () => {
  it('409 version_stale：立即清空旧数据 → 重取摘要 → 自动重试一次；再次过期要求显式刷新', async () => {
    const server = makeServer([{ name: '表1', rowCount: 200, columnCount: 12 }]);
    const external = {
      source: server.source,
      preview: jest.fn(),
      window: jest.fn(),
    };
    let phaseVersion = 'v1';
    const previewFor = (version: string) => ({
      ...server.previewView(),
      version,
    });
    external.preview.mockImplementation(async () => previewFor(phaseVersion));
    external.preview.mockImplementationOnce(async () => previewFor('v1'));
    const refreshGate = deferred<V9OfficePreviewView>();
    external.preview.mockImplementationOnce(() => refreshGate.promise);
    external.window.mockImplementation(
      async (_taskId: string, _fileId: string, params: WindowParams) => {
        server.calls.push({ ...params });
        if (params.version !== phaseVersion) {
          throw Object.assign(new Error('工作簿版本已过期'), {
            status: 409,
            code: 'office_workbook_version_stale',
            body: {
              currentVersion: phaseVersion,
              version: phaseVersion,
              suppliedVersion: params.version,
            },
          });
        }
        return server.buildWindow(params);
      }
    );
    const source = {
      ...(server.source as unknown as Record<string, unknown>),
      preview: external.preview,
      fetchSheetWindow: external.window,
    } as unknown as V9OfficeSource;
    const controller = startController(source);
    await ticks();
    expect(controller.getSnapshot().phase).toBe('ready');
    expect(controller.getSnapshot().version).toBe('v1');

    controller.setViewport({ rowStart: 0, rowEnd: 10, colStart: 0, colEnd: 12, includeTotals: false });
    await ticks();
    expect(controller.getCell(0, 0)).toMatchObject({ status: 'ok' });

    // 初始预览 v1，自动刷新重取 v1 的第二次过期场景前，先让 phaseVersion 变为 v2。
    phaseVersion = 'v2';
    // 移动到未被首块覆盖的 rowOffset 50 触发一次 stale；立即检查旧数据被清空并进入刷新。
    controller.setViewport({ rowStart: 50, rowEnd: 60, colStart: 0, colEnd: 12, includeTotals: false });
    await ticks(1);
    expect(controller.getSnapshot().phase).toBe('loading');
    expect(controller.getSnapshot().refreshing).toBe(true);
    expect(controller.getSnapshot().version).toBeNull();
    expect(controller.getSnapshot().sheets).toEqual([]);
    expect(controller.getCell(0, 0)).toEqual({ status: 'loading' });
    refreshGate.resolve(previewFor('v2'));
    await ticks(3);
    // 自动刷新成功：v2 摘要 + 自动重试一次完成该窗口，staleRetryUsed 复位。
    expect(controller.getSnapshot().phase).toBe('ready');
    expect(controller.getSnapshot().version).toBe('v2');
    expect(external.preview).toHaveBeenCalledTimes(2);
    expect(controller.getCell(50, 0)).toMatchObject({ status: 'ok' });

    // 第二次在 v2 下触发 stale：服务端当前版本 v3；自动刷新到 v3 后仍返回 stale，
    // 只自动重试一次，然后进入需要显式刷新的错误态。
    phaseVersion = 'v3';
    let staleAgain = true;
    external.window.mockImplementation(
      async (_taskId: string, _fileId: string, params: WindowParams) => {
        server.calls.push({ ...params });
        if (staleAgain && params.version === 'v3' && params.rowOffset >= 100) {
          staleAgain = false;
          // 第一次看到 v3 时先允许自动刷新，但新版本马上又变 v4，让自动重试再次过期。
          phaseVersion = 'v4';
          throw Object.assign(new Error('工作簿版本已过期'), {
            status: 409,
            code: 'office_workbook_version_stale',
            body: { currentVersion: phaseVersion, suppliedVersion: params.version },
          });
        }
        if (params.version !== phaseVersion) {
          throw Object.assign(new Error('工作簿版本已过期'), {
            status: 409,
            code: 'office_workbook_version_stale',
            body: { currentVersion: phaseVersion, suppliedVersion: params.version },
          });
        }
        return server.buildWindow(params);
      }
    );
    controller.setViewport({ rowStart: 100, rowEnd: 110, colStart: 0, colEnd: 12, includeTotals: false });
    await ticks(6);
    // 自动刷新了一次（preview 从 2 增到 3），重试仍 stale 后不再自动循环。
    expect(external.preview).toHaveBeenCalledTimes(3);
    const errSnap = controller.getSnapshot();
    expect(errSnap.phase).toBe('error');
    expect(errSnap.code).toBe('office_workbook_version_stale');
    expect(errSnap.canRefresh).toBe(true);
    expect(errSnap.canRetry).toBe(false);
    expect(errSnap.version).toBeNull();
    expect(errSnap.sheets).toEqual([]);
    expect(controller.getCell(0, 0)).toEqual({ status: 'loading' });

    // 显式刷新：重新取当前版本 v4，重置计数并重新加载保留的视口。
    controller.refresh();
    await ticks(4);
    expect(controller.getSnapshot().phase).toBe('ready');
    expect(controller.getSnapshot().version).toBe('v4');
    expect(external.preview).toHaveBeenCalledTimes(4);
    expect(controller.getCell(100, 0)).toEqual({
      status: 'ok',
      cell: { type: 'text', value: 'R100C0', text: 'R100C0' },
    });
    controller.dispose();
  });

  it('401/403/404/撤销立即清屏且不再发窗口请求、不可重试', async () => {
    for (const error of [
      Object.assign(new Error('未授权'), { status: 401, code: 'unauthorized' }),
      Object.assign(new Error('无权限'), { status: 403, code: 'forbidden' }),
      Object.assign(new Error('不存在'), { status: 404, code: 'office_file_not_found' }),
      Object.assign(new Error('交付不可用'), { status: 409, code: 'office_files_unavailable' }),
    ]) {
      const server = makeServer([{ name: '表1', rowCount: 200, columnCount: 12 }]);
      const controller = startController(server.source);
      await ticks();
      controller.setViewport({ rowStart: 0, rowEnd: 10, colStart: 0, colEnd: 12, includeTotals: false });
      await ticks();
      expect(controller.getCell(0, 0)).toMatchObject({ status: 'ok' });
      server.setWindowHandler(() => {
        throw error;
      });
      controller.setViewport({ rowStart: 100, rowEnd: 110, colStart: 0, colEnd: 12, includeTotals: false });
      await ticks();
      const snap = controller.getSnapshot();
      expect(snap.phase).toBe('fatal');
      expect(snap.fatal).toBe(true);
      expect(snap.canRetry).toBe(false);
      expect(snap.canRefresh).toBe(false);
      expect(snap.sheets).toEqual([]);
      expect(snap.cacheEntries).toBe(0);
      expect(controller.getCell(0, 0)).toEqual({ status: 'loading' });
      const callsAtFatal = server.windowCalls();
      controller.setViewport({ rowStart: 0, rowEnd: 10, colStart: 0, colEnd: 12, includeTotals: false });
      controller.retry();
      controller.refresh();
      await ticks();
      expect(server.windowCalls()).toBe(callsAtFatal);
      expect(controller.getSnapshot().phase).toBe('fatal');
      controller.dispose();
    }
  });

  it('摘要阶段 401 清屏；网络错误可显式重试恢复', async () => {
    const server = makeServer([{ name: '表1', rowCount: 4, columnCount: 2 }]);
    (server.source.preview as jest.Mock).mockRejectedValueOnce(
      Object.assign(new Error('未授权'), { status: 401, code: 'unauthorized' })
    );
    const c1 = startController(server.source);
    await ticks();
    expect(c1.getSnapshot()).toMatchObject({ phase: 'fatal', fatal: true });
    c1.dispose();

    (server.source.preview as jest.Mock).mockRejectedValueOnce(new Error('网络超时'));
    const c2 = startController(server.source);
    await ticks();
    expect(c2.getSnapshot()).toMatchObject({ phase: 'error', canRetry: true, fatal: false });
    c2.retry();
    await ticks();
    expect(c2.getSnapshot().phase).toBe('ready');
    c2.dispose();
  });

  it('窗口网络错误保留已有合法内容并提供局部重试；超时/中止不伪装成成功', async () => {
    const server = makeServer([{ name: '表1', rowCount: 400, columnCount: 12 }]);
    const controller = startController(server.source);
    await ticks();
    controller.setViewport({ rowStart: 0, rowEnd: 10, colStart: 0, colEnd: 12, includeTotals: false });
    await ticks();
    expect(controller.getCell(0, 0)).toMatchObject({ status: 'ok' });

    server.setWindowHandler(() => {
      throw new Error('网络断开');
    });
    controller.setViewport({ rowStart: 100, rowEnd: 110, colStart: 0, colEnd: 12, includeTotals: false });
    await ticks();
    // 旧区域内容仍合法可读。
    expect(controller.getCell(0, 0)).toMatchObject({ status: 'ok' });
    const missing = controller.getCell(105, 0);
    expect(missing).toMatchObject({ status: 'error', retryable: true });
    expect(controller.getSnapshot().phase).toBe('ready');
    expect(controller.getSnapshot().canRetry).toBe(false);

    // 局部重试：恢复服务后仅重发失败区域。
    server.setWindowHandler(null);
    const retryKey = missing.status === 'error' ? missing.retryKey : '';
    expect(controller.retryVisibleErrors()).toBeGreaterThanOrEqual(1);
    await ticks();
    expect(controller.getCell(105, 0)).toMatchObject({ status: 'ok' });

    // 超时（AbortError 且不是控制器主动取消）显示超时局部错误。
    server.setWindowHandler(() =>
      Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    );
    controller.setViewport({ rowStart: 250, rowEnd: 260, colStart: 0, colEnd: 12, includeTotals: false });
    await ticks();
    const timedOut = controller.getCell(255, 0);
    expect(timedOut).toMatchObject({ status: 'error', retryable: true });
    expect(controller.getCell(0, 0)).toMatchObject({ status: 'ok' });
    controller.dispose();
  });
});

describe('模拟规模性能基准（10 轮快速跳页 / 切表）', () => {
  it('10000×10 快速跳页 10 次：请求数 = 10、峰值 ≤2、无重复请求、释放后缓存归零', async () => {
    const server = makeServer([{ name: '大表', rowCount: 10000, columnCount: 10 }]);
    const controller = startController(server.source);
    await ticks();
    for (let step = 0; step < 10; step += 1) {
      const start = step * 900;
      controller.setViewport({ rowStart: start, rowEnd: start + 20, colStart: 0, colEnd: 10, includeTotals: false });
      await ticks(2);
    }
    const stats = controller.stats();
    const visibleCalls = server.calls.filter((call) => call.rowOffset % 900 === 0);
    expect(visibleCalls).toHaveLength(10);
    expect(stats.windowRequests).toBeLessThanOrEqual(20);
    expect(stats.peakConcurrent).toBeLessThanOrEqual(2);
    expect(stats.cacheEntries).toBeLessThanOrEqual(WORKBOOK_CACHE_MAX_ENTRIES);
    expect(controller.getCell(8100, 0)).toMatchObject({ status: 'ok' });
    controller.dispose();
    expect(controller.stats().cacheEntries).toBe(0);
    expect(controller.stats().activeTransports).toBe(0);
  });

  it('1000×64 快速切换行列块：请求数受控、峰值 ≤2、无漏列', async () => {
    const server = makeServer([{ name: '宽表', rowCount: 1000, columnCount: 64 }]);
    const controller = startController(server.source);
    await ticks();
    const viewports = [
      { rowStart: 0, rowEnd: 20, colStart: 0, colEnd: 12 },
      { rowStart: 0, rowEnd: 20, colStart: 12, colEnd: 24 },
      { rowStart: 100, rowEnd: 120, colStart: 52, colEnd: 64 },
      { rowStart: 500, rowEnd: 510, colStart: 60, colEnd: 64 },
    ];
    for (const viewport of viewports) {
      controller.setViewport({ ...viewport, includeTotals: false });
      await ticks(4);
      expect(controller.getCell(viewport.rowStart, viewport.colStart)).toEqual({
        status: 'ok',
        cell: {
          type: 'text',
          value: `R${viewport.rowStart}C${viewport.colStart}`,
          text: `R${viewport.rowStart}C${viewport.colStart}`,
        },
      });
    }
    expect(controller.stats().peakConcurrent).toBeLessThanOrEqual(2);
    expect(controller.stats().windowRequests).toBeLessThanOrEqual(viewports.length * 4);
    expect(controller.getCell(500, 63)).toEqual({
      status: 'ok',
      cell: { type: 'text', value: 'R500C63', text: 'R500C63' },
    });
    controller.dispose();
  });
});

it('并发列块：左块成功不能重置右块的版本过期重试', async () => {
  const server = makeServer([{ name: '宽表', rowCount: 10, columnCount: 24 }]);
  const preview = jest.fn(async () => server.previewView());
  const gates = [deferred<never>(), deferred<never>()];
  let right = 0;
  const controller = startController({
    ...server.source,
    preview,
    fetchSheetWindow: async (_taskId, _fileId, params) => {
      if (params.colOffset === 0) return server.buildWindow(params);
      return gates[right++].promise;
    },
  });
  await ticks();
  controller.setViewport({ rowStart: 0, rowEnd: 10, colStart: 0, colEnd: 24, includeTotals: false });
  for (const gate of gates) {
    await ticks(4);
    expect(controller.getCell(0, 0).status).toBe('ok');
    gate.reject(Object.assign(new Error('过期'), { status: 409, code: 'office_workbook_version_stale' }));
  }
  await ticks(4);
  expect(preview).toHaveBeenCalledTimes(2);
  expect(right).toBe(2);
  expect(controller.getSnapshot().canRefresh).toBe(true);
  controller.dispose();
});
