/**
 * 工具白名单单一真源回归（2026-12-08）。
 *
 * 背景：持久化配置里的 toolAllowlist 是「保存那一刻的 manifest 快照」。P1 加了
 * edit/move/delete、P2 加了 exec，只改了 manifest，已存在的 agents.json 永远停在
 * 旧快照，任务侧因此一直拿不到新工具（实测 memory/executor 都是旧的 5 项）。
 *
 * 口径：
 *  a) 陈旧快照（无 toolAllowlistVersion）→ 加载时以 manifest 为准补齐并写回版本位；
 *  b) 补齐是幂等的：再次加载不产生新改动；
 *  c) 版本位一致时尊重显式收窄（不被 manifest 覆盖）；
 *  d) executor 的 manifest 白名单确实含四个新工具，且不超过 MAX_TOOLS。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-tool-allowlist-'));
const DATA_DIR = path.join(TMP, 'data');
fs.mkdirSync(path.join(DATA_DIR, 'agents'), { recursive: true });

process.env.BLUEBIRD_DATA_DIR = DATA_DIR;
process.env.BLUEBIRD_MONITORING = '0';

const CONFIG_FILE = path.join(DATA_DIR, 'agents', 'agents.json');
const config = require('../server/agents/config');
const manifest = require('../server/agents/manifest');

const STALE_TOOLS = ['workspace_list', 'workspace_read', 'workspace_write', 'knowledge_search', 'memory_remember'];

function writeConfig(bots) {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ version: 1, bots }, null, 2));
  config.reloadForTests();
}

function readConfig() {
  return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
}

test.after(() => {
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch (_) {
    // 临时目录清理失败不影响结论
  }
});

test('a. 陈旧快照（无版本位）→ 以 manifest 为准补齐并写回版本位', () => {
  writeConfig({ executor: { botId: 'executor', toolAllowlist: STALE_TOOLS } });

  const runtime = config.getRuntimeConfig('executor');
  const full = manifest.getManifest('executor').toolAllowlist;
  assert.deepEqual(runtime.toolAllowlist, [...full], '陈旧快照必须补齐为 manifest 全量');
  for (const tool of ['workspace_edit', 'workspace_move', 'workspace_delete', 'workspace_exec']) {
    assert.ok(runtime.toolAllowlist.includes(tool), `补齐后必须含 ${tool}`);
  }

  const stored = readConfig().bots.executor;
  assert.deepEqual(stored.toolAllowlist, [...full], '补齐结果必须落盘');
  assert.equal(typeof stored.toolAllowlistVersion, 'string');
  assert.ok(stored.toolAllowlistVersion.length >= 8, '版本位必须写入');
});

test('b. 补齐幂等：再次加载不产生新改动', () => {
  const before = fs.readFileSync(CONFIG_FILE, 'utf8');
  config.reloadForTests();
  config.getRuntimeConfig('executor');
  assert.equal(fs.readFileSync(CONFIG_FILE, 'utf8'), before, '版本位一致时不得重写配置');
});

test('c. 版本位一致时尊重显式收窄', () => {
  const stored = readConfig().bots.executor;
  writeConfig({
    executor: {
      botId: 'executor',
      toolAllowlist: ['workspace_list', 'workspace_read'],
      toolAllowlistVersion: stored.toolAllowlistVersion,
    },
  });

  const runtime = config.getRuntimeConfig('executor');
  assert.deepEqual(runtime.toolAllowlist, ['workspace_list', 'workspace_read'], '显式收窄必须保留');
});

test('d. executor 的 manifest 白名单含四个新工具且不超上限', () => {
  const full = manifest.getManifest('executor').toolAllowlist;
  for (const tool of ['workspace_edit', 'workspace_move', 'workspace_delete', 'workspace_exec']) {
    assert.ok(full.includes(tool), `manifest 必须登记 ${tool}`);
  }
  assert.ok(full.length <= 12, `白名单不得超过 MAX_TOOLS（实际 ${full.length}）`);
  assert.equal(new Set(full).size, full.length, '白名单不得重复');
});
