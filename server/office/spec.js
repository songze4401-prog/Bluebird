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
const documentSpec = require('./document-spec');
const docxTemplates = require('./docx/templates');
const workbookSpec = require('./workbook-spec');

// 渲染器版本随渲染语义变化而升；清单里记录它，便于日后判定「同一份规格
// 在不同渲染器版本下产出不同字节」。
const RENDERER_VERSION = '1';
// XLSX 独立引擎版本：只进入 xlsx 文件指纹，不改旧格式的 requestHash / rendererVersion。
const XLSX_RENDERER_VERSION = '1';
// 6D2A：PDF 渲染语义独立版本；只在含 PDF 的请求指纹中出现，旧输入哈希不变。
const PDF_RENDERER_VERSION = '1';
const XLSX_FILE_KEYS = new Set(['format', 'name', 'workbook']);
// 归一化结果要能二次输入（tool.validate → handler 会各规范化一次）。
const PDF_FILE_KEYS = new Set([
  'format', 'name', 'document', 'template', 'sourceId', 'templateExplicit', 'binary',
]);

/**
 * 格式描述表（阶段 6A）。
 *
 * 每个格式同时声明四件事，调用方不再各自硬编码格式清单：
 *   - persistent：字节可回读校验（下载/备份/恢复都按它判断）；
 *   - generatable：当前能否新建（关闭的格式只保留历史下载）；
 *   - preview：预览方式（text / table / none）；none 一律不回落成文本预览；
 *   - binary：是否二进制容器（校验走格式实现，不做 UTF-8 解码）。
 *
 * 扩展点：6B/6C/6D 在这里登记 docx/xlsx/pdf，并在 renderers/index.js 挂实现。
 */
const BASE_FORMATS = Object.freeze({
  txt: Object.freeze({
    ext: '.txt',
    mime: 'text/plain; charset=utf-8',
    binary: false,
    preview: 'text',
    generatable: true,
    persistent: true,
  }),
  md: Object.freeze({
    ext: '.md',
    mime: 'text/markdown; charset=utf-8',
    binary: false,
    preview: 'text',
    generatable: true,
    persistent: true,
  }),
  csv: Object.freeze({
    ext: '.csv',
    mime: 'text/csv; charset=utf-8',
    binary: false,
    preview: 'table',
    generatable: true,
    persistent: true,
  }),
  // 阶段 6B：可编辑 Word。独立开关默认关闭；关闭后只保留历史读取/下载。
  docx: Object.freeze({
    ext: '.docx',
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    binary: true,
    preview: 'docx',
    generatable: true,
    persistent: true,
    flag: 'docx',
  }),
  // 阶段 6D2A：PDF 归档输出。独立开关默认关闭；关闭后历史 PDF 仍可读取/下载/备份。
  // preview:none 表示本轮不做分页阅读器，未知旧客户端至少按普通可下载文件处理。
  pdf: Object.freeze({
    ext: '.pdf',
    mime: 'application/pdf',
    binary: true,
    preview: 'none',
    generatable: true,
    persistent: true,
    flag: 'pdf',
  }),
  // 阶段 6C2：可编辑 Excel（WorkbookSpec v1）。独立开关默认关闭；
  // 关闭后仍保留历史/已交付文件的读取、校验、下载、另存、备份与恢复。
  xlsx: Object.freeze({
    ext: '.xlsx',
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    binary: true,
    preview: 'workbook',
    generatable: true,
    persistent: true,
    flag: 'xlsx',
  }),
});

/**
 * 测试专用格式：只用于验证「异步二进制渲染 → 单次渲染 → 容器校验 → 交付」
 * 这条链路，绝不出现在生产能力表（capabilityFormats 显式排除 test）。
 *
 * 开关必须同时满足：显式环境变量 + 非 production。生产进程不会带这个变量；
 * 即便误带，NODE_ENV=production 也会把它关掉。
 */
const TEST_FORMATS = Object.freeze({
  testbin: Object.freeze({
    ext: '.testbin',
    mime: 'application/octet-stream',
    binary: true,
    preview: 'none',
    generatable: true,
    persistent: true,
    test: true,
  }),
});

function testFormatsEnabled() {
  return (
    String(process.env.BLUEBIRD_OFFICE_TEST_FORMATS || '').trim() === '1' &&
    String(process.env.NODE_ENV || '').trim() !== 'production'
  );
}

