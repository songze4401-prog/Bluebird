/* global module, Buffer */
/**
 * CSV 渲染器（首版唯一的「结构化」格式）。
 *
 * 编码约定（任务书 §4）：
 *   - UTF-8 **带 BOM**：Excel 在中文 Windows 上不认无 BOM 的 UTF-8，会显示乱码。
 *   - **CRLF** 行尾：RFC 4180，也是 Excel 的默认期望。
 *   - 逗号、双引号、CR/LF 按标准转义：整格加引号、内部引号翻倍。
 *   - 数值保持数值形态（不加引号），其余一律按文本输出。
 *   - 「可能被表格软件当成公式」的前缀（= + - @ 以及制表符/回车开头）前面加
 *     单引号，按纯文本输出。这是 OWASP 建议的 CSV 注入缓解做法；代价是
 *     LibreOffice 等会保留这个单引号——首版接受，已在 docs/office-files.md 记录。
 *   - 空单元格输出为空（不加引号）。
 *
 * 分块粒度是「一行」，每行之间检查取消信号：10k 行的大表被取消时不会留下
 * 半张表——调用方本来就会把整组丢弃，但提前中断能少写无用字节。
 */
const { OfficeError } = require('../errors');

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const CRLF = Buffer.from('\r\n');
// 公式前缀：等号、加号、减号、@、制表符、回车。减号必须在内——
// 否则 "-1+1" 这类文本会被 Excel 当公式求值。
const FORMULA_PREFIX_RE = /^[=+\-@\t\r]/;
const NEEDS_QUOTE_RE = /[",\r\n]/;

function assertLive(signal) {
  if (signal && signal.aborted) {
    throw new OfficeError('office_cancelled', '文件生成已取消', 409);
  }
}

function encodeCell(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') {
    // 数值原样输出：Excel 需要的是数字而不是字符串，引号会把它变成文本。
    return String(value);
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  let text = String(value);
  if (FORMULA_PREFIX_RE.test(text)) text = `'${text}`;
  const mustQuote =
    NEEDS_QUOTE_RE.test(text) || text.startsWith(' ') || text.endsWith(' ');
  if (!mustQuote) return text;
  return `"${text.replace(/"/g, '""')}"`;
}

function encodeRow(cells) {
  return Buffer.from(`${cells.map(encodeCell).join(',')}\r\n`, 'utf8');
}

function render(file, sink, signal) {
  let bytes = 0;
  const push = buffer => {
    sink.write(buffer);
    bytes += buffer.length;
  };

  assertLive(signal);
  push(BOM);
  push(encodeRow(file.columns));
  for (const row of file.rows) {
    assertLive(signal);
    push(encodeRow(row));
  }
  return { bytes };
}

/**
 * 异步渲染（阶段 6A）：按行让出事件循环，取消/超时在行边界生效。
 * 每 64 行让出一次，避免 1 万行的小表被 setImmediate 拖慢。
 */
async function renderAsync(file, sink, ctx = {}) {
  const signal = ctx.signal || null;
  let bytes = 0;
  const push = buffer => {
    sink.write(buffer);
    bytes += buffer.length;
  };

  assertLive(signal);
  push(BOM);
  push(encodeRow(file.columns));
  let index = 0;
  for (const row of file.rows) {
    assertLive(signal);
    push(encodeRow(row));
    index += 1;
    if (index % 64 === 0) await new Promise(resolve => setImmediate(resolve));
  }
  return { bytes };
}

/** 格式校验：归一化后的表格必须有表头。 */
function validate(file) {
  if (!file || !Array.isArray(file.columns) || file.columns.length === 0) {
    throw new OfficeError('office_spec_invalid', '表格必须提供表头', 400);
  }
  if (!Array.isArray(file.rows)) {
    throw new OfficeError('office_spec_invalid', '表格 rows 必须是数组', 400);
  }
  return true;
}

/** 回读校验：我们写出的 CSV 一律带 UTF-8 BOM；没有 BOM 视为容器不符。 */
function verify(buffer) {
  if (!buffer || buffer.length < BOM.length) {
    throw new OfficeError('office_format_mismatch', 'CSV 文件为空', 409);
  }
  if (!buffer.subarray(0, BOM.length).equals(BOM)) {
    throw new OfficeError('office_format_mismatch', 'CSV 缺少 UTF-8 BOM', 409);
  }
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  } catch (_) {
    throw new OfficeError('office_format_mismatch', 'CSV 不是合法 UTF-8', 409);
  }
  return true;
}

module.exports = {
  BOM,
  CRLF,
  FORMULA_PREFIX_RE,
  encodeCell,
  encodeRow,
  render,
  renderAsync,
  validate,
  verify,
};
