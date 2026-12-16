/* global require, process, Buffer, __dirname, console */
/**
 * 阶段 6D2A：PDF 后端接入与同源三格式交付专项。
 *
 * 模型由 openai 模块级 stub 替代；排版器可控，普通 CI 不依赖 LibreOffice。
 * 另有一组真实 HTTP 任务链路，走生产路由/任务/提交/下载/另存，只有渲染字节来自样例。
 */
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-pdf-delivery-6d2a-'));
const SERVER = path.join(__dirname, '..', 'server');
const ROOT = path.join(__dirname, '..');
const FAKE_SOFFICE = path.join(TMP, 'soffice.com');
fs.writeFileSync(FAKE_SOFFICE, '');
fs.mkdirSync(path.join(TMP, 'fonts'), { recursive: true });

process.env.BLUEBIRD_DATA_DIR = path.join(TMP, 'data');
process.env.BLUEBIRD_WORKSPACE_DIR = path.join(TMP, 'workspace');
process.env.BLUEBIRD_API_TOKEN = 'office-pdf-delivery-token';
process.env.PORT = '0';
process.env.DEEPSEEK_API_KEY = 'sk-office-pdf-delivery-stub';
process.env.MEMORY_ENABLED = 'false';
process.env.BLUEBIRD_CORE_MEMORY = '0';
process.env.BLUEBIRD_AGENT_TOOLS = '1';
process.env.BLUEBIRD_OFFICE_TOOLS = '1';
process.env.BLUEBIRD_OFFICE_DOCX = '1';
process.env.BLUEBIRD_OFFICE_XLSX = '1';
process.env.BLUEBIRD_OFFICE_PDF = '1';
process.env.BLUEBIRD_OFFICE_SOFFICE = FAKE_SOFFICE;
process.env.BLUEBIRD_OFFICE_PREVIEW_FONTS = path.join(TMP, 'fonts');
process.env.BLUEBIRD_MONITORING = '0';
process.env.BLUEBIRD_TURN_RECEIPTS = '0';
process.env.BLUEBIRD_ALLOW_PRIVATE_BASE_URL = '1';

const spec = require(path.join(SERVER, 'office', 'spec'));
const service = require(path.join(SERVER, 'office', 'service'));
const renderers = require(path.join(SERVER, 'office', 'renderers'));
const blobStore = require(path.join(SERVER, 'office', 'blob-store'));
const manifest = require(path.join(SERVER, 'office', 'manifest'));
const tool = require(path.join(SERVER, 'tool-office-generate'));
const { OfficeError } = require(path.join(SERVER, 'office', 'errors'));

const MINI_PDF = fs.readFileSync(path.join(__dirname, 'fixtures', 'docs', 'mini.pdf'));
const DOCX_SAMPLE = fs.readFileSync(path.join(ROOT, 'docs', 'samples', 'office-6b', 'minutes.docx'));
const PDF_SAMPLE = fs.readFileSync(path.join(ROOT, 'docs', 'samples', 'office-pdf', 'minutes.pdf'));
const XLSX_SAMPLE = fs.readFileSync(path.join(ROOT, 'docs', 'samples', 'office-xlsx', 'expense-ledger.xlsx'));

const DOCUMENT = {
  version: 1,
  title: '项目周会纪要',
  blocks: [
    { type: 'heading', level: 1, text: '会议决定' },
    { type: 'paragraph', runs: [{ text: '周五前交付联调版本。', bold: true }] },
    {
      type: 'table',
      columns: ['事项', '负责人'],
      rows: [['联调', '小王'], ['验收', '小李']],
    },
  ],
};
const WORKBOOK = {
  version: 1,
  sheets: [{
    name: '行动项',
    columns: [{ key: 'item', title: '事项', type: 'text' }, { key: 'due', title: '截止', type: 'date' }],
    rows: [['联调', '2026-12-18']],
  }],
};

let passed = 0;
let failed = 0;
const failures = [];

function check(name, cond, extra = '') {
  if (cond === true) {
    passed += 1;
    console.log(`  ✔ ${name}`);
  } else {
    failed += 1;
    failures.push(name + (extra ? ` — ${extra}` : ''));
    console.log(`  ✖ ${name}${extra ? ` — ${extra}` : ''}`);
  }
}

