/* global module, Buffer */
/**
 * 阶段 5A：办公文件规格（spec）的白名单校验与规范化。
 *
 * 职责边界：只回答「这份请求允不允许、规范化之后长什么样、指纹是多少」。
 * 不读磁盘、不渲染、不认识任务与会话——任务/会话/来源/预期版本全部由服务端
 * 上下文注入（5B），模型只能给内容、名称和格式。
 *
 * 三条硬规则（任务书 §4）：
 *   1. 格式白名单：首版只放行 txt / md / csv。DOCX/XLSX/PDF/PPTX 属阶段 6/7，
 *      这里必须显式拒绝，不能靠渲染器缺失来兜底（那会变成 500）。
 *   2. 文件名是用户可见的落地名，不是路径：拒绝路径片段、控制字符、Windows
 *      保留名、扩展名不符、组内重名（大小写不敏感，Windows/macOS 文件系统
 *      本身也不区分大小写）。
 *   3. requestHash 由规范化规格计算（键序稳定），相同请求得到同一指纹，
 *      不同内容得到不同指纹——幂等复用与「同键不同内容返回冲突」都靠它。
 */
const crypto = require('crypto');
const { OfficeError } = require('./errors');

// 渲染器版本随渲染语义变化而升；清单里记录它，便于日后判定「同一份规格
// 在不同渲染器版本下产出不同字节」。
const RENDERER_VERSION = '1';

const FORMATS = Object.freeze({
  txt: Object.freeze({ ext: '.txt', mime: 'text/plain; charset=utf-8' }),
  md: Object.freeze({ ext: '.md', mime: 'text/markdown; charset=utf-8' }),
  csv: Object.freeze({ ext: '.csv', mime: 'text/csv; charset=utf-8' }),
});

// 首版默认限额（任务书 §4「建议首版默认限制」）。渲染前按测量结果检查一次，
// 写入过程中再由 blob-store 的 sink 逐块检查一次——只做前者会漏掉渲染期放大，
// 只做后者则会在已经写了半组文件之后才发现超限。
const LIMITS = Object.freeze({
  maxFiles: 5,
  maxFileBytes: 5 * 1024 * 1024,
  maxTotalBytes: 10 * 1024 * 1024,
  csvMaxRows: 10000,
  csvMaxColumns: 100,
  maxNameChars: 120,
  maxNameBytes: 255,
});

const FORMAT_KEYS = Object.freeze(Object.keys(FORMATS));

// Windows 设备名：即便带扩展名（CON.md）在 Windows 上仍然是设备。
const RESERVED_BASENAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9',
]);

const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
// Windows 文件名非法字符 + 路径分隔符（`/` `\` 单独列出以免依赖字符类直觉）。
const PATH_OR_ILLEGAL_RE = /[<>:"/\\|?*]/;

function invalid(message, details = null) {
  return new OfficeError('office_spec_invalid', message, 400, details);
}

function limitExceeded(message, details = null) {
  return new OfficeError('office_spec_limit_exceeded', message, 413, details);
}

function mimeFor(format) {
  const entry = FORMATS[format];
  if (!entry) throw new OfficeError('office_format_unsupported', '不支持的文件格式', 400);
  return entry.mime;
}

function extFor(format) {
  const entry = FORMATS[format];
  if (!entry) throw new OfficeError('office_format_unsupported', '不支持的文件格式', 400);
  return entry.ext;
}

/**
 * 文件名校验。返回规范化后的名字（已 trim）。
 *
 * 注意：这里只做「能不能落成文件」的判断，不做去重之外的任何改名——
 * 用户看到的文件名必须与模型给的一致，改名会让人找不到文件。
 */
function normalizeFileName(rawName, format, { limits = LIMITS } = {}) {
  if (typeof rawName !== 'string') {
    throw invalid('文件名必须是字符串', { field: 'name' });
  }
  const name = rawName.trim();
  if (!name) throw invalid('文件名不能为空', { field: 'name' });
  if (name.length > limits.maxNameChars) {
    throw invalid(`文件名最多 ${limits.maxNameChars} 个字符`, {
      field: 'name',
      length: name.length,
    });
  }
  if (Buffer.byteLength(name, 'utf8') > limits.maxNameBytes) {
    throw invalid(`文件名最多 ${limits.maxNameBytes} 字节`, { field: 'name' });
  }
  if (CONTROL_CHARS_RE.test(name)) {
    throw invalid('文件名不能包含控制字符', { field: 'name' });
  }
  if (PATH_OR_ILLEGAL_RE.test(name)) {
    throw invalid('文件名不能包含路径或非法字符（< > : " / \\ | ? *）', { field: 'name' });
  }
  if (name === '.' || name === '..' || name.startsWith('.')) {
    throw invalid('文件名不能以点开头', { field: 'name' });
  }
  if (/[. ]$/.test(name)) {
    throw invalid('文件名不能以点或空格结尾', { field: 'name' });
  }
  const dot = name.lastIndexOf('.');
  const base = (dot > 0 ? name.slice(0, dot) : name).toUpperCase();
  if (RESERVED_BASENAMES.has(base)) {
    throw invalid(`文件名不能使用系统保留名：${base}`, { field: 'name' });
  }
  const expectedExt = extFor(format);
  if (dot <= 0 || name.slice(dot).toLowerCase() !== expectedExt) {
    throw invalid(`文件名扩展名必须是 ${expectedExt}`, {
      field: 'name',
      expectedExt,
    });
  }
  return name;
}

function normalizeCell(value, { rowIndex, columnIndex }) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw invalid('表格单元格数值必须是有限数字', { rowIndex, columnIndex });
    }
    return value;
  }
  if (typeof value === 'boolean') return value;
  throw invalid('表格单元格只支持字符串、数字、布尔值或空值', { rowIndex, columnIndex });
}

