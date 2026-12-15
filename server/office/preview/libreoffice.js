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

const QUARANTINE_MARKER = '.unconfirmed-exit';
const ROOT_QUARANTINE_VERSION = 1;
// Shared across engine/runner instances in this Node process. Never retry killing
// a stored PID (it might have been reused). Recheck on demand, without polling.
const quarantine = new Set();

function rootQuarantinePath(workRoot) {
  return path.join(workRoot, QUARANTINE_MARKER);
}

function isWithin(root, target) {
  try {
    const rel = path.relative(path.resolve(root), path.resolve(target));
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  } catch (_) {
    return false;
  }
}

function readRootQuarantine(workRoot) {
  const file = rootQuarantinePath(workRoot);
  if (!fs.existsSync(file)) return { present: false, corrupt: false, entries: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      parsed.version !== ROOT_QUARANTINE_VERSION ||
      !Array.isArray(parsed.entries)
    ) {
      return { present: true, corrupt: true, entries: [] };
    }
    return { present: true, corrupt: false, entries: parsed.entries };
  } catch (_) {
    return { present: true, corrupt: true, entries: [] };
  }
}

function persistRootQuarantine(workRoot, entries) {
  const file = rootQuarantinePath(workRoot);
  if (!entries.length) {
    try {
      fs.rmSync(file, { force: true });
    } catch (_) {
      return false;
    }
    return true;
  }
  try {
    const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
    fs.writeFileSync(tmp, JSON.stringify({ version: ROOT_QUARANTINE_VERSION, entries }), 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch (_) {
    return false;
  }
}

/** 把一次终止失败追加进工作根目录标记（重启后仍能发现，不依赖内存）。 */
function writeRootQuarantine(workRoot, entry) {
  try {
    fs.mkdirSync(workRoot, { recursive: true });
    const current = readRootQuarantine(workRoot);
    // 标记损坏时保持原样（fail-closed），不覆盖掉可能的人工线索。
    if (current.present && current.corrupt) return false;
    const dir = entry && entry.dir ? path.resolve(entry.dir) : null;
    const pids = Array.isArray(entry && entry.pids) ? entry.pids.slice() : [];
    const entries = current.entries.filter(item => {
      if (!item || typeof item !== 'object') return false;
      if (dir && item.dir && path.resolve(item.dir) === dir) return false;
      if (!dir && Array.isArray(item.pids) && JSON.stringify(item.pids) === JSON.stringify(pids)) {
        return false;
      }
      return true;
    });
    entries.push({ dir, pids, at: (entry && entry.at) || new Date().toISOString() });
    return persistRootQuarantine(workRoot, entries);
  } catch (_) {
    return false;
  }
}

function removeRootQuarantineEntry(workRoot, dir) {
  try {
    const current = readRootQuarantine(workRoot);
    if (!current.present || current.corrupt) return;
    const target = dir ? path.resolve(dir) : null;
    const entries = current.entries.filter(item => {
      if (!item || typeof item !== 'object') return true;
      if (target && item.dir && path.resolve(item.dir) === target) return false;
      return true;
    });
    persistRootQuarantine(workRoot, entries);
  } catch (_) {
    /* 清理标记失败不覆盖原始错误；下次仍按标记保守处理 */
  }
}

/**
 * 纯检查（不删除任何目录、不杀进程）：工作根目录标记是否可判定为已退出。
 * 只有标记里记录的每个 PID 都被确认不存在（isAlive 返回 false）才算可恢复；
 * 存活、无 PID、PID 非法、存活检查抛错或标记损坏都视为无法确认（fail-closed）。
 */
function inspectRootQuarantine(workRoot, { isAlive = isPidAlive } = {}) {
  const read = readRootQuarantine(workRoot);
  if (!read.present) {
    return { present: false, healthy: true, corrupt: false, entries: [], remainingPids: [], resolved: [] };
  }
  if (read.corrupt || read.entries.length === 0) {
    return {
      present: true,
      healthy: false,
      corrupt: read.corrupt,
      entries: read.entries,
      remainingPids: [],
      resolved: [],
    };
  }
  const remainingPids = [];
  const resolved = [];
  let invalid = false;
  for (const entry of read.entries) {
    if (!entry || typeof entry !== 'object' || !Array.isArray(entry.pids) || entry.pids.length === 0) {
      invalid = true;
      continue;
    }
    if (entry.dir && !isWithin(workRoot, entry.dir)) {
      invalid = true;
      continue;
    }
    let allDead = true;
    for (const pid of entry.pids) {
      if (!Number.isSafeInteger(pid) || pid <= 0) {
        allDead = false;
        break;
      }
      let alive;
      try {
        alive = isAlive(pid);
      } catch (_) {
        alive = null; // 无法确认
      }
      if (alive !== false) {
        allDead = false;
        break;
      }
    }
    if (!allDead) {
      remainingPids.push(...entry.pids.filter(Number.isSafeInteger));
      continue;
    }
    resolved.push(entry);
  }
  return {
    present: true,
    healthy: !invalid && remainingPids.length === 0 && resolved.length === read.entries.length,
    corrupt: false,
    entries: read.entries,
    remainingPids,
    resolved,
  };
}

/**
 * 重启/启动前恢复：确认全部退出才清理记录目录并删除标记；
 * 任一存活或无法确认时返回 unhealthy 且不删除任何目录、不尝试杀旧 PID。
 */
function recoverWorkRoot(workRoot, { isAlive = isPidAlive } = {}) {
  const info = inspectRootQuarantine(workRoot, { isAlive });
  if (!info.present) return { healthy: true, marker: false, cleaned: [], remainingPids: [] };
  if (!info.healthy) {
    return {
      healthy: false,
      marker: true,
      corrupt: info.corrupt,
      cleaned: [],
      remainingPids: info.remainingPids,
    };
  }
  const cleaned = [];
  for (const entry of info.resolved) {
    if (entry.dir) {
      try {
        fs.rmSync(entry.dir, { recursive: true, force: true });
      } catch (_) {
        return {
          healthy: false,
          marker: true,
          corrupt: false,
          cleaned,
          remainingPids: entry.pids.slice(),
          cleanupFailed: true,
        };
      }
    }
    cleaned.push(entry.dir || null);
  }
  try {
    fs.rmSync(rootQuarantinePath(workRoot), { force: true });
  } catch (_) {
    return { healthy: false, marker: true, corrupt: false, cleaned, remainingPids: [] };
  }
  return { healthy: true, marker: false, cleaned, remainingPids: [] };
}

/**
 * 清理上次进程异常退出留下的任务目录（重启残留清理）。
 * 只删 mtime 早于 olderThanMs 的 job-* 目录，避免误删正在进行的转换。
 * 根目录存在 .unconfirmed-exit 标记时一律跳过：是否可清理由 recoverWorkRoot 判定，
 * 不能只看目录年龄。
 */
function sweepStaleJobs(workRoot, { olderThanMs = 10 * 60 * 1000, now = Date.now() } = {}) {
  const removed = [];
  let entries = [];
  try {
    entries = fs.readdirSync(workRoot, { withFileTypes: true });
  } catch (_) {
    return { removed, scanned: 0 };
  }
  if (readRootQuarantine(workRoot).present) {
    return { removed, scanned: entries.length, skippedQuarantine: true };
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

function createLibreOfficeEngine(options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
  const workRoot = options.workRoot || DEFAULT_WORK_ROOT;
  const aliveCheck = options.isAlive || isPidAlive;

  function checkTermination(result, dir = null, markerRoot = null) {
    if (!result.killFailed) return;
    const kill = result.kill || {};
    const pids = Array.isArray(kill.remaining) ? kill.remaining.slice() : [];
    const resolvedDir = dir ? path.resolve(dir) : null;
    quarantine.add({ dir: resolvedDir, pids, alive: aliveCheck });
    if (dir) {
      try {
        fs.writeFileSync(path.join(dir, QUARANTINE_MARKER), JSON.stringify(pids));
      } catch (_) {
        // The in-memory guard still protects this directory.
      }
    }
    // 持久化到工作根目录：进程重启后内存 quarantine 丢失，仍能阻止下一次转换/探测。
    writeRootQuarantine(markerRoot || workRoot, { dir: resolvedDir, pids });
    throw previewError('office_preview_kill_failed', '转换进程终止失败，可能仍有残留进程', {
      reason: result.timedOut ? 'timeout' : result.cancelled ? 'cancelled' : 'unknown',
      remainingPids: pids,
      taskkill: kill.taskkill || null,
      cleaned: false,
    });
  }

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
        removeRootQuarantineEntry(workRoot, job.dir);
      }
      quarantine.delete(job);
    }
    const recovered = recoverWorkRoot(workRoot, { isAlive: aliveCheck });
    if (!recovered.healthy) {
      throw previewError('office_preview_engine_unhealthy', '上次转换进程尚未确认退出', {
        remainingPids: recovered.remainingPids || [],
        reason: recovered.corrupt ? 'marker_corrupt' : 'residual_process',
      });
    }
  }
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
    // 未确认退出的残留进程/标记存在时，连版本探测也不允许启动。
    assertHealthy();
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
    const result = await spawnProcess(sofficePath, ['--version'], {
      timeoutMs: budget,
      deadlineAt,
      signal,
      env: { ...process.env, SAL_FONTPATH: fontsDir || '' },
    });
    checkTermination(result, null, workRoot);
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
    // 残留进程未确认退出时禁止启动转换（在任何路径/预算检查之前）。
    assertHealthy();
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
        checkTermination(result, jobDir, baseRoot);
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

  /**
   * 阶段 6B+2：从私有 PDF 重新打开（不启动 LibreOffice、不写临时目录）。
   * 只接受内部缓存里的已校验 PDF 与元数据；缓存发布独立副本后据此按页渲染/提取文本。
   */
  async function reopenPdf(pdfBuffer, { meta = null } = {}) {
    if (!Buffer.isBuffer(pdfBuffer) || pdfBuffer.length === 0) {
      throw previewError('office_preview_layout_failed', '私有 PDF 为空');
    }
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
      throw previewError('office_preview_layout_failed', '重新打开私有 PDF 缺少元数据');
    }
    let opened;
    try {
      opened = await pdfPages.openPdf(pdfBuffer);
    } catch (error) {
      throw previewError('office_preview_layout_failed', '私有 PDF 无法重新打开', {
        reason: (error && error.code) || 'pdf_open_failed',
      });
    }
    if (
      opened.pageCount !== meta.pageCount ||
      !Array.isArray(meta.pages) ||
      meta.pages.length !== opened.pageCount
    ) {
      await pdfPages.closePdf(opened.doc);
      throw previewError('office_preview_layout_failed', '私有 PDF 与元数据页数不一致', {
        pageCount: opened.pageCount,
        metaPageCount: meta.pageCount,
      });
    }
    return {
      engine: ENGINE_NAME,
      jobDir: null,
      pdfDoc: opened.doc,
      pdfBuffer: Buffer.from(pdfBuffer),
      disposed: false,
      meta: { ...meta, embeddedFonts: opened.fonts },
    };
  }

  async function dispose(handle) {
    if (!handle || handle.disposed) return { removed: true };
    handle.disposed = true;
    await pdfPages.closePdf(handle.pdfDoc);
    handle.pdfDoc = null;
    handle.pdfBuffer = null;
    // 重新打开的缓存句柄没有 jobDir，绝不能删缓存目录。
    const removed = handle.jobDir ? await removeDirWithRetry(handle.jobDir) : true;
    return { removed };
  }

  return {
    name: ENGINE_NAME,
    assertHealthy,
    probe,
    layout,
    renderPage,
    extractPageText,
    reopenPdf,
    dispose,
    options: { timeoutMs, workRoot, profileTemplateDir },
  };
}

module.exports = {
  ENGINE_NAME,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_WORK_ROOT,
  QUARANTINE_MARKER,
  ROOT_QUARANTINE_VERSION,
  resolveSoffice,
  resolveFontsDir,
  fontStatus,
  substitutionXcu,
  removeDirWithRetry,
  rootQuarantinePath,
  readRootQuarantine,
  writeRootQuarantine,
  removeRootQuarantineEntry,
  inspectRootQuarantine,
  recoverWorkRoot,
  sweepStaleJobs,
  createLibreOfficeEngine,
};
