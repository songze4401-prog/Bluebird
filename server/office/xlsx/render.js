/* global module, Buffer */
/**
 * 阶段 6C1：WorkbookSpec v1 → XLSX 字节（只在 Worker 线程加载）。
 *
 * 生成的是固定最小 OOXML 包：
 *   [Content_Types].xml、_rels/.rels、docProps/{core,app}.xml、
 *   xl/workbook.xml、xl/_rels/workbook.xml.rels、xl/styles.xml、
 *   xl/sharedStrings.xml、xl/worksheets/sheetN.xml。
 *
 * 设计要点：
 *   - 文本一律写 sharedStrings（t="s"），数值/日期写数字序列，布尔写 t="b"；
 *     公式样字符串仍是普通文本，不加前缀、不写 <f>。
 *   - 合计只由服务端按 totals 生成同列 SUM/AVERAGE/COUNT，同时写 <f> 与 <v>；
 *     缓存写同一公式的未舍入数值（金额显示两位由 numFmt 控制），全空列 AVERAGE
 *     缓存 #DIV/0!；打开时由 fullCalcOnLoad=1 触发重算。
 *   - SpreadsheetML 字符串（共享字符串 <t> 与 workbook 的 sheet/@name）按
 *     ST_Xstring 语义写入：字面量 _xHHHH_ 的前导下划线先保护为 _x005F_（只处理
 *     原始输入一次），再做 XML 转义；公式 <f> 与 docProps 不套用该转义。
 *   - 样式只用固定 12 个 cellXfs，不为每个单元格创建样式对象；边框/对齐/换行
 *     全部通过样式索引引用。
 *   - ZIP 条目顺序与时间戳固定，相同规范化规格得到逐字节相同的输出。
 */
const { LIMITS: OFFICE_LIMITS } = require('../spec');
const workbookSpec = require('../workbook-spec');
const { buildZip } = require('./zip-writer');

const MAX_FILE_BYTES = OFFICE_LIMITS.maxFileBytes;
const FIXED_PROPERTY_TIME = '2026-01-01T00:00:00Z';
const SPREADSHEET_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const PACKAGE_REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const CONTENT_TYPES_NS = 'http://schemas.openxmlformats.org/package/2006/content-types';

const DATE_FORMAT = 'yyyy-mm-dd';
const MONEY_FORMAT = '"¥"#,##0.00;[Red]-"¥"#,##0.00';
const PERCENT_FORMAT = '0.0#%';
const MIN_COL_WIDTH = 9;
const MAX_COL_WIDTH = 44;

const STYLE = Object.freeze({
  BASE: 0,
  HEADER: 1,
  TEXT: 2,
  DATE: 3,
  NUMBER: 4,
  MONEY: 5,
  PERCENT: 6,
  BOOLEAN: 7,
  TOTAL_BLANK: 8,
  TOTAL_NUMBER: 9,
  TOTAL_MONEY: 10,
  TOTAL_PERCENT: 11,
});

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
    .replace(/\r/g, '&#13;');
}

// ST_Xstring 的转义序列是 _xHHHH_（H 为十六进制数字，x 大小写均按转义语义处理）。
// 字面量出现这种形状时，只把它的前导下划线保护成 _x005F_。必须按位置扫描而不是
// 用非重叠全局正则：相邻序列可能共享结尾/开头的那一个下划线（如 _x0041_x0042_），
// 共享下划线也必须被保护；扫描游标停在结尾下划线上继续判断，但绝不回头重解已
// 生成的 _x005F_，也不改动公式或普通 XML 文本。
const XSTRING_HEAD_RE = /^_[xX][0-9a-fA-F]{4}_$/;

function encodeXstring(value) {
  const source = String(value);
  let out = '';
  let index = 0;
  while (index < source.length) {
    const candidate = source.slice(index, index + 7);
    if (XSTRING_HEAD_RE.test(candidate)) {
      // 保护前导下划线，原样保留 xHHHH（不含结尾下划线）；游标落在结尾下划线上，
      // 以便它作为下一段共享转义序列的前导下划线时也得到保护。
      out += `_x005F_${candidate.slice(1, 6)}`;
      index += 6;
      continue;
    }
    out += source[index];
    index += 1;
  }
  return out;
}

