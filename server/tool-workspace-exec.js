/**
 * 工作区命令执行工具：workspace_exec。
 *
 * 硬约束（全部写死在工具层，不靠提示词）：
 * - 默认不注册：必须显式 BLUEBIRD_WORKSPACE_EXEC_ALLOW 才启用；
 * - 无 shell（shell:false），command 必须精确命中白名单可执行名，不接受路径形式；
 * - args 逐项拒绝绝对路径 / `..` / 空字节；cwd 只能是工作区根或其子目录；
 * - 环境变量白名单：删除全部 BLUEBIRD_* / *_KEY / *_TOKEN / DEEPSEEK_API_KEY；
 * - 超时默认 30s、硬顶 90s，超时杀进程树（Windows taskkill /T /F）；
 * - stdout/stderr 各自截断（头 6KB + 尾 2KB）并标 truncated；
 * - 永不自动确认：主聊每次确认，任务侧必须走 workspace.exec 审批。
 * 监控只记命令名、cwd 相对路径、字节数与短码——输出永不进监控或日志。
 *
 * 防循环依赖：与 tool-workspace-ops 同口径——本模块不 require tool-workspace / monitoring
 * （二者在 scc-baseline 冻结的圈内），由运行层 bindWorkspaceExec 注入。
 */
const { spawn } = require('child_process');
const path = require('path');

const EXEC_LIMITS = Object.freeze({
  argsMax: 64,
  argMaxChars: 512,
  timeoutDefaultMs: 30000,
  timeoutMaxMs: 90000,
  outputHeadBytes: 6 * 1024,
  outputTailBytes: 2 * 1024,
  captureMaxBytes: 8 * 1024, // 单管道内存捕获上限（超出即停收并标 truncated）
});

const ENV_ALLOW = Object.freeze([
  'PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'HOME', 'USERPROFILE',
  'APPDATA', 'LOCALAPPDATA', 'LANG', 'TZ',
]);

// 运行层注入的依赖：{ workspace: tool-workspace 模块, recordWorkspaceOp: 监控记录函数 }
let deps = null;

function bindWorkspaceExec(next) {
  if (!next || typeof next !== 'object' || !next.workspace) {
    throw new TypeError('[workspace-exec] bindWorkspaceExec 需要 { workspace, recordWorkspaceOp }');
  }
  deps = next;
}

function ws() {
  if (!deps || !deps.workspace) {
    throw new Error('[workspace-exec] 未注入 tool-workspace 依赖（运行层需先 bindWorkspaceExec）');
  }
  return deps.workspace;
}

function recordOp(payload) {
  if (!deps || typeof deps.recordWorkspaceOp !== 'function') return;
  try {
    deps.recordWorkspaceOp({
      tool: 'workspace_exec',
      path: typeof payload.relPath === 'string' ? payload.relPath.slice(0, 200) : null,
      mode: payload.mode === undefined ? null : payload.mode,
      bytes: payload.bytes === undefined ? null : payload.bytes,
      truncated: payload.truncated === undefined ? null : payload.truncated,
      status: payload.status,
      code: payload.code === undefined ? null : payload.code,
      confirmed: payload.confirmed === undefined ? null : payload.confirmed,
    });
  } catch (_) {
    // 监控失败不影响工具结果
  }
}

function toolError(code, error, summary) {
  return { ok: false, code, error, summary: summary || error };
}

/** 白名单：逗号分隔的可执行名；非法项丢弃并只告警一次。 */
let warnedInvalid = false;
function allowList() {
  const raw = String(process.env.BLUEBIRD_WORKSPACE_EXEC_ALLOW || '').trim();
  if (!raw) return [];
  const items = [];
  for (const item of raw.split(',').map(s => s.trim()).filter(Boolean)) {
    if (/^[a-z0-9._-]{1,32}$/i.test(item)) {
      items.push(item);
    } else if (!warnedInvalid) {
      warnedInvalid = true;
      console.warn(`[workspace-exec] 白名单项被忽略（只接受可执行名，不接受路径）：${item}`);
    }
  }
  return items;
}

function isEnabled() {
  return ws().isEnabled() && allowList().length > 0;
}

function buildChildEnv() {
  const env = { NODE_ENV: 'production' };
  for (const key of ENV_ALLOW) {
    if (typeof process.env[key] === 'string' && process.env[key]) env[key] = process.env[key];
  }
  return env; // 刻意不继承其余变量：防密钥随子进程泄漏
}

function killTree(child) {
  if (!child || child.killed || child.exitCode !== null) return;
  if (process.platform === 'win32' && child.pid) {
    const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    killer.on('error', () => {});
    try {
      child.kill();
    } catch (_) {
      // 兜底：进程可能已退出
    }
    return;
  }
  try {
    child.kill('SIGKILL');
  } catch (_) {
    // 已退出
  }
}

