/* global module, Buffer, process */
/**
 * 阶段 6B+1：LibreOffice headless 引擎适配器。
 *
 * 隔离模型（任务书 §4.4/§4.5）：
 *   - 每次转换一个独立临时目录（in/out/profile/tmp），profile 用
 *     `-env:UserInstallation` 指到任务目录，不读写用户桌面配置；
 *   - 固定程序路径与参数，不执行宏、不加载外部资源（--nolockcheck 等）；
 *   - 中文字体通过 SAL_FONTPATH 指向随包字体目录 + profile 内字体替换表
 *     （宋体→Noto Serif CJK SC、黑体→Noto Sans CJK SC 等）；
 *   - 超时/取消由 process-tree 杀掉整个进程树，再清理临时目录。
 *
 * 引擎二进制不随 Git 提交：probe() 通过显式路径/环境变量定位离线包，
 * 找不到时返回 available:false 并给出明确原因。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');
const { previewError } = require('./engine');
const { runProcess, startRssSampler, lowerPriority } = require('./process-tree');
const pdfPages = require('./pdf-pages');
const fontsManifest = require('./fonts.manifest.json');

const ENGINE_NAME = 'libreoffice';
const DEFAULT_TIMEOUT_MS = 60000;
const DEFAULT_WORK_ROOT = path.join(os.tmpdir(), 'bluebird-office-preview');
const REPO_ROOT = path.join(__dirname, '..', '..', '..');

function isWindows() {
  return process.platform === 'win32';
}

function defaultSofficePath() {
  const bundle = process.env.BLUEBIRD_OFFICE_PREVIEW_ENGINE
    ? String(process.env.BLUEBIRD_OFFICE_PREVIEW_ENGINE)
    : path.join(REPO_ROOT, 'vendor', 'office-preview');
  return isWindows()
    ? path.join(bundle, 'program', 'soffice.com')
    : path.join(bundle, 'program', 'soffice');
}

function resolveSoffice(options = {}) {
  const explicit = options.sofficePath || process.env.BLUEBIRD_OFFICE_SOFFICE || null;
  const candidate = explicit || defaultSofficePath();
  if (candidate && fs.existsSync(candidate)) return candidate;
  // Windows 上若只给了 soffice.exe，也接受（.com 是控制台包装，优先 .com）。
  if (candidate && isWindows() && candidate.endsWith('.exe')) {
    const com = candidate.replace(/\.exe$/i, '.com');
    if (fs.existsSync(com)) return com;
  }
  return null;
}

function resolveFontsDir(sofficePath, options = {}) {
  const explicit = options.fontsDir || process.env.BLUEBIRD_OFFICE_PREVIEW_FONTS || null;
  if (explicit) return explicit;
  if (!sofficePath) return null;
  // 离线包布局：<bundle>/program/soffice.com + <bundle>/Fonts
  return path.join(path.dirname(path.dirname(sofficePath)), 'Fonts');
}

function fontStatus(fontsDir) {
  const families = fontsManifest.fonts.map(item => ({
    family: item.family,
    role: item.role,
    license: item.license,
    files: item.files.slice(),
  }));
  if (!fontsDir || !fs.existsSync(fontsDir)) {
    return {
      status: 'missing',
      version: `${fontsManifest.version}-missing`,
      families,
      missing: fontsManifest.fonts.flatMap(item => item.files),
      licenses: fontsManifest.fonts.map(item => ({ family: item.family, license: item.license })),
    };
  }
  const missing = [];
  for (const item of fontsManifest.fonts) {
    for (const file of item.files) {
      if (!fs.existsSync(path.join(fontsDir, file))) missing.push(file);
    }
  }
  return {
    status: missing.length ? 'missing' : 'ok',
    version: missing.length ? `${fontsManifest.version}-missing` : fontsManifest.version,
    families,
    missing,
    licenses: fontsManifest.fonts.map(item => ({ family: item.family, license: item.license })),
  };
}

function xmlEscape(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 生成 profile 内的字体替换表（不执行宏，纯配置）。 */
function substitutionXcu(substitutions) {
  const items = [
    '<item oor:path="/org.openoffice.Office.Common/Font/Substitution"><prop oor:name="Replacement" oor:op="fuse"><value>true</value></prop></item>',
  ];
  substitutions.forEach((pair, index) => {
    items.push(
      `<item oor:path="/org.openoffice.Office.Common/Font/Substitution/FontPairs"><node oor:name="_${index}" oor:op="replace">` +
        `<prop oor:name="Always" oor:op="fuse"><value>true</value></prop>` +
        `<prop oor:name="OnScreenOnly" oor:op="fuse"><value>false</value></prop>` +
        `<prop oor:name="ReplaceFont" oor:op="fuse"><value>${xmlEscape(pair.replace)}</value></prop>` +
        `<prop oor:name="SubstituteFont" oor:op="fuse"><value>${xmlEscape(pair.substitute)}</value></prop>` +
        `</node></item>`
    );
  });
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">\n' +
    items.join('\n') +
    '\n</oor:items>\n'
  );
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function removeDirWithRetry(dir, { attempts = 6, delayMs = 120 } = {}) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return true;
    } catch (_) {
      await sleep(delayMs);
    }
  }
  return false;
}