/** 0 → A, 25 → Z, 26 → AA, 63 → BL。 */
function columnLetters(index) {
  let value = index + 1;
  let letters = '';
  while (value > 0) {
    const remainder = (value - 1) % 26;
    letters = String.fromCharCode(65 + remainder) + letters;
    value = Math.floor((value - 1) / 26);
  }
  return letters;
}

function isWideCodePoint(codePoint) {
  return (
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    (codePoint >= 0x2e80 && codePoint <= 0xa4cf) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe4f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x1f300 && codePoint <= 0x1faff) ||
    (codePoint >= 0x20000 && codePoint <= 0x3fffd)
  );
}

/** 视觉宽度估算：全角/中文/emoji 按 2，其余按 1。只用于列宽和换行行高。 */
function displayWidth(text) {
  let width = 0;
  for (const char of String(text)) {
    width += isWideCodePoint(char.codePointAt(0)) ? 2 : 1;
  }
  return width;
}

function formatMoneyDisplay(value) {
  const sign = value < 0 ? '-' : '';
  const fixed = Math.abs(value).toFixed(2);
  const [integer, decimals] = fixed.split('.');
  const grouped = integer.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${sign}¥${grouped}.${decimals}`;
}

function formatPercentDisplay(value) {
  const scaled = Number((value * 100).toFixed(4));
  return `${scaled}%`;
}

/** 单元格在 Excel 中大致会显示成什么（给列宽估算用，不写进内容）。 */
function displayPreview(value, type) {
  if (value === null || value === undefined) return '';
  switch (type) {
    case 'text':
    case 'date':
      return String(value);
    case 'boolean':
      return value ? 'TRUE' : 'FALSE';
    case 'money':
      return formatMoneyDisplay(value);
    case 'percent':
      return formatPercentDisplay(value);
    default:
      return String(value);
  }
}

function numberText(value) {
  const normalized = value === 0 ? 0 : value;
  return String(normalized);
}

/** 按列顺序对结构化 totals 求真值并生成缓存；返回 { formula, value, error }。 */
function computeTotal(sheet, columnIndex, op) {
  const lastDataRow = sheet.rows.length + 1;
  const letter = columnLetters(columnIndex);
  const formula = `${op}(${letter}2:${letter}${lastDataRow})`;
  const values = [];
  for (const row of sheet.rows) {
    const value = row[columnIndex];
    if (typeof value === 'number' && Number.isFinite(value)) values.push(value);
  }
  if (op === 'COUNT') {
    return { formula, value: values.length, error: null };
  }
  if (values.length === 0) {
    if (op === 'AVERAGE') return { formula, value: null, error: '#DIV/0!' };
    return { formula, value: 0, error: null };
  }
  let sum = 0;
  for (const value of values) sum += value;
  let result = op === 'SUM' ? sum : sum / values.length;
  // 缓存写同一公式的未舍入数值（金额也只由 numFmt 控制显示两位）；-0 归一为 0。
  if (Object.is(result, -0)) result = 0;
  return { formula, value: result, error: null };
}

function computeLayout(sheet) {
  const totalsByColumn = new Map(sheet.totals.map(total => [total.column, total.op]));
  const widths = sheet.columns.map((column, columnIndex) => {
    let maxUnits = displayWidth(column.title);
    for (const row of sheet.rows) {
      maxUnits = Math.max(maxUnits, displayWidth(displayPreview(row[columnIndex], column.type)));
    }
    const op = totalsByColumn.get(column.key);
    if (op) {
      const total = computeTotal(sheet, columnIndex, op);
      if (total.error === null) {
        maxUnits = Math.max(maxUnits, displayWidth(displayPreview(total.value, column.type)));
      }
    }
    return Math.max(MIN_COL_WIDTH, Math.min(MAX_COL_WIDTH, Math.ceil(maxUnits + 2)));
  });
  return { widths, totalsByColumn };
}

function wrappedLines(text, width) {
  return String(text)
    .split(/\r?\n/)
    .reduce(
      (total, part) =>
        total + Math.max(1, Math.ceil(displayWidth(part) / Math.max(4, width - 1))),
      0
    );
}

function dataStyleOf(type) {
  switch (type) {
    case 'date':
      return STYLE.DATE;
    case 'number':
      return STYLE.NUMBER;
    case 'money':
      return STYLE.MONEY;
    case 'percent':
      return STYLE.PERCENT;
    case 'boolean':
      return STYLE.BOOLEAN;
    default:
      return STYLE.TEXT;
  }
}

function totalStyleOf(type) {
  if (type === 'money') return STYLE.TOTAL_MONEY;
  if (type === 'percent') return STYLE.TOTAL_PERCENT;
  if (type === 'number') return STYLE.TOTAL_NUMBER;
  return STYLE.TOTAL_BLANK;
}

function createSharedStrings() {
  const indexByText = new Map();
  const items = [];
  let references = 0;
  return {
    add(text) {
      references += 1;
      if (indexByText.has(text)) return indexByText.get(text);
      const index = items.length;
      indexByText.set(text, index);
      items.push(text);
      return index;
    },
    toXml() {
      const body = items
        .map(text => `<si><t xml:space="preserve">${escapeXml(encodeXstring(text))}</t></si>`)
        .join('');
      return (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        `<sst xmlns="${SPREADSHEET_NS}" count="${references}" uniqueCount="${items.length}">` +
        body +
        '</sst>'
      );
    },
  };
}

function renderHeaderRow(sheet, shared) {
  const cells = sheet.columns.map((column, columnIndex) => {
    const ref = `${columnLetters(columnIndex)}1`;
    const index = shared.add(column.title);
    return `<c r="${ref}" s="${STYLE.HEADER}" t="s"><v>${index}</v></c>`;
  });
  return `<row r="1" ht="28" customHeight="1">${cells.join('')}</row>`;
}

function renderDataRow(sheet, rowIndex, shared, widths) {
  const rowNumber = rowIndex + 2;
  let lineCount = 1;
  const cells = sheet.columns.map((column, columnIndex) => {
    const ref = `${columnLetters(columnIndex)}${rowNumber}`;
    const style = dataStyleOf(column.type);
    const value = sheet.rows[rowIndex][columnIndex];
    if (value === null) return `<c r="${ref}" s="${style}"/>`;
    if (column.type === 'text') {
      lineCount = Math.max(lineCount, wrappedLines(value, widths[columnIndex]));
      return `<c r="${ref}" s="${style}" t="s"><v>${shared.add(value)}</v></c>`;
    }
    if (column.type === 'boolean') {
      return `<c r="${ref}" s="${style}" t="b"><v>${value ? 1 : 0}</v></c>`;
    }
    const numeric = column.type === 'date' ? workbookSpec.dateToSerial(value) : value;
    return `<c r="${ref}" s="${style}"><v>${numberText(numeric)}</v></c>`;
  });
  // 长文本单元格用 wrapText 样式并估算行高；普通行保持默认高度。
  const heightAttr =
    lineCount > 1
      ? ` ht="${Math.min(180, 6 + lineCount * 16)}" customHeight="1"`
      : '';
  return `<row r="${rowNumber}"${heightAttr}>${cells.join('')}</row>`;
}

function renderTotalsRow(sheet, totalsByColumn) {
  if (sheet.totals.length === 0) return '';
  const rowNumber = sheet.rows.length + 2;
  const cells = sheet.columns.map((column, columnIndex) => {
    const ref = `${columnLetters(columnIndex)}${rowNumber}`;
    const op = totalsByColumn.get(column.key);
    if (!op) return `<c r="${ref}" s="${STYLE.TOTAL_BLANK}"/>`;
    const total = computeTotal(sheet, columnIndex, op);
    const style = totalStyleOf(column.type);
    if (total.error) {
      return (
        `<c r="${ref}" s="${style}" t="e">` +
        `<f>${escapeXml(total.formula)}</f><v>${escapeXml(total.error)}</v></c>`
      );
    }
    return (
      `<c r="${ref}" s="${style}">` +
      `<f>${escapeXml(total.formula)}</f><v>${numberText(total.value)}</v></c>`
    );
  });
  return `<row r="${rowNumber}" ht="24" customHeight="1">${cells.join('')}</row>`;
}

function renderWorksheet(sheet, sheetIndex, shared) {
  const { widths, totalsByColumn } = computeLayout(sheet);
  const columnCount = sheet.columns.length;
  const dataRowCount = sheet.rows.length;
  const hasTotals = sheet.totals.length > 0;
  const lastRow = 1 + dataRowCount + (hasTotals ? 1 : 0);
  const lastColumn = columnLetters(columnCount - 1);
  const dimension = `A1:${lastColumn}${lastRow}`;

  const rows = [renderHeaderRow(sheet, shared)];
  for (let rowIndex = 0; rowIndex < dataRowCount; rowIndex += 1) {
    rows.push(renderDataRow(sheet, rowIndex, shared, widths));
  }
  if (hasTotals) rows.push(renderTotalsRow(sheet, totalsByColumn));

  const selected = sheetIndex === 0 ? ' tabSelected="1"' : '';
  const pane = sheet.freezeHeader
    ? '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>' +
      '<selection pane="bottomLeft" activeCell="A2" sqref="A2"/>'
    : '<selection activeCell="A1" sqref="A1"/>';
  const sheetView = `<sheetViews><sheetView${selected} workbookViewId="0">${pane}</sheetView></sheetViews>`;

  const cols = `<cols>${widths
    .map(
      (width, index) =>
        `<col min="${index + 1}" max="${index + 1}" width="${width}" customWidth="1"/>`
    )
    .join('')}</cols>`;

  // 筛选范围只覆盖表头 + 数据行，不包含合计行。
  const filter = sheet.autoFilter
    ? `<autoFilter ref="A1:${lastColumn}${dataRowCount + 1}"/>`
    : '';

  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    `<worksheet xmlns="${SPREADSHEET_NS}" xmlns:r="${REL_NS}">` +
    `<dimension ref="${dimension}"/>` +
    sheetView +
    '<sheetFormatPr defaultRowHeight="20"/>' +
    cols +
    `<sheetData>${rows.join('')}</sheetData>` +
    filter +
    '<pageMargins left="0.5" right="0.5" top="0.6" bottom="0.6" header="0.3" footer="0.3"/>' +
    '</worksheet>'
  );
}

function stylesXml() {
  const thinSide = side =>
    `<${side} style="thin"><color rgb="FFB7C3D0"/></${side}>`;
  const totalSide = side =>
    `<${side} style="thin"><color rgb="FF9EBCD8"/></${side}>`;
  const alignment = ({ horizontal, vertical = 'center', wrap = false }) =>
    `<alignment horizontal="${horizontal}" vertical="${vertical}"${wrap ? ' wrapText="1"' : ''}/>`;

  const dataXf = (numFmtId, borderId, horizontal, { wrap = false, applyNumber = false } = {}) =>
    `<xf numFmtId="${numFmtId}" fontId="0" fillId="0" borderId="${borderId}" xfId="0"` +
    `${applyNumber ? ' applyNumberFormat="1"' : ''} applyBorder="1" applyAlignment="1">` +
    alignment({ horizontal, wrap }) +
    '</xf>';

  const totalXf = (numFmtId, horizontal, applyNumber) =>
    `<xf numFmtId="${numFmtId}" fontId="2" fillId="3" borderId="3" xfId="0" applyFont="1" applyFill="1" applyBorder="1"` +
    `${applyNumber ? ' applyNumberFormat="1"' : ''} applyAlignment="1">` +
    alignment({ horizontal, wrap: numFmtId === 0 && horizontal === 'left' }) +
    '</xf>';

  const cellXfs = [
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>',
    `<xf numFmtId="0" fontId="1" fillId="2" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">${alignment(
      { horizontal: 'center', wrap: true }
    )}</xf>`,
    dataXf(0, 1, 'left', { wrap: true }),
    dataXf(164, 1, 'right', { applyNumber: true }),
    dataXf(0, 1, 'right'),
    dataXf(165, 1, 'right', { applyNumber: true }),
    dataXf(166, 1, 'right', { applyNumber: true }),
    dataXf(0, 1, 'center'),
    totalXf(0, 'left', false),
    totalXf(0, 'right', true),
    totalXf(165, 'right', true),
    totalXf(166, 'right', true),
  ];

  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    `<styleSheet xmlns="${SPREADSHEET_NS}">` +
    '<numFmts count="3">' +
    `<numFmt numFmtId="164" formatCode="${escapeXml(DATE_FORMAT)}"/>` +
    `<numFmt numFmtId="165" formatCode="${escapeXml(MONEY_FORMAT)}"/>` +
    `<numFmt numFmtId="166" formatCode="${escapeXml(PERCENT_FORMAT)}"/>` +
    '</numFmts>' +
    '<fonts count="3">' +
    '<font><sz val="11"/><color rgb="FF1F2937"/><name val="Microsoft YaHei"/><family val="2"/><charset val="134"/></font>' +
    '<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Microsoft YaHei"/><family val="2"/><charset val="134"/></font>' +
    '<font><b/><sz val="11"/><color rgb="FF1F4E78"/><name val="Microsoft YaHei"/><family val="2"/><charset val="134"/></font>' +
    '</fonts>' +
    '<fills count="4">' +
    '<fill><patternFill patternType="none"/></fill>' +
    '<fill><patternFill patternType="gray125"/></fill>' +
    '<fill><patternFill patternType="solid"><fgColor rgb="FF1F4E78"/><bgColor indexed="64"/></patternFill></fill>' +
    '<fill><patternFill patternType="solid"><fgColor rgb="FFDDEBF7"/><bgColor indexed="64"/></patternFill></fill>' +
    '</fills>' +
    '<borders count="3">' +
    '<border><left/><right/><top/><bottom/><diagonal/></border>' +
    `<border>${thinSide('left')}${thinSide('right')}${thinSide('top')}${thinSide('bottom')}<diagonal/></border>` +
    `<border>${totalSide('left')}${totalSide('right')}<top style="double"><color rgb="FF1F4E78"/></top>${totalSide(
      'bottom'
    )}<diagonal/></border>` +
    '</borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    `<cellXfs count="${cellXfs.length}">${cellXfs.join('')}</cellXfs>` +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
    '<dxfs count="0"/>' +
    '<tableStyles count="0" defaultTableStyle="TableStyleMedium2" defaultPivotStyle="PivotStyleLight16"/>' +
    '</styleSheet>'
  );
}

function workbookXml(sheets) {
  // worksheet 的 sheet/@name 是 SpreadsheetML ST_Xstring，字面量 _xHHHH_ 必须先保护。
  const sheetTags = sheets
    .map(
      (sheet, index) =>
        `<sheet name="${escapeXml(encodeXstring(sheet.name))}" sheetId="${index + 1}" r:id="rId${
          index + 1
        }"/>`
    )
    .join('');
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    `<workbook xmlns="${SPREADSHEET_NS}" xmlns:r="${REL_NS}">` +
    '<workbookPr date1904="false"/>' +
    '<bookViews><workbookView xWindow="0" yWindow="0" windowWidth="24000" windowHeight="12000" activeTab="0"/></bookViews>' +
    `<sheets>${sheetTags}</sheets>` +
    '<calcPr calcId="191029" calcMode="auto" fullCalcOnLoad="1" forceFullCalc="1"/>' +
    '</workbook>'
  );
}