// 模块加载时定表：测试文件在 require 之前设置开关，生产进程不会命中。
const FORMATS = Object.freeze(
  testFormatsEnabled() ? { ...BASE_FORMATS, ...TEST_FORMATS } : { ...BASE_FORMATS }
);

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
  // 阶段 6A：压缩后字节限额之外，再给输入规模设硬上限。
  // 库若需要先产生完整 Buffer，必须在这些上限内才允许开始转换。
  maxTextChars: 2 * 1024 * 1024,
  maxCells: 200000,
  maxBlocks: 10000,
  // 每实例最多 2 个并发转换；排队时间计入任务期限（由调用方的 signal 截止）。
  maxConcurrentConversions: 2,
  conversionTimeoutMs: 20000,
  // 6D2A：仅对校验通过且包含 PDF 的整组计划放宽；非 PDF 仍用上面的 20s。
  // 95s 是工具外层上限，90s 是转换/发布上限，5s 预留取消与清理；都不是模型可改字段。
  pdfConversionTimeoutMs: 90000,
  pdfToolTimeoutMs: 95000,
  // sources 的规模上限：防止模型借同源引用放大输入总量。
  maxSources: 5,
  maxSourceChars: 200000,
});

const FORMAT_KEYS = Object.freeze(Object.keys(FORMATS));

/** 生产能力表：可生成、非测试格式。客户端据此取交集，服务端据此声明能力。 */
/** 生成开关：DOCX 由独立环境变量控制，默认关闭（历史读取不受影响）。 */
function generationFlagEnabled(flag) {
  if (flag === 'docx') return String(process.env.BLUEBIRD_OFFICE_DOCX || '').trim() === '1';
  if (flag === 'pdf') return String(process.env.BLUEBIRD_OFFICE_PDF || '').trim() === '1';
  if (flag === 'xlsx') return String(process.env.BLUEBIRD_OFFICE_XLSX || '').trim() === '1';
  return true;
}

/** 当前能否新建该格式：格式表声明可生成 + 开关打开。 */
function isGeneratable(format) {
  const meta = FORMATS[format];
  return Boolean(
    meta && meta.generatable === true && (!meta.flag || generationFlagEnabled(meta.flag))
  );
}

function capabilityFormats() {
  return FORMAT_KEYS.filter(key => isGeneratable(key) && FORMATS[key].test !== true);
}

function formatMeta(format) {
  return FORMATS[format] || null;
}

function isPreviewable(format) {
  const meta = FORMATS[format];
  return Boolean(meta && meta.preview && meta.preview !== 'none');
}

function previewKindOf(format) {
  const meta = FORMATS[format];
  return meta && meta.preview ? meta.preview : 'none';
}

