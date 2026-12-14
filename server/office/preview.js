/* global module, Buffer */
/**
 * 阶段 5B：交付文件预览（只读，不落盘）。
 *
 * 预览是「在浏览器里看一眼」，不是第二次交付：它有自己的字节/行列预算，
 * 超限一律截断并显式返回 `truncated`，绝不返回半行/半个字符导致前端渲染出错。
 *
 * 预算（任务书 §6）：
 *   - 全部格式 64 KiB；
 *   - CSV 最多 100 行（表头不计入）、30 列；
 *   - 文本按完整字符截断（不劈开代理对），CSV 按完整单元格截断。
 *
 * CSV 解析只覆盖我们自己写出的方言（RFC 4180 + BOM + CRLF），不引入第三方库：
 * 首版不做类型推断，全部按字符串返回，数值的「类型」由下载原件保留。
 */
const { OfficeError } = require('./errors');

const PREVIEW_MAX_BYTES = 64 * 1024;
const PREVIEW_MAX_ROWS = 100;
const PREVIEW_MAX_COLUMNS = 30;

/** 按 UTF-8 字节预算截断字符串，且不劈开代理对（emoji）。 */
function truncateText(value, maxBytes) {
  const text = String(value);
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return { text, truncated: false };
  }
  // 先按字符估算再回退：从「字节上限对应的字符数」开始收缩，
  // 保证结果是完整字符的前缀，而不是半个 UTF-8 序列。
  let end = Math.min(text.length, maxBytes);
  let slice = text.slice(0, end);
  while (end > 0 && Buffer.byteLength(slice, 'utf8') > maxBytes) {
    end -= Math.max(1, Math.ceil((Buffer.byteLength(slice, 'utf8') - maxBytes) / 4));
    if (end < 0) end = 0;
    slice = text.slice(0, end);
  }
  // 不把代理对切成两半
  if (end > 0) {
    const code = slice.charCodeAt(slice.length - 1);
    if (code >= 0xd800 && code <= 0xdbff) slice = slice.slice(0, -1);
  }
  return { text: slice, truncated: true };
}

/**
 * 解析 CSV 文本。返回 { rows, truncated, byteBudgetHit }。
 * 解析到 maxRows + 1 行或字节预算用尽即停，并把 truncated 置真。
 */
function parseCsv(text, { maxRows = PREVIEW_MAX_ROWS, maxBytes = PREVIEW_MAX_BYTES } = {}) {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let bytes = 0;
  let truncated = false;
  let index = 0;

  const pushField = () => {
    row.push(field);
    field = '';
  };
  const pushRow = () => {
    pushField();
    rows.push(row);
    row = [];
  };

  while (index < source.length) {
    const char = source[index];
    if (inQuotes) {
      if (char === '"') {
        if (source[index + 1] === '"') {
          field += '"';
          index += 2;
          continue;
        }
        inQuotes = false;
        index += 1;
        continue;
      }
      field += char;
      bytes += Buffer.byteLength(char, 'utf8');
      index += 1;
      if (bytes > maxBytes) {
        truncated = true;
        break;
      }
      continue;
    }
    if (char === '"') {
      inQuotes = true;
      index += 1;
      continue;
    }
    if (char === ',') {
      pushField();
      index += 1;
      continue;
    }
    if (char === '\r' || char === '\n') {
      pushRow();
      if (char === '\r' && source[index + 1] === '\n') index += 2;
      else index += 1;
      if (rows.length > maxRows) {
        truncated = true;
        break;
      }
      continue;
    }
    field += char;
    bytes += Buffer.byteLength(char, 'utf8');
    index += 1;
    if (bytes > maxBytes) {
      truncated = true;
      break;
    }
  }

  if (!truncated && (field.length > 0 || row.length > 0)) {
    pushRow();
  }

  return { rows, truncated };
}

/**
 * 生成预览。
 * @param {Buffer} buffer 原件字节
 * @param {string} format txt / md / csv
 * @returns {{kind:'text',text:string,truncated:boolean,bytes:number}
 *          |{kind:'table',columns:string[],rows:string[][],truncated:boolean,rowCount:number,columnCount:number}}
 */
function previewOf(buffer, format) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || '');
  if (format === 'csv') {
    const parsed = parseCsv(bytes.toString('utf8'));
    const header = parsed.rows[0] || [];
    const columns = header.slice(0, PREVIEW_MAX_COLUMNS);
    const columnTruncated = header.length > PREVIEW_MAX_COLUMNS;
    const dataRows = parsed.rows.slice(1, PREVIEW_MAX_ROWS + 1).map(row => {
      const cells = row.slice(0, PREVIEW_MAX_COLUMNS);
      while (cells.length < columns.length) cells.push('');
      return cells;
    });
    return {
      kind: 'table',
      columns,
      rows: dataRows,
      truncated:
        parsed.truncated ||
        columnTruncated ||
        parsed.rows.length > PREVIEW_MAX_ROWS + 1,
      rowCount: Math.max(0, parsed.rows.length - 1),
      columnCount: header.length,
    };
  }
  const { text, truncated } = truncateText(bytes.toString('utf8'), PREVIEW_MAX_BYTES);
  return { kind: 'text', text, truncated, bytes: bytes.length };
}

/**
 * DOCX 摘要（阶段 6B）：从已确认原件提取限长纯文本。
 * 这是"内容摘要"，不是排版预览：排版以下载的原件为准。
 * 提取失败抛 office_preview_unavailable，下载仍然可用。
 */
async function docxSummaryOf(buffer) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || '');
  let raw;
  try {
    // 延迟加载：只有真正预览 DOCX 时才付出 mammoth 的加载成本。
    const mammoth = require('mammoth');
    const result = await mammoth.extractRawText({ buffer: bytes });
    raw = String((result && result.value) || '');
  } catch (_) {
    throw new OfficeError(
      'office_preview_unavailable',
      '无法生成文档摘要，请直接下载原件',
      409
    );
  }
  const normalized = raw.replace(/\r\n?/g, '\n').trim();
  if (!normalized) {
    throw new OfficeError('office_preview_unavailable', '文档没有可摘要的正文，请直接下载原件', 409);
  }
  const { text, truncated } = truncateText(normalized, PREVIEW_MAX_BYTES);
  return {
    kind: 'text',
    text,
    truncated,
    bytes: bytes.length,
    note: '内容摘要，排版以下载文件为准',
  };
}

module.exports = {
  PREVIEW_MAX_BYTES,
  PREVIEW_MAX_ROWS,
  PREVIEW_MAX_COLUMNS,
  truncateText,
  parseCsv,
  previewOf,
  docxSummaryOf,
};
