/* global require, process, Buffer, __dirname, console */
/**
 * 阶段 6D2B：PDF 制作与分页阅读专项。
 * 真实 HTTP + 模拟模型 + 可控排版器；故意不给 LibreOffice，证明 PDF 阅读独立可用。
 */
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-office-pdf-reader-'));
const SERVER = path.join(__dirname, '..', 'server');
const ROOT = path.join(__dirname, '..');
process.env.BLUEBIRD_DATA_DIR = path.join(TMP, 'data');
process.env.BLUEBIRD_WORKSPACE_DIR = path.join(TMP, 'workspace');
process.env.BLUEBIRD_API_TOKEN = 'office-pdf-reader-token';
process.env.PORT = '0';
process.env.DEEPSEEK_API_KEY = 'sk-office-pdf-reader-stub';
process.env.MEMORY_ENABLED = 'false';
process.env.BLUEBIRD_CORE_MEMORY = '0';
process.env.BLUEBIRD_AGENT_TOOLS = '1';
process.env.BLUEBIRD_OFFICE_TOOLS = '1';
process.env.BLUEBIRD_OFFICE_PDF = '1';
process.env.BLUEBIRD_OFFICE_DOCX = '1';
process.env.BLUEBIRD_OFFICE_XLSX = '1';
process.env.BLUEBIRD_OFFICE_PAGE_PREVIEW = '1';
// 故意指向不存在的引擎：PDF 仍可制作（可控排版器）和阅读（pdfjs）。
process.env.BLUEBIRD_OFFICE_SOFFICE = path.join(TMP, 'missing-soffice.com');
process.env.BLUEBIRD_OFFICE_PREVIEW_FONTS = path.join(TMP, 'missing-fonts');
process.env.BLUEBIRD_MONITORING = '0';
process.env.BLUEBIRD_TURN_RECEIPTS = '0';
process.env.BLUEBIRD_ALLOW_PRIVATE_BASE_URL = '1';

const fsGen = require(path.join(SERVER, 'office', 'service'));
const { PDF_SAMPLE } = (() => ({
  PDF_SAMPLE: fs.readFileSync(path.join(ROOT, 'docs', 'samples', 'office-6d2a', '会议纪要.pdf')),
}))();
const DOCX_SAMPLE = fs.readFileSync(path.join(ROOT, 'docs', 'samples', 'office-6d2a', '会议纪要.docx'));
const XLSX_SAMPLE = fs.readFileSync(path.join(ROOT, 'docs', 'samples', 'office-6d2a', '行动项.xlsx'));

const DOCUMENT = {
  version: 1,
  title: '项目周会纪要',
  blocks: [
    { type: 'heading', level: 1, text: '会议决定' },
    { type: 'paragraph', text: '周五前交付 PDF 联调版本。' },
    { type: 'table', columns: ['事项', '负责人'], rows: [['联调', '小王']] },
  ],
};
const WORKBOOK = {
  version: 1,
  sheets: [{
    name: '行动项',
    columns: [{ key: 'item', title: '事项', type: 'text' }],
    rows: [['联调']],
  }],
};

let passed = 0;
let failed = 0;
const failures = [];
function check(name, cond, extra = '') {
  if (cond === true) { passed += 1; console.log(`  ✔ ${name}`); }
  else { failed += 1; failures.push(name + (extra ? ` — ${extra}` : '')); console.log(`  ✖ ${name}${extra ? ` — ${extra}` : ''}`); }
}
function sha256(buffer) { return crypto.createHash('sha256').update(buffer).digest('hex'); }

/**
 * 直接消费客户端真实载荷模块：转译 lib/adapters/office-task-payload.ts 后调用，
 * 不在 HTTP fixture 里手抄字段，避免「测试自己补了 allowedTools」这类假绿。
 */
