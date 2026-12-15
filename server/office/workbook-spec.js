/* global module, Buffer */
/**
 * 阶段 6C1：WorkbookSpec v1（与表格库无关的工作簿内容模型）。
 *
 * 只回答「这份工作簿规格允不允许、规范化之后长什么样、指纹是多少」；
 * 不读磁盘、不渲染、不认识任务/会话，也不 require 任何表格生成库。
 *
 * 三条硬规则：
 *   1. 白名单：顶层、工作表、列、合计只接受明确列出的字段；公式、超链接、
 *      外部引用、宏、文件路径一律没有入口。
 *   2. 限额先于展开：规格 UTF-8 字节、表数/列数/行数/整本矩形单元格数先检查，
 *      超限直接失败，绝不静默裁切。
 *   3. 类型保真：text/number/money/percent/date/boolean 各自只接受对应 JS 类型
 *      或 null；null 是空白，"" 是空文本，0 与 false 是有效数值/布尔。
 */
const crypto = require('crypto');
const { OfficeError } = require('./errors');

const VERSION = 1;
const DATE_SYSTEM = '1900';

const LIMITS = Object.freeze({
  maxSheets: 8,
  minSheets: 1,
  maxColumns: 64,
  maxRowsPerSheet: 10000,
  maxCells: 100000,
  maxTextUnits: 4096,
  maxSpecBytes: 4 * 1024 * 1024,
  maxSheetNameUnits: 31,
  maxTotalsPerSheet: 64,
});

const COLUMN_TYPES = Object.freeze([
  'text',
  'number',
  'money',
  'percent',
  'date',
  'boolean',
]);
const NUMERIC_TYPES = Object.freeze(['number', 'money', 'percent']);
const TOTAL_OPS = Object.freeze(['SUM', 'AVERAGE', 'COUNT']);
const DATE_MIN = '1900-01-01';
const DATE_MAX = '9999-12-31';
const DATE_MIN_SERIAL = 1;
const DATE_MAX_SERIAL = 2958465;

const TOP_KEYS = new Set(['version', 'sheets']);
const SHEET_KEYS = new Set([
  'name',
  'freezeHeader',
  'autoFilter',
  'columns',
  'rows',
  'totals',
]);
const COLUMN_KEYS = new Set(['key', 'title', 'type']);
const TOTAL_KEYS = new Set(['column', 'op']);

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
// 可见文本（表名/key/标题）禁止所有 C0/C1 控制符（含制表/换行）。
const CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

function invalid(message, path, details = {}) {
  return new OfficeError('office_workbook_invalid', message, 400, { path, ...details });
}

function limitExceeded(message, path, details = {}) {
  return new OfficeError('office_workbook_limit_exceeded', message, 413, { path, ...details });
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function pathOf(prefix, key) {
  return prefix ? `${prefix}.${key}` : key;
}

function assertAllowedKeys(value, allowed, prefix) {
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      throw invalid(`不支持的字段：${key}`, pathOf(prefix, key), { field: key });
    }
  }
}

/**
 * XML 1.0 合法字符 + 可打印性检查：
 *   - 拒绝所有 C0（除 \t \n \r）与 DEL/C1 控制符；
 *   - 拒绝孤立代理项（会生成非法 UTF-8/XML）与 U+FFFE/U+FFFF。
 * 合法代理对（emoji、扩展汉字）原样保留，长度仍按 UTF-16 单元计。
 */
function isValidCellText(text) {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return false;
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index += 1;
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return false;
    if (code === 0xfffe || code === 0xffff) return false;
  }
  return true;
}

function isValidVisibleText(text) {
  return !CONTROL_RE.test(text) && isValidCellText(text);
}

