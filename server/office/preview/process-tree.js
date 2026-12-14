/* global module, Buffer, process, setInterval, clearInterval */
/**
 * 阶段 6B+1：外部转换进程的生命周期管理（验收 P1-1 / P2-1 修订）。
 *
 * 约束（任务书 §4.5）：
 *   - 超时、取消、异常退出都要终止**整个进程树**（soffice.com → soffice.bin 及其子进程）；
 *   - 终止必须**确认**：taskkill 同步等待结果、检查退出码与错误，轮询到进程树全部
 *     消失（或超时）后 runProcess 才 resolve —— 槽位因此只会在真正退出后释放；
 *   - 预算用**绝对截止时间**（deadlineAt）贯穿：排队、版本探测、启动、转换共用；
 *     预算耗尽立即返回，不再启动新进程（不把 1 秒以下预算放大到 1 秒）；
 *   - 内存按本次转换的根 PID + 子进程树采样，而不是机器上所有同名进程。
 */
const { spawn, execFile } = require('child_process');

const DEFAULT_KILL_TIMEOUT_MS = 5000;
const RSS_SAMPLE_INTERVAL_MS = 250;
const KILL_POLL_MS = 60;

function isWindows() {
  return process.platform === 'win32';
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return Boolean(error && error.code === 'EPERM');
  }
}

/**
 * tasklist 回退：只给 PID/名称/内存，没有父子关系（ppid 记 0）。
 * 用于 PowerShell/CIM 不可用的环境；采样器会退化为"根 PID + 新出现的同名子进程"。
 */
function listProcessesViaTasklist({ timeoutMs = 4000 } = {}) {
  return new Promise(resolve => {
    execFile(
      'tasklist',
      ['/FO', 'CSV', '/NH'],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
      (error, stdout) => {
        if (error) {
          resolve([]);
          return;
        }
        const rows = [];
        for (const line of String(stdout).split(/\r?\n/)) {
          const cols = line.split('","');
          if (cols.length < 5) continue;
          const name = String(cols[0]).replace(/^"/, '').toLowerCase();
          const pid = Number(String(cols[1]).replace(/[^0-9]/g, ''));
          const rssKb = Number(String(cols[4]).replace(/[^0-9]/g, ''));
          if (Number.isInteger(pid) && Number.isFinite(rssKb)) {
            rows.push({ pid, ppid: 0, rssKb, peakKb: rssKb, name });
          }
        }
        resolve(rows);
      }
    );
  });
}

/**
 * 列出全部进程 [{ pid, ppid, rssKb, peakKb }]。Windows 用 CIM，POSIX 用 ps。
 * Windows 上额外返回 PeakWorkingSetSize（单进程峰值工作集），用于补充采样间隔
 * 可能漏掉的瞬时峰值；POSIX 无对应字段时 peakKb = rssKb。
 * CIM 查询失败/为空时回退到 tasklist（无父子关系，ppid=0，带 name）。
 */
let cimState = 'unknown';

function listProcesses({ timeoutMs = 4000 } = {}) {
  return new Promise(resolve => {
    if (isWindows()) {
      if (cimState === 'fallback') {
        listProcessesViaTasklist({ timeoutMs }).then(resolve);
        return;
      }
      const script =
        'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId),$($_.ParentProcessId),$($_.WorkingSetSize),$($_.PeakWorkingSetSize)" }';
      execFile(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', script],
        { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 },
        (error, stdout) => {
          if (error) {
            cimState = 'fallback';
            listProcessesViaTasklist({ timeoutMs }).then(resolve);
            return;
          }
          const rows = [];
          for (const line of String(stdout).split(/\r?\n/)) {
            const parts = line.trim().split(',');
            if (parts.length < 4) continue;
            const pid = Number(parts[0]);
            const ppid = Number(parts[1]);
            const rssKb = Math.round(Number(parts[2]) / 1024);
            const peakKb = Math.round(Number(parts[3]) / 1024);
            if (Number.isInteger(pid) && Number.isInteger(ppid) && Number.isFinite(rssKb)) {
              rows.push({ pid, ppid, rssKb, peakKb: Number.isFinite(peakKb) ? peakKb : rssKb });
            }
          }
          if (rows.length === 0) {
            cimState = 'fallback';
            listProcessesViaTasklist({ timeoutMs }).then(resolve);
            return;
          }
          cimState = 'ok';
          resolve(rows);
        }
      );
      return;
    }
    execFile('ps', ['-eo', 'pid=,ppid=,rss='], { timeout: timeoutMs }, (error, stdout) => {
      if (error) {
        resolve([]);
        return;
      }
      const rows = [];
      for (const line of String(stdout).split(/\r?\n/)) {
        const parts = line.trim().split(/\s+/);
        if (parts.length < 3) continue;
        const pid = Number(parts[0]);
        const ppid = Number(parts[1]);
        const rssKb = Number(parts[2]);
        if (Number.isInteger(pid) && Number.isInteger(ppid) && Number.isFinite(rssKb)) {
          rows.push({ pid, ppid, rssKb, peakKb: rssKb });
        }
      }
      resolve(rows);
    });
  });
}

/** 从进程快照里收集 rootPid 及其全部后代 PID。 */
function collectTree(processes, rootPid) {
  const tree = new Set([rootPid]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const item of processes) {
      if (!tree.has(item.pid) && tree.has(item.ppid)) {
        tree.add(item.pid);
        changed = true;
      }
    }
  }
  return tree;
}

