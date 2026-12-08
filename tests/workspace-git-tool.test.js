/**
 * P4 工作区只读 git 工具回归（代码工作区 C 方案 §7）。
 *
 * 口径：
 *  a) 默认不注册；开启 exec 白名单后注册，且 readOnly:true / risk:'read'；
 *  b) status --short 在真实仓库可用；
 *  c) log -n 3 只回 3 条；
 *  d) 非白名单子命令（push / reset）→ workspace_git_subcommand_denied；
 *  e) 危险参数（-c / --config-env / --upload-pack / --output / a..b）→ workspace_git_arg_denied；
 *  f) 大输出截断（show 一个 200KB 的提交）；
 *  g) 非 git 目录 → workspace_git_not_a_repo。
 *
 * 测试只用临时目录（BLUEBIRD_DATA_DIR 指向 mkdtemp），不碰真实 server/data。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const test = require('node:test');
const assert = require('node:assert');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-workspace-git-'));
const DATA_DIR = path.join(TMP, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

process.env.BLUEBIRD_DATA_DIR = DATA_DIR;
process.env.BLUEBIRD_WORKSPACE_DIR = path.join(DATA_DIR, 'workspace');
process.env.BLUEBIRD_WORKSPACE_TOOLS = '1';
process.env.BLUEBIRD_WORKSPACE_AUTO_CONFIRM = '0';
process.env.BLUEBIRD_WORKSPACE_EXEC_ALLOW = 'node';
process.env.BLUEBIRD_AGENT_TOOLS = '1';
process.env.BLUEBIRD_MONITORING = '0';

const toolWorkspace = require('../server/tool-workspace');
const workspaceGit = require('../server/tool-workspace-git');
const agentRuntime = require('../server/agent-runtime');

const WS_ROOT = toolWorkspace.WORKSPACE_ROOT;
const REPO = path.join(WS_ROOT, 'repo');

function git(args, cwd = REPO) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Bluebird Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Bluebird Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  });
}

function runTool(args) {
  const checked = workspaceGit.workspaceGitDefinition.validate(args);
  if (!checked.ok) return Promise.resolve({ ok: false, code: 'validation_failed', error: checked.error });
  return workspaceGit.workspaceGitDefinition.handler(checked.args);
}

/** 绕过 validate 直接进执行体：用于断言拒绝类短码（validate 层是 invalid_params）。 */
function runRaw(args) {
  return workspaceGit.workspaceGitDefinition.handler(args);
}

test.before(() => {
  fs.mkdirSync(REPO, { recursive: true });
  git(['init', '--initial-branch=main']);
  for (let index = 1; index <= 4; index += 1) {
    fs.writeFileSync(path.join(REPO, `note-${index}.md`), `第 ${index} 次提交\n`);
    git(['add', '.']);
    git(['commit', '-m', `提交 ${index}`]);
  }
  // 第 5 次提交加一个 200KB 文件：用于验证 show 的输出截断。
  fs.writeFileSync(path.join(REPO, 'big.txt'), 'x'.repeat(200 * 1024));
  git(['add', '.']);
  git(['commit', '-m', '加入大文件']);
});

test.after(() => {
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch (_) {
    // 临时目录清理失败不影响结论
  }
});