function tail(text, max = 400) {
  const value = String(text || '').trim();
  return value.length > max ? value.slice(-max) : value;
}

/**
 * 清理上次进程异常退出留下的任务目录（重启残留清理）。
 * 只删 mtime 早于 olderThanMs 的 job-* 目录，避免误删正在进行的转换。
 */
function sweepStaleJobs(workRoot, { olderThanMs = 10 * 60 * 1000, now = Date.now() } = {}) {
  const removed = [];
  let entries = [];
  try {
    entries = fs.readdirSync(workRoot, { withFileTypes: true });
  } catch (_) {
    return { removed, scanned: 0 };
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('job-')) continue;
    const full = path.join(workRoot, entry.name);
    try {
      const stat = fs.statSync(full);
      if (now - stat.mtimeMs < olderThanMs) continue;
      fs.rmSync(full, { recursive: true, force: true });
      removed.push(entry.name);
    } catch (_) {
      /* 清理失败留给下一次 */
    }
  }
  return { removed, scanned: entries.length };
}

function createLibreOfficeEngine(options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  const workRoot = options.workRoot || DEFAULT_WORK_ROOT;
  const substitutions = Array.isArray(options.substitutions)
    ? options.substitutions
    : fontsManifest.substitutions;
  let versionCache = options.version || null;

  async function ensureVersion() {
    if (versionCache) return versionCache;
    const info = await probe();
    if (info.available) versionCache = info.version;
    return versionCache;
  }

  function resolvePaths() {
    const sofficePath = resolveSoffice(options);
    const fontsDir = resolveFontsDir(sofficePath, options);
    return { sofficePath, fontsDir };
  }

  async function probe() {
    const { sofficePath, fontsDir } = resolvePaths();
    const fonts = fontStatus(fontsDir);
    if (!sofficePath) {
      return {
        available: false,
        engine: ENGINE_NAME,
        version: null,
        path: null,
        fonts,
        reason: 'office_preview_engine_missing',
      };
    }
    const result = await runProcess(sofficePath, ['--version'], {
      timeoutMs: 20000,
      env: { ...process.env, SAL_FONTPATH: fontsDir || '' },
    });
    const text = `${result.stdout || ''} ${result.stderr || ''}`;
    const match = /LibreOffice\s+([0-9][0-9A-Za-z.\-]*)/.exec(text);
    if (!match) {
      return {
        available: false,
        engine: ENGINE_NAME,
        version: null,
        path: sofficePath,
        fonts,
        reason: result.timedOut
          ? 'office_preview_timeout'
          : 'office_preview_engine_missing',
        detail: tail(text) || (result.spawnError ? String(result.spawnError) : null),
      };
    }
    return {
      available: true,
      engine: ENGINE_NAME,
      version: match[1],
      path: sofficePath,
      fonts,
    };
  }

  async function layout(bytes, { signal = null, timeoutMs: budget = timeoutMs, workRoot: root } = {}) {
    const { sofficePath, fontsDir } = resolvePaths();
    if (!sofficePath) {
      throw previewError('office_preview_engine_missing', '未找到离线排版引擎（LibreOffice headless）');
    }
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
      throw previewError('office_preview_layout_failed', '输入字节为空');
    }
    const baseRoot = root || workRoot;
    fs.mkdirSync(baseRoot, { recursive: true });
    const jobDir = fs.mkdtempSync(path.join(baseRoot, 'job-'));
    const inDir = path.join(jobDir, 'in');
    const outDir = path.join(jobDir, 'out');
    const profileDir = path.join(jobDir, 'profile');
    const tmpDir = path.join(jobDir, 'tmp');
    for (const dir of [inDir, outDir, profileDir, tmpDir]) fs.mkdirSync(dir, { recursive: true });
    const inputPath = path.join(inDir, 'input.docx');
    fs.writeFileSync(inputPath, bytes);

    // 预置字体替换表（LO 首次启动会合并进自己的 profile）。
    const userDir = path.join(profileDir, 'user');
    fs.mkdirSync(userDir, { recursive: true });
    fs.writeFileSync(
      path.join(userDir, 'registrymodifications.xcu'),
      substitutionXcu(substitutions),
      'utf8'
    );

    const args = [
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
      `-env:UserInstallation=${pathToFileURL(profileDir).href}`,
      inputPath,
    ];
    const env = {
      ...process.env,
      SAL_FONTPATH: fontsDir || '',
      TMP: tmpDir,
      TEMP: tmpDir,
      TMPDIR: tmpDir,
    };

    const engineVersion = await ensureVersion();
    const sampler = startRssSampler({ intervalMs: 200 });
    const started = Date.now();
    const result = await runProcess(sofficePath, args, {
      timeoutMs: Math.max(1000, budget),
      signal,
      env,
      onSpawn: pid => lowerPriority(pid),
    });
    const rss = await sampler.stop();
    const layoutMs = Date.now() - started;

    const fail = async (code, message, details = {}) => {
      await removeDirWithRetry(jobDir);
      throw previewError(code, message, {
        ...details,
        layoutMs,
        rssPeakKb: rss.peakKb,
      });
    };

    if (result.cancelled) await fail('office_preview_cancelled', '预览排版已取消');
    if (result.timedOut) {
      await fail('office_preview_timeout', '预览排版超时', { timeoutMs: budget });
    }
    if (result.spawnError) {
      await fail('office_preview_engine_missing', '无法启动排版引擎', { reason: result.spawnError });
    }
    const pdfPath = path.join(outDir, 'input.pdf');
    if (result.code !== 0 || !fs.existsSync(pdfPath)) {
      await fail('office_preview_layout_failed', '排版引擎未能生成 PDF', {
        exitCode: result.code,
        stderr: tail(result.stderr) || tail(result.stdout) || null,
      });
    }

    let pdfBuffer;
    try {
      pdfBuffer = fs.readFileSync(pdfPath);
    } catch (_) {
      await fail('office_preview_layout_failed', '无法读取排版结果');
    }
    let opened;
    try {
      opened = await pdfPages.openPdf(pdfBuffer);
    } catch (error) {
      await removeDirWithRetry(jobDir);
      throw error;
    }

    const fonts = fontStatus(fontsDir);
    const handle = {
      engine: ENGINE_NAME,
      jobDir,
      pdfDoc: opened.doc,
      pdfBuffer,
      disposed: false,
      meta: {
        engine: ENGINE_NAME,
        engineVersion,
        fontVersion: fonts.version,
        fonts: {
          status: fonts.status,
          version: fonts.version,
          families: fonts.families.map(item => item.family),
          missing: fonts.missing,
        },
        embeddedFonts: opened.fonts,
        pageCount: opened.pageCount,
        pages: opened.pages,
        layoutMs,
        rssPeakKb: rss.peakKb,
        sourceSha256: crypto.createHash('sha256').update(bytes).digest('hex'),
        sourceBytes: bytes.length,
        createdAt: new Date().toISOString(),
      },
    };
    return handle;
  }

  async function renderPage(handle, page, width, signal = null) {
    if (!handle || handle.disposed) {
      throw previewError('office_preview_render_failed', '预览句柄已释放');
    }
    if (signal && signal.aborted) throw previewError('office_preview_cancelled', '预览已取消');
    const result = await pdfPages.renderPagePng(handle.pdfDoc, page, width, options);
    if (signal && signal.aborted) throw previewError('office_preview_cancelled', '预览已取消');
    return result;
  }

  async function extractPageText(handle, page, signal = null) {
    if (!handle || handle.disposed) {
      throw previewError('office_preview_text_failed', '预览句柄已释放');
    }
    if (signal && signal.aborted) throw previewError('office_preview_cancelled', '预览已取消');
    return pdfPages.extractPageText(handle.pdfDoc, page);
  }

  async function dispose(handle) {
    if (!handle || handle.disposed) return { removed: true };
    handle.disposed = true;
    await pdfPages.closePdf(handle.pdfDoc);
    handle.pdfDoc = null;
    handle.pdfBuffer = null;
    const removed = await removeDirWithRetry(handle.jobDir);
    return { removed };
  }

  return {
    name: ENGINE_NAME,
    probe,
    layout,
    renderPage,
    extractPageText,
    dispose,
    options: { timeoutMs, workRoot },
  };
}

module.exports = {
  ENGINE_NAME,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_WORK_ROOT,
  resolveSoffice,
  resolveFontsDir,
  fontStatus,
  substitutionXcu,
  removeDirWithRetry,
  sweepStaleJobs,
  createLibreOfficeEngine,
};
