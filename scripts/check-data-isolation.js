#!/usr/bin/env node
'use strict';

/**
 * 数据目录隔离诊断（只读，不创建、不修改、不删除任何文件）。
 *
 * 回答三个问题：
 *   1. 本仓库有哪些 git worktree？
 *   2. 每个 worktree 启动时「实际会用到」哪个数据目录？
 *   3. 有没有两个 worktree 指向同一个目录，或者有人还在用历史的 .data/？
 *
 * 用法：
 *   node scripts/check-data-isolation.js
 *   npm run check:data
 *
 * 退出码：0 = 无冲突；1 = 发现重复目录 / 双活锁 / 遗留目录。
 */

const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');
const LOCK_NAME = '.bluebird.lock';

function listWorktrees() {
  const out = execFileSync('git', ['-C', REPO_ROOT, 'worktree', 'list', '--porcelain'], {
    encoding: 'utf8',
  });
  return out
    .split('\n\n')
    .filter(block => block.trim())
    .map(block => {
      const lines = block.split('\n');
      const worktree = (lines.find(l => l.startsWith('worktree ')) || '').slice('worktree '.length);
      const head = (lines.find(l => l.startsWith('HEAD ')) || '').slice(5, 12);
      const branchLine = lines.find(l => l.startsWith('branch '));
      const branch = branchLine
        ? branchLine.replace('branch refs/heads/', '')
        : '(detached)';
      return { worktree, head, branch };
    });
}

// 与 server/data-dir.js 的规则保持一致：env 优先，否则 <worktree>/server/data。
function effectiveDataDir(worktree, env = process.env) {
  const raw = env && typeof env.BLUEBIRD_DATA_DIR === 'string' ? env.BLUEBIRD_DATA_DIR.trim() : '';
  return raw ? path.resolve(raw) : path.join(worktree, 'server', 'data');
}

function readLock(dataDir) {
  const lockPath = path.join(dataDir, LOCK_NAME);
  if (!fs.existsSync(lockPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    return {
      pid: Number.isInteger(parsed.pid) ? parsed.pid : null,
      port: parsed.port ?? null,
      startedAt: parsed.startedAt || null,
      dataDir: parsed.dataDir || null,
    };
  } catch {
    return { pid: null, port: null, startedAt: null, dataDir: null, corrupt: true };
  }
}

function isPidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM = 进程存在但无权限；只有 ESRCH 才能确认已退出。
    return error && error.code === 'EPERM';
  }
}

function countFiles(dir) {
  try {
    return fs.readdirSync(dir).length;
  } catch {
    return 0;
  }
}

function main() {
  const worktrees = listWorktrees();
  const rows = worktrees.map(wt => {
    const dataDir = effectiveDataDir(wt.worktree);
    const lock = readLock(dataDir);
    return {
      ...wt,
      dataDir,
      exists: fs.existsSync(dataDir),
      lock,
      alive: lock ? isPidAlive(lock.pid) : false,
      override: Boolean(process.env.BLUEBIRD_DATA_DIR),
    };
  });

  console.log('数据目录隔离诊断');
  console.log('='.repeat(72));

  let problems = 0;

  for (const row of rows) {
    const relToWorktree = path.relative(row.worktree, row.dataDir) || '.';
    const outside = relToWorktree.startsWith('..');
    console.log('');
    console.log(`worktree  ${row.worktree}`);
    console.log(`branch    ${row.branch}  @${row.head}`);
    console.log(
      `dataDir   ${outside ? row.dataDir : relToWorktree}` +
        `${row.override ? '   (来自 BLUEBIRD_DATA_DIR)' : ''}`
    );
    console.log(`存在      ${row.exists ? `是，${countFiles(row.dataDir)} 个条目` : '否（首次启动会创建）'}`);
    if (row.lock) {
      const state = row.alive ? `运行中 pid=${row.lock.pid}` : `残留锁 pid=${row.lock.pid}`;
      console.log(`锁        ${state}${row.lock.port ? ` port=${row.lock.port}` : ''}`);
    } else {
      console.log('锁        无');
    }
  }

  console.log('');
  console.log('-'.repeat(72));

  // 检查 1：两个 worktree 指向同一目录（只可能由 env 强制造成）
  const byDir = new Map();
  for (const row of rows) {
    const key = path.resolve(row.dataDir).toLowerCase();
    if (!byDir.has(key)) byDir.set(key, []);
    byDir.get(key).push(row);
  }
  for (const [, group] of byDir) {
    if (group.length > 1) {
      problems++;
      console.log(`[冲突] ${group.length} 个 worktree 指向同一数据目录：${group[0].dataDir}`);
      for (const g of group) console.log(`       - ${g.worktree} (${g.branch})`);
    }
  }

  // 检查 2：同一目录上出现两个「活着」的锁
  for (const row of rows) {
    if (!row.lock || !row.alive) continue;
    const same = rows.filter(r => r.lock && r.alive && path.resolve(r.dataDir).toLowerCase() === path.resolve(row.dataDir).toLowerCase());
    if (same.length > 1) {
      problems++;
      console.log(`[冲突] 同一目录存在 ${same.length} 个活跃锁：${row.dataDir}`);
    }
  }

  // 检查 3：历史遗留的仓库根 .data/（旧 taint-policy 默认值）
  const legacy = path.join(REPO_ROOT, '.data');
  if (fs.existsSync(legacy) && countFiles(legacy) > 0) {
    problems++;
    console.log(`[遗留] 发现 ${legacy}（${countFiles(legacy)} 个条目）`);
    console.log('       旧版 taint-policy 的默认目录。新代码已改写到 server/data，');
    console.log('       确认内容后可手工迁移，迁移前不要删除。');
  }

  // 检查 4：env 覆盖指向 worktree 之外（提醒，不算冲突）
  for (const row of rows) {
    if (!row.override) continue;
    const rel = path.relative(row.worktree, row.dataDir);
    if (rel.startsWith('..')) {
      console.log(`[提示] ${row.branch} 的数据目录在 worktree 之外：${row.dataDir}`);
    }
  }

  console.log('');
  if (problems === 0) {
    console.log('结果：未发现冲突。每个 worktree 使用独立的数据目录。');
    process.exit(0);
  }
  console.log(`结果：发现 ${problems} 个问题，见上方标注。`);
  process.exit(1);
}

main();
