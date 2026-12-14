/* global module */
/**
 * 阶段 6B：DocumentSpec v1（与 Word 库无关的内容模型）。
 *
 * 为什么单独一层：
 *   - 6D 的 PDF 要复用同一份文档内容，不能把 Word 库对象写进业务代码；
 *   - 模型只描述"文档里有什么"，渲染器负责"怎么排"；
 *   - 结构校验在这里一次说清，错误直接指到字段路径（blocks[2].level）。
 *
 * 本模块不 require 任何文档库，也不读磁盘。
 */
const { OfficeError } = require('./errors');

const VERSION = 1;

// 初始上限（任务书 §1）：结合现有请求上限与实测向下调整。
// 10 万字符 / 1000 块 / 合计 1 万单元格 / 单表 12 列。
const LIMITS = Object.freeze({
  maxChars: 100000,
  maxBlocks: 1000,
  maxCells: 10000,
  maxColumns: 12,
  maxTableRows: 500,
  maxListItems: 500,
  maxRuns: 50,
  maxBlockText: 5000,
  maxTitleChars: 200,
  maxCellChars: 2000,
});

const BLOCK_TYPES = Object.freeze([
  'heading',
  'paragraph',
  'bulletList',
  'numberedList',
  'table',
  'pageBreak',
]);

function invalid(message, path) {
  return new OfficeError('office_document_invalid', message, 400, { path });
}

function limitExceeded(message, path, details = {}) {
  return new OfficeError('office_document_limit_exceeded', message, 413, { path, ...details });
}

function requireText(value, path, { maxChars = LIMITS.maxBlockText } = {}) {
  if (typeof value !== 'string') throw invalid('必须是字符串', path);
  const text = value.trim();
  if (!text) throw invalid('不能为空', path);
  if (text.length > maxChars) {
    throw limitExceeded(`文本超过 ${maxChars} 个字符`, path, { chars: text.length });
  }
  return text;
}

function normalizeRuns(raw, path) {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw invalid('runs 必须是非空数组', `${path}.runs`);
  }
  if (raw.length > LIMITS.maxRuns) {
    throw limitExceeded(`runs 最多 ${LIMITS.maxRuns} 段`, `${path}.runs`, { runs: raw.length });
  }
  return raw.map((run, index) => {
    const runPath = `${path}.runs[${index}]`;
    if (!run || typeof run !== 'object' || Array.isArray(run)) {
      throw invalid('每一段必须是对象', runPath);
    }
    const text = requireText(run.text, `${runPath}.text`);
    if (run.bold !== undefined && typeof run.bold !== 'boolean') {
      throw invalid('bold 必须是布尔值', `${runPath}.bold`);
    }
    if (run.italic !== undefined && typeof run.italic !== 'boolean') {
      throw invalid('italic 必须是布尔值', `${runPath}.italic`);
    }
    return { text, bold: run.bold === true, italic: run.italic === true };
  });
}

function normalizeListItems(raw, path) {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw invalid('items 必须是非空数组', `${path}.items`);
  }
  if (raw.length > LIMITS.maxListItems) {
    throw limitExceeded(`列表最多 ${LIMITS.maxListItems} 项`, `${path}.items`, {
      items: raw.length,
    });
  }
  return raw.map((item, index) => {
    const itemPath = `${path}.items[${index}]`;
    if (typeof item === 'string') {
      return { text: requireText(item, itemPath), level: 0 };
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw invalid('列表项必须是字符串或对象', itemPath);
    }
    const level = item.level === undefined ? 0 : item.level;
    if (!Number.isInteger(level) || level < 0 || level > 1) {
      throw invalid('列表层级只支持 0 或 1', `${itemPath}.level`);
    }
    return { text: requireText(item.text, `${itemPath}.text`), level };
  });
}

function normalizeCell(value, path) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') {
    if (value.length > LIMITS.maxCellChars) {
      throw limitExceeded(`单元格最多 ${LIMITS.maxCellChars} 个字符`, path, {
        chars: value.length,
      });
    }
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw invalid('单元格数值必须是有限数字', path);
    return String(value);
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  throw invalid('单元格只支持字符串、数字、布尔值或空值', path);
}

