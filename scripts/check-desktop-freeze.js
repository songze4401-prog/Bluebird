#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const PROTECTED_PREFIXES = Object.freeze([
  'desktop/',
  'desktop-win/',
  'app/v9/desktop/',
]);
const PROTECTED_FILES = Object.freeze([
  'app/v9/components/office/DocumentPreviewPanel.tsx',
  'app/v9/components/office/WebPreviewPanel.tsx',
]);
const POLICY_FILES = Object.freeze([
  '.github/workflows/desktop-freeze.yml',
  'scripts/check-desktop-freeze.js',
  'scripts/check-desktop-freeze.test.js',
]);
const THAW_POLICY_FILES = Object.freeze(['AGENTS.md', ...POLICY_FILES]);

function parseNameStatusZ(output) {
  const fields = String(output).split('\0');
  if (fields.at(-1) === '') fields.pop();
  const paths = [];
  for (let index = 0; index < fields.length;) {
    const status = fields[index++];
    if (!status) continue;
    if (/^[RC]\d+$/.test(status)) {
      const oldPath = fields[index++];
      const newPath = fields[index++];
      if (oldPath) paths.push(oldPath);
      if (newPath) paths.push(newPath);
    } else {
      const changedPath = fields[index++];
      if (changedPath) paths.push(changedPath);
    }
  }
  return paths;
}

function isProtectedPath(filePath) {
  return PROTECTED_FILES.includes(filePath) || PROTECTED_PREFIXES.some((prefix) =>
    filePath === prefix.slice(0, -1) || filePath.startsWith(prefix)
  );
}

function isPolicyPath(filePath) {
  return POLICY_FILES.includes(filePath);
}

function changedPaths(repoPath, base, head) {
  const output = execFileSync('git', [
    'diff', '--name-status', '-z', '-M', '--ignore-submodules', base, head, '--',
  ], { cwd: repoPath, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  return parseNameStatusZ(output);
}

function protectedChanges(repoPath, base, head) {
  return [...new Set(changedPaths(repoPath, base, head).filter(isProtectedPath))].sort();
}

function canUseThawApproval(paths) {
  return paths.length > 0 && paths.every((filePath) => THAW_POLICY_FILES.includes(filePath));
}

function main(argv = process.argv.slice(2)) {
  const [base, head, mode = '--enforce'] = argv;
  if (!base || !head || !['--report', '--enforce'].includes(mode)) {
    console.error('Usage: node scripts/check-desktop-freeze.js <base-sha> <head-sha> [--report|--enforce]');
    return 2;
  }

  let allChanges;
  try {
    allChanges = changedPaths(process.cwd(), base, head);
  } catch (error) {
    console.error(`::error::桌面冻结差异检查无法完成：${error.message}`);
    return 2;
  }
  const frozenPaths = [...new Set(allChanges.filter(isProtectedPath))].sort();
  const policyPaths = [...new Set(allChanges.filter(isPolicyPath))].sort();

  if (mode === '--report') {
    console.log(frozenPaths.length
      ? `桌面冻结范围命中：\n${frozenPaths.map((path) => `  ${path}`).join('\n')}`
      : '没有改动桌面专属冻结路径。');
    if (process.env.GITHUB_OUTPUT) {
      fs.appendFileSync(process.env.GITHUB_OUTPUT, `frozen=${frozenPaths.length ? 'true' : 'false'}\n`);
      fs.appendFileSync(process.env.GITHUB_OUTPUT, `policy=${policyPaths.length ? 'true' : 'false'}\n`);
    }
    return 0;
  }

  if (frozenPaths.length === 0) {
    console.log('桌面冻结检查通过：变更仅在允许维护的共享/移动端范围内。');
    return 0;
  }

  if (process.env.DESKTOP_FREEZE_EXCEPTION_APPROVED === 'true') {
    console.log(`桌面安全例外已获维护者批准；放行路径：\n${frozenPaths.map((path) => `  ${path}`).join('\n')}`);
    return 0;
  }

  if (process.env.DESKTOP_FREEZE_THAW_APPROVED === 'true' && canUseThawApproval(frozenPaths)) {
    console.log(`冻结策略解冻 PR 已获维护者批准；放行策略文件：\n${frozenPaths.map((path) => `  ${path}`).join('\n')}`);
    return 0;
  }

  console.error('::error::桌面冻结检查失败。仅严重安全漏洞可例外；需在 PR 描述填写“Desktop-freeze security exception: <漏洞与影响>”，并由有写权限的维护者针对当前 head 提交批准审查。');
  console.error(frozenPaths.map((path) => `  ${path}`).join('\n'));
  return 1;
}

if (require.main === module) process.exit(main());

module.exports = {
  PROTECTED_PREFIXES,
  PROTECTED_FILES,
  POLICY_FILES,
  THAW_POLICY_FILES,
  parseNameStatusZ,
  isProtectedPath,
  isPolicyPath,
  changedPaths,
  protectedChanges,
  canUseThawApproval,
};
