/**
 * 数据目录的唯一解析入口。
 *
 * 背景：此前 37 个模块各自复制同一段
 *   `process.env.BLUEBIRD_DATA_DIR ? path.resolve(...) : path.join(__dirname, 'data')`。
 * 其中 `server/agents/taint-policy.js` 的默认值漂移成了仓库根的 `.data/`：
 * 默认配置下，单实例锁保护的是 `server/data`，taint 策略却写到 `.data/`——
 * 锁保护不到它，备份（快照 `server/data`）也会漏掉它，而且 `.data/` 没有被
 * .gitignore 覆盖，存在误提交风险。
 *
 * 唯一规则：
 *   1. `BLUEBIRD_DATA_DIR` 非空 → 用它（path.resolve，相对当前工作目录）
 *   2. 否则 → `<server>/data`
 *
 * 本模块只依赖 path，不引入任何业务模块，避免在依赖图上制造新环。
 * 所有需要数据目录的模块都应 `require('./data-dir')`（或 `'../data-dir'`），
 * 不要再复制解析逻辑；`tests/data-dir.test.js` 会扫描并阻止回退。
 */
'use strict';

const path = require('path');

const SERVER_ROOT = __dirname;
const REPO_ROOT = path.resolve(SERVER_ROOT, '..');
const DEFAULT_DATA_DIR = path.join(SERVER_ROOT, 'data');

/**
 * 解析数据目录。纯函数，便于单测；默认读 process.env。
 * @param {Record<string, string | undefined>} [env]
 * @returns {string} 绝对路径
 */
function resolveDataDir(env = process.env) {
  const raw =
    env && typeof env.BLUEBIRD_DATA_DIR === 'string' ? env.BLUEBIRD_DATA_DIR.trim() : '';
  return raw ? path.resolve(raw) : DEFAULT_DATA_DIR;
}

// 进程内唯一取值：模块加载时解析一次，与历史行为一致（运行期改 env 不生效）。
const DATA_DIR = resolveDataDir();

module.exports = {
  SERVER_ROOT,
  REPO_ROOT,
  DEFAULT_DATA_DIR,
  DATA_DIR,
  resolveDataDir,
};
