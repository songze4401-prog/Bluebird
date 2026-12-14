/* global module */
/**
 * 阶段 6B：Word 模板（会议纪要 / 工作报告）。
 *
 * 模板只决定版式（字体、字号、间距、表格样式、页码），不编造任何业务内容：
 * 没有日期、负责人、决定就不出现这些字样。模板选择随任务持久化，
 * 模型只能按用户选的模板渲染，不能覆盖。
 *
 * 字号单位是 Word 的半磅（22 = 11pt）。
 */
const { OfficeError } = require('../errors');

const TEMPLATES = Object.freeze({
  minutes: Object.freeze({
    key: 'minutes',
    label: '会议纪要',
    titleSize: 32,
    headingSizes: Object.freeze({ 1: 28, 2: 24, 3: 22 }),
    bodySize: 22,
    bodyIndentTwips: 480,
    lineTwips: 360,
    paragraphAfter: 120,
    tableHeaderShading: 'F2F2F2',
    tableHeaderSize: 21,
    footerSize: 18,
  }),
  report: Object.freeze({
    key: 'report',
    label: '工作报告',
    titleSize: 36,
    headingSizes: Object.freeze({ 1: 30, 2: 26, 3: 23 }),
    bodySize: 24,
    bodyIndentTwips: 480,
    lineTwips: 400,
    paragraphAfter: 160,
    tableHeaderShading: 'E8EEF7',
    tableHeaderSize: 22,
    footerSize: 18,
  }),
});

const TEMPLATE_KEYS = Object.freeze(Object.keys(TEMPLATES));
const DEFAULT_TEMPLATE = 'minutes';

function isTemplate(value) {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(TEMPLATES, value);
}

function templateFor(value) {
  const key = isTemplate(value) ? value : DEFAULT_TEMPLATE;
  return TEMPLATES[key];
}

/** 模板名规范化：非法值显式拒绝，不静默回落到默认模板。 */
function normalizeTemplate(value, path = 'template') {
  if (value === undefined || value === null || value === '') return DEFAULT_TEMPLATE;
  if (!isTemplate(value)) {
    throw new OfficeError('office_template_invalid', '不支持的文档模板', 400, {
      path,
      template: String(value),
      allowed: TEMPLATE_KEYS.slice(),
    });
  }
  return value;
}

module.exports = {
  TEMPLATES,
  TEMPLATE_KEYS,
  DEFAULT_TEMPLATE,
  isTemplate,
  templateFor,
  normalizeTemplate,
};
