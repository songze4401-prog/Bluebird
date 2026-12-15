/* global module, Buffer */
/**
 * 阶段 6C1：XLSX 容器校验与独立 XML 核验（不依赖生成器）。
 *
 * 校验范围（只面向本系统生成的固定最小 OOXML 包，不开放任意文件导入）：
 *   - ZIP 可解、条目白名单（拒绝宏、外部链接、嵌入对象等额外部件）；
 *   - [Content_Types].xml 声明主工作簿类型与每个工作表；
 *   - 所有 XML/关系文件良构，关系只允许内部且指向白名单部件；
 *   - workbook 的 sheet 数量/顺序与 workbook.xml.rels、工作表部件一一对应；
 *   - 样式表、共享字符串计数、单元格引用/类型/样式索引；
 *   - 公式仅允许同列 SUM/AVERAGE/COUNT，范围从第 2 行到合计上一行，
 *     且缓存值（含全空列 AVERAGE 的 #DIV/0!）经独立重算严格相等核对（不设容差、
 *     不做金额舍入，显示的小数位只由 numFmt 控制）。
 *   - SpreadsheetML ST_Xstring（共享字符串与 sheet/@name）按规范单次解码 _xHHHH_，
 *     字面量保护序列 _x005F_ 只消费一次，不重复解码。
 */
const { OfficeError } = require('../errors');
const { unzip } = require('../docx/zip');

const MAIN_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml';
const WORKSHEET_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml';
const STYLES_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml';
const SHARED_STRINGS_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml';
const CORE_PROPS_CONTENT_TYPE = 'application/vnd.openxmlformats-package.core-properties+xml';
const APP_PROPS_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.extended-properties+xml';

const REQUIRED_PARTS = Object.freeze([
  '[Content_Types].xml',
  '_rels/.rels',
  'docProps/app.xml',
  'docProps/core.xml',
  'xl/workbook.xml',
  'xl/_rels/workbook.xml.rels',
  'xl/styles.xml',
  'xl/sharedStrings.xml',
]);

const FIXED_PART_RE =
  /^(?:\[Content_Types\]\.xml|_rels\/\.rels|docProps\/(?:app|core)\.xml|xl\/workbook\.xml|xl\/_rels\/workbook\.xml\.rels|xl\/(?:styles|sharedStrings)\.xml|xl\/worksheets\/sheet[1-8]\.xml)$/;

const REL_OFFICE_DOCUMENT =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument';
const REL_CORE_PROPERTIES =
  'http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties';
const REL_EXTENDED_PROPERTIES =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties';
const REL_WORKSHEET =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet';
const REL_STYLES = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles';
const REL_SHARED_STRINGS =
  'http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings';

const MAX_SHEETS = 8;
const MAX_COLUMNS = 64;
const MAX_DATA_ROWS = 10000;
const MAX_ROW_NUMBER = MAX_DATA_ROWS + 2; // 表头 + 数据 + 合计行
const MAX_CELLS = 100000;
const EXTRACT_VERSION = 1;

const FORMULA_RE = /^(SUM|AVERAGE|COUNT)\(([A-Z]{1,2})(\d+):([A-Z]{1,2})(\d+)\)$/;
const CELL_REF_RE = /^([A-Z]{1,2})(\d+)$/;

function mismatch(message, details = null) {
  return new OfficeError('office_format_mismatch', message, 409, details);
}

function columnIndexFromLetters(letters) {
  let value = 0;
  for (const char of letters) value = value * 26 + (char.charCodeAt(0) - 64);
  return value - 1;
}

function decodeEntities(text) {
  return String(text).replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (all, entity) => {
    if (entity === 'amp') return '&';
    if (entity === 'lt') return '<';
    if (entity === 'gt') return '>';
    if (entity === 'quot') return '"';
    if (entity === 'apos') return "'";
    const codePoint =
      entity[1] === 'x' ? parseInt(entity.slice(2), 16) : parseInt(entity.slice(1), 10);
    if (
      !Number.isInteger(codePoint) ||
      codePoint <= 0 ||
      codePoint > 0x10ffff ||
      (codePoint >= 0xd800 && codePoint <= 0xdfff)
    ) {
      throw mismatch('XML 数字实体超出合法字符范围');
    }
    return String.fromCodePoint(codePoint);
  });
}

/**
 * ST_Xstring 单次解码：左到右扫描 _xHHHH_/_XHHHH_，消费后永不回头重扫。
 * 例如 "_x005F_x0041_" 解码为 "_x0041_"（而不是再解成 "A"）。
 */
function decodeXstring(text) {
  const source = String(text);
  let out = '';
  let index = 0;
  while (index < source.length) {
    if (
      source[index] === '_' &&
      (source[index + 1] === 'x' || source[index + 1] === 'X') &&
      source[index + 6] === '_'
    ) {
      const hex = source.slice(index + 2, index + 6);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        out += String.fromCharCode(parseInt(hex, 16));
        index += 7;
        continue;
      }
    }
    out += source[index];
    index += 1;
  }
  return out;
}

function parseAttrs(tag, part) {
  const withoutEnd = tag.replace(/\/\s*>$/, '>').replace(/>$/, '');
  const nameMatch = /^<[A-Za-z_][\w:.-]*/.exec(withoutEnd);
  if (!nameMatch) throw mismatch('XML 标签名不合法', { part });
  const raw = withoutEnd.slice(nameMatch[0].length);
  const attrRe = /([A-Za-z_][\w:.-]*)\s*=\s*"([^"]*)"/g;
  const attrs = Object.create(null);
  let match = attrRe.exec(raw);
  while (match) {
    if (attrs[match[1]] !== undefined) {
      throw mismatch('XML 属性重复', { part, name: match[1] });
    }
    attrs[match[1]] = decodeEntities(match[2]);
    match = attrRe.exec(raw);
  }
  const rest = raw.replace(/([A-Za-z_][\w:.-]*)\s*=\s*"([^"]*)"/g, '').trim();
  if (rest) throw mismatch('XML 属性格式不合法', { part });
  return attrs;
}