function spawnAndWait(command, args, timeoutMs) {
  return new Promise(resolve => {
    let child;
    try {
      child = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ code: null, stdout: '', stderr: String(error.message || error), error: 'spawn_failed' });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        child.kill('SIGKILL');
      } catch (_) {
        /* ignore */
      }
      resolve({ code: null, stdout, stderr, error: 'timeout' });
    }, Math.max(1000, timeoutMs));
    if (typeof timer.unref === 'function') timer.unref();
    child.stdout.on('data', chunk => (stdout += chunk.toString('utf8')));
    child.stderr.on('data', chunk => (stderr += chunk.toString('utf8')));
    child.on('error', error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr, error: error.code || 'spawn_error' });
    });
    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr, error: null });
    });
  });
}

/**
 * 终止整棵进程树并**确认退出**。
 * 返回 { ok, pids, remaining, taskkill }；ok=false 表示超时后仍有进程存活。
 * deps 仅用于测试注入（listProcesses / isAlive / spawnAndWait）。
 */
async function killProcessTree(pid, options = {}) {
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_KILL_TIMEOUT_MS;
  const deps = options.deps || {};
  const list = deps.listProcesses || listProcesses;
  const alive = deps.isAlive || isPidAlive;
  const runTaskkill = deps.spawnAndWait || spawnAndWait;

  if (!Number.isInteger(pid) || pid <= 0) {
    return { ok: true, pids: [], remaining: [], taskkill: null };
  }

  // 先快照进程树：taskkill /T 依赖父子关系，根进程先退出后关系会断。
  const snapshot = await list().catch(() => []);
  const tree = collectTree(snapshot, pid);
  const pids = Array.from(tree);

  let taskkill = null;
  if (isWindows()) {
    taskkill = await runTaskkill(
      'taskkill',
      ['/PID', String(pid), '/T', '/F'],
      Math.min(8000, Math.max(2000, timeoutMs))
    );
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch (_) {
      try {
        process.kill(pid, 'SIGKILL');
      } catch (_) {
        /* 已退出 */
      }
    }
  }

  const deadline = Date.now() + timeoutMs;
  let remaining = pids.filter(alive);
  while (remaining.length > 0 && Date.now() < deadline) {
    await sleep(KILL_POLL_MS);
    remaining = remaining.filter(alive);
  }
  return {
    ok: remaining.length === 0,
    pids,
    remaining,
    taskkill: taskkill
      ? {
          code: taskkill.code,
          error: taskkill.error || null,
          stderr: String(taskkill.stderr || '').slice(0, 200),
        }
      : null,
  };
}

/**
 * 运行外部进程；超时/取消时终止进程树并等其退出后再 resolve。
 * 返回 { code, signal, pid, stdout, stderr, timedOut, cancelled, killFailed, kill,
 *        spawnError, expiredBeforeStart, durationMs }。不因非零退出码 reject。
 */
