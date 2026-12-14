/* global module, Buffer, process, setInterval, clearInterval */
/**
 * 阶段 6B+1：外部转换进程的生命周期管理。
 *
 * 约束（任务书 §4.5）：
 *   - 超时、取消、异常退出都要终止**整个进程树**（soffice.com → soffice.bin），
 *     而不只是让 Promise 先返回；
 *   - 等进程真正退出后再清理临时目录与释放槽位；
 *   - 记录耗时与进程树 RSS 采样（用于性能表，不用 JS 堆上限冒充实际内存）。
 */
const { spawn } = require('child_process');

function isWindows() {
  return process.platform === 'win32';
}

/**
 * 运行外部进程，超时/取消时杀掉进程树。
 * 返回 { code, signal, stdout, stderr, timedOut, cancelled, spawnError, durationMs }。
 * 不因非零退出码 reject：由调用方按业务语义判定。
 */
function runProcess(
  command,
  args,
  {
    cwd = undefined,
    env = undefined,
    timeoutMs = 20000,
    signal = null,
    maxOutput = 64 * 1024,
    onSpawn = null,
  } = {}
) {
  return new Promise(resolve => {
    const started = Date.now();
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        // POSIX 下单独成组，便于 kill(-pid) 终止整棵树。
        detached: !isWindows(),
      });
    } catch (error) {
      resolve({
        code: null,
        signal: null,
        stdout: '',
        stderr: String((error && error.message) || error),
        timedOut: false,
        cancelled: false,
        spawnError: (error && error.code) || 'spawn_failed',
        durationMs: Date.now() - started,
      });
      return;
    }

    if (typeof onSpawn === 'function' && child.pid) {
      try {
        onSpawn(child.pid);
      } catch (_) {
        /* 回调失败不影响转换 */
      }
    }

    let settled = false;
    let timedOut = false;
    let cancelled = false;
    let stdout = '';
    let stderr = '';
    let timer = null;

    const append = (current, chunk) =>
      (current + chunk.toString('utf8')).slice(-maxOutput);

    const killTree = () => {
      if (!child || !child.pid) return;
      if (isWindows()) {
        try {
          spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
          });
        } catch (_) {
          /* 进程可能已退出 */
        }
      } else {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch (_) {
          try {
            child.kill('SIGKILL');
          } catch (_) {
            /* ignore */
          }
        }
      }
    };

    const finish = result => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve({
        ...result,
        pid: child && child.pid ? child.pid : null,
        timedOut,
        cancelled,
        durationMs: Date.now() - started,
      });
    };

    const onAbort = () => {
      cancelled = true;
      killTree();
    };

    if (signal) {
      if (signal.aborted) {
        cancelled = true;
        killTree();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }
    timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, Math.max(1, timeoutMs));
    if (typeof timer.unref === 'function') timer.unref();

    if (child.stdout) child.stdout.on('data', chunk => (stdout = append(stdout, chunk)));
    if (child.stderr) child.stderr.on('data', chunk => (stderr = append(stderr, chunk)));
    child.on('error', error => {
      finish({
        code: null,
        signal: null,
        stdout,
        stderr: stderr || String((error && error.message) || error),
        spawnError: (error && error.code) || 'spawn_failed',
      });
    });
    // close 在 stdio 全部关闭后触发：此时进程已退出、文件句柄已释放。
    child.on('close', (code, sig) => {
      finish({ code, signal: sig, stdout, stderr });
    });
  });
}

/**
 * 采样 LibreOffice 进程树的 RSS（KB）。
 * Windows 用 tasklist 汇总 soffice.bin/soffice.exe 的工作集；POSIX 用 ps。
 * 说明：这是"机器上所有 soffice 进程"的合计；在隔离评测机（无其他 LO 实例）上
 * 即本次转换的进程树。生产 6B+2 需要按 rootPid 过滤，此处先记录口径。
 */
function sampleSofficeRssKb() {
  if (isWindows()) {
    const result = spawn('tasklist', ['/FI', 'IMAGENAME eq soffice.bin', '/FO', 'CSV', '/NH'], {
      windowsHide: true,
    });
    let out = '';
    result.stdout.on('data', chunk => (out += chunk.toString('utf8')));
    return new Promise(resolve => {
      result.on('close', () => {
        let total = 0;
        for (const line of out.split(/\r?\n/)) {
          const cols = line.split('","');
          if (cols.length < 5) continue;
          const mem = Number(String(cols[4]).replace(/[^0-9]/g, ''));
          if (Number.isFinite(mem)) total += mem;
        }
        resolve(total);
      });
      result.on('error', () => resolve(0));
    });
  }
  const ps = spawn('ps', ['-eo', 'rss,comm']);
  let out = '';
  ps.stdout.on('data', chunk => (out += chunk.toString('utf8')));
  return new Promise(resolve => {
    ps.on('close', () => {
      let total = 0;
      for (const line of out.split(/\r?\n/)) {
        if (/soffice/i.test(line)) {
          const kb = Number(line.trim().split(/\s+/)[0]);
          if (Number.isFinite(kb)) total += kb;
        }
      }
      resolve(total);
    });
    ps.on('error', () => resolve(0));
  });
}

/**
 * 采样一次进程树 RSS 峰值：在 [from, to] 之间每 intervalMs 采一次，取最大值。
 */
function startRssSampler({ intervalMs = 250 } = {}) {
  let peakKb = 0;
  let samples = 0;
  let active = true;
  const tick = async () => {
    if (!active) return;
    try {
      const kb = await sampleSofficeRssKb();
      if (kb > peakKb) peakKb = kb;
      samples += 1;
    } catch (_) {
      /* 采样失败不影响转换 */
    }
  };
  const timer = setInterval(tick, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
  tick();
  return {
    async stop() {
      active = false;
      clearInterval(timer);
      await tick();
      return { peakKb, samples };
    },
  };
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
  isWindows,
  runProcess,
  sampleSofficeRssKb,
  startRssSampler,
  lowerPriority,
};
