#!/usr/bin/env node
/* global require, process, Buffer, __dirname, console */
/**
 * 阶段 6B+1 性能原型：预生成 LibreOffice profile 模板复制方案。
 *
 * 对比：
 *   baseline：每次转换新建空 profile（当前默认，隔离性最强）
 *   template：把预生成的热 profile 模板复制进任务目录后再启动（默认关闭，需显式传 profileTemplateDir）
 *
 * 指标：冷启动排版耗时、首屏耗时、进程树峰值 RSS、首页 PNG 的 SHA-256（验证排版结果一致）。
 * 不引入常驻 LibreOffice；模板只在脚本内临时生成，不写入仓库。
 *
 * 用法：
 *   BLUEBIRD_OFFICE_SOFFICE=<bundle>/program/soffice.com \
 *   BLUEBIRD_OFFICE_PREVIEW_FONTS=<bundle>/Fonts \
 *   node scripts/office-preview-profile-bench.js --out docs/samples/office-preview
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');

const ROOT = path.join(__dirname, '..');
const { createLibreOfficeEngine, substitutionXcu, resolveSoffice, resolveFontsDir } = require(
  path.join(ROOT, 'server/office/preview/libreoffice')
);
const { runProcess } = require(path.join(ROOT, 'server/office/preview/process-tree'));
const fontsManifest = require(path.join(ROOT, 'server/office/preview/fonts.manifest.json'));

function parseArgs(argv) {
  const args = { out: path.join(ROOT, 'docs/samples/office-preview') };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out') {
      args.out = path.resolve(argv[i + 1]);
      i += 1;
    }
  }
  return args;
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function median(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

async function buildProfileTemplate({ templateDir, workDir, sofficePath, fontsDir, docxBytes }) {
  fs.rmSync(templateDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(templateDir, 'user'), { recursive: true });
  fs.writeFileSync(
    path.join(templateDir, 'user', 'registrymodifications.xcu'),
    substitutionXcu(fontsManifest.substitutions),
    'utf8'
  );
  const inDir = path.join(workDir, 'template-in');
  const outDir = path.join(workDir, 'template-out');
  const tmpDir = path.join(workDir, 'template-tmp');
  for (const dir of [inDir, outDir, tmpDir]) fs.mkdirSync(dir, { recursive: true });
  const inputPath = path.join(inDir, 'input.docx');
  fs.writeFileSync(inputPath, docxBytes);
  const result = await runProcess(
    sofficePath,
    [
      '--headless',
      '--norestore',
      '--invisible',
      '--nodefault',
      '--nolockcheck',
      '--nologo',
      '--nofirststartwizard',
      '--convert-to',
      'pdf:writer_pdf_Export',
      '--outdir',
      outDir,
      `-env:UserInstallation=${pathToFileURL(templateDir).href}`,
      inputPath,
    ],
    {
      timeoutMs: 90000,
      env: { ...process.env, SAL_FONTPATH: fontsDir || '', TMP: tmpDir, TEMP: tmpDir, TMPDIR: tmpDir },
    }
  );
  const ok = result.code === 0 && fs.existsSync(path.join(outDir, 'input.pdf'));
  fs.rmSync(inDir, { recursive: true, force: true });
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.rmSync(tmpDir, { recursive: true, force: true });
  return { ok, durationMs: result.durationMs, files: fs.existsSync(templateDir) ? countFiles(templateDir) : 0 };
}

function countFiles(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) total += countFiles(path.join(dir, entry.name));
    else total += 1;
  }
  return total;
}

async function runCold(engine, bytes, workRoot) {
  const started = Date.now();
  const handle = await engine.layout(bytes, { timeoutMs: 90000, workRoot });
  const layoutMs = Date.now() - started;
  const firstStarted = Date.now();
  const image = await engine.renderPage(handle, 1, 960);
  const firstPageMs = Date.now() - firstStarted;
  const meta = handle.meta;
  await engine.dispose(handle);
  return {
    layoutMs,
    firstPageMs,
    totalMs: Date.now() - started,
    rssPeakKb: meta.rssPeakKb,
    rssSamples: meta.rss ? meta.rss.samples : null,
    rssPeakProcessCount: meta.rss ? meta.rss.peakProcessCount : null,
    pageCount: meta.pageCount,
    page1Sha256: sha256(image.buffer),
    embeddedFonts: meta.embeddedFonts,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const sofficePath = resolveSoffice({});
  const fontsDir = resolveFontsDir(sofficePath, {});
  if (!sofficePath) {
    console.error(JSON.stringify({ ok: false, reason: 'office_preview_engine_missing' }));
    process.exit(2);
  }
  const docxPath = path.join(ROOT, 'docs/samples/office-6b/minutes.docx');
  const docxBytes = fs.readFileSync(docxPath);
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-preview-profile-'));
  const templateDir = path.join(workRoot, 'profile-template');

  const probeEngine = createLibreOfficeEngine({ sofficePath, fontsDir, workRoot });
  const probe = await probeEngine.probe();
  if (!probe.available) {
    console.error(JSON.stringify({ ok: false, reason: probe.reason, probe }));
    process.exit(2);
  }

  const templateInfo = await buildProfileTemplate({
    templateDir,
    workDir: workRoot,
    sofficePath,
    fontsDir,
    docxBytes,
  });

  const baselineEngine = createLibreOfficeEngine({ sofficePath, fontsDir, workRoot, version: probe.version });
  const templateEngine = createLibreOfficeEngine({
    sofficePath,
    fontsDir,
    workRoot,
    version: probe.version,
    profileTemplateDir: templateDir,
  });

  const baseline = [];
  const withTemplate = [];
  for (let i = 0; i < 3; i += 1) {
    baseline.push(await runCold(baselineEngine, docxBytes, workRoot));
    withTemplate.push(await runCold(templateEngine, docxBytes, workRoot));
  }

  const allHashes = [...baseline, ...withTemplate].map(item => item.page1Sha256);
  const result = {
    ok: true,
    generatedAt: new Date().toISOString(),
    engine: { version: probe.version, fonts: probe.fonts.version },
    sample: 'docs/samples/office-6b/minutes.docx',
    profileTemplate: {
      buildMs: templateInfo.durationMs,
      buildOk: templateInfo.ok,
      files: templateInfo.files,
    },
    baseline: {
      runs: baseline,
      layoutMedianMs: median(baseline.map(item => item.layoutMs)),
      firstPageMedianMs: median(baseline.map(item => item.firstPageMs)),
      rssPeakMaxKb: Math.max(...baseline.map(item => item.rssPeakKb)),
    },
    withTemplate: {
      runs: withTemplate,
      layoutMedianMs: median(withTemplate.map(item => item.layoutMs)),
      firstPageMedianMs: median(withTemplate.map(item => item.firstPageMs)),
      rssPeakMaxKb: Math.max(...withTemplate.map(item => item.rssPeakKb)),
    },
    layoutIdentical: allHashes.every(hash => hash === allHashes[0]),
    page1Sha256: allHashes[0],
    improvement: {
      layoutSavedMs: median(baseline.map(item => item.layoutMs)) - median(withTemplate.map(item => item.layoutMs)),
      layoutSavedPct: Math.round(
        ((median(baseline.map(item => item.layoutMs)) - median(withTemplate.map(item => item.layoutMs))) /
          median(baseline.map(item => item.layoutMs))) *
          100
      ),
      rssDeltaKb: Math.max(...withTemplate.map(item => item.rssPeakKb)) - Math.max(...baseline.map(item => item.rssPeakKb)),
    },
    note:
      'profileTemplateDir 默认关闭；本对比只验证复制预生成 profile 的收益与排版一致性，不启用常驻 LibreOffice。',
  };

  fs.mkdirSync(args.out, { recursive: true });
  fs.writeFileSync(path.join(args.out, 'profile-template.json'), `${JSON.stringify(result, null, 2)}\n`);
  try {
    fs.rmSync(workRoot, { recursive: true, force: true });
  } catch (_) {
    /* ignore */
  }
  console.log(JSON.stringify(result, null, 2));
  process.exit(0);
}

main().catch(error => {
  console.error(
    JSON.stringify({
      ok: false,
      code: (error && error.code) || 'profile_bench_failed',
      message: (error && error.message) || String(error),
      details: (error && error.details) || null,
    })
  );
  process.exit(1);
});
