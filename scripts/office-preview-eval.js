#!/usr/bin/env node
/* global require, process, Buffer, __dirname, console */
/**
 * 阶段 6B+1 评测命令：两份真实样例 + 30 页长文 + 并发/取消/超时/损坏/无引擎/残留清理。
 *
 * 用法（离线引擎包就绪后）：
 *   BLUEBIRD_OFFICE_SOFFICE=<bundle>/program/soffice.com \
 *   BLUEBIRD_OFFICE_PREVIEW_FONTS=<bundle>/Fonts \
 *   node scripts/office-preview-eval.js --out docs/samples/office-preview
 *
 * 产物：全页 PNG、缩略总览、metrics.json、README.md。
 * 临时工作目录在系统临时目录下，不提交。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { monitorEventLoopDelay } = require('perf_hooks');

const ROOT = path.join(__dirname, '..');
const {
  createLibreOfficeEngine,
  sweepStaleJobs,
} = require(path.join(ROOT, 'server/office/preview/libreoffice'));
const { createPreviewRunner } = require(path.join(ROOT, 'server/office/preview/runner'));

function parseArgs(argv) {
  const args = { out: path.join(ROOT, 'docs/samples/office-preview'), pages: 'all', width: 960 };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    const next = argv[i + 1];
    if (key === '--out') (args.out = path.resolve(next)), (i += 1);
    else if (key === '--width') (args.width = Number(next)), (i += 1);
  }
  return args;
}

function listSofficePids() {
  try {
    const out = execFileSync('tasklist', ['/FI', 'IMAGENAME eq soffice.bin', '/FO', 'CSV', '/NH'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    return out
      .split(/\r?\n/)
      .map(line => line.split('","'))
      .filter(cols => cols.length >= 2)
      .map(cols => Number(String(cols[1]).replace(/[^0-9]/g, '')))
      .filter(Number.isInteger);
  } catch (_) {
    return [];
  }
}

function median(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

function percentile(values, p) {
  const sorted = values.slice().sort((a, b) => a - b);
  if (!sorted.length) return null;
  const index = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, index)];
}

async function measureLoop(fn) {
  const histogram = monitorEventLoopDelay({ resolution: 10 });
  histogram.enable();
  const started = Date.now();
  try {
    const result = await fn();
    return {
      result,
      ms: Date.now() - started,
      p95Ms: Math.round((histogram.percentile(95) / 1e6) * 10) / 10,
      maxMs: Math.round((histogram.max / 1e6) * 10) / 10,
    };
  } finally {
    histogram.disable();
  }
}

function makeLongDocument() {
  const { normalizeDocumentSpec } = require(path.join(ROOT, 'server/office/document-spec'));
  const paragraph = text => ({ type: 'paragraph', text });
  const sentence =
    '本章节用于验证长文档分页预览的稳定性与内存占用，内容为虚构的工程说明，覆盖中文标点、数字与英文混排，例如第 3 阶段的 120 项检查与 2026 年 12 月 15 日的评审安排。';
  const blocks = [
    { type: 'heading', level: 1, text: '长文档分页预览评测' },
    { type: 'paragraph', text: '本文档由评测脚本动态生成，共 30 页以上，用于测量冷启动、翻页与峰值内存。' },
  ];
  for (let i = 0; i < 62; i += 1) {
    blocks.push({ type: 'heading', level: 2, text: `第 ${i + 1} 节 评测说明` });
    blocks.push(paragraph(`（${i + 1}）${sentence}${sentence}${sentence}`));
    blocks.push(paragraph(`${sentence}${sentence}`));
  }
  return normalizeDocumentSpec({ version: 1, title: '长文档分页预览评测', blocks });
}

async function renderLongDocx() {
  const { renderDocxBuffer } = require(path.join(ROOT, 'server/office/docx/render'));
  process.env.BLUEBIRD_OFFICE_DOCX = '1';
  return renderDocxBuffer({ document: makeLongDocument(), template: 'report' });
}

async function buildContactSheet(imageBuffers, target, { columns = 4, thumbWidth = 300 } = {}) {
  const { createCanvas, loadImage } = require('@napi-rs/canvas');
  const images = [];
  for (const item of imageBuffers) {
    images.push({ image: await loadImage(item.buffer), label: item.label });
  }
  if (!images.length) return;
  const gap = 16;
  const labelHeight = 26;
  const thumbHeight = Math.round((images[0].image.height / images[0].image.width) * thumbWidth);
  const rows = Math.ceil(images.length / columns);
  const width = columns * thumbWidth + (columns + 1) * gap;
  const height = rows * (thumbHeight + labelHeight) + (rows + 1) * gap;
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#f2f3f5';
  ctx.fillRect(0, 0, width, height);
  images.forEach((item, index) => {
    const col = index % columns;
    const row = Math.floor(index / columns);
    const x = gap + col * (thumbWidth + gap);
    const y = gap + row * (thumbHeight + labelHeight + gap);
    ctx.drawImage(item.image, x, y, thumbWidth, thumbHeight);
    ctx.fillStyle = '#333333';
    ctx.font = '16px sans-serif';
    ctx.fillText(item.label, x, y + thumbHeight + 19);
  });
  fs.writeFileSync(target, canvas.toBuffer('image/png'));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const outDir = args.out;
  fs.mkdirSync(outDir, { recursive: true });
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-preview-eval-'));

  const engine = createLibreOfficeEngine({ workRoot });
  const probe = await engine.probe();
  if (!probe.available) {
    console.error(JSON.stringify({ ok: false, reason: probe.reason, probe }, null, 2));
    process.exit(2);
  }
  const pidsBefore = listSofficePids();

  const metrics = {
    ok: true,
    generatedAt: new Date().toISOString(),
    system: {
      platform: process.platform,
      release: os.release(),
      arch: process.arch,
      cpu: (os.cpus()[0] || {}).model || 'unknown',
      cpuCount: os.cpus().length,
      totalMemMb: Math.round(os.totalmem() / 1024 / 1024),
      node: process.version,
    },
    engine: {
      name: probe.engine,
      version: probe.version,
      path: probe.path,
      fonts: {
        status: probe.fonts.status,
        version: probe.fonts.version,
        families: probe.fonts.families.map(item => item.family),
        licenses: probe.fonts.licenses,
        missing: probe.fonts.missing,
      },
    },
    dependencies: {
      'pdfjs-dist': require(path.join(ROOT, 'node_modules/pdfjs-dist/package.json')).version,
      '@napi-rs/canvas': require(path.join(ROOT, 'node_modules/@napi-rs/canvas/package.json')).version,
      docx: require(path.join(ROOT, 'node_modules/docx/package.json')).version,
    },
    targets: {
      coldFirstScreenMs: 5000,
      hotFirstPageMs: 500,
      peakRssMb: 512,
      eventLoopP95Ms: 100,
    },
  };

  const samples = [
    { key: 'minutes', label: '会议纪要', file: path.join(ROOT, 'docs/samples/office-6b/minutes.docx') },
    { key: 'report', label: '工作报告', file: path.join(ROOT, 'docs/samples/office-6b/report.docx') },
  ];

  for (const sample of samples) {
    const bytes = fs.readFileSync(sample.file);
    const sampleOut = path.join(outDir, sample.key);
    fs.mkdirSync(sampleOut, { recursive: true });
    const entry = { bytes: bytes.length, cold: [], hot: {}, pages: [] };

    // 冷启动 ×3：每次新建 runner + 新 profile + 首次渲染第 1 页。
    for (let i = 0; i < 3; i += 1) {
      const runner = createPreviewRunner({ engine, maxConcurrent: 1, workRoot });
      const measured = await measureLoop(async () => {
        const session = await runner.open(bytes, { timeoutMs: 60000 });
        const first = await session.renderPage(1, 960);
        const meta = session.meta;
        await session.dispose();
        return { meta, firstBytes: first.buffer.length };
      });
      entry.cold.push({
        layoutMs: measured.result.meta.layoutMs,
        firstPageRenderMs: measured.ms - measured.result.meta.layoutMs,
        totalMs: measured.ms,
        rssPeakKb: measured.result.meta.rssPeakKb,
        rssSamples: measured.result.meta.rss ? measured.result.meta.rss.samples : null,
        rssPeakProcessCount: measured.result.meta.rss ? measured.result.meta.rss.peakProcessCount : null,
        rssIntervalMs: measured.result.meta.rss ? measured.result.meta.rss.intervalMs : null,
        eventLoopP95Ms: measured.p95Ms,
        eventLoopMaxMs: measured.maxMs,
        embeddedFonts: measured.result.meta.embeddedFonts,
      });
    }

    // 热读：布局一次后，重复光栅化首页 10 次 + 逐页翻页。
    const runner = createPreviewRunner({ engine, maxConcurrent: 1, workRoot });
    const session = await runner.open(bytes, { timeoutMs: 60000 });
    try {
      const meta = session.meta;
      entry.pageCount = meta.pageCount;
      entry.fonts = meta.fonts;
      entry.embeddedFonts = meta.embeddedFonts;

      // 逐页渲染（960）并导出全页 PNG；同时记录 Node 侧（pdfjs + canvas）新增内存。
      const nodeBeforeKb = Math.round(process.memoryUsage().rss / 1024);
      let nodePeakKb = nodeBeforeKb;
      const pageImages = [];
      const pageTimes = [];
      for (let page = 1; page <= meta.pageCount; page += 1) {
        const started = Date.now();
        const image = await session.renderPage(page, args.width);
        nodePeakKb = Math.max(nodePeakKb, Math.round(process.memoryUsage().rss / 1024));
        pageTimes.push(Date.now() - started);
        const fileName = `p${String(page).padStart(2, '0')}-w${args.width}.png`;
        fs.writeFileSync(path.join(sampleOut, fileName), image.buffer);
        pageImages.push({ buffer: image.buffer, label: `第 ${page} 页` });
        entry.pages.push({
          page,
          file: `${sample.key}/${fileName}`,
          width: image.width,
          height: image.height,
          bytes: image.buffer.length,
          renderMs: pageTimes[pageTimes.length - 1],
        });
      }
      entry.pageTurnsMs = pageTimes.slice(1);
      entry.pageTurnsMedianMs = median(pageTimes.slice(1));
      // 高清档：第 1 页 1600 宽。
      const hd = await session.renderPage(1, 1600);
      fs.writeFileSync(path.join(sampleOut, `p01-w1600.png`), hd.buffer);
      entry.hd = { width: hd.width, height: hd.height, bytes: hd.buffer.length };
      const nodeAfterKb = Math.round(process.memoryUsage().rss / 1024);
      entry.nodeRender = {
        rssBeforeKb: nodeBeforeKb,
        rssAfterKb: nodeAfterKb,
        peakKb: nodePeakKb,
        deltaKb: Math.max(0, nodeAfterKb - nodeBeforeKb),
        peakDeltaKb: Math.max(0, nodePeakKb - nodeBeforeKb),
      };
      await buildContactSheet(pageImages, path.join(outDir, `overview-${sample.key}.png`));
      entry.overview = `overview-${sample.key}.png`;
    } finally {
      await session.dispose();
    }

    // 热读首页 ×10：PDF 已生成（不重新启动 LO），只做页面光栅化。
    const hotHandle = await engine.layout(bytes, { timeoutMs: 60000, workRoot });
    entry.pdfBytes = hotHandle.pdfBuffer ? hotHandle.pdfBuffer.length : null;
    const hotFirst = [];
    for (let i = 0; i < 10; i += 1) {
      const started = Date.now();
      await engine.renderPage(hotHandle, 1, 960);
      hotFirst.push(Date.now() - started);
    }
    await engine.dispose(hotHandle);
    entry.hot = {
      firstPageMs: hotFirst,
      medianMs: median(hotFirst),
      p95Ms: percentile(hotFirst, 95),
      maxMs: Math.max(...hotFirst),
    };

    metrics.samples = metrics.samples || {};
    metrics.samples[sample.key] = entry;
  }

  // ---- 30 页中文长文 ----
  {
    const longBytes = await renderLongDocx();
    fs.writeFileSync(path.join(workRoot, 'long-30p.docx'), longBytes);
    const runner = createPreviewRunner({ engine, maxConcurrent: 1, workRoot });
    const measured = await measureLoop(async () => {
      const session = await runner.open(longBytes, { timeoutMs: 90000 });
      const meta = session.meta;
      const started = Date.now();
      const first = await session.renderPage(1, 960);
      const firstMs = Date.now() - started;
      const lastStarted = Date.now();
      const last = await session.renderPage(meta.pageCount, 960);
      const lastMs = Date.now() - lastStarted;
      await session.dispose();
      return { meta, firstMs, lastMs, firstBytes: first.buffer.length, lastBytes: last.buffer.length };
    });
    metrics.longDocument = {
      sourceBytes: longBytes.length,
      pageCount: measured.result.meta.pageCount,
      layoutMs: measured.result.meta.layoutMs,
      firstPageMs: measured.result.firstMs,
      lastPageMs: measured.result.lastMs,
      rssPeakKb: measured.result.meta.rssPeakKb,
      eventLoopP95Ms: measured.p95Ms,
      totalMs: measured.ms,
    };
    fs.rmSync(path.join(workRoot, 'long-30p.docx'), { force: true });
  }

  // ---- 并发打开 3 次（maxConcurrent=1 串行排队） ----
  {
    const bytes = fs.readFileSync(samples[0].file);
    const runner = createPreviewRunner({ engine, maxConcurrent: 1, workRoot });
    const started = Date.now();
    const results = await Promise.all(
      [1, 2, 3].map(async () => {
        const session = await runner.open(bytes, { timeoutMs: 90000 });
        const image = await session.renderPage(1, 960);
        await session.dispose();
        return image.width;
      })
    );
    metrics.concurrency = {
      requests: 3,
      allSucceeded: results.length === 3 && results.every(width => width === 960),
      totalMs: Date.now() - started,
      stats: runner.stats(),
    };
  }

  // ---- 快速取消（LO 排版进行中 abort） ----
  {
    const bytes = fs.readFileSync(samples[1].file);
    const runner = createPreviewRunner({ engine, maxConcurrent: 1, workRoot });
    const controller = new AbortController();
    const started = Date.now();
    const pending = runner.open(bytes, { timeoutMs: 60000, signal: controller.signal });
    setTimeout(() => controller.abort(), 400);
    let code = null;
    let kill = null;
    try {
      await pending;
    } catch (error) {
      code = error.code || null;
      kill = (error.details && error.details.kill) || null;
    }
    const jobsLeft = fs.existsSync(workRoot)
      ? fs.readdirSync(workRoot).filter(name => name.startsWith('job-')).length
      : 0;
    metrics.cancel = { code, ms: Date.now() - started, leftoverJobDirs: jobsLeft, kill };
  }

  // ---- 超时（预算 1500ms） ----
  {
    const bytes = fs.readFileSync(samples[1].file);
    const runner = createPreviewRunner({ engine, maxConcurrent: 1, workRoot });
    const started = Date.now();
    let code = null;
    let kill = null;
    try {
      await runner.open(bytes, { timeoutMs: 1500 });
    } catch (error) {
      code = error.code || null;
      kill = (error.details && error.details.kill) || null;
    }
    const jobsLeft = fs.readdirSync(workRoot).filter(name => name.startsWith('job-')).length;
    metrics.timeout = { code, ms: Date.now() - started, leftoverJobDirs: jobsLeft, kill };
  }

  // ---- 损坏文件 ----
  {
    const runner = createPreviewRunner({ engine, maxConcurrent: 1, workRoot });
    let code = null;
    try {
      await runner.open(Buffer.from('PK\u0003\u0004not-a-real-docx'));
    } catch (error) {
      code = error.code || null;
    }
    metrics.corrupt = { code };
  }

  // ---- 无引擎 ----
  {
    const missingEngine = createLibreOfficeEngine({
      sofficePath: path.join(workRoot, 'no-such-soffice.com'),
      workRoot,
    });
    const info = await missingEngine.probe();
    let code = null;
    try {
      await missingEngine.layout(Buffer.from('x'));
    } catch (error) {
      code = error.code || null;
    }
    metrics.missingEngine = { available: info.available, reason: info.reason, layoutCode: code };
  }

  // ---- 重启残留清理 ----
  {
    const staleDir = path.join(workRoot, 'job-stale-0001');
    fs.mkdirSync(staleDir, { recursive: true });
    fs.writeFileSync(path.join(staleDir, 'leftover.txt'), 'stale');
    const old = new Date(Date.now() - 60 * 60 * 1000);
    fs.utimesSync(staleDir, old, old);
    const swept = sweepStaleJobs(workRoot, { olderThanMs: 10 * 60 * 1000 });
    metrics.staleCleanup = {
      removed: swept.removed.includes('job-stale-0001'),
      remainingJobDirs: fs.readdirSync(workRoot).filter(name => name.startsWith('job-')).length,
    };
  }

  // ---- 收尾：孤儿进程检查 ----
  await new Promise(resolve => setTimeout(resolve, 400));
  const pidsAfter = listSofficePids();
  const newOrphans = pidsAfter.filter(pid => !pidsBefore.includes(pid));
  metrics.orphansAfter = { count: newOrphans.length, pids: newOrphans };
  metrics.workRoot = workRoot;

  // 清理临时工作目录
  try {
    fs.rmSync(workRoot, { recursive: true, force: true });
  } catch (_) {
    /* ignore */
  }
  delete metrics.workRoot;

  fs.writeFileSync(path.join(outDir, 'metrics.json'), `${JSON.stringify(metrics, null, 2)}\n`);
  console.log(JSON.stringify(metrics, null, 2));
  process.exit(0);
}

main().catch(error => {
  console.error(
    JSON.stringify({
      ok: false,
      code: (error && error.code) || 'eval_failed',
      message: (error && error.message) || String(error),
      details: (error && error.details) || null,
    })
  );
  process.exit(1);
});