function runProcess(command, args, options = {}) {
  const {
    cwd = undefined,
    env = undefined,
    timeoutMs = null,
    deadlineAt = null,
    signal = null,
    maxOutput = 64 * 1024,
    onSpawn = null,
    killTimeoutMs = DEFAULT_KILL_TIMEOUT_MS,
    deps = {},
  } = options;

  const startedAt = Date.now();
  // 给了 deadlineAt 就以它为准（未显式给 timeoutMs 时不套 20s 默认值，避免压缩预算）。
  const limit = Number.isFinite(timeoutMs)
    ? timeoutMs
    : Number.isFinite(deadlineAt)
      ? Number.POSITIVE_INFINITY
      : 20000;
  const budget = Math.min(
    limit,
    Number.isFinite(deadlineAt) ? deadlineAt - startedAt : Number.POSITIVE_INFINITY
  );
  // 预算已耗尽：立即失败，不启动新进程。
  if (budget <= 0) {
    return Promise.resolve({
      code: null,
      signal: null,
      pid: null,
      stdout: '',
      stderr: '',
      timedOut: true,
      cancelled: false,
      killFailed: false,
      kill: null,
      spawnError: null,
      expiredBeforeStart: true,
      durationMs: 0,
    });
  }

  const killTree = deps.killProcessTree || killProcessTree;
  return new Promise(resolve => {
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: !isWindows(),
      });
    } catch (error) {
      resolve({
        code: null,
        signal: null,
        pid: null,
        stdout: '',
        stderr: String((error && error.message) || error),
        timedOut: false,
        cancelled: false,
        killFailed: false,
        kill: null,
        spawnError: (error && error.code) || 'spawn_failed',
        expiredBeforeStart: false,
        durationMs: Date.now() - startedAt,
      });
      return;
    }

    const pid = child.pid || null;
    let settled = false;
    let closed = false;
    let closeCode = null;
    let closeSignal = null;
    let timedOut = false;
    let cancelled = false;
    let stdout = '';
    let stderr = '';
    let timer = null;
    let killPromise = null;

    if (typeof onSpawn === 'function' && pid) {
      try {
        onSpawn(pid);
      } catch (_) {
        /* 回调失败不影响转换 */
      }
    }

    const append = (current, chunk) => (current + chunk.toString('utf8')).slice(-maxOutput);

    const finish = async () => {
      if (settled || !closed) return;
      let kill = null;
      let killFailed = false;
      if (killPromise) {
        try {
          kill = await killPromise;
          killFailed = kill.ok !== true;
        } catch (error) {
          killFailed = true;
          kill = { ok: false, error: String((error && error.message) || error) };
        }
      }
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve({
        code: closeCode,
        signal: closeSignal,
        pid,
        stdout,
        stderr,
        timedOut,
        cancelled,
        killFailed,
        kill,
        spawnError: null,
        expiredBeforeStart: false,
        durationMs: Date.now() - startedAt,
      });
    };

    const startKill = () => {
      if (killPromise || !pid) return;
      killPromise = killTree(pid, { timeoutMs: killTimeoutMs, deps }).catch(error => ({
        ok: false,
        pids: [],
        remaining: [],
        error: String((error && error.message) || error),
      }));
      // 终止失败时 close 可能永远不来：等待确认后强制收口，避免调用方永久挂起。
      killPromise.then(result => {
        if (result && result.ok) return;
        setTimeout(() => {
          if (closed) return;
          closed = true;
          finish();
        }, 300);
      });
    };

    const onAbort = () => {
      cancelled = true;
      startKill();
    };

    if (signal) {
      if (signal.aborted) {
        cancelled = true;
        startKill();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }
    timer = setTimeout(() => {
      timedOut = true;
      startKill();
    }, Math.max(1, budget));
    if (typeof timer.unref === 'function') timer.unref();

    if (child.stdout) child.stdout.on('data', chunk => (stdout = append(stdout, chunk)));
    if (child.stderr) child.stderr.on('data', chunk => (stderr = append(stderr, chunk)));
    child.on('error', error => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve({
        code: null,
        signal: null,
        pid,
        stdout,
        stderr: stderr || String((error && error.message) || error),
        timedOut,
        cancelled,
        killFailed: false,
        kill: null,
        spawnError: (error && error.code) || 'spawn_failed',
        expiredBeforeStart: false,
        durationMs: Date.now() - startedAt,
      });
    });
    child.on('close', (code, sig) => {
      closed = true;
      closeCode = code;
      closeSignal = sig;
      finish();
    });
  });
}

/**
 * 轻量采样：只查询 LibreOffice 相关进程（tasklist 服务端过滤，约 250ms/次）。
 * 用于转换期间的周期采样；父子关系由"根 PID + 转换前不存在的同名进程"确定。
 */
function listSofficeProcesses({ timeoutMs = 3000 } = {}) {
  if (!isWindows()) return listProcesses({ timeoutMs });
  return new Promise(resolve => {
    execFile(
      'tasklist',
      ['/FI', 'IMAGENAME eq soffice.bin', '/FO', 'CSV', '/NH'],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        if (error) {
          resolve([]);
          return;
        }
        const rows = [];
        for (const line of String(stdout).split(/\r?\n/)) {
          const cols = line.split('","');
          if (cols.length < 5) continue;
          const pid = Number(String(cols[1]).replace(/[^0-9]/g, ''));
          const rssKb = Number(String(cols[4]).replace(/[^0-9]/g, ''));
          if (Number.isInteger(pid) && Number.isFinite(rssKb)) {
            rows.push({ pid, ppid: 0, rssKb, peakKb: rssKb, name: 'soffice.bin' });
          }
        }
        resolve(rows);
      }
    );
  });
}

/** 转换前已存在的 soffice 进程 PID（用于排除其他实例/残留进程）。 */
async function snapshotSofficePids() {
  if (!isWindows()) return new Set();
  const rows = await listSofficeProcesses().catch(() => []);
  return new Set(rows.map(item => item.pid));
}