/**
 * 轻量 XML 良构检查：单根、标签配对、属性双引号、实体合法、禁止 DOCTYPE/ENTITY/注释/CDATA。
 * 生成器只产出元素、属性、文本与 XML 声明，这套检查覆盖其全部语法面。
 */
function assertWellFormedXml(xml, part) {
  if (typeof xml !== 'string' || !xml.trim()) throw mismatch('XML 部件为空', { part });
  if (/<!(?:DOCTYPE|ENTITY|ELEMENT|ATTLIST)/i.test(xml)) {
    throw mismatch('XML 不允许 DOCTYPE/ENTITY 声明', { part });
  }
  if (/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.test(xml)) {
    throw mismatch('XML 实体不合法', { part });
  }
  const tagRe = /<[^>]*>/g;
  const stack = [];
  let roots = 0;
  let lastIndex = 0;
  let match = tagRe.exec(xml);
  while (match) {
    const before = xml.slice(lastIndex, match.index);
    if (before.trim() && stack.length === 0) {
      throw mismatch('XML 根元素外存在文本', { part });
    }
    const tag = match[0];
    lastIndex = tagRe.lastIndex;
    if (tag.startsWith('<?')) {
      if (!tag.endsWith('?>') || stack.length > 0 || roots > 0) {
        throw mismatch('XML 处理指令位置不合法', { part });
      }
    } else if (tag.startsWith('</')) {
      const close = /^<\/([A-Za-z_][\w:.-]*)\s*>$/.exec(tag);
      if (!close) throw mismatch('XML 结束标签不合法', { part });
      const open = stack.pop();
      if (open !== close[1]) throw mismatch('XML 标签未配对', { part });
    } else if (tag.startsWith('<!')) {
      throw mismatch('XML 不允许注释、CDATA 或声明', { part });
    } else {
      const open = /^<([A-Za-z_][\w:.-]*)([\s\S]*?)\/?\s*>$/.exec(tag);
      if (!open) throw mismatch('XML 开始标签不合法', { part });
      if (open[2] && open[2].includes('<')) throw mismatch('XML 属性中出现裸 <', { part });
      parseAttrs(tag, part);
      if (stack.length === 0) {
        roots += 1;
        if (roots > 1) throw mismatch('XML 只能有一个根元素', { part });
      }
      if (!/\/\s*>$/.test(tag)) stack.push(open[1]);
    }
    match = tagRe.exec(xml);
  }
  const trailing = xml.slice(lastIndex);
  if (trailing.trim() && stack.length === 0) {
    throw mismatch('XML 根元素后存在文本', { part });
  }
  if (stack.length > 0) throw mismatch('XML 标签未闭合', { part });
  if (roots !== 1) throw mismatch('XML 缺少根元素', { part });
  return true;
}

function decodePart(entries, name) {
  const data = entries.get(name);
  if (!data) throw mismatch('缺少必需部件', { part: name });
  const xml = data.toString('utf8');
  assertWellFormedXml(xml, name);
  return xml;
}

function tagsOf(xml, name) {
  const re = new RegExp(`<${name}\\b[^>]*>`, 'g');
  const tags = [];
  let match = re.exec(xml);
  while (match) {
    tags.push(match[0]);
    match = re.exec(xml);
  }
  return tags;
}

function assertRelationships(xml, part, baseDir, rules) {
  const rels = [];
  const seenIds = new Set();
  for (const tag of tagsOf(xml, 'Relationship')) {
    const attrs = parseAttrs(tag, part);
    const id = attrs.Id;
    const type = attrs.Type;
    const target = attrs.Target;
    if (!id || !type || !target) throw mismatch('关系缺少 Id/Type/Target', { part });
    if (seenIds.has(id)) throw mismatch('关系 Id 重复', { part, id });
    seenIds.add(id);
    if (attrs.TargetMode !== undefined && attrs.TargetMode.toLowerCase() !== 'internal') {
      throw mismatch('拒绝外部关系（TargetMode）', { part, id });
    }
    if (!rules.types.has(type)) {
      throw mismatch('关系中包含不允许的类型', { part, id, type });
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('/') || target.includes('\\')) {
      throw mismatch('关系目标必须是包内相对路径', { part, id });
    }
    const segments = (baseDir ? baseDir.split('/') : []).concat(target.split('/'));
    const resolved = [];
    for (const segment of segments) {
      if (!segment || segment === '.') continue;
      if (segment === '..') {
        if (resolved.length === 0) throw mismatch('关系目标越出包根目录', { part, id });
        resolved.pop();
      } else {
        resolved.push(segment);
      }
    }
    const resolvedTarget = resolved.join('/');
    if (!FIXED_PART_RE.test(resolvedTarget) && !/^xl\/worksheets\/sheet[1-8]\.xml$/.test(resolvedTarget)) {
      throw mismatch('关系目标不在部件白名单内', { part, id, target: resolvedTarget });
    }
    rels.push({ id, type, target: resolvedTarget });
  }
  return rels;
}

