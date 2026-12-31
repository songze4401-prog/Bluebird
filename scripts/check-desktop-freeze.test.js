#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const {
  parseNameStatusZ,
  isProtectedPath,
  isPolicyPath,
  protectedChanges,
  canUseThawApproval,
} = require('./check-desktop-freeze');

let passed = 0;
let failed = 0;
function check(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✔ ${name}`);
  } catch (error) {
    failed++;
    console.log(`  ✖ ${name} — ${error.message}`);
  }
}

function git(cwd, args) {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

function withRepo(run) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-desktop-freeze-'));
  try {
    git(repo, ['init', '-q', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Freeze Guard Test']);
    git(repo, ['config', 'user.email', 'freeze-guard@example.invalid']);
    fs.mkdirSync(path.join(repo, 'desktop'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'desktop', 'main.js'), 'desktop-runtime\n');
    fs.mkdirSync(path.join(repo, 'app/v9/screens'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'app/v9/screens/ChatScreen.tsx'), 'shared-mobile-screen\n');
    fs.mkdirSync(path.join(repo, 'server'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'server/memory.js'), 'shared-backend\n');
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-qm', 'base']);
    const base = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
    run({ repo, base });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
}

function commitHead(repo) {
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-qm', 'head']);
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
}

function runGuard(repo, base, head, env = {}) {
  const childEnv = { ...process.env, ...env };
  if (!Object.hasOwn(env, 'DESKTOP_FREEZE_EXCEPTION_APPROVED')) delete childEnv.DESKTOP_FREEZE_EXCEPTION_APPROVED;
  if (!Object.hasOwn(env, 'DESKTOP_FREEZE_THAW_APPROVED')) delete childEnv.DESKTOP_FREEZE_THAW_APPROVED;
  return spawnSync(process.execPath, [
    path.join(__dirname, 'check-desktop-freeze.js'), base, head, '--enforce',
  ], { cwd: repo, env: childEnv, encoding: 'utf8' });
}

console.log('1) NUL 分隔状态解析与路径范围');
check('重命名同时返回源路径和目标路径', () => {
  assert.deepEqual(
    parseNameStatusZ('R100\0desktop/main.js\0desktop/renamed.js\0'),
    ['desktop/main.js', 'desktop/renamed.js']
  );
});
check('冻结桌面专属根目录与桌面专用预览叶组件', () => {
  for (const pathName of [
    'desktop/main.js',
    'desktop-win/src/Bluebird.Desktop/App.xaml.cs',
    'app/v9/desktop/settings/V9DesktopSettingsShell.tsx',
    'app/v9/components/office/DocumentPreviewPanel.tsx',
    'app/v9/components/office/WebPreviewPanel.tsx',
  ]) assert.equal(isProtectedPath(pathName), true, pathName);
});
check('安装与维护守卫策略文件本身不触发产品冻结', () => {
  for (const pathName of [
    '.github/workflows/desktop-freeze.yml',
    'scripts/check-desktop-freeze.js',
    'scripts/check-desktop-freeze.test.js',
  ]) {
    assert.equal(isProtectedPath(pathName), false, pathName);
    assert.equal(isPolicyPath(pathName), true, pathName);
  }
  assert.equal(isProtectedPath('AGENTS.md'), false);
  assert.equal(isPolicyPath('AGENTS.md'), false);
});
check('共享手机界面、共享后端、Android 发布和通用 Office 组件允许变更', () => {
  for (const pathName of [
    'app/v9/screens/ChatScreen.tsx',
    'app/v9/components/chat/OfficeDeliveryCard.tsx',
    'app/v9/components/office/OfficePageReader.tsx',
    'lib/memory-center.ts',
    'server/memory.js',
    '.github/workflows/android-release.yml',
  ]) assert.equal(isProtectedPath(pathName), false, pathName);
});
check('解冻批准仅允许改冻结策略文件，不允许捎带桌面产品代码', () => {
  assert.equal(canUseThawApproval([
    '.github/workflows/desktop-freeze.yml',
    'scripts/check-desktop-freeze.js',
  ]), true);
  assert.equal(canUseThawApproval(['desktop/main.js']), false);
  assert.equal(canUseThawApproval([]), false);
});

console.log('\n2) 基于 Git 差异覆盖新增、删除、重命名与共享变更');
check('桌面专属新增文件被拦截', () => withRepo(({ repo, base }) => {
  fs.writeFileSync(path.join(repo, 'desktop/new-feature.js'), 'new desktop code\n');
  const head = commitHead(repo);
  assert.deepEqual(protectedChanges(repo, base, head), ['desktop/new-feature.js']);
}));
check('桌面专属删除被拦截', () => withRepo(({ repo, base }) => {
  fs.rmSync(path.join(repo, 'desktop/main.js'));
  const head = commitHead(repo);
  assert.deepEqual(protectedChanges(repo, base, head), ['desktop/main.js']);
}));
check('桌面目录内重命名的源和目标都纳入检测', () => withRepo(({ repo, base }) => {
  fs.renameSync(path.join(repo, 'desktop/main.js'), path.join(repo, 'desktop/runtime.js'));
  const head = commitHead(repo);
  assert.deepEqual(protectedChanges(repo, base, head), ['desktop/main.js', 'desktop/runtime.js']);
}));
check('从桌面目录移出重命名仍因源路径命中而拦截', () => withRepo(({ repo, base }) => {
  fs.mkdirSync(path.join(repo, 'app/v9/screens'), { recursive: true });
  fs.renameSync(path.join(repo, 'desktop/main.js'), path.join(repo, 'app/v9/screens/NewScreen.tsx'));
  const head = commitHead(repo);
  assert.ok(protectedChanges(repo, base, head).includes('desktop/main.js'));
}));
check('移动端与共享服务端修改通过', () => withRepo(({ repo, base }) => {
  fs.writeFileSync(path.join(repo, 'app/v9/screens/ChatScreen.tsx'), 'mobile change\n');
  fs.writeFileSync(path.join(repo, 'server/memory.js'), 'shared backend change\n');
  const head = commitHead(repo);
  assert.deepEqual(protectedChanges(repo, base, head), []);
  const result = runGuard(repo, base, head);
  assert.equal(result.status, 0, result.stderr);
}));
check('桌面新增未批准时失败，当前 head 维护者批准后安全例外通过', () => withRepo(({ repo, base }) => {
  fs.writeFileSync(path.join(repo, 'desktop/security-fix.js'), 'security fix\n');
  const head = commitHead(repo);
  const blocked = runGuard(repo, base, head);
  assert.equal(blocked.status, 1, blocked.stderr);
  const approved = runGuard(repo, base, head, { DESKTOP_FREEZE_EXCEPTION_APPROVED: 'true' });
  assert.equal(approved.status, 0, approved.stderr);
}));

console.log(`\n通过 ${passed} 项，失败 ${failed} 项`);
process.exit(failed ? 1 : 0);