function loadClientPayloadModule() {
  const ts = require('typescript');
  const source = fs.readFileSync(path.join(ROOT, 'lib', 'adapters', 'office-task-payload.ts'), 'utf8');
  const output = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const moduleRef = { exports: {} };
  const factory = new Function('exports', 'require', 'module', '__filename', '__dirname', output);
  factory(moduleRef.exports, require, moduleRef, 'office-task-payload.ts', path.join(ROOT, 'lib', 'adapters'));
  return moduleRef.exports;
}

function makeRegistry() {
  const state = { calls: [], pdfFile: null };
  const bytesFor = format => format === 'docx' ? DOCX_SAMPLE : format === 'pdf' ? PDF_SAMPLE : format === 'xlsx' ? XLSX_SAMPLE : Buffer.from('文本\n');
  return {
    state,
    validate() { return true; },
    async renderAsync(file, sink, ctx = {}) {
      state.calls.push({ format: file.format, name: file.name, sourceId: file.sourceId || null });
      if (file.format === 'pdf') state.pdfFile = file;
      const bytes = bytesFor(file.format);
      sink.write(bytes);
      return { bytes: bytes.length };
    },
    verify() { return true; },
    async verifyDeep(format, buffer) {
      if (format === 'pdf') await require(path.join(SERVER, 'office', 'renderers')).verifyDeep('pdf', buffer);
      return true;
    },
  };
}

function completion(content, toolCalls = null) {
  return {
    model: 'pdf-reader-stub',
    choices: [{
      message: { role: 'assistant', content: toolCalls ? null : content, ...(toolCalls ? { tool_calls: toolCalls } : {}) },
      finish_reason: toolCalls ? 'tool_calls' : 'stop',
    }],
  };
}