function isBinaryFormat(format) {
  const meta = FORMATS[format];
  return Boolean(meta && meta.binary === true);
}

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

  const meta = FORMATS[format];
  // 阶段 6C2：XLSX 只接受 {format, name, workbook} 白名单字段。正文伪装、DOCX 模板、
  // workerTest/预算/路径/开关等内部字段一律在入口拒绝，不透传给渲染 Worker。
  if (format === 'xlsx') {
    if (!isGeneratable(format)) {
      throw new OfficeError('office_format_unavailable', '该格式当前不可生成', 409, {
        index,
        format,
      });
    }
    for (const key of Object.keys(raw)) {
      if (!XLSX_FILE_KEYS.has(key)) {
        throw invalid('xlsx 文件只接受 format/name/workbook 字段', {
          index,
          field: key,
          path: `files[${index}].${key}`,
        });
      }
    }
    const workbook = workbookSpec.normalizeWorkbookSpec(raw.workbook);
    // 归一化结果本身也必须可再次作为输入（工具 validate → handler 会二次规范化），
    // 因此只保留白名单字段 format/name/workbook，不增加 binary 等内部键。
    return { format, name, workbook };
  }
  // 阶段 6B：DOCX 的输入是结构化文档，不是原始字节；渲染在 Worker 里完成。
  if (format === 'docx') {
    if (!isGeneratable(format)) {
      throw new OfficeError('office_format_unavailable', '该格式当前不可生成', 409, {
        index,
        format,
      });
    }
    const document = documentSpec.normalizeDocumentSpec(raw.document);
    const template = docxTemplates.normalizeTemplate(raw.template, `files[${index}].template`);
    // 是否"显式给了模板"必须一路保留：工具层要区分「模型写了 template」与
    // 「模型省略、应继承用户计划」。validate 会把归一化结果作为 handler 入参，
    // 二次归一化时若只看 template 字段就会把"省略"误判成"显式 minutes"。
    const templateExplicit =
      typeof raw.templateExplicit === 'boolean'
        ? raw.templateExplicit
        : raw.template !== undefined && raw.template !== null && String(raw.template).trim() !== '';
    let sourceId = null;
    if (raw.sourceId !== undefined && raw.sourceId !== null && raw.sourceId !== '') {
      const value = String(raw.sourceId).trim();
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(value)) {
        throw invalid('sourceId 必须是 1–64 位字母、数字、下划线或短横线', {
          index,
          sourceId: value,
        });
      }
      sourceId = value;
    }
    // 6D2A：docx 保留 sourceId，供同源 PDF 在本次准备中复用已渲染字节。
    const file = {
      format,
      name,
      binary: true,
      document,
      template,
      templateExplicit,
      ...(sourceId ? { sourceId } : {}),
    };
    const workerTest = normalizeWorkerTest(raw.workerTest);
    if (workerTest) file.workerTest = workerTest;
    return file;
  }
  // 阶段 6D2A：PDF 与 DOCX 共用 DocumentSpec；同源引用只允许安全 sourceId。
  // 模型不能直接给字节、路径或自定义预算，内联 document 必须是结构化内容。
  if (format === 'pdf') {
    if (!isGeneratable(format)) {
      throw new OfficeError('office_format_unavailable', '该格式当前不可生成', 409, {
        index,
        format,
      });
    }
    for (const key of Object.keys(raw)) {
      if (!PDF_FILE_KEYS.has(key)) {
        throw invalid('pdf 文件只接受 format/name/document/template/sourceId 字段', {
          index,
          field: key,
          path: `files[${index}].${key}`,
        });
      }
    }
    const document = documentSpec.normalizeDocumentSpec(raw.document);
    const template = docxTemplates.normalizeTemplate(raw.template, `files[${index}].template`);
    const templateExplicit =
      typeof raw.templateExplicit === 'boolean'
        ? raw.templateExplicit
        : raw.template !== undefined && raw.template !== null && String(raw.template).trim() !== '';
    let sourceId = null;
    if (raw.sourceId !== undefined && raw.sourceId !== null && raw.sourceId !== '') {
      const value = String(raw.sourceId).trim();
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(value)) {
        throw invalid('sourceId 必须是 1–64 位字母、数字、下划线或短横线', {
          index,
          sourceId: value,
        });
      }
      sourceId = value;
    }
    return {
      format,
      name,
      binary: true,
      document,
      template,
      templateExplicit,
      ...(sourceId ? { sourceId } : {}),
    };
  }
  if (meta.binary) {
    return normalizeBinaryFile(raw, { format, name, limits, meta, index });
  }

  if (format === 'csv') {
    const { columns, rows } = normalizeCsv(raw, { limits });
    // 输入规模上限：库若需要先铺满整张表，必须在开始转换前就拒绝。
    if (columns.length * Math.max(rows.length, 1) > limits.maxCells) {
      throw limitExceeded(`表格总单元格超过上限 ${limits.maxCells}`, {
        field: 'cells',
        cells: columns.length * Math.max(rows.length, 1),
      });
    }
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
  if (raw.text.length > limits.maxTextChars) {
    throw limitExceeded(`文本内容超过 ${limits.maxTextChars} 个字符上限`, {
      index,
      chars: raw.text.length,
    });
  }
  return { format, name, text: raw.text };
}

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * 二进制测试格式的规格归一化（阶段 6A）。
 *
 * 只对 FORMATS 里 binary=true 的格式生效；生产格式表里没有这类格式。
 * 内容用 base64 原样传入（允许 0x00 字节），或给 sizeBytes + fill 生成
 * 确定性字节（用于大文件/取消/超限场景，避免测试里塞几 MB 的 base64）。
 */
