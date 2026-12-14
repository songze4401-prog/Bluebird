/* global require, process, __dirname */
/**
 * 临时子进程（测试辅助，不是测试文件）：模拟在关键窗口崩溃退出。
 *
 *   node tests/helpers/office-crash-child.js <dataDir> prepared|unconfirmed
 *
 * 每个模式都只用生产模块写数据，写完立刻 process.exit(0)，
 * 模拟「进程已经不在了，但磁盘状态停在这一刻」。
 */
const fs = require('fs');
const path = require('path');

const dataDir = path.resolve(process.argv[2] || '');
const mode = String(process.argv[3] || '');
if (!dataDir || !['prepared', 'unconfirmed'].includes(mode)) {
  console.error('usage: office-crash-child.js <dataDir> prepared|unconfirmed');
  process.exit(2);
}

process.env.BLUEBIRD_DATA_DIR = dataDir;
process.env.BLUEBIRD_OFFICE_TOOLS = '1';
process.env.DEEPSEEK_API_KEY = '';
process.env.BLUEBIRD_MONITORING = '0';
process.env.BLUEBIRD_AGENT_TOOLS = '';

const ROOT = path.resolve(__dirname, '../..');
const service = require(path.join(ROOT, 'server/office/service'));
const manifest = require(path.join(ROOT, 'server/office/manifest'));
const tasks = require(path.join(ROOT, 'server/agents/tasks'));
const artifactStore = require(path.join(ROOT, 'server/agents/artifact-store'));

const files = [
  { format: 'md', name: '恢复验证.md', text: '# 恢复验证\n确认文件随任务一起恢复。\n' },
  {
    format: 'csv',
    name: '恢复行动项.csv',
    columns: ['事项', '状态'],
    rows: [['备份', '已验证']],
  },
];

const task = tasks.createTask({
  agentId: 'executor',
  taskType: 'action.execute',
  goal: mode === 'prepared' ? '崩溃：文件已准备未提交' : '崩溃：结果已写入未确认',
  ...(mode === 'unconfirmed' ? { expectedDeliverables: ['office.bundle.v1'] } : {}),
});
const bundle = service.prepareBundle({ taskId: task.taskId, spec: { files } });
const report = {
  mode,
  taskId: task.taskId,
  groupKey: bundle.groupKey,
  fileIds: bundle.manifest.files.map(file => file.fileId),
};

// 走生产状态机：queued → accepted → running → 终态（模拟进程在窗口内退出）。
tasks.transitionTask(task.taskId, { to: 'accepted' });
tasks.transitionTask(task.taskId, { to: 'running' });

if (mode === 'prepared') {
  // 窗口 A：文件组已发布，任务在提交结果前就死了（这里以 failed 落终态，
  // 清单从未进入 result.artifacts，因此文件组无引用）。
  tasks.transitionTask(task.taskId, {
    to: 'failed',
    errorCode: 'crash_before_commit',
    result: {
      status: 'failed',
      summary: '进程在提交前退出',
      artifacts: [],
      toolSteps: [],
      evidence: [],
      changes: [],
    },
  });
} else {
  // 窗口 B：任务结果与产物引用已写入，但 confirmRefs 还没跑就退出了。
  const artifact = artifactStore.persist({
    kind: manifest.KIND,
    content: bundle.manifest,
    taskId: task.taskId,
  });
  tasks.transitionTask(task.taskId, {
    to: 'completed',
    result: {
      status: 'completed',
      summary: '进程在产物确认前退出',
      artifacts: [{ kind: artifact.kind, id: artifact.id, version: artifact.version }],
      toolSteps: [],
      evidence: [],
      changes: [],
    },
  });
  report.artifactId = artifact.id;
  report.artifactCommit = artifactStore.get(artifact.id).commit;
}

fs.writeFileSync(
  path.join(dataDir, `child-${mode}.json`),
  `${JSON.stringify(report, null, 2)}\n`
);
// 不跑任何 finally / 清理：这就是一次硬退出。
process.exit(0);
