'use strict';

/**
 * 数据目录唯一入口（server/data-dir.js）验证。
 *
 * 覆盖：
 *   - 默认值 = <server>/data
 *   - BLUEBIRD_DATA_DIR 优先且被 resolve 成绝对路径
 *   - 空白字符串视为未设置
 *   - 防回退：server 下不允许再出现第二份解析逻辑
 *
 * 背景：历史上 37 个模块各复制一段解析，其中 taint-policy 的默认值漂移到了
 * 仓库根的 .data/，导致单实例锁与存储模块保护的不是同一个目录。
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const {
  SERVER_ROOT,
  REPO_ROOT,
  DEFAULT_DATA_DIR,
  DATA_DIR,
  resolveDataDir,
} = require('../server/data-dir');

test('默认数据目录是 server/data', () => {
  assert.equal(DEFAULT_DATA_DIR, path.join(SERVER_ROOT, 'data'));
  assert.equal(resolveDataDir({}), DEFAULT_DATA_DIR);
  // 模块加载期解析的结果必须与纯函数一致（当前进程未设置覆盖时）。
  assert.equal(DATA_DIR, resolveDataDir());
});

test('BLUEBIRD_DATA_DIR 优先，且解析为绝对路径', () => {
  const target = path.join(REPO_ROOT, '.eval-data', 'data-dir-test');
  assert.equal(resolveDataDir({ BLUEBIRD_DATA_DIR: target }), path.resolve(target));
});

test('空白字符串视为未设置', () => {
  assert.equal(resolveDataDir({ BLUEBIRD_DATA_DIR: '   ' }), DEFAULT_DATA_DIR);
  assert.equal(resolveDataDir({ BLUEBIRD_DATA_DIR: '' }), DEFAULT_DATA_DIR);
});

test('防回退：server 下不允许复制数据目录解析逻辑', () => {
  const offenders = [];

  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules') walk(full);
        continue;
      }
      if (!entry.name.endsWith('.js') || entry.name === 'data-dir.js') continue;

      const lines = fs.readFileSync(full, 'utf8').split('\n');
      lines.forEach((line, index) => {
        const trimmed = line.trim();
        if (
          trimmed.startsWith('//') ||
          trimmed.startsWith('*') ||
          trimmed.startsWith('/*')
        ) {
          return;
        }
        if (line.includes('process.env.BLUEBIRD_DATA_DIR')) {
          offenders.push(`${path.relative(REPO_ROOT, full)}:${index + 1}`);
        }
      });
    }
  })(SERVER_ROOT);

  assert.deepEqual(
    offenders,
    [],
    `以下位置应改用 server/data-dir.js，不要复制解析逻辑：\n${offenders.join('\n')}`
  );
});