function parseSharedStrings(xml, part) {
  if (!/^[\s\S]*<sst\b/.test(xml) || !/<\/sst>\s*$/.test(xml)) {
    throw mismatch('sharedStrings.xml 根元素不符', { part });
  }
  const rootTag = /<sst\b[^>]*>/.exec(xml)[0];
  const attrs = parseAttrs(rootTag, part);
  const count = Number(attrs.count);
  const uniqueCount = Number(attrs.uniqueCount);
  if (!Number.isInteger(count) || count < 0 || !Number.isInteger(uniqueCount) || uniqueCount < 0) {
    throw mismatch('sharedStrings 计数属性不合法', { part });
  }
  const items = [];
  const siRe = /<si>([\s\S]*?)<\/si>/g;
  let match = siRe.exec(xml);
  while (match) {
    const inner = match[1];
    if (/<r\b/.test(inner)) throw mismatch('不支持富文本共享字符串', { part });
    const t = /^<t\b[^>]*>([\s\S]*?)<\/t>$/.exec(inner);
    if (!t) throw mismatch('共享字符串项结构不合法', { part });
    items.push(decodeXstring(decodeEntities(t[1])));
    match = siRe.exec(xml);
  }
  if (items.length !== uniqueCount) {
    throw mismatch('sharedStrings uniqueCount 与条目数不符', {
      part,
      uniqueCount,
      actual: items.length,
    });
  }
  // sst 内除 <si> 外只允许空白文本。
  const withoutItems = xml
    .replace(/<si>[\s\S]*?<\/si>/g, '')
    .replace(/^[\s\S]*?<sst\b[^>]*>/, '')
    .replace(/<\/sst>\s*$/, '');
  if (withoutItems.trim()) throw mismatch('sharedStrings 含未知内容', { part });
  return { items, count, uniqueCount };
}

// 6C1 固定写入的三种数字格式；用于把 XML 样式还原成可确认的列/单元格类型。
const XLSX_DATE_FORMAT = 'yyyy-mm-dd';
const XLSX_MONEY_FORMAT = '"¥"#,##0.00;[Red]-"¥"#,##0.00';
const XLSX_PERCENT_FORMAT = '0.0#%';

function classifyNumberFormat(numFmtId, formatCode) {
  if (numFmtId === 0 || formatCode === 'General' || formatCode === undefined || formatCode === null) {
    return 'number';
  }
  const code = String(formatCode);
  if (code.toLowerCase() === XLSX_DATE_FORMAT) return 'date';
  if (code === XLSX_MONEY_FORMAT) return 'money';
  if (code === XLSX_PERCENT_FORMAT) return 'percent';
  return 'unknown';
}

function parseStyles(xml, part) {
  if (!/<styleSheet\b/.test(xml)) throw mismatch('styles.xml 缺少 styleSheet', { part });
  const customFormats = new Map();
  for (const tag of tagsOf(xml, 'numFmt')) {
    const attrs = parseAttrs(tag, part);
    const id = Number(attrs.numFmtId);
    if (Number.isInteger(id) && id >= 0 && typeof attrs.formatCode === 'string') {
      customFormats.set(id, attrs.formatCode);
    }
  }
  const block = /<cellXfs\b([^>]*)>([\s\S]*?)<\/cellXfs>/.exec(xml);
  if (!block) throw mismatch('styles.xml 缺少 cellXfs', { part });
  const attrs = parseAttrs(`<cellXfs ${block[1].trim()} >`, part);
  const count = Number(attrs.count);
  const xfTags = tagsOf(block[2], 'xf');
  if (!Number.isInteger(count) || count < 1 || count !== xfTags.length) {
    throw mismatch('cellXfs 数量不一致', { part, count, actual: xfTags.length });
  }
  const cellFormats = xfTags.map(tag => {
    const xf = parseAttrs(tag, part);
    const numFmtId = xf.numFmtId === undefined ? 0 : Number(xf.numFmtId);
    if (!Number.isInteger(numFmtId) || numFmtId < 0) {
      throw mismatch('cellXfs numFmtId 不合法', { part });
    }
    return classifyNumberFormat(numFmtId, customFormats.get(numFmtId));
  });
  return { cellXfsCount: count, cellFormats };
}

function normalizeZero(value) {
  return Object.is(value, -0) ? 0 : value;
}

/** 公式缓存必须与重算结果严格相等；绝不使用容差或舍入掩盖差异。 */
function exactNumberEqual(cached, expected) {
  return normalizeZero(cached) === normalizeZero(expected);
}

function parseFiniteNumber(text, part, ref) {
  if (!/^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) {
    throw mismatch('数值单元格格式不合法', { part, ref });
  }
  const value = Number(text);
  if (!Number.isFinite(value)) throw mismatch('数值单元格不是有限数', { part, ref });
  return value;
}