/**
 * 按根 PID 采样进程树 RSS（KB），带"已见 PID"集合：即使启动器先退出，
 * 只要子进程还活着，仍能被继续统计。采样间隔 750ms（可配置）。
 * Windows 采样走轻量 tasklist 过滤；POSIX 走 ps 父子树。
 * excludePids：转换开始前就存在的同名进程（不算本次转换）。
 */
function startTreeRssSampler(
  rootPid,
  { intervalMs = 750, deps = {}, names = ['soffice'], excludePids = null } = {}
) {
  const list = deps.listProcesses || (isWindows() ? listSofficeProcesses : listProcesses);
  const alive = deps.isAlive || isPidAlive;
  const known = new Set(Number.isInteger(rootPid) && rootPid > 0 ? [rootPid] : []);
  const foreign = new Set(excludePids ? Array.from(excludePids) : []);
  let baselineTaken = Boolean(excludePids);
  let peakKb = 0;
  let peakSumKb = 0;
  let samples = 0;
  let peakProcessCount = 0;
  let stopped = false;
  let inFlight = false;

  const sampleOnce = async () => {
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      const processes = await list();
      if (processes.length === 0) return;
      const flat = processes.every(item => item.ppid === 0) && processes.some(item => item.name);
      if (flat) {
        // 没有父子关系（tasklist 回退）：根 PID + 新出现的同名进程，排除采样开始前就存在的同名进程。
        const matches = processes.filter(
          item => typeof item.name === 'string' && names.some(name => item.name.startsWith(name))
        );
        if (!baselineTaken) {
          baselineTaken = true;
          for (const item of matches) {
            if (item.pid !== rootPid) foreign.add(item.pid);
          }
        }
        for (const item of matches) {
          if (!foreign.has(item.pid)) known.add(item.pid);
        }
      } else {
        let changed = true;
        while (changed) {
          changed = false;
          for (const item of processes) {
            if (!known.has(item.pid) && known.has(item.ppid)) {
              known.add(item.pid);
              changed = true;
            }
          }
        }
      }
      const byPid = new Map(processes.map(item => [item.pid, item]));
      let total = 0;
      let count = 0;
      let peakSum = 0;
      for (const pid of Array.from(known)) {
        const item = byPid.get(pid);
        if (item) {
          total += item.rssKb;
          peakSum += item.peakKb || item.rssKb;
          count += 1;
        } else if (!alive(pid)) {
          known.delete(pid);
        }
      }
      if (total > peakKb) peakKb = total;
      if (peakSum > peakSumKb) peakSumKb = peakSum;
      if (count > peakProcessCount) peakProcessCount = count;
      samples += 1;
    } catch (_) {
      /* 采样失败不影响转换 */
    } finally {
      inFlight = false;
    }
  };

  // 采样间隔 250ms；上一次查询未返回时跳过本轮，避免命令堆叠拖慢转换。
  const timer = setInterval(sampleOnce, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  sampleOnce();

  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      // 等最后一次在途采样结束，再补一次收尾采样。
      const deadline = Date.now() + 1500;
      while (inFlight && Date.now() < deadline) await sleep(30);
      stopped = false;
      await sampleOnce();
      stopped = true;
      return {
        peakKb,
        peakSumKb,
        samples,
        peakProcessCount,
        pids: Array.from(known),
        intervalMs,
      };
    },
  };
}

/** 一次性采样：当前根进程树 RSS（KB）。 */
async function sampleProcessTreeRssKb(rootPid) {
  const processes = await listProcesses().catch(() => []);
  const tree = collectTree(processes, rootPid);
  let total = 0;
  for (const item of processes) {
    if (tree.has(item.pid)) total += item.rssKb;
  }
  return { rssKb: total, processCount: tree.size };
}

/** 尽力把子进程调到低于正常的优先级（失败不影响转换）。 */
function lowerPriority(pid) {
  if (!pid || !isWindows()) return;
  try {
    spawn(
      'powershell',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `(Get-Process -Id ${Number(pid)} -ErrorAction SilentlyContinue).PriorityClass='BelowNormal'`,
      ],
      { windowsHide: true, stdio: 'ignore' }
    );
  } catch (_) {
    /* 忽略 */
  }
}

module.exports = {
  DEFAULT_KILL_TIMEOUT_MS,
  RSS_SAMPLE_INTERVAL_MS,
  isWindows,
  sleep,
  isPidAlive,
  listProcesses,
  listProcessesViaTasklist,
  listSofficeProcesses,
  snapshotSofficePids,
  collectTree,
  killProcessTree,
  runProcess,
  startTreeRssSampler,
  sampleProcessTreeRssKb,
  lowerPriority,
};