function isLeapYear(year) {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function daysInMonth(year, month) {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

/** 仅接受真实公历 YYYY-MM-DD，范围 1900-01-01 至 9999-12-31（Excel 1900 日期系统）。 */
function isValidDateString(text) {
  if (typeof text !== 'string') return false;
  const match = DATE_RE.exec(text);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1900 || year > 9999) return false;
  if (month < 1 || month > 12) return false;
  if (day < 1 || day > daysInMonth(year, month)) return false;
  return true;
}

/**
 * 日期 → Excel 1900 日期系统序列号（纯 UTC 算术，不经过本地时区）。
 * Excel 保留了 1900-02-29 这个不存在的序列号 60：
 *   1900-01-01..1900-02-28 → 1..59；1900-03-01 起 → 自 1899-12-30 起的天数。
 */
function dateToSerial(text) {
  const [year, month, day] = text.split('-').map(Number);
  const utc = Date.UTC(year, month - 1, day);
  const epoch = Date.UTC(1899, 11, 30);
  let serial = Math.round((utc - epoch) / 86400000);
  if (text < '1900-03-01') serial -= 1;
  return serial;
}

/** 序列号 → 公历 YYYY-MM-DD（校验/测试用；序列号 60 是不存在的 1900-02-29）。 */
function serialToDateString(serial) {
  const days = serial < 60 ? serial + 1 : serial;
  if (serial === 60) return null;
  const date = new Date(Date.UTC(1899, 11, 30) + days * 86400000);
  const year = String(date.getUTCFullYear()).padStart(4, '0');
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function stableStringify(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

function serializedBytes(value) {
  let json;
  try {
    json = JSON.stringify(value);
  } catch (_) {
    throw invalid('工作簿规格无法序列化（请检查循环引用或非法值）', 'workbook');
  }
  if (typeof json !== 'string') {
    throw invalid('工作簿规格必须是可序列化对象', 'workbook');
  }
  return Buffer.byteLength(json, 'utf8');
}

function normalizeFlag(value, path, fallback) {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw invalid('必须是布尔值', path);
  return value;
}

function normalizeSheetName(raw, path, seenNames, limits) {
  if (typeof raw !== 'string') throw invalid('工作表名称必须是字符串', path);
  if (raw.length > limits.maxSheetNameUnits) {
    throw limitExceeded(`工作表名称最多 ${limits.maxSheetNameUnits} 个 UTF-16 单元`, path, {
      units: raw.length,
      maxUnits: limits.maxSheetNameUnits,
    });
  }
  if (!raw.trim()) throw invalid('工作表名称不能为空', path);
  if (!isValidVisibleText(raw)) {
    throw invalid('工作表名称不能包含控制字符或非法 XML 字符', path);
  }
  if (/[\\/?*[\]:]/.test(raw)) {
    throw invalid('工作表名称不能包含 Excel 禁用字符 \\ / ? * [ ] :', path);
  }
  if (raw.startsWith("'") || raw.endsWith("'")) {
    throw invalid('工作表名称不能以单引号开头或结尾', path);
  }
  const folded = raw.toLowerCase();
  if (seenNames.has(folded)) {
    throw invalid('工作表名称不能重复（不区分大小写）', path);
  }
  seenNames.add(folded);
  return raw;
}

function normalizeColumn(raw, path, seenKeys, limits) {
  if (!isRecord(raw)) throw invalid('每一列必须是对象', path);
  assertAllowedKeys(raw, COLUMN_KEYS, path);

  if (typeof raw.key !== 'string') throw invalid('列 key 必须是字符串', `${path}.key`);
  if (!raw.key.trim()) throw invalid('列 key 不能为空', `${path}.key`);
  if (raw.key.length > limits.maxTextUnits) {
    throw limitExceeded(`列 key 最多 ${limits.maxTextUnits} 个 UTF-16 单元`, `${path}.key`, {
      units: raw.key.length,
      maxUnits: limits.maxTextUnits,
    });
  }
  if (!isValidVisibleText(raw.key)) {
    throw invalid('列 key 不能包含控制字符或非法 XML 字符', `${path}.key`);
  }
  if (seenKeys.has(raw.key)) {
    throw invalid('同一张表内列 key 必须唯一', `${path}.key`, { key: raw.key });
  }
  seenKeys.add(raw.key);

  if (typeof raw.title !== 'string') throw invalid('列标题必须是字符串', `${path}.title`);
  if (raw.title.length > limits.maxTextUnits) {
    throw limitExceeded(`列标题最多 ${limits.maxTextUnits} 个 UTF-16 单元`, `${path}.title`, {
      units: raw.title.length,
      maxUnits: limits.maxTextUnits,
    });
  }
  const title = raw.title.trim();
  if (!title) throw invalid('列标题不能为空', `${path}.title`);
  if (!isValidVisibleText(title)) {
    throw invalid('列标题不能包含控制字符或非法 XML 字符', `${path}.title`);
  }

  if (typeof raw.type !== 'string' || !COLUMN_TYPES.includes(raw.type)) {
    throw invalid('不支持的列类型', `${path}.type`, { allowed: COLUMN_TYPES });
  }
  return { key: raw.key, title, type: raw.type };
}

function normalizeNumber(value, path, type) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw invalid(`${type} 列只接受有限数字或 null`, path, { expected: type });
  }
  if (Number.isInteger(value)) {
    if (!Number.isSafeInteger(value)) {
      throw invalid('整数超出安全整数范围，请改用 text 列保存为文本', path, {
        expected: 'safe number',
      });
    }
    return value === 0 ? 0 : value;
  }
  return value;
}

function normalizeCellValue(value, column, path, limits) {
  if (value === null) return null;
  switch (column.type) {
    case 'text': {
      if (typeof value !== 'string') {
        throw invalid('text 列只接受字符串或 null', path, { expected: 'text' });
      }
      if (value.length > limits.maxTextUnits) {
        throw limitExceeded(`单元格文本最多 ${limits.maxTextUnits} 个 UTF-16 单元`, path, {
          units: value.length,
          maxUnits: limits.maxTextUnits,
        });
      }
      if (!isValidCellText(value)) {
        throw invalid('单元格文本包含非法 XML 字符或控制字符', path);
      }
      return value;
    }
    case 'number':
    case 'money':
    case 'percent':
      return normalizeNumber(value, path, column.type);
    case 'date': {
      if (typeof value !== 'string') {
        throw invalid('date 列只接受 YYYY-MM-DD 字符串或 null', path, { expected: 'date' });
      }
      if (!isValidDateString(value)) {
        throw invalid(
          `日期必须是有效的公历 YYYY-MM-DD（${DATE_MIN} 至 ${DATE_MAX}）`,
          path,
          { expected: 'YYYY-MM-DD', min: DATE_MIN, max: DATE_MAX }
        );
      }
      return value;
    }
    case 'boolean': {
      if (typeof value !== 'boolean') {
        throw invalid('boolean 列只接受布尔值或 null', path, { expected: 'boolean' });
      }
      return value;
    }
    default:
      throw invalid('不支持的列类型', path, { allowed: COLUMN_TYPES });
  }
}

function normalizeRows(rawRows, columns, path, limits) {
  return Array.from(rawRows, (row, rowIndex) => {
    const rowPath = `${path}.rows[${rowIndex}]`;
    if (!Array.isArray(row)) throw invalid('每一行必须是数组', rowPath);
    if (row.length !== columns.length) {
      throw invalid('每一行的单元格数量必须与列数一致', rowPath, {
        expected: columns.length,
        actual: row.length,
      });
    }
    return Array.from(row, (value, columnIndex) =>
      normalizeCellValue(value, columns[columnIndex], `${rowPath}[${columnIndex}]`, limits)
    );
  });
}

function normalizeTotals(rawTotals, columns, rowsLength, path, limits) {
  const indexByKey = new Map(columns.map((column, index) => [column.key, index]));
  const seen = new Set();
  const totals = Array.from(rawTotals, (raw, totalIndex) => {
    const totalPath = `${path}.totals[${totalIndex}]`;
    if (!isRecord(raw)) throw invalid('每一项合计必须是对象', totalPath);
    assertAllowedKeys(raw, TOTAL_KEYS, totalPath);
    if (typeof raw.column !== 'string' || !indexByKey.has(raw.column)) {
      throw invalid('合计的 column 必须引用当前表中的列 key', `${totalPath}.column`, {
        allowed: columns.map(column => column.key),
      });
    }
    const columnIndex = indexByKey.get(raw.column);
    if (seen.has(raw.column)) {
      throw invalid('同一列不能重复定义合计', `${totalPath}.column`, { column: raw.column });
    }
    seen.add(raw.column);
    const column = columns[columnIndex];
    if (!NUMERIC_TYPES.includes(column.type)) {
      throw invalid('只有 number/money/percent 数值列可以定义合计', `${totalPath}.column`, {
        type: column.type,
      });
    }
    if (typeof raw.op !== 'string' || !TOTAL_OPS.includes(raw.op)) {
      throw invalid('不支持的合计操作', `${totalPath}.op`, { allowed: TOTAL_OPS });
    }
    if (rowsLength === 0) {
      throw invalid('空数据表不能定义合计', totalPath);
    }
    return { column: raw.column, op: raw.op, columnIndex };
  });
  // 合计按列顺序归一：同一组公式不因数组书写顺序不同而产生两个指纹。
  totals.sort((left, right) => left.columnIndex - right.columnIndex);
  return totals.map(({ column, op }) => ({ column, op }));
}

function normalizeSheet(raw, sheetIndex, ctx) {
  const { limits, seenNames, reserveCells } = ctx;
  const path = `sheets[${sheetIndex}]`;
  if (!isRecord(raw)) throw invalid('每张工作表必须是对象', path);
  assertAllowedKeys(raw, SHEET_KEYS, path);

  const name = normalizeSheetName(raw.name, `${path}.name`, seenNames, limits);
  const freezeHeader = normalizeFlag(raw.freezeHeader, `${path}.freezeHeader`, true);
  const autoFilter = normalizeFlag(raw.autoFilter, `${path}.autoFilter`, true);

  // 先检查形状与计数，再展开列/行/合计。
  if (!Array.isArray(raw.columns) || raw.columns.length === 0) {
    throw invalid('columns 必须是非空数组', `${path}.columns`);
  }
  if (raw.columns.length > limits.maxColumns) {
    throw limitExceeded(`每张表最多 ${limits.maxColumns} 列`, `${path}.columns`, {
      columns: raw.columns.length,
      maxColumns: limits.maxColumns,
    });
  }
  const rawRows = raw.rows === undefined ? [] : raw.rows;
  if (!Array.isArray(rawRows)) throw invalid('rows 必须是数组', `${path}.rows`);
  if (rawRows.length > limits.maxRowsPerSheet) {
    throw limitExceeded(`每张表最多 ${limits.maxRowsPerSheet} 行数据`, `${path}.rows`, {
      rows: rawRows.length,
      maxRows: limits.maxRowsPerSheet,
    });
  }
  const rawTotals = raw.totals === undefined ? [] : raw.totals;
  if (!Array.isArray(rawTotals)) throw invalid('totals 必须是数组', `${path}.totals`);
  if (rawTotals.length > limits.maxTotalsPerSheet) {
    throw limitExceeded(`每张表最多 ${limits.maxTotalsPerSheet} 项合计`, `${path}.totals`, {
      totals: rawTotals.length,
      maxTotals: limits.maxTotalsPerSheet,
    });
  }
  // 表头 + 数据行 + 合计行（只要定义了合计就占整行矩形），空值也计数。
  const rowCount = 1 + rawRows.length + (rawTotals.length > 0 ? 1 : 0);
  const cells = raw.columns.length * rowCount;
  if (cells > limits.maxCells) {
    throw limitExceeded(`工作表单元格数超过上限 ${limits.maxCells}`, path, {
      cells,
      maxCells: limits.maxCells,
    });
  }
  reserveCells(cells, path);

  const seenKeys = new Set();
  const columns = Array.from(raw.columns, (column, columnIndex) =>
    normalizeColumn(column, `${path}.columns[${columnIndex}]`, seenKeys, limits)
  );
  const totals = normalizeTotals(rawTotals, columns, rawRows.length, path, limits);
  const rows = normalizeRows(rawRows, columns, path, limits);

  return { name, freezeHeader, autoFilter, columns, rows, totals };
}

/**
 * 规范化 WorkbookSpec v1。返回值只含白名单字段，可再次作为输入（幂等）。
 * 任何不符都抛 OfficeError：office_workbook_invalid(400) /
 * office_workbook_limit_exceeded(413)，details.path 定位到具体字段。
 */
function normalizeWorkbookSpec(input, { limits: overrides } = {}) {
  const limits = { ...LIMITS, ...(overrides && typeof overrides === 'object' ? overrides : {}) };
  if (!isRecord(input)) throw invalid('工作簿规格必须是对象', 'workbook');

  const inputBytes = serializedBytes(input);
  if (inputBytes > limits.maxSpecBytes) {
    throw limitExceeded(`工作簿规格序列化后超过 ${limits.maxSpecBytes} 字节上限`, 'workbook', {
      bytes: inputBytes,
      maxBytes: limits.maxSpecBytes,
    });
  }

  assertAllowedKeys(input, TOP_KEYS, '');
  if (input.version !== VERSION) {
    throw invalid(`version 必须为 ${VERSION}`, 'version', { expected: VERSION });
  }
  if (!Array.isArray(input.sheets) || input.sheets.length === 0) {
    throw invalid('sheets 必须是非空数组', 'sheets');
  }
  if (input.sheets.length > limits.maxSheets) {
    throw limitExceeded(`工作簿最多 ${limits.maxSheets} 张工作表`, 'sheets', {
      sheets: input.sheets.length,
      maxSheets: limits.maxSheets,
    });
  }

  const seenNames = new Set();
  let totalCells = 0;
  const reserveCells = (cells, path) => {
    if (totalCells + cells > limits.maxCells) {
      throw limitExceeded(`整本工作簿单元格数超过上限 ${limits.maxCells}`, path, {
        cells: totalCells + cells,
        maxCells: limits.maxCells,
      });
    }
    totalCells += cells;
  };

  const sheets = Array.from(input.sheets, (sheet, index) =>
    normalizeSheet(sheet, index, { limits, seenNames, reserveCells })
  );
  const normalized = { version: VERSION, sheets };

  // 默认值补齐后也不得越过 4 MiB（例如输入刚好压线、多张表补默认布尔值）。
  const normalizedBytes = Buffer.byteLength(stableStringify(normalized), 'utf8');
  if (normalizedBytes > limits.maxSpecBytes) {
    throw limitExceeded(`规范化后的工作簿规格超过 ${limits.maxSpecBytes} 字节上限`, 'workbook', {
      bytes: normalizedBytes,
      maxBytes: limits.maxSpecBytes,
    });
  }
  return normalized;
}

/**
 * 稳定指纹：SHA-256(UTF-8(stableStringify(规范化规格)))。
 * 包含表顺序、行/列顺序、默认值、冻结/筛选与合计；与对象键顺序、ZIP 时间戳无关。
 */
function workbookFingerprint(input, options) {
  const normalized = normalizeWorkbookSpec(input, options);
  return crypto
    .createHash('sha256')
    .update(stableStringify(normalized), 'utf8')
    .digest('hex');
}

module.exports = {
  VERSION,
  DATE_SYSTEM,
  DATE_MIN,
  DATE_MAX,
  DATE_MIN_SERIAL,
  DATE_MAX_SERIAL,
  LIMITS,
  COLUMN_TYPES,
  NUMERIC_TYPES,
  TOTAL_OPS,
  isValidCellText,
  isValidDateString,
  dateToSerial,
  serialToDateString,
  stableStringify,
  normalizeWorkbookSpec,
  workbookFingerprint,
};
