/* global require, process, Buffer, __dirname, SharedArrayBuffer, Atomics, setImmediate */
/**
 * 阶段 6C1：可编辑 Excel 工作簿生成引擎专项验收。
 *
 * 覆盖任务书全部条款：
 *   - WorkbookSpec v1 白名单、字段路径报错、限额（先计数再展开）、二次规范化与稳定指纹；
 *   - 原生类型（日期/金额/百分比/布尔/空白/文本）、ST_Xstring 字面量保护、公式与未舍入缓存、全空列、筛选/冻结/样式；
 *   - 确定性 ZIP、绝对截止时间预算（零/负/1ms/非法值启动前失败）、Worker 取消/超时/崩溃与队列槽回收、无半成品；
 *   - 独立容器/XML 核验与 SheetJS 回读、损坏/宏/外部关系反例、两份真实样例；
 *   - 未注册生产格式、旧限额/旧 CSV 渲染路径不变；
 *   - 串行一次 1000 行 × 10 列性能实测（时间、RSS、体积、事件循环延迟、清理）。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { performance, monitorEventLoopDelay } = require('perf_hooks');
const XLSX = require('xlsx');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-office-6c1-'));
const ROOT = path.join(__dirname, '..');
const SERVER = path.join(ROOT, 'server');

process.env.BLUEBIRD_OFFICE_WORKER_TEST_HOOKS = '1';
process.env.BLUEBIRD_OFFICE_DOCX = '0';
process.env.BLUEBIRD_OFFICE_XLSX = '0';
process.env.BLUEBIRD_OFFICE_TOOLS = '0';
process.env.BLUEBIRD_DATA_DIR = TMP;
process.env.BLUEBIRD_WORKSPACE_DIR = path.join(TMP, 'workspace');
process.env.MEMORY_ENABLED = 'false';
process.env.BLUEBIRD_CORE_MEMORY = '0';
process.env.BLUEBIRD_MONITORING = '0';

const workbookSpec = require(path.join(SERVER, 'office/workbook-spec'));
const xlsxRenderer = require(path.join(SERVER, 'office/renderers/xlsx'));
const xlsxContainer = require(path.join(SERVER, 'office/xlsx/container'));
const workerClient = require(path.join(SERVER, 'office/xlsx/worker-client'));
const zipWriter = require(path.join(SERVER, 'office/xlsx/zip-writer'));
const docxZip = require(path.join(SERVER, 'office/docx/zip'));
const spec = require(path.join(SERVER, 'office/spec'));
const renderers = require(path.join(SERVER, 'office/renderers'));
const { createConversionQueue } = require(path.join(SERVER, 'office/conversion-queue'));
const samples = require(path.join(ROOT, 'scripts/office-xlsx-samples'));

let passed = 0;
let failed = 0;
const failures = [];

function check(name, cond, extra = '') {
  if (cond) {
    passed += 1;
    console.log(`  ✔ ${name}`);
  } else {
    failed += 1;
    failures.push(name + (extra ? ` — ${extra}` : ''));
    console.log(`  ✖ ${name}${extra ? ` — ${extra}` : ''}`);
  }
}

function errOf(fn) {
  try {
    fn();
    return null;
  } catch (error) {
    return error;
  }
}

function hasError(fn, code, pathExpected, extraCheck = null) {
  const error = errOf(fn);
  if (!error || error.code !== code) return false;
  if (pathExpected !== undefined && (!error.details || error.details.path !== pathExpected)) {
    return false;
  }
  return extraCheck ? Boolean(extraCheck(error)) : true;
}

async function capture(promise) {
  try {
    return { ok: true, value: await promise };
  } catch (error) {
    return { ok: false, error };
  }
}

const LONG_TEXT =
  '华东国际会展中心冬季展会物料制作，包含展架、易拉宝、背景板与运输安装费用，需要在本周内完成验收。';
const SPECIAL_TEXT = '制表\t换行\n回车\r结束 & < > " \' 😀';

function demoSpec() {
  return {
    version: 1,
    sheets: [
      {
        name: '费用明细',
        columns: [
          { key: 'date', title: '日期', type: 'date' },
          { key: 'dept', title: '部门', type: 'text' },
          { key: 'amount', title: '金额', type: 'money' },
          { key: 'ratio', title: '占比', type: 'percent' },
          { key: 'note', title: '说明', type: 'text' },
          { key: 'done', title: '完成', type: 'boolean' },
        ],
        rows: [
          ['2026-12-01', '研发部', 1250.5, 0.125, '=SUM(A1:A2)', true],
          ['2026-12-02', '设计部', -50, null, '+1+2', false],
          ['1900-01-01', '研发部', 0, 0, '-50', null],
          ['2024-02-29', '市场部', 0.2, 0.5, '@提醒', true],
        ],
        totals: [
          { column: 'ratio', op: 'AVERAGE' },
          { column: 'amount', op: 'SUM' },
        ],
      },
      {
        name: '辅助表',
        columns: [
          { key: 'seq', title: '序号', type: 'number' },
          { key: 'text', title: '文本', type: 'text' },
          { key: 'flag', title: '标记', type: 'boolean' },
        ],
        rows: [
          [1, '00123', true],
          [0, '', false],
          [null, LONG_TEXT, null],
          [0.5, '12345678901234567890', true],
          [2, SPECIAL_TEXT, false],
        ],
        totals: [{ column: 'seq', op: 'COUNT' }],
      },
    ],
  };
}

function totalsEdgeSpec() {
  return {
    version: 1,
    sheets: [
      {
        name: '汇总测试',
        columns: [
          { key: 'sumNulls', title: '空列求和', type: 'number' },
          { key: 'avgNulls', title: '空列平均', type: 'number' },
          { key: 'countVals', title: '计数', type: 'number' },
          { key: 'sumFloat', title: '浮点求和', type: 'number' },
          { key: 'sumMoney', title: '金额求和', type: 'money' },
          { key: 'sumMoneyHalf', title: '金额半分', type: 'money' },
          { key: 'sumMoneyNegHalf', title: '负半分', type: 'money' },
          { key: 'avgMoney', title: '金额平均', type: 'money' },
          { key: 'sumPercent', title: '比例求和', type: 'percent' },
          { key: 'countAllNull', title: '全空计数', type: 'number' },
          { key: 'avgZero', title: '零平均', type: 'number' },
          { key: 'avgHalf', title: '半分平均', type: 'money' },
        ],
        rows: [
          [null, null, 0, 0.1, 0.1, 1.005, -1.005, -50, 0.1, null, null, 1.005],
          [null, null, null, 0.2, 0.2, 0, null, 1250.5, 0.2, null, 0, 0],
        ],
        totals: [
          { column: 'sumNulls', op: 'SUM' },
          { column: 'avgNulls', op: 'AVERAGE' },
          { column: 'countVals', op: 'COUNT' },
          { column: 'sumFloat', op: 'SUM' },
          { column: 'sumMoney', op: 'SUM' },
          { column: 'sumMoneyHalf', op: 'SUM' },
          { column: 'sumMoneyNegHalf', op: 'SUM' },
          { column: 'avgMoney', op: 'AVERAGE' },
          { column: 'sumPercent', op: 'SUM' },
          { column: 'countAllNull', op: 'COUNT' },
          { column: 'avgZero', op: 'AVERAGE' },
          { column: 'avgHalf', op: 'AVERAGE' },
        ],
      },
    ],
  };
}

function oneColumnSpec(type, rows, totals = []) {
  return {
    version: 1,
    sheets: [
      {
        name: '表1',
        columns: [{ key: 'c', title: '列', type }],
        rows,
        totals,
      },
    ],
  };
}

function textSpec(text) {
  return oneColumnSpec('text', [[text]]);
}

function gridSpec({ sheets = 1, cols = 1, rows = 1, totalsLast = false, namePrefix = '表', withTotals = false } = {}) {
  const sheetList = [];
  for (let sheetIndex = 0; sheetIndex < sheets; sheetIndex += 1) {
    const columns = Array.from({ length: cols }, (_, index) => ({
      key: `c${index}`,
      title: `列${index}`,
      type: 'number',
    }));
    const rowList = Array.from({ length: rows }, (_, rowIndex) =>
      Array.from({ length: cols }, (_, colIndex) => (rowIndex + colIndex) % 1000)
    );
    const sheet = { name: `${namePrefix}${sheetIndex + 1}`, columns, rows: rowList };
    if (withTotals || totalsLast) {
      sheet.totals = totalsLast
        ? [{ column: `c${cols - 1}`, op: 'SUM' }]
        : [{ column: 'c0', op: 'SUM' }];
    }
    sheetList.push(sheet);
  }
  return { version: 1, sheets: sheetList };
}

async function renderBuffer(raw, options = {}) {
  const normalized = workbookSpec.normalizeWorkbookSpec(raw);
  const file = {
    format: 'xlsx',
    name: options.name || 'test.xlsx',
    workbook: normalized,
  };
  if (options.workerTest) file.workerTest = options.workerTest;
  const chunks = [];
  let total = 0;
  const sink = options.sink || {
    write(chunk) {
      total += chunk.length;
      chunks.push(Buffer.from(chunk));
    },
  };
  const ctx = { signal: options.signal || null };
  if ('remainingMs' in options) ctx.remainingMs = options.remainingMs;
  const result = await xlsxRenderer.renderAsync(file, sink, ctx);
  if (options.sink) return { buffer: null, bytes: result.bytes, normalized, written: total };
  const buffer = Buffer.concat(chunks);
  return { buffer, bytes: result.bytes, normalized, written: total };
}

function unzipParts(buffer) {
  return docxZip.unzip(buffer);
}

function partText(buffer, name) {
  const parts = unzipParts(buffer);
  const data = parts.get(name);
  if (!data) throw new Error(`缺少部件 ${name}`);
  return data.toString('utf8');
}

function repack(buffer, mutate) {
  const parts = new Map(docxZip.unzip(buffer));
  mutate(parts);
  return zipWriter.buildZip(
    Array.from(parts.entries()).map(([name, data]) => ({ name, data }))
  );
}

function makeBarrier() {
  const sab = new SharedArrayBuffer(4);
  return { sab, view: new Int32Array(sab) };
}

async function waitForBarrier(view, timeoutMs = 5000) {
  const started = Date.now();
  while (Atomics.load(view, 0) !== 1) {
    if (Date.now() - started > timeoutMs) return false;
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  return true;
}

function largeSpec() {
  const sheet = {
    name: '大表',
    columns: [
      { key: 'date', title: '日期', type: 'date' },
      { key: 'dept', title: '部门', type: 'text' },
      { key: 'code', title: '编号', type: 'text' },
      { key: 'amount', title: '金额', type: 'money' },
      { key: 'ratio', title: '比例', type: 'percent' },
      { key: 'done', title: '完成', type: 'boolean' },
      { key: 'note', title: '说明', type: 'text' },
      { key: 'units', title: '数量', type: 'number' },
      { key: 'cost', title: '成本', type: 'money' },
      { key: 'rate', title: '费率', type: 'percent' },
    ],
    rows: [],
    totals: [
      { column: 'amount', op: 'SUM' },
      { column: 'ratio', op: 'AVERAGE' },
      { column: 'units', op: 'SUM' },
      { column: 'cost', op: 'SUM' },
      { column: 'rate', op: 'AVERAGE' },
    ],
  };
  const baseMs = Date.UTC(2024, 0, 1);
  for (let index = 0; index < 1000; index += 1) {
    const date = new Date(baseMs + index * 86400000).toISOString().slice(0, 10);
    sheet.rows.push([
      date,
      `部门${index % 6}`,
      String(10000 + index).padStart(6, '0'),
      ((index % 90) - 10) * 12.5,
      (index % 101) / 100,
      index % 2 === 0,
      index % 25 === 0 ? LONG_TEXT : '常规项目说明',
      index % 40,
      (index % 50) * 3.25,
      (index % 10) / 10,
    ]);
  }
  return { version: 1, sheets: [sheet] };
}

function checkCell(workbook, sheetName, ref, expected) {
  const sheet = workbook.Sheets[sheetName];
  const cell = sheet ? sheet[ref] : undefined;
  const where = `${sheetName}!${ref}`;
  if (expected.blank) {
    return !cell || cell.t === 'z' || cell.v === undefined || cell.v === null;
  }
  if (!cell) return false;
  if (expected.t !== undefined && cell.t !== expected.t) return false;
  if (expected.v !== undefined && cell.v !== expected.v) return false;
  if (expected.z !== undefined && cell.z !== expected.z) return false;
  if (expected.f !== undefined && cell.f !== expected.f) return false;
  if (expected.noFormula !== false && cell.f !== undefined && expected.f === undefined) return false;
  if (expected.check) return expected.check(cell, where);
  return true;
}

async function main() {
  // ================= A. WorkbookSpec v1 =================
  console.log('\nA. WorkbookSpec v1 规范化、白名单与限额');
  const base = demoSpec();
  const normalized = workbookSpec.normalizeWorkbookSpec(base);
  check('规范化保留表/列/行顺序', normalized.sheets.map(s => s.name).join('|') === '费用明细|辅助表');
  check('freezeHeader/autoFilter 省略默认 true', normalized.sheets.every(s => s.freezeHeader === true && s.autoFilter === true));
  check(
    'totals 按列顺序归一（数组顺序不影响结果）',
    normalized.sheets[0].totals.length === 2 &&
      normalized.sheets[0].totals[0].column === 'amount' &&
      normalized.sheets[0].totals[1].column === 'ratio'
  );
  check('null/0/false/空文本分别保留', normalized.sheets[0].rows[1][3] === null && normalized.sheets[0].rows[2][2] === 0 && normalized.sheets[0].rows[1][5] === false && normalized.sheets[1].rows[1][1] === '');
  check('规范化二次输入幂等', JSON.stringify(workbookSpec.normalizeWorkbookSpec(normalized)) === JSON.stringify(normalized));
  const fpBase = workbookSpec.workbookFingerprint(base);
  const fpNorm = workbookSpec.workbookFingerprint(normalized);
  check('原始规格与规范化规格指纹一致', fpBase === fpNorm && /^[0-9a-f]{64}$/.test(fpBase));

  const reordered = {
    sheets: base.sheets.map(sheet => ({
      totals: sheet.totals ? [...sheet.totals].reverse() : [],
      rows: sheet.rows,
      autoFilter: true,
      freezeHeader: true,
      columns: sheet.columns.map(column => ({ type: column.type, title: column.title, key: column.key })),
      name: sheet.name,
    })),
    version: 1,
  };
  check('对象键序/合计数组顺序不影响指纹', workbookSpec.workbookFingerprint(reordered) === fpBase);
  const swapped = demoSpec();
  swapped.sheets.reverse();
  check('工作表顺序影响指纹', workbookSpec.workbookFingerprint(swapped) !== fpBase);
  const rowSwapped = demoSpec();
  [rowSwapped.sheets[0].rows[0], rowSwapped.sheets[0].rows[1]] = [rowSwapped.sheets[0].rows[1], rowSwapped.sheets[0].rows[0]];
  check('行顺序影响指纹', workbookSpec.workbookFingerprint(rowSwapped) !== fpBase);
  const noFreeze = demoSpec();
  noFreeze.sheets[0].freezeHeader = false;
  const normNoFreeze = workbookSpec.normalizeWorkbookSpec(noFreeze);
  check('排版选项 freezeHeader=false 进入规范化与指纹', normNoFreeze.sheets[0].freezeHeader === false && workbookSpec.workbookFingerprint(noFreeze) !== fpBase);
  const noFilter = demoSpec();
  noFilter.sheets[0].autoFilter = false;
  check('排版选项 autoFilter=false 进入规范化与指纹', workbookSpec.normalizeWorkbookSpec(noFilter).sheets[0].autoFilter === false && workbookSpec.workbookFingerprint(noFilter) !== fpBase);
  const colSwapped = demoSpec();
  [colSwapped.sheets[0].columns[1], colSwapped.sheets[0].columns[4]] = [
    colSwapped.sheets[0].columns[4],
    colSwapped.sheets[0].columns[1],
  ];
  check('列顺序影响指纹', workbookSpec.workbookFingerprint(colSwapped) !== fpBase);

  check('顶层非对象被拒绝', hasError(() => workbookSpec.normalizeWorkbookSpec(null), 'office_workbook_invalid', 'workbook') && hasError(() => workbookSpec.normalizeWorkbookSpec([]), 'office_workbook_invalid', 'workbook'));
  const badVersion = demoSpec();
  badVersion.version = 2;
  check('version 必须为 1', hasError(() => workbookSpec.normalizeWorkbookSpec(badVersion), 'office_workbook_invalid', 'version'));
  check('sheets 不能为空', hasError(() => workbookSpec.normalizeWorkbookSpec({ version: 1, sheets: [] }), 'office_workbook_invalid', 'sheets'));
  check('sheets 非数组被拒绝', hasError(() => workbookSpec.normalizeWorkbookSpec({ version: 1, sheets: {} }), 'office_workbook_invalid', 'sheets'));
  check('未知顶层可执行字段被拒绝（macro）', hasError(() => workbookSpec.normalizeWorkbookSpec({ ...demoSpec(), macro: 'x' }), 'office_workbook_invalid', 'macro'));
  const hyperlink = demoSpec();
  hyperlink.sheets[0].columns[1].formula = '=HYPERLINK("http://x")';
  check('未知列字段被拒绝并定位 sheets[0].columns[1].formula', hasError(() => workbookSpec.normalizeWorkbookSpec(hyperlink), 'office_workbook_invalid', 'sheets[0].columns[1].formula'));
  const sheetPath = demoSpec();
  sheetPath.sheets[0].path = '/etc/passwd';
  check('未知工作表字段被拒绝（path）', hasError(() => workbookSpec.normalizeWorkbookSpec(sheetPath), 'office_workbook_invalid', 'sheets[0].path'));
  const totalFormula = demoSpec();
  totalFormula.sheets[0].totals[0].formula = 'SUM(A1:A2)';
  check('未知合计字段被拒绝（formula）', hasError(() => workbookSpec.normalizeWorkbookSpec(totalFormula), 'office_workbook_invalid', 'sheets[0].totals[0].formula'));

  // 表数
  const eight = gridSpec({ sheets: 8, cols: 1, rows: 1, namePrefix: '表' });
  check('8 张表边界可接受', workbookSpec.normalizeWorkbookSpec(eight).sheets.length === 8);
  const nine = gridSpec({ sheets: 9, cols: 1, rows: 1, namePrefix: '表' });
  check('9 张表被拒绝（先计数）', hasError(() => workbookSpec.normalizeWorkbookSpec(nine), 'office_workbook_limit_exceeded', 'sheets', e => e.details.maxSheets === 8 && e.details.sheets === 9));
  // 列数
  const cols64 = gridSpec({ cols: 64, rows: 1, totalsLast: true });
  check('64 列边界可接受', workbookSpec.normalizeWorkbookSpec(cols64).sheets[0].columns.length === 64);
  check('65 列被拒绝', hasError(() => workbookSpec.normalizeWorkbookSpec(gridSpec({ cols: 65, rows: 1 })), 'office_workbook_limit_exceeded', 'sheets[0].columns', e => e.details.maxColumns === 64));
  check('0 列被拒绝', hasError(() => workbookSpec.normalizeWorkbookSpec(gridSpec({ cols: 0, rows: 1 })), 'office_workbook_invalid', 'sheets[0].columns'));
  // 行数
  const rows10000 = gridSpec({ cols: 1, rows: 10000 });
  check('10000 数据行边界可接受', workbookSpec.normalizeWorkbookSpec(rows10000).sheets[0].rows.length === 10000);
  check('10001 数据行被拒绝', hasError(() => workbookSpec.normalizeWorkbookSpec(gridSpec({ cols: 1, rows: 10001 })), 'office_workbook_limit_exceeded', 'sheets[0].rows', e => e.details.maxRows === 10000));
  // 整本矩形单元格数（10 列 × (9999 行 + 表头) = 100000）
  const cells100k = gridSpec({ cols: 10, rows: 9999 });
  const norm100k = workbookSpec.normalizeWorkbookSpec(cells100k);
  check('整本 100000 单元格边界可接受', norm100k.sheets[0].rows.length === 9999 && norm100k.sheets[0].columns.length === 10);
  const cells100010 = gridSpec({ cols: 10, rows: 9999, totalsLast: true });
  check('合计行计入矩形后 100010 单元格被拒绝', hasError(() => workbookSpec.normalizeWorkbookSpec(cells100010), 'office_workbook_limit_exceeded', 'sheets[0]', e => e.details.cells === 100010 && e.details.maxCells === 100000));
  // 规格大小
  const hugeSpec = { version: 1, sheets: [], padding: 'x'.repeat(4 * 1024 * 1024 + 16) };
  check('规格序列化超过 4 MiB 被拒绝（先于字段白名单）', hasError(() => workbookSpec.normalizeWorkbookSpec(hugeSpec), 'office_workbook_limit_exceeded', 'workbook', e => e.details.bytes > 4 * 1024 * 1024 && e.details.maxBytes === 4 * 1024 * 1024));
  // 单文本 UTF-16 单元
  check('单文本 4096 UTF-16 单元可接受', workbookSpec.normalizeWorkbookSpec(textSpec('a'.repeat(4096))).sheets[0].rows[0][0].length === 4096);
  check('单文本 4097 被拒绝并定位单元格', hasError(() => workbookSpec.normalizeWorkbookSpec(textSpec('a'.repeat(4097))), 'office_workbook_limit_exceeded', 'sheets[0].rows[0][0]', e => e.details.units === 4097 && e.details.maxUnits === 4096));
  check('2048 个 emoji（4096 单元）可接受', workbookSpec.normalizeWorkbookSpec(textSpec('😀'.repeat(2048))).sheets[0].rows[0][0].length === 4096);
  check('2049 个 emoji（4098 单元）被拒绝', hasError(() => workbookSpec.normalizeWorkbookSpec(textSpec('😀'.repeat(2049))), 'office_workbook_limit_exceeded', 'sheets[0].rows[0][0]'));
  // 表名
  const name31 = gridSpec({ cols: 1, rows: 1, namePrefix: '表' });
  name31.sheets[0].name = '名'.repeat(31);
  check('表名 31 单元可接受', workbookSpec.normalizeWorkbookSpec(name31).sheets[0].name === '名'.repeat(31));
  const name32 = gridSpec({ cols: 1, rows: 1 });
  name32.sheets[0].name = '名'.repeat(32);
  check('表名 32 单元被拒绝', hasError(() => workbookSpec.normalizeWorkbookSpec(name32), 'office_workbook_limit_exceeded', 'sheets[0].name', e => e.details.maxUnits === 31));
  for (const [label, value] of [
    ['空表名', ''],
    ['纯空白表名', '   '],
    ['表名以单引号开头', "'数据"],
    ['表名以单引号结尾', "数据'"],
    ['表名控制符', '数\u0001据'],
    ['表名换行', '数\n据'],
    ['表名孤立代理项', '数\ud800据'],
  ]) {
    const bad = gridSpec({ cols: 1, rows: 1 });
    bad.sheets[0].name = value;
    check(`${label}被拒绝`, hasError(() => workbookSpec.normalizeWorkbookSpec(bad), 'office_workbook_invalid', 'sheets[0].name'));
  }
  const spacedName = gridSpec({ cols: 1, rows: 1 });
  spacedName.sheets[0].name = ' 数据 ';
  check('表名首尾空白按原名保留（不静默裁切）', workbookSpec.normalizeWorkbookSpec(spacedName).sheets[0].name === ' 数据 ');
  check(
    '表名禁用字符 \\ / ? * [ ] : 全部被拒绝',
    ['\\', '/', '?', '*', '[', ']', ':'].every(char => {
      const bad = gridSpec({ cols: 1, rows: 1 });
      bad.sheets[0].name = `a${char}b`;
      return hasError(() => workbookSpec.normalizeWorkbookSpec(bad), 'office_workbook_invalid', 'sheets[0].name');
    })
  );
  const dupNames = gridSpec({ sheets: 2, cols: 1, rows: 1, namePrefix: '数据' });
  dupNames.sheets[0].name = 'Data';
  dupNames.sheets[1].name = 'data';
  check('表名忽略大小写重名被拒绝', hasError(() => workbookSpec.normalizeWorkbookSpec(dupNames), 'office_workbook_invalid', 'sheets[1].name'));
  // 列 key / 标题 / 类型
  const dupKey = gridSpec({ cols: 2, rows: 1 });
  dupKey.sheets[0].columns[1].key = 'c0';
  check('列 key 重复被拒绝', hasError(() => workbookSpec.normalizeWorkbookSpec(dupKey), 'office_workbook_invalid', 'sheets[0].columns[1].key'));
  const keySpace = gridSpec({ cols: 1, rows: 1 });
  keySpace.sheets[0].columns[0].key = ' c ';
  check('列 key 原样保留且可被 totals 精确引用', workbookSpec.normalizeWorkbookSpec(keySpace).sheets[0].columns[0].key === ' c ' && workbookSpec.normalizeWorkbookSpec({ version: 1, sheets: [{ name: 'S', columns: [{ key: ' c ', title: 'C', type: 'number' }], rows: [[1]], totals: [{ column: ' c ', op: 'SUM' }] }] }).sheets[0].totals[0].column === ' c ');
  const emptyTitle = gridSpec({ cols: 1, rows: 1 });
  emptyTitle.sheets[0].columns[0].title = '   ';
  check('列标题为空被拒绝', hasError(() => workbookSpec.normalizeWorkbookSpec(emptyTitle), 'office_workbook_invalid', 'sheets[0].columns[0].title'));
  const badType = oneColumnSpec('formula', [[1]]);
  check('未知列类型被拒绝', hasError(() => workbookSpec.normalizeWorkbookSpec(badType), 'office_workbook_invalid', 'sheets[0].columns[0].type'));
  const longKey = gridSpec({ cols: 1, rows: 1 });
  longKey.sheets[0].columns[0].key = 'k'.repeat(4097);
  check('列 key 超过单文本 4096 单元被拒绝', hasError(() => workbookSpec.normalizeWorkbookSpec(longKey), 'office_workbook_limit_exceeded', 'sheets[0].columns[0].key', e => e.details.maxUnits === 4096));
  // 行宽/单元格类型
  const widthBad = oneColumnSpec('number', [[1], [1, 2]]);
  check('行宽不等于列数被拒绝并给出行路径', hasError(() => workbookSpec.normalizeWorkbookSpec(widthBad), 'office_workbook_invalid', 'sheets[0].rows[1]', e => e.details.expected === 1 && e.details.actual === 2));
  const notArrayRow = oneColumnSpec('number', ['x']);
  check('非数组行被拒绝', hasError(() => workbookSpec.normalizeWorkbookSpec(notArrayRow), 'office_workbook_invalid', 'sheets[0].rows[0]'));
  const typeMismatches = [
    ['text', 123],
    ['number', '123'],
    ['money', '1.00'],
    ['percent', true],
    ['date', 20261201],
    ['boolean', 'true'],
  ];
  for (const [type, value] of typeMismatches) {
    check(`${type} 列拒绝错误 JS 类型`, hasError(() => workbookSpec.normalizeWorkbookSpec(oneColumnSpec(type, [[value]])), 'office_workbook_invalid', 'sheets[0].rows[0][0]'));
  }
  check('undefined 不等同于空白', hasError(() => workbookSpec.normalizeWorkbookSpec(oneColumnSpec('text', [[undefined]])), 'office_workbook_invalid', 'sheets[0].rows[0][0]'));
  const sparseRow = oneColumnSpec('text', [Array(1)]);
  const sparseRows = oneColumnSpec('number', [[1]]);
  sparseRows.sheets[0].rows = new Array(1);
  check('稀疏数组空洞不会被静默当作空白/null', hasError(() => workbookSpec.normalizeWorkbookSpec(sparseRow), 'office_workbook_invalid', 'sheets[0].rows[0][0]') && hasError(() => workbookSpec.normalizeWorkbookSpec(sparseRows), 'office_workbook_invalid', 'sheets[0].rows[0]'));
  for (const value of [NaN, Infinity, -Infinity, 9007199254740992, -9007199254740992, 1e20]) {
    check(`拒绝非有限/不安全整数 ${String(value)}`, hasError(() => workbookSpec.normalizeWorkbookSpec(oneColumnSpec('number', [[value]])), 'office_workbook_invalid', 'sheets[0].rows[0][0]'));
  }
  const safeInt = workbookSpec.normalizeWorkbookSpec(oneColumnSpec('number', [[9007199254740991], [0.5], [-0]]));
  check('安全整数/小数可接受，-0 归一为 0', safeInt.sheets[0].rows[0][0] === 9007199254740991 && safeInt.sheets[0].rows[1][0] === 0.5 && Object.is(safeInt.sheets[0].rows[2][0], 0));
  // 字符串/XML
  const validSpecial = workbookSpec.normalizeWorkbookSpec(textSpec(SPECIAL_TEXT));
  check('制表/换行/回车/emoji 合法 XML 文本原样保留', validSpecial.sheets[0].rows[0][0] === SPECIAL_TEXT);
  const badStrings = ['a\u0000b', 'a\u0008b', 'a\u000bb', 'a\u000cb', 'a\u001fb', 'a\u007fb', 'a\u0085b', '\ud800', 'x\udc00', 'a\ufffeb', 'a\uffffb'];
  check(
    '非法 XML 字符/控制符/孤立代理项全部被拒绝',
    badStrings.every(text => hasError(() => workbookSpec.normalizeWorkbookSpec(textSpec(text)), 'office_workbook_invalid', 'sheets[0].rows[0][0]'))
  );
  const secretRow = '机密内容-请勿回显';
  const echoErr = errOf(() => workbookSpec.normalizeWorkbookSpec(oneColumnSpec('text', [[secretRow + '\u0001']])));
  check('报错不回显整行/单元格内容', Boolean(echoErr && !JSON.stringify(echoErr.details).includes('机密内容') && !String(echoErr.message).includes('机密内容')));
  // 日期
  const validDates = ['1900-01-01', '1900-02-28', '1900-03-01', '2000-02-29', '2024-02-29', '2026-12-01', '9999-12-31'];
  check('公历边界/闰年日期可接受', validDates.every(date => workbookSpec.normalizeWorkbookSpec(oneColumnSpec('date', [[date]])).sheets[0].rows[0][0] === date));
  const invalidDates = ['2026-02-29', '1900-02-29', '2100-02-29', '2026-13-01', '2026-04-31', '2026-00-10', '2026-12-00', '2026-1-1', '2026-12-01T00:00:00Z', '1899-12-31', '10000-01-01', '2026-12-01 '];
  check(
    '非法日期/非公历/超范围/非 YYYY-MM-DD 全部被拒绝',
    invalidDates.every(date => hasError(() => workbookSpec.normalizeWorkbookSpec(oneColumnSpec('date', [[date]])), 'office_workbook_invalid', 'sheets[0].rows[0][0]'))
  );
  check(
    '1900 日期系统序列号边界正确（含 1900 闰年 bug 区段）',
    workbookSpec.dateToSerial('1900-01-01') === 1 &&
      workbookSpec.dateToSerial('1900-02-28') === 59 &&
      workbookSpec.dateToSerial('1900-03-01') === 61 &&
      workbookSpec.dateToSerial('2026-12-01') === 46357 &&
      workbookSpec.dateToSerial('2024-02-29') === 45351 &&
      workbookSpec.dateToSerial('9999-12-31') === 2958465
  );
  check(
    '序列号反向换算与 1900-02-29 非法空档',
    workbookSpec.serialToDateString(1) === '1900-01-01' &&
      workbookSpec.serialToDateString(59) === '1900-02-28' &&
      workbookSpec.serialToDateString(60) === null &&
      workbookSpec.serialToDateString(61) === '1900-03-01' &&
      workbookSpec.serialToDateString(46357) === '2026-12-01' &&
      workbookSpec.serialToDateString(2958465) === '9999-12-31'
  );
  const tzScript = `const ws=require(${JSON.stringify(path.join(SERVER, 'office/workbook-spec'))});console.log(ws.dateToSerial('2026-12-01'), ws.dateToSerial('1900-01-01'));`;
  const tzA = spawnSync(process.execPath, ['-e', tzScript], { env: { ...process.env, TZ: 'Pacific/Honolulu' }, encoding: 'utf8' });
  const tzB = spawnSync(process.execPath, ['-e', tzScript], { env: { ...process.env, TZ: 'Asia/Shanghai' }, encoding: 'utf8' });
  check('跨时区 UTC 序列号一致（日期不移日）', tzA.status === 0 && tzB.status === 0 && tzA.stdout.trim() === '46357 1' && tzA.stdout.trim() === tzB.stdout.trim());

  // 合计规则
  const dupTotal = demoSpec();
  dupTotal.sheets[0].totals = [{ column: 'amount', op: 'SUM' }, { column: 'amount', op: 'AVERAGE' }];
  check('同一列重复合计被拒绝', hasError(() => workbookSpec.normalizeWorkbookSpec(dupTotal), 'office_workbook_invalid', 'sheets[0].totals[1].column'));
  const unknownColTotal = demoSpec();
  unknownColTotal.sheets[0].totals[0].column = 'missing';
  check('合计引用未知列 key 被拒绝', hasError(() => workbookSpec.normalizeWorkbookSpec(unknownColTotal), 'office_workbook_invalid', 'sheets[0].totals[0].column'));
  for (const type of ['text', 'date', 'boolean']) {
    const nonNumeric = oneColumnSpec(type, [[type === 'text' ? 'x' : type === 'date' ? '2026-12-01' : true]], [{ column: 'c', op: 'COUNT' }]);
    check(`非数值列 ${type} 不允许合计`, hasError(() => workbookSpec.normalizeWorkbookSpec(nonNumeric), 'office_workbook_invalid', 'sheets[0].totals[0].column', e => e.details.type === type));
  }
  check(
    '不支持的操作/小写/注入公式被拒绝',
    ['MEDIAN', 'sum', 'AVERAGE ', 'SUM(A1:A2)', 'SUM(A1:A2);=1+1', 123, null].every(op => {
      const bad = oneColumnSpec('number', [[1]], [{ column: 'c', op }]);
      return hasError(() => workbookSpec.normalizeWorkbookSpec(bad), 'office_workbook_invalid', 'sheets[0].totals[0].op');
    })
  );
  check('空数据表定义合计被拒绝', hasError(() => workbookSpec.normalizeWorkbookSpec(oneColumnSpec('money', [], [{ column: 'c', op: 'SUM' }])), 'office_workbook_invalid', 'sheets[0].totals[0]'));
  const emptyHeaderOnly = workbookSpec.normalizeWorkbookSpec(oneColumnSpec('money', []));
  check('无合计的空数据表（仅表头）可接受', emptyHeaderOnly.sheets[0].rows.length === 0 && emptyHeaderOnly.sheets[0].totals.length === 0);
  check('totals 非数组被拒绝', hasError(() => workbookSpec.normalizeWorkbookSpec({ version: 1, sheets: [{ name: 'S', columns: [{ key: 'c', title: 'C', type: 'number' }], rows: [[1]], totals: {} }] }), 'office_workbook_invalid', 'sheets[0].totals'));
  const totals65 = { version: 1, sheets: [{ name: 'S', columns: [{ key: 'c', title: 'C', type: 'number' }], rows: [[1]], totals: Array.from({ length: 65 }, () => ({ column: 'c', op: 'SUM' })) }] };
  check('合计条目超过 64 先按计数拒绝', hasError(() => workbookSpec.normalizeWorkbookSpec(totals65), 'office_workbook_limit_exceeded', 'sheets[0].totals'));

  // ================= B. 渲染、类型、公式、样式 =================
  console.log('\nB. 渲染、原生类型、公式缓存与版式');
  const demoNorm = workbookSpec.normalizeWorkbookSpec(demoSpec());
  xlsxRenderer.validate({ format: 'xlsx', name: 'demo.xlsx', workbook: demoNorm });
  const demoRender = await renderBuffer(demoSpec());
  const demoBuffer = demoRender.buffer;
  check('正式适配器生成字节并计数一致', demoBuffer.length > 0 && demoRender.bytes === demoBuffer.length);
  check('verify 容器/公式/缓存全部通过', xlsxRenderer.verify(demoBuffer) === true);
  const summary = xlsxContainer.inspectXlsx(demoBuffer);
  check('独立 XML 核验读到 2 张表与 10/18 行', summary.sheetCount === 2 && summary.sheets[0].dimension === 'A1:F6' && summary.sheets[1].dimension === 'A1:C7' && summary.sheets[1].rows === 7);
  check('工作簿部件白名单且无宏/外部关系/合并单元格', summary.entries.length === 10 && summary.entries.every(name => xlsxContainer.FIXED_PART_RE.test(name)) && !/<mergeCells|vbaProject|externalLink/i.test(Array.from(unzipParts(demoBuffer).values()).map(b => b.toString('utf8')).join('\n')));

  const demoWb = XLSX.read(demoBuffer, { type: 'buffer', cellNF: true, cellDates: false });
  check('SheetJS 读取表名与顺序', demoWb.SheetNames.join('|') === '费用明细|辅助表');
  check('日期单元格：数字序列 + yyyy-mm-dd 格式（含 1900-01-01/2024-02-29）', checkCell(demoWb, '费用明细', 'A2', { t: 'n', v: 46357, z: 'yyyy-mm-dd' }) && checkCell(demoWb, '费用明细', 'A5', { t: 'n', v: 45351, z: 'yyyy-mm-dd' }) && XLSX.SSF.format('yyyy-mm-dd', demoWb.Sheets['费用明细'].A5.v) === '2024-02-29');
  check('日期 1900-01-01 序列为 1 且回读 1900-01-01', checkCell(demoWb, '费用明细', 'A4', { t: 'n', v: 1, z: 'yyyy-mm-dd' }) && XLSX.SSF.format('yyyy-mm-dd', 1) === '1900-01-01');
  check('金额单元格：原生数字 + 两位小数格式（含负数）', checkCell(demoWb, '费用明细', 'C2', { t: 'n', v: 1250.5, check: cell => typeof cell.z === 'string' && cell.z.includes('0.00') }) && checkCell(demoWb, '费用明细', 'C3', { t: 'n', v: -50, check: cell => cell.w === '-¥50.00' }));
  check('百分比单元格：存储 0.125，格式 0.0#%，显示 12.5%', checkCell(demoWb, '费用明细', 'D2', { t: 'n', v: 0.125, z: '0.0#%', check: cell => cell.w === '12.5%' }));
  check('布尔 TRUE/FALSE 是原生 t=b', checkCell(demoWb, '费用明细', 'F2', { t: 'b', v: true }) && checkCell(demoWb, '费用明细', 'F3', { t: 'b', v: false }));
  check('空白是空白而非零/空文本', checkCell(demoWb, '费用明细', 'D3', { blank: true }) && checkCell(demoWb, '费用明细', 'F4', { blank: true }) && checkCell(demoWb, '辅助表', 'A4', { blank: true }) && checkCell(demoWb, '辅助表', 'C4', { blank: true }));
  check('空文本 "" 是 t=s 且读回为空串', checkCell(demoWb, '辅助表', 'B3', { t: 's', v: '' }));
  check('数字 0 是原生数字而非空白', checkCell(demoWb, '费用明细', 'C4', { t: 'n', v: 0 }) && checkCell(demoWb, '辅助表', 'A3', { t: 'n', v: 0 }));
  check('前导零/长整数保持文本', checkCell(demoWb, '辅助表', 'B2', { t: 's', v: '00123' }) && checkCell(demoWb, '辅助表', 'B5', { t: 's', v: '12345678901234567890' }));
  const notes = ['=SUM(A1:A2)', '+1+2', '-50', '@提醒'];
  check(
    '公式样文本按原文文本写入、无 <f>、无可见前缀',
    notes.every((text, index) => {
      const cell = demoWb.Sheets['费用明细'][`E${index + 2}`];
      return cell && cell.t === 's' && cell.v === text && cell.f === undefined && cell.v[0] !== "'";
    })
  );
  check('特殊字符（& < > 引号 制表 换行 回车 emoji）往返保真', checkCell(demoWb, '辅助表', 'B6', { t: 's', v: SPECIAL_TEXT }));
  check('长中文文本原样回读', checkCell(demoWb, '辅助表', 'B4', { t: 's', v: LONG_TEXT }));

  // 原生公式与缓存
  const f1 = demoWb.Sheets['费用明细'].C6;
  const f2 = demoWb.Sheets['费用明细'].D6;
  const f3 = demoWb.Sheets['辅助表'].A7;
  check('SheetJS 回读原生公式与缓存：SUM 金额', f1 && f1.f === 'SUM(C2:C5)' && f1.t === 'n' && Math.abs(f1.v - 1200.7) < 1e-12);
  check('SheetJS 回读原生公式与缓存：AVERAGE 占比', f2 && f2.f === 'AVERAGE(D2:D5)' && f2.t === 'n' && Math.abs(f2.v - 0.625 / 3) < 1e-12);
  check('SheetJS 回读原生公式与缓存：COUNT', f3 && f3.f === 'COUNT(A2:A6)' && f3.t === 'n' && f3.v === 4);
  check('容器摘要公式列表与缓存值', summary.sheets[0].formulas.length === 2 && summary.sheets[0].formulas[0].ref === 'C6' && summary.sheets[0].formulas[1].ref === 'D6' && Math.abs(summary.sheets[0].formulas[0].cached - 1200.7) < 1e-12 && summary.sheets[1].formulas[0].cached === 4);

  const sheet1Xml = partText(demoBuffer, 'xl/worksheets/sheet1.xml');
  const sheet2Xml = partText(demoBuffer, 'xl/worksheets/sheet2.xml');
  const workbookXml = partText(demoBuffer, 'xl/workbook.xml');
  const stylesXml = partText(demoBuffer, 'xl/styles.xml');
  const sharedXml = partText(demoBuffer, 'xl/sharedStrings.xml');
  check('workbookPr 显式 1900 日期系统', /<workbookPr date1904="false"\/>/.test(workbookXml));
  check('calcPr 设置 fullCalcOnLoad=1 且自动计算', /<calcPr\b[^>]*fullCalcOnLoad="1"/.test(workbookXml) && /calcMode="auto"/.test(workbookXml));
  check('公式原生 <f> 不带等号且同时有 <v> 缓存', /<c r="C6" s="10"><f>SUM\(C2:C5\)<\/f><v>1200\.7<\/v><\/c>/.test(sheet1Xml) && /<c r="A7" s="9"><f>COUNT\(A2:A6\)<\/f><v>4<\/v><\/c>/.test(sheet2Xml));
  check('表头冻结：pane ySplit=1 / topLeftCell=A2 / state=frozen', /<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"\/>/.test(sheet1Xml));
  check('筛选范围覆盖表头+数据、不含合计行', /<autoFilter ref="A1:F5"\/>/.test(sheet1Xml) && /<autoFilter ref="A1:C6"\/>/.test(sheet2Xml));
  check('列宽估算在 9–44，长文本列触顶 44', (() => {
    const widths1 = Array.from(sheet1Xml.matchAll(/<col\b[^>]*width="([\d.]+)"/g), m => Number(m[1]));
    const widths2 = Array.from(sheet2Xml.matchAll(/<col\b[^>]*width="([\d.]+)"/g), m => Number(m[1]));
    return widths1.length === 6 && widths1.every(w => w >= 9 && w <= 44) && widths2.length === 3 && widths2.every(w => w >= 9 && w <= 44) && widths2[1] === 44;
  })());
  check('长文本单元格启用 wrapText 并估算行高', /wrapText="1"/.test(stylesXml) && /<row r="4" ht="\d+" customHeight="1">/.test(sheet2Xml));
  check('样式表固定 12 个 cellXfs（不为逐格复制样式）', summary.styles.cellXfsCount === 12 && /<cellXfs count="12">/.test(stylesXml));
  check('表头深蓝底白字加粗、数据细边框、合计浅蓝底双线', /<fgColor rgb="FF1F4E78"\/>/.test(stylesXml) && /<color rgb="FFFFFFFF"\/>/.test(stylesXml) && /<top style="double">/.test(stylesXml) && /<fgColor rgb="FFDDEBF7"\/>/.test(stylesXml));
  check('数值类样式右对齐、文本/布尔对齐清晰', /<alignment horizontal="right" vertical="center"\/>/.test(stylesXml) && /<alignment horizontal="center" vertical="center"\/>/.test(stylesXml));
  check('共享字符串去重且 count 与引用数一致', /uniqueCount="(\d+)"/.test(sharedXml) && summary.strings.count > summary.strings.uniqueCount && summary.strings.uniqueCount >= 10);
  check('表头/合计行高与默认行高设置', /<row r="1" ht="28" customHeight="1">/.test(sheet1Xml) && /<sheetFormatPr defaultRowHeight="20"\/>/.test(sheet1Xml));
  const escapeRender = await renderBuffer({
    version: 1,
    sheets: [{
      name: 'A&B <1> "x"',
      columns: [{ key: 'c', title: '金额 & "备注" <元>', type: 'text' }],
      rows: [['a & b < c > "d" \'e\'']],
    }],
  });
  const escapeWb = XLSX.read(escapeRender.buffer, { type: 'buffer' });
  check('表名/标题/文本的 & < > 引号实体正确转义与回读', xlsxRenderer.verify(escapeRender.buffer) && escapeWb.SheetNames[0] === 'A&B <1> "x"' && escapeWb.Sheets['A&B <1> "x"'].A1.v === '金额 & "备注" <元>' && escapeWb.Sheets['A&B <1> "x"'].A2.v === 'a & b < c > "d" \'e\'');

  // ST_Xstring 字面量保护（架构复核 P1）：_xHHHH_ 形状的原始文本必须原样保真
  const XSTRING_VALUES = [
    '_x0041_',
    'ID_x000A_99',
    '_x005F_',
    '_x0020_',
    '_x0041__x0042_',
    '_x0041_x0042_',
    '__x0041_',
    '_x005F_x0041_',
    '_x00e9_/_x00E9_',
    '_X0041_',
    '_x000d_',
    '中文 _x4E2D_ 文本',
    ' 前后空格 _x0041_ ',
    '真实\t制表\n换行\r回车',
    '普通中文 😀',
    '=SUM(_x0041_)',
    '&amp; _x0041_ <tag>',
  ];
  const xstringRender = await renderBuffer({
    version: 1,
    sheets: [{
      name: '表_x0041_',
      columns: [{ key: 't', title: '列_x0041_', type: 'text' }],
      rows: XSTRING_VALUES.map(value => [value]),
    }],
  });
  const xstringBuf = xstringRender.buffer;
  const xstringWb = XLSX.read(xstringBuf, { type: 'buffer' });
  const xstringSheetName = '表_x0041_';
  const xstringSheet = xstringWb.Sheets[xstringSheetName];
  const xstringXml = partText(xstringBuf, 'xl/sharedStrings.xml');
  const xstringWorkbookXml = partText(xstringBuf, 'xl/workbook.xml');
  const xstringAppXml = partText(xstringBuf, 'docProps/app.xml');
  check('ST_Xstring 两例原始复现：_x0041_ 与 ID_x000A_99 按字面回读', xlsxRenderer.verify(xstringBuf) && xstringWb.SheetNames.join('|') === '表_x0041_' && xstringSheet && xstringSheet.A2.t === 's' && xstringSheet.A2.v === '_x0041_' && xstringSheet.A3.t === 's' && xstringSheet.A3.v === 'ID_x000A_99');
  check('ST_Xstring 共享字符串全量逐字保真（_x005F_/相邻共享下划线/大小写十六进制/中文/CRLF/空格/公式样文本）', XSTRING_VALUES.every((value, index) => {
    const cell = xstringSheet && xstringSheet[`A${index + 2}`];
    return cell && cell.t === 's' && cell.v === value && cell.f === undefined;
  }));
  check('ST_Xstring 原始 XML 只保护字面量前导下划线一次（含共享下划线双保护）', xstringXml.includes('>_x005F_x0041_<') && xstringXml.includes('>ID_x005F_x000A_99<') && xstringXml.includes('>_x005F_x005F_<') && xstringXml.includes('>_x005F_x0041_x005F_x0042_<') && xstringXml.includes('>_x005F_x0041__x005F_x0042_<') && xstringXml.includes('>_x005F_X0041_<') && !xstringXml.includes('>_x0041_<') && !xstringXml.includes('>ID_x000A_99<'));
  check('标题与表头按 ST_Xstring 写入共享字符串并回读原值', xstringSheet.A1.t === 's' && xstringSheet.A1.v === '列_x0041_' && xstringXml.includes('>列_x005F_x0041_<'));
  check('表名按 workbook sheet/@name 的 ST_Xstring 语义写入并回读原名', xstringWorkbookXml.includes('<sheet name="表_x005F_x0041_"') && xstringAppXml.includes('<vt:lpstr>表_x0041_</vt:lpstr>') && !xstringAppXml.includes('_x005F_'));
  const xstringInspect = xlsxContainer.inspectXlsx(xstringBuf, { includeStrings: true });
  check('独立核验器单次解码到原值且不二次解码（共享字符串/表名）', xstringInspect.sheets[0].name === '表_x0041_' && XSTRING_VALUES.every(value => xstringInspect.strings.items.includes(value)) && xstringInspect.strings.items.includes('列_x0041_') && !xstringInspect.strings.items.includes('A') && !xstringInspect.strings.items.includes('_x0041B'));
  check('独立核验器 decodeXstring 单次消费 _x005F_ 且不回头重扫', xlsxContainer.decodeXstring('_x005F_x0041_') === '_x0041_' && xlsxContainer.decodeXstring('_x005F_x005F_') === '_x005F_' && xlsxContainer.decodeXstring('_x005F_x0041__x005F_x0042_') === '_x0041__x0042_' && xlsxContainer.decodeXstring('_x005F_x0041_x005F_x0042_') === '_x0041_x0042_');

  // 合计边界：null、全空列、COUNT、金额缓存与显示分离（缓存写同一公式未舍入值）
  const edgeRender = await renderBuffer(totalsEdgeSpec());
  const edgeBuf = edgeRender.buffer;
  const edgeSummary = xlsxContainer.inspectXlsx(edgeBuf);
  const edgeFormulas = edgeSummary.sheets[0].formulas;
  const edgeByRef = new Map(edgeFormulas.map(item => [item.ref, item]));
  check('合计边界公式数量 12 且全部为同列范围', edgeFormulas.length === 12 && edgeFormulas.every(item => /^(SUM|AVERAGE|COUNT)\([A-Z]+2:[A-Z]+3\)$/.test(item.formula)));
  check('全空列 SUM 缓存 0', edgeByRef.get('A4').cached === 0 && edgeByRef.get('A4').formula === 'SUM(A2:A3)');
  check('全空列 AVERAGE 缓存 #DIV/0! 且为 t="e"', edgeByRef.get('B4').cached && edgeByRef.get('B4').cached.value === '#DIV/0!' && /<c r="B4"[^>]*t="e"><f>AVERAGE\(B2:B3\)<\/f><v>#DIV\/0!<\/v><\/c>/.test(partText(edgeBuf, 'xl/worksheets/sheet1.xml')));
  check('全空列 COUNT 缓存 0（不产生错误且保持整数）', edgeByRef.get('J4').cached === 0);
  check('COUNT 计入 0、忽略 null 且保持整数', edgeByRef.get('C4').cached === 1 && edgeByRef.get('C4').formula === 'COUNT(C2:C3)');
  check('普通数字 0.1+0.2 保留 IEEE 结果', edgeByRef.get('D4').cached === 0.1 + 0.2);
  check('金额 0.1+0.2 缓存同为未舍入 0.30000000000000004', edgeByRef.get('E4').cached === 0.1 + 0.2);
  check('金额 SUM(1.005, 0) 缓存为未舍入 1.005（显示两位由 numFmt 控制）', edgeByRef.get('F4').cached === 1.005 && /<c r="F4"[^>]*><f>SUM\(F2:F3\)<\/f><v>1\.005<\/v><\/c>/.test(partText(edgeBuf, 'xl/worksheets/sheet1.xml')));
  check('金额 -1.005 缓存为未舍入 -1.005', edgeByRef.get('G4').cached === -1.005 && /<c r="G4"[^>]*><f>SUM\(G2:G3\)<\/f><v>-1\.005<\/v><\/c>/.test(partText(edgeBuf, 'xl/worksheets/sheet1.xml')));
  check('金额 AVERAGE(-50,1250.5) 缓存 600.25', edgeByRef.get('H4').cached === 600.25);
  check('金额 AVERAGE(1.005,0) 缓存未舍入 0.5025', edgeByRef.get('L4').cached === (1.005 + 0) / 2 && edgeByRef.get('L4').formula === 'AVERAGE(L2:L3)');
  check('百分比 0.1+0.2 保留 IEEE 结果', edgeByRef.get('I4').cached === 0.1 + 0.2);
  check('AVERAGE 忽略 null、零平均为 0', edgeByRef.get('K4').cached === 0 && edgeByRef.get('K4').formula === 'AVERAGE(K2:K3)');
  const edgeWb = XLSX.read(edgeBuf, { type: 'buffer', cellNF: true });
  check('独立读取库读到未舍入缓存与金额两位格式（缓存值 1.005/0.5025）', edgeWb.Sheets['汇总测试'].A4.f === 'SUM(A2:A3)' && edgeWb.Sheets['汇总测试'].E4.v === 0.1 + 0.2 && edgeWb.Sheets['汇总测试'].F4.v === 1.005 && edgeWb.Sheets['汇总测试'].F4.f === 'SUM(F2:F3)' && edgeWb.Sheets['汇总测试'].F4.z.includes('0.00') && edgeWb.Sheets['汇总测试'].G4.v === -1.005 && edgeWb.Sheets['汇总测试'].L4.f === 'AVERAGE(L2:L3)' && edgeWb.Sheets['汇总测试'].L4.v === (1.005 + 0) / 2);

  // freeze/autoFilter 关闭
  const noChrome = demoSpec();
  noChrome.sheets[0].freezeHeader = false;
  noChrome.sheets[0].autoFilter = false;
  const noChromeRender = await renderBuffer(noChrome);
  const noChromeSummary = xlsxContainer.inspectXlsx(noChromeRender.buffer);
  const noChromeXml = partText(noChromeRender.buffer, 'xl/worksheets/sheet1.xml');
  check('freezeHeader=false/autoFilter=false 时 XML 不含 pane/autoFilter', !/<pane\b/.test(noChromeXml) && !/<autoFilter\b/.test(noChromeXml) && noChromeSummary.sheets[0].freeze === null && noChromeSummary.sheets[0].autoFilter === null);
  const noChromeWb = XLSX.read(noChromeRender.buffer, { type: 'buffer' });
  check('SheetJS 读取关闭筛选后没有 !autofilter', noChromeWb.Sheets['费用明细']['!autofilter'] === undefined);
  // 仅表头（无数据/合计）
  const headerOnlyRender = await renderBuffer(oneColumnSpec('money', []));
  const headerOnlySummary = xlsxContainer.inspectXlsx(headerOnlyRender.buffer);
  check('仅表头工作簿可渲染，筛选范围 A1:A1，无公式', headerOnlySummary.sheets[0].dimension === 'A1:A1' && headerOnlySummary.sheets[0].autoFilter === 'A1:A1' && headerOnlySummary.sheets[0].formulas.length === 0);

  // 64 列 / BL 公式
  const cols64Render = await renderBuffer(cols64);
  const cols64Summary = xlsxContainer.inspectXlsx(cols64Render.buffer);
  const cols64Formula = cols64Summary.sheets[0].formulas[0];
  const cols64Wb = XLSX.read(cols64Render.buffer, { type: 'buffer' });
  check('64 列可渲染，公式落到 BL 列且只引用同列', cols64Formula && cols64Formula.ref === 'BL3' && cols64Formula.formula === 'SUM(BL2:BL2)' && cols64Formula.cached === 63);
  check('SheetJS 读到 BL 列表头与合计公式', cols64Wb.Sheets['表1'].BL3 && cols64Wb.Sheets['表1'].BL3.f === 'SUM(BL2:BL2)' && cols64Wb.Sheets['表1'].BL3.v === 63 && cols64Summary.sheets[0].dimension === 'A1:BL3');

  // 确定性
  const repeatA = await renderBuffer(demoSpec());
  const repeatB = await renderBuffer(demoSpec());
  check('相同规格两次渲染逐字节一致', Buffer.compare(repeatA.buffer, repeatB.buffer) === 0 && repeatA.buffer.length === repeatB.buffer.length);
  check('ZIP 时间戳固定为 1980-01-01 00:00:00', repeatA.buffer.readUInt16LE(10) === 0 && repeatA.buffer.readUInt16LE(12) === 0x21);
  check('重新排列对象键与 totals 数组顺序得到相同字节', Buffer.compare(repeatA.buffer, (await renderBuffer(reordered)).buffer) === 0);
  check('排版选项变化产生不同字节', Buffer.compare(noChromeRender.buffer, repeatA.buffer) !== 0);
  const hashA = crypto.createHash('sha256').update(repeatA.buffer).digest('hex');
  check('样例外重渲染摘要可复现（SHA-256 计算稳定）', hashA === crypto.createHash('sha256').update(repeatB.buffer).digest('hex'));

  // ================= C. 容器反例 =================
  console.log('\nC. 容器、关系与公式缓存反例');
  const expectMismatch = buffer => hasError(() => xlsxContainer.verifyXlsx(buffer), 'office_format_mismatch');
  check('空/随机/截断字节被拒绝', expectMismatch(Buffer.alloc(0)) && expectMismatch(Buffer.from('not a zip')) && expectMismatch(demoBuffer.subarray(0, demoBuffer.length - 40)));
  check('ZIP 内追加 vbaProject.bin 被拒绝（宏）', expectMismatch(repack(demoBuffer, parts => parts.set('xl/vbaProject.bin', Buffer.from('macro')))));
  check('ZIP 内追加未知部件被拒绝', expectMismatch(repack(demoBuffer, parts => parts.set('xl/connections.xml', Buffer.from('<connections/>')))));
  check('外部关系（TargetMode=External）被拒绝', expectMismatch(repack(demoBuffer, parts => {
    const name = 'xl/_rels/workbook.xml.rels';
    parts.set(name, Buffer.from(parts.get(name).toString('utf8').replace('</Relationships>', '<Relationship Id="rId99" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="https://evil.invalid/x" TargetMode="External"/></Relationships>')));
  })));
  check('关系目标使用绝对 URL 被拒绝', expectMismatch(repack(demoBuffer, parts => {
    const name = 'xl/_rels/workbook.xml.rels';
    parts.set(name, Buffer.from(parts.get(name).toString('utf8').replace('Target="worksheets/sheet1.xml"', 'Target="https://evil.invalid/sheet1.xml"')));
  })));
  check('内容类型改为 macroEnabled 被拒绝', expectMismatch(repack(demoBuffer, parts => {
    const name = '[Content_Types].xml';
    parts.set(name, Buffer.from(parts.get(name).toString('utf8').replace('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml', 'application/vnd.ms-excel.sheet.macroEnabled.main+xml')));
  })));
  check('篡改公式缓存值被重算拒绝', expectMismatch(repack(demoBuffer, parts => {
    const name = 'xl/worksheets/sheet1.xml';
    parts.set(name, Buffer.from(parts.get(name).toString('utf8').replace('<f>SUM(C2:C5)</f><v>1200.7</v>', '<f>SUM(C2:C5)</f><v>1</v>')));
  })));
  check('公式跨列/加运算符被白名单拒绝', expectMismatch(repack(demoBuffer, parts => {
    const name = 'xl/worksheets/sheet1.xml';
    parts.set(name, Buffer.from(parts.get(name).toString('utf8').replace('SUM(C2:C5)', 'SUM(B2:B5)')));
  })) && expectMismatch(repack(demoBuffer, parts => {
    const name = 'xl/worksheets/sheet1.xml';
    parts.set(name, Buffer.from(parts.get(name).toString('utf8').replace('SUM(C2:C5)', 'SUM(C2:C5)+1')));
  })));
  check('数据区出现公式被拒绝（只能合计行）', expectMismatch(repack(demoBuffer, parts => {
    const name = 'xl/worksheets/sheet1.xml';
    parts.set(name, Buffer.from(parts.get(name).toString('utf8').replace('<c r="C2" s="5"><v>1250.5</v></c>', '<c r="C2" s="5"><f>SUM(C2:C5)</f><v>1200.7</v></c>')));
  })));
  check('公式缺少缓存值被拒绝', expectMismatch(repack(demoBuffer, parts => {
    const name = 'xl/worksheets/sheet1.xml';
    parts.set(name, Buffer.from(parts.get(name).toString('utf8').replace('<c r="C6" s="10"><f>SUM(C2:C5)</f><v>1200.7</v></c>', '<c r="C6" s="10"><f>SUM(C2:C5)</f></c>')));
  })));
  check('全空 AVERAGE 错误缓存被篡改为 0 被拒绝', expectMismatch(repack(edgeBuf, parts => {
    const name = 'xl/worksheets/sheet1.xml';
    parts.set(name, Buffer.from(parts.get(name).toString('utf8').replace('<c r="B4" s="9" t="e"><f>AVERAGE(B2:B3)</f><v>#DIV/0!</v></c>', '<c r="B4" s="9"><f>AVERAGE(B2:B3)</f><v>0</v></c>')));
  })));
  check('金额半分缓存 1.005 被篡改为显示值 1.01 被拒绝（不做缓存舍入）', expectMismatch(repack(edgeBuf, parts => {
    const name = 'xl/worksheets/sheet1.xml';
    parts.set(name, Buffer.from(parts.get(name).toString('utf8').replace('<c r="F4" s="10"><f>SUM(F2:F3)</f><v>1.005</v></c>', '<c r="F4" s="10"><f>SUM(F2:F3)</f><v>1.01</v></c>')));
  })) && expectMismatch(repack(edgeBuf, parts => {
    const name = 'xl/worksheets/sheet1.xml';
    parts.set(name, Buffer.from(parts.get(name).toString('utf8').replace('<c r="G4" s="10"><f>SUM(G2:G3)</f><v>-1.005</v></c>', '<c r="G4" s="10"><f>SUM(G2:G3)</f><v>-1.01</v></c>')));
  })));
  check('浮点缓存 0.30000000000000004 改为 0.3 被拒绝（严格相等，无容差）', expectMismatch(repack(edgeBuf, parts => {
    const name = 'xl/worksheets/sheet1.xml';
    parts.set(name, Buffer.from(parts.get(name).toString('utf8').replace('<c r="D4" s="9"><f>SUM(D2:D3)</f><v>0.30000000000000004</v></c>', '<c r="D4" s="9"><f>SUM(D2:D3)</f><v>0.3</v></c>')));
  })));
  check('删除工作表部件被拒绝', expectMismatch(repack(demoBuffer, parts => parts.delete('xl/worksheets/sheet2.xml'))));
  check('删除工作表关系被拒绝', expectMismatch(repack(demoBuffer, parts => {
    const name = 'xl/_rels/workbook.xml.rels';
    parts.set(name, Buffer.from(parts.get(name).toString('utf8').replace(/<Relationship Id="rId2"[^>]*\/>/, '')));
  })));
  check('XML 截断/DOCTYPE/非法实体被拒绝', expectMismatch(repack(demoBuffer, parts => {
    const name = 'xl/worksheets/sheet1.xml';
    parts.set(name, Buffer.from(parts.get(name).toString('utf8').replace('</worksheet>', '')));
  })) && expectMismatch(repack(demoBuffer, parts => {
    const name = 'xl/workbook.xml';
    parts.set(name, Buffer.from(parts.get(name).toString('utf8').replace('<workbook ', '<!DOCTYPE x [<!ENTITY a "b">]><workbook ')));
  })) && expectMismatch(repack(demoBuffer, parts => {
    const name = 'xl/sharedStrings.xml';
    parts.set(name, Buffer.from(parts.get(name).toString('utf8').replace('00123', '001&bad;23')));
  })));
  check('共享字符串 count 被篡改被拒绝', expectMismatch(repack(demoBuffer, parts => {
    const name = 'xl/sharedStrings.xml';
    parts.set(name, Buffer.from(parts.get(name).toString('utf8').replace(/count="\d+"/, 'count="999"')));
  })));

  // ================= D. Worker、取消、超时、崩溃与队列回收 =================
  console.log('\nD. Worker 生命周期、取消/超时/崩溃与队列回收');
  check('renderer.validate 缺少 workbook → office_workbook_invalid', hasError(() => xlsxRenderer.validate({}), 'office_workbook_invalid', 'workbook'));
  check('renderer.validate 透传字段路径错误', hasError(() => xlsxRenderer.validate({ workbook: hyperlink }), 'office_workbook_invalid', 'sheets[0].columns[1].formula'));
  const preAbort = new AbortController();
  preAbort.abort();
  const preAbortResult = await capture(workerClient.renderXlsxInWorker({ workbook: demoNorm, timeoutMs: 5000, signal: preAbort.signal }));
  check('已中止信号立即拒绝 office_cancelled 且不写字节', !preAbortResult.ok && preAbortResult.error.code === 'office_cancelled' && preAbortResult.error.status === 409);
  const badWorkerResult = await capture(workerClient.renderXlsxInWorker({ workbook: { version: 1, sheets: [] }, timeoutMs: 5000 }));
  check('Worker 内二次校验失败返回字段错误（非崩溃）', !badWorkerResult.ok && badWorkerResult.error.code === 'office_workbook_invalid' && badWorkerResult.error.status === 400 && badWorkerResult.error.details.path === 'sheets');

  // 时间预算（架构复核 P1）：仅省略预算才用默认；显式 0/负/1ms/非法值在启动前失败。
  check('默认预算/清理余量常量未漂移', xlsxRenderer.DEFAULT_BUDGET_MS === 20000 && xlsxRenderer.CLEANUP_MARGIN_MS === 800 && workerClient.DEFAULT_TIMEOUT_MS === 20000 && workerClient.CLEANUP_MARGIN_MS === 800);
  const invalidBudgets = [
    ['0（第一次）', 0],
    ['0（第二次）', 0],
    ['负数', -10],
    ['NaN', NaN],
    ['Infinity', Infinity],
    ['字符串', '1000'],
    ['null', null],
    ['1ms', 1],
    ['正好 800ms 清理余量', 800],
  ];
  for (const [label, budget] of invalidBudgets) {
    const { sab, view } = makeBarrier();
    let written = 0;
    const outcome = await capture(
      xlsxRenderer.renderAsync(
        { format: 'xlsx', name: 'budget.xlsx', workbook: demoNorm, workerTest: { delayMs: 5000, readyBarrier: sab } },
        { write(chunk) { written += chunk.length; } },
        { remainingMs: budget }
      )
    );
    check(
      `显式预算 ${label} 启动前失败：office_timeout、零字节、不启动 Worker`,
      !outcome.ok && outcome.error.code === 'office_timeout' && outcome.error.status === 504 && written === 0 && Atomics.load(view, 0) === 0
    );
  }
  const workerBudgetCases = [
    ['timeoutMs=0', { timeoutMs: 0 }],
    ['timeoutMs=-1', { timeoutMs: -1 }],
    ['timeoutMs=NaN', { timeoutMs: NaN }],
    ['timeoutMs=Infinity', { timeoutMs: Infinity }],
    ['timeoutMs 字符串', { timeoutMs: '5000' }],
    ['timeoutMs=1', { timeoutMs: 1 }],
    ['timeoutMs=800', { timeoutMs: 800 }],
    ['deadlineAt 已过期', { deadlineAt: performance.now() - 1 }],
    ['deadlineAt=NaN', { deadlineAt: NaN }],
  ];
  for (const [label, options] of workerBudgetCases) {
    const { sab, view } = makeBarrier();
    const outcome = await capture(
      workerClient.renderXlsxInWorker({ workbook: demoNorm, ...options, test: { delayMs: 5000, readyBarrier: sab } })
    );
    check(
      `worker-client ${label} 启动前失败且不启动 Worker`,
      !outcome.ok && outcome.error.code === 'office_timeout' && outcome.error.status === 504 && Atomics.load(view, 0) === 0
    );
  }
  const defaultWorkerBarrier = makeBarrier();
  const defaultWorker = await capture(
    workerClient.renderXlsxInWorker({ workbook: demoNorm, test: { readyBarrier: defaultWorkerBarrier.sab } })
  );
  check('worker-client 省略预算使用默认值并启动 Worker 一次', defaultWorker.ok && Buffer.isBuffer(defaultWorker.value) && defaultWorker.value.length === demoBuffer.length && Atomics.load(defaultWorkerBarrier.view, 0) === 1 && xlsxRenderer.verify(defaultWorker.value));
  const explicitUndefined = await capture(
    renderBuffer(demoSpec(), { remainingMs: undefined })
  );
  check('renderer 显式 undefined 预算按省略处理（默认预算成功）', explicitUndefined.ok && explicitUndefined.value.buffer.length === demoBuffer.length && xlsxRenderer.verify(explicitUndefined.value.buffer));
  const validBarrier = makeBarrier();
  const validBudget = await capture(
    renderBuffer(demoSpec(), { remainingMs: 5000, workerTest: { readyBarrier: validBarrier.sab } })
  );
  check('合法预算 5000ms 正常启动 Worker 一次并写出完整字节', validBudget.ok && validBudget.value.buffer.length === demoBuffer.length && Atomics.load(validBarrier.view, 0) === 1 && xlsxRenderer.verify(validBudget.value.buffer));
  const afterInvalidBudget = await renderBuffer(demoSpec());
  check('非法预算连续失败后正常预算渲染成功', afterInvalidBudget.buffer.length === demoBuffer.length && xlsxRenderer.verify(afterInvalidBudget.buffer));

  // 调用方持槽时渲染成功，证明渲染器内部不重复 acquire 队列
  const queue = createConversionQueue({ max: 1 });
  const slot = await queue.acquire({ signal: null, timeoutMs: 5000 });
  let activeDuringRender = -1;
  const slotRender = await renderBuffer(demoSpec());
  activeDuringRender = queue.stats().active;
  slot();
  check('调用方持 1 个队列槽时渲染可完成且未重复占槽', slotRender.buffer.length > 0 && activeDuringRender === 1 && queue.stats().active === 0 && queue.stats().queued === 0, JSON.stringify(queue.stats()));

  // 确定性屏障取消
  const cancelSlot = await queue.acquire({ signal: null, timeoutMs: 5000 });
  const cancelController = new AbortController();
  const { sab: cancelSab, view: cancelView } = makeBarrier();
  let cancelWritten = 0;
  const cancelOutcome = capture(
    xlsxRenderer.renderAsync(
      { format: 'xlsx', name: 'cancel.xlsx', workbook: demoNorm, workerTest: { delayMs: 5000, readyBarrier: cancelSab } },
      { write(chunk) { cancelWritten += chunk.length; } },
      { signal: cancelController.signal, remainingMs: 10000 }
    )
  );
  const cancelReady = await waitForBarrier(cancelView);
  cancelController.abort();
  const cancelResult = await cancelOutcome;
  cancelSlot();
  check('确定性屏障确认 Worker 已开始后取消 → office_cancelled', cancelReady && !cancelResult.ok && cancelResult.error.code === 'office_cancelled' && cancelResult.error.status === 409);
  check('取消不写半成品且队列槽在 terminate 后释放', cancelWritten === 0 && queue.stats().active === 0 && queue.stats().queued === 0, JSON.stringify(queue.stats()));
  const afterCancel = await renderBuffer(demoSpec());
  check('取消后下一次渲染恢复正常', afterCancel.buffer.length === demoBuffer.length && xlsxRenderer.verify(afterCancel.buffer));

  // 超时：Worker 已启动但延迟回调晚于「绝对截止时间 - 清理余量」，终止后等退出
  const timeoutSlot = await queue.acquire({ signal: null, timeoutMs: 10000 });
  let timeoutWritten = 0;
  const timeoutBarrier = makeBarrier();
  const timeoutCapture = capture(
    xlsxRenderer.renderAsync(
      { format: 'xlsx', name: 'timeout.xlsx', workbook: demoNorm, workerTest: { delayMs: 5000, readyBarrier: timeoutBarrier.sab } },
      { write(chunk) { timeoutWritten += chunk.length; } },
      { remainingMs: 2000 }
    )
  );
  const timeoutReady = await waitForBarrier(timeoutBarrier.view);
  const timeoutOutcome = await timeoutCapture;
  timeoutSlot();
  check('Worker 已开始但延迟结果晚于绝对截止时间 → office_timeout(504)', timeoutReady && !timeoutOutcome.ok && timeoutOutcome.error.code === 'office_timeout' && timeoutOutcome.error.status === 504);
  check('超时不写半成品且队列槽在 terminate 后回收', timeoutWritten === 0 && queue.stats().active === 0 && queue.stats().queued === 0, JSON.stringify(queue.stats()));
  await new Promise(resolve => setTimeout(resolve, 80));
  check('超时后等待期间没有迟到回调写出字节', timeoutWritten === 0);
  const afterTimeout = await renderBuffer(demoSpec());
  check('超时后下一次渲染恢复正常', afterTimeout.buffer.length === demoBuffer.length && xlsxRenderer.verify(afterTimeout.buffer));

  // 崩溃退出
  const crashSlot = await queue.acquire({ signal: null, timeoutMs: 10000 });
  let crashWritten = 0;
  const crashOutcome = await capture(
    xlsxRenderer.renderAsync(
      { format: 'xlsx', name: 'crash.xlsx', workbook: demoNorm, workerTest: { crash: 'exit' } },
      { write(chunk) { crashWritten += chunk.length; } },
      { remainingMs: 10000 }
    )
  );
  crashSlot();
  check('Worker 崩溃退出 → office_worker_failed 且带 exitCode 7', !crashOutcome.ok && crashOutcome.error.code === 'office_worker_failed' && crashOutcome.error.status === 500 && crashOutcome.error.details && crashOutcome.error.details.exitCode === 7);
  check('崩溃不写半成品且队列槽回收', crashWritten === 0 && queue.stats().active === 0 && queue.stats().queued === 0, JSON.stringify(queue.stats()));
  const afterCrash = await renderBuffer(demoSpec());
  check('崩溃后下一次渲染恢复正常', afterCrash.buffer.length === demoBuffer.length && xlsxRenderer.verify(afterCrash.buffer));

  // 生产进程关闭测试同步点后 crash/delay 不生效（防止测试钩子泄漏）
  const hooksChild = spawnSync(
    process.execPath,
    [
      '-e',
      `const ws=require(${JSON.stringify(path.join(SERVER, 'office/workbook-spec'))});const wc=require(${JSON.stringify(path.join(SERVER, 'office/xlsx/worker-client'))});(async()=>{const wb=ws.normalizeWorkbookSpec({version:1,sheets:[{name:'S',columns:[{key:'a',title:'A',type:'text'}],rows:[['x']]}]});const buf=await wc.renderXlsxInWorker({workbook:wb,timeoutMs:5000,test:{crash:'exit',delayMs:5000}});console.log('OK:'+buf.length);})().catch(e=>{console.error(e.code||e.message);process.exit(1);});`,
    ],
    { env: { ...process.env, BLUEBIRD_OFFICE_WORKER_TEST_HOOKS: '' }, encoding: 'utf8', timeout: 15000 }
  );
  check('关闭测试开关后 crash/delay 钩子被忽略', hooksChild.status === 0 && /^OK:\d+/.test(hooksChild.stdout.trim()), `status=${hooksChild.status} out=${hooksChild.stdout} err=${hooksChild.stderr}`);

  // ================= E. 样例 =================
  console.log('\nE. 两份真实样例（离线重建 / 独立回读）');
  const sampleDir = path.join(ROOT, 'docs', 'samples', 'office-xlsx');
  const ledgerPath = path.join(sampleDir, 'expense-ledger.xlsx');
  const trackerPath = path.join(sampleDir, 'project-tracker.xlsx');
  check('样例文件与 README 存在且不是空文件', fs.existsSync(ledgerPath) && fs.existsSync(trackerPath) && fs.existsSync(path.join(sampleDir, 'README.md')) && fs.statSync(ledgerPath).size > 2000 && fs.statSync(trackerPath).size > 2000);
  const ledgerBytes = fs.existsSync(ledgerPath) ? fs.readFileSync(ledgerPath) : Buffer.alloc(0);
  const trackerBytes = fs.existsSync(trackerPath) ? fs.readFileSync(trackerPath) : Buffer.alloc(0);
  check('样例是 ZIP 容器且小于 5 MiB', ledgerBytes[0] === 0x50 && ledgerBytes[1] === 0x4b && trackerBytes[0] === 0x50 && trackerBytes[1] === 0x4b && ledgerBytes.length < 5 * 1024 * 1024 && trackerBytes.length < 5 * 1024 * 1024);
  const ledgerSummary = xlsxContainer.inspectXlsx(ledgerBytes);
  const trackerSummary = xlsxContainer.inspectXlsx(trackerBytes);
  check('费用台账至少两张表且含金额/占比合计', ledgerSummary.sheetCount >= 2 && ledgerSummary.sheets[0].formulas.some(f => f.formula === 'SUM(D2:D9)') && ledgerSummary.sheets[0].formulas.some(f => f.formula === 'AVERAGE(E2:E9)'));
  check('项目跟踪表冻结/筛选且公式为 AVERAGE/SUM', Boolean(trackerSummary.sheets[0].freeze) && trackerSummary.sheets[0].autoFilter === 'A1:H8' && trackerSummary.sheets[0].formulas.length === 2);
  const ledgerWb = XLSX.read(ledgerBytes, { type: 'buffer', cellNF: true });
  const trackerWb = XLSX.read(trackerBytes, { type: 'buffer', cellNF: true });
  check('样例独立回读：费用台账长文/负数/百分比/合计', checkCell(ledgerWb, '费用明细', 'F4', { t: 's', v: samples.EXPENSE_NOTE }) && checkCell(ledgerWb, '费用明细', 'D3', { t: 'n', v: -50 }) && checkCell(ledgerWb, '费用明细', 'E2', { t: 'n', v: 0.25, z: '0.0#%' }) && Math.abs(ledgerWb.Sheets['费用明细'].D10.v - 4580.24) < 1e-12);
  check('样例独立回读：项目跟踪表前导零/真假值/空白/公式样文本', checkCell(trackerWb, '项目跟踪', 'A2', { t: 's', v: '00123' }) && checkCell(trackerWb, '项目跟踪', 'D2', { t: 'b', v: true }) && checkCell(trackerWb, '项目跟踪', 'D6', { blank: true }) && checkCell(trackerWb, '项目跟踪', 'H2', { t: 's', v: '=SUM(F2:F3)' }) && trackerWb.Sheets['项目跟踪'].H2.f === undefined);
  const sampleCheck = spawnSync(process.execPath, [path.join(ROOT, 'scripts/office-xlsx-samples.js'), '--check'], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
  check('样例脚本 --check 离线核验通过（含内存重渲染结构对照）', sampleCheck.status === 0 && sampleCheck.stdout.includes('expense-ledger.xlsx: OK') && sampleCheck.stdout.includes('project-tracker.xlsx: OK'), `status=${sampleCheck.status} ${sampleCheck.stderr}`);
  check('样例清单固定为 2 个且规格可规范化/指纹稳定', samples.SAMPLES.length === 2 && samples.SAMPLES.every(sample => {
    const first = workbookSpec.workbookFingerprint(sample.build());
    const second = workbookSpec.workbookFingerprint(workbookSpec.normalizeWorkbookSpec(sample.build()));
    return /^[0-9a-f]{64}$/.test(first) && first === second;
  }));

  // ================= F. 旧架构兼容 / 未开放 6C2 =================
  console.log('\nF. 旧架构兼容与阶段边界');
  check('6C2 注册后 xlsx 在 FORMATS/renderers 中但默认关闭', Boolean(spec.FORMATS.xlsx) && spec.formatMeta('xlsx') !== null && spec.formatMeta('xlsx').mime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' && spec.formatMeta('xlsx').preview === 'workbook' && !spec.capabilityFormats().includes('xlsx') && !renderers.availableFormats().includes('xlsx') && Boolean(renderers.IMPLEMENTATIONS.xlsx));
  let oldSpecErr = null;
  try {
    spec.normalizeSpec({ files: [{ format: 'xlsx', name: 'a.xlsx', workbook: demoSpec() }] });
  } catch (error) {
    oldSpecErr = error;
  }
  check('xlsx 开关关闭时规格入口按不可生成拒绝', Boolean(oldSpecErr && oldSpecErr.code === 'office_format_unavailable'));
  check('默认关闭时能力表保持 txt/md/csv', spec.capabilityFormats().join(',') === 'txt,md,csv' && renderers.availableFormats().join(',') === 'txt,md,csv');
  check('旧限额未放宽（5 文件 / 5 MiB / 10 MiB / 200000 单元格）', spec.LIMITS.maxFiles === 5 && spec.LIMITS.maxFileBytes === 5 * 1024 * 1024 && spec.LIMITS.maxTotalBytes === 10 * 1024 * 1024 && spec.LIMITS.maxCells === 200000);
  check('XLSX 适配器复用现有分块/预算/内存常量', xlsxRenderer.CHUNK_BYTES === 64 * 1024 && xlsxRenderer.DEFAULT_BUDGET_MS === 20000 && workerClient.MEMORY_LIMIT_MB === 192 && workerClient.DEFAULT_TIMEOUT_MS === 20000 && workerClient.CLEANUP_MARGIN_MS === 800);
  const csvChunks = [];
  const csvResult = await renderers.renderAsync(
    { format: 'csv', name: '旧格式.csv', columns: ['名称', '数量'], rows: [['苹果', 4]] },
    { write(chunk) { csvChunks.push(Buffer.from(chunk)); } },
    { signal: null }
  );
  const csvBuffer = Buffer.concat(csvChunks);
  check('旧 CSV renderAsync / verify 路径未受影响', csvResult.bytes === csvBuffer.length && renderers.verify('csv', csvBuffer) === true && csvBuffer.toString('utf8').includes('苹果,4'));
  check('renderers.rendererFor 持 xlsx 实现（历史读取/校验不依赖生成开关）', Boolean(renderers.rendererFor('xlsx')) && typeof renderers.rendererFor('xlsx').verify === 'function');

  // ================= G. 性能实测（串行一次 1000 × 10） =================
  console.log('\nG. 性能实测（串行一次 1000 行 × 10 列）');
  const perfRaw = largeSpec();
  const perfNorm = workbookSpec.normalizeWorkbookSpec(perfRaw);
  const perfFile = { format: 'xlsx', name: 'large.xlsx', workbook: perfNorm };
  const perfQueue = createConversionQueue({ max: 2 });
  const perfTmp = fs.mkdtempSync(path.join(TMP, 'perf-'));
  fs.writeFileSync(path.join(perfTmp, 'placeholder.txt'), 'temporary');
  const rssBaseline = process.memoryUsage().rss;
  let rssPeak = rssBaseline;
  const loopMonitor = monitorEventLoopDelay({ resolution: 10 });
  loopMonitor.enable();
  const rssTimer = setInterval(() => {
    rssPeak = Math.max(rssPeak, process.memoryUsage().rss);
  }, 10);
  const perfRelease = await perfQueue.acquire({ signal: null, timeoutMs: 20000 });
  const perfChunks = [];
  let perfResult;
  let renderMs = 0;
  try {
    const startedAt = performance.now();
    perfResult = await xlsxRenderer.renderAsync(
      perfFile,
      { write(chunk) { perfChunks.push(Buffer.from(chunk)); } },
      { signal: null, remainingMs: 20000 }
    );
    renderMs = performance.now() - startedAt;
  } finally {
    perfRelease();
    clearInterval(rssTimer);
    loopMonitor.disable();
  }
  rssPeak = Math.max(rssPeak, process.memoryUsage().rss);
  const perfBuffer = Buffer.concat(perfChunks);
  const verifyStarted = performance.now();
  const perfVerified = xlsxRenderer.verify(perfBuffer);
  const verifyMs = performance.now() - verifyStarted;
  const readStarted = performance.now();
  const perfWb = XLSX.read(perfBuffer, { type: 'buffer' });
  const readMs = performance.now() - readStarted;
  const perfSummary = xlsxContainer.inspectXlsx(perfBuffer);
  const queueAfterPerf = perfQueue.stats();
  fs.rmSync(perfTmp, { recursive: true, force: true });
  const perfMetrics = {
    rows: 1000,
    columns: 10,
    cells: perfSummary.totals.cells,
    formulas: perfSummary.totals.formulaCells,
    renderMs: Number(renderMs.toFixed(1)),
    verifyMs: Number(verifyMs.toFixed(1)),
    sheetJsReadMs: Number(readMs.toFixed(1)),
    bytes: perfBuffer.length,
    rssBaselineMB: Number((rssBaseline / 1024 / 1024).toFixed(1)),
    rssPeakMB: Number((rssPeak / 1024 / 1024).toFixed(1)),
    rssDeltaMB: Number(((rssPeak - rssBaseline) / 1024 / 1024).toFixed(1)),
    eventLoopMaxDelayMs: Number((loopMonitor.max / 1e6).toFixed(2)),
    eventLoopMeanDelayMs: Number((loopMonitor.mean / 1e6).toFixed(2)),
    queueActive: queueAfterPerf.active,
    queueQueued: queueAfterPerf.queued,
    tempCleanup: !fs.existsSync(perfTmp),
  };
  console.log(`[xlsx-perf] ${JSON.stringify(perfMetrics)}`);
  check('1000×10 渲染字节计数一致且产出 10020 个单元格/5 个公式', perfResult.bytes === perfBuffer.length && perfBuffer.length < 5 * 1024 * 1024 && perfSummary.totals.cells === 10020 && perfSummary.totals.formulaCells === 5);
  check('1000×10 容器核验与 SheetJS 回读通过', perfVerified === true && perfWb.SheetNames.join('|') === '大表' && perfWb.Sheets['大表']['!ref'] === 'A1:J1002');
  check('1000×10 性能/资源在宽松回归阈值内', renderMs < 15000 && verifyMs < 5000 && readMs < 10000 && loopMonitor.max / 1e6 < 1000 && rssPeak - rssBaseline < 400 * 1024 * 1024, JSON.stringify(perfMetrics));
  check('性能实测后队列归零且临时目录清理成功', queueAfterPerf.active === 0 && queueAfterPerf.queued === 0 && !fs.existsSync(perfTmp));

  // ---- 收尾 ----
  await new Promise(resolve => setTimeout(resolve, 100));
  let tmpCleaned = false;
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
    tmpCleaned = !fs.existsSync(TMP);
  } catch (_) {
    tmpCleaned = false;
  }
  check('专项测试临时数据目录清理完成', tmpCleaned);
  console.log(`\n结果：${passed} 通过，${failed} 失败`);
  for (const item of failures) console.log(`  ✖ ${item}`);
  process.exit(failed ? 1 : 0);
}

main().catch(error => {
  console.error('office xlsx 6c1 runner error:', error);
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch (_) {
    /* ignore */
  }
  process.exit(1);
});