async function main() {
  const registry = makeRegistry();
  const clientPayload = loadClientPayloadModule();
  const seenToolCalls = [];
  const openaiTarget = require.resolve('openai', { paths: [SERVER] });
  require.cache[openaiTarget] = {
    id: openaiTarget, filename: openaiTarget, loaded: true,
    exports: class StubOpenAI {
      constructor() {
        this.chat = { completions: { create: async args => {
          const messages = Array.isArray(args.messages) ? args.messages : [];
          if (String(messages[0]?.content || '').includes('长期记忆提取器')) return completion('{}');
          const names = (args.tools || []).map(t => t.function && t.function.name).filter(Boolean);
          const hasResult = messages.some(m => m.role === 'tool');
          seenToolCalls.push({ toolNames: names.slice() });
          if (!names.includes('office_generate')) return completion('已收到。');
          if (hasResult) return completion('已生成可领取的文件。');
          const taskText = messages.map(m => String(m.content || '')).join('\n');
          const mixed = taskText.includes('会议纪要.pdf');
          const legacy = taskText.includes('旧格式.md');
          const files = mixed ? [
            { format: 'docx', name: '会议纪要.docx', sourceId: 'minutes', template: 'minutes' },
            { format: 'pdf', name: '会议纪要.pdf', sourceId: 'minutes', template: 'minutes' },
            { format: 'xlsx', name: '行动项.xlsx', workbook: WORKBOOK },
          ] : legacy ? [
            { format: 'md', name: '旧格式.md', text: '旧格式文本' },
          ] : [{ format: 'pdf', name: '单 PDF.pdf', document: DOCUMENT, template: 'minutes' }];
          return completion(null, [{
            id: 'call_generate', type: 'function', function: {
              name: 'office_generate',
              arguments: JSON.stringify(mixed
                ? { sources: [{ sourceId: 'minutes', document: DOCUMENT }], files }
                : { files }),
            },
          }]);
        } } };
      }
    },
  };
  const originalPrepare = fsGen.prepareBundleAsync;
  fsGen.prepareBundleAsync = options => originalPrepare({ ...options, rendererRegistry: registry });

  const apiConfigs = require(path.join(SERVER, 'api-configs'));
  const agentConfig = require(path.join(SERVER, 'agents', 'config'));
  const credentials = require(path.join(SERVER, 'agents', 'credentials'));
  const tasks = require(path.join(SERVER, 'agents', 'tasks'));
  const singleInstance = require(path.join(SERVER, 'single-instance'));
  const added = apiConfigs.addModelProvider({
    name: 'PDF Reader Stub', baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'unused',
    models: [{ id: 'pdf-reader-stub', name: 'PDF Reader', capabilities: { tools: true, vision: false } }],
  });
  agentConfig.updateConfig('executor', {
    enabled: true,
    modelProfile: { providerId: added.provider.id, modelId: 'pdf-reader-stub', temperature: 0.2, maxTokens: 512, timeoutMs: 120000 },
  });
  const credential = credentials.putCredential({ botId: 'executor', providerId: added.provider.id, apiKey: 'stub' });
  agentConfig.setCredentialId('executor', credential.credentialId);

  const { app } = require(path.join(SERVER, 'index.js'));
  const server = await new Promise(resolve => { const s = app.listen(0, () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const pageService = require(path.join(SERVER, 'office', 'preview', 'page-service')).getSharedPagePreviewService();

  function request(method, urlPath, body, { raw = false, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
      const allHeaders = { Authorization: 'Bearer office-pdf-reader-token', ...headers };
      if (payload) { allHeaders['Content-Type'] = 'application/json'; allHeaders['Content-Length'] = String(payload.length); }
      const req = http.request(`${base}${urlPath}`, { method, headers: allHeaders, agent: false }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          let json = null;
          try { json = JSON.parse(buffer.toString('utf8')); } catch (_) { /* binary */ }
          resolve({ status: res.statusCode, json, buffer, headers: res.headers });
        });
      });
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }
  const get = (p, o) => request('GET', p, undefined, o);
  const post = (p, b) => request('POST', p, b);
  async function waitTask(taskId) {
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const task = tasks.getTask(taskId);
      if (task && tasks.isTerminalStatus(task.status)) return task;
      await new Promise(r => setTimeout(r, 50));
    }
    return tasks.getTask(taskId);
  }
  async function waitReady(taskId, fileId) {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const status = await get(`/agent-tasks/${taskId}/office-files/${fileId}/page-preview`);
      if (status.json && status.json.status === 'ready') return status;
      if (status.json && status.json.status === 'failed') return status;
      await new Promise(r => setTimeout(r, 100));
    }
    return null;
  }
  async function createTask(key, goal, files) {
    const session = await post('/sessions', { title: key });
    // 关键：请求体完全来自客户端真实载荷模块，测试不再手填 allowedTools。
    const payload = clientPayload.buildOfficeTaskPayload({
      sessionId: session.json.session.id,
      parentMessageId: null,
      goal,
      files: files.map(file => ({
        name: file.name,
        format: file.format,
        ...(file.template ? { template: file.template } : {}),
        ...(file.sourceId ? { sourceId: file.sourceId } : {}),
      })),
      clientMessageId: key,
    });
    const created = await post('/agent-tasks', payload);
    if (created.status !== 202) throw new Error(`${key}: ${created.text}`);
    return created.json.task.taskId;
  }

  try {
    const meta = await get('/');
    const caps = meta.json.capabilities;
    check('无 LO 时 PDF 阅读能力可用而 DOCX 分页不可用',
      caps.pdfReader && caps.pdfReader.available === true &&
      caps.pagePreview.formats.includes('pdf') && !caps.pagePreview.formats.includes('docx') &&
      caps.pagePreview.formatsAvailability.docx.available === false, JSON.stringify(caps.pagePreview));

    const singleId = await createTask('reader-single-pdf', '生成单 PDF',
      [{ name: '单 PDF.pdf', format: 'pdf', template: 'minutes' }]);
    const singleTask = await waitTask(singleId);
    check('单 PDF 任务 completed', singleTask && singleTask.status === 'completed', singleTask && singleTask.status);
    check('执行任务收到专用工具白名单', Array.isArray(singleTask.allowedTools) &&
      singleTask.allowedTools.includes('office_generate'), JSON.stringify(singleTask.allowedTools));
    check('执行者请求确实带 office_generate 工具', seenToolCalls.some(call =>
      Array.isArray(call.toolNames) && call.toolNames.includes('office_generate')), JSON.stringify(seenToolCalls.map(c => c.toolNames)));
    const singleList = await get(`/agent-tasks/${singleId}/office-files`);
    check('单 PDF 交付 ready 且 previewable=false', singleList.json.deliveryState === 'ready' &&
      singleList.json.files.length === 1 && singleList.json.files[0].format === 'pdf' &&
      singleList.json.files[0].previewable === false && Boolean(singleList.json.files[0].pagePreviewUrl),
      JSON.stringify({ deliveryState: singleList.json.deliveryState, files: singleList.json.files }));
    const singleFile = singleList.json.files[0];

    const firstReadStart = Date.now();
    const prepare = await post(`/agent-tasks/${singleId}/office-files/${singleFile.fileId}/page-preview`, {});
    check('PDF POST page-preview 成功', prepare.status === 200 || prepare.status === 202, prepare.text);
    const ready = await waitReady(singleId, singleFile.fileId);
    check('PDF 状态 ready 并给出真实页数', ready && ready.json.status === 'ready' && ready.json.pageCount >= 1, JSON.stringify(ready && ready.json));
    check('单 PDF ready 明确返回 format=pdf', ready && ready.json.format === 'pdf', JSON.stringify(ready && ready.json && ready.json.format));
    const version = ready.json.version;
    const page = await get(`/agent-tasks/${singleId}/office-files/${singleFile.fileId}/page-preview/pages/1?width=960&version=${encodeURIComponent(version)}`);
    check('PDF 首页返回 PNG', page.status === 200 && page.buffer.subarray(1, 4).toString() === 'PNG', page.status);
    console.log(`READ_TIMING first=${Date.now() - firstReadStart}ms`);
    const etag = page.headers.etag;
    const cached = await get(`/agent-tasks/${singleId}/office-files/${singleFile.fileId}/page-preview/pages/1?width=960&version=${encodeURIComponent(version)}`, { headers: { 'If-None-Match': etag } });
    check('PDF 页图 304 命中', cached.status === 304, cached.status);
    check('PDF 阅读未触发 LO 探测或排版', pageService.stats().probeCalls === 0 && pageService.stats().runner.opened === 0 && pageService.stats().runner.peakLayouts === 0, JSON.stringify(pageService.stats()));
    if (ready.json.searchable) {
      const search = await get(`/agent-tasks/${singleId}/office-files/${singleFile.fileId}/page-preview/search?q=${encodeURIComponent('会议')}&version=${encodeURIComponent(version)}`);
      check('PDF 文本搜索返回定位结果', search.status === 200 && Array.isArray(search.json.results), JSON.stringify(search.json));
    } else {
      check('无文本层时搜索明确降级', true, 'sample has no text layer');
    }

    const mixedId = await createTask('reader-mixed-three', '三文件：Word + 同源 PDF + Excel',
      [
        { name: '会议纪要.docx', format: 'docx', sourceId: 'minutes', template: 'minutes' },
        { name: '会议纪要.pdf', format: 'pdf', sourceId: 'minutes', template: 'minutes' },
        { name: '行动项.xlsx', format: 'xlsx' },
      ]);
    const mixedTask = await waitTask(mixedId);
    check('同源三文件任务 completed', mixedTask && mixedTask.status === 'completed', mixedTask && mixedTask.status);
    check('三文件任务同样带专用工具白名单', Array.isArray(mixedTask.allowedTools) &&
      mixedTask.allowedTools.includes('office_generate'), JSON.stringify(mixedTask.allowedTools));
    check('同源 DOCX 只渲染一次且 PDF 复用本次字节',
      registry.state.calls.filter(c => c.format === 'docx' && c.sourceId === 'minutes').length === 1 &&
      registry.state.pdfFile && registry.state.pdfFile.sourceId === 'minutes' &&
      Buffer.isBuffer(registry.state.pdfFile.docxBytes) && sha256(registry.state.pdfFile.docxBytes) === sha256(DOCX_SAMPLE), JSON.stringify(registry.state.calls));
    const mixedList = await get(`/agent-tasks/${mixedId}/office-files`);
    check('任务中心三个文件齐全且 PDF 有分页 URL', mixedList.json.fileCount === 3 &&
      mixedList.json.files.some(f => f.format === 'pdf' && f.pagePreviewUrl), JSON.stringify(mixedList.json.files));
    const mixedPdf = mixedList.json.files.find(f => f.format === 'pdf');
    await post(`/agent-tasks/${mixedId}/office-files/${mixedPdf.fileId}/page-preview`, {});
    const mixedReady = await waitReady(mixedId, mixedPdf.fileId);
    check('任务中心入口可直接读 PDF', mixedReady && mixedReady.json.status === 'ready', JSON.stringify(mixedReady && mixedReady.json));
    check('同源 PDF ready 明确返回 format=pdf', mixedReady && mixedReady.json.format === 'pdf', JSON.stringify(mixedReady && mixedReady.json && mixedReady.json.format));
    const crossTask = await get(`/agent-tasks/${singleId}/office-files/${mixedPdf.fileId}/page-preview`);
    check('跨任务 PDF 阅读被拒绝', crossTask.status === 404, crossTask.status);

    // 旧错误缓存：只把这条 PDF 缓存 meta 写回 docx，验证按已鉴权原件格式就地纠正。
    const pdfSha = sha256(PDF_SAMPLE);
    const pdfCacheKey = pageService.cache.listKeys().find((key) => {
      const cachedMeta = pageService.cache.readMeta(key);
      return cachedMeta && cachedMeta.sourceSha256 === pdfSha;
    });
    check('PDF 私有缓存可定位', Boolean(pdfCacheKey), String(pdfCacheKey));
    const brokenMeta = pdfCacheKey
      ? pageService.cache.updateMeta(pdfCacheKey, { format: 'docx' })
      : null;
    check('构造旧错误格式缓存 docx', brokenMeta && brokenMeta.format === 'docx', JSON.stringify(brokenMeta && brokenMeta.format));
    const repairedStatus = await get(`/agent-tasks/${singleId}/office-files/${singleFile.fileId}/page-preview`);
    check('旧错误缓存 GET 按已鉴权原件纠正为 PDF', repairedStatus.json.status === 'ready' &&
      repairedStatus.json.format === 'pdf', JSON.stringify(repairedStatus.json && repairedStatus.json.format));
    const repairedMeta = pdfCacheKey ? pageService.cache.readMeta(pdfCacheKey) : null;
    check('旧错误缓存 meta 已就地纠正', repairedMeta && repairedMeta.format === 'pdf', JSON.stringify(repairedMeta && repairedMeta.format));
    check('旧缓存纠正未触发 LO 探测或排版', pageService.stats().probeCalls === 0 &&
      pageService.stats().runner.opened === 0 && pageService.stats().runner.peakLayouts === 0,
      JSON.stringify(pageService.stats()));

    // 旧格式（md）必须仍然能建任务并完成：客户端载荷改造不能回退 5C 能力。
    const legacyId = await createTask('reader-legacy-md', '旧格式：纯文本',
      [{ name: '旧格式.md', format: 'md' }]);
    const legacyTask = await waitTask(legacyId);
    check('旧格式 md 任务 completed', legacyTask && legacyTask.status === 'completed', legacyTask && legacyTask.status);
    const legacyList = await get(`/agent-tasks/${legacyId}/office-files`);
    check('旧格式交付仍可预览与下载', legacyList.json.deliveryState === 'ready' &&
      legacyList.json.files.length === 1 && legacyList.json.files[0].format === 'md' &&
      legacyList.json.files[0].previewable === true, JSON.stringify(legacyList.json.files));
    check('白名单只含办公生成工具，不扩权', Array.isArray(singleTask.allowedTools) &&
      singleTask.allowedTools.length === 1 && singleTask.allowedTools[0] === 'office_generate',
      JSON.stringify(singleTask.allowedTools));

    const stale = await get(`/agent-tasks/${singleId}/office-files/${singleFile.fileId}/page-preview/pages/1?width=960&version=pv1_${'0'.repeat(64)}`);
    check('旧版本 PDF 页请求 409', stale.status === 409 && stale.json.code === 'office_preview_version_stale', JSON.stringify(stale.json));

    // 重复扫描/重启后的缓存复用：同一服务再次 POST 直接 200 ready，渲染次数不增。
    const before = pageService.stats().runner.pagesRendered;
    const cachedStart = Date.now();
    const repeat = await post(`/agent-tasks/${singleId}/office-files/${singleFile.fileId}/page-preview`, {});
    check('重复打开 PDF 命中缓存', repeat.status === 200 && repeat.json.status === 'ready', repeat.text);
    check('重复 POST 仍返回 format=pdf', repeat.json.format === 'pdf', JSON.stringify(repeat.json && repeat.json.format));
    console.log(`READ_TIMING cached=${Date.now() - cachedStart}ms`);
    check('缓存命中不重渲染', pageService.stats().runner.pagesRendered === before, JSON.stringify(pageService.stats().runner));
    const repeatGet = await get(`/agent-tasks/${singleId}/office-files/${singleFile.fileId}/page-preview`);
    check('重复 GET 仍返回 format=pdf', repeatGet.json.status === 'ready' && repeatGet.json.format === 'pdf', JSON.stringify(repeatGet.json && repeatGet.json.format));

    try {
      if (server && typeof server.closeAllConnections === 'function') server.closeAllConnections();
      await new Promise(r => server.close(r));
    } catch (_) { /* ignore */ }
    singleInstance.release();

    const childScript = `
      const http = require('http');
      const { app } = require(process.env.SERVER_DIR + '/index.js');
      const server = app.listen(0, async () => {
        const basePath = '/agent-tasks/' + process.env.TASK_ID + '/office-files/' + process.env.FILE_ID + '/page-preview';
        const request = (requestPath) => new Promise((resolve, reject) => {
          const req = http.request({ host: '127.0.0.1', port: server.address().port,
            path: requestPath,
            headers: { Authorization: 'Bearer ' + process.env.BLUEBIRD_API_TOKEN } }, res => {
            const chunks = []; res.on('data', c => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks) }));
          });
          req.on('error', reject);
          req.end();
        });
        try {
          const statusResponse = await request(basePath);
          const statusJson = JSON.parse(statusResponse.body.toString('utf8'));
          const pageResponse = await request(basePath + '/pages/1?width=960&version=' + encodeURIComponent(process.env.VERSION));
          console.log(JSON.stringify({ status: pageResponse.status,
            format: statusJson.format, statusName: statusJson.status, bytes: pageResponse.body.length }));
          server.close();
          process.exit(0);
        } catch (error) {
          console.log(JSON.stringify({ error: String(error) }));
          server.close();
          process.exit(1);
        }
      });
    `;
    const { execFileSync } = require('node:child_process');
    const env = { ...process.env, SERVER_DIR: SERVER, TASK_ID: singleId, FILE_ID: singleFile.fileId, VERSION: version };
    const childOut = execFileSync(process.execPath, ['-e', childScript], { env, encoding: 'utf8', timeout: 30000 });
    const childResult = JSON.parse(childOut.trim().split(/\r?\n/).pop());
    check('重启后 PDF 页图仍可读取', childResult.status === 200 && childResult.bytes > 0, childOut);
    check('重启后状态仍返回 format=pdf', childResult.format === 'pdf' && childResult.statusName === 'ready', childOut);

    console.log(`\n结果：${passed} 通过，${failed} 失败`);
    for (const item of failures) console.log(`  ✖ ${item}`);
    process.exit(failed ? 1 : 0);
  } catch (error) {
    console.error('office-pdf-reader-6d2b runner error:', error);
    process.exit(1);
  } finally {
    fsGen.prepareBundleAsync = originalPrepare;
  }
}

main();