function workbookRelsXml(sheetCount) {
  const worksheetRels = Array.from(
    { length: sheetCount },
    (_, index) =>
      `<Relationship Id="rId${index + 1}" Type="${REL_NS}/worksheet" Target="worksheets/sheet${
        index + 1
      }.xml"/>`
  );
  const stylesId = sheetCount + 1;
  const sharedId = sheetCount + 2;
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    `<Relationships xmlns="${PACKAGE_REL_NS}">` +
    worksheetRels.join('') +
    `<Relationship Id="rId${stylesId}" Type="${REL_NS}/styles" Target="styles.xml"/>` +
    `<Relationship Id="rId${sharedId}" Type="${REL_NS}/sharedStrings" Target="sharedStrings.xml"/>` +
    '</Relationships>'
  );
}

function rootRelsXml() {
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    `<Relationships xmlns="${PACKAGE_REL_NS}">` +
    `<Relationship Id="rId1" Type="${REL_NS}/officeDocument" Target="xl/workbook.xml"/>` +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>' +
    `<Relationship Id="rId3" Type="${REL_NS}/extended-properties" Target="docProps/app.xml"/>` +
    '</Relationships>'
  );
}

function contentTypesXml(sheetCount) {
  const sheetOverrides = Array.from(
    { length: sheetCount },
    (_, index) =>
      `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`
  ).join('');
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    `<Types xmlns="${CONTENT_TYPES_NS}">` +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>' +
    '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
    '<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>' +
    sheetOverrides +
    '</Types>'
  );
}