function parseWorksheet(xml, part, sharedStrings, cellXfsCount, options = {}) {
  const cellFormats = Array.isArray(options.cellFormats) ? options.cellFormats : [];
  const collect = options.collect === true;
  if (!/^[\s\S]*<worksheet\b/.test(xml) || !/<\/worksheet>\s*$/.test(xml)) {
    throw mismatch('工作表根元素不符', { part });
  }
  const dimTag = tagsOf(xml, 'dimension')[0];
  if (!dimTag) throw mismatch('工作表缺少 dimension', { part });
  const dimAttrs = parseAttrs(dimTag, part);
  const dimMatch = /^A1:([A-Z]{1,2})(\d+)$/.exec(dimAttrs.ref || '');
  if (!dimMatch) throw mismatch('dimension 范围不合法', { part, ref: dimAttrs.ref || null });
  const dimensionEndCol = columnIndexFromLetters(dimMatch[1]);
  const dimensionEndRow = Number(dimMatch[2]);
  if (dimensionEndCol >= MAX_COLUMNS || dimensionEndRow > MAX_ROW_NUMBER) {
    throw mismatch('dimension 超出工作簿行列上限', { part });
  }

  const paneTag = tagsOf(xml, 'pane')[0];
  let freeze = null;
  if (paneTag) {
    const attrs = parseAttrs(paneTag, part);
    if (attrs.state !== 'frozen' || attrs.ySplit !== '1' || attrs.topLeftCell !== 'A2') {
      throw mismatch('冻结窗格只允许冻结首行', { part });
    }
    freeze = { state: 'frozen', ySplit: 1, topLeftCell: 'A2' };
  }

  const filterTag = tagsOf(xml, 'autoFilter')[0];
  let autoFilter = null;
  if (filterTag) {
    const attrs = parseAttrs(filterTag, part);
    const match = /^A1:([A-Z]{1,2})(\d+)$/.exec(attrs.ref || '');
    if (!match) throw mismatch('autoFilter 范围不合法', { part, ref: attrs.ref || null });
    const endCol = columnIndexFromLetters(match[1]);
    const endRow = Number(match[2]);
    if (endCol >= MAX_COLUMNS || endRow < 1 || endRow > MAX_ROW_NUMBER) {
      throw mismatch('autoFilter 范围超出上限', { part });
    }
    autoFilter = { ref: attrs.ref, endCol, endRow };
  }

  const sheetData = /<sheetData>([\s\S]*?)<\/sheetData>/.exec(xml);
  if (!sheetData) throw mismatch('工作表缺少 sheetData', { part });
  const rowRe = /<row\b([^>]*)>([\s\S]*?)<\/row>/g;
  const cellsByRow = new Map();
  const cellsByColumn = new Map();
  const formulaCells = [];
  const collectedRows = collect ? new Map() : null;
  let rowCount = 0;
  let cellCount = 0;
  let lastRowNumber = 0;
  let maxColumnIndex = 0;
  let sharedRefs = 0;

  let rowMatch = rowRe.exec(sheetData[1]);
  let lastRow = 0;
  while (rowMatch) {
    const rowAttrs = parseAttrs(`<row ${rowMatch[1].trim()} >`, part);
    const rowNumber = Number(rowAttrs.r);
    if (!Number.isInteger(rowNumber) || rowNumber < 1 || rowNumber > MAX_ROW_NUMBER) {
      throw mismatch('行号不合法', { part, row: rowAttrs.r || null });
    }
    if (rowNumber <= lastRow) throw mismatch('行号必须严格递增且不重复', { part, row: rowNumber });
    lastRow = rowNumber;
    lastRowNumber = rowNumber;
    rowCount += 1;

    const rowCells = new Map();
    let collectedRow = null;
    const cellRe = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cellMatch = cellRe.exec(rowMatch[2]);
    let lastCol = -1;
    while (cellMatch) {
      const attrs = parseAttrs(`<c ${cellMatch[1].trim()} >`, part);
      const ref = attrs.r || '';
      const refMatch = CELL_REF_RE.exec(ref);
      if (!refMatch) throw mismatch('单元格引用不合法', { part, ref });
      const colIndex = columnIndexFromLetters(refMatch[1]);
      const refRow = Number(refMatch[2]);
      if (colIndex >= MAX_COLUMNS) throw mismatch('单元格列号超过 64 列上限', { part, ref });
      if (refRow !== rowNumber) throw mismatch('单元格引用行号与所在行不符', { part, ref });
      if (colIndex <= lastCol) throw mismatch('单元格必须按列严格递增且不重复', { part, ref });
      lastCol = colIndex;
      maxColumnIndex = Math.max(maxColumnIndex, colIndex);
      cellCount += 1;

      const styleIndex = attrs.s === undefined ? 0 : Number(attrs.s);
      if (!Number.isInteger(styleIndex) || styleIndex < 0 || styleIndex >= cellXfsCount) {
        throw mismatch('单元格样式索引越界', { part, ref, style: attrs.s || null });
      }
      const type = attrs.t;
      if (type !== undefined && !['s', 'b', 'e'].includes(type)) {
        throw mismatch('不支持的单元格类型标记', { part, ref, t: type });
      }

      const inner = cellMatch[2] || '';
      const fMatches = inner.match(/<f\b[^>]*>[\s\S]*?<\/f>/g) || [];
      const vMatches = inner.match(/<v\b[^>]*>[\s\S]*?<\/v>/g) || [];
      if (fMatches.length > 1 || vMatches.length > 1) {
        throw mismatch('单元格包含重复的公式或值', { part, ref });
      }
      if (/<f\b/.test(inner) && !/<f>[\s\S]*?<\/f>/.test(inner)) {
        throw mismatch('公式元素格式不合法', { part, ref });
      }
      if (/<v\b/.test(inner) && !/<v>[\s\S]*?<\/v>/.test(inner)) {
        throw mismatch('值元素格式不合法', { part, ref });
      }
      const leftover = inner
        .replace(/<f\b[^>]*>[\s\S]*?<\/f>/g, '')
        .replace(/<v\b[^>]*>[\s\S]*?<\/v>/g, '');
      if (leftover.trim()) throw mismatch('单元格包含未知内容', { part, ref });

      const formula = fMatches.length ? decodeEntities(/<f>([\s\S]*?)<\/f>/.exec(inner)[1]) : null;
      const valueText =
        vMatches.length ? decodeEntities(/<v>([\s\S]*?)<\/v>/.exec(inner)[1]) : null;

      const parsed = {
        ref,
        row: rowNumber,
        col: colIndex,
        style: styleIndex,
        type: type || null,
        formula,
        valueText,
        kind: 'blank',
        value: null,
      };

      if (formula !== null) {
        if (valueText === null) throw mismatch('公式单元格缺少缓存值', { part, ref });
        const match = FORMULA_RE.exec(formula);
        if (!match) throw mismatch('公式不在允许的 SUM/AVERAGE/COUNT 白名单内', { part, ref });
        const [, op, startCol, startRowText, endCol, endRowText] = match;
        const startRow = Number(startRowText);
        const endRow = Number(endRowText);
        if (startCol !== endCol || startCol !== refMatch[1]) {
          throw mismatch('公式只能引用同列范围', { part, ref, formula });
        }
        if (!Number.isInteger(startRow) || !Number.isInteger(endRow) || startRow < 2 || endRow < startRow) {
          throw mismatch('公式范围不合法', { part, ref, formula });
        }
        if (endRow > MAX_DATA_ROWS + 1) throw mismatch('公式范围超出行上限', { part, ref });
        parsed.kind = 'formula';
        parsed.op = op;
        parsed.range = { startRow, endRow, col: colIndex };
        if (type === 'e') {
          if (valueText !== '#DIV/0!') throw mismatch('公式错误缓存值只允许 #DIV/0!', { part, ref });
          parsed.cachedError = valueText;
        } else if (type === undefined) {
          parsed.value = parseFiniteNumber(valueText, part, ref);
        } else {
          throw mismatch('公式缓存值类型不合法', { part, ref, t: type });
        }
        formulaCells.push(parsed);
      } else if (valueText === null) {
        if (type !== undefined) throw mismatch('非空白单元格缺少值', { part, ref });
        // 仅带样式的空白单元格：kind 保持 blank。
      } else if (type === 's') {
        if (!/^\d+$/.test(valueText)) throw mismatch('共享字符串索引不合法', { part, ref });
        const index = Number(valueText);
        if (index < 0 || index >= sharedStrings.length) {
          throw mismatch('共享字符串索引越界', { part, ref, index });
        }
        parsed.kind = 'string';
        parsed.value = sharedStrings[index];
        sharedRefs += 1;
      } else if (type === 'b') {
        if (valueText !== '0' && valueText !== '1') {
          throw mismatch('布尔值只能是 0 或 1', { part, ref });
        }
        parsed.kind = 'boolean';
        parsed.value = valueText === '1';
      } else if (type === 'e') {
        throw mismatch('不允许写入非公式错误值', { part, ref });
      } else {
        parsed.kind = 'number';
        parsed.value = parseFiniteNumber(valueText, part, ref);
      }

      if (collect && formula === null) {
        let compact = null;
        if (parsed.kind === 'string') compact = ['text', parsed.value];
        else if (parsed.kind === 'boolean') compact = ['boolean', parsed.value];
        else if (parsed.kind === 'number') {
          const formatKind = cellFormats[styleIndex] || 'unknown';
          compact = [formatKind, parsed.value];
        }
        if (compact) {
          if (!collectedRow) {
            collectedRow = new Array(dimensionEndCol + 1).fill(null);
            collectedRows.set(rowNumber, collectedRow);
          }
          collectedRow[colIndex] = compact;
        }
      }
      rowCells.set(colIndex, parsed);
      if (!cellsByColumn.has(colIndex)) cellsByColumn.set(colIndex, new Map());
      cellsByColumn.get(colIndex).set(rowNumber, parsed);
      cellMatch = cellRe.exec(rowMatch[2]);
    }
    if (rowCells.size === 0) throw mismatch('数据行不能为空行元素', { part, row: rowNumber });
    cellsByRow.set(rowNumber, rowCells);
    rowMatch = rowRe.exec(sheetData[1]);
  }
  if (rowCount === 0) throw mismatch('工作表没有任何行', { part });
  if (dimensionEndRow !== lastRowNumber || dimensionEndCol !== maxColumnIndex) {
    throw mismatch('dimension 与实际表格范围不一致', {
      part,
      dimension: dimAttrs.ref,
      actual: `A1:${dimensionEndCol === maxColumnIndex ? dimMatch[1] : '?'}${lastRowNumber}`,
    });
  }
  if (cellCount > MAX_CELLS) throw mismatch('工作表单元格数超过上限', { part, cellCount });

  // 公式必须在最后一行（合计行），范围从第 2 行到合计上一行；逐格独立重算缓存。
  for (const cell of formulaCells) {
    if (cell.row !== lastRowNumber) {
      throw mismatch('公式只能出现在合计行', { part, ref: cell.ref });
    }
    if (cell.range.startRow !== 2 || cell.range.endRow !== cell.row - 1) {
      throw mismatch('公式范围必须覆盖全部数据行且跳过表头与合计行', {
        part,
        ref: cell.ref,
        formula: cell.formula,
      });
    }
    const columnCells = cellsByColumn.get(cell.col) || new Map();
    const values = [];
    for (let row = cell.range.startRow; row <= cell.range.endRow; row += 1) {
      const source = columnCells.get(row);
      if (source && source.kind === 'number') values.push(source.value);
    }
    if (cell.op === 'COUNT') {
      if (cell.cachedError) throw mismatch('COUNT 不应返回错误缓存', { part, ref: cell.ref });
      if (cell.value !== values.length) {
        throw mismatch('COUNT 缓存值重算不一致', {
          part,
          ref: cell.ref,
          expected: values.length,
          cached: cell.value,
        });
      }
      continue;
    }
    if (values.length === 0) {
      if (cell.op === 'AVERAGE') {
        if (cell.cachedError !== '#DIV/0!') {
          throw mismatch('全空列 AVERAGE 必须缓存 #DIV/0!', { part, ref: cell.ref });
        }
        continue;
      }
      if (cell.cachedError || cell.value !== 0) {
        throw mismatch('全空列 SUM 必须缓存 0', { part, ref: cell.ref });
      }
      continue;
    }
    if (cell.cachedError) throw mismatch('有数据的列不应缓存错误值', { part, ref: cell.ref });
    let sum = 0;
    for (const value of values) sum += value;
    const expected = cell.op === 'SUM' ? sum : sum / values.length;
    // 与同一公式的未舍入 IEEE-754 结果严格比较；金额显示两位由 numFmt 负责，
    // 缓存不得单独舍入，也不接受容差近似。
    if (!exactNumberEqual(cell.value, expected)) {
      throw mismatch('公式缓存值重算不一致', {
        part,
        ref: cell.ref,
        expected,
        cached: cell.value,
      });
    }
  }

  // 筛选范围不得越过表格末行；若最后一行是合计行（存在公式），筛选不得包含合计。
  if (autoFilter) {
    if (autoFilter.endCol !== maxColumnIndex) {
      throw mismatch('autoFilter 结束列必须覆盖全部列', { part, ref: autoFilter.ref });
    }
    const limit = formulaCells.length > 0 ? lastRowNumber - 1 : lastRowNumber;
    if (autoFilter.endRow !== limit) {
      throw mismatch('autoFilter 范围必须覆盖表头与全部数据行且不含合计行', {
        part,
        ref: autoFilter.ref,
      });
    }
  }

  return {
    part,
    rowCount,
    cellCount,
    lastRow: lastRowNumber,
    lastColumn: maxColumnIndex,
    dimension: dimAttrs.ref,
    freeze,
    autoFilter: autoFilter ? autoFilter.ref : null,
    sharedRefs,
    formulaCells,
    collectedRows: collect ? collectedRows : null,
  };
}

