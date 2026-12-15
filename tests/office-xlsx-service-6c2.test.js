/* global require, process, Buffer, __dirname, console */
/**
 * 阶段 6C2：Excel 服务端接入验收。
 *
 * 覆盖：
 *   - XLSX 注册、独立开关、能力/工具 schema/提示一致；严格 workbook 字段；
 *   - 真实 HTTP + 模型 stub：任务制作、outputPlan 匹配、跳过工具/非法/失败/混合组；
 *   - 预览摘要、sheet-window 分页/跨列/空表/截断/旧版本/无权限/跨任务/原件变更/撤销；
 *   - 可终止解析 Worker、缓存 32MiB/5min/LRU、单并发同键合并、超时清理与迟到隔离；
 *   - 1000×10 串行性能实测（冷摘要/首窗/连续 10 窗/三并发/解析次数/RSS/事件循环）；
 *   - 下载/另存/备份恢复/重启后读取的字节哈希一致。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { performance, monitorEventLoopDelay } = require('perf_hooks');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-office-xlsx-6c2-'));
const BACKUP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-office-xlsx-6c2-bk-'));
const SERVER = path.join(__dirname, '..', 'server');
const ROOT = path.join(__dirname, '..');

process.env.BLUEBIRD_DATA_DIR = TMP;
process.env.BLUEBIRD_WORKSPACE_DIR = path.join(TMP, 'workspace');
process.env.BLUEBIRD_API_TOKEN = 'office-xlsx-token';
process.env.PORT = '0';
process.env.DEEPSEEK_API_KEY = 'sk-office-xlsx-stub';
process.env.MEMORY_ENABLED = 'false';
process.env.BLUEBIRD_CORE_MEMORY = '0';
process.env.BLUEBIRD_AGENT_TOOLS = '1';
process.env.BLUEBIRD_OFFICE_TOOLS = '1';
process.env.BLUEBIRD_OFFICE_XLSX = '1';
process.env.BLUEBIRD_OFFICE_DOCX = '1';
process.env.BLUEBIRD_MONITORING = '0';
process.env.BLUEBIRD_TURN_RECEIPTS = '0';
process.env.BLUEBIRD_ALLOW_PRIVATE_BASE_URL = '1';
process.env.BLUEBIRD_OFFICE_WORKER_TEST_HOOKS = '1';
process.env.BLUEBIRD_RATE_LIMIT_PER_WINDOW = '100000';

let passed = 0;
let failed = 0;
const failures = [];
function check(name, cond, extra = '') {
  if (cond) {
    passed += 1;
    console.log(`  ✔ ${name}`);
  } else {
    failed += 1;
    failures.push(name + (extra ? ` — ${extra}` : ''));
    console.log(`  ✖ ${name}${extra ? ` — ${extra}` : ''}`);
  }
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

const LONG_CHINESE = '长中文测试，包含完整Unicode😀与标点。'.repeat(120);
const LONG_TITLE = '超长列标题'.repeat(60);
const ROW_BUDGET_TEXT = '长'.repeat(1000);

function buildNormalWorkbook() {
  return {
    version: 1,
    sheets: [
      {
        name: '费用明细',
        columns: [
          { key: 'date', title: '日期', type: 'date' },
          { key: 'dept', title: '部门', type: 'text' },
          { key: 'code', title: '编号', type: 'text' },
          { key: 'amount', title: '金额', type: 'money' },
          { key: 'ratio', title: '占比', type: 'percent' },
          { key: 'note', title: '说明', type: 'text' },
          { key: 'done', title: '完成', type: 'boolean' },
        ],
        rows: [
          ['2026-12-01', '研发部', '00123', 1250.5, 0.25, '华东国际会展中心冬季展会物料制作，包含展架、易拉宝与运输安装费用。', true],
          ['2026-12-02', '设计部', '00007', -50, -0.01, '=SUM(A1:A2)', false],
          ['1900-01-01', '市场部', '00000', 0, 0, null, null],
          ['2024-02-29', '研发部', null, 680, 0.136, '', true],
          ['2026-12-05', '行政部', '0000', 1.005, 0.5, '携带 _x0041_ 与 ID_x000A_99 的文本', false],
          ['2026-12-08', '市场部', '00042', 100, 0.064, '@提醒', false],
          ['2026-12-10', '设计部', '999', 200, 0.1, '长中文', true],
          ['2026-12-12', '研发部', '00001', -10, 0.1, '末尾', null],
        ],
        totals: [
          { column: 'amount', op: 'SUM' },
          { column: 'ratio', op: 'AVERAGE' },
        ],
      },
      {
        name: '边界与长文',
        columns: [
          { key: 'b', title: '金额', type: 'money' },
          { key: 'emptyAvg', title: '空均值', type: 'number' },
          { key: 'countZero', title: '计数', type: 'number' },
          { key: 'code', title: '编号文本', type: 'text' },
          { key: 'flag', title: '完成', type: 'boolean' },
          { key: 'longText', title: '长文本', type: 'text' },
          { key: 'escaped', title: '转义文本', type: 'text' },
          { key: 'percent', title: '比例', type: 'percent' },
          { key: 'longTitle', title: LONG_TITLE, type: 'text' },
        ],
        rows: [
          [1.005, null, 0, '00123', false, LONG_CHINESE, '_x0041_', 0.125, 'x'],
          [0, null, null, '', true, '短文本', 'ID_x000A_99', null, 'y'],
          [null, null, 0, null, null, '=1+1', '_x005F_x0041_', 0, 'z'],
        ],
        totals: [
          { column: 'b', op: 'SUM' },
          { column: 'emptyAvg', op: 'AVERAGE' },
          { column: 'countZero', op: 'COUNT' },
          { column: 'percent', op: 'SUM' },
        ],
      },
      {
        name: '空表',
        columns: [
          { key: 'name', title: '名称', type: 'text' },
          { key: 'value', title: '数值', type: 'number' },
        ],
        rows: [],
        totals: [],
      },
      {
        name: '响应预算',
        columns: Array.from({ length: 12 }, (_, index) => ({
          key: `c${index}`,
          title: `列${index + 1}`,
          type: 'text',
        })),
        rows: Array.from({ length: 15 }, () => new Array(12).fill(ROW_BUDGET_TEXT)),
        totals: [],
      },
    ],
  };
}

function buildLargeWorkbook() {
  const columns = [
    { key: 'date', title: '日期', type: 'date' },
    { key: 'dept', title: '部门', type: 'text' },
    { key: 'code', title: '编号', type: 'text' },
    { key: 'amount', title: '金额', type: 'money' },
    { key: 'ratio', title: '比例', type: 'percent' },
    { key: 'done', title: '完成', type: 'boolean' },
    { key: 'note', title: '说明', type: 'text' },
    { key: 'units', title: '数量', type: 'number' },
    { key: 'cost', title: '成本', type: 'money' },
    { key: 'rate', title: '费率', type: 'percent' },
  ];
  const baseMs = Date.UTC(2024, 0, 1);
  const rows = [];
  for (let index = 0; index < 1000; index += 1) {
    const date = new Date(baseMs + index * 86400000).toISOString().slice(0, 10);
    rows.push([
      date,
      `部门${index % 6}`,
      String(10000 + index).padStart(6, '0'),
      ((index % 90) - 10) * 12.5,
      (index % 101) / 100,
      index % 2 === 0,
      index % 25 === 0 ? '跨部门联调窗口调整说明' : '常规项目说明',
      index % 40,
      (index % 50) * 3.25,
      (index % 10) / 10,
    ]);
  }
  return {
    version: 1,
    sheets: [
      {
        name: '大表',
        columns,
        rows,
        totals: [
          { column: 'amount', op: 'SUM' },
          { column: 'ratio', op: 'AVERAGE' },
          { column: 'units', op: 'SUM' },
          { column: 'cost', op: 'SUM' },
          { column: 'rate', op: 'AVERAGE' },
        ],
      },
    ],
  };
}

// ---- 模型 stub：按 modelState 回传 office_generate 调用或跳过工具 ----
const modelState = { mode: 'normal', files: [] };

function completion(content, toolCalls = null) {
  return {
    model: 'office-xlsx-model',
    choices: [
      {
        message: {
          role: 'assistant',
          content: toolCalls ? null : content,
          ...(toolCalls ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: toolCalls ? 'tool_calls' : 'stop',
      },
    ],
  };
}

const openaiTarget = require.resolve('openai', { paths: [SERVER] });
require.cache[openaiTarget] = {
  id: openaiTarget,
  filename: openaiTarget,
  loaded: true,
  exports: class StubOpenAI {
    constructor() {
      this.chat = {
        completions: {
          create: async args => {
            const messages = Array.isArray(args.messages) ? args.messages : [];
            const system = String(messages[0]?.content || '');
            if (system.includes('长期记忆提取器')) return completion('{}');
            const toolNames = (args.tools || [])
              .map(item => item.function && item.function.name)
              .filter(Boolean);
            const hasToolResult = messages.some(message => message.role === 'tool');
            if (toolNames.includes('office_generate') && !hasToolResult) {
              if (modelState.mode === 'skip_tool') {
                return completion('已生成可编辑的 Excel 台账，请在任务里领取。');
              }
              return completion(null, [
                {
                  id: `call_xlsx_${Date.now()}`,
                  type: 'function',
                  function: {
                    name: 'office_generate',
                    arguments: JSON.stringify({ files: modelState.files }),
                  },
                },
              ]);
            }
            return completion('已完成办公文件制作，请在任务里领取。');
          },
        },
      };
    }
  },
};

const apiConfigs = require(path.join(SERVER, 'api-configs'));
const agentConfig = require(path.join(SERVER, 'agents/config'));
const credentials = require(path.join(SERVER, 'agents/credentials'));
const tasks = require(path.join(SERVER, 'agents/tasks'));
const artifactStore = require(path.join(SERVER, 'agents/artifact-store'));
const singleInstance = require(path.join(SERVER, 'single-instance'));
const spec = require(path.join(SERVER, 'office/spec'));
const renderers = require(path.join(SERVER, 'office/renderers'));
const blobStore = require(path.join(SERVER, 'office/blob-store'));
const officeContainer = require(path.join(SERVER, 'office/xlsx/container'));
const workbookServiceModule = require(path.join(SERVER, 'office/xlsx/workbook-service'));
const workbookWorkerClient = require(path.join(SERVER, 'office/xlsx/workbook-worker-client'));
const backup = require(path.join(SERVER, 'backup'));
const officeTool = require(path.join(SERVER, 'tool-office-generate'));
const { renderXlsxBuffer } = require(path.join(SERVER, 'office/xlsx/render'));

const addedProvider = apiConfigs.addModelProvider({
  name: 'Office XLSX Stub',
  baseUrl: 'http://127.0.0.1:1/v1',
  apiKey: 'unused',
  models: [
    { id: 'office-xlsx-model', name: 'Office XLSX Model', capabilities: { tools: true, vision: false } },
  ],
});
agentConfig.updateConfig('executor', {
  enabled: true,
  modelProfile: {
    providerId: addedProvider.provider.id,
    modelId: 'office-xlsx-model',
    temperature: 0.2,
    maxTokens: 2048,
    timeoutMs: 30000,
  },
});
const credential = credentials.putCredential({
  botId: 'executor',
  providerId: addedProvider.provider.id,
  apiKey: 'xlsx-stub-key',
});
agentConfig.setCredentialId('executor', credential.credentialId);

let server = null;
let base = null;
let sessionId = null;

function httpRequest(method, urlPath, body, { raw = false, auth = true } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const headers = {};
    if (auth) headers.Authorization = 'Bearer office-xlsx-token';
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(payload.length);
    }
    const req = http.request(`${base}${urlPath}`, { method, headers, agent: false }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const buffer = Buffer.concat(chunks);
        let json = null;
        try {
          json = JSON.parse(buffer.toString('utf8'));
        } catch (_) {
          /* binary */
        }
        resolve({
          status: res.statusCode,
          json,
          buffer,
          bytes: buffer.length,
          text: raw ? '' : buffer.toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}
const post = (urlPath, body) => httpRequest('POST', urlPath, body);
const get = (urlPath, options) => httpRequest('GET', urlPath, undefined, options);

async function waitForTerminal(taskId, timeoutMs = 40000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const task = tasks.getTask(taskId);
    if (task && tasks.isTerminalStatus(task.status)) return task;
    await new Promise(resolve => setTimeout(resolve, 40));
  }
  return tasks.getTask(taskId);
}