function corePropsXml() {
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ' +
    'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" ' +
    'xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
    '<dc:creator>Bluebird</dc:creator>' +
    '<cp:lastModifiedBy>Bluebird</cp:lastModifiedBy>' +
    `<dcterms:created xsi:type="dcterms:W3CDTF">${FIXED_PROPERTY_TIME}</dcterms:created>` +
    `<dcterms:modified xsi:type="dcterms:W3CDTF">${FIXED_PROPERTY_TIME}</dcterms:modified>` +
    '</cp:coreProperties>'
  );
}

function appPropsXml(sheets) {
  // docProps/app.xml 的 TitlesOfParts 是 extended-properties 的 vt:lpstr，不是
  // SpreadsheetML ST_Xstring：只做 XML 转义，不套用 _x005F_ 保护，也不承载内容回读。
  const names = sheets.map(sheet => `<vt:lpstr>${escapeXml(sheet.name)}</vt:lpstr>`).join('');
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" ' +
    'xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">' +
    '<Application>Bluebird</Application><DocSecurity>0</DocSecurity><ScaleCrop>false</ScaleCrop>' +
    '<HeadingPairs><vt:vector size="2" baseType="variant">' +
    '<vt:variant><vt:lpstr>Worksheets</vt:lpstr></vt:variant>' +
    `<vt:variant><vt:i4>${sheets.length}</vt:i4></vt:variant>` +
    '</vt:vector></HeadingPairs>' +
    `<TitlesOfParts><vt:vector size="${sheets.length}" baseType="lpstr">${names}</vt:vector></TitlesOfParts>` +
    '<Company></Company><LinksUpToDate>false</LinksUpToDate><SharedDoc>false</SharedDoc>' +
    '<HyperlinksChanged>false</HyperlinksChanged><AppVersion>1.0</AppVersion>' +
    '</Properties>'
  );
}