/** 从已校验的解析结果构造只读工作簿结构（供预览/分页缓存，不包含公式重算）。 */
function buildExtractedSheet(sheet, parsed, cellFormats) {
  const columnCount = parsed.lastColumn + 1;
  const hasTotals = parsed.formulaCells.length > 0;
  const dataEndRow = hasTotals ? parsed.lastRow - 1 : parsed.lastRow;
  const rowCount = Math.max(0, dataEndRow - 1);
  const headerRow = parsed.collectedRows.get(1) || [];
  const titles = new Array(columnCount);
  for (let col = 0; col < columnCount; col += 1) {
    const cell = headerRow[col];
    titles[col] = cell && cell[0] === 'text' ? cell[1] : '';
  }
  const rows = new Array(rowCount);
  for (let index = 0; index < rowCount; index += 1) {
    const source = parsed.collectedRows.get(index + 2);
    const row = new Array(columnCount);
    for (let col = 0; col < columnCount; col += 1) {
      row[col] = source && source[col] ? source[col] : null;
    }
    rows[index] = row;
  }
  const columnTypes = new Array(columnCount);
  for (let col = 0; col < columnCount; col += 1) {
    let kind = null;
    let mixed = false;
    for (let index = 0; index < rowCount; index += 1) {
      const cell = rows[index][col];
      if (!cell) continue;
      if (kind === null) kind = cell[0];
      else if (kind !== cell[0]) {
        mixed = true;
        break;
      }
    }
    columnTypes[col] = kind === null || mixed ? 'unknown' : kind;
  }
  const totals = new Array(columnCount).fill(null);
  for (const cell of parsed.formulaCells) {
    const kind =
      cell.cachedError !== undefined
        ? 'error'
        : cellFormats[cell.style] && cellFormats[cell.style] !== 'unknown'
          ? cellFormats[cell.style]
          : 'number';
    totals[cell.col] = {
      op: cell.op,
      kind,
      value: cell.cachedError !== undefined ? cell.cachedError : cell.value,
    };
  }
  return {
    name: sheet.name,
    freezeHeader: Boolean(parsed.freeze),
    autoFilter: Boolean(parsed.autoFilter),
    columnCount,
    rowCount,
    hasTotals,
    titles,
    columnTypes,
    rows,
    totals,
  };
}