test('a. 默认不注册；开启后注册且为只读', () => {
  const runtimePath = JSON.stringify(path.join(__dirname, '..', 'server', 'agent-runtime.js'));
  const outPath = path.join(TMP, 'git-registered.json');
  const script = `
    process.env.BLUEBIRD_DATA_DIR = process.env.CHILD_TMP;
    process.env.BLUEBIRD_WORKSPACE_TOOLS = '1';
    process.env.BLUEBIRD_MONITORING = '0';
    process.env.BLUEBIRD_AGENT_TOOLS = '1';
    const fs = require('fs');
    const rt = require(${runtimePath});
    const names = rt.listToolMetadata().map(item => item.name);
    fs.writeFileSync(process.env.CHILD_OUT, JSON.stringify(names.filter(n => n.startsWith('workspace_'))));
  `;
  const baseEnv = { ...process.env, CHILD_TMP: path.join(TMP, 'child-env'), CHILD_OUT: outPath };
  delete baseEnv.BLUEBIRD_WORKSPACE_EXEC_ALLOW;
  execFileSync(process.execPath, ['-e', script], { env: baseEnv, encoding: 'utf8' });
  const off = JSON.parse(fs.readFileSync(outPath, 'utf8'));
  assert.equal(off.includes('workspace_git'), false, '未开 exec 白名单时不得注册 workspace_git');

  const metadata = agentRuntime.listToolMetadata();
  const meta = metadata.find(item => item.name === 'workspace_git');
  assert.ok(meta, '开启后必须注册 workspace_git');
  assert.equal(meta.readOnly, true, 'git 工具必须只读');
  assert.equal(meta.risk, 'read');
  assert.equal(workspaceGit.workspaceGitDefinition.pendingConfirmation, undefined, '只读工具不建待确认');
});

test('b. status --short 在真实仓库可用', async () => {
  const result = await runTool({ subcommand: 'status', args: ['--short', '--branch'], cwd: 'repo' });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.exitCode, 0);
  assert.match(result.stdout, /## main/);
});

test('c. log -n 3 只回 3 条', async () => {
  const result = await runTool({ subcommand: 'log', args: ['--oneline', '-n', '3'], cwd: 'repo' });
  assert.equal(result.ok, true, JSON.stringify(result));
  const lines = result.stdout.trim().split(/\r?\n/).filter(Boolean);
  assert.equal(lines.length, 3);
});

test('d. 非白名单子命令一律拒绝', async () => {
  for (const subcommand of ['push', 'reset', 'checkout', 'config']) {
    // 执行体兜底（validate 已被绕过时的第二道闸）。
    const raw = await runRaw({ subcommand, cwd: 'repo' });
    assert.equal(raw.code, 'workspace_git_subcommand_denied', `${subcommand} 必须被拒`);
    // 正常入口在 validate 层就拦下。
    const checked = await runTool({ subcommand, cwd: 'repo' });
    assert.equal(checked.code, 'validation_failed');
  }
});

test('e. 危险参数一律拒绝', async () => {
  const cases = [
    { subcommand: 'log', args: ['-c', 'core.pager=cat'] },
    { subcommand: 'log', args: ['--config-env'] },
    { subcommand: 'status', args: ['--upload-pack=evil'] },
    { subcommand: 'diff', args: ['--output=evil.txt'] },
    { subcommand: 'diff', args: ['a..b'] },
    { subcommand: 'show', args: ['../../etc/passwd'] },
    { subcommand: 'status', args: ['-n', '3'] },
    { subcommand: 'log', args: ['-n', '999'] },
  ];
  for (const item of cases) {
    const raw = await runRaw({ ...item, cwd: 'repo' });
    assert.equal(
      raw.code,
      'workspace_git_arg_denied',
      `${JSON.stringify(item)} 必须被拒，实际 ${raw.code}`
    );
    const checked = await runTool({ ...item, cwd: 'repo' });
    assert.equal(checked.code, 'validation_failed', `${JSON.stringify(item)} validate 也必须拦`);
  }
});

test('f. 大输出截断：show 一个 200KB 提交', async () => {
  const result = await runTool({ subcommand: 'show', cwd: 'repo' });
  assert.equal(result.ok, true, JSON.stringify(result).slice(0, 300));
  assert.equal(result.truncated, true);
  assert.ok(result.stdout.length < 9000, `截断后长度应远小于 200KB，实际 ${result.stdout.length}`);
  assert.ok(result.stdout.includes('已截断'));
});

test('g. 非 git 目录 → workspace_git_not_a_repo', async () => {
  fs.mkdirSync(path.join(WS_ROOT, 'plain'), { recursive: true });
  fs.writeFileSync(path.join(WS_ROOT, 'plain', 'a.md'), 'x');
  const result = await runTool({ subcommand: 'status', cwd: 'plain' });
  assert.equal(result.code, 'workspace_git_not_a_repo', JSON.stringify(result));
  assert.match(result.error, /不是 git 仓库/);
});