/**
 * 生成 XLSX 字节（Buffer）。输入会先在 Worker 内再次规范化，防止绕过校验。
 * 超出单文件 5 MiB 上限直接抛 office_limit_exceeded（413），不返回半成品。
 */
function renderXlsxBuffer({ workbook } = {}) {
  const normalized = workbookSpec.normalizeWorkbookSpec(workbook);
  const shared = createSharedStrings();
  const sheetParts = normalized.sheets.map((sheet, index) => ({
    name: `xl/worksheets/sheet${index + 1}.xml`,
    data: renderWorksheet(sheet, index, shared),
  }));

  const entries = [
    { name: '[Content_Types].xml', data: contentTypesXml(normalized.sheets.length) },
    { name: '_rels/.rels', data: rootRelsXml() },
    { name: 'docProps/app.xml', data: appPropsXml(normalized.sheets) },
    { name: 'docProps/core.xml', data: corePropsXml() },
    { name: 'xl/workbook.xml', data: workbookXml(normalized.sheets) },
    { name: 'xl/_rels/workbook.xml.rels', data: workbookRelsXml(normalized.sheets.length) },
    { name: 'xl/styles.xml', data: stylesXml() },
    { name: 'xl/sharedStrings.xml', data: shared.toXml() },
    ...sheetParts,
  ];
  const buffer = buildZip(entries);
  if (buffer.length > MAX_FILE_BYTES) {
    const { OfficeError } = require('../errors');
    throw new OfficeError('office_limit_exceeded', 'XLSX 文件超过单文件大小上限', 413, {
      bytes: buffer.length,
      maxBytes: MAX_FILE_BYTES,
    });
  }
  return buffer;
}

module.exports = {
  MAX_FILE_BYTES,
  FIXED_PROPERTY_TIME,
  DATE_FORMAT,
  MONEY_FORMAT,
  PERCENT_FORMAT,
  MIN_COL_WIDTH,
  MAX_COL_WIDTH,
  STYLE,
  escapeXml,
  columnLetters,
  displayWidth,
  computeTotal,
  encodeXstring,
  renderXlsxBuffer,
};