function normalizeTable(raw, path, state) {
  const columns = raw.columns;
  if (!Array.isArray(columns) || columns.length === 0) {
    throw invalid('table.columns 必须是非空数组', `${path}.columns`);
  }
  if (columns.length > LIMITS.maxColumns) {
    throw limitExceeded(`单表最多 ${LIMITS.maxColumns} 列`, `${path}.columns`, {
      columns: columns.length,
    });
  }
  const normalizedColumns = columns.map((column, index) =>
    requireText(column, `${path}.columns[${index}]`, { maxChars: 200 })
  );
  const rows = raw.rows === undefined || raw.rows === null ? [] : raw.rows;
  if (!Array.isArray(rows)) throw invalid('table.rows 必须是数组', `${path}.rows`);
  if (rows.length > LIMITS.maxTableRows) {
    throw limitExceeded(`单表最多 ${LIMITS.maxTableRows} 行`, `${path}.rows`, {
      rows: rows.length,
    });
  }
  const normalizedRows = rows.map((row, rowIndex) => {
    const rowPath = `${path}.rows[${rowIndex}]`;
    if (!Array.isArray(row)) throw invalid('表格每一行必须是数组', rowPath);
    if (row.length !== normalizedColumns.length) {
      throw invalid('每行单元格数量必须与 columns 一致', rowPath);
    }
    return row.map((cell, columnIndex) => {
      state.cells += 1;
      if (state.cells > LIMITS.maxCells) {
        throw limitExceeded(`表格合计最多 ${LIMITS.maxCells} 个单元格`, rowPath, {
          cells: state.cells,
        });
      }
      return normalizeCell(cell, `${rowPath}[${columnIndex}]`);
    });
  });
  return { type: 'table', columns: normalizedColumns, rows: normalizedRows };
}

function normalizeBlock(block, index, state) {
  const path = `document.blocks[${index}]`;
  if (!block || typeof block !== 'object' || Array.isArray(block)) {
    throw invalid('每个块必须是对象', path);
  }
  const type = typeof block.type === 'string' ? block.type.trim() : '';
  if (!BLOCK_TYPES.includes(type)) {
    throw invalid(`未知的块类型：${type || '(空)'}`, `${path}.type`);
  }
  if (type === 'heading') {
    if (!Number.isInteger(block.level) || block.level < 1 || block.level > 3) {
      throw invalid('标题级别只支持 1–3', `${path}.level`);
    }
    const text = requireText(block.text, `${path}.text`);
    state.chars += text.length;
    return { type, level: block.level, text };
  }
  if (type === 'paragraph') {
    let runs;
    if (block.runs !== undefined) {
      runs = normalizeRuns(block.runs, path);
    } else if (block.text !== undefined) {
      runs = [{ text: requireText(block.text, `${path}.text`), bold: false, italic: false }];
    } else {
      throw invalid('段落必须提供 text 或 runs', `${path}.text`);
    }
    for (const run of runs) state.chars += run.text.length;
    return { type, runs };
  }
  if (type === 'bulletList' || type === 'numberedList') {
    const items = normalizeListItems(block.items, path);
    for (const item of items) state.chars += item.text.length;
    return { type, items };
  }
  if (type === 'table') {
    const table = normalizeTable(block, path, state);
    for (const column of table.columns) state.chars += column.length;
    for (const row of table.rows) for (const cell of row) state.chars += cell.length;
    return table;
  }
  return { type: 'pageBreak' };
}

/**
 * 规范化整份文档。返回的 canonical 对象可直接参与请求指纹与渲染。
 * 错误一律 fail-closed：不"尽力修补"，修补过的文档等于伪造内容。
 */
function normalizeDocumentSpec(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw invalid('document 必须是对象', 'document');
  }
  if (raw.version !== VERSION) {
    throw invalid(`document.version 必须是 ${VERSION}`, 'document.version');
  }
  const blocks = raw.blocks;
  if (!Array.isArray(blocks) || blocks.length === 0) {
    throw invalid('document.blocks 必须是非空数组', 'document.blocks');
  }
  if (blocks.length > LIMITS.maxBlocks) {
    throw limitExceeded(`文档最多 ${LIMITS.maxBlocks} 个块`, 'document.blocks', {
      blocks: blocks.length,
    });
  }
  let title = null;
  if (raw.title !== undefined && raw.title !== null) {
    if (typeof raw.title !== 'string') throw invalid('title 必须是字符串', 'document.title');
    const value = raw.title.trim();
    if (value.length > LIMITS.maxTitleChars) {
      throw limitExceeded(`标题最多 ${LIMITS.maxTitleChars} 个字符`, 'document.title');
    }
    title = value || null;
  }
  const state = { chars: 0, cells: 0 };
  if (title) state.chars += title.length;
  const normalizedBlocks = blocks.map((block, index) => normalizeBlock(block, index, state));
  if (state.chars > LIMITS.maxChars) {
    throw limitExceeded(`文档正文最多 ${LIMITS.maxChars} 个字符`, 'document', {
      chars: state.chars,
    });
  }
  return { version: VERSION, title, blocks: normalizedBlocks };
}

module.exports = {
  VERSION,
  LIMITS,
  BLOCK_TYPES,
  normalizeDocumentSpec,
};
