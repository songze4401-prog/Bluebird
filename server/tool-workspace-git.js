/**
 * 工作区只读 git 工具：workspace_git（子命令 status / log / diff / show）。
 *
 * 硬约束：
 * - 复用命令执行工具的双开关（BLUEBIRD_WORKSPACE_TOOLS + BLUEBIRD_WORKSPACE_EXEC_ALLOW），
 *   未开启时本工具不注册；
 * - 只读：readOnly:true / risk:'read'，不建 pending、不需要确认、任务侧也不开放
 *   （MEMORY_BOT_TOOLS 不含它，只给主聊）；
 * - 子命令白名单 + 参数白名单双重校验，永不传 shell；`-c` / `--config-env` /
 *   `--upload-pack` / `--exec` 这类能改执行面的参数一律拒绝；
 * - ref 只接受 /^[A-Za-z0-9._\-\/]{1,120}$/ 且不含 `..`（防 `a..b` 范围与路径穿越）；
 * - cwd 必须落在工作区内；子进程环境追加 GIT_TERMINAL_PROMPT=0 与 GIT_CONFIG_NOSYSTEM=1；
 * - 输出沿用 exec 的截断口径（头 6KB + 尾 2KB），只记命令与字节数，不记输出正文。
 *
 * 防循环依赖：不 require tool-workspace / monitoring；workspace 由运行层注入，
 * 子进程执行复用 tool-workspace-exec 的 runChild（该模块在 scc 圈外）。
 */
const { runChild } = require('./tool-workspace-exec');

const GIT_LIMITS = Object.freeze({
  timeoutMs: 15000,
  refMaxChars: 120,
  logCountMin: 1,
  logCountMax: 50,
});

// 子命令 → 允许的开关（其余一律拒绝）。
const SUBCOMMANDS = Object.freeze({
  status: Object.freeze({ flags: Object.freeze(['--short', '--branch']) }),
  log: Object.freeze({ flags: Object.freeze(['--short', '--branch', '--oneline', '--decorate']) }),
  diff: Object.freeze({ flags: Object.freeze(['--stat', '--name-only']) }),
  show: Object.freeze({ flags: Object.freeze(['--stat', '--name-only']) }),
});

// 能改变 git 执行面的开关：即使拼错进白名单也绝不放行（纵深防御）。
const FORBIDDEN_FLAGS = Object.freeze([
  '-c', '--config-env', '--upload-pack', '--exec', '--output', '--ext-diff', '--no-index',
]);

const REF_PATTERN = /^[A-Za-z0-9._\-/]{1,120}$/;

let deps = null;

function bindWorkspaceGit(next) {
  if (!next || typeof next !== 'object' || !next.workspace) {
    throw new TypeError('[workspace-git] bindWorkspaceGit 需要 { workspace }');
  }
  deps = next;
}

function ws() {
  if (!deps || !deps.workspace) {
    throw new Error('[workspace-git] 未注入 tool-workspace 依赖（运行层需先 bindWorkspaceGit）');
  }
  return deps.workspace;
}

function toolError(code, error, summary) {
  return { ok: false, code, error, summary: summary || error };
}

/** 参数规范化：返回 { args } 或 { error }（纯函数，便于单测）。 */
function normalizeArgs(subcommand, rawArgs) {
  const spec = SUBCOMMANDS[subcommand];
  if (!spec) return { error: `子命令不在白名单内：${subcommand}` };
  const list = Array.isArray(rawArgs) ? rawArgs.map(String) : [];
  const out = [];
  let positional = 0;

  for (let index = 0; index < list.length; index += 1) {
    const item = list[index];
    if (FORBIDDEN_FLAGS.includes(item)) {
      return { error: `不允许的参数：${item}` };
    }
    if (item === '-n') {
      if (subcommand !== 'log') return { error: '-n 只允许用于 log' };
      const value = Number.parseInt(String(list[index + 1] ?? ''), 10);
      if (
        !Number.isInteger(value) ||
        value < GIT_LIMITS.logCountMin ||
        value > GIT_LIMITS.logCountMax
      ) {
        return { error: `-n 只接受 ${GIT_LIMITS.logCountMin}-${GIT_LIMITS.logCountMax} 的整数` };
      }
      out.push('-n', String(value));
      index += 1;
      continue;
    }
    if (item.startsWith('-')) {
      if (!spec.flags.includes(item)) return { error: `不允许的参数：${item}` };
      out.push(item);
      continue;
    }
    // 位置参数：只有 diff / show 接受一个 ref。
    if (subcommand !== 'diff' && subcommand !== 'show') {
      return { error: `${subcommand} 不接受位置参数：${item}` };
    }
    positional += 1;
    if (positional > 1) return { error: 'diff / show 最多接受一个 ref' };
    if (item.includes('..') || !REF_PATTERN.test(item)) {
      return { error: `ref 不合法：${item}` };
    }
    out.push(item);
  }

  return { args: out };
}

