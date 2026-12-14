/* global module, Buffer */
/**
 * 阶段 6B：DOCX 容器校验与正文提取（不依赖生成库）。
 *
 * 只看 ZIP 头不够：必须确认
 *   - 必需部件存在（[Content_Types].xml、_rels/.rels、word/document.xml）；
 *   - [Content_Types].xml 声明了 wordprocessingml 主文档类型；
 *   - word/document.xml 有 <w:document> / <w:body> 结构且正文非空。
 * 提取文本只用于校验与摘要，不是渲染：排版以下载的原件为准。
 */
const { OfficeError } = require('../errors');
const { unzip } = require('./zip');

const REQUIRED_PARTS = Object.freeze([
  '[Content_Types].xml',
  '_rels/.rels',
  'word/document.xml',
]);
const MAIN_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml';
const MAX_TEXT_CHARS = 200000;

function mismatch(message, details = null) {
  return new OfficeError('office_format_mismatch', message, 409, details);
}

function decodeXmlEntities(text) {
  return String(text)
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * 从 word/document.xml 提取纯文本：
 * 段落换行、制表符保留、表格单元格用制表符分隔。
 */
function extractText(documentXml) {
  const withBreaks = String(documentXml)
    .replace(/<w:tab\b[^>]*\/>/g, '\t')
    .replace(/<w:(?:br|cr)\b[^>]*\/>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<\/w:tc>/g, '\t');
  const pieces = [];
  const tokenRe = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>|(\n)|(\t)/g;
  let token = tokenRe.exec(withBreaks);
  while (token) {
    if (token[1] !== undefined) pieces.push(decodeXmlEntities(token[1]));
    else if (token[2]) pieces.push('\n');
    else if (token[3]) pieces.push('\t');
    token = tokenRe.exec(withBreaks);
  }
  const text = pieces.join('').replace(/\n{3,}/g, '\n\n').trim();
  return text.slice(0, MAX_TEXT_CHARS);
}

/**
 * 检查 DOCX 容器。返回 { entries, text, mainType }；任何不符抛 office_format_mismatch。
 */
function inspectDocx(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw mismatch('DOCX 内容为空');
  const entries = unzip(buffer);
  const missing = REQUIRED_PARTS.filter(name => !entries.has(name));
  if (missing.length) throw mismatch('DOCX 缺少必需部件', { missing });

  const contentTypes = entries.get('[Content_Types].xml').toString('utf8');
  if (!contentTypes.includes(MAIN_CONTENT_TYPE)) {
    throw mismatch('DOCX 缺少 wordprocessingml 主文档类型声明');
  }
  const documentXml = entries.get('word/document.xml').toString('utf8');
  if (!/<w:document\b/.test(documentXml) || !/<\/w:document>/.test(documentXml)) {
    throw mismatch('DOCX 主文档结构不完整');
  }
  if (!/<w:body\b/.test(documentXml)) {
    throw mismatch('DOCX 主文档缺少正文');
  }
  const text = extractText(documentXml);
  if (!text) throw mismatch('DOCX 正文为空');
  return {
    entries: Array.from(entries.keys()),
    text,
    mainType: MAIN_CONTENT_TYPE,
  };
}

function verifyDocx(buffer) {
  inspectDocx(buffer);
  return true;
}

module.exports = {
  REQUIRED_PARTS,
  MAIN_CONTENT_TYPE,
  MAX_TEXT_CHARS,
  decodeXmlEntities,
  extractText,
  inspectDocx,
  verifyDocx,
};
