/* global require, process, Buffer, __dirname */
/**
 * 阶段 6D1：离线重建/只读检查内部 PDF 样例。
 *
 * 用法：node scripts/office-pdf-samples.js
 * 串行执行；只用仓库外已安装的 LibreOffice（经 server/office/preview 的引擎），
 * 不安装软件、不下载素材、不复制第三方脚本。无引擎时明确写“未验收”并退出 2，
 * 绝不伪造 PDF 或把预览缓存当成交付。
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'docs', 'samples', 'office-pdf');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-pdf-samples-'));
process.env.BLUEBIRD_DATA_DIR = path.join(TMP, 'data');
process.env.BLUEBIRD_WORKSPACE_DIR = path.join(TMP, 'workspace');

const { normalizeDocumentSpec } = require(path.join(ROOT, 'server', 'office', 'document-spec'));
const { renderDocxBuffer } = require(path.join(ROOT, 'server', 'office', 'docx', 'render'));
const { verifyDocx } = require(path.join(ROOT, 'server', 'office', 'docx', 'container'));
const { createPdfGenerator } = require(path.join(ROOT, 'server', 'office', 'pdf', 'service'));
const { verifyPdf } = require(path.join(ROOT, 'server', 'office', 'pdf', 'validate'));
const { loadPdfjs, closePdf } = require(path.join(ROOT, 'server', 'office', 'preview', 'pdf-pages'));
const {
  resolveSoffice,
  resolveFontsDir,
  fontStatus,
} = require(path.join(ROOT, 'server', 'office', 'preview', 'libreoffice'));
const { minutes, report } = require(path.join(ROOT, 'docs', 'samples', 'office-6b', 'generate.js'));

const CASES = [
  {
    file: 'minutes.pdf',
    source: 'minutes.docx',
    title: '项目周会纪要',
    template: 'minutes',
    spec: minutes,
    keywords: ['项目周会纪要', '会议信息', '行动项', '完成 Word 模板联调', '6C 排期建议顺延'],
    tableEnd: '6C 排期建议顺延',
  },
  {
    file: 'report.pdf',
    source: 'report.docx',
    title: '2026 年第四季度交付工作报告',
    template: 'report',
    spec: report,
    keywords: ['交付工作报告', 'W01', 'W28', '下一步'],
    tableEnd: 'W28',
  },
];

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function writeText(name, text) {
  fs.writeFileSync(path.join(OUT, name), text, 'utf8');
}

function engineStatus() {
  const sofficePath = resolveSoffice({});
  if (!sofficePath) {
    return { available: false, reason: 'soffice_missing', sofficePath: null, fonts: null };
  }
  const fontsDir = resolveFontsDir(sofficePath, {});
  const fonts = fontStatus(fontsDir);
  return {
    available: fonts.status === 'ok',
    reason: fonts.status === 'ok' ? null : 'fonts_missing',
    sofficePath,
    fonts,
  };
}

function sourcePageBreaks(spec) {
  return spec.blocks.filter(block => block.type === 'pageBreak').length;
}

async function extractPages(pdfBuffer) {
  const pdfjs = await loadPdfjs();
  let task = null;
  let doc = null;
  try {
    task = pdfjs.getDocument({
      data: new Uint8Array(pdfBuffer),
      disableFontFace: true,
      useSystemFonts: false,
      isEvalSupported: false,
      verbosity: 0,
    });
    doc = await task.promise;
    const pages = [];
    for (let page = 1; page <= doc.numPages; page += 1) {
      const pdfPage = await doc.getPage(page);
      const viewport = pdfPage.getViewport({ scale: 1 });
      const content = await pdfPage.getTextContent();
      const text = (Array.isArray(content.items) ? content.items : [])
        .map(item => (typeof item.str === 'string' ? item.str : ''))
        .join('')
        .replace(/\s+/g, ' ')
        .trim();
      pages.push({ page, widthPt: Math.round(viewport.width * 100) / 100, heightPt: Math.round(viewport.height * 100) / 100, text });
    }
    return pages;
  } finally {
    if (doc) await closePdf(doc);
    else if (task && typeof task.destroy === 'function') await task.destroy();
  }
}

async function readPrevious(pdfPath) {
  if (!fs.existsSync(pdfPath)) return null;
  const buffer = fs.readFileSync(pdfPath);
  const pages = await extractPages(buffer);
  return { bytes: buffer.length, sha256: sha256(buffer), pages };
}

function compareRebuild(previous, current) {
  if (!previous) return '首次生成，无上一版可比较';
  const samePages = previous.pages.length === current.pages.length;
  const normalize = text => String(text).replace(/\s+/g, '').trim();
  const sameText = samePages && previous.pages.every((page, index) =>
    normalize(page.text) === normalize(current.pages[index].text)
  );
  return `页数${samePages ? '一致' : '变化'}，逐页文本${sameText ? '一致' : '变化'}；哈希${previous.sha256 === current.sha256 ? '一致' : '允许不同'}`;
}

function writeUnverified(status, rows) {
  const lines = [
    '# 阶段 6D1 样例（PDF）',
    '',
    '本目录记录内部 PDF 引擎的离线重建结果。**当前环境未验收 PDF 产物**：',
    '',
    `- 引擎检查：${status.reason || 'engine_unavailable'}（soffice: ${status.sofficePath || '未找到'}）`,
    '- 未生成任何 PDF 字节；未把预览缓存、占位文件或文本摘要冒充 PDF。',
    '- 同源 DOCX 输入仍保留，可在装有 LibreOffice 的机器上重跑 `node scripts/office-pdf-samples.js`。',
    '',
    '| 样例 | 同源 DOCX | SHA-256 | 源文件显式分页 | PDF |',
    '| --- | --- | --- | ---: | --- |',
  ];
  for (const row of rows) {
    lines.push(`| ${row.title} | ${row.source} | ${row.sha256} | ${row.pageBreaks} | 未验收（无引擎） |`);
  }
  lines.push('', '## 验收范围', '', '- 本轮仅内部引擎；不对用户开放 PDF 制作，不宣称 PDF/A。', '- 真实跨页、中文回读、页脚页码与表头重复需在可用引擎上按脚本输出复核。', '', '## 性能实测', '', '- 内部独立预算为 90000ms（仅内部调用，不扩大线上既有格式预算）；显式 0/负数/非法预算在启动前拒绝。', '- 当前环境没有 LibreOffice，冷启动、排队、转换、PDF.js 校验耗时与进程树峰值 RSS 均未实测；专项中的耗时来自可控桩，不代表真实引擎。', '- 模拟专项 `node tests/office-pdf-6d1.test.js` 44/44，覆盖共享槽峰值 1、清理与恢复；这是模拟证据，不是真实排版性能证据。', '');
  writeText('README.md', lines.join('\n'));
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const status = engineStatus();
  const rows = [];
  for (const item of CASES) {
    const normalized = normalizeDocumentSpec(item.spec);
    const docxBytes = await renderDocxBuffer({ document: normalized, template: item.template });
    verifyDocx(docxBytes);
    fs.writeFileSync(path.join(OUT, item.source), docxBytes);
    rows.push({
      ...item,
      normalized,
      docxBytes,
      sha256: sha256(docxBytes),
      pageBreaks: sourcePageBreaks(item.spec),
    });
  }

  if (!status.available) {
    writeUnverified(status, rows);
    console.error(`PDF 样例未验收：${status.reason || 'engine_unavailable'}；未生成 PDF。`);
    process.exitCode = 2;
    return;
  }

  const generator = createPdfGenerator({});
  const reportLines = [
    '# 阶段 6D1 样例（PDF）',
    '',
    `引擎：${status.sofficePath}；字体：${status.fonts && status.fonts.status} / ${status.fonts && status.fonts.version}。`,
    '本目录仅作为内部引擎验收样例；本轮不开放 PDF 制作格式，不宣称 PDF/A。',
    '',
    '| 样例 | 同源 DOCX | DOCX SHA-256 | PDF | PDF 字节 | PDF SHA-256 | 页数 | 源文件显式分页 | 文本回读 |',
    '| --- | --- | --- | --- | ---: | --- | ---: | ---: | --- |',
  ];
  const overview = ['# 逐页缩略总览', '', '由 PDF.js 文本层生成，不代替视觉截图验收。', ''];

  for (const row of rows) {
    const target = path.join(OUT, row.file);
    const previous = await readPrevious(target);
    const tmp = `${target}.tmp-${process.pid}`;
    const fd = fs.openSync(tmp, 'w');
    let result;
    try {
      result = await generator.render(
        { template: row.template, docxBytes: row.docxBytes },
        { write: buffer => fs.writeSync(fd, buffer) },
        { timeoutMs: 180000 }
      );
    } finally {
      fs.closeSync(fd);
    }
    const pdfBuffer = fs.readFileSync(tmp);
    const verified = await verifyPdf(pdfBuffer, { expectedMeta: null });
    const pages = await extractPages(pdfBuffer);
    const allText = pages.map(page => page.text).join('\n');
    const missing = row.keywords.filter(keyword => !allText.includes(keyword));
    const tableEndOk = allText.includes(row.tableEnd);
    const pageNumberSeen = pages.some(page => /(?:^|\s)([1-9]\d?)(?:\s|$)/.test(page.text));
    if (missing.length || !tableEndOk || !pageNumberSeen) {
      fs.rmSync(tmp, { force: true });
      throw new Error(`${row.file} 文本回读不完整：missing=${missing.join(',')} tableEnd=${tableEndOk} pageNumber=${pageNumberSeen}`);
    }
    fs.renameSync(tmp, target);
    const rebuilt = { bytes: pdfBuffer.length, sha256: sha256(pdfBuffer), pages };
    const compare = compareRebuild(previous, rebuilt);
    reportLines.push(
      `| ${row.title} | ${row.source} | ${row.sha256} | ${row.file} | ${pdfBuffer.length} | ${rebuilt.sha256} | ${verified.pageCount} | ${row.pageBreaks} | 关键文本/表格首尾/页码均命中；${compare} |`
    );
    overview.push(`## ${row.title}`, '', '| 页 | 尺寸(pt) | 文本前缀 |', '| ---: | --- | --- |');
    for (const page of pages) {
      overview.push(`| ${page.page} | ${page.widthPt}×${page.heightPt} | ${page.text.slice(0, 80).replace(/\|/g, '\\|')} |`);
    }
    overview.push('');
  }

  writeText('README.md', `${reportLines.join('\n')}\n\n## 重建\n\n\`\`\`bash\nnode scripts/office-pdf-samples.js\n\`\`\`\n\n语义与页数用于对照；不同时间导出的 PDF 字节哈希允许不同。无引擎时脚本写未验收说明并退出 2。\n`);
  writeText('pages-overview.md', `${overview.join('\n')}\n`);
  console.log(`PDF 样例重建完成：${rows.length} 份，见 ${OUT}`);
}

main().catch(error => {
  console.error('office-pdf-samples failed:', error && error.message ? error.message : error);
  process.exitCode = 1;
});