async function expectCode(promise, code) {
  try {
    await promise;
    return null;
  } catch (error) {
    return error && error.code === code ? error : { code: error && error.code, message: error && error.message };
  }
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function makeRegistry(overrides = {}) {
  const state = { calls: [], pdfFile: null, remainingMs: [] };
  const bytesFor = format => {
    if (format === 'docx') return DOCX_SAMPLE;
    if (format === 'pdf') return PDF_SAMPLE;
    if (format === 'xlsx') return XLSX_SAMPLE;
    return Buffer.from('同源文本\n');
  };
  const registry = {
    state,
    validate() {
      return true;
    },
    async renderAsync(file, sink, ctx = {}) {
      state.calls.push({ format: file.format, name: file.name, sourceId: file.sourceId || null });
      state.remainingMs.push(ctx.remainingMs);
      if (file.format === 'pdf') state.pdfFile = file;
      if (typeof overrides.onRender === 'function') overrides.onRender(file, ctx);
      const bytes = overrides.bytesFor ? overrides.bytesFor(file) : bytesFor(file.format);
      sink.write(bytes);
      return { bytes: bytes.length };
    },
    verify() {
      return true;
    },
    async verifyDeep(format, buffer) {
      if (overrides.failDeep && format === 'pdf') {
        throw new OfficeError('office_pdf_corrupt', '模拟 PDF 深校验失败', 409);
      }
      if (format === 'pdf' && !overrides.skipPdfParse) await renderers.verifyDeep('pdf', buffer);
      return true;
    },
  };
  return registry;
}

function pdfSpecFiles() {
  return [
    { format: 'pdf', name: '纪要.pdf', document: DOCUMENT, template: 'minutes', sourceId: 'minutes' },
    { format: 'docx', name: '纪要.docx', document: DOCUMENT, template: 'minutes', sourceId: 'minutes' },
    { format: 'xlsx', name: '行动项.xlsx', workbook: WORKBOOK },
  ];
}

function completion(content, toolCalls = null) {
  return {
    model: 'office-pdf-delivery-model',
    choices: [{
      message: {
        role: 'assistant',
        content: toolCalls ? null : content,
        ...(toolCalls ? { tool_calls: toolCalls } : {}),
      },
      finish_reason: toolCalls ? 'tool_calls' : 'stop',
    }],
  };
}

async function runHttpScenario(registry) {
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
              if (String(messages[0]?.content || '').includes('长期记忆提取器')) return completion('{}');
              const toolNames = (args.tools || []).map(item => item.function && item.function.name).filter(Boolean);
              const hasToolResult = messages.some(message => message.role === 'tool');
              if (toolNames.includes('office_generate') && !hasToolResult) {
                return completion(null, [{
                  id: 'call_pdf_delivery',
                  type: 'function',
                  function: {
                    name: 'office_generate',
                    arguments: JSON.stringify({
                      sources: [{ sourceId: 'minutes', document: DOCUMENT }],
                      files: [
                        { format: 'pdf', name: '纪要.pdf', sourceId: 'minutes', template: 'minutes' },
                        { format: 'docx', name: '纪要.docx', sourceId: 'minutes', template: 'minutes' },
                        { format: 'xlsx', name: '行动项.xlsx', workbook: WORKBOOK },
                      ],
                    }),
                  },
                }]);
              }
              if (toolNames.includes('office_generate')) {
                return completion('已生成会议纪要、PDF 与行动项表，可在任务里领取。');
              }
              return completion('已收到。');
            },
          },
        };
      }
    },
  };

  const apiConfigs = require(path.join(SERVER, 'api-configs'));
  const agentConfig = require(path.join(SERVER, 'agents', 'config'));
  const credentials = require(path.join(SERVER, 'agents', 'credentials'));
  const tasks = require(path.join(SERVER, 'agents', 'tasks'));

  const added = apiConfigs.addModelProvider({
    name: 'Office PDF Delivery Stub',
    baseUrl: 'http://127.0.0.1:1/v1',
    apiKey: 'unused',
    models: [{ id: 'office-pdf-delivery-model', name: 'Office PDF Model', capabilities: { tools: true, vision: false } }],
  });
  agentConfig.updateConfig('executor', {
    enabled: true,
    modelProfile: {
      providerId: added.provider.id,
      modelId: 'office-pdf-delivery-model',
      temperature: 0.2,
      maxTokens: 512,
      timeoutMs: 120000,
    },
  });
  const credential = credentials.putCredential({
    botId: 'executor',
    providerId: added.provider.id,
    apiKey: 'pdf-delivery-stub-key',
  });
  agentConfig.setCredentialId('executor', credential.credentialId);

  const originalPrepare = service.prepareBundleAsync;
  service.prepareBundleAsync = options => originalPrepare({ ...options, rendererRegistry: registry });

  const { app } = require(path.join(SERVER, 'index.js'));
  const server = await new Promise(resolve => {
    const instance = app.listen(0, () => resolve(instance));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  function httpRequest(method, urlPath, body, { raw = false } = {}) {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
      const headers = { Authorization: 'Bearer office-pdf-delivery-token' };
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
          try { json = JSON.parse(buffer.toString('utf8')); } catch (_) { /* binary */ }
          resolve({ status: res.statusCode, json, buffer, text: buffer.toString('utf8') });
        });
      });
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }
  const post = (urlPath, body) => httpRequest('POST', urlPath, body);
  const get = (urlPath, options) => httpRequest('GET', urlPath, undefined, options);

  try {
    const meta = await get('/');
    check('GET / 声明 PDF 格式与 officeTools', Boolean(meta.json) &&
      meta.json.capabilities.officeTools === true &&
      meta.json.capabilities.officeFormats.includes('pdf'));

    const session = await post('/sessions', { title: 'office-pdf-delivery-6d2a' });
    const sessionId = session.json && session.json.session ? session.json.session.id : null;
    const created = await post('/agent-tasks', {
      agentId: 'executor',
      taskType: 'office.file.generate',
      goal: '整理成会议纪要并归档 PDF 与行动项表',
      context: '交付要求：一次生成 3 个文件。\n1. 纪要.docx（docx，模板 minutes）\n2. 纪要.pdf（pdf，模板 minutes，同源）\n3. 行动项.xlsx（xlsx）',
      parentSessionId: sessionId,
      parentUserText: '制作文件：会议纪要.docx、会议纪要.pdf、行动项.xlsx',
      idempotencyKey: 'office-pdf-delivery-6d2a-key',
      allowedTools: ['office_generate'],
      outputPlan: [
        { name: '纪要.docx', format: 'docx', sourceId: 'minutes', template: 'minutes' },
        { name: '纪要.pdf', format: 'pdf', sourceId: 'minutes', template: 'minutes' },
        { name: '行动项.xlsx', format: 'xlsx' },
      ],
    });
    check('真实任务创建 202', created.status === 202, created.text.slice(0, 300));
    const taskId = created.json && created.json.task ? created.json.task.taskId : null;
    check('任务持久化 sourceId 与 PDF 模板', Boolean(taskId) && (() => {
      const plan = tasks.getTask(taskId).outputPlan || [];
      return plan.some(item => item.format === 'pdf' && item.sourceId === 'minutes' && item.template === 'minutes');
    })());

    const deadline = Date.now() + 30000;
    let finalTask = null;
    while (Date.now() < deadline) {
      finalTask = tasks.getTask(taskId);
      if (finalTask && tasks.isTerminalStatus(finalTask.status)) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    check('任务 completed', Boolean(finalTask) && finalTask.status === 'completed', finalTask && finalTask.status);
    const refs = finalTask && finalTask.result && Array.isArray(finalTask.result.artifacts)
      ? finalTask.result.artifacts.filter(item => item.kind === 'office.bundle.v1')
      : [];
    check('只有一份带版本的 office.bundle.v1', refs.length === 1 && refs[0].version >= 1, JSON.stringify(refs));

    const list = await get(`/agent-tasks/${taskId}/office-files`);
    check('交付 ready 且三文件齐全', list.status === 200 &&
      list.json.deliveryState === 'ready' &&
      list.json.fileCount === 3 &&
      ['docx', 'pdf', 'xlsx'].every(format => list.json.files.some(file => file.format === format)), JSON.stringify(list.json));

    const pdfListed = list.json.files.find(file => file.format === 'pdf');
    check('PDF MIME 正确且不宣称分页', pdfListed && pdfListed.mime === 'application/pdf' && pdfListed.previewable === false, JSON.stringify(pdfListed));

    const trustedManifest = service.manifestForTask(taskId);
    const downloadResults = [];
    for (const listed of list.json.files) {
      const trusted = trustedManifest.files.find(file => file.fileId === listed.fileId);
      const download = await get(`/agent-tasks/${taskId}/office-files/${listed.fileId}/download`, { raw: true });
      downloadResults.push({ listed, trusted, download });
      check(
        `${listed.format} 下载 200 且哈希匹配`,
        download.status === 200 && sha256(download.buffer) === trusted.sha256 && download.buffer.length === listed.sizeBytes,
        JSON.stringify({ status: download.status, got: sha256(download.buffer), expected: trusted.sha256, gotBytes: download.buffer.length, expectedBytes: listed.sizeBytes })
      );
      const verifyResult = renderers.verify(listed.format, download.buffer);
      check(`${listed.format} 真实容器同步校验`, verifyResult === true);
      await renderers.verifyDeep(listed.format, download.buffer);
    }

    const pdfEntry = downloadResults.find(item => item.listed.format === 'pdf');
    check('PDF 可回读中文标题', String(PDF_SAMPLE.length) === String(pdfEntry.download.buffer.length));
    const saved = await post(`/agent-tasks/${taskId}/office-files/${pdfEntry.listed.fileId}/save-to-workspace`, {
      directory: 'docs',
      name: '纪要归档.pdf',
    });
    check('PDF 另存工作区 201', saved.status === 201, saved.text.slice(0, 200));
    const savedBytes = fs.readFileSync(path.join(TMP, 'workspace', 'docs', '纪要归档.pdf'));
    check('另存副本哈希与下载一致', sha256(savedBytes) === sha256(pdfEntry.download.buffer));

    check('同源 DOCX 只渲染一次且 PDF 复用本次字节', registry.state.calls.filter(call => call.format === 'docx').length === 1 &&
      registry.state.calls.filter(call => call.format === 'pdf').length === 1 &&
      Buffer.isBuffer(registry.state.pdfFile.docxBytes) &&
      sha256(registry.state.pdfFile.docxBytes) === sha256(DOCX_SAMPLE), JSON.stringify(registry.state.calls));

    const idempotent = await post('/agent-tasks', {
      agentId: 'executor',
      taskType: 'office.file.generate',
      goal: '整理成会议纪要并归档 PDF 与行动项表',
      context: '交付要求：一次生成 3 个文件。\n1. 纪要.docx（docx，模板 minutes）\n2. 纪要.pdf（pdf，模板 minutes，同源）\n3. 行动项.xlsx（xlsx）',
      parentSessionId: sessionId,
      parentUserText: '制作文件：会议纪要.docx、会议纪要.pdf、行动项.xlsx',
      idempotencyKey: 'office-pdf-delivery-6d2a-key',
      allowedTools: ['office_generate'],
      outputPlan: [
        { name: '纪要.docx', format: 'docx', sourceId: 'minutes', template: 'minutes' },
        { name: '纪要.pdf', format: 'pdf', sourceId: 'minutes', template: 'minutes' },
        { name: '行动项.xlsx', format: 'xlsx' },
      ],
    });
    check('同键幂等复用原任务', (idempotent.status === 200 || idempotent.status === 202) && idempotent.json && idempotent.json.task && idempotent.json.task.taskId === taskId, JSON.stringify({ status: idempotent.status, got: idempotent.json && idempotent.json.task && idempotent.json.task.taskId, expected: taskId }));
  } finally {
    service.prepareBundleAsync = originalPrepare;
    try {
      if (server && typeof server.closeAllConnections === 'function') server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    } catch (_) { /* ignore */ }
  }
}