/**
 * 解析并核验 XLSX。返回结构化摘要；任何不符抛 office_format_mismatch。
 * 该函数不依赖 xlsx/render 生成库，可用作提交前 verify 与独立回读。
 */
function parseXlsx(buffer, options = {}, collect = false) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw mismatch('XLSX 内容为空');
  const entries = unzip(buffer, { maxEntries: 64, maxTotalBytes: 64 * 1024 * 1024 });

  // 只允许固定部件白名单：宏、外部链接、嵌入对象、额外工作表等一律拒绝。
  for (const name of entries.keys()) {
    if (!FIXED_PART_RE.test(name)) throw mismatch('XLSX 含不在白名单内的部件', { part: name });
  }
  for (const required of REQUIRED_PARTS) {
    if (!entries.has(required)) throw mismatch('XLSX 缺少必需部件', { part: required });
  }
  const sheetPartNames = Array.from(entries.keys())
    .filter(name => /^xl\/worksheets\/sheet\d+\.xml$/.test(name))
    .sort();
  if (sheetPartNames.length === 0) throw mismatch('XLSX 没有工作表');
  if (sheetPartNames.length > MAX_SHEETS) throw mismatch('XLSX 工作表数量超限');
  const expectedSheetNames = Array.from(
    { length: sheetPartNames.length },
    (_, index) => `xl/worksheets/sheet${index + 1}.xml`
  );
  if (sheetPartNames.join('\n') !== expectedSheetNames.join('\n')) {
    throw mismatch('工作表部件编号不连续');
  }

  // 先解码校验所有 XML/关系部件（保证后续正则读取都基于良构 XML）。
  const xmlParts = new Map();
  for (const name of entries.keys()) {
    if (name.endsWith('.xml') || name.endsWith('.rels')) {
      xmlParts.set(name, decodePart(entries, name));
    }
  }
  if (!xmlParts.has('xl/workbook.xml') || !xmlParts.has('xl/_rels/workbook.xml.rels')) {
    throw mismatch('XLSX 缺少工作簿或关系部件');
  }

  // [Content_Types].xml
  const contentTypesXml = xmlParts.get('[Content_Types].xml');
  if (/macroEnabled|vbaProject|application\/vnd\.ms-excel/i.test(contentTypesXml)) {
    throw mismatch('拒绝含宏或旧式可执行内容类型的工作簿');
  }
  const defaults = new Map();
  for (const tag of tagsOf(contentTypesXml, 'Default')) {
    const attrs = parseAttrs(tag, '[Content_Types].xml');
    if (!attrs.Extension || !attrs.ContentType) throw mismatch('Content_Types Default 不完整');
    const ext = attrs.Extension.toLowerCase();
    if (defaults.has(ext)) throw mismatch('Content_Types Default 重复', { ext });
    defaults.set(ext, attrs.ContentType);
  }
  if (
    defaults.get('rels') !== 'application/vnd.openxmlformats-package.relationships+xml' ||
    defaults.get('xml') !== 'application/xml'
  ) {
    throw mismatch('Content_Types 缺少 rels/xml 默认类型');
  }
  const overrides = new Map();
  for (const tag of tagsOf(contentTypesXml, 'Override')) {
    const attrs = parseAttrs(tag, '[Content_Types].xml');
    if (!attrs.PartName || !attrs.ContentType) throw mismatch('Content_Types Override 不完整');
    if (overrides.has(attrs.PartName)) {
      throw mismatch('Content_Types Override 重复', { part: attrs.PartName });
    }
    overrides.set(attrs.PartName, attrs.ContentType);
  }
  const expectedOverrides = new Map([
    ['/xl/workbook.xml', MAIN_CONTENT_TYPE],
    ['/xl/styles.xml', STYLES_CONTENT_TYPE],
    ['/xl/sharedStrings.xml', SHARED_STRINGS_CONTENT_TYPE],
    ['/docProps/core.xml', CORE_PROPS_CONTENT_TYPE],
    ['/docProps/app.xml', APP_PROPS_CONTENT_TYPE],
    ...sheetPartNames.map(name => [`/${name}`, WORKSHEET_CONTENT_TYPE]),
  ]);
  if (overrides.size !== expectedOverrides.size) {
    throw mismatch('Content_Types Override 数量与部件不符');
  }
  for (const [partName, contentType] of expectedOverrides) {
    if (overrides.get(partName) !== contentType) {
      throw mismatch('Content_Types 缺少或写错部件类型', {
        part: partName,
        expected: contentType,
        actual: overrides.get(partName) || null,
      });
    }
  }

  // 包级关系（只允许 officeDocument + core/app 属性，且目标固定）。
  const rootRels = assertRelationships(
    xmlParts.get('_rels/.rels'),
    '_rels/.rels',
    '',
    {
      types: new Set([REL_OFFICE_DOCUMENT, REL_CORE_PROPERTIES, REL_EXTENDED_PROPERTIES]),
    }
  );
  const rootTargetByType = new Map();
  for (const rel of rootRels) {
    if (rootTargetByType.has(rel.type)) throw mismatch('包级关系类型重复', { type: rel.type });
    rootTargetByType.set(rel.type, rel.target);
  }
  if (
    rootTargetByType.get(REL_OFFICE_DOCUMENT) !== 'xl/workbook.xml' ||
    rootTargetByType.get(REL_CORE_PROPERTIES) !== 'docProps/core.xml' ||
    rootTargetByType.get(REL_EXTENDED_PROPERTIES) !== 'docProps/app.xml' ||
    rootTargetByType.size !== 3
  ) {
    throw mismatch('包级关系目标或数量不符');
  }

  // workbook.xml
  const workbookXml = xmlParts.get('xl/workbook.xml');
  if (!/^[\s\S]*<workbook\b/.test(workbookXml) || !/<\/workbook>\s*$/.test(workbookXml)) {
    throw mismatch('workbook.xml 根元素不符');
  }
  const workbookPrTag = tagsOf(workbookXml, 'workbookPr')[0];
  if (!workbookPrTag) throw mismatch('workbook.xml 缺少 workbookPr');
  const workbookPr = parseAttrs(workbookPrTag, 'xl/workbook.xml');
  if (workbookPr.date1904 !== undefined && !['false', '0'].includes(workbookPr.date1904)) {
    throw mismatch('只支持 Excel 1900 日期系统');
  }
  const calcPrTag = tagsOf(workbookXml, 'calcPr')[0];
  if (!calcPrTag) throw mismatch('workbook.xml 缺少 calcPr');
  const calcPr = parseAttrs(calcPrTag, 'xl/workbook.xml');
  if (calcPr.fullCalcOnLoad !== '1') throw mismatch('工作簿必须设置 fullCalcOnLoad=1 以便打开时重算');
  const sheetTags = tagsOf(workbookXml, 'sheet');
  if (sheetTags.length === 0) throw mismatch('workbook.xml 没有工作表');
  if (sheetTags.length !== sheetPartNames.length) {
    throw mismatch('workbook 工作表数量与工作表部件数量不符', {
      sheets: sheetTags.length,
      parts: sheetPartNames.length,
    });
  }
  const sheetDefs = [];
  const seenSheetNames = new Set();
  const seenSheetIds = new Set();
  for (const tag of sheetTags) {
    const attrs = parseAttrs(tag, 'xl/workbook.xml');
    if (!attrs.name || !attrs.sheetId || !attrs['r:id']) throw mismatch('sheet 定义不完整');
    const sheetName = decodeXstring(attrs.name);
    if (!sheetName) throw mismatch('sheet 名称为空');
    const folded = sheetName.toLowerCase();
    if (seenSheetNames.has(folded)) throw mismatch('工作表名称重复', { name: sheetName });
    seenSheetNames.add(folded);
    if (seenSheetIds.has(attrs.sheetId)) throw mismatch('sheetId 重复');
    seenSheetIds.add(attrs.sheetId);
    sheetDefs.push({ name: sheetName, sheetId: attrs.sheetId, relId: attrs['r:id'] });
  }

  // workbook 关系：工作表与 sheet 一一对应，styles/sharedStrings 各一。
  const workbookRels = assertRelationships(
    xmlParts.get('xl/_rels/workbook.xml.rels'),
    'xl/_rels/workbook.xml.rels',
    'xl',
    { types: new Set([REL_WORKSHEET, REL_STYLES, REL_SHARED_STRINGS]) }
  );
  const relById = new Map();
  const worksheetTargets = new Set();
  let stylesTarget = null;
  let sharedTarget = null;
  for (const rel of workbookRels) {
    if (relById.has(rel.id)) throw mismatch('workbook 关系 Id 重复', { id: rel.id });
    relById.set(rel.id, rel);
    if (rel.type === REL_WORKSHEET) {
      if (worksheetTargets.has(rel.target)) throw mismatch('多个 sheet 指向同一工作表部件');
      worksheetTargets.add(rel.target);
    } else if (rel.type === REL_STYLES) {
      if (stylesTarget) throw mismatch('styles 关系重复');
      stylesTarget = rel.target;
    } else {
      if (sharedTarget) throw mismatch('sharedStrings 关系重复');
      sharedTarget = rel.target;
    }
  }
  if (stylesTarget !== 'xl/styles.xml' || sharedTarget !== 'xl/sharedStrings.xml') {
    throw mismatch('workbook 缺少 styles 或 sharedStrings 关系');
  }
  const resolvedSheets = sheetDefs.map(sheet => {
    const rel = relById.get(sheet.relId);
    if (!rel || rel.type !== REL_WORKSHEET) {
      throw mismatch('sheet 的 r:id 未指向 worksheet 关系', { name: sheet.name });
    }
    if (!worksheetTargets.has(rel.target)) throw mismatch('worksheet 关系目标不合法');
    return { ...sheet, part: rel.target };
  });
  const orderedParts = resolvedSheets.map(sheet => sheet.part).sort();
  if (orderedParts.join('\n') !== sheetPartNames.join('\n') || new Set(orderedParts).size !== sheetDefs.length) {
    throw mismatch('工作表关系与工作表部件不是一一对应');
  }
  if (worksheetTargets.size !== resolvedSheets.length) {
    throw mismatch('存在未被 sheet 引用的 worksheet 关系');
  }
  for (const target of worksheetTargets) {
    if (!entries.has(target)) throw mismatch('worksheet 关系指向不存在的工作表部件', { part: target });
  }

  const styles = parseStyles(xmlParts.get('xl/styles.xml'), 'xl/styles.xml');
  const shared = parseSharedStrings(xmlParts.get('xl/sharedStrings.xml'), 'xl/sharedStrings.xml');

  let totalCells = 0;
  let totalSharedRefs = 0;
  let totalFormulaCells = 0;
  const sheets = [];
  const extractedSheets = collect ? [] : null;
  for (const sheet of resolvedSheets) {
    const part = sheet.part;
    const parsed = parseWorksheet(xmlParts.get(part), part, shared.items, styles.cellXfsCount, {
      collect,
      cellFormats: styles.cellFormats,
    });
    totalCells += parsed.cellCount;
    totalSharedRefs += parsed.sharedRefs;
    totalFormulaCells += parsed.formulaCells.length;
    if (collect) extractedSheets.push(buildExtractedSheet(sheet, parsed, styles.cellFormats));
    sheets.push({
      name: sheet.name,
      sheetId: sheet.sheetId,
      part,
      dimension: parsed.dimension,
      rows: parsed.rowCount,
      cells: parsed.cellCount,
      lastRow: parsed.lastRow,
      freeze: parsed.freeze,
      autoFilter: parsed.autoFilter,
      formulas: parsed.formulaCells.map(cell => ({
        ref: cell.ref,
        formula: cell.formula,
        cached: cell.cachedError !== undefined ? { type: 'e', value: cell.cachedError } : cell.value,
      })),
    });
  }
  if (totalCells > MAX_CELLS) throw mismatch('整本工作簿单元格数超过上限', { cells: totalCells });
  if (totalSharedRefs !== shared.count) {
    throw mismatch('sharedStrings count 与实际引用次数不符', {
      expected: shared.count,
      actual: totalSharedRefs,
    });
  }

  const strings = { count: shared.count, uniqueCount: shared.uniqueCount };
  // 仅供独立核验/测试读取解码后的共享字符串（默认不返回，避免大表摘要膨胀）。
  if (options && options.includeStrings === true) strings.items = shared.items.slice();

  const summary = {
    sheetCount: sheets.length,
    sheets,
    strings,
    styles: { cellXfsCount: styles.cellXfsCount },
    totals: {
      cells: totalCells,
      sharedRefs: totalSharedRefs,
      formulaCells: totalFormulaCells,
    },
    entries: Array.from(entries.keys()),
  };
  if (collect) return { summary, extracted: extractedSheets };
  return summary;
}

function inspectXlsx(buffer, options = {}) {
  return parseXlsx(buffer, options, false);
}

/** 完整校验 + 提取受限工作簿结构（只在 Worker 中调用；不含原始 XML / ZIP 字节）。 */
function extractWorkbook(buffer) {
  const parsed = parseXlsx(buffer, {}, true);
  return { extractVersion: EXTRACT_VERSION, sheets: parsed.extracted };
}

function verifyXlsx(buffer) {
  parseXlsx(buffer, {}, false);
  return true;
}

module.exports = {
  REQUIRED_PARTS,
  FIXED_PART_RE,
  MAIN_CONTENT_TYPE,
  WORKSHEET_CONTENT_TYPE,
  STYLES_CONTENT_TYPE,
  SHARED_STRINGS_CONTENT_TYPE,
  MAX_SHEETS,
  MAX_COLUMNS,
  MAX_DATA_ROWS,
  MAX_CELLS,
  EXTRACT_VERSION,
  XLSX_DATE_FORMAT,
  XLSX_MONEY_FORMAT,
  XLSX_PERCENT_FORMAT,
  assertWellFormedXml,
  decodeEntities,
  decodeXstring,
  inspectXlsx,
  extractWorkbook,
  verifyXlsx,
};
