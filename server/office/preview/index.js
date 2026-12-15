/* global module */
/**
 * 阶段 6B+1：分页预览底座（仅内部命令与测试，不开放生产入口）。
 *
 * 与既有 server/office/preview.js（文本摘要）并存：
 *   - `require('../office/preview')` 仍解析到 preview.js（文本摘要）；
 *   - 分页能力通过 `require('../office/preview/runner')` 等显式路径使用。
 */
const engine = require('./engine');
const pdfPages = require('./pdf-pages');
const libreoffice = require('./libreoffice');
const docxLayout = require('./docx-layout');
const runner = require('./runner');
const processTree = require('./process-tree');
const cacheStore = require('./cache-store');
const pageService = require('./page-service');

module.exports = {
  ...engine,
  pdfPages,
  libreoffice,
  docxLayout,
  runner,
  processTree,
  cacheStore,
  pageService,
};