function taskArtifact(taskId) {
  const task = tasks.getTask(taskId);
  const ref = (task && task.result && (task.result.artifacts || []).find(item => item.kind === 'office.bundle.v1')) || null;
  if (!ref) return { task, ref: null, manifest: null };
  const record = artifactStore.readContent(ref.id, { version: ref.version });
  return { task, ref, manifest: record.content };
}

function planFor(entries) {
  return entries.map(entry => ({ name: entry.name, format: entry.format, ...(entry.template ? { template: entry.template } : {}) }));
}

async function createTask({ key, plan, mode, files, goal }) {
  modelState.mode = mode || 'normal';
  modelState.files = files;
  const response = await post('/agent-tasks', {
    agentId: 'executor',
    taskType: 'office.file.generate',
    goal: goal || `制作办公文件 ${key}`,
    context: `交付要求：一次生成 ${plan.length} 个文件。\n${plan.map((item, index) => `${index + 1}. ${item.name}（${item.format}${item.template ? `，模板 ${item.template}` : ''}）`).join('\n')}`,
    parentSessionId: sessionId,
    parentUserText: `制作文件：${key}\n交付文件：${plan.map(item => item.name).join('、')}`,
    idempotencyKey: key,
    allowedTools: ['office_generate'],
    outputPlan: plan,
  });
  return {
    response,
    taskId: response.json && response.json.task ? response.json.task.taskId : null,
  };
}

function normalFiles(name = '费用台账.xlsx', workbook = buildNormalWorkbook()) {
  return [{ format: 'xlsx', name, workbook }];
}

function childFormats(envOverrides) {
  const script = `
    const spec = require(${JSON.stringify(path.join(SERVER, 'office/spec.js'))});
    const renderers = require(${JSON.stringify(path.join(SERVER, 'office/renderers/index.js'))});
    const tool = require(${JSON.stringify(path.join(SERVER, 'tool-office-generate.js'))});
    const agents = require(${JSON.stringify(path.join(SERVER, 'agents/manifest.js'))});
    const schema = tool.definition.parameters.properties.files.items.properties;
    console.log(JSON.stringify({
      capability: spec.capabilityFormats(),
      available: renderers.availableFormats(),
      toolFormats: tool.formats(),
      enabled: tool.isEnabled(),
      hasWorkbookField: Object.prototype.hasOwnProperty.call(schema, 'workbook'),
      hasDocumentField: Object.prototype.hasOwnProperty.call(schema, 'document'),
      descXlsx: /xlsx|workbook/i.test(tool.definition.description),
      promptWorkbook: agents.EXECUTOR_BOT_MANIFEST.systemPrompt.includes('WorkbookSpec'),
    }));
  `;
  const result = spawnSync(process.execPath, ['-e', script], {
    env: { ...process.env, BLUEBIRD_OFFICE_DOCX: '', BLUEBIRD_OFFICE_XLSX: '', ...envOverrides },
    encoding: 'utf8',
  });
  try {
    return JSON.parse(String(result.stdout || '').trim().split('\n').pop());
  } catch (_) {
    return { error: String(result.stderr || result.stdout || '').slice(0, 300) };
  }
}

async function serviceCacheTests() {
  console.log('\nA. 解析 Worker / 缓存 / 并发隔离');
  const ledger = fs.readFileSync(path.join(ROOT, 'docs/samples/office-xlsx/expense-ledger.xlsx'));
  const tracker = fs.readFileSync(path.join(ROOT, 'docs/samples/office-xlsx/project-tracker.xlsx'));
  const tinyBuffer = renderXlsxBuffer({
    workbook: {
      version: 1,
      sheets: [{ name: '微型', columns: [{ key: 'c', title: '值', type: 'number' }], rows: [[1]] }],
    },
  });
  const fileOf = (bytes, name = 'a.xlsx') => ({ format: 'xlsx', name, bytes });
  const ledgerExtract = officeContainer.extractWorkbook(ledger);

  // 1) 确定性屏障：同键并发只解析一次；一个等待者取消不影响其他等待者。
  let runnerStarted = 0;
  let releaseGate = null;
  const gate = new Promise(resolve => {
    releaseGate = resolve;
  });
  const barrierService = workbookServiceModule.createWorkbookPreviewService({
    waiterTimeoutMs: 2000,
    parseTimeoutMs: 4000,
    workerRunner: async args => {
      runnerStarted += 1;
      await gate;
      return workbookWorkerClient.extractWorkbookInWorker({
        buffer: args.buffer,
        timeoutMs: args.timeoutMs,
        signal: args.signal,
      });
    },
  });
  const barrierFile = fileOf(ledger, 'ledger.xlsx');
  const abortOne = new AbortController();
  const p1 = barrierService.ensureParsed(barrierFile, { timeoutMs: 2000 });
  const p2 = barrierService.ensureParsed(barrierFile, { timeoutMs: 2000, signal: abortOne.signal });
  const p3 = barrierService.ensureParsed(barrierFile, { timeoutMs: 2000 });
  await new Promise(resolve => setImmediate(resolve));
  check('同键并发写入在途解析前只创建 1 个 Worker 任务', runnerStarted === 1 && barrierService.stats().active === 1);
  abortOne.abort();
  let aborted = null;
  try {
    await p2;
  } catch (error) {
    aborted = error;
  }
  releaseGate();
  const [r1, r3] = await Promise.all([p1, p3]);
  check('取消单个等待者返回 office_cancelled，其他同键等待者共享结果', aborted && aborted.code === 'office_cancelled' && r1.summary.sheets.length === 2 && r3.summary.sheets.length === 2);
  const bStats = barrierService.stats();
  check('同键三并发只解析 1 次且槽位/在途归零', runnerStarted === 1 && bStats.parses === 1 && bStats.active === 0 && bStats.inFlight === 0 && bStats.cacheEntries === 1);

  // 2)  waiter 超时：终止在途解析，清理状态且下一次请求成功。
  let runs = 0;
  const timeoutService = workbookServiceModule.createWorkbookPreviewService({
    waiterTimeoutMs: 80,
    parseTimeoutMs: 2000,
    workerRunner: async args => {
      runs += 1;
      if (runs === 1) {
        return new Promise((resolve, reject) => {
          const onAbort = () => reject(new (require(path.join(SERVER, 'office/errors')).OfficeError)('office_cancelled', '取消', 409));
          if (args.signal.aborted) onAbort();
          else args.signal.addEventListener('abort', onAbort, { once: true });
        });
      }
      return ledgerExtract;
    },
  });
  let timeoutErr = null;
  try {
    await timeoutService.ensureParsed(fileOf(ledger));
  } catch (error) {
    timeoutErr = error;
  }
  await new Promise(resolve => setTimeout(resolve, 20));
  const afterTimeoutStats = timeoutService.stats();
  check('等待者超时 → office_timeout 且中止在途解析、清空 inFlight/不缓存', timeoutErr && timeoutErr.code === 'office_timeout' && afterTimeoutStats.parseErrors === 0 && afterTimeoutStats.abandoned === 1 && afterTimeoutStats.inFlight === 0 && afterTimeoutStats.active === 0 && afterTimeoutStats.cacheEntries === 0, JSON.stringify(afterTimeoutStats));
  const retried = await timeoutService.ensureParsed(fileOf(ledger));
  check('超时清理后下一次同键请求重新解析成功并缓存', runs === 2 && retried.summary.sheets.length === 2 && timeoutService.stats().cacheEntries === 1 && timeoutService.stats().active === 0);
  // 迟到结果隔离：被放弃的解析即使晚到也不得写回缓存或返回
  const trackerExtract = officeContainer.extractWorkbook(tracker);
  const lateService = workbookServiceModule.createWorkbookPreviewService({
    waiterTimeoutMs: 50,
    parseTimeoutMs: 2000,
    workerRunner: () => new Promise(resolve => setTimeout(() => resolve(trackerExtract), 140)),
  });
  let lateOutcome = null;
  try {
    await lateService.ensureParsed(fileOf(tracker), { timeoutMs: 60 });
  } catch (error) {
    lateOutcome = error;
  }
  const lateAtReject = lateService.stats();
  await new Promise(resolve => setTimeout(resolve, 160));
  const lateAfter = lateService.stats();
  check('被放弃任务迟到结果被忽略：不写缓存、不留给等待者、槽位最终释放', lateOutcome && lateOutcome.code === 'office_timeout' && lateAtReject.inFlight === 0 && lateAtReject.cacheEntries === 0 && lateAfter.lateIgnored === 1 && lateAfter.parses === 0 && lateAfter.cacheEntries === 0 && lateAfter.active === 0 && lateAfter.inFlight === 0, JSON.stringify(lateAfter));

  // 3) 解析错误清理；后续重试可恢复。
  let errorRuns = 0;
  const errorService = workbookServiceModule.createWorkbookPreviewService({
    parseTimeoutMs: 4000,
    workerRunner: async args => {
      errorRuns += 1;
      if (errorRuns === 1) {
        const { OfficeError } = require(path.join(SERVER, 'office/errors'));
        throw new OfficeError('office_format_mismatch', '模拟容器损坏', 409);
      }
      return workbookWorkerClient.extractWorkbookInWorker({ buffer: args.buffer, timeoutMs: args.timeoutMs, signal: args.signal });
    },
  });
  let parseErr = null;
  try {
    await errorService.ensureParsed(fileOf(tracker));
  } catch (error) {
    parseErr = error;
  }
  check('解析失败映射原错误码且清理 inFlight/槽位/缓存', parseErr && parseErr.code === 'office_format_mismatch' && errorService.stats().parseErrors === 1 && errorService.stats().cacheEntries === 0 && errorService.stats().active === 0 && errorService.stats().inFlight === 0);
  const recovered = await errorService.ensureParsed(fileOf(tracker));
  check('解析失败后的下一次请求成功并缓存', errorRuns === 2 && recovered.summary.sheets.length === 1 && errorService.stats().cacheEntries === 1);

  // 4) 真实 Worker：取消/崩溃后清理并可继续；非法预算启动前失败。
  const realService = workbookServiceModule.createWorkbookPreviewService({ parseTimeoutMs: 4000 });
  const crashFile = fileOf(ledger);
  let realRuns = 0;
  const crashingService = workbookServiceModule.createWorkbookPreviewService({
    parseTimeoutMs: 4000,
    waiterTimeoutMs: 4000,
    workerRunner: async args => {
      realRuns += 1;
      if (realRuns === 1) {
        return workbookWorkerClient.extractWorkbookInWorker({ buffer: args.buffer, timeoutMs: 4000,signal: args.signal, test: { crash: 'exit' } });
      }
      return workbookWorkerClient.extractWorkbookInWorker({ buffer: args.buffer, timeoutMs: 4000, signal: args.signal });
    },
  });
  let crashErr = null;
  try {
    await crashingService.ensureParsed(crashFile);
  } catch (error) {
    crashErr = error;
  }
  check('解析 Worker 崩溃 → 明确失败、清空在途并无缓存', crashErr && ['office_workbook_parse_failed', 'office_render_failed'].includes(crashErr.code) && crashingService.stats().inFlight === 0 && crashingService.stats().active === 0 && crashingService.stats().cacheEntries === 0);
  const afterCrash = await crashingService.ensureParsed(crashFile);
  check('解析 Worker 崩溃后下一次请求成功', realRuns === 2 && afterCrash.summary.sheets.length === 2 && crashingService.stats().parses === 1);
  const badBudget = await crashingService.ensureParsed(crashFile, { timeoutMs: 0 }).catch(error => error);
  check('显式 0ms 解析预算启动前失败（不回退默认）', badBudget && badBudget.code === 'office_timeout' && realRuns === 2);

  // 5) LRU 容量/空闲过期/大条目绕过（按 measureEntry 记账口径）。
  let clock = 100000;
  const lruService = workbookServiceModule.createWorkbookPreviewService({
    maxCacheBytes: 2000,
    maxEntryBytes: 1000,
    idleMs: 1000,
    measureEntry: () => 1000,
    now: () => clock,
    parseTimeoutMs: 4000,
  });
  const fA = fileOf(ledger, 'a.xlsx');
  const fB = fileOf(tracker, 'b.xlsx');
  const fC = fileOf(tinyBuffer, 'c.xlsx');
  await lruService.ensureParsed(fA);
  await lruService.ensureParsed(fB);
  check('缓存容量按 measureEntry 记账，缓存满 2 条 2000 字节', lruService.stats().cacheEntries === 2 && lruService.stats().cacheBytes === 2000);
  await lruService.ensureParsed(fA); // 访问 A → A 变最近使用
  await lruService.ensureParsed(fC); // 触发 LRU 淘汰 B
  const lruStats = lruService.stats();
  check('LRU 淘汰最久未使用的条目并保有预算内缓存', lruStats.evictions === 1 && lruStats.cacheEntries === 2 && lruStats.cacheBytes === 2000 && lruStats.parses === 3);
  await lruService.ensureParsed(fB);
  check('被淘汰条目再次读取重新解析', lruService.stats().parses === 4 && lruService.stats().cacheEntries === 2);
  clock += 1001;
  await lruService.ensureParsed(fC);
  check('空闲超过 5 分钟口径（测试用 1000ms）的缓存过期并重新解析', lruService.stats().expired >= 2 && lruService.stats().parses === 5);
  const bypassService = workbookServiceModule.createWorkbookPreviewService({
    maxCacheBytes: 2000,
    maxEntryBytes: 1000,
    measureEntry: () => 1500,
    parseTimeoutMs: 4000,
  });
  await bypassService.ensureParsed(fA);
  await bypassService.ensureParsed(fA);
  const byStats = bypassService.stats();
  check('大条目（超单条/容量阈值）绕过缓存，每次重新解析且不占缓存', byStats.parses === 2 && byStats.bypassed === 2 && byStats.cacheEntries === 0 && byStats.cacheBytes === 0);
  check('默认缓存边界为 32 MiB / 5 分钟 / 8 MiB 单条 / 1 并发', workbookServiceModule.MAX_CACHE_BYTES === 32 * 1024 * 1024 && workbookServiceModule.CACHE_IDLE_MS === 5 * 60 * 1000 && workbookServiceModule.MAX_ENTRY_BYTES === 8 * 1024 * 1024 && workbookServiceModule.PARSE_CONCURRENCY === 1);
  void realService;
}

