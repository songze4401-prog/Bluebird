/* eslint-disable no-console */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-system-info-'));
process.env.BLUEBIRD_DATA_DIR = dataDir;
process.env.BLUEBIRD_MONITORING = '0';

const { definition, validate, collectSystemInfo } = require('../server/tool-system-info');
const source = fs.readFileSync(path.join(__dirname, '../server/tool-system-info.js'), 'utf8');

async function main() {
  let passed = 0;
  function check(name, condition) {
    assert.equal(Boolean(condition), true, name);
    passed += 1;
    console.log(`  ✔ ${name}`);
  }

  check('system_info 使用 read 风险并标记只读', definition.risk === 'read' && definition.readOnly === true);
  check('system_info 接受空对象参数', validate({}).ok === true);
  check('system_info 拒绝额外参数', validate({ path: '/etc/passwd' }).ok === false);
  check('system_info 拒绝非对象参数', validate([]).ok === false);

  const info = collectSystemInfo();
  check(
    '返回操作系统标识和架构',
    info.system.platform === os.platform() && info.system.type === os.type() && info.system.architecture === os.arch()
  );
  check('返回 CPU 核数与型号字段', Number.isInteger(info.cpu.logical_cores) && Object.hasOwn(info.cpu, 'model'));
  check(
    '返回内存总量和空闲量',
    Number.isFinite(info.memory.total_bytes) && Number.isFinite(info.memory.free_bytes)
  );
  check('返回 Node 版本及非负系统 uptime', info.node_version === process.version && info.uptime_seconds >= 0);

  const sentinelName = 'BLUEBIRD_SYSTEM_INFO_TEST_SECRET';
  const previousSentinel = process.env[sentinelName];
  process.env[sentinelName] = 'must-not-leak-system-info';
  let result;
  try {
    result = await definition.handler({});
  } finally {
    if (previousSentinel === undefined) delete process.env[sentinelName];
    else process.env[sentinelName] = previousSentinel;
  }
  check('工具 handler 返回系统指标', result.ok === true && result.summary && result.cpu && result.memory);
  check('工具结果不包含环境变量哨兵', !JSON.stringify(result).includes('must-not-leak-system-info'));

  const imports = [...source.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map(match => match[1]);
  check('工具只依赖 Node os 内建模块', imports.length === 1 && imports[0] === 'os');
  check(
    '工具没有环境变量、文件访问或子进程执行接口',
    !/\bprocess\.env\b|\bchild_process\b|\b(?:spawn|execFile|execSync|fork)\s*\(|\b(?:readFile|readdir|stat)Sync\s*\(/.test(source)
  );

  const originalUptime = os.uptime;
  os.uptime = () => 456.6;
  try {
    const health = require('../server/monitoring/health');
    const healthResult = health.getHealth();
    check('health.uptime_seconds 使用 os.uptime 并按秒取整', healthResult.uptime_seconds === 457);
  } finally {
    os.uptime = originalUptime;
  }

  fs.rmSync(dataDir, { recursive: true, force: true });
  console.log(`\nsystem-info tests: ${passed} passed, 0 failed`);
}

main().catch(error => {
  console.error('system-info test failed:', error);
  fs.rmSync(dataDir, { recursive: true, force: true });
  process.exitCode = 1;
});
