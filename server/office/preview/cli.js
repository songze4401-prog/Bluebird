#!/usr/bin/env node
/* global module, process, Buffer, __dirname, require */
/**
 * 阶段 6B+1 内部开发命令（不开放生产入口）。
 *
 * 用法：
 *   node server/office/preview/cli.js --file docs/samples/office-6b/minutes.docx \
 *     --out .tmp/preview --pages all --width 960
 *   node server/office/preview/cli.js --probe
 *
 * 默认只渲染第 1 页；--pages all 才导出全部页。
 * 输出：<out>/<name>-p<NN>-w<width>.png 与 <out>/<name>.meta.json。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { createLibreOfficeEngine } = require('./libreoffice');
const { createPreviewRunner } = require('./runner');

function parseArgs(argv) {
  const args = { pages: '1', width: 960, json: false, probe: false };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const next = argv[i + 1];
    if (key === '--file') (args.file = next), (i += 1);
    else if (key === '--out') (args.out = next), (i += 1);
    else if (key === '--pages') (args.pages = next), (i += 1);
    else if (key === '--width') (args.width = Number(next)), (i += 1);
    else if (key === '--soffice') (args.soffice = next), (i += 1);
    else if (key === '--fonts') (args.fonts = next), (i += 1);
    else if (key === '--work-root') (args.workRoot = next), (i += 1);
    else if (key === '--probe') args.probe = true;
    else if (key === '--json') args.json = true;
  }
  return args;
}

function parsePages(spec, pageCount) {
  if (spec === 'all') return Array.from({ length: pageCount }, (_, i) => i + 1);
  const pages = String(spec)
    .split(',')
    .map(item => Number(item.trim()))
    .filter(Number.isInteger);
  return pages.length ? pages : [1];
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const engine = createLibreOfficeEngine({
    sofficePath: args.soffice,
    fontsDir: args.fonts,
    workRoot: args.workRoot,
  });

  if (args.probe) {
    const info = await engine.probe();
    console.log(JSON.stringify(info, null, 2));
    process.exit(info.available ? 0 : 2);
  }

  if (!args.file) {
    console.error('缺少 --file <docx>');
    process.exit(1);
  }
  if (![960, 1600].includes(args.width)) {
    console.error('--width 只支持 960 或 1600');
    process.exit(1);
  }
  const probe = await engine.probe();
  if (!probe.available) {
    console.error(JSON.stringify({ ok: false, code: probe.reason || 'office_preview_engine_missing', probe }));
    process.exit(2);
  }

  const filePath = path.resolve(args.file);
  const bytes = fs.readFileSync(filePath);
  const baseName = path.basename(filePath, path.extname(filePath));
  const outDir = path.resolve(
    args.out || path.join(os.tmpdir(), 'bluebird-preview-out', baseName)
  );
  fs.mkdirSync(outDir, { recursive: true });

  const runner = createPreviewRunner({ engine, maxConcurrent: 1, workRoot: args.workRoot });
  const started = Date.now();
  const session = await runner.open(bytes, { timeoutMs: 60000 });
  const firstPageStarted = Date.now();
  const pages = parsePages(args.pages, session.meta.pageCount).filter(
    page => page >= 1 && page <= session.meta.pageCount
  );
  const rendered = [];
  try {
    for (const page of pages) {
      const image = await session.renderPage(page, args.width);
      const fileName = `${baseName}-p${String(page).padStart(2, '0')}-w${args.width}.png`;
      fs.writeFileSync(path.join(outDir, fileName), image.buffer);
      rendered.push({
        page,
        file: fileName,
        width: image.width,
        height: image.height,
        bytes: image.buffer.length,
      });
    }
    const metaPath = path.join(outDir, `${baseName}.meta.json`);
    const summary = {
      ok: true,
      file: filePath,
      outDir,
      width: args.width,
      engine: probe.engine,
      engineVersion: probe.version,
      fontVersion: session.meta.fontVersion,
      fonts: session.meta.fonts,
      embeddedFonts: session.meta.embeddedFonts,
      pageCount: session.meta.pageCount,
      pages: session.meta.pages,
      layoutMs: session.meta.layoutMs,
      firstPageMs: rendered.length ? Date.now() - firstPageStarted : null,
      totalMs: Date.now() - started,
      rssPeakKb: session.meta.rssPeakKb,
      rendered,
      metaPath,
    };
    fs.writeFileSync(metaPath, `${JSON.stringify(summary, null, 2)}\n`);
    console.log(args.json ? JSON.stringify(summary) : JSON.stringify(summary, null, 2));
  } finally {
    await session.dispose();
  }
  process.exit(0);
}

main().catch(error => {
  console.error(
    JSON.stringify({
      ok: false,
      code: (error && error.code) || 'office_preview_failed',
      message: (error && error.message) || String(error),
      details: (error && error.details) || null,
    })
  );
  process.exit(1);
});
