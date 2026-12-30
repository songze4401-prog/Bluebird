/**
 * PR #304 架构复核专项（agent-pr304-review.test.js）。
 *
 * 只覆盖本轮 P1：文件目标识别、办公交付状态、taskType 接线与旧策略迁移。
 * 零付费调用：Agent 执行链用内存桩替代模型；文件检查使用隔离临时目录。
 *
 * 运行：node tests/agent-pr304-review.test.js
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-pr304-'));
const DATA_DIR = path.join(TMP, 'data');
const WORKSPACE = path.join(TMP, 'workspace');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(WORKSPACE, { recursive: true });

process.env.BLUEBIRD_DATA_DIR = DATA_DIR;
process.env.BLUEBIRD_WORKSPACE_DIR = WORKSPACE;
process.env.BLUEBIRD_MONITORING = '0';
process.env.BLUEBIRD_AGENT_TOOLS = '1';
process.env.DEEPSEEK_API_KEY = 'sk-stub-pr304';
delete process.env.BLUEBIRD_AGENT_MAX_ROUNDS;

const SERVER = path.join(__dirname, '..', 'server');
const ORIG_LOG = console.log;

let passed = 0;
let failed = 0;
const failures = [];
const evidence = [];

function check(name, cond, extra = '') {
  if (cond === true) {
    passed += 1;
    ORIG_LOG(`  ✔ ${name}`);
  } else {
    failed += 1;
    failures.push(name + (extra ? ` — ${extra}` : ''));
    ORIG_LOG(`  ✖ ${name}${extra ? ` — ${extra}` : ''}`);
  }
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function filePath(rel) {
  return path.join(WORKSPACE, rel);
}

function writeWorkspace(rel, content) {
  const absolute = filePath(rel);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  fs.writeFileSync(absolute, content, 'utf8');
  return { exists: true, isFile: true, size: Buffer.byteLength(content, 'utf8'), sha256: sha256(content) };
}

function diskInspect(rel) {
  const absolute = path.resolve(WORKSPACE, rel);
  if (!absolute.startsWith(path.resolve(WORKSPACE) + path.sep)) {
    return { exists: false, isFile: false, size: 0 };
  }
  try {
    const stat = fs.statSync(absolute);
    if (!stat.isFile()) return { exists: true, isFile: false, size: 0 };
    const buffer = fs.readFileSync(absolute);
    return {
      exists: true,
      isFile: true,
      size: stat.size,
      sha256: crypto.createHash('sha256').update(buffer).digest('hex'),
    };
  } catch (_) {
    return { exists: false, isFile: false, size: 0 };
  }
}

function writeReceipt(extra = {}) {
  return {
    name: 'workspace_write',
    ok: true,
    pending: false,
    path: 'report.md',
    bytes: 5,
    sha256: sha256('hello'),
    mode: 'create',
    ...extra,
  };
}

const guard = require(path.join(SERVER, 'agent-delivery-guard.js'));

async function main() {
  ORIG_LOG('\nA. 文件目标识别');
  const fullTitle = 'Bluebird 产品战略与发展规划.md';
  const titlePrompt = `请在工作区创建一份《${fullTitle}》。直接生成真实 Markdown 文件并保存到工作区，完成后告诉我保存路径和文件大小`;
  const titleIntent = guard.detectDeliveryIntent(titlePrompt);
  check('中文书名号内含空格的完整目标被识别', titleIntent.pathHints.includes(fullTitle), JSON.stringify(titleIntent.pathHints));
  evidence.push({ case: '书名号完整目标', before: '仅识别到后缀片段，错名仍判 delivered', hint: titleIntent.pathHints });
  const plainCreateIntent = guard.detectDeliveryIntent('再建一个 dropped.md');
  check(
    '明确新建 Markdown 文件保留工作区写入意图',
    plainCreateIntent.kind === 'workspaceFile' && plainCreateIntent.pathHints.includes('dropped.md'),
    JSON.stringify(plainCreateIntent)
  );

  const backtickIntent = guard.detectDeliveryIntent(`请保存到工作区 \`${fullTitle}\``);
  check('反引号内含空格的完整目标被识别', backtickIntent.pathHints.includes(fullTitle), JSON.stringify(backtickIntent.pathHints));

  writeWorkspace('other/docs/report.md', 'wrong path content');
  const relIntent = guard.detectDeliveryIntent('请把报告保存到工作区的 docs/report.md');
  const relVerify = guard.verifyDelivery({
    intent: relIntent,
    receipts: [writeReceipt({ path: 'other/docs/report.md', bytes: 18, sha256: sha256('wrong path content') })],
    inspectFile: diskInspect,
  });
  check('明确相对路径不做后缀匹配', relVerify.state !== 'delivered' && relVerify.missingHints.includes('docs/report.md'), JSON.stringify(relVerify.missingHints));
  evidence.push({ case: '相对路径误匹配', before: 'other/docs/report.md 被当作 docs/report.md 交付', after: relVerify.state });

  const sourceContent = '# 原始资料\n不能覆盖。\n';
  writeWorkspace('source.md', sourceContent);
  const sourceIntent = guard.detectDeliveryIntent('请读取 source.md，整理后保存到 result.md');
  check('只读来源不进入待写目标', sourceIntent.pathHints.includes('result.md') && !sourceIntent.pathHints.includes('source.md'), JSON.stringify(sourceIntent));
  writeWorkspace('result.md', '整理后的结果');
  const sourceVerify = guard.verifyDelivery({
    intent: sourceIntent,
    receipts: [writeReceipt({ path: 'result.md', bytes: Buffer.byteLength('整理后的结果', 'utf8'), sha256: sha256('整理后的结果') })],
    inspectFile: diskInspect,
  });
  check('来源文件不被当成缺失交付项', sourceVerify.state === 'delivered' && sourceVerify.missingHints.length === 0, JSON.stringify(sourceVerify.missingHints));
  check('来源文件哈希保持不变', diskInspect('source.md').sha256 === sha256(sourceContent));

  const conflictIntent = guard.detectDeliveryIntent('请读取 source.md 后把结果覆盖 source.md');
  check('来源与输出冲突进入待确认', conflictIntent.needsConfirmation === true, JSON.stringify(conflictIntent));

  const corrective = guard.buildCorrectiveInstruction({
    intent: { ...relIntent, pathHints: ['docs/report.md'] },
    verification: {
      state: 'partial',
      files: [{ path: 'wrong.md', bytes: 3, verified: true, reason: null }],
      missingHints: ['docs/report.md'],
      failedCodes: ['approval_required'],
      pending: false,
    },
    remainingRounds: 2,
  });
  check(
    '纠偏提示区分已写、缺少、无权与待确认',
    corrective.includes('wrong.md') && corrective.includes('docs/report.md') && corrective.includes('无权') && corrective.includes('待确认'),
    corrective
  );

  const wrongNameIntent = guard.detectDeliveryIntent(`请在工作区创建《${fullTitle}》并保存`);
  writeWorkspace('wrong.md', 'misnamed');
  const wrongVerify = guard.verifyDelivery({
    intent: wrongNameIntent,
    receipts: [writeReceipt({ path: 'wrong.md', bytes: 8, sha256: sha256('misnamed') })],
    inspectFile: diskInspect,
  });
  check('写错文件名不得判成功', wrongVerify.state !== 'delivered' && wrongVerify.missingHints.includes(fullTitle), JSON.stringify(wrongVerify.missingHints));
  check('无关回执不能变成交付成功', (() => {
    const readOnly = guard.verifyDelivery({
      intent: relIntent,
      receipts: [{ name: 'workspace_list', ok: true, path: 'docs' }],
      inspectFile: diskInspect,
    });
    return readOnly.state === 'missing' && readOnly.delivered === false;
  })());

  ORIG_LOG('\nB. 办公交付状态');
  const officeIntent = guard.detectDeliveryIntent('请生成 Excel 附件', { taskType: 'office.file.generate' });
  const officeTask = {
    taskId: 'task-office-1',
    taskType: 'office.file.generate',
    status: 'running',
    expectedDeliverables: ['office.bundle.v1'],
  };
  const dispatched = guard.verifyDelivery({
    intent: officeIntent,
    receipts: [{ name: 'delegate_to_bot', ok: true, taskId: 'task-office-1', taskType: 'office.file.generate', expectedDeliverables: ['office.bundle.v1'] }],
    getTask: () => officeTask,
  });
  check('派发任务只算已派发，不算已交付', dispatched.state === 'dispatched_pending' && dispatched.delivered === false, dispatched.state);

  const unrelated = guard.verifyDelivery({
    intent: officeIntent,
    receipts: [{ name: 'delegate_to_bot', ok: true, taskId: 'task-other', taskType: 'research.analyze', expectedDeliverables: [] }],
    getTask: () => ({ taskId: 'task-other', taskType: 'research.analyze', status: 'completed' }),
  });
  check('派发其它任务不作为办公交付证明', unrelated.delivered === false && unrelated.state !== 'dispatched_pending', unrelated.state);

  const failedDelegate = guard.verifyDelivery({
    intent: officeIntent,
    receipts: [{ name: 'delegate_to_bot', ok: false, code: 'delegate_failed' }],
    getTask: () => null,
  });
  check('失败派发不算已派发等待', failedDelegate.state === 'failed' && failedDelegate.delivered === false && failedDelegate.failedCodes.includes('delegate_failed'), JSON.stringify(failedDelegate));
  evidence.push({ case: '失败派发', before: 'dispatched_pending', after: failedDelegate.state });

  const inspected = guard.verifyDelivery({
    intent: officeIntent,
    receipts: [{ name: 'office_generate', ok: true, prepared: true, taskId: 'task-office-1', groupKey: 'g3' }],
    getTask: () => ({ ...officeTask, status: 'completed' }),
    artifacts: [{ kind: guard.OFFICE_KIND, id: 'artifact-office-1', version: 4 }],
    inspectOfficeArtifact: (ref, ownerTaskId) => ({
      verified: true,
      taskId: ownerTaskId,
      version: ref.version,
      fileCount: 2,
    }),
  });
  check('提交产物按引用版本与任务归属核验通过', inspected.state === 'delivered' && inspected.office.version === 4, JSON.stringify(inspected.office));

  const inspectedOwnerMismatch = guard.verifyDelivery({
    intent: officeIntent,
    receipts: [{ name: 'office_generate', ok: true, prepared: true, taskId: 'task-office-1', groupKey: 'g4' }],
    getTask: () => ({ ...officeTask, status: 'completed' }),
    artifacts: [{ kind: guard.OFFICE_KIND, id: 'artifact-office-2', version: 4 }],
    inspectOfficeArtifact: () => ({ verified: true, taskId: 'task-office-2', version: 4 }),
  });
  check('产物存储归属与任务不一致不得交付', inspectedOwnerMismatch.delivered === false, inspectedOwnerMismatch.state);

  const prepared = guard.verifyDelivery({
    intent: officeIntent,
    receipts: [{ name: 'office_generate', ok: true, prepared: true, taskId: 'task-office-1', groupKey: 'g1' }],
    getTask: () => officeTask,
  });
  check('已准备但未提交不算已交付', prepared.state === 'prepared' && prepared.delivered === false, prepared.state);

  const preparedThenFailed = guard.verifyDelivery({
    intent: officeIntent,
    receipts: [
      { name: 'office_generate', ok: true, prepared: true, taskId: 'task-office-1', groupKey: 'g1' },
      { name: 'office_generate', ok: false, code: 'office_worker_failed', taskId: 'task-office-1' },
    ],
    getTask: () => ({ ...officeTask, status: 'failed' }),
  });
  check('准备后失败如实标记失败', preparedThenFailed.delivered === false && preparedThenFailed.state === 'prepared_failed', preparedThenFailed.state);

  const submitted = guard.verifyDelivery({
    intent: officeIntent,
    receipts: [{ name: 'office_generate', ok: true, prepared: true, taskId: 'task-office-1', groupKey: 'g1' }],
    getTask: () => ({ ...officeTask, status: 'completed' }),
    artifacts: [{ kind: 'office.bundle.v1', taskId: 'task-office-1', version: 3, verified: true }],
  });
  check('任务关联且版本校验通过才算交付', submitted.state === 'delivered' && submitted.delivered === true, submitted.state);

  const historical = guard.verifyDelivery({
    intent: officeIntent,
    receipts: [{ name: 'office_generate', ok: true, prepared: true, taskId: 'task-office-1', groupKey: 'g2' }],
    getTask: () => ({ ...officeTask, status: 'completed' }),
    artifacts: [{ kind: 'office.bundle.v1', taskId: 'task-office-2', version: 1, verified: true }],
  });
  check('历史同名产物不算本轮交付', historical.delivered === false, historical.state);

  const patched = guard.applyDeliveryToReply('附件已经生成好了。', { intent: officeIntent, delivery: prepared });
  check('仅准备时对外回复不声称已交付', patched.patched === true && patched.reply.includes('尚未') && !patched.reply.includes('已经生成好了'), patched.reply);

  // 三审：派发回执必须按自己的 taskId 回查终态，失败/取消/超时/恢复不能再等待。
  const failedDelegateTask = {
    taskId: 'task-office-failed',
    taskType: 'office.file.generate',
    status: 'failed',
    errorCode: 'office_delivery_missing',
    expectedDeliverables: ['office.bundle.v1'],
  };
  const failedTerminal = guard.verifyDelivery({
    intent: officeIntent,
    receipts: [{ name: 'delegate_to_bot', ok: true, taskId: 'task-office-failed', taskType: 'office.file.generate', expectedDeliverables: ['office.bundle.v1'] }],
    getTask: id => (id === 'task-office-failed' ? failedDelegateTask : null),
  });
  check(
    '派发任务终态失败不再报等待',
    failedTerminal.state === 'failed' &&
      failedTerminal.delivered === false &&
      failedTerminal.office.taskId === 'task-office-failed' &&
      failedTerminal.office.resultPending === false &&
      failedTerminal.failedCodes.includes('office_delivery_missing'),
    JSON.stringify(failedTerminal)
  );
  check(
    '终态失败回复不承诺稍后交付',
    !guard.applyDeliveryToReply('任务完成后会把结果发回本会话。', { intent: officeIntent, delivery: failedTerminal }).reply.includes('任务完成后'),
    failedTerminal.reason
  );

  const recoveryTask = { ...failedDelegateTask, taskId: 'task-office-recovery', status: 'recovery', errorCode: 'recovery_uncertain_side_effects' };
  const recovery = guard.verifyDelivery({
    intent: officeIntent,
    receipts: [{ name: 'delegate_to_bot', ok: true, taskId: 'task-office-recovery', taskType: 'office.file.generate', expectedDeliverables: ['office.bundle.v1'] }],
    getTask: id => (id === 'task-office-recovery' ? recoveryTask : null),
  });
  check('恢复终态按仓库语义不再等待', recovery.state === 'failed' && recovery.reason === 'office_task_recovery' && recovery.office.resultPending === false, JSON.stringify(recovery));

  const retryingTask = { ...failedDelegateTask, taskId: 'task-office-retrying', status: 'retrying' };
  const retrying = guard.verifyDelivery({
    intent: officeIntent,
    receipts: [{ name: 'delegate_to_bot', ok: true, taskId: 'task-office-retrying', taskType: 'office.file.generate', expectedDeliverables: ['office.bundle.v1'] }],
    getTask: id => (id === 'task-office-retrying' ? retryingTask : null),
  });
  check('retrying 是恢复中而非终态', retrying.state === 'dispatched_pending' && retrying.office.stage === 'retrying', JSON.stringify(retrying));

  const completedUnverified = guard.verifyDelivery({
    intent: officeIntent,
    receipts: [{ name: 'delegate_to_bot', ok: true, taskId: 'task-office-unverified', taskType: 'office.file.generate', expectedDeliverables: ['office.bundle.v1'] }],
    getTask: id => (id === 'task-office-unverified'
      ? { taskId: id, taskType: 'office.file.generate', status: 'completed', expectedDeliverables: ['office.bundle.v1'] }
      : null),
  });
  check(
    '完成但产物未核验不得伪装等待',
    completedUnverified.state === 'completed_unverified' &&
      completedUnverified.delivered === false &&
      completedUnverified.office.resultPending === false,
    JSON.stringify(completedUnverified)
  );

  const multiDelegates = guard.verifyDelivery({
    intent: officeIntent,
    receipts: [
      { name: 'delegate_to_bot', ok: true, taskId: 'task-office-failed', taskType: 'office.file.generate', expectedDeliverables: ['office.bundle.v1'] },
      { name: 'delegate_to_bot', ok: true, taskId: 'task-office-ok', taskType: 'office.file.generate', expectedDeliverables: ['office.bundle.v1'] },
    ],
    getTask: id => {
      if (id === 'task-office-failed') return failedDelegateTask;
      if (id === 'task-office-ok') {
        return {
          taskId: id,
          taskType: 'office.file.generate',
          status: 'completed',
          expectedDeliverables: ['office.bundle.v1'],
          result: { artifacts: [{ kind: 'office.bundle.v1', taskId: id, version: 7, verified: true }] },
        };
      }
      return null;
    },
  });
  check(
    '多派发只取本任务已核验产物，不串用失败任务状态',
    multiDelegates.state === 'delivered' &&
      multiDelegates.office.taskId === 'task-office-ok' &&
      multiDelegates.office.version === 7,
    JSON.stringify(multiDelegates)
  );

  ORIG_LOG('\nC. taskType 接线与策略迁移');
  const agentPolicy = require(path.join(SERVER, 'agent-policy.js'));
  const defaultPolicy = agentPolicy.getPolicy();
  check('新默认策略包含分档配置', Boolean(defaultPolicy.budgets && defaultPolicy.budgets.tiers));

  const agentRuntimePath = path.join(SERVER, 'agent-runtime.js');
  let captured = null;
  require.cache[agentRuntimePath] = {
    id: agentRuntimePath,
    filename: agentRuntimePath,
    loaded: true,
    exports: {
      getSharedBudgetTiers: require(agentRuntimePath).getSharedBudgetTiers,
      runAgentTurn: async options => {
        captured = options;
        return {
          rawReply: '整理完成。',
          toolSteps: [],
          rounds: 1,
          stopReason: null,
          usage: null,
          artifacts: [],
          runId: 'run_stub',
          model: { providerId: 'stub', modelId: 'stub' },
        };
      },
    },
  };

  const apiConfigs = require(path.join(SERVER, 'api-configs.js'));
  const config = require(path.join(SERVER, 'agents', 'config.js'));
  const credentials = require(path.join(SERVER, 'agents', 'credentials.js'));
  const agentsRuntime = require(path.join(SERVER, 'agents', 'runtime.js'));
  const addedProvider = apiConfigs.addModelProvider({
    name: 'PR304 Stub Provider',
    baseUrl: 'http://127.0.0.1:1/v1',
    apiKey: 'stub-key',
    models: [
      { id: 'stub-model', name: 'Stub Model', capabilities: { tools: true, vision: false } },
    ],
  });
  const providerId = addedProvider.provider.id;
  config.updateConfig('memory', {
    enabled: true,
    modelProfile: { providerId, modelId: 'stub-model', temperature: 0.2, maxTokens: 128, timeoutMs: 90000 },
  });
  const credential = credentials.putCredential({ botId: 'memory', providerId, apiKey: 'stub-key' });
  config.setCredentialId('memory', credential.credentialId);

  await agentsRuntime.execute({
    botId: 'memory',
    messages: [{ role: 'user', content: '整理资料并给出结论' }],
    userText: '整理资料并给出结论',
    taskType: 'workspace.file',
    budget: { maxRounds: 3, maxToolCalls: 6, maxReadOnlyRetries: 1, generatePlan: false },
    mode: 'direct_chat',
  });
  check('execute 实际向 runAgentTurn 传递 taskType', captured && captured.taskType === 'workspace.file', captured && captured.taskType);
  check('文件任务策略带 tiers 且尊重显式低轮数', Boolean(captured && captured.policy && captured.policy.budgets && captured.policy.budgets.tiers && captured.policy.budgets.tiers.fileDelivery.maxRounds === 3), JSON.stringify(captured && captured.policy && captured.policy.budgets));
  check('显式低工具上限继续优先', Boolean(captured && captured.policy && captured.policy.tools.maxToolCalls === 6), captured && captured.policy && captured.policy.tools.maxToolCalls);
  evidence.push({ case: 'taskType 接线', before: 'execute 未传 taskType，goal 无文件关键词 → standard', after: captured.taskType });

  const legacyPolicy = JSON.parse(JSON.stringify(defaultPolicy));
  legacyPolicy.budgets.tiers = null;
  fs.writeFileSync(path.join(DATA_DIR, 'agent-policy.json'), JSON.stringify({
    schemaVersion: 1,
    revision: 1,
    updatedAt: new Date().toISOString(),
    policy: legacyPolicy,
  }));
  for (const key of Object.keys(require.cache)) {
    if (key.endsWith(`${path.sep}server${path.sep}agent-policy.js`)) delete require.cache[key];
  }
  // 模拟重启时同步重载持有策略的运行时，保留模型桩。
  const stub = require.cache[agentRuntimePath];
  delete require.cache[agentRuntimePath];
  stub.exports.getSharedBudgetTiers = require(agentRuntimePath).getSharedBudgetTiers;
  require.cache[agentRuntimePath] = stub;
  captured = null;
  await agentsRuntime.execute({
    botId: 'memory',
    messages: [{ role: 'user', content: '整理资料并给出结论' }],
    userText: '整理资料并给出结论',
    taskType: 'workspace.file',
    budget: { maxRounds: 3, maxToolCalls: 6, maxReadOnlyRetries: 1, generatePlan: false },
    mode: 'direct_chat',
  });
  check('旧策略不自动升级到分档', Boolean(captured && captured.policy && captured.policy.budgets && !captured.policy.budgets.tiers), JSON.stringify(captured && captured.policy && captured.policy.budgets));
  check('读取回验：旧策略仍为 3 轮', Boolean(captured && captured.policy.budgets.maxRounds === 3), captured && captured.policy.budgets.maxRounds);

  ORIG_LOG('\nD. 聊天交付意图、格式核验与工具回执事实');
  const formatCases = [
    { text: '总结一份内容大纲，以PDF的格式给我', format: 'pdf' },
    { text: '把这份大纲整理成 PDF 发我', format: 'pdf' },
    { text: '用 Word 格式给我一份交付稿', format: 'word' },
    { text: '做成 Excel 表格发我', format: 'excel' },
  ];
  for (const item of formatCases) {
    const detected = guard.detectDeliveryIntent(item.text);
    check(
      `格式交付被识别：${item.text}`,
      detected.kind === 'officeAttachment' &&
        detected.required === true &&
        detected.officeFormats.includes(item.format),
      JSON.stringify({ kind: detected.kind, formats: detected.officeFormats, reason: detected.reason })
    );
  }
  const exactFormatCases = [
    ['把这份 PDF 总结成 Word 发我', ['word']],
    ['读取 Word 文件，整理成 PDF 发我', ['pdf']],
    ['请比较 Word 和 Excel，生成 PDF 报告', ['pdf']],
    ['请生成 PDF，不要生成 Word', ['pdf']],
    ['请生成 PDF 不要生成 Word', ['pdf']],
    ['请把这份材料整理成 PDF，别发 Word', ['pdf']],
    ['请生成 Word 和 PDF', ['word', 'pdf']],
  ];
  for (const [message, formats] of exactFormatCases) {
    const intent = guard.detectDeliveryIntent(message);
    check(
      `只要求目标格式：${message}`,
      intent.required && JSON.stringify(intent.officeFormats) === JSON.stringify(formats),
      JSON.stringify(intent.officeFormats)
    );
  }
  const nonDeliveryCases = [
    { text: '总结这个 PDF', expected: 'none' },
    { text: '不要生成 PDF 文件', expected: 'draftOnly' },
    { text: '能生成 PDF 吗', expected: 'none' },
    { text: '你现在能生成PDF吗', expected: 'none' },
    { text: '你能生成PDF吗，先别动手', expected: 'none' },
    { text: '你会做Excel吗', expected: 'none' },
    { text: 'PDF怎么生成', expected: 'none' },
    { text: '只问能不能做PPT，不要生成', expected: 'none' },
    { text: '只给我文字', expected: 'draftOnly' },
  ];
  for (const item of nonDeliveryCases) {
    const detected = guard.detectDeliveryIntent(item.text);
    check(
      `反例不触发交付：${item.text}`,
      detected.required === false && detected.kind === item.expected,
      JSON.stringify({ kind: detected.kind, reason: detected.reason })
    );
  }
  const politeRequest = guard.detectDeliveryIntent('能否把这份大纲生成 PDF 后发我');
  check(
    '带能力词的交付请求不被误判为能力问句',
    politeRequest.kind === 'officeAttachment' && politeRequest.officeFormats.includes('pdf'),
    JSON.stringify({ kind: politeRequest.kind, reason: politeRequest.reason })
  );
  const attachedDocumentConvert = guard.detectDeliveryIntent('能帮我把这份文档转成PDF吗？');
  check(
    '已有附件的明确转换问句保留办公交付流程',
    attachedDocumentConvert.kind === 'officeAttachment' &&
      attachedDocumentConvert.officeDeliveryRequested === true &&
      attachedDocumentConvert.officeFormats.includes('pdf'),
    JSON.stringify({
      kind: attachedDocumentConvert.kind,
      officeDeliveryRequested: attachedDocumentConvert.officeDeliveryRequested,
      formats: attachedDocumentConvert.officeFormats,
    })
  );
  check(
    '纯咨询和说明性问题在执行入口判定为禁写',
    nonDeliveryCases.slice(2, 7).every(item => guard.isFileExecutionForbidden(item.text))
  );
  check(
    '明确生成请求不会被执行入口拦截',
    !guard.isFileExecutionForbidden('帮我生成一份PDF') &&
      !guard.isFileExecutionForbidden('能帮我把这份文档转成PDF吗？')
  );
  const existingDoc = guard.detectDeliveryIntent('帮我总结这个 PDF 文件');
  check(
    '已有文档的阅读请求不触发办公纠偏',
    existingDoc.kind === 'officeAttachment' && existingDoc.officeDeliveryRequested === false,
    JSON.stringify({
      kind: existingDoc.kind,
      officeDeliveryRequested: existingDoc.officeDeliveryRequested,
    })
  );
  evidence.push({
    case: '以 PDF 格式交付',
    before: 'none / required=false / no_file_request',
    after: `${guard.detectDeliveryIntent('总结一份内容大纲，以PDF的格式给我').kind} / officeFormats=pdf`,
  });
  evidence.push({
    case: '能力问句与否定句',
    before: '能生成 PDF 吗 → officeAttachment；不要生成 PDF 文件 → officeAttachment',
    after: 'ambiguous_capability_question / draft_only_or_refused_save',
  });

  const pdfIntent = guard.detectDeliveryIntent('总结一份内容大纲，以PDF的格式给我');
  const officeCorrection = guard.buildCorrectiveInstruction({
    intent: pdfIntent,
    verification: { state: 'missing', failedCodes: [] },
    remainingRounds: 4,
    userText: '总结一份内容大纲，以PDF的格式给我',
  });
  check(
    '办公纠偏要求走 delegate_to_bot + office.file.generate 且带格式与原话',
    officeCorrection.includes('delegate_to_bot') &&
      officeCorrection.includes('office.file.generate') &&
      officeCorrection.includes('PDF') &&
      officeCorrection.includes('总结一份内容大纲') &&
      officeCorrection.includes('context') &&
      officeCorrection.includes('不能留空') &&
      officeCorrection.includes('不要自己直接生成文件'),
    officeCorrection.slice(0, 120)
  );

  const formatMismatch = guard.verifyDelivery({
    intent: pdfIntent,
    receipts: [{ name: 'office_generate', ok: true, prepared: true, taskId: 'task-format-1', groupKey: 'gf' }],
    getTask: () => ({ taskId: 'task-format-1', taskType: 'office.file.generate', status: 'completed' }),
    artifacts: [{ kind: guard.OFFICE_KIND, id: 'artifact-format-1', version: 1 }],
    inspectOfficeArtifact: (ref, ownerTaskId) => ({
      verified: true,
      taskId: ownerTaskId,
      version: ref.version,
      fileCount: 1,
      fileFormats: ['docx'],
    }),
  });
  check(
    '明确要求 PDF 但产物是 docx 时不算交付',
    formatMismatch.state === 'format_mismatch' &&
      formatMismatch.delivered === false &&
      formatMismatch.missingFormats.includes('pdf') &&
      formatMismatch.actualFormats.includes('docx'),
    JSON.stringify({ state: formatMismatch.state, missing: formatMismatch.missingFormats, actual: formatMismatch.actualFormats })
  );
  const mismatchReply = guard.applyDeliveryToReply('附件已经生成好了。', {
    intent: pdfIntent,
    delivery: formatMismatch,
  });
  check(
    '格式不符的回复改写为如实说明',
    mismatchReply.patched === true && mismatchReply.reply.includes('格式') && mismatchReply.reply.includes('PDF'),
    mismatchReply.reply
  );

  const formatMatched = guard.verifyDelivery({
    intent: pdfIntent,
    receipts: [{ name: 'office_generate', ok: true, prepared: true, taskId: 'task-format-2', groupKey: 'gp' }],
    getTask: () => ({ taskId: 'task-format-2', taskType: 'office.file.generate', status: 'completed' }),
    artifacts: [{ kind: guard.OFFICE_KIND, id: 'artifact-format-2', version: 2 }],
    inspectOfficeArtifact: (ref, ownerTaskId) => ({
      verified: true,
      taskId: ownerTaskId,
      version: ref.version,
      fileCount: 1,
      fileFormats: ['pdf'],
    }),
  });
  check('格式覆盖要求时正常交付', formatMatched.state === 'delivered' && formatMatched.delivered === true, formatMatched.state);

  const denial = '本轮未执行任何工具，无法确认附件。';
  const denialFacts = guard.applyToolReceiptFacts(denial, {
    receipts: [
      { name: 'knowledge_search', ok: true },
      { name: 'knowledge_search', ok: true },
      { name: 'workspace_list', ok: true },
      { name: 'knowledge_search', ok: false, code: 'retrieval_failed' },
    ],
    delivery: { required: true, kind: 'officeAttachment', state: 'missing' },
  });
  check(
    '正文否认工具但回执成功时追加真实回执事实',
    denialFacts.patched === true &&
      denialFacts.reply.startsWith('【工具回执】') &&
      denialFacts.reply.includes('knowledge_search') &&
      denialFacts.reply.includes('workspace_list') &&
      denialFacts.reply.includes('失败 1 次') &&
      denialFacts.reply.includes('未派发') &&
      denialFacts.reply.endsWith(denial),
    denialFacts.reply
  );
  const noReceipts = guard.applyToolReceiptFacts(denial, { receipts: [], delivery: { required: true, kind: 'officeAttachment', state: 'missing' } });
  check('没有成功回执时不改正常聊天', noReceipts.patched === false && noReceipts.reply === denial);
  const normalReply = guard.applyToolReceiptFacts('已经帮你查到三条记录。', {
    receipts: [{ name: 'knowledge_search', ok: true }],
    delivery: { required: false, state: 'not_required' },
  });
  check('正常回复不被追加回执段', normalReply.patched === false && normalReply.reply === '已经帮你查到三条记录。');

  ORIG_LOG('\nE. 办公任务工具优先级');
  const manifestModule = require(path.join(SERVER, 'agents', 'manifest.js'));
  const executorVisible = manifestModule
    .getManifest('executor')
    .toolAllowlist.filter(name => name !== 'memory_remember');
  const officeTools = manifestModule.prioritizeTaskTools(
    executorVisible,
    'office.file.generate',
    6
  );
  check(
    '6 个工具上限内仍保留 office_generate',
    officeTools.length === 6 && officeTools.includes('office_generate'),
    officeTools.join(',')
  );
  const workspaceTools = manifestModule.prioritizeTaskTools(executorVisible, 'workspace.file', 6);
  check(
    '非办公任务保持原顺序',
    workspaceTools.join(',') === executorVisible.slice(0, 6).join(','),
    workspaceTools.join(',')
  );
  const officePolicy = agentsRuntime.buildPolicy({
    config: { toolAllowlist: executorVisible, modelProfile: { timeoutMs: 60000 } },
    allowedTools: executorVisible,
    toolsSupported: true,
    budget: null,
    taskType: 'office.file.generate',
  });
  check(
    'buildPolicy 在办公任务下保留 office_generate',
    officePolicy.tools.allowedTools.includes('office_generate'),
    officePolicy.tools.allowedTools.join(',')
  );

  ORIG_LOG(`\n[agent-pr304-evidence] ${JSON.stringify(evidence)}`);
  ORIG_LOG(`\n结果：${passed} 通过，${failed} 失败`);
  if (failures.length) {
    ORIG_LOG('失败明细：');
    for (const item of failures) ORIG_LOG(`  - ${item}`);
  }
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch (_) {
    /* Windows 占用：忽略 */
  }
  process.exit(failed === 0 ? 0 : 1);
}

main().catch(error => {
  console.log = ORIG_LOG;
  ORIG_LOG(`结果：${passed} 通过，${failed + 1} 失败`);
  ORIG_LOG(`专项运行异常：${error && error.stack ? error.stack : error}`);
  process.exit(1);
});