const workspaceGitDefinition = Object.freeze({
  name: 'workspace_git',
  description:
    '在工作区仓库里执行只读 git 命令：status / log / diff / show。' +
    '只接受白名单开关（status、log 支持 --short/--branch，log 支持 -n 1-50，diff/show 支持 --stat），' +
    'ref 只接受简单引用名。只读、无副作用、不需要确认。',
  parameters: Object.freeze({
    type: 'object',
    properties: Object.freeze({
      subcommand: Object.freeze({
        type: 'string',
        enum: Object.freeze(['status', 'log', 'diff', 'show']),
        description: '只读子命令（必填）',
      }),
      args: Object.freeze({
        type: 'array',
        items: Object.freeze({ type: 'string' }),
        description: '附加参数数组（可选），逐项过白名单',
      }),
      cwd: Object.freeze({ type: 'string', description: '工作区内相对目录，默认根目录' }),
    }),
    required: Object.freeze(['subcommand']),
  }),
  timeoutMs: 20000,
  readOnly: true,
  risk: 'read',

  validate(args) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) {
      return { ok: false, error: '参数必须是 JSON 对象' };
    }
    if (typeof args.subcommand !== 'string' || !args.subcommand.trim()) {
      return { ok: false, error: '缺少必填参数 subcommand' };
    }
    const normalized = normalizeArgs(args.subcommand, args.args);
    if (normalized.error) return { ok: false, error: normalized.error };
    let cwd = '.';
    if (args.cwd !== undefined) {
      if (typeof args.cwd !== 'string') return { ok: false, error: 'cwd 必须是字符串' };
      if (args.cwd.length > 512) return { ok: false, error: 'cwd 超过 512 字符上限' };
      if (args.cwd.trim()) cwd = args.cwd;
    }
    return { ok: true, args: { subcommand: args.subcommand, args: normalized.args, cwd } };
  },

  async handler(args) {
    const w = ws();
    const subcommand = String(args.subcommand || '');
    if (!SUBCOMMANDS[subcommand]) {
      return toolError('workspace_git_subcommand_denied', `子命令不在白名单内：${subcommand}`);
    }
    const normalized = normalizeArgs(subcommand, args.args);
    if (normalized.error) {
      return toolError('workspace_git_arg_denied', normalized.error);
    }

    const cwdRel = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd : '.';
    let cwdResolved;
    try {
      cwdResolved = w.resolveWithinRoot(cwdRel);
    } catch (error) {
      if (error && typeof error === 'object' && String(error.code || '').startsWith('workspace_')) {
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
      return toolError('workspace_not_a_directory', `cwd 不是工作区目录：${cwdResolved.relativePath}`);
    }

    const outcome = await runChild({
      bin: 'git',
      // --no-pager 固定前置：即使宿主 gitconfig 设了 pager 也不会挂住管道。
      args: ['--no-pager', subcommand, ...normalized.args],
      cwd: cwdResolved.absolutePath,
      timeoutMs: GIT_LIMITS.timeoutMs,
      extraEnv: { GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1' },
    });

    if (outcome.status === 'timeout') {
      return toolError('workspace_git_timeout', `git ${subcommand} 超过 ${GIT_LIMITS.timeoutMs} 毫秒`);
    }
    if (outcome.status === 'not_found') {
      return toolError('workspace_git_unavailable', '服务器上找不到 git 可执行文件');
    }
    if (outcome.status === 'spawn_failed') {
      return toolError('workspace_git_failed', '启动 git 失败');
    }
    if (outcome.exitCode !== 0 && /not a git repository/i.test(outcome.stderr || '')) {
      return toolError(
        'workspace_git_not_a_repo',
        `不是 git 仓库：${cwdResolved.relativePath}（工作区默认不是仓库，需要先 git init）`
      );
    }

    return {
      ok: true,
      subcommand,
      cwd: cwdResolved.relativePath,
      exitCode: outcome.exitCode,
      truncated: outcome.truncated,
      stdout: outcome.stdout,
      stderr: outcome.stderr,
      durationMs: outcome.durationMs,
      summary: `已执行 git ${subcommand}（退出码 ${outcome.exitCode}${outcome.truncated ? '，输出已截断' : ''}）`,
    };
  },
});

/** 注册开关：复用命令执行工具的双开关（未开 exec 白名单时不注册 git）。 */
function isEnabled() {
  return require('./tool-workspace-exec').isEnabled();
}

module.exports = {
  bindWorkspaceGit,
  GIT_LIMITS,
  SUBCOMMANDS,
  FORBIDDEN_FLAGS,
  normalizeArgs,
  isEnabled,
  workspaceGitDefinition,
};
