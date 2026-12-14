/* global module, Buffer, process */
/**
 * 阶段 6B+1：LibreOffice headless 引擎适配器（验收 P1-1 / P1-2 / P2-1 修订）。
 *
 * 隔离模型（任务书 §4.4/§4.5）：
 *   - 每次转换一个独立临时目录（in/out/profile/tmp），profile 用
 *     `-env:UserInstallation` 指到任务目录，不读写用户桌面配置；
 *   - 固定程序路径与参数，不执行宏、不加载外部资源（--nolockcheck 等）；
 *   - 中文字体通过 SAL_FONTPATH 指向随包字体目录 + profile 内字体替换表
 *     （宋体→Noto Serif CJK SC、黑体→Noto Sans CJK SC 等）；
 *   - 预算用绝对截止时间 deadlineAt：版本探测、进程启动、转换共用；耗尽立即失败；
 *   - 超时/取消由 process-tree 杀整个进程树并确认退出，再清理临时目录。
 *   - 可选 profileTemplateDir：把预生成的 profile 模板复制进任务目录（性能原型，
 *     默认关闭；不引入常驻 LibreOffice）。
 *
 * 引擎二进制不随 Git 提交：probe() 通过显式路径/环境变量定位离线包，
 * 找不到时返回 available:false 并给出明确原因。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { pathToFileURL } = require('url');
const { previewError, remainingMs } = require('./engine');
const {
  runProcess,
  isPidAlive,
  startTreeRssSampler,
  snapshotSofficePids,
  lowerPriority,
  RSS_SAMPLE_INTERVAL_MS,
} = require('./process-tree');
const pdfPages = require('./pdf-pages');
const fontsManifest = require('./fonts.manifest.json');

const ENGINE_NAME = 'libreoffice';
const DEFAULT_TIMEOUT_MS = 60000;
const DEFAULT_WORK_ROOT = path.join(os.tmpdir(), 'bluebird-office-preview');
const REPO_ROOT = path.join(__dirname, '..', '..', '..');
const VERSION_PROBE_TIMEOUT_MS = 20000;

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
      if (fs.existsSync(path.join(full, QUARANTINE_MARKER)) ||
          [...quarantine].some(job => job.dir === path.resolve(full))) continue;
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

// Shared across engine/runner instances in this Node process. Never retry killing
// a stored PID (it might have been reused). Recheck on demand, without polling.
const quarantine = new Set();
const QUARANTINE_MARKER = '.unconfirmed-exit';

function assertHealthy() {
  for (const job of quarantine) {
    let exited = false;
    try {
      exited = job.pids.length > 0 && job.pids.every(pid =>
        Number.isSafeInteger(pid) && pid > 0 && job.alive(pid) === false);
    } catch (_) {
      // Unknown liveness must not permit another conversion.
    }
    if (!exited) throw previewError('office_preview_engine_unhealthy', '上次转换进程尚未确认退出');
    if (job.dir) {
      try {
        fs.rmSync(job.dir, { recursive: true, force: true });
      } catch (_) {
        throw previewError('office_preview_engine_unhealthy', '上次转换目录尚未释放');
      }
    }
    quarantine.delete(job);
  }
}

function createLibreOfficeEngine(options = {}) {
  function checkTermination(result, dir = null) {
    if (!result.killFailed) return;
    const kill = result.kill || {};
    const pids = kill.remaining || [];
    quarantine.add({ dir: dir && path.resolve(dir), pids, alive: options.isAlive || isPidAlive });
    if (dir) {
      try {
        fs.writeFileSync(path.join(dir, QUARANTINE_MARKER), JSON.stringify(pids));
      } catch (_) {
        // The in-memory guard still protects this directory.
      }
    }
    throw previewError('office_preview_kill_failed', '转换进程终止失败，可能仍有残留进程', {
      reason: result.timedOut ? 'timeout' : result.cancelled ? 'cancelled' : 'unknown',
      remainingPids: pids,
      taskkill: kill.taskkill || null,
      cleaned: false,
    });
  }

  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  const workRoot = options.workRoot || DEFAULT_WORK_ROOT;
  const substitutions = Array.isArray(options.substitutions)
    ? options.substitutions
    : fontsManifest.substitutions;
  // 仅测试注入：默认使用真实 runProcess。
  const spawnProcess = typeof options.spawnProcess === 'function' ? options.spawnProcess : runProcess;
  const profileTemplateDir = options.profileTemplateDir || null;
  let versionCache = options.version || null;

  function resolvePaths() {
    const sofficePath = resolveSoffice(options);
    const fontsDir = resolveFontsDir(sofficePath, options);
    return { sofficePath, fontsDir };
  }

  async function probe({ deadlineAt = null, signal = null } = {}) {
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
    const budget =
      Number.isFinite(deadlineAt) && deadlineAt - Date.now() < VERSION_PROBE_TIMEOUT_MS
        ? Math.max(1, deadlineAt - Date.now())
        : VERSION_PROBE_TIMEOUT_MS;
    assertHealthy();
    const result = await spawnProcess(sofficePath, ['--version'], {
      timeoutMs: budget,
      deadlineAt,
      signal,
      env: { ...process.env, SAL_FONTPATH: fontsDir || '' },
    });
    checkTermination(result);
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
    versionCache = match[1];
    return {
      available: true,
      engine: ENGINE_NAME,
      version: match[1],
      path: sofficePath,
      fonts,
    };
  }

  async function ensureVersion({ deadlineAt, signal }) {
    if (versionCache) return versionCache;
    if (remainingMs(deadlineAt) <= 0) {
      throw previewError('office_preview_timeout', '预览排版预算已耗尽', {
        phase: 'version_probe',
        deadlineAt,
      });
    }
    const info = await probe({ deadlineAt, signal });
    if (!info.available) {
      if (info.reason === 'office_preview_timeout' || remainingMs(deadlineAt) <= 0) {
        throw previewError('office_preview_timeout', '预览排版预算已耗尽', {
          phase: 'version_probe',
          deadlineAt,
        });
      }
      throw previewError('office_preview_engine_missing', '排版引擎不可用', { reason: info.reason });
    }
    return info.version;
  }

  async function layout(
    bytes,
    { signal = null, timeoutMs: budget = timeoutMs, deadlineAt = null, workRoot: root } = {}
  ) {
    const { sofficePath, fontsDir } = resolvePaths();
    if (!sofficePath) {
      throw previewError('office_preview_engine_missing', '未找到离线排版引擎（LibreOffice headless）');
    }
    if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
      throw previewError('office_preview_layout_failed', '输入字节为空');
    }
    const startedAt = Date.now();
    // 绝对截止时间：调用方给的 deadlineAt 优先；否则由本次预算换算。
    const deadline = Number.isFinite(deadlineAt)
      ? deadlineAt
      : startedAt + Math.max(1, Number.isFinite(budget) ? budget : timeoutMs);
    const checkBudget = phase => {
      if (remainingMs(deadline) <= 0) {
        throw previewError('office_preview_timeout', '预览排版预算已耗尽', {
          phase,
          deadlineAt: deadline,
        });
      }
    };
    assertHealthy();
    checkBudget('before_version_probe');
    const engineVersion = await ensureVersion({ deadlineAt: deadline, signal });
    checkBudget('before_spawn');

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

    // 性能原型：预生成 profile 模板复制（默认关闭）。模板只含用户配置，
    // 复制后仍写入当前字体替换表，保持与随包字体清单一致。
    let profileTemplateUsed = false;
    if (profileTemplateDir && fs.existsSync(profileTemplateDir)) {
      try {
        fs.cpSync(profileTemplateDir, profileDir, { recursive: true, force: true });
        profileTemplateUsed = true;
      } catch (_) {
        profileTemplateUsed = false;
      }
    }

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

    let sampler = null;
    // 采样前先记录已存在的 soffice 进程，避免把别的实例/残留算进本次转换。
    const existingPids = await snapshotSofficePids().catch(() => new Set());
    try {
      assertHealthy();
    } catch (error) {
      await removeDirWithRetry(jobDir);
      throw error;
    }
    const layoutStarted = Date.now();
    const result = await spawnProcess(sofficePath, args, {
      // 绝对截止时间贯穿启动与转换；不设下限（预算不足就立即超时）。
      deadlineAt: deadline,
      signal,
      env,
      onSpawn: pid => {
        lowerPriority(pid);
        // 诊断开关：BLUEBIRD_OFFICE_PREVIEW_NO_RSS=1 时不采样（仅用于 A/B 对比）。
        if (String(process.env.BLUEBIRD_OFFICE_PREVIEW_NO_RSS || '') !== '1') {
          sampler = startTreeRssSampler(pid, {
            intervalMs: Math.max(500, RSS_SAMPLE_INTERVAL_MS),
            excludePids: existingPids,
          });
        }
      },
    });
    if (result.killFailed) {
      try {
        checkTermination(result, jobDir);
      } finally {
        if (sampler) await sampler.stop();
      }
    }
    const rss = sampler
      ? await sampler.stop()
      : {
          peakKb: 0,
          peakSumKb: 0,
          samples: 0,
          peakProcessCount: 0,
          pids: [],
          intervalMs: RSS_SAMPLE_INTERVAL_MS,
        };
    const layoutMs = Date.now() - layoutStarted;

    const fail = async (code, message, details = {}) => {
      const cleaned = await removeDirWithRetry(jobDir);
      throw previewError(code, message, {
        ...details,
        layoutMs,
        rssPeakKb: rss.peakKb,
        rss,
        cleaned,
      });
    };

    if (result.expiredBeforeStart) {
      await fail('office_preview_timeout', '预览排版预算已耗尽', { phase: 'before_spawn' });
    }
    if (result.cancelled) {
      await fail('office_preview_cancelled', '预览排版已取消', {
        kill: result.kill ? { pids: result.kill.pids, taskkill: result.kill.taskkill } : null,
      });
    }
    if (result.timedOut) {
      await fail('office_preview_timeout', '预览排版超时', {
        deadlineAt: deadline,
        kill: result.kill ? { pids: result.kill.pids, taskkill: result.kill.taskkill } : null,
      });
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
        rss: {
          peakKb: rss.peakKb,
          peakSumKb: rss.peakSumKb === undefined ? rss.peakKb : rss.peakSumKb,
          samples: rss.samples,
          peakProcessCount: rss.peakProcessCount,
          intervalMs: rss.intervalMs,
          pids: rss.pids,
        },
        profileTemplate: profileTemplateUsed ? 'used' : 'none',
        deadlineAt: deadline,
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
    assertHealthy,
    probe,
    layout,
    renderPage,
    extractPageText,
    dispose,
    options: { timeoutMs, workRoot, profileTemplateDir },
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
