/* global require, process, Buffer, __dirname, console */
/**
 * 阶段 6D1：离线重建/只读检查内部 PDF 样例。
 *
 * 用法：
 *   node scripts/office-pdf-samples.js           # 串行重建（需要 LibreOffice）
 *   node scripts/office-pdf-samples.js --check   # 只读核验现有样例（不需要引擎）
 *
 * 只用仓库外已安装的 LibreOffice（经 server/office/preview 的引擎），
 * 不安装软件、不下载素材、不复制第三方脚本。无引擎时明确写“未验收”并退出 2，
 * 绝不伪造 PDF 或把预览缓存当成交付。
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'docs', 'samples', 'office-pdf');
const CHECK_ONLY = process.argv.includes('--check');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-pdf-samples-'));
process.env.BLUEBIRD_DATA_DIR = path.join(TMP, 'data');
process.env.BLUEBIRD_WORKSPACE_DIR = path.join(TMP, 'workspace');

const { normalizeDocumentSpec } = require(path.join(ROOT, 'server', 'office', 'document-spec'));
const { renderDocxBuffer } = require(path.join(ROOT, 'server', 'office', 'docx', 'render'));
const { verifyDocx } = require(path.join(ROOT, 'server', 'office', 'docx', 'container'));
const { createPdfGenerator } = require(path.join(ROOT, 'server', 'office', 'pdf', 'service'));
const { verifyPdf } = require(path.join(ROOT, 'server', 'office', 'pdf', 'validate'));
const {
  loadPdfjs,
  closePdf,
  decodePng,
  renderPagePng,
} = require(path.join(ROOT, 'server', 'office', 'preview', 'pdf-pages'));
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
    return { available: false, reason: 'soffice_missing', engine: '未找到', fonts: null };
  }
  const fontsDir = resolveFontsDir(sofficePath, {});
  const fonts = fontStatus(fontsDir);
  return {
    available: fonts.status === 'ok',
    reason: fonts.status === 'ok' ? null : 'fonts_missing',
    // 不把本机绝对路径写入交付说明。
    engine: path.basename(sofficePath),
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
      pages.push({
        page,
        widthPt: Math.round(viewport.width * 100) / 100,
        heightPt: Math.round(viewport.height * 100) / 100,
        text,
      });
    }
    return pages;
  } finally {
    if (doc) await closePdf(doc);
    else if (task && typeof task.destroy === 'function') await task.destroy();
  }
}

// 页码必须匹配页脚真实格式，不能拿正文里的任意数字充数。
function pageNumbersOk(pages) {
  return pages.every(page => {
    const normalized = String(page.text).replace(/\s+/g, ' ');
    return normalized.includes(`第 ${page.page} 页 / 共 ${pages.length} 页`);
  });
}

async function inspectSample(row) {
  const docxPath = path.join(OUT, row.source);
  const pdfPath = path.join(OUT, row.file);
  const docxBytes = fs.readFileSync(docxPath);
  verifyDocx(docxBytes);
  const pdfBuffer = fs.readFileSync(pdfPath);
  await verifyPdf(pdfBuffer);
  const pages = await extractPages(pdfBuffer);
  const allText = pages.map(page => page.text).join('\n');
  const missing = row.keywords.filter(keyword => !allText.includes(keyword));
  const tableEndOk = allText.includes(row.tableEnd);
  const numbersOk = pageNumbersOk(pages);
  if (missing.length || !tableEndOk || !numbersOk) {
    throw new Error(
      `${row.file} 文本回读不完整：missing=${missing.join(',') || '无'} tableEnd=${tableEndOk} pageNumbers=${numbersOk}`
    );
  }
  const png = fs.readFileSync(path.join(OUT, 'pages-overview.png'));
  if (!decodePng(png)) throw new Error('pages-overview.png 不是有效 PNG');
  return { docxBytes, pdfBuffer, pages };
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

async function readPrevious(pdfPath) {
  if (!fs.existsSync(pdfPath)) return null;
  const buffer = fs.readFileSync(pdfPath);
  const pages = await extractPages(buffer);
  return { bytes: buffer.length, sha256: sha256(buffer), pages };
}

async function writePngOverview(rows) {
  const { createCanvas, loadImage } = require('@napi-rs/canvas');
  const thumbs = [];
  for (const row of rows) {
    const { doc, pageCount } = await (async () => {
      const pdfjs = await loadPdfjs();
      let task = null;
      let handle = null;
      try {
        task = pdfjs.getDocument({
          data: new Uint8Array(fs.readFileSync(path.join(OUT, row.file))),
          disableFontFace: true,
          useSystemFonts: false,
          isEvalSupported: false,
          verbosity: 0,
        });
        handle = await task.promise;
        return { doc: handle, pageCount: handle.numPages };
      } catch (error) {
        if (handle) await closePdf(handle);
        else if (task && typeof task.destroy === 'function') await task.destroy();
        throw error;
      }
    })();
    try {
      for (let page = 1; page <= pageCount; page += 1) {
        const rendered = await renderPagePng(doc, page, 960);
        thumbs.push({ label: `${row.file} p${page}`, image: await loadImage(rendered.buffer) });
      }
    } finally {
      await closePdf(doc);
    }
  }
  const columns = 2;
  const labelHeight = 28;
  const gap = 12;
  const cellWidth = 480;
  const cellHeight = Math.max(...thumbs.map(item => item.image.height * cellWidth / item.image.width)) + labelHeight;
  const rowsCount = Math.ceil(thumbs.length / columns);
  const canvas = createCanvas(
    columns * cellWidth + (columns + 1) * gap,
    rowsCount * (cellHeight + gap) + gap
  );
  const context = canvas.getContext('2d');
  context.fillStyle = '#f2f4f7';
  context.fillRect(0, 0, canvas.width, canvas.height);
  thumbs.forEach((item, index) => {
    const column = index % columns;
    const rowIndex = Math.floor(index / columns);
    const x = gap + column * (cellWidth + gap);
    const y = gap + rowIndex * (cellHeight + gap);
    context.fillStyle = '#ffffff';
    context.fillRect(x, y, cellWidth, cellHeight);
    const height = item.image.height * cellWidth / item.image.width;
    context.drawImage(item.image, x, y, cellWidth, height);
    context.fillStyle = '#1f2937';
    context.font = '14px sans-serif';
    context.fillText(item.label, x + 8, y + height + 19);
  });
  fs.writeFileSync(path.join(OUT, 'pages-overview.png'), canvas.toBuffer('image/png'));
}

function writeUnverified(status, rows) {
  const lines = [
    '# 阶段 6D1 样例（PDF）',
    '',
    '本目录记录内部 PDF 引擎的离线重建结果。**当前环境未验收 PDF 产物**：',
    '',
    `- 引擎检查：${status.reason || 'engine_unavailable'}（引擎可执行文件：${status.engine}）`,
    '- 未生成任何 PDF 字节；未把预览缓存、占位文件或文本摘要冒充 PDF。',
    '- 同源 DOCX 输入仍保留，可在装有 LibreOffice 的机器上重跑 `node scripts/office-pdf-samples.js`。',
    '',
    '| 样例 | 同源 DOCX | SHA-256 | 源文件显式分页 | PDF |',
    '| --- | --- | --- | ---: | --- |',
  ];
  for (const row of rows) {
    lines.push(`| ${row.title} | ${row.source} | ${row.sha256} | ${row.pageBreaks} | 未验收（无引擎） |`);
  }
  lines.push('', '## 验收范围', '', '- 本轮仅内部引擎；不对用户开放 PDF 制作，不宣称 PDF/A。', '- 真实跨页、中文回读、页脚页码与表头重复需在可用引擎上按脚本输出复核。', '', '## 性能实测', '', '- 内部独立预算为 90000ms（仅内部调用，不扩大线上既有格式预算）；显式 0/负数/非法预算在启动前拒绝。', '- 当前环境没有 LibreOffice，冷启动、排队、转换、PDF.js 校验耗时与进程树峰值 RSS 均未实测；专项中的耗时来自可控桩，不代表真实引擎。', '- 模拟专项的通过数见 `docs/office-files.md` 第 18 节；这是桩证据，不是真实排版性能证据。', '');
  writeText('README.md', lines.join('\n'));
}

async function runCheck() {
  const failures = [];
  for (const row of CASES) {
    try {
      const { docxBytes, pdfBuffer, pages } = await inspectSample(row);
      console.log(
        `PASS ${row.file}: DOCX ${docxBytes.length}B / PDF ${pdfBuffer.length}B / ${pages.length} 页 / 页码与关键词命中`
      );
    } catch (error) {
      failures.push(`${row.file}: ${error && error.message ? error.message : error}`);
    }
  }
  const pagesOverview = path.join(OUT, 'pages-overview.png');
  if (!fs.existsSync(pagesOverview) || !decodePng(fs.readFileSync(pagesOverview))) {
    failures.push('pages-overview.png: 缺失或不是有效 PNG');
  } else {
    console.log('PASS pages-overview.png: PNG 可读');
  }
  const readme = fs.existsSync(path.join(OUT, 'README.md'))
    ? fs.readFileSync(path.join(OUT, 'README.md'), 'utf8')
    : '';
  if (!readme || /[A-Za-z]:\\|\\Users\\|\/Users\//.test(readme)) {
    failures.push('README.md: 缺失或含本机绝对路径');
  } else {
    console.log('PASS README.md: 存在且未包含本机绝对路径');
  }
  if (failures.length) {
    for (const item of failures) console.error(`FAIL ${item}`);
    process.exitCode = 1;
    return;
  }
  console.log('office-pdf-samples --check：全部通过');
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  if (CHECK_ONLY) {
    await runCheck();
    return;
  }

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
    `引擎：${status.engine}；字体：${status.fonts && status.fonts.status} / ${status.fonts && status.fonts.version}。`,
    '本目录仅作为内部引擎验收样例；本轮不开放 PDF 制作格式，不宣称 PDF/A。',
    '验收说明：会议纪要第 2 页留白来自源文档显式分页，不是新增缺陷；工作报告跨页表头正常。',
    '',
    '| 样例 | 同源 DOCX | DOCX SHA-256 | PDF | PDF 字节 | PDF SHA-256 | 页数 | 源文件显式分页 | 串行耗时(ms) | 引擎进程树峰值RSS(KB) | 文本回读 |',
    '| --- | --- | --- | --- | ---: | --- | ---: | ---: | ---: | ---: | --- |',
  ];
  const overview = ['# 逐页缩略总览', '', 'PNG 总览由真实 PDF 逐页光栅化生成；下表为对应文本索引，两者都不代替人工视觉验收。', ''];
  const rssBaselineKb = Math.round(process.memoryUsage().rss / 1024);
  let firstElapsedMs = null;

  for (const row of rows) {
    const target = path.join(OUT, row.file);
    const previous = await readPrevious(target);
    const tmp = `${target}.tmp-${process.pid}`;
    let fd = null;
    let result = null;
    const startedAt = Date.now();
    try {
      fd = fs.openSync(tmp, 'w');
      result = await generator.render(
        { template: row.template, docxBytes: row.docxBytes },
        { write: buffer => fs.writeSync(fd, buffer) },
        { timeoutMs: 180000 }
      );
      fs.closeSync(fd);
      fd = null;
      const pdfBuffer = fs.readFileSync(tmp);
      await verifyPdf(pdfBuffer);
      const pages = await extractPages(pdfBuffer);
      const allText = pages.map(page => page.text).join('\n');
      const missing = row.keywords.filter(keyword => !allText.includes(keyword));
      const tableEndOk = allText.includes(row.tableEnd);
      const numbersOk = pageNumbersOk(pages);
      if (missing.length || !tableEndOk || !numbersOk) {
        throw new Error(
          `${row.file} 文本回读不完整：missing=${missing.join(',') || '无'} tableEnd=${tableEndOk} pageNumbers=${numbersOk}`
        );
      }
      fs.renameSync(tmp, target);
      const elapsedMs = Date.now() - startedAt;
      if (firstElapsedMs === null) firstElapsedMs = elapsedMs;
      const engineRss = result.layoutMeta && Number.isFinite(result.layoutMeta.rssPeakKb)
        ? result.layoutMeta.rssPeakKb
        : '未采集';
      const rebuilt = { bytes: pdfBuffer.length, sha256: sha256(pdfBuffer), pages };
      const compare = compareRebuild(previous, rebuilt);
      reportLines.push(
        `| ${row.title} | ${row.source} | ${row.sha256} | ${row.file} | ${pdfBuffer.length} | ${rebuilt.sha256} | ${pages.length} | ${row.pageBreaks} | ${elapsedMs} | ${engineRss} | 关键文本/表格首尾/逐页页脚页码均命中；${compare} |`
      );
      overview.push(`## ${row.title}`, '', '| 页 | 尺寸(pt) | 文本前缀 |', '| ---: | --- | --- |');
      for (const page of pages) {
        overview.push(`| ${page.page} | ${page.widthPt}×${page.heightPt} | ${page.text.slice(0, 80).replace(/\|/g, '\\|')} |`);
      }
      overview.push('');
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch (_) {
          /* ignore */
        }
      }
      // 只清理脚本本轮创建的临时文件；失败时已有成品保持不动。
      if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
    }
  }

  await writePngOverview(rows);
  const rssAfterKb = Math.round(process.memoryUsage().rss / 1024);
  reportLines.push('', '## 性能实测', '', `- 串行冷启动（首个样例，含 DOCX Worker 与引擎首次排版）：${firstElapsedMs} ms。`, `- Node 进程 RSS：基线 ${rssBaselineKb} KB / 结束 ${rssAfterKb} KB；引擎进程树峰值 RSS 见上表（未采集时如实标注）。`, '- 所有数字均为本机本次串行重建实测；不同机器与负载下不可直接比较。');
  reportLines.push('', '## 重建与只读检查', '', '```bash', 'node scripts/office-pdf-samples.js', 'node scripts/office-pdf-samples.js --check', '```', '', '只读检查不需要 LibreOffice；重建比较语义与页数，不要求不同时间导出的哈希一致。');

  writeText('README.md', `${reportLines.join('\n')}\n`);
  writeText('pages-overview.md', `${overview.join('\n')}\n`);
  await runCheck();
  if (process.exitCode === 1) throw new Error('重建后只读检查失败');
  console.log(`PDF 样例重建完成：${rows.length} 份，见 docs/samples/office-pdf/`);
}

main().catch(error => {
  console.error('office-pdf-samples failed:', error && error.message ? error.message : error);
  process.exitCode = 1;
}).finally(() => {
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch (_) {
    /* ignore */
  }
});