function normalizeCsv(raw, { limits = LIMITS } = {}) {
  if (!Array.isArray(raw.columns) || raw.columns.length === 0) {
    throw invalid('表格必须提供 columns 表头', { field: 'columns' });
  }
  if (raw.columns.length > limits.csvMaxColumns) {
    throw limitExceeded(`表格最多 ${limits.csvMaxColumns} 列`, {
      field: 'columns',
      columns: raw.columns.length,
    });
  }
  const columns = raw.columns.map((column, index) => {
    if (typeof column !== 'string' || !column.trim()) {
      throw invalid('表头单元格必须是非空字符串', { columnIndex: index });
    }
    if (CONTROL_CHARS_RE.test(column)) {
      throw invalid('表头单元格不能包含控制字符', { columnIndex: index });
    }
    return column;
  });
  const rawRows = raw.rows === undefined || raw.rows === null ? [] : raw.rows;
  if (!Array.isArray(rawRows)) {
    throw invalid('表格 rows 必须是数组', { field: 'rows' });
  }
  if (rawRows.length > limits.csvMaxRows) {
    throw limitExceeded(`表格最多 ${limits.csvMaxRows} 行`, {
      field: 'rows',
      rows: rawRows.length,
    });
  }
  const rows = rawRows.map((row, rowIndex) => {
    if (!Array.isArray(row)) {
      throw invalid('表格每一行必须是数组', { rowIndex });
    }
    if (row.length !== columns.length) {
      throw invalid('表格每行的单元格数量必须与表头一致', {
        rowIndex,
        expected: columns.length,
        actual: row.length,
      });
    }
    return row.map((cell, columnIndex) => normalizeCell(cell, { rowIndex, columnIndex }));
  });
  return { columns, rows };
}

function normalizeFile(raw, index, { limits, seenNames }) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw invalid('每个文件必须是对象', { index });
  }
  const format = typeof raw.format === 'string' ? raw.format.trim().toLowerCase() : '';
  if (!FORMATS[format]) {
    throw new OfficeError('office_format_unsupported', '不支持的文件格式', 400, {
      index,
      format: format || null,
      allowed: FORMAT_KEYS.slice(),
    });
  }
  const name = normalizeFileName(raw.name, format, { limits });
  const key = name.toLowerCase();
  if (seenNames.has(key)) {
    throw invalid(`同一组文件里存在重名：${name}`, { field: 'name', name });
  }
  seenNames.add(key);

  if (format === 'csv') {
    const { columns, rows } = normalizeCsv(raw, { limits });
    return { format, name, columns, rows };
  }

  if (typeof raw.text !== 'string') {
    throw invalid('文本文件必须提供 text 字符串', { index, field: 'text' });
  }
  if (raw.text.length === 0) {
    // 空文件在备份校验里是「损坏文件」的一种（empty_file）。与其让它一路
    // 生成到备份时炸掉，不如在入口明确拒绝。
    throw invalid('文件内容不能为空', { index, field: 'text' });
  }
  return { format, name, text: raw.text };
}

/**
 * 键序稳定的序列化：requestHash 的输入必须与对象字面量书写顺序无关，
 * 否则「同一份请求重试」会算出两个指纹，幂等复用永远命不中。
 */
function stableStringify(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys
    .map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
    .join(',')}}`;
}

function requestHashOf(files) {
  const payload = stableStringify({ rendererVersion: RENDERER_VERSION, files });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

/**
 * 规范化整组规格。返回 { files, requestHash, rendererVersion }。
 * files 的顺序即用户/模型给出的顺序，清单与列表都按这个顺序呈现。
 */
function normalizeSpec(input, { limits = LIMITS } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw invalid('文件规格必须是对象', { field: 'files' });
  }
  const rawFiles = input.files;
  if (!Array.isArray(rawFiles) || rawFiles.length === 0) {
    throw invalid('至少需要一个文件', { field: 'files' });
  }
  if (rawFiles.length > limits.maxFiles) {
    throw limitExceeded(`一次最多生成 ${limits.maxFiles} 个文件`, {
      field: 'files',
      files: rawFiles.length,
    });
  }
  const seenNames = new Set();
  const files = rawFiles.map((raw, index) =>
    normalizeFile(raw, index, { limits, seenNames })
  );
  return { files, requestHash: requestHashOf(files), rendererVersion: RENDERER_VERSION };
}

module.exports = {
  RENDERER_VERSION,
  FORMATS,
  FORMAT_KEYS,
  LIMITS,
  RESERVED_BASENAMES,
  mimeFor,
  extFor,
  normalizeFileName,
  normalizeSpec,
  requestHashOf,
  stableStringify,
};