function isDeniedArg(value) {
  return (
    value.includes('\0') ||
    value.length > EXEC_LIMITS.argMaxChars ||
    path.isAbsolute(value) ||
    /^[a-zA-Z]:/.test(value) ||
    /^\\\\/.test(value) ||
    value.split(/[\\/]+/).includes('..')
  );
}

function defaultTimeoutMs() {
  const raw = Number.parseInt(String(process.env.BLUEBIRD_WORKSPACE_EXEC_TIMEOUT_MS || ''), 10);
  return Number.isFinite(raw) && raw > 0 ? raw : EXEC_LIMITS.timeoutDefaultMs;
}

function clampTimeout(value) {
  const requested = Number.isFinite(value) ? Math.floor(value) : defaultTimeoutMs();
  return Math.min(Math.max(requested, 1000), EXEC_LIMITS.timeoutMaxMs);
}

/** Windows 可执行名解析（照抄 tool-mail.js 口径）：node 走 execPath，npm/npx 补 .cmd。 */
function resolveWindowsBin(command, argv) {
  if (command === 'node') return { bin: process.execPath, argv };
  if (process.platform === 'win32' && (command === 'npm' || command === 'npx')) {
    return { bin: `${command}.cmd`, argv };
  }
  return { bin: command, argv };
}

function formatOutput(bucket) {
  const buffer = Buffer.concat(bucket.chunks);
  const text = buffer.toString('utf8');
  if (!bucket.truncated) return { text, truncated: false };
  const head = EXEC_LIMITS.outputHeadBytes;
  const tail = EXEC_LIMITS.outputTailBytes;
  const dropped = Math.max(bucket.bytes - buffer.length, 0);
  // 头 6KB + 尾 2KB，中间标出丢弃字节数；捕获量本身不足时尾巴为空串。
  const tailStart = Math.max(buffer.length - tail, head);
  const headText = buffer.subarray(0, Math.min(head, tailStart)).toString('utf8');
  const tailText = buffer.subarray(tailStart).toString('utf8');
  return {
    text: `${headText}\n…[已截断 ${dropped} 字节]…\n${tailText}`,
    truncated: true,
  };
}

/**
 * 执行子进程并收集输出。
 * 返回 { status: 'exited'|'timeout'|'spawn_failed'|'not_found', exitCode, stdout, stderr, truncated, durationMs }
 */
