/**
 * P0 沙盒加固与代码扩展名回归（代码工作区 C 方案 §3.5）。
 *
 * 口径：
 *  a) 代码扩展名扩容：读/写共用同一白名单；
 *  b) 无后缀工程文件（Dockerfile / .gitignore 等）保持原名，其余无后缀仍补 .md；
 *  c) 无后缀且不在允许名单 → workspace_extension_not_allowed（读侧判定；
 *     写侧按既有用例 k 的语义补 .md，不在此重复断言）；
 *  d) 敏感目录（.git / node_modules / .ssh / __pycache__）读写 list 全拒；
 *  e) 敏感文件（.env / .env.local / .npmrc / id_rsa / server.key / cert.pem）全拒；
 *  f) 保留区（.history / .trash，含大小写变体）不可直接访问；
 *  g) workspace_list 隐藏保留区、依赖目录与原子写临时文件；
 *  h) usage 跳过 .git / node_modules，仍计入 .history / .trash；
 *  i) create / overwrite 走原子写（rename 首次 EPERM 可重试，无临时文件残留）；
 *  j) 最小回归：create 幂等、append 语义、overwrite 备份、64KB 读截断。
 *
 * 测试只用临时目录（BLUEBIRD_DATA_DIR 指向 mkdtemp），不碰真实 server/data。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-sandbox-hardening-'));
process.env.BLUEBIRD_DATA_DIR = TMP;
process.env.BLUEBIRD_WORKSPACE_DIR = path.join(TMP, 'workspace');
process.env.BLUEBIRD_WORKSPACE_TOOLS = '1';
// 本文件测的是沙箱与写盘语义，不测确认往返：钉死自动确认关闭，避免本机 .env 干扰。
process.env.BLUEBIRD_WORKSPACE_AUTO_CONFIRM = '0';
process.env.BLUEBIRD_MONITORING = '0';

const toolWorkspace = require('../server/tool-workspace');

test.after(() => {
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch (_) {
    // 临时目录清理失败不影响用例结论
  }
});

function workspacePath(rel) {
  return path.join(toolWorkspace.WORKSPACE_ROOT, rel);
}

function runTool(definition, args) {
  const checked = definition.validate(args);
  if (!checked.ok) return { ok: false, code: 'validation_failed', error: checked.error };
  return definition.handler(checked.args);
}

function writeFile(rel, content) {
  return runTool(toolWorkspace.workspaceWriteDefinition, { path: rel, content });
}

function readFile(rel) {
  return runTool(toolWorkspace.workspaceReadDefinition, { path: rel });
}

function listDir(rel) {
  return runTool(toolWorkspace.workspaceListDefinition, rel === undefined ? {} : { path: rel });
}

test('a. 代码扩展名可写可读', async () => {
  const samples = {
    'demo.py': 'print("你好")\n',
    'demo.go': 'package main\n',
    'demo.rs': 'fn main() {}\n',
    'demo.sql': 'select 1;\n',
    'demo.sh': 'echo hi\n',
    'demo.toml': 'title = "x"\n',
    'demo.svg': '<svg></svg>\n',
    'demo.jsx': 'export default () => null;\n',
    'demo.vue': '<template><div /></template>\n',
  };
  for (const [name, content] of Object.entries(samples)) {
    const written = await writeFile(name, content);
    assert.equal(written.ok, true, `${name} 应当可写，实际：${JSON.stringify(written)}`);
    const read = await readFile(name);
    assert.equal(read.ok, true, `${name} 应当可读`);
    assert.equal(read.content, content, `${name} 读回内容必须一致`);
  }
});

test('b. 无后缀工程文件不被补 .md', async () => {
  const dockerfile = await writeFile('Dockerfile', 'FROM node:20\n');
  assert.equal(dockerfile.ok, true);
  assert.equal(fs.readFileSync(workspacePath('Dockerfile'), 'utf8'), 'FROM node:20\n');
  assert.equal(fs.existsSync(workspacePath('Dockerfile.md')), false, '不得落成 Dockerfile.md');

  const gitignore = await writeFile('.gitignore', 'node_modules\n');
  assert.equal(gitignore.ok, true);
  assert.equal(fs.readFileSync(workspacePath('.gitignore'), 'utf8'), 'node_modules\n');
  assert.equal(fs.existsSync(workspacePath('.gitignore.md')), false);

  // 非工程文件的无后缀路径仍按既有语义补 .md。
  const notes = await writeFile('notes', '随手记');
  assert.equal(notes.ok, true);
  assert.equal(fs.readFileSync(workspacePath('notes.md'), 'utf8'), '随手记');
});

test('c. 无后缀非白名单被拒', async () => {
  // 写侧：无后缀一律补 .md（既有用例 k 的语义，README → README.md），
  // 因此「无后缀拒绝」只可能发生在读侧——读侧不做补后缀。
  const licenseRead = await readFile('LICENSE');
  assert.equal(licenseRead.code, 'workspace_extension_not_allowed');

  const readmeRead = await readFile('README');
  assert.equal(readmeRead.code, 'workspace_extension_not_allowed');
});

test('d. 敏感目录硬拒（读 / 写 / list）', async () => {
  const deniedPaths = ['a/.git/config', '.ssh/id_rsa', 'node_modules/x.js', '__pycache__/a.py'];
  for (const rel of deniedPaths) {
    const written = await writeFile(rel, 'x');
    assert.equal(written.code, 'workspace_path_denied', `写 ${rel} 必须被拒`);
    const read = await readFile(rel);
    assert.equal(read.code, 'workspace_path_denied', `读 ${rel} 必须被拒`);
    const listed = await listDir(rel);
    assert.equal(listed.code, 'workspace_path_denied', `list ${rel} 必须被拒`);
  }
  // 拒绝发生在落盘之前：这些路径不得在工作区内真实出现。
  assert.equal(fs.existsSync(workspacePath('a/.git/config')), false);
  assert.equal(fs.existsSync(workspacePath('.ssh/id_rsa')), false);
  assert.equal(fs.existsSync(workspacePath('node_modules/x.js')), false);
  assert.equal(fs.existsSync(workspacePath('__pycache__/a.py')), false);
});

test('e. 敏感文件硬拒', async () => {
  const deniedFiles = ['.env', '.env.local', '.npmrc', 'id_rsa', 'server.key', 'cert.pem'];
  for (const rel of deniedFiles) {
    const written = await writeFile(rel, 'SECRET=1');
    assert.equal(written.code, 'workspace_path_denied', `写 ${rel} 必须被拒`);
    const read = await readFile(rel);
    assert.equal(read.code, 'workspace_path_denied', `读 ${rel} 必须被拒`);
  }
  assert.equal(fs.existsSync(workspacePath('.env')), false);
  assert.equal(fs.existsSync(workspacePath('.env.md')), false, '敏感名不得被补成 .env.md 绕过');
  assert.equal(fs.existsSync(workspacePath('.npmrc')), false);
  assert.equal(fs.existsSync(workspacePath('id_rsa')), false);
});

test('f. 保留区拒绝（含大小写变体）', async () => {
  for (const rel of ['.trash/x.md', '.Trash/x.md', '.HISTORY/x.md']) {
    const written = await writeFile(rel, 'x');
    assert.equal(written.code, 'workspace_path_reserved', `${rel} 必须命中保留区`);
  }
});

test('g. workspace_list 隐藏保留区、依赖目录与临时文件', async () => {
  for (const dir of ['.git', '.trash', 'node_modules', '.history']) {
    fs.mkdirSync(workspacePath(dir), { recursive: true });
  }
  fs.writeFileSync(workspacePath('a.md.tmp-1-2-3'), 'tmp');
  fs.writeFileSync(workspacePath('visible.md'), 'v');

  const listed = await listDir('.');
  assert.equal(listed.ok, true);
  const names = listed.entries.map(entry => entry.name);
  for (const hidden of ['.git', '.trash', 'node_modules', '.history', 'a.md.tmp-1-2-3']) {
    assert.equal(names.includes(hidden), false, `列表不得包含 ${hidden}`);
  }
  assert.ok(names.includes('visible.md'), '普通文件仍应列出');
  assert.equal(listed.count, listed.entries.length, 'count 必须按过滤后的条目数计');
});

test('h. usage 跳过依赖目录，仍计入保留区', async () => {
  fs.mkdirSync(workspacePath('node_modules'), { recursive: true });
  fs.writeFileSync(workspacePath('node_modules/big.js'), 'A'.repeat(1024 * 1024));
  fs.mkdirSync(workspacePath('.history'), { recursive: true });
  fs.writeFileSync(workspacePath('.history/old.md'), 'B'.repeat(100));
  fs.mkdirSync(workspacePath('.trash'), { recursive: true });
  fs.writeFileSync(workspacePath('.trash/gone.md'), 'C'.repeat(50));
  // 根目录写一个小文件：让 usage 缓存的根 mtime 失效，强制重新扫描。
  const marker = await writeFile('usage-marker.md', 'M');
  assert.equal(marker.ok, true);

  // 期望值：递归汇总全部普通文件，但跳过 .git 与 node_modules。
  let expected = 0;
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (['.git', 'node_modules'].includes(entry.name.toLowerCase())) continue;
        walk(full);
      } else if (entry.isFile()) {
        expected += fs.statSync(full).size;
      }
    }
  };
  walk(toolWorkspace.WORKSPACE_ROOT);

  assert.equal(toolWorkspace.workspaceUsage(), expected, 'usage 必须等于跳过依赖目录后的真实总量');
  assert.ok(expected < 1024 * 1024, '1MB 的 node_modules/big.js 不应计入');
});

test('i. create / overwrite 走原子写（rename 重试且无临时文件残留）', async (t) => {
  const originalRename = fs.renameSync;
  let calls = 0;
  t.mock.method(fs, 'renameSync', (src, dst) => {
    calls += 1;
    if (calls === 1) {
      const error = new Error('模拟 Windows 占用');
      error.code = 'EPERM';
      throw error;
    }
    return originalRename.call(fs, src, dst);
  });

  const created = await writeFile('atomic.md', '第一版');
  assert.equal(created.ok, true, 'EPERM 一次后应重试成功');
  assert.equal(fs.readFileSync(workspacePath('atomic.md'), 'utf8'), '第一版');

  const overwritten = await runTool(toolWorkspace.workspaceWriteDefinition, {
    path: 'atomic.md',
    content: '第二版',
    mode: 'overwrite',
  });
  assert.equal(overwritten.ok, true, `overwrite 必须成功：${JSON.stringify(overwritten)}`);
  assert.equal(fs.readFileSync(workspacePath('atomic.md'), 'utf8'), '第二版');
  assert.ok(overwritten.backup, 'overwrite 必须备份旧文件');

  // 只看本次原子写产生的临时文件（用例 g 的 a.md.tmp-1-2-3 是列表过滤夹具，不算残留）。
  const leftovers = fs
    .readdirSync(workspacePath('.'))
    .filter(name => name.startsWith('atomic.md.tmp-'));
  assert.deepEqual(leftovers, [], '目录内不得残留原子写临时文件');
});

test('j. 最小回归：create 幂等、append、备份、64KB 读截断', async () => {
  const first = await writeFile('reg.md', 'v1');
  assert.equal(first.ok, true);

  const again = await writeFile('reg.md', 'v2');
  assert.equal(again.code, 'workspace_exists', 'create 已存在必须拒绝');

  const appended = await runTool(toolWorkspace.workspaceWriteDefinition, {
    path: 'reg.md',
    content: '|v2',
    mode: 'append',
  });
  assert.equal(appended.ok, true);
  assert.equal(fs.readFileSync(workspacePath('reg.md'), 'utf8'), 'v1|v2');

  const overwritten = await runTool(toolWorkspace.workspaceWriteDefinition, {
    path: 'reg.md',
    content: 'v3',
    mode: 'overwrite',
  });
  assert.equal(overwritten.ok, true);
  assert.ok(overwritten.backup, 'overwrite 必须返回备份名');
  assert.equal(
    fs.readFileSync(workspacePath(`.history/${overwritten.backup}`), 'utf8'),
    'v1|v2',
    '备份内容必须是覆盖前的原文'
  );

  const big = 'D'.repeat(toolWorkspace.LIMITS.readMaxBytes + 1024);
  assert.equal((await writeFile('big-read.md', big)).ok, true);
  const read = await readFile('big-read.md');
  assert.equal(read.ok, true);
  assert.equal(read.truncated, true, '超出 64KB 必须标记截断');
  assert.equal(read.bytes, toolWorkspace.LIMITS.readMaxBytes);
});