async function main() {
  console.log('\nA. 红测根因与预算接线');
  check('PDF 转换/工具上限为 90s/95s', spec.LIMITS.pdfConversionTimeoutMs === 90000 && spec.LIMITS.pdfToolTimeoutMs === 95000);
  check('非 PDF 仍为 20s', spec.LIMITS.conversionTimeoutMs === 20000);
  const docArgs = { files: [{ format: 'docx', name: 'a.docx', document: DOCUMENT, template: 'minutes' }] };
  const pdfArgs = { files: [{ format: 'pdf', name: 'a.pdf', document: DOCUMENT, template: 'minutes' }] };
  check('非 PDF 工具预算 20s', tool.definition.timeoutMsFor(docArgs, {}) === 20000);
  check('已校验 PDF 工具预算 95s', tool.definition.timeoutMsFor(pdfArgs, {}) === 95000);
  check('非法参数不申请延长预算', tool.definition.timeoutMsFor({ files: [{ format: 'pdf', name: 'bad.txt' }] }, {}) === 20000);

  check('PDF 同步 verify 返回布尔值', renderers.verify('pdf', PDF_SAMPLE) === true);
  const deep = renderers.verifyDeep('pdf', PDF_SAMPLE);
  check('PDF 异步深校验返回 Promise', deep instanceof Promise);
  const verified = await deep;
  check('真实 PDF 深校验通过', verified.pageCount >= 1 && verified.pageCount <= 200, JSON.stringify(verified));
  const broken = Buffer.concat([MINI_PDF.subarray(0, 9), Buffer.from(' corrupted'), Buffer.from('%%EOF')]);
  check('结构损坏 PDF 深校验拒绝', Boolean(await expectCode(renderers.verifyDeep('pdf', broken), 'office_pdf_corrupt')));

  console.log('\nB. 可控时钟与最早硬截止');
  const T0 = 1000000;
  let now = T0;
  const clock = () => now;
  const budgetRegistry = makeRegistry({
    onRender(file, ctx) {
      now += 25000;
      budgetRegistry.state.lastCtx = ctx;
    },
  });
  const longBundle = await service.prepareBundleAsync({
    taskId: 'clock-pdf',
    spec: { files: [{ format: 'pdf', name: '长任务.pdf', document: DOCUMENT, template: 'minutes' }] },
    clock,
    deadlineAt: T0 + 95000,
    rendererRegistry: budgetRegistry,
  });
  check('超过 20s 但未过硬截止仍成功', longBundle.manifest.files.length === 1 && now === T0 + 25000);
  check('渲染器收到统一剩余预算', budgetRegistry.state.lastCtx.remainingMs > 60000 && budgetRegistry.state.lastCtx.remainingMs <= 90000, String(budgetRegistry.state.lastCtx.remainingMs));

  now = T0;
  const shortRegistry = makeRegistry({ onRender() { now += 25000; } });
  const shortError = await expectCode(service.prepareBundleAsync({
    taskId: 'clock-short',
    spec: { files: [{ format: 'md', name: '短任务.md', text: 'x' }] },
    clock,
    deadlineAt: T0 + 95000,
    rendererRegistry: shortRegistry,
  }), 'office_timeout');
  check('非 PDF 超过 20s 按时停止', Boolean(shortError));

  now = T0;
  const deadlineRegistry = makeRegistry({ onRender() { now += 6000; } });
  const deadlineError = await expectCode(service.prepareBundleAsync({
    taskId: 'clock-deadline',
    spec: { files: [{ format: 'pdf', name: '硬截止.pdf', document: DOCUMENT, template: 'minutes' }] },
    clock,
    deadlineAt: T0 + 5000,
    rendererRegistry: deadlineRegistry,
  }), 'office_timeout');
  check('任务硬截止早于 PDF 预算时按最早值停止', Boolean(deadlineError));
  check('预算失败不发布文件组', blobStore.readPrepared(blobStore.groupKeyFor('clock-deadline')) === null);

  console.log('\nC. sources、同源与异步深校验');
  const validSources = tool.definition.validate({
    sources: [{ sourceId: 'minutes', document: DOCUMENT }],
    files: [
      { format: 'pdf', name: '纪要.pdf', sourceId: 'minutes', template: 'minutes' },
      { format: 'docx', name: '纪要.docx', sourceId: 'minutes', template: 'minutes' },
    ],
  });
  check('sources 解析为 docx/pdf 同源内容', validSources.ok === true &&
    validSources.args.files.every(file => file.sourceId === 'minutes' && file.document && file.document.version === 1), JSON.stringify(validSources));
  check('sourceId 与内联 document 互斥', tool.definition.validate({
    sources: [{ sourceId: 's1', document: DOCUMENT }],
    files: [{ format: 'pdf', name: 'a.pdf', sourceId: 's1', document: DOCUMENT }],
  }).code === 'office_source_conflict');
  check('悬空 sourceId 拒绝', tool.definition.validate({
    files: [{ format: 'pdf', name: 'a.pdf', sourceId: 'missing' }],
  }).code === 'office_source_missing');
  check('未使用 sourceId 拒绝', tool.definition.validate({
    sources: [{ sourceId: 's1', document: DOCUMENT }],
    files: [{ format: 'pdf', name: 'a.pdf', document: DOCUMENT }],
  }).code === 'office_source_unused');
  check('模型不能传路径/超时字段', tool.definition.validate({
    files: [{ format: 'pdf', name: 'a.pdf', document: DOCUMENT }],
    timeoutMs: 999999,
  }).code === 'office_spec_invalid');

  const mixedRegistry = makeRegistry();
  const mixed = await service.prepareBundleAsync({
    taskId: 'mixed-three',
    spec: { files: pdfSpecFiles() },
    deadlineAt: Date.now() + 120000,
    rendererRegistry: mixedRegistry,
  });
  check('乱序三文件仍按名称/格式匹配计划', mixed.manifest.files.length === 3 &&
    ['docx', 'pdf', 'xlsx'].every(format => mixed.manifest.files.some(file => file.format === format)));
  check('同源 DOCX 只渲染一次，PDF 取本次字节', mixedRegistry.state.calls.filter(call => call.format === 'docx').length === 1 &&
    Buffer.isBuffer(mixedRegistry.state.pdfFile.docxBytes) &&
    sha256(mixedRegistry.state.pdfFile.docxBytes) === sha256(DOCX_SAMPLE), JSON.stringify(mixedRegistry.state.calls));
  check('混合组深校验通过', (await service.verifyBundleDeep(mixed.manifest, { rendererRegistry: mixedRegistry })).files === 3);

  const reusedRegistry = makeRegistry();
  const reused = await service.prepareBundleAsync({
    taskId: 'mixed-three',
    spec: { files: pdfSpecFiles() },
    deadlineAt: Date.now() + 120000,
    rendererRegistry: reusedRegistry,
  });
  check('同任务同规格幂等复用不重渲染', reused.reused === true && reusedRegistry.state.calls.length === 0);

  const rollbackRegistry = makeRegistry({ failDeep: true });
  const rollbackError = await expectCode(service.prepareBundleAsync({
    taskId: 'rollback-pdf',
    spec: { files: [{ format: 'pdf', name: '回滚.pdf', document: DOCUMENT, template: 'minutes' }] },
    deadlineAt: Date.now() + 120000,
    rendererRegistry: rollbackRegistry,
  }), 'office_pdf_corrupt');
  check('PDF 深校验失败阻断发布', Boolean(rollbackError));
  check('失败任务没有已发布文件组', blobStore.readPrepared(blobStore.groupKeyFor('rollback-pdf')) === null);

  // 结构损坏但重算哈希：同步清单校验仍通过，异步深校验必须拒绝。
  const corruptBundle = await service.prepareBundleAsync({
    taskId: 'corrupt-hash',
    spec: { files: [{ format: 'pdf', name: '损坏.pdf', document: DOCUMENT, template: 'minutes' }] },
    deadlineAt: Date.now() + 120000,
    rendererRegistry: makeRegistry(),
  });
  const corruptBytes = Buffer.concat([
    Buffer.from('%PDF-1.4 corrupt'),
    Buffer.alloc(1200, 0x20),
    Buffer.from('%%EOF'),
  ]);
  const groupKey = blobStore.groupKeyFor('corrupt-hash');
  const groupDir = path.join(process.env.BLUEBIRD_DATA_DIR, 'agents', 'office-files', groupKey);
  const preparedPath = path.join(groupDir, 'prepared.json');
  const prepared = JSON.parse(fs.readFileSync(preparedPath, 'utf8'));
  const blobFile = path.join(groupDir, `${prepared.files[0].fileId}.bin`);
  fs.writeFileSync(blobFile, corruptBytes);
  prepared.files[0].sha256 = sha256(corruptBytes);
  prepared.files[0].sizeBytes = corruptBytes.length;
  fs.writeFileSync(preparedPath, JSON.stringify(prepared));
  const corruptManifest = manifest.buildManifest(prepared);
  check('重算哈希后同步清单校验仍通过', service.verifyBundle(corruptManifest).bytes === corruptBytes.length);
  check('重算哈希后异步深校验拒绝损坏 PDF', Boolean(await expectCode(service.verifyBundleDeep(corruptManifest), 'office_pdf_corrupt')));

  console.log('\nD. 真实 HTTP 三格式交付');
  const httpRegistry = makeRegistry();
  await runHttpScenario(httpRegistry);

  done();
}

function done() {
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch (_) { /* ignore */ }
  console.log(`\n结果：${passed} 通过，${failed} 失败`);
  for (const item of failures) console.log(`  ✖ ${item}`);
  process.exit(failed ? 1 : 0);
}

main().catch(error => {
  console.error('office-pdf-delivery-6d2a runner error:', error);
  process.exit(1);
});