function runChild({ bin, args, cwd, timeoutMs, extraEnv }) {
  return new Promise(resolve => {
    const startedAt = Date.now();
    const out = { chunks: [], bytes: 0, truncated: false };
    const err = { chunks: [], bytes: 0, truncated: false };
    let settled = false;
    let timer = null;

    const finish = payload => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({
        exitCode: payload.exitCode === undefined ? null : payload.exitCode,
        stdout: formatOutput(out).text,
        stderr: formatOutput(err).text,
        truncated: out.truncated || err.truncated,
        durationMs: Date.now() - startedAt,
        ...payload,
      });
    };

    let child;
    try {
      child = spawn(bin, args, {
        cwd,
        // extraEnv 只用于追加固定变量（如 git 的 GIT_TERMINAL_PROMPT=0），
        // 不能覆盖白名单之外的继承规则。
        env: { ...buildChildEnv(), ...(extraEnv && typeof extraEnv === 'object' ? extraEnv : {}) },
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      finish({ status: 'spawn_failed', error });
      return;
    }

    const collect = (bucket, chunk) => {
      bucket.bytes += chunk.length;
      const already = bucket.bytes - chunk.length;
      if (already >= EXEC_LIMITS.captureMaxBytes) {
        bucket.truncated = true;
        return;
      }
      const room = EXEC_LIMITS.captureMaxBytes - already;
      if (chunk.length > room) {
        bucket.chunks.push(chunk.subarray(0, room));
        bucket.truncated = true;
        return;
      }
      bucket.chunks.push(chunk);
    };

    if (child.stdout) child.stdout.on('data', chunk => collect(out, chunk));
    if (child.stderr) child.stderr.on('data', chunk => collect(err, chunk));

    timer = setTimeout(() => {
      killTree(child);
      finish({ status: 'timeout' });
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    child.on('error', error => {
      if (error && error.code === 'ENOENT') {
        finish({ status: 'not_found', error });
        return;
      }
      finish({ status: 'spawn_failed', error });
    });
    child.on('close', exitCode => finish({ status: 'exited', exitCode }));
  });
}

const workspaceExecDefinition = Object.freeze({
  name: 'workspace_exec',
  description:
    '在工作区目录里执行一条白名单命令（无 shell，参数以数组传递）。' +
    'command 必须是已启用的白名单命令名；args 里不允许绝对路径或 `..`；' +
    'cwd 只能是工作区内目录；超时默认 30 秒、最长 90 秒；输出会被截断。' +
    '该工具为高风险操作，每次执行都需要用户确认。',
  parameters: Object.freeze({
    type: 'object',
    properties: Object.freeze({
      command: Object.freeze({ type: 'string', description: '白名单命令名（必填），如 node / npm' }),
      args: Object.freeze({
        type: 'array',
        items: Object.freeze({ type: 'string' }),
        description: '参数数组（可选），逐项不得含绝对路径或 ..',
      }),
      cwd: Object.freeze({ type: 'string', description: '工作区内相对目录，默认根目录' }),
      timeoutMs: Object.freeze({ type: 'number', description: '超时毫秒，默认 30000，上限 90000' }),
    }),
    required: Object.freeze(['command']),
  }),
  // 必须 > 命令硬超时 90s，保证返回结构化超时而不是 tool_timeout。
  timeoutMs: 120000,
  readOnly: false,
  risk: 'high_risk',
  pendingConfirmation: true,
  // 刻意不声明 autoConfirm：命令执行永不自动确认。

  validate(args) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) return { ok: false, error: '参数必须是 JSON 对象' };
    if (typeof args.command !== 'string' || !args.command.trim()) return { ok: false, error: '缺少必填参数 command' };
    if (!allowList().includes(args.command)) {
      return { ok: false, error: `命令不在白名单内：${args.command}` };
    }
    let argv = [];
    if (args.args !== undefined) {
      if (!Array.isArray(args.args)) return { ok: false, error: 'args 必须是字符串数组' };
      if (args.args.length > EXEC_LIMITS.argsMax) {
        return { ok: false, error: `args 最多 ${EXEC_LIMITS.argsMax} 项` };
      }
      for (const item of args.args) {
        if (typeof item !== 'string') return { ok: false, error: 'args 每一项都必须是字符串' };
        if (isDeniedArg(item)) {
          return { ok: false, error: 'args 里不允许绝对路径、`..`、空字节或超过 512 字符的项' };
        }
      }
      argv = args.args.map(String);
    }
    let cwd = '.';
    if (args.cwd !== undefined) {
      if (typeof args.cwd !== 'string') return { ok: false, error: 'cwd 必须是字符串' };
      if (args.cwd.length > 512) return { ok: false, error: 'cwd 超过 512 字符上限' };
      if (args.cwd.trim()) cwd = args.cwd;
    }
    let timeoutMs;
    if (args.timeoutMs !== undefined) {
      if (typeof args.timeoutMs !== 'number' || !Number.isFinite(args.timeoutMs)) {
        return { ok: false, error: 'timeoutMs 必须是数字' };
      }
      timeoutMs = args.timeoutMs;
    }
    return { ok: true, args: { command: args.command, args: argv, cwd, ...(timeoutMs !== undefined ? { timeoutMs } : {}) } };
  },

  async handler(args, context = {}) {
    if (context && context.workspacePendingFlow === true) {
      return createPendingExecResult(args, context);
    }
    // 任务侧 / 无来源路径由上游闸门拦成 confirmation_required。
    return executeExec(args, { confirmed: false });
  },
});

async function executeExec(args, { confirmed = false } = {}) {
  const w = ws();
  const command = String(args.command || '');
  if (!allowList().includes(command)) {
    return toolError('workspace_exec_not_allowed', `命令不在白名单内：${command}`);
  }
  const argv = Array.isArray(args.args) ? args.args.map(String) : [];
  if (argv.some(isDeniedArg)) {
    return toolError('workspace_exec_arg_denied', '参数里不允许绝对路径、`..` 或空字节');
  }

  const cwdRel = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd : '.';
  let cwdResolved;
  try {
    cwdResolved = w.resolveWithinRoot(cwdRel);
  } catch (error) {
    if (error && typeof error === 'object' && String(error.code || '').startsWith('workspace_')) {
      recordOp({ relPath: cwdRel.slice(0, 200), mode: command, status: 'denied', code: error.code, confirmed });
      return error;
    }
    return toolError('workspace_io_failed', 'cwd 解析失败');
  }
  let cwdStat = null;
  try {
    cwdStat = require('fs').statSync(cwdResolved.absolutePath);
  } catch (_) {
    // 下方统一报 not_a_directory
  }
  if (!cwdStat || !cwdStat.isDirectory()) {
    const result = toolError('workspace_not_a_directory', `cwd 不是工作区目录：${cwdResolved.relativePath}`);
    recordOp({ relPath: cwdResolved.relativePath, mode: command, status: 'failed', code: result.code, confirmed });
    return result;
  }

  const timeoutMs = clampTimeout(args.timeoutMs);
  const { bin, argv: spawnArgs } = resolveWindowsBin(command, argv);
  const outcome = await runChild({ bin, args: spawnArgs, cwd: cwdResolved.absolutePath, timeoutMs });
  const bytes = Buffer.byteLength(outcome.stdout, 'utf8') + Buffer.byteLength(outcome.stderr, 'utf8');

  if (outcome.status === 'timeout') {
    recordOp({ relPath: cwdResolved.relativePath, mode: command, bytes, truncated: outcome.truncated, status: 'failed', code: 'workspace_exec_timeout', confirmed });
    return toolError(
      'workspace_exec_timeout',
      `命令执行超过 ${timeoutMs} 毫秒，已终止进程树`
    );
  }
  if (outcome.status === 'not_found') {
    recordOp({ relPath: cwdResolved.relativePath, mode: command, status: 'failed', code: 'workspace_exec_not_found', confirmed });
    return toolError('workspace_exec_not_found', `找不到可执行文件：${command}`);
  }
  if (outcome.status === 'spawn_failed') {
    recordOp({ relPath: cwdResolved.relativePath, mode: command, status: 'failed', code: 'workspace_exec_failed', confirmed });
    const hint =
      process.platform === 'win32' && /\.cmd$/i.test(bin)
        ? '（Windows 下 .cmd 需要 shell，而本工具禁止 shell；请改用 node 脚本执行）'
        : '';
    return toolError('workspace_exec_failed', `启动命令失败：${(outcome.error && outcome.error.code) || 'spawn_failed'}${hint}`);
  }

  recordOp({
    relPath: cwdResolved.relativePath,
    mode: command,
    bytes,
    truncated: outcome.truncated,
    status: 'success',
    confirmed,
  });
  // 非零退出码不是工具失败：命令跑完了，退出码交给调用方判断。
  return {
    ok: true,
    command,
    cwd: cwdResolved.relativePath,
    exitCode: outcome.exitCode,
    truncated: outcome.truncated,
    stdout: outcome.stdout,
    stderr: outcome.stderr,
    durationMs: outcome.durationMs,
    summary: `已执行 ${command}（退出码 ${outcome.exitCode}${outcome.truncated ? '，输出已截断' : ''}）`,
  };
}

function createPendingExecResult(args, context) {
  const command = String(args.command || '');
  const cwdRel = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd : '.';
  try {
    const w = ws();
    if (!allowList().includes(command)) {
      return toolError('workspace_exec_not_allowed', `命令不在白名单内：${command}`);
    }
    const argv = Array.isArray(args.args) ? args.args.map(String) : [];
    if (argv.some(isDeniedArg)) {
      return toolError('workspace_exec_arg_denied', '参数里不允许绝对路径、`..` 或空字节');
    }
    const precheck = w.resolveWithinRoot(cwdRel);
    const stat = require('fs').statSync(precheck.absolutePath);
    if (!stat.isDirectory()) {
      return toolError('workspace_not_a_directory', `cwd 不是工作区目录：${precheck.relativePath}`);
    }
    const record = require('./workspace-pending').createPendingOp({
      sessionId: context.sessionId,
      userId: context.userId || null,
      op: 'exec',
      payload: { command, args: argv, cwd: cwdRel, timeoutMs: clampTimeout(args.timeoutMs) },
    });
    recordOp({
      relPath: precheck.relativePath,
      mode: command,
      bytes: 0,
      status: 'needs_confirmation',
      code: 'workspace_exec_pending',
    });
    return {
      ok: true,
      pending: true,
      code: 'workspace_exec_pending',
      confirmationId: record.id,
      op: 'exec',
      // mode 复用为命令名：前端展示与监控口径统一。
      path: record.cwd,
      mode: record.command,
      bytes: 0,
      expiresAt: record.expiresAt,
      summary: '已创建待确认命令执行，等用户在聊天里确认后才会启动进程',
    };
  } catch (error) {
    if (error && typeof error === 'object' && String(error.code || '').startsWith('workspace_')) {
      recordOp({ relPath: cwdRel.slice(0, 200), mode: command, status: 'denied', code: error.code });
      return error;
    }
    const result = toolError(
      'workspace_pending_unavailable',
      `确认存储不可用：${(error && error.code) || 'io_error'}`
    );
    recordOp({ relPath: cwdRel.slice(0, 200), mode: command, status: 'failed', code: result.code });
    return result;
  }
}

function executeConfirmedExec(record) {
  return executeExec(
    { command: record.command, args: record.args, cwd: record.cwd, timeoutMs: record.timeoutMs },
    { confirmed: true }
  );
}

module.exports = {
  bindWorkspaceExec,
  EXEC_LIMITS,
  allowList,
  isEnabled,
  buildChildEnv,
  killTree,
  isDeniedArg,
  clampTimeout,
  runChild,
  workspaceExecDefinition,
  executeConfirmedExec,
};