function normalizeBinaryFile(raw, { format, name, limits, meta, index }) {
  let buffer;
  if (typeof raw.data === 'string') {
    const data = raw.data.trim();
    if (!data || data.length % 4 !== 0 || !BASE64_RE.test(data)) {
      throw invalid('二进制内容必须是合法的 base64 字符串', { index, field: 'data' });
    }
    buffer = Buffer.from(data, 'base64');
  } else if (Number.isInteger(raw.sizeBytes) && raw.sizeBytes > 0) {
    const fill = Number.isInteger(raw.fill) && raw.fill >= 0 && raw.fill <= 255 ? raw.fill : 0;
    buffer = Buffer.alloc(raw.sizeBytes, fill);
  } else {
    throw invalid('二进制文件必须提供 data（base64）或 sizeBytes', {
      index,
      field: 'data',
    });
  }
  if (buffer.length === 0) {
    throw invalid('文件内容不能为空', { index, field: 'data' });
  }
  if (buffer.length > limits.maxFileBytes) {
    throw limitExceeded('单个文件超过大小上限', {
      index,
      bytes: buffer.length,
      maxBytes: limits.maxFileBytes,
    });
  }
  const file = { format, name, binary: true, buffer };
  // 测试专用注入点：只对 test 格式生效，用来模拟「流结束时报错」与慢速渲染。
  if (meta.test === true && Number.isInteger(raw.failAfterBytes) && raw.failAfterBytes >= 0) {
    file.failAfterBytes = raw.failAfterBytes;
  }
  if (meta.test === true && Number.isInteger(raw.delayMs) && raw.delayMs >= 0 && raw.delayMs <= 1000) {
    file.delayMs = raw.delayMs;
  }
  return file;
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

/**
 * 指纹输入里的单文件表示：文本格式原样参与（与 5A 的哈希逐字节一致），
 * 二进制格式只放长度与哈希——绝不把几 MB 的 Buffer 展开成 JSON。
 */
function fileForRequestHash(file) {
  // XLSX：规范化 WorkbookSpec + 独立引擎版本参与哈希；旧格式哈希输入形状不变。
  if (file && file.workbook) {
    return {
      format: file.format,
      name: file.name,
      workbook: file.workbook,
      xlsxRendererVersion: XLSX_RENDERER_VERSION,
    };
  }
  // DOCX：内容模型 + 模板就是业务输入，直接参与哈希（不含生成库版本）。
  if (file && file.document) {
    return {
      format: file.format,
      name: file.name,
      template: file.template,
      document: file.document,
      ...(file.format === 'pdf' ? { pdfRendererVersion: PDF_RENDERER_VERSION } : {}),
      ...(file.sourceId ? { sourceId: file.sourceId } : {}),
    };
  }
  if (!file || file.binary !== true) return file;
  return {
    format: file.format,
    name: file.name,
    binary: true,
    sizeBytes: file.buffer.length,
    sha256: crypto.createHash('sha256').update(file.buffer).digest('hex'),
  };
}

/**
 * 测试专用 Worker 同步点：只有显式开关下才接受，且字段白名单极窄。
 * 生产进程不会带 BLUEBIRD_OFFICE_WORKER_TEST_HOOKS。
 */
function normalizeWorkerTest(raw) {
  if (String(process.env.BLUEBIRD_OFFICE_WORKER_TEST_HOOKS || '').trim() !== '1') return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const result = {};
  if (Number.isInteger(raw.delayMs) && raw.delayMs >= 0 && raw.delayMs <= 10000) {
    result.delayMs = raw.delayMs;
  }
  if (raw.crash === 'exit') result.crash = 'exit';
  return Object.keys(result).length ? result : null;
}

function requestHashOf(files, { rendererVersion = RENDERER_VERSION } = {}) {
  const hashed = Array.isArray(files) ? files.map(fileForRequestHash) : files;
  const payload = stableStringify({ rendererVersion, files: hashed });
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
  XLSX_RENDERER_VERSION,
  PDF_RENDERER_VERSION,
  FORMATS,
  FORMAT_KEYS,
  BASE_FORMATS,
  TEST_FORMATS,
  LIMITS,
  RESERVED_BASENAMES,
  testFormatsEnabled,
  generationFlagEnabled,
  isGeneratable,
  capabilityFormats,
  formatMeta,
  isPreviewable,
  previewKindOf,
  isBinaryFormat,
  mimeFor,
  extFor,
  normalizeFileName,
  normalizeSpec,
  requestHashOf,
  stableStringify,
};