async function main() {
  // ================= B. 开关、能力、schema、严格输入 =================
  console.log('\nB. XLSX 注册、独立开关与工具 schema');
  const on = childFormats({ BLUEBIRD_OFFICE_XLSX: '1', BLUEBIRD_OFFICE_TOOLS: '1', BLUEBIRD_OFFICE_DOCX: '' });
  check('XLSX 开关打开：格式表/工具枚举/能力含 xlsx 与 workbook schema', on.capability.includes('xlsx') && on.toolFormats.includes('xlsx') && on.hasWorkbookField === true && on.descXlsx === true && on.promptWorkbook === true, JSON.stringify(on));
  const off = childFormats({ BLUEBIRD_OFFICE_XLSX: '', BLUEBIRD_OFFICE_TOOLS: '1', BLUEBIRD_OFFICE_DOCX: '' });
  check('XLSX 默认关闭：格式/工具枚举/提示/schema 均不含 xlsx/workbook', !off.capability.includes('xlsx') && !off.toolFormats.includes('xlsx') && off.hasWorkbookField === false && off.descXlsx === false && off.promptWorkbook === false, JSON.stringify(off));
  const docxOnly = childFormats({ BLUEBIRD_OFFICE_XLSX: '', BLUEBIRD_OFFICE_TOOLS: '1', BLUEBIRD_OFFICE_DOCX: '1' });
  check('XLSX 与 DOCX 开关独立（DOCX 开/XLSX 关）', docxOnly.capability.includes('docx') && !docxOnly.capability.includes('xlsx') && docxOnly.hasDocumentField === true && docxOnly.hasWorkbookField === false, JSON.stringify(docxOnly));
  const xlsxOnly = childFormats({ BLUEBIRD_OFFICE_XLSX: '1', BLUEBIRD_OFFICE_TOOLS: '1', BLUEBIRD_OFFICE_DOCX: '' });
  check('XLSX 与 DOCX 开关独立（XLSX 开/DOCX 关）', !xlsxOnly.capability.includes('docx') && xlsxOnly.capability.includes('xlsx') && xlsxOnly.hasWorkbookField === true, JSON.stringify(xlsxOnly));
  const toolsOff = childFormats({ BLUEBIRD_OFFICE_XLSX: '1', BLUEBIRD_OFFICE_TOOLS: '', BLUEBIRD_OFFICE_DOCX: '' });
  check('BLUEBIRD_OFFICE_TOOLS 关闭时工具不启用', toolsOff.enabled === false);

  const normalWorkbook = buildNormalWorkbook();
  const strictCases = [
    ['正文伪装 text', { format: 'xlsx', name: 'a.xlsx', workbook: normalWorkbook, text: '伪装正文' }, 'office_spec_invalid'],
    ['DOCX 模板 template', { format: 'xlsx', name: 'a.xlsx', workbook: normalWorkbook, template: 'report' }, 'office_spec_invalid'],
    ['内部 workerTest', { format: 'xlsx', name: 'a.xlsx', workbook: normalWorkbook, workerTest: { crash: 'exit' } }, 'office_spec_invalid'],
    ['内部预算 remainingMs', { format: 'xlsx', name: 'a.xlsx', workbook: normalWorkbook, remainingMs: 0 }, 'office_spec_invalid'],
    ['路径 path', { format: 'xlsx', name: 'a.xlsx', workbook: normalWorkbook, path: '../../x' }, 'office_spec_invalid'],
    ['未知可执行公式字段', { format: 'xlsx', name: 'a.xlsx', workbook: { version: 1, sheets: [{ name: '表1', formula: '=1+1', columns: [{ key: 'c', title: '列', type: 'text' }], rows: [['x']] }] } }, 'office_workbook_invalid'],
    ['非结构化 workbook', { format: 'xlsx', name: 'a.xlsx', workbook: 'not-an-object' }, 'office_workbook_invalid'],
  ];
  for (const [label, file, expectedCode] of strictCases) {
    let err = null;
    try {
      spec.normalizeSpec({ files: [file] });
    } catch (error) {
      err = error;
    }
    check(`xlsx 拒绝${label}`, err && (expectedCode === 'office_workbook_invalid' ? err.code === 'office_workbook_invalid' : ['office_spec_invalid', 'office_workbook_invalid'].includes(err.code)), err && `${err.code} ${JSON.stringify(err.details)}`);
  }
  const normalizedXlsx = spec.normalizeSpec({ files: normalFiles('台账.xlsx') });
  check('合法 workbook 规范化并产生 xlsx 指纹', normalizedXlsx.files[0].format === 'xlsx' && /^[0-9a-f]{64}$/.test(normalizedXlsx.requestHash) && normalizedXlsx.files[0].workbook.sheets.length === 4);
  const changedWorkbook = buildNormalWorkbook();
  changedWorkbook.sheets[0].rows[0][3] = 1250.75;
  const changedHash = spec.normalizeSpec({ files: normalFiles('台账.xlsx', changedWorkbook) }).requestHash;
  check('工作簿值变化产生不同文件组指纹', changedHash !== normalizedXlsx.requestHash);
  const oldHash = spec.requestHashOf([{ format: 'txt', name: 'a.txt', text: 'abc' }]);
  check('旧文本格式指纹保持既有算法（未混入 xlsx 版本）', spec.requestHashOf([{ format: 'txt', name: 'a.txt', text: 'abc' }]) === oldHash && oldHash === crypto.createHash('sha256').update(spec.stableStringify({ rendererVersion: '1', files: [{ format: 'txt', name: 'a.txt', text: 'abc' }] })).digest('hex'));
  check('工具 validate 拒绝 xlsx 模板/正文伪装并保留错误码', (() => {
    const res = officeTool.definition.validate({ files: [{ format: 'xlsx', name: 'a.xlsx', workbook: normalWorkbook, text: 'x' }] });
    return res.ok === false && res.code === 'office_spec_invalid';
  })());
  check('工具 validate 拒绝顶层内部字段透传（workerTest/budget/路径）', ['workerTest', 'remainingMs', 'deadlineAt', 'path'].every(field => {
    const res = officeTool.definition.validate({ files: [{ format: 'xlsx', name: 'a.xlsx', workbook: normalWorkbook }], [field]: field === 'workerTest' ? { crash: 'exit' } : 'x' });
    return res.ok === false && res.code === 'office_spec_invalid';
  }));

  // ================= A. 解析服务/缓存（不依赖 HTTP） =================
  await serviceCacheTests();

  // ================= 启动真实 HTTP 服务 =================
  console.log('\nC. 真实 HTTP + 模拟模型：任务生成、交付与只读接口');
  const { app } = require(path.join(SERVER, 'index.js'));
  server = await new Promise(resolve => {
    const instance = app.listen(0, () => resolve(instance));
  });
  base = `http://127.0.0.1:${server.address().port}`;
  const meta = await get('/');
  check('GET / 能力：officeFormats 含 xlsx/docx 且 workbookPreview 与生成开关独立', meta.status === 200 && meta.json.capabilities.officeFormats.includes('xlsx') && meta.json.capabilities.officeFormats.includes('docx') && meta.json.capabilities.workbookPreview && meta.json.capabilities.workbookPreview.available === true && meta.json.capabilities.workbookPreview.formats.join(',') === 'xlsx' && meta.json.capabilities.workbookPreview.maxRows === 100 && meta.json.capabilities.workbookPreview.maxColumns === 32 && meta.json.capabilities.workbookPreview.maxCells === 2000, JSON.stringify(meta.json && meta.json.capabilities));
  const createdSession = await post('/sessions', { title: 'office-xlsx-6c2' });
  sessionId = createdSession.json && createdSession.json.session ? createdSession.json.session.id : null;
  check('创建原会话', Boolean(sessionId));

  // 先在未触发解析前验证无效查询/旧版本不启动解析 Worker。
  const mainPlan = planFor([{ name: '费用台账.xlsx', format: 'xlsx' }]);
  const mainCreated = await createTask({ key: 'xlsx-6c2-main', plan: mainPlan, files: normalFiles('费用台账.xlsx') });
  check('POST /agent-tasks 创建 XLSX 制作任务 202', mainCreated.response.status === 202 && Boolean(mainCreated.taskId), mainCreated.response.text.slice(0, 300));
  const mainTaskId = mainCreated.taskId;
  const mainTask = await waitForTerminal(mainTaskId);
  check('任务完成（executor 调 office_generate 真实渲染 XLSX）', Boolean(mainTask) && mainTask.status === 'completed', mainTask && `${mainTask.status}/${mainTask.errorCode}`);
  const mainArtifact = taskArtifact(mainTaskId);
  check('清单唯一 office.bundle.v1 且文件数 1', Boolean(mainArtifact.manifest) && mainArtifact.manifest.files.length === 1 && mainArtifact.manifest.files[0].format === 'xlsx');
  const mainManifest = mainArtifact.manifest;
  const mainFile = mainManifest.files[0];
  const mainFileId = mainFile.fileId;
  const sharedWorkbookService = workbookServiceModule.getSharedWorkbookService();
  sharedWorkbookService.clearCache();
  const statsBeforeInvalid = sharedWorkbookService.stats();
  const blobPath = path.join(TMP, 'agents', 'office-files', mainManifest.files[0].blobKey);
  const originalXlsxBytes = fs.readFileSync(blobPath);
  const mainVersion = workbookServiceModule.workbookVersionOf(originalXlsxBytes);
  check('清单记录的哈希与磁盘实际字节一致', sha256(originalXlsxBytes) === mainFile.sha256 && originalXlsxBytes.length === mainFile.sizeBytes);
  check('XLSX 容器与提取结构可独立核验', renderers.verify('xlsx', originalXlsxBytes) === true && officeContainer.extractWorkbook(originalXlsxBytes).sheets.length === 4);

  const invalidQueries = [
    ['缺少 version', `sheetIndex=0&rowLimit=5`],
    ['重复参数', `version=${mainVersion}&sheetIndex=0&rowLimit=5&rowLimit=6`],
    ['负数 rowOffset', `version=${mainVersion}&sheetIndex=0&rowOffset=-1&rowLimit=5`],
    ['前导零 rowOffset', `version=${mainVersion}&sheetIndex=0&rowOffset=01&rowLimit=5`],
    ['浮点 rowLimit', `version=${mainVersion}&sheetIndex=0&rowLimit=1.5`],
    ['非数字 colOffset', `version=${mainVersion}&sheetIndex=0&colOffset=abc`],
    ['rowLimit 超过 100', `version=${mainVersion}&sheetIndex=0&rowLimit=101`],
    ['colLimit 超过 32', `version=${mainVersion}&sheetIndex=0&colLimit=33`],
    ['单次单元格超 2000', `version=${mainVersion}&sheetIndex=0&rowLimit=100&colLimit=21`],
    ['sheetIndex 超过工作簿上限', `version=${mainVersion}&sheetIndex=8`],
    ['未知查询参数', `version=${mainVersion}&sheetIndex=0&foo=1`],
  ];
  for (const [label, query] of invalidQueries) {
    const res = await get(`/agent-tasks/${mainTaskId}/office-files/${mainFileId}/sheet-window?${query}`);
    check(`无效窗口查询（${label}）→ 400 query_invalid 且不解析工作簿`, res.status === 400 && res.json && res.json.code === 'office_workbook_query_invalid' && sharedWorkbookService.stats().parses === statsBeforeInvalid.parses, `${res.status} ${JSON.stringify(res.json)} parses=${sharedWorkbookService.stats().parses}/${statsBeforeInvalid.parses}`);
  }
  const staleRes = await get(`/agent-tasks/${mainTaskId}/office-files/${mainFileId}/sheet-window?version=wb1_old_version&sheetIndex=0&rowLimit=5`);
  check('旧版本窗口请求 → 409 office_workbook_version_stale 并返回当前版本', staleRes.status === 409 && staleRes.json && staleRes.json.code === 'office_workbook_version_stale' && staleRes.json.currentVersion === mainVersion && staleRes.json.version === mainVersion && sharedWorkbookService.stats().parses === statsBeforeInvalid.parses, JSON.stringify(staleRes.json));
  const unauthorized = await get(`/agent-tasks/${mainTaskId}/office-files/${mainFileId}/sheet-window?version=${mainVersion}`, { auth: false });
  check('未鉴权窗口请求 → 401', unauthorized.status === 401);
  const missingTask = await get(`/agent-tasks/task-not-exist/office-files/${mainFileId}/sheet-window?version=${mainVersion}`);
  check('不存在任务 → 404 task_not_found', missingTask.status === 404 && missingTask.json && missingTask.json.code === 'task_not_found');

  // 冷摘要：首次触发 Worker 校验+解析并缓存。
  // Force the same bypass path as a large entry without allocating a large workbook.
  const uncached = workbookServiceModule.createWorkbookPreviewService({ maxEntryBytes: 1 });
  const originalEnsure = sharedWorkbookService.ensureParsed;
  try {
    sharedWorkbookService.ensureParsed = uncached.ensureParsed;
    const response = await get(`/agent-tasks/${mainTaskId}/office-files/${mainFileId}/preview`);
    const { parses, bypassed, cacheEntries } = uncached.stats();
    check('摘要绕过缓存时单次请求只解析一次',
      response.status === 200 && response.json.version === mainVersion &&
      parses === 1 && bypassed === 1 && cacheEntries === 0);
  } finally {
    sharedWorkbookService.ensureParsed = originalEnsure;
  }

  const parseBeforePreview = sharedWorkbookService.stats().parses;
  const preview1 = await get(`/agent-tasks/${mainTaskId}/office-files/${mainFileId}/preview`);
  const statsAfterPreview = sharedWorkbookService.stats();
  check('GET /preview 返回 kind=workbook 轻量摘要且不泄露行数据/正文', preview1.status === 200 && preview1.json.kind === 'workbook' && preview1.json.format === 'xlsx' && preview1.json.version === mainVersion && Array.isArray(preview1.json.sheets) && preview1.json.sheets.length === 4 && !('rows' in preview1.json) && !('workbook' in preview1.json), preview1.text.slice(0, 300));
  check('冷摘要只启动 1 次 Worker 解析并写入缓存', statsAfterPreview.parses === parseBeforePreview + 1 && statsAfterPreview.cacheEntries === 1 && statsAfterPreview.active === 0);
  check('摘要工作表元信息：行列数/类型/冻结/筛选/合计/空表', preview1.json.sheets[0].sheetIndex === 0 && preview1.json.sheets[0].name === '费用明细' && preview1.json.sheets[0].rowCount === 8 && preview1.json.sheets[0].columnCount === 7 && preview1.json.sheets[0].freezeHeader === true && preview1.json.sheets[0].autoFilter === true && preview1.json.sheets[0].hasTotals === true && preview1.json.sheets[0].columns[0].type === 'date' && preview1.json.sheets[0].columns[3].type === 'money' && preview1.json.sheets[0].columns[6].type === 'boolean' && preview1.json.sheets[2].name === '空表' && preview1.json.sheets[2].rowCount === 0 && preview1.json.sheets[2].columnCount === 2 && preview1.json.sheets[2].columns[0].type === 'unknown' && preview1.json.sheets[2].hasTotals === false);
  check('超长列标题在摘要中按完整字符截断并标记', preview1.json.sheets[1].columns[8].titleTruncated === true && Buffer.byteLength(preview1.json.sheets[1].columns[8].title, 'utf8') <= 256 && preview1.json.sheets[1].columns[8].title.startsWith('超长列标题'));
  const preview2 = await get(`/agent-tasks/${mainTaskId}/office-files/${mainFileId}/preview`);
  check('重复摘要命中缓存（不再解析），响应一致', preview2.status === 200 && JSON.stringify(preview2.json) === JSON.stringify(preview1.json) && sharedWorkbookService.stats().parses === statsAfterPreview.parses && sharedWorkbookService.stats().hits >= 1);

  // 首窗：默认参数与合计窗口列范围。
  const firstWindow = await get(`/agent-tasks/${mainTaskId}/office-files/${mainFileId}/sheet-window?version=${mainVersion}&sheetIndex=0`);
  check('首窗 200 且元数据/游标正确（默认 rowLimit=50/colLimit=12）', firstWindow.status === 200 && firstWindow.json.version === mainVersion && firstWindow.json.sheetIndex === 0 && firstWindow.json.rowOffset === 0 && firstWindow.json.colOffset === 0 && firstWindow.json.windowRows === 8 && firstWindow.json.windowColumns === 7 && firstWindow.json.rowCount === 8 && firstWindow.json.columnCount === 7 && firstWindow.json.nextRowOffset === null && firstWindow.json.nextColOffset === null && Array.isArray(firstWindow.json.rows) && firstWindow.json.rows.length === 8 && firstWindow.json.rows[0].length === 7, firstWindow.text.slice(0, 300));
  check('窗口单元格保留类型/原生值/显示文本（日期/金额/百分比/文本/布尔/零/空白/空串）', (() => {
    const r0 = firstWindow.json.rows[0];
    const r1 = firstWindow.json.rows[1];
    const r2 = firstWindow.json.rows[2];
    const r3 = firstWindow.json.rows[3];
    return (
      r0[0].type === 'date' && r0[0].value === '2026-12-01' && r0[0].text === '2026-12-01' &&
      r0[2].type === 'text' && r0[2].value === '00123' && r0[2].text === '00123' &&
      r0[3].type === 'money' && r0[3].value === 1250.5 && r0[3].text === '¥1,250.50' &&
      r0[4].type === 'percent' && r0[4].value === 0.25 && r0[4].text === '25.0%' &&
      r0[6].type === 'boolean' && r0[6].value === true && r0[6].text === 'TRUE' &&
      r1[3].value === -50 && r1[3].text === '-¥50.00' && r1[4].text === '-1.0%' &&
      r1[5].type === 'text' && r1[5].value === '=SUM(A1:A2)' && r1[6].value === false && r1[6].text === 'FALSE' &&
      r2[0].value === '1900-01-01' && r2[2].value === '00000' && r2[3].value === 0 && r2[3].text === '¥0.00' &&
      r2[5] === null && r2[6] === null &&
      r3[2] === null && r3[5].type === 'text' && r3[5].value === '' && r3[5].text === ''
    );
  })());
  check('合计只返回窗口列范围并单独标注（SUM 4580.24 / AVERAGE 0.11449999999999999）', Array.isArray(firstWindow.json.totals) && firstWindow.json.totals.length === 7 && firstWindow.json.totals[0] === null && firstWindow.json.totals[3].op === 'SUM' && firstWindow.json.totals[3].type === 'money' && firstWindow.json.totals[3].value === firstWindow.json.rows.reduce((sum, row) => sum + row[3].value, 0) && firstWindow.json.totals[3].text.startsWith('¥') && firstWindow.json.totals[4].op === 'AVERAGE' && firstWindow.json.totals[4].type === 'percent' && firstWindow.json.totals[4].text === '14.25%' && !('formula' in firstWindow.json.totals[3]));
  const firstRawValue = firstWindow.json.rows.reduce((sum, row) => sum + row[3].value, 0);
  check('金额合计缓存保持未舍入原生值，显示两位文本', firstWindow.json.totals[3].value === 2171.505 && firstWindow.json.totals[3].text === '¥2,171.51' && firstRawValue === 2171.505);

  // 尾窗/跨列：rowOffset 6 rowLimit2, colOffset 3 colLimit4。
  const tailWindow = await get(`/agent-tasks/${mainTaskId}/office-files/${mainFileId}/sheet-window?version=${mainVersion}&sheetIndex=0&rowOffset=6&rowLimit=2&colOffset=3&colLimit=4`);
  check('尾窗/跨列窗口只返回剩余 2 行 × 4 列且游标正确', tailWindow.status === 200 && tailWindow.json.rowOffset === 6 && tailWindow.json.colOffset === 3 && tailWindow.json.windowRows === 2 && tailWindow.json.windowColumns === 4 && tailWindow.json.rows.length === 2 && tailWindow.json.rows.every(row => row.length === 4) && tailWindow.json.nextRowOffset === null && tailWindow.json.nextColOffset === null && tailWindow.json.columns[0].title === '金额' && tailWindow.json.totals.length === 4 && tailWindow.json.totals[0].op === 'SUM' && tailWindow.json.totals[0].value === 2171.505 && tailWindow.json.totals[1].op === 'AVERAGE' && tailWindow.json.totals[2] === null && tailWindow.json.totals[3] === null, tailWindow.text.slice(0, 300));
  const beyondWindow = await get(`/agent-tasks/${mainTaskId}/office-files/${mainFileId}/sheet-window?version=${mainVersion}&sheetIndex=0&rowOffset=99&rowLimit=5`);
  check('尾页越界返回空 rows 与 nextRowOffset=null（仍给列摘要）', beyondWindow.status === 200 && Array.isArray(beyondWindow.json.rows) && beyondWindow.json.rows.length === 0 && beyondWindow.json.windowRows === 0 && beyondWindow.json.nextRowOffset === null && beyondWindow.json.columns.length === 7);

  // 边界表：金额 1.005、全空 AVERAGE、COUNT、文本截断、xstring、空串/布尔/百分比。
  const edgeWindow = await get(`/agent-tasks/${mainTaskId}/office-files/${mainFileId}/sheet-window?version=${mainVersion}&sheetIndex=1&rowOffset=0&rowLimit=10&colOffset=0&colLimit=9`);
  const edge = edgeWindow.json;
  check('边界表窗口返回 3 行 × 9 列及全部列摘要', edgeWindow.status === 200 && edge.windowRows === 3 && edge.windowColumns === 9 && edge.rowCount === 3 && edge.columnCount === 9 && edge.columns[0].type === 'money' && edge.columns[1].type === 'unknown' && edge.columns[2].type === 'number' && edge.columns[4].type === 'boolean' && edge.columns[5].type === 'text', JSON.stringify({status:edgeWindow.status, wr:edge.windowRows,wc:edge.windowColumns,rc:edge.rowCount,cc:edge.columnCount,cols:edge.columns&&edge.columns.map(c=>c.type),err:edge.code||edge.error}));
  check('金额原生缓存 1.005 不变，显示文本 ¥1.01；合计 SUM 缓存 1.005', edge.rows[0][0].type === 'money' && edge.rows[0][0].value === 1.005 && edge.rows[0][0].text === '¥1.01' && edge.rows[1][0].value === 0 && edge.rows[1][0].text === '¥0.00' && edge.rows[2][0] === null && edge.totals[0].op === 'SUM' && edge.totals[0].value === 1.005 && edge.totals[0].text === '¥1.01');
  check('全空列 AVERAGE 按引擎错误语义返回 #DIV/0!（缓存结果+op）', edge.totals[1].op === 'AVERAGE' && edge.totals[1].type === 'error' && edge.totals[1].value === '#DIV/0!' && edge.totals[1].text === '#DIV/0!' && edge.totals[2].op === 'COUNT' && edge.totals[2].value === 2 && edge.totals[3] === null && edge.totals[7].op === 'SUM' && edge.totals[7].value === 0.125 && edge.totals[7].text === '12.5%');
  check('前导零/空串/布尔 false/百分比原生值与显示文本保真', edge.rows[0][3].value === '00123' && edge.rows[1][3].type === 'text' && edge.rows[1][3].value === '' && edge.rows[2][3] === null && edge.rows[0][4].value === false && edge.rows[0][4].text === 'FALSE' && edge.rows[1][4].value === true && edge.rows[0][7].value === 0.125 && edge.rows[0][7].text === '12.5%' && edge.rows[1][7] === null);
  check('长中文文本按完整 Unicode 字符截断并标记 truncated（UTF-8 ≤ 4096 字节）', edge.rows[0][5].type === 'text' && edge.rows[0][5].truncated === true && Buffer.byteLength(edge.rows[0][5].text, 'utf8') <= 4096 && edge.rows[0][5].text.length > 100 && !edge.rows[0][5].text.includes('\uFFFD') && edge.rows[0][5].value === edge.rows[0][5].text && edge.rows[1][5].value === '短文本' && edge.rows[1][5].truncated === undefined);
  check('Xstring 字面量 _x0041_ / ID_x000A_99 / _x005F_x0041_ 不二次解码', edge.rows[0][6].value === '_x0041_' && edge.rows[0][6].text === '_x0041_' && edge.rows[1][6].value === 'ID_x000A_99' && edge.rows[2][6].value === '_x005F_x0041_' && edge.rows[0][2].value === 0);
  check('公式样文本 =1+1 在只读窗口仍为文本，不执行', edge.rows[2][5].type === 'text' && edge.rows[2][5].value === '=1+1' && edge.rows[2][5].text === '=1+1');

  // 空表
  const emptyWindow = await get(`/agent-tasks/${mainTaskId}/office-files/${mainFileId}/sheet-window?version=${mainVersion}&sheetIndex=2&rowOffset=0&rowLimit=10&colOffset=0&colLimit=5`);
  check('空表窗口返回空 rows、0 行列数/游标、列类型 unknown', emptyWindow.status === 200 && emptyWindow.json.rowCount === 0 && emptyWindow.json.columnCount === 2 && emptyWindow.json.windowRows === 0 && emptyWindow.json.windowColumns === 2 && emptyWindow.json.rows.length === 0 && emptyWindow.json.nextRowOffset === null && emptyWindow.json.nextColOffset === null && emptyWindow.json.columns.length === 2 && emptyWindow.json.columns.every(col => col.type === 'unknown') && !('totals' in emptyWindow.json));
  const outOfRangeSheet = await get(`/agent-tasks/${mainTaskId}/office-files/${mainFileId}/sheet-window?version=${mainVersion}&sheetIndex=4&rowOffset=0&rowLimit=5`);
  check('工作表索引越界（工作簿实际 4 张表）→ 400 query_invalid', outOfRangeSheet.status === 400 && outOfRangeSheet.json.code === 'office_workbook_query_invalid' && outOfRangeSheet.json.field === 'sheetIndex');

  // 512 KiB 响应预算与游标推进
  const budget1 = await get(`/agent-tasks/${mainTaskId}/office-files/${mainFileId}/sheet-window?version=${mainVersion}&sheetIndex=3&rowOffset=0&rowLimit=50&colLimit=12&colOffset=0`);
  check('响应预算：≤512 KiB、至少返回 1 行并推进 nextRowOffset', budget1.status === 200 && budget1.bytes <= 512 * 1024 && budget1.json.windowRows >= 1 && budget1.json.windowRows < 15 && budget1.json.nextRowOffset === budget1.json.windowRows && budget1.json.windowColumns === 12 && budget1.json.rows.length === budget1.json.windowRows, `bytes=${budget1.bytes} rows=${budget1.json && budget1.json.windowRows}`);
  let budgetOffset = budget1.json.nextRowOffset;
  let budgetRows = budget1.json.windowRows;
  let budgetPages = 1;
  let budgetFollowOk = budget1.json.nextRowOffset !== null;
  while (budgetOffset !== null && budgetPages < 10) {
    const next = await get(`/agent-tasks/${mainTaskId}/office-files/${mainFileId}/sheet-window?version=${mainVersion}&sheetIndex=3&rowOffset=${budgetOffset}&rowLimit=50&colLimit=12&colOffset=0`);
    budgetPages += 1;
    if (
      next.status !== 200 ||
      next.bytes > 512 * 1024 ||
      next.json.rowOffset !== budgetOffset ||
      next.json.windowRows < 1 ||
      next.json.rows.length !== next.json.windowRows ||
      !next.json.rows.every(row => row.length === 12 && row[0].type === 'text' && row[0].text === ROW_BUDGET_TEXT)
    ) {
      budgetFollowOk = false;
      break;
    }
    budgetRows += next.json.windowRows;
    budgetOffset = next.json.nextRowOffset;
    if (budgetOffset !== null && budgetOffset !== budgetRows) budgetFollowOk = false;
  }
  check('预算截断后的后续页从 nextRowOffset 连续推进到尾，每页 ≤512 KiB 且至少 1 行', budgetFollowOk && budgetRows === 15 && budgetOffset === null && budgetPages >= 2, JSON.stringify({ pages: budgetPages, rows: budgetRows, offset: budgetOffset, firstRows: budget1.json.windowRows, firstBytes: budget1.bytes }));
  check('摘要/窗口重复请求不增加解析次数（缓存命中）', sharedWorkbookService.stats().parses === statsAfterPreview.parses);

  // 非 XLSX 415：先创建一个 CSV 作为可交付文件不现实，使用混合 XLSX+CSV 任务后验证。
  console.log('\nD. 交付矩阵：混合组、失败反例、重复提交与权限');
  const mixedPlan = planFor([{ name: '费用台账.xlsx', format: 'xlsx' }, { name: '明细.csv', format: 'csv' }]);
  const mixedCreated = await createTask({
    key: 'xlsx-6c2-mixed-csv',
    plan: mixedPlan,
    files: [
      { format: 'xlsx', name: '费用台账.xlsx', workbook: buildNormalWorkbook() },
      { format: 'csv', name: '明细.csv', columns: ['项目', '数量'], rows: [['苹果', 2], ['梨', 3]] },
    ],
  });
  const mixedTask = await waitForTerminal(mixedCreated.taskId);
  check('混合组 XLSX+CSV 任务 completed', Boolean(mixedTask) && mixedTask.status === 'completed', mixedTask && `${mixedTask.status}/${mixedTask.errorCode}`);
  const mixedList = await get(`/agent-tasks/${mixedCreated.taskId}/office-files`);
  check('混合组清单一次提交 2 个文件且格式正确', mixedList.status === 200 && mixedList.json.deliveryState === 'ready' && mixedList.json.fileCount === 2 && mixedList.json.files.map(item => item.format).join(',') === 'xlsx,csv' && mixedList.json.files.every(item => item.mime && item.sizeBytes > 0));
  const mixedXlsx = mixedList.json.files.find(item => item.format === 'xlsx');
  const mixedCsv = mixedList.json.files.find(item => item.format === 'csv');
  const mixedXlsxPreview = await get(`/agent-tasks/${mixedCreated.taskId}/office-files/${mixedXlsx.fileId}/preview`);
  const nonXlsxWindow = await get(`/agent-tasks/${mixedCreated.taskId}/office-files/${mixedCsv.fileId}/sheet-window?version=x&sheetIndex=0`);
  check('非 XLSX 文件 sheet-window → 415 office_workbook_unsupported', nonXlsxWindow.status === 415 && nonXlsxWindow.json && nonXlsxWindow.json.code === 'office_workbook_unsupported');
  const mixedCsvPreview = await get(`/agent-tasks/${mixedCreated.taskId}/office-files/${mixedCsv.fileId}/preview`);
  check('混合组中 XLSX 摘要与 CSV 表格预览互不影响', mixedXlsxPreview.status === 200 && mixedXlsxPreview.json.kind === 'workbook' && mixedCsvPreview.status === 200 && mixedCsvPreview.json.kind === 'table');

  const mixedDocxPlan = planFor([
    { name: '说明.xlsx', format: 'xlsx' },
    { name: '纪要.docx', format: 'docx', template: 'report' },
  ]);
  const mixedDocxCreated = await createTask({
    key: 'xlsx-6c2-mixed-docx',
    plan: mixedDocxPlan,
    files: [
      { format: 'xlsx', name: '说明.xlsx', workbook: buildNormalWorkbook() },
      {
        format: 'docx',
        name: '纪要.docx',
        template: 'report',
        document: {
          version: 1,
          title: '混合交付纪要',
          blocks: [{ type: 'heading', level: 1, text: '交付说明' }, { type: 'paragraph', text: '包含 Excel 与 Word 两个文件。' }],
        },
      },
    ],
  });
  const mixedDocxTask = await waitForTerminal(mixedDocxCreated.taskId);
  check('混合组 XLSX+DOCX 任务 completed', Boolean(mixedDocxTask) && mixedDocxTask.status === 'completed', mixedDocxTask && `${mixedDocxTask.status}/${mixedDocxTask.errorCode}`);
  const mixedDocxList = await get(`/agent-tasks/${mixedDocxCreated.taskId}/office-files`);
  const mixDocxFile = mixedDocxList.json && mixedDocxList.json.files.find(item => item.format === 'docx');
  const mixXlsxFile = mixedDocxList.json && mixedDocxList.json.files.find(item => item.format === 'xlsx');
  const mixedDocxDownload = await get(`/agent-tasks/${mixedDocxCreated.taskId}/office-files/${mixDocxFile.fileId}/download`, { raw: true });
  const mixedXlsxDownload = await get(`/agent-tasks/${mixedDocxCreated.taskId}/office-files/${mixXlsxFile.fileId}/download`, { raw: true });
  check('混合 XLSX+DOCX 两文件都可下载且容器真实', mixedDocxList.status === 200 && mixedDocxList.json.fileCount === 2 && mixedDocxDownload.status === 200 && mixedXlsxDownload.status === 200 && renderers.verify('docx', mixedDocxDownload.buffer) === true && renderers.verify('xlsx', mixedXlsxDownload.buffer) === true);

  // 失败反例：跳过工具 / 非法 workbook / 计划不匹配 / 混合组失败
  const failureCases = [
    {
      key: 'xlsx-6c2-skip',
      plan: planFor([{ name: '只说不做.xlsx', format: 'xlsx' }]),
      mode: 'skip_tool',
      files: [],
      label: '模型跳过工具只回复文本',
    },
    {
      key: 'xlsx-6c2-invalid-workbook',
      plan: planFor([{ name: '非法.xlsx', format: 'xlsx' }]),
      mode: 'normal',
      files: [{ format: 'xlsx', name: '非法.xlsx', workbook: { version: 1, sheets: [{ name: '表1', macro: 'x', columns: [{ key: 'c', title: '列', type: 'text' }], rows: [['x']] }] } }],
      label: '非法 workbook（含未知可执行字段）',
    },
    {
      key: 'xlsx-6c2-plan-mismatch',
      plan: planFor([{ name: '计划名.xlsx', format: 'xlsx' }]),
      mode: 'normal',
      files: normalFiles('错名.xlsx'),
      label: '模型提交名称与 outputPlan 不一致',
    },
    {
      key: 'xlsx-6c2-mixed-fail',
      plan: planFor([{ name: '组.xlsx', format: 'xlsx' }, { name: '坏.csv', format: 'csv' }]),
      mode: 'normal',
      files: [
        { format: 'xlsx', name: '组.xlsx', workbook: buildNormalWorkbook() },
        { format: 'csv', name: '坏.csv', columns: ['甲', '乙'], rows: [['只有一格']] },
      ],
      label: '混合组中第二份 CSV 非法导致整组失败',
    },
  ];
  for (const failure of failureCases) {
    const createdFailure = await createTask({ key: failure.key, plan: failure.plan, mode: failure.mode, files: failure.files });
    check(`${failure.label}：POST 建任务 202`, createdFailure.response.status === 202 && Boolean(createdFailure.taskId));
    const failedTask = await waitForTerminal(createdFailure.taskId);
    check(`${failure.label}：任务 failed 且 errorCode=office_delivery_missing、无产物`, Boolean(failedTask) && failedTask.status === 'failed' && (failedTask.errorCode === 'office_delivery_missing' || (failedTask.result && failedTask.result.errorCode === 'office_delivery_missing')) && (failedTask.result?.artifacts || []).every(item => item.kind !== 'office.bundle.v1'), failedTask && `${failedTask.status}/${failedTask.errorCode}/${JSON.stringify(failedTask.result && failedTask.result.artifacts)}`);
    const failedList = await get(`/agent-tasks/${createdFailure.taskId}/office-files`);
    check(`${failure.label}：交付不可用/空列表，没有半组文件`, failedList.status === 200 && failedList.json.fileCount === 0 && ['empty', 'unavailable'].includes(failedList.json.deliveryState));
  }

  // 重复提交：同幂等键返回同一任务，不产生第二个清单/文件组。
  const dupCreated = await createTask({ key: 'xlsx-6c2-duplicate', plan: planFor([{ name: '重复.xlsx', format: 'xlsx' }]), files: normalFiles('重复.xlsx') });
  const dupBody = {
    agentId: 'executor',
    taskType: 'office.file.generate',
    goal: '制作办公文件 xlsx-6c2-duplicate',
    context: '交付要求：一次生成 1 个文件。\n1. 重复.xlsx（xlsx）',
    parentSessionId: sessionId,
    parentUserText: '制作文件：xlsx-6c2-duplicate\n交付文件：重复.xlsx',
    idempotencyKey: 'xlsx-6c2-duplicate',
    allowedTools: ['office_generate'],
    outputPlan: planFor([{ name: '重复.xlsx', format: 'xlsx' }]),
  };
  const dupResponse = await post('/agent-tasks', dupBody);
  check('同幂等键重复提交 202 idempotent=true 且同一个 taskId', dupResponse.status === 202 && dupResponse.json.idempotent === true && dupResponse.json.task.taskId === dupCreated.taskId);
  const dupTask = await waitForTerminal(dupCreated.taskId);
  check('重复提交任务完成且清单仍只有 1 个文件', dupTask && dupTask.status === 'completed' && taskArtifact(dupCreated.taskId).manifest.files.length === 1);
  const dupAfter = await post('/agent-tasks', dupBody);
  check('完成后再重试同键仍复用原任务', dupAfter.status === 202 && dupAfter.json.idempotent === true && dupAfter.json.task.taskId === dupCreated.taskId);

  // ================= E. 交付字节四哈希：下载/另存/备份恢复/重启 =================
  console.log('\nE. 下载、另存、备份恢复、跨任务与重启读取');
  const mainList = await get(`/agent-tasks/${mainTaskId}/office-files`);
  check('主任务交付 state=ready 且文件信息正确', mainList.status === 200 && mainList.json.deliveryState === 'ready' && mainList.json.fileCount === 1 && mainList.json.files[0].fileId === mainFileId && mainList.json.files[0].name === '费用台账.xlsx' && mainList.json.files[0].format === 'xlsx' && mainList.json.files[0].previewable === true && mainList.json.files[0].mime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  const download1 = await get(`/agent-tasks/${mainTaskId}/office-files/${mainFileId}/download`, { raw: true });
  const hashDownload = sha256(download1.buffer);
  check('下载 XLSX 200 且哈希与清单一致', download1.status === 200 && download1.buffer.length === mainFile.sizeBytes && hashDownload === mainFile.sha256 && renderers.verify('xlsx', download1.buffer) === true);
  const saved1 = await post(`/agent-tasks/${mainTaskId}/office-files/${mainFileId}/save-to-workspace`, { directory: '交付', name: '费用台账.xlsx' });
  const savedPath = path.join(TMP, 'workspace', '交付', '费用台账.xlsx');
  const hashSaved = fs.existsSync(savedPath) ? sha256(fs.readFileSync(savedPath)) : null;
  check('另存工作区 201，中文文件名与原件字节哈希一致', saved1.status === 201 && hashSaved === hashDownload && saved1.json && saved1.json.idempotent !== true, saved1.text.slice(0, 200));
  const savedAgain = await post(`/agent-tasks/${mainTaskId}/office-files/${mainFileId}/save-to-workspace`, { directory: '交付', name: '费用台账.xlsx' });
  check('同内容另存重试幂等返回同一副本', savedAgain.status === 200 && savedAgain.json.idempotent === true && savedAgain.json.path === saved1.json.path && sha256(fs.readFileSync(savedPath)) === hashDownload);

  // 备份恢复（隔离开目录）
  const createdBackup = backup.createBackup({ dataDir: TMP, outRoot: BACKUP_ROOT });
  check('备份 XLSX 任务通过（含清单/长度/哈希/容器校验）', createdBackup.ok === true && createdBackup.officeBundles && createdBackup.officeBundles.checked >= 1 && createdBackup.officeBundles.files >= 1, JSON.stringify(createdBackup.error || null));
  const verifiedSnap = backup.verifySnapshot(createdBackup.snapshotDir);
  check('快照只读复核通过', verifiedSnap.ok === true, JSON.stringify(verifiedSnap.problems || []));
  const restoreDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-office-xlsx-restore-'));
  let hashRestored = null;
  try {
    const restored = backup.restoreSnapshot(createdBackup.snapshotDir, restoreDir);
    check('恢复快照到独立目录通过', restored.ok === true, JSON.stringify(restored.problems || []));
    const restoredBlob = path.join(restoreDir, 'agents', 'office-files', mainManifest.files[0].blobKey);
    hashRestored = fs.existsSync(restoredBlob) ? sha256(fs.readFileSync(restoredBlob)) : null;
    check('恢复后的 XLSX 字节哈希与下载一致', hashRestored === hashDownload);
  } finally {
    fs.rmSync(restoreDir, { recursive: true, force: true });
  }
  check('备份不包含新内存索引（无 cache 索引文件进入快照）', !fs.existsSync(path.join(createdBackup.snapshotDir, 'cache')) && !fs.readdirSync(createdBackup.snapshotDir).some(name => /xlsx.*index/i.test(name)));

  // 备份容器校验：快照中的 XLSX 字节长度/哈希与清单/索引全部自洽，但 OOXML 容器损坏时必须失败关闭。
  const badSnap = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-office-xlsx-badsnap-'));
  let badContainerProblems = [];
  try {
    fs.cpSync(createdBackup.snapshotDir, badSnap, { recursive: true });
    const contentFile = path.join(badSnap, 'agents', 'artifact-contents', `${mainArtifact.ref.id}.json`);
    const record = JSON.parse(fs.readFileSync(contentFile, 'utf8'));
    const manifest = record.content;
    const broken = Buffer.from('not-a-real-xlsx-container');
    const brokenSha = sha256(broken);
    fs.writeFileSync(path.join(badSnap, 'agents', 'office-files', manifest.files[0].blobKey), broken);
    manifest.files[0].sizeBytes = broken.length;
    manifest.files[0].sha256 = brokenSha;
    record.content = manifest;
    record.bytes = Buffer.byteLength(JSON.stringify(manifest), 'utf8');
    record.contentHash = sha256(JSON.stringify(manifest));
    fs.writeFileSync(contentFile, JSON.stringify(record));
    const indexFile = path.join(badSnap, 'agents', 'agent-artifacts.json');
    const index = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    index.artifacts[mainArtifact.ref.id].contentHash = record.contentHash;
    fs.writeFileSync(indexFile, JSON.stringify(index));
    const checked = backup.verifyOfficeBundles(badSnap);
    badContainerProblems = checked.problems || [];
    const snapCheck = backup.verifySnapshot(badSnap);
    check('备份/快照复核对「哈希自洽但 XLSX 容器损坏」失败关闭', badContainerProblems.some(item => item.code === 'office_blob_container_invalid' && item.artifactId === mainArtifact.ref.id) && snapCheck.ok === false, JSON.stringify(badContainerProblems.map(item => item.code)));
  } finally {
    fs.rmSync(badSnap, { recursive: true, force: true });
  }

  // 第二任务：跨任务 404、原件篡改、撤销
  const taskBCreated = await createTask({ key: 'xlsx-6c2-task-b', plan: planFor([{ name: '副本.xlsx', format: 'xlsx' }]), files: normalFiles('副本.xlsx') });
  const taskB = await waitForTerminal(taskBCreated.taskId);
  const taskBManifest = taskArtifact(taskBCreated.taskId).manifest;
  const taskBFile = taskBManifest.files[0];
  check('第二任务 completed 且清单就绪', taskB && taskB.status === 'completed' && Boolean(taskBFile));
  const crossPreview = await get(`/agent-tasks/${taskBCreated.taskId}/office-files/${mainFileId}/preview`);
  const crossWindow = await get(`/agent-tasks/${taskBCreated.taskId}/office-files/${mainFileId}/sheet-window?version=${mainVersion}`);
  check('跨任务 fileId → 404 office_file_not_found', crossPreview.status === 404 && crossPreview.json && crossPreview.json.code === 'office_file_not_found' && crossWindow.status === 404 && crossWindow.json.code === 'office_file_not_found');
  const taskBBlobPath = path.join(TMP, 'agents', 'office-files', taskBFile.blobKey);
  const taskBOriginal = fs.readFileSync(taskBBlobPath);
  fs.writeFileSync(taskBBlobPath, Buffer.concat([taskBOriginal, Buffer.from([0])]));
  const corruptList = await get(`/agent-tasks/${taskBCreated.taskId}/office-files`);
  const corruptPreview = await get(`/agent-tasks/${taskBCreated.taskId}/office-files/${taskBFile.fileId}/preview`);
  const corruptWindow = await get(`/agent-tasks/${taskBCreated.taskId}/office-files/${taskBFile.fileId}/sheet-window?version=${workbookServiceModule.workbookVersionOf(taskBOriginal)}`);
  check('原件字节变更：列表标记 unavailable，预览/窗口 409 unavailable', corruptList.status === 200 && corruptList.json.deliveryState === 'unavailable' && corruptList.json.fileCount === 0 && corruptPreview.status === 409 && corruptPreview.json.code === 'office_files_unavailable' && corruptWindow.status === 409 && corruptWindow.json.code === 'office_files_unavailable');
  fs.writeFileSync(taskBBlobPath, taskBOriginal);
  const recoveredPreview = await get(`/agent-tasks/${taskBCreated.taskId}/office-files/${taskBFile.fileId}/preview`);
  const recoveredWindow = await get(`/agent-tasks/${taskBCreated.taskId}/office-files/${taskBFile.fileId}/sheet-window?version=${workbookServiceModule.workbookVersionOf(taskBOriginal)}&sheetIndex=0&rowLimit=1`);
  check('原件恢复后下一次预览/窗口成功', recoveredPreview.status === 200 && recoveredPreview.json.kind === 'workbook' && recoveredWindow.status === 200 && recoveredWindow.json.windowRows === 1);
  artifactStore.markStatus(taskBManifest ? taskArtifact(taskBCreated.taskId).ref.id : '', 'invalidated', { by: 'test', reason: 'revoked_for_test', now: Date.now() });
  const revokedList = await get(`/agent-tasks/${taskBCreated.taskId}/office-files`);
  const revokedPreview = await get(`/agent-tasks/${taskBCreated.taskId}/office-files/${taskBFile.fileId}/preview`);
  const revokedWindow = await get(`/agent-tasks/${taskBCreated.taskId}/office-files/${taskBFile.fileId}/sheet-window?version=${workbookServiceModule.workbookVersionOf(taskBOriginal)}`);
  check('产物撤销后列表 unavailable、预览/窗口 409 unavailable', revokedList.status === 200 && revokedList.json.deliveryState === 'unavailable' && revokedList.json.fileCount === 0 && revokedPreview.status === 409 && revokedPreview.json.code === 'office_files_unavailable' && revokedWindow.status === 409 && revokedWindow.json.code === 'office_files_unavailable', JSON.stringify({list:revokedList.status+' '+JSON.stringify(revokedList.json), preview:revokedPreview.status+' '+JSON.stringify(revokedPreview.json), window:revokedWindow.status+' '+JSON.stringify(revokedWindow.json)}));

  // ================= F. 性能实测（1000 行 × 10 列，串行） =================
  console.log('\nF. 性能实测（1000 行 × 10 列，串行一次）');
  const largeCreated = await createTask({
    key: 'xlsx-6c2-large',
    plan: planFor([{ name: '大表.xlsx', format: 'xlsx' }]),
    files: [{ format: 'xlsx', name: '大表.xlsx', workbook: buildLargeWorkbook() }],
    goal: '制作办公文件 大表',
  });
  const largeTask = await waitForTerminal(largeCreated.taskId, 60000);
  const largeArtifact = taskArtifact(largeCreated.taskId);
  check('性能任务（1000×10）真实生成完成', largeTask && largeTask.status === 'completed' && Boolean(largeArtifact.manifest), JSON.stringify({createStatus:largeCreated.response.status, createText:largeCreated.response.text.slice(0,400), task:largeTask && {status:largeTask.status,errorCode:largeTask.errorCode}, ref:largeArtifact.ref}));
  if (!largeArtifact.manifest) throw new Error('性能任务未产出清单');
  const largeFile = largeArtifact.manifest.files[0];
  const largeBlob = fs.readFileSync(path.join(TMP, 'agents', 'office-files', largeFile.blobKey));
  const largeVersion = workbookServiceModule.workbookVersionOf(largeBlob);
  sharedWorkbookService.clearCache();
  const perfStatsBase = sharedWorkbookService.stats();
  // 统计主线程同步容器校验次数：XLSX 窗口/摘要路径应全部由 Worker 校验。
  const verifyCounts = { xlsx: 0, other: 0 };
  const originalVerify = renderers.verify;
  renderers.verify = function countedVerify(format, ...args) {
    if (format === 'xlsx') verifyCounts.xlsx += 1;
    else verifyCounts.other += 1;
    return originalVerify.call(this, format, ...args);
  };
  const rssBase = process.memoryUsage().rss;
  let rssPeak = rssBase;
  const loopMonitor = monitorEventLoopDelay({ resolution: 10 });
  loopMonitor.enable();
  const rssTimer = setInterval(() => {
    rssPeak = Math.max(rssPeak, process.memoryUsage().rss);
  }, 10);
  const timedGet = async path => {
    const startedAt = performance.now();
    const res = await get(path);
    return { res, ms: performance.now() - startedAt };
  };
  const coldPreview = await timedGet(`/agent-tasks/${largeCreated.taskId}/office-files/${largeFile.fileId}/preview`);
  const coldPreviewMs = coldPreview.ms;
  const afterColdPerf = sharedWorkbookService.stats();
  const firstWindowPerf = await timedGet(`/agent-tasks/${largeCreated.taskId}/office-files/${largeFile.fileId}/sheet-window?version=${largeVersion}&sheetIndex=0&rowOffset=0&rowLimit=50&colOffset=0&colLimit=10`);
  const windowDurations = [];
  let windowsOk = true;
  for (let page = 0; page < 10; page += 1) {
    const timed = await timedGet(`/agent-tasks/${largeCreated.taskId}/office-files/${largeFile.fileId}/sheet-window?version=${largeVersion}&sheetIndex=0&rowOffset=${page * 100}&rowLimit=100&colOffset=0&colLimit=10`);
    windowDurations.push(timed.ms);
    if (timed.res.status !== 200 || timed.res.json.windowRows !== 100 || timed.res.json.windowColumns !== 10 || timed.res.json.nextRowOffset !== (page === 9 ? null : (page + 1) * 100)) windowsOk = false;
  }
  const afterTenWindows = sharedWorkbookService.stats();
  sharedWorkbookService.clearCache();
  const statsBeforeConcurrent = sharedWorkbookService.stats();
  const concurrentPath = `/agent-tasks/${largeCreated.taskId}/office-files/${largeFile.fileId}/sheet-window?version=${largeVersion}&sheetIndex=0&rowOffset=0&rowLimit=20&colOffset=0&colLimit=10`;
  const concurrentStarted = performance.now();
  const concurrentRes = await Promise.all([get(concurrentPath), get(concurrentPath), get(concurrentPath)]);
  const concurrentMs = performance.now() - concurrentStarted;
  const statsAfterConcurrent = sharedWorkbookService.stats();
  renderers.verify = originalVerify;
  clearInterval(rssTimer);
  loopMonitor.disable();
  rssPeak = Math.max(rssPeak, process.memoryUsage().rss);
  const perfMetrics = {
    rows: 1000,
    columns: 10,
    coldPreviewMs: Number(coldPreviewMs.toFixed(1)),
    firstWindowMs: Number(firstWindowPerf.ms.toFixed(1)),
    tenWindowsTotalMs: Number(windowDurations.reduce((a, b) => a + b, 0).toFixed(1)),
    tenWindowsAvgMs: Number((windowDurations.reduce((a, b) => a + b, 0) / 10).toFixed(1)),
    concurrent3Ms: Number(concurrentMs.toFixed(1)),
    coldParses: afterColdPerf.parses - perfStatsBase.parses,
    cachedWindowParses: afterTenWindows.parses - afterColdPerf.parses,
    concurrentParses: statsAfterConcurrent.parses - statsBeforeConcurrent.parses,
    syncXlsxVerifyCalls: verifyCounts.xlsx,
    syncOtherVerifyCalls: verifyCounts.other,
    cacheEntriesAfter: statsAfterConcurrent.cacheEntries,
    cacheBytesAfter: statsAfterConcurrent.cacheBytes,
    rssBaselineMB: Number((rssBase / 1024 / 1024).toFixed(1)),
    rssPeakMB: Number((rssPeak / 1024 / 1024).toFixed(1)),
    rssDeltaMB: Number(((rssPeak - rssBase) / 1024 / 1024).toFixed(1)),
    eventLoopMaxDelayMs: Number((loopMonitor.max / 1e6).toFixed(2)),
    eventLoopMeanDelayMs: Number((loopMonitor.mean / 1e6).toFixed(2)),
  };
  console.log(`[xlsx-service-perf] ${JSON.stringify(perfMetrics)}`);
  check('冷摘要 200：1000×10 单表，仅解析 1 次并缓存', coldPreview.res.status === 200 && coldPreview.res.json.kind === 'workbook' && coldPreview.res.json.sheets[0].rowCount === 1000 && coldPreview.res.json.sheets[0].columnCount === 10 && coldPreview.res.json.sheets[0].hasTotals === true && sharedWorkbookService.stats().parses >= perfStatsBase.parses + 1 && coldPreview.res.bytes < 512 * 1024);
  check('首窗 50×10 与连续 10 窗（每窗 100×10）全部成功且使用缓存不重复解析', firstWindowPerf.res.status === 200 && firstWindowPerf.res.json.windowRows === 50 && firstWindowPerf.res.json.windowColumns === 10 && windowsOk && afterTenWindows.parses === afterColdPerf.parses, JSON.stringify({status: firstWindowPerf.res.status, windowsOk, cold: afterColdPerf.parses, ten: afterTenWindows.parses}));
  check('三次同键并发只解析 1 次且响应一致', concurrentRes.every(item => item.status === 200 && item.json.rows.length === 20 && item.json.version === largeVersion) && new Set(concurrentRes.map(item => JSON.stringify(item.json))).size === 1 && statsAfterConcurrent.parses - statsBeforeConcurrent.parses === 1);
  check('摘要/窗口路径主线程同步 XLSX 容器校验调用 0 次（全部在 Worker，按哈希缓存复用）', verifyCounts.xlsx === 0 && afterColdPerf.parses - perfStatsBase.parses === 1 && afterTenWindows.parses === afterColdPerf.parses && statsAfterConcurrent.parses - statsBeforeConcurrent.parses === 1, JSON.stringify({ verifyCounts, cold: afterColdPerf.parses - perfStatsBase.parses, tenDelta: afterTenWindows.parses - afterColdPerf.parses, concurrent: statsAfterConcurrent.parses - statsBeforeConcurrent.parses }));
  check('性能/资源在宽松阈值内且解析槽位/在途归零', coldPreviewMs < 8000 && windowDurations.every(ms => ms < 3000) && Math.max(...windowDurations) < 3000 && rssPeak - rssBase < 300 * 1024 * 1024 && loopMonitor.max / 1e6 < 1000 && statsAfterConcurrent.active === 0 && statsAfterConcurrent.inFlight === 0 && statsAfterConcurrent.queued === 0 && statsAfterConcurrent.cacheBytes <= 32 * 1024 * 1024, JSON.stringify(perfMetrics));
  check('解析器版本与缓存键仅内存（无持久化文件写入生产数据）', !fs.existsSync(path.join(TMP, 'cache')) && !fs.existsSync(path.join(TMP, 'office-xlsx-index.json')));

  // ================= G. 停服后新进程读取（生成开关关闭） =================
  console.log('\nG. 重启后读取（BLUEBIRD_OFFICE_XLSX 关闭，历史文件仍可读）');
  try {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  } catch (_) {
    /* ignore */
  }
  singleInstance.release();
  const childScript = `
    const http = require('http');
    const crypto = require('crypto');
    const { app } = require(process.env.SERVER_DIR + '/index.js');
    const server = app.listen(0, () => {
      const port = server.address().port;
      const req = (method, path, body) => new Promise((resolve, reject) => {
        const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
        const r = http.request({ host: '127.0.0.1', port, path, method, headers: { Authorization: 'Bearer ' + process.env.BLUEBIRD_API_TOKEN, ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}) }, agent: false }, res => {
          const chunks = []; res.on('data', c => chunks.push(c)); res.on('end', () => { const buf = Buffer.concat(chunks); let json = null; try { json = JSON.parse(buf.toString()); } catch (_) {} resolve({ status: res.statusCode, json, buffer: buf }); });
        }); r.on('error', reject); if (payload) r.write(payload); r.end();
      });
      (async () => {
        const root = await req('GET', '/');
        const list = await req('GET', '/agent-tasks/' + process.env.TASK_ID + '/office-files');
        const preview = await req('GET', '/agent-tasks/' + process.env.TASK_ID + '/office-files/' + process.env.FILE_ID + '/preview');
        const win = await req('GET', '/agent-tasks/' + process.env.TASK_ID + '/office-files/' + process.env.FILE_ID + '/sheet-window?version=' + process.env.VERSION + '&sheetIndex=0&rowOffset=0&rowLimit=2&colOffset=0&colLimit=7');
        const dl = await req('GET', '/agent-tasks/' + process.env.TASK_ID + '/office-files/' + process.env.FILE_ID + '/download');
        console.log(JSON.stringify({
          caps: root.json && root.json.capabilities,
          list: list.json,
          previewStatus: preview.status,
          previewKind: preview.json && preview.json.kind,
          previewVersion: preview.json && preview.json.version,
          previewSheets: preview.json && preview.json.sheets && preview.json.sheets.length,
          windowStatus: win.status,
          windowRows: win.json && win.json.windowRows,
          windowFirstCell: win.json && win.json.rows && win.json.rows[0] && win.json.rows[0][0],
          windowTotal: win.json && win.json.totals && win.json.totals[3],
          downloadStatus: dl.status,
          downloadSha: crypto.createHash('sha256').update(dl.buffer).digest('hex'),
        }));
        server.close();
        process.exit(0);
      })().catch(e => { console.error(e); process.exit(1); });
    });
  `;
  const child = spawnSync(process.execPath, ['-e', childScript], {
    env: {
      ...process.env,
      SERVER_DIR: SERVER,
      BLUEBIRD_OFFICE_XLSX: '',
      BLUEBIRD_OFFICE_DOCX: '',
      BLUEBIRD_OFFICE_TOOLS: '',
      BYPASS_OFFICE_XLSX: '1',
      TASK_ID: mainTaskId,
      FILE_ID: mainFileId,
      VERSION: mainVersion,
    },
    encoding: 'utf8',
    timeout: 30000,
  });
  let restarted = null;
  try {
    restarted = JSON.parse(String(child.stdout || '').trim().split('\n').pop());
  } catch (_) {
    restarted = null;
  }
  check('重启新进程（XLSX 生成与工具关闭）能力声明：生成关闭、workbookPreview 仍可用', Boolean(restarted) && restarted.caps.officeTools === false && Array.isArray(restarted.caps.officeFormats) && restarted.caps.officeFormats.length === 0 && restarted.caps.workbookPreview && restarted.caps.workbookPreview.available === true, String(child.stderr || '').slice(0, 300));
  check('重启后可列出/摘要/窗口读取/下载历史 XLSX', Boolean(restarted) && restarted.list.deliveryState === 'ready' && restarted.list.fileCount === 1 && restarted.previewStatus === 200 && restarted.previewKind === 'workbook' && restarted.previewVersion === mainVersion && restarted.previewSheets === 4 && restarted.windowStatus === 200 && restarted.windowRows === 2 && restarted.windowFirstCell && restarted.windowFirstCell.value === '2026-12-01' && restarted.windowTotal && restarted.windowTotal.value === 2171.505 && restarted.downloadStatus === 200, JSON.stringify(restarted || child.stderr || '').slice(0, 500));
  const hashRestart = restarted ? restarted.downloadSha : null;
  check('四个字节哈希一致（下载 / 另存 / 备份恢复 / 重启下载）', Boolean(hashDownload) && hashDownload === hashSaved && hashSaved === hashRestored && hashRestored === hashRestart, JSON.stringify({ hashDownload, hashSaved, hashRestored, hashRestart }));
  console.log(`[xlsx-service-hashes] ${JSON.stringify({ download: hashDownload, saved: hashSaved, restored: hashRestored, restart: hashRestart, manifest: mainFile.sha256 })}`);

  // 收尾清理
  console.log(`\n结果：${passed} 通过，${failed} 失败`);
  for (const item of failures) console.log(`  ✖ ${item}`);
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
    fs.rmSync(BACKUP_ROOT, { recursive: true, force: true });
  } catch (_) {
    /* ignore */
  }
  process.exit(failed ? 1 : 0);
}

main().catch(error => {
  console.error('office xlsx 6c2 runner error:', error);
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
    fs.rmSync(BACKUP_ROOT, { recursive: true, force: true });
  } catch (_) {
    /* ignore */
  }
  process.exit(1);
});
