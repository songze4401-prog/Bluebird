/* global require, process, Buffer, __dirname, console */
/**
 * 阶段 6B+2：文档分页预览服务（真实 HTTP + 真实已提交任务 + 可控假引擎）。
 *
 * 覆盖任务书第 1–4 节：
 *   - 重启复用（同一原件重启后命中缓存，排版启动次数为 0）、缓存损坏单条失效重建；
 *   - 重启隔离标记（.unconfirmed-exit 存活/无法确认 → office_preview_engine_unhealthy，
 *     禁止探测/转换、不杀旧 PID、不误删目录；全部退出后恢复）；
 *   - 私有缓存（256 MiB 预算/24h 过期/LRU 回收/跳过在用项/空间不足明确降级/不参与备份）；
 *   - 同键并发只排版一次、同页同宽去重、三并发单槽串行、取消后重试、过期回调不覆盖新版本；
 *   - 短期阅读租约（POST 后断连不取消、状态轮询续租、租约过期取消未完成工作）；
 *   - 四个接口、逐次授权、跨任务/撤销/旧版本/304、搜索限制与游标绑定、日志脱敏；
 *   - 能力开关独立于 DOCX 生成开关，缺引擎仍可摘要/下载，能力查询不触发 LibreOffice。
 */
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-preview-service-'));
const SERVER = path.join(__dirname, '..', 'server');
const BACKUP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-preview-backup-'));

process.env.BLUEBIRD_DATA_DIR = TMP;
process.env.BLUEBIRD_WORKSPACE_DIR = path.join(TMP, 'workspace');
process.env.BLUEBIRD_API_TOKEN = 'preview-service-token';
process.env.PORT = '0';
process.env.DEEPSEEK_API_KEY = '';
process.env.MEMORY_ENABLED = 'false';
process.env.BLUEBIRD_CORE_MEMORY = '0';
process.env.BLUEBIRD_AGENT_TOOLS = '0';
process.env.BLUEBIRD_OFFICE_TOOLS = '0';
process.env.BLUEBIRD_OFFICE_DOCX = '1';
process.env.BLUEBIRD_OFFICE_PAGE_PREVIEW = '0';
process.env.BLUEBIRD_MONITORING = '0';
process.env.BLUEBIRD_TURN_RECEIPTS = '0';
process.env.BLUEBIRD_WECHAT_MONITOR = '0';
process.env.BLUEBIRD_ALLOW_PRIVATE_BASE_URL = '1';
process.env.BLUEBIRD_RATE_LIMIT_PER_WINDOW = '100000';
process.env.BLUEBIRD_RETRIEVAL_ROOTS = '';
process.env.BLUEBIRD_SKILLS = '';

const { createCanvas } = require('@napi-rs/canvas');
const engineModule = require(path.join(SERVER, 'office/preview/engine'));
const pageServiceModule = require(path.join(SERVER, 'office/preview/page-service'));
const cacheStoreModule = require(path.join(SERVER, 'office/preview/cache-store'));
const libreoffice = require(path.join(SERVER, 'office/preview/libreoffice'));
const backup = require(path.join(SERVER, 'backup'));
const tasks = require(path.join(SERVER, 'agents/tasks'));
const artifactStore = require(path.join(SERVER, 'agents/artifact-store'));
const officeService = require(path.join(SERVER, 'office/service'));
const manifestModule = require(path.join(SERVER, 'office/manifest'));
const singleInstance = require(path.join(SERVER, 'single-instance'));

let server = null;
let base = null;
let passed = 0;
let failed = 0;
const failures = [];
let cacheSeq = 0;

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

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function pngOf(width, height) {
  const canvas = createCanvas(width, height);
  const context = canvas.getContext('2d');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, width, height);
  return canvas.toBuffer('image/png');
}

function createFakeEngine(options = {}) {
  const config = {
    version: options.version || '1.0.0',
    fontVersion: options.fontVersion || 'fake-fonts-1',
    pageCount: options.pageCount || 3,
    heightPt: options.heightPt || 842,
    texts: options.texts || [
      '项目周会纪要 会议决定 行动项',
      '行动项 联调 负责人',
      '风险与下一步 行动项',
    ],
    layoutDelayMs: options.layoutDelayMs || 0,
    renderDelayMs: options.renderDelayMs || 0,
    ignoreAbort: options.ignoreAbort === true,
    pdfPad: options.pdfPad || 0,
    probeAvailable: options.probeAvailable !== false,
    probeReason: options.probeReason || 'office_preview_engine_missing',
    fontsStatus: options.fontsStatus || 'ok',
    failNext: null,
  };
  const state = {
    probes: 0,
    layouts: 0,
    layoutCalls: [],
    renders: 0,
    renderCalls: [],
    extractCalls: 0,
    reopened: 0,
    disposed: 0,
    activeLayouts: 0,
    peakLayouts: 0,
    activeRenders: 0,
    peakRenders: 0,
    aborts: 0,
    abortedIgnored: 0,
    disposeEvents: [],
  };
  const engine = {
    config,
    state,
    name: 'fake',
    identitySignature() {
      return `fake|${config.version}|${config.fontVersion}`;
    },
    async probe() {
      state.probes += 1;
      if (!config.probeAvailable) {
        return {
          available: false,
          engine: 'fake',
          version: null,
          reason: config.probeReason,
          fonts: { status: config.fontsStatus, version: config.fontVersion, missing: [] },
        };
      }
      return {
        available: true,
        engine: 'fake',
        version: config.version,
        fonts: {
          status: config.fontsStatus,
          version: config.fontVersion,
          families: ['Fake'],
          missing: [],
        },
      };
    },
    async layout(bytes, layoutOptions = {}) {
      state.layouts += 1;
      const callIndex = state.layouts;
      state.layoutCalls.push({ bytes: Buffer.from(bytes), callIndex });
      state.activeLayouts += 1;
      state.peakLayouts = Math.max(state.peakLayouts, state.activeLayouts);
      try {
        const delay =
          typeof config.layoutDelayMs === 'function'
            ? config.layoutDelayMs(callIndex)
            : config.layoutDelayMs;
        if (delay > 0) {
          await new Promise((resolve, reject) => {
            let done = false;
            const finish = () => {
              if (done) return;
              done = true;
              resolve();
            };
            const timer = setTimeout(finish, delay);
            const signal = layoutOptions.signal;
            if (signal) {
              const onAbort = () => {
                state.aborts += 1;
                if (config.ignoreAbort) {
                  state.abortedIgnored += 1;
                  return;
                }
                if (done) return;
                done = true;
                clearTimeout(timer);
                const error = new Error('预览已取消');
                error.code = 'office_preview_cancelled';
                reject(error);
              };
              if (signal.aborted) onAbort();
              else signal.addEventListener('abort', onAbort, { once: true });
            }
          });
        }
        if (config.failNext) {
          const code = config.failNext;
          config.failNext = null;
          const error = new Error('模拟排版失败');
          error.code = code;
          throw error;
        }
        const count =
          typeof config.pageCount === 'function' ? config.pageCount(callIndex) : config.pageCount;
        const heightPt =
          typeof config.heightPt === 'function' ? config.heightPt(callIndex) : config.heightPt;
        return {
          meta: {
            engine: 'fake',
            engineVersion: config.version,
            fontVersion: config.fontVersion,
            fonts: {
              status: config.fontsStatus,
              version: config.fontVersion,
              families: ['Fake'],
              missing: [],
            },
            embeddedFonts: ['FakeFont'],
            pageCount: count,
            pages: Array.from({ length: count }, (_, index) => ({
              page: index + 1,
              widthPt: 595,
              heightPt,
            })),
            layoutMs: 1,
            rssPeakKb: 1,
          },
          pdfBuffer: Buffer.from(`%PDF-1.4 fake ${'x'.repeat(config.pdfPad)}`),
          jobDir: null,
          disposed: false,
        };
      } finally {
        state.activeLayouts -= 1;
      }
    },
    async reopenPdf(pdfBuffer, { meta } = {}) {
      state.reopened += 1;
      if (
        !Buffer.isBuffer(pdfBuffer) ||
        pdfBuffer.subarray(0, 5).toString('latin1') !== '%PDF-'
      ) {
        const error = new Error('私有 PDF 无效');
        error.code = 'office_preview_layout_failed';
        throw error;
      }
      if (!meta || !Number.isInteger(meta.pageCount) || meta.pageCount <= 0) {
        const error = new Error('缺少元数据');
        error.code = 'office_preview_layout_failed';
        throw error;
      }
      return {
        meta: { ...meta, embeddedFonts: meta.embeddedFonts || ['FakeFont'] },
        pdfBuffer: Buffer.from(pdfBuffer),
        pdfDoc: null,
        disposed: false,
      };
    },
    async renderPage(handle, page, width, signal = null) {
      state.renders += 1;
      state.renderCalls.push({ page, width });
      state.activeRenders += 1;
      state.peakRenders = Math.max(state.peakRenders, state.activeRenders);
      try {
        if (config.renderDelayMs > 0) await sleep(config.renderDelayMs);
        if (signal && signal.aborted) {
          const error = new Error('预览已取消');
          error.code = 'office_preview_cancelled';
          throw error;
        }
        const heightPt =
          typeof config.heightPt === 'function' ? config.heightPt(1) : config.heightPt;
        const height = Math.round((width * heightPt) / 595);
        return {
          page,
          width,
          height,
          mime: 'image/png',
          buffer: pngOf(width, height),
        };
      } finally {
        state.activeRenders -= 1;
      }
    },
    async extractPageText(handle, page) {
      state.extractCalls += 1;
      const list = typeof config.texts === 'function' ? config.texts(page) : config.texts;
      const text = String((list && list[page - 1]) || '');
      const items = text
        ? text
            .split(/\s+/)
            .slice(0, 3)
            .map((word, index) => ({
              text: word,
              x: 10,
              y: 20 + index * 16,
              width: 60,
              height: 12,
            }))
        : [];
      return { page, text, items };
    },
    async dispose(handle) {
      state.disposed += 1;
      state.disposeEvents.push(Date.now());
      if (handle) handle.disposed = true;
      return { removed: true };
    },
  };
  return engine;
}

function makeService(engine, overrides = {}) {
  cacheSeq += 1;
  const cacheDir = overrides.cacheDir || path.join(TMP, `preview-cache-${cacheSeq}`);
  return pageServiceModule.createPagePreviewService({
    cacheDir,
    engine,
    enabled: true,
    leaseTtlMs: 800,
    retryAfterMs: 20,
    capabilitiesHint: {
      engineName: 'fake',
      enginePresent: engine.config.probeAvailable !== false,
      fontsStatus: engine.config.fontsStatus,
      fontsVersion: engine.config.fontVersion,
    },
    ...overrides,
  });
}

function useService(service) {
  pageServiceModule.setSharedPagePreviewServiceForTests(service);
}

function httpRequest(method, urlPath, { body, headers = {}, raw = false } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const finalHeaders = { Authorization: 'Bearer preview-service-token', ...headers };
    if (payload) {
      finalHeaders['Content-Type'] = 'application/json';
      finalHeaders['Content-Length'] = String(payload.length);
    }
    const req = http.request(
      `${base}${urlPath}`,
      { method, headers: finalHeaders, agent: false },
      res => {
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
            headers: res.headers,
            json,
            buffer,
            text: raw ? '' : buffer.toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const get = (urlPath, options) => httpRequest('GET', urlPath, options);
const post = (urlPath, body, options) => httpRequest('POST', urlPath, { body, ...options });

function fileBase(taskId, fileId) {
  return `/agent-tasks/${taskId}/office-files/${fileId}`;
}

async function waitStatus(taskId, fileId, { timeoutMs = 4000, intervalMs = 20 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const res = await get(`${fileBase(taskId, fileId)}/page-preview`);
    last = res.json;
    if (last && last.status !== 'preparing') return { res, body: last };
    await sleep(intervalMs);
  }
  return { res: null, body: last };
}

async function prepareReady(taskId, fileId, options) {
  const start = await post(`${fileBase(taskId, fileId)}/page-preview`);
  if (start.status === 200 && start.json && start.json.status === 'ready') {
    return { start, ready: start.json };
  }
  const { body } = await waitStatus(taskId, fileId, options);
  return { start, ready: body };
}

let docSeq = 0;

async function createDocxTask({ title = '周会纪要', text = '项目周会纪要 会议决定 行动项', template = 'minutes' } = {}) {
  docSeq += 1;
  const task = tasks.createTask({
    agentId: 'executor',
    taskType: 'action.execute',
    goal: `分页预览测试 ${docSeq}`,
    context: '分页预览测试',
    expectedDeliverables: [manifestModule.KIND],
  });
  tasks.transitionTask(task.taskId, { to: 'accepted' });
  tasks.transitionTask(task.taskId, { to: 'running' });
  const bundle = await officeService.prepareBundleAsync({
    taskId: task.taskId,
    spec: {
      files: [
        {
          format: 'docx',
          name: `文档${docSeq}.docx`,
          template,
          document: {
            version: 1,
            title,
            blocks: [
              { type: 'heading', level: 1, text: title },
              { type: 'paragraph', text },
            ],
          },
        },
      ],
    },
  });
  const artifact = artifactStore.persist({
    kind: manifestModule.KIND,
    content: bundle.manifest,
    taskId: task.taskId,
  });
  const refs = [{ kind: artifact.kind, id: artifact.id, version: artifact.version }];
  artifactStore.confirmRefs(refs, { taskId: task.taskId });
  tasks.transitionTask(task.taskId, { to: 'completed', result: { artifacts: refs } });
  const file = officeService.resolveFile(bundle.manifest, bundle.manifest.files[0].fileId);
  return {
    taskId: task.taskId,
    fileId: file.fileId,
    manifest: bundle.manifest,
    bytes: file.bytes,
    sha256: crypto.createHash('sha256').update(file.bytes).digest('hex'),
  };
}

async function main() {
  const { app } = require(path.join(SERVER, 'index.js'));
  server = await new Promise(resolve => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
  });
  base = `http://127.0.0.1:${server.address().port}`;

  // 预生成两份真实已提交 DOCX 任务（走真实 office service + 产物提交协议）。
  const taskA = await createDocxTask({ title: '周会纪要', text: '项目周会纪要 会议决定 行动项' });
  const taskB = await createDocxTask({ title: '工作报告', text: '工作报告 摘要 进展 行动项 风险' });

  // ================= A. 能力声明与开关 =================
  console.log('\nA. 能力声明、开关与向后兼容');
  const engine1 = createFakeEngine();
  const service1 = makeService(engine1, { cacheDir: path.join(TMP, 'cache-main') });
  useService(service1);

  const meta = await get('/');
  const cap = meta.json && meta.json.capabilities && meta.json.capabilities.pagePreview;
  check('GET / 声明 pagePreview 能力', Boolean(cap));
  check(
    '能力含支持格式、可用性与宽度/租约信息',
    cap.enabled === true &&
      cap.available === true &&
      Array.isArray(cap.formats) &&
      cap.formats.includes('docx') &&
      Array.isArray(cap.widths) &&
      cap.widths.join(',') === '960,1600' &&
      cap.leaseTtlMs === 800 &&
      cap.retryAfterMs === 20
  );
  check('能力查询不启动 LibreOffice（probe/layout 为 0）', engine1.state.probes === 0 && engine1.state.layouts === 0);
  check('能力声明不含本地路径', !JSON.stringify(cap).includes(TMP));

  const disabledEngine = createFakeEngine();
  const disabledService = makeService(disabledEngine, { enabled: false });
  const disabledCaps = disabledService.capabilities();
  check(
    '开关关闭时能力 enabled=false/available=false 且给出原因',
    disabledCaps.enabled === false &&
      disabledCaps.available === false &&
      disabledCaps.reason === 'office_preview_disabled'
  );
  useService(disabledService);
  const disabledPost = await post(`${fileBase(taskA.taskId, taskA.fileId)}/page-preview`);
  check('开关关闭 POST → 409 office_preview_disabled', disabledPost.status === 409 && disabledPost.json.code === 'office_preview_disabled');
  const disabledStatus = await get(`${fileBase(taskA.taskId, taskA.fileId)}/page-preview`);
  check(
    '开关关闭 GET 状态 → 200 unsupported + 降级原因',
    disabledStatus.status === 200 &&
      disabledStatus.json.status === 'unsupported' &&
      disabledStatus.json.reason === 'office_preview_disabled' &&
      disabledStatus.json.degraded === true
  );
  const disabledPage = await get(
    `${fileBase(taskA.taskId, taskA.fileId)}/page-preview/pages/1?width=960&version=pv1_${'0'.repeat(64)}`
  );
  check('开关关闭按页请求 → 409 office_preview_disabled', disabledPage.status === 409 && disabledPage.json.code === 'office_preview_disabled');
  const disabledSearch = await get(
    `${fileBase(taskA.taskId, taskA.fileId)}/page-preview/search?q=x&version=pv1_${'0'.repeat(64)}`
  );
  check('开关关闭搜索 → 409 office_preview_disabled', disabledSearch.status === 409 && disabledSearch.json.code === 'office_preview_disabled');
  check('关闭分页预览不触发引擎', disabledEngine.state.probes === 0 && disabledEngine.state.layouts === 0);

  // 旧摘要 / 列表 / 下载不受影响；预览开关与生成开关独立。
  const oldSummary = await get(`${fileBase(taskA.taskId, taskA.fileId)}/preview`);
  check('旧摘要接口仍返回文本摘要', oldSummary.status === 200 && oldSummary.json.kind === 'text' && String(oldSummary.json.text).includes('周会纪要'));
  const oldDownload = await get(`${fileBase(taskA.taskId, taskA.fileId)}/download`, { raw: true });
  check('下载仍返回原 DOCX（不是 PDF）', oldDownload.status === 200 && oldDownload.buffer.subarray(0, 2).toString('hex') === '504b');
  const oldList = await get(`/agent-tasks/${taskA.taskId}/office-files`);
  check('列表接口不变', oldList.status === 200 && oldList.json.deliveryState === 'ready' && oldList.json.fileCount === 1);

  process.env.BLUEBIRD_OFFICE_DOCX = '0';
  useService(service1);
  const summaryWithoutDocxSwitch = await get(`${fileBase(taskA.taskId, taskA.fileId)}/preview`);
  const downloadWithoutDocxSwitch = await get(`${fileBase(taskA.taskId, taskA.fileId)}/download`, { raw: true });
  check(
    '历史 DOCX 摘要/下载不依赖生成开关',
    summaryWithoutDocxSwitch.status === 200 && downloadWithoutDocxSwitch.status === 200
  );
  const previewIndependent = await post(`${fileBase(taskA.taskId, taskA.fileId)}/page-preview`);
  check('分页预览开关独立于生成开关（DOCX 生成关仍可准备）', previewIndependent.status === 202 && previewIndependent.json.status === 'preparing');
  const independentReady = await waitStatus(taskA.taskId, taskA.fileId);
  check('独立开关下准备完成', independentReady.body && independentReady.body.status === 'ready');
  process.env.BLUEBIRD_OFFICE_DOCX = '1';

  const missingEngine = createFakeEngine({ probeAvailable: false, probeReason: 'office_preview_engine_missing' });
  const missingService = makeService(missingEngine);
  useService(missingService);
  const missingCaps = missingService.capabilities();
  check('缺引擎能力声明 available=false + reason', missingCaps.available === false && missingCaps.reason === 'office_preview_engine_missing');
  const missingStatus = await get(`${fileBase(taskB.taskId, taskB.fileId)}/page-preview`);
  check(
    '缺引擎 GET 状态 → unsupported + engine_missing',
    missingStatus.status === 200 && missingStatus.json.status === 'unsupported' && missingStatus.json.reason === 'office_preview_engine_missing'
  );
  const missingPost = await post(`${fileBase(taskB.taskId, taskB.fileId)}/page-preview`);
  check('缺引擎 POST → 503 office_preview_engine_missing', missingPost.status === 503 && missingPost.json.code === 'office_preview_engine_missing');
  const missingSummary = await get(`${fileBase(taskB.taskId, taskB.fileId)}/preview`);
  const missingDownload = await get(`${fileBase(taskB.taskId, taskB.fileId)}/download`, { raw: true });
  check('缺引擎时摘要/下载仍可用', missingSummary.status === 200 && missingDownload.status === 200);
  check('缺引擎探测失败也不启动排版', missingEngine.state.layouts === 0);

  const missingFontsEngine = createFakeEngine({ fontsStatus: 'missing' });
  const missingFontsService = makeService(missingFontsEngine);
  useService(missingFontsService);
  const missingFontsStatus = await get(`${fileBase(taskB.taskId, taskB.fileId)}/page-preview`);
  check(
    '字体缺失 GET 状态 → unsupported + fonts_missing',
    missingFontsStatus.status === 200 && missingFontsStatus.json.status === 'unsupported' && missingFontsStatus.json.reason === 'office_preview_fonts_missing'
  );

  // 普通 GET/列表/摘要/状态查询不得触发引擎。
  const engineQuiet = createFakeEngine();
  const serviceQuiet = makeService(engineQuiet);
  useService(serviceQuiet);
  await get('/');
  await get(`/agent-tasks/${taskA.taskId}/office-files`);
  await get(`${fileBase(taskA.taskId, taskA.fileId)}/preview`);
  await get(`${fileBase(taskA.taskId, taskA.fileId)}/page-preview`);
  check(
    '启动/能力/摘要/列表/状态查询不触发 LibreOffice',
    engineQuiet.state.probes === 0 && engineQuiet.state.layouts === 0 && engineQuiet.state.renders === 0
  );

  // ================= B. 私有缓存、冷/热路径与重启复用 =================
  console.log('\nB. 私有缓存、冷/热路径与重启复用');
  const mainEngine = createFakeEngine({ layoutDelayMs: 40 });
  // 使用生产默认私有缓存目录（<DATA_DIR>/cache/office-preview），验证备份排除真实路径。
  const mainCacheDir = path.join(TMP, 'cache', 'office-preview');
  const events = [];
  const serviceMain = makeService(mainEngine, { cacheDir: mainCacheDir });
  const originalPublish = serviceMain.cache.publishEntry.bind(serviceMain.cache);
  serviceMain.cache.publishEntry = async args => {
    const result = await originalPublish(args);
    events.push({
      type: 'publish',
      pdfExists: fs.existsSync(path.join(serviceMain.cache.entryDir(args.key), 'document.pdf')),
    });
    return result;
  };
  const originalDispose = mainEngine.dispose.bind(mainEngine);
  mainEngine.dispose = async handle => {
    events.push({ type: 'dispose' });
    return originalDispose(handle);
  };
  useService(serviceMain);

  const coldStart = await post(`${fileBase(taskA.taskId, taskA.fileId)}/page-preview`);
  check('首次 POST → 202 preparing', coldStart.status === 202 && coldStart.json.status === 'preparing');
  check(
    '202 响应带 version / retryAfterMs / leaseTtlMs',
    /^pv1_[0-9a-f]{64}$/.test(coldStart.json.version) &&
      coldStart.json.retryAfterMs === 20 &&
      coldStart.json.leaseTtlMs === 800
  );
  check('202 响应带 Retry-After 头', coldStart.headers['retry-after'] === '1');
  const versionA = coldStart.json.version;

  const readyA = await waitStatus(taskA.taskId, taskA.fileId);
  check(
    '轮询后 ready 且返回页数/比例/可搜索',
    readyA.body.status === 'ready' &&
      readyA.body.pageCount === 3 &&
      Array.isArray(readyA.body.pages) &&
      readyA.body.pages.length === 3 &&
      Math.abs(readyA.body.pages[0].aspectRatio - 0.7067) < 0.001 &&
      Array.isArray(readyA.body.pageRatios) &&
      readyA.body.pageRatios.length === 3 &&
      readyA.body.searchable === true &&
      readyA.body.version === versionA
  );
  check('ready 响应不泄露本地路径/内部键', !JSON.stringify(readyA.body).includes(TMP) && !JSON.stringify(readyA.body).includes('document.pdf'));
  check('冷路径：probe=1、layout=1', mainEngine.state.probes === 1 && mainEngine.state.layouts === 1);
  check(
    '缓存发布先完成独立副本，再释放排版句柄',
    events.length >= 2 &&
      events[0].type === 'publish' &&
      events[0].pdfExists === true &&
      events[1].type === 'dispose',
    JSON.stringify(events.slice(0, 3))
  );

  const cacheKeyA = cacheStoreModule.keyFromVersion(versionA);
  const entryDirA = serviceMain.cache.entryDir(cacheKeyA);
  check(
    '私有缓存包含 PDF/meta/文本索引（页图按需生成）',
    fs.existsSync(path.join(entryDirA, 'document.pdf')) &&
      fs.existsSync(path.join(entryDirA, 'meta.json')) &&
      fs.existsSync(path.join(entryDirA, 'text.json')) &&
      !fs.existsSync(path.join(entryDirA, 'pages', 'p001-w960.png'))
  );
  const statsAfterCold = serviceMain.stats();
  check(
    '缓存大小统计计入 PDF/页图/索引',
    statsAfterCold.cache.bytes > 0 && statsAfterCold.cache.entries === 1 && statsAfterCold.cache.published === 1
  );
  check(
    '缓存只存派生数据，不污染任务产物目录',
    !fs.existsSync(path.join(TMP, 'agents', 'office-files', cacheKeyA)) &&
      fs.readdirSync(path.join(TMP, 'agents', 'office-files')).some(name => name.startsWith('grp_'))
  );

  const hotPost = await post(`${fileBase(taskA.taskId, taskA.fileId)}/page-preview`);
  check('热路径 POST → 200 ready', hotPost.status === 200 && hotPost.json.status === 'ready' && hotPost.json.version === versionA);
  check('热路径不重新探测/排版', mainEngine.state.probes === 1 && mainEngine.state.layouts === 1);
  const hotStatus = await get(`${fileBase(taskA.taskId, taskA.fileId)}/page-preview`);
  check('热路径状态 ready', hotStatus.status === 200 && hotStatus.json.status === 'ready' && hotStatus.json.version === versionA);

  // 按页渲染与 ETag/304
  const page1 = await get(`${fileBase(taskA.taskId, taskA.fileId)}/page-preview/pages/1?width=960&version=${versionA}`, { raw: true });
  check(
    '首页返回 PNG 且宽 960',
    page1.status === 200 &&
      page1.headers['content-type'] === 'image/png' &&
      page1.headers['x-preview-cache'] === 'miss' &&
      page1.buffer.length > 100 &&
      require(path.join(SERVER, 'office/preview/pdf-pages')).decodePng(page1.buffer).width === 960
  );
  check('首页渲染后写入缓存页图', fs.existsSync(path.join(entryDirA, 'pages', 'p001-w960.png')));
  const etag1 = page1.headers.etag;
  const page1Again = await get(`${fileBase(taskA.taskId, taskA.fileId)}/page-preview/pages/1?width=960&version=${versionA}`, { raw: true });
  check(
    '同页同宽命中缓存（渲染次数不增）',
    page1Again.status === 200 &&
      page1Again.headers['x-preview-cache'] === 'hit' &&
      page1Again.headers.etag === etag1 &&
      mainEngine.state.renders === 1
  );
  const page1Hd = await get(`${fileBase(taskA.taskId, taskA.fileId)}/page-preview/pages/1?width=1600&version=${versionA}`, { raw: true });
  check('1600 高清按需渲染并缓存', page1Hd.status === 200 && page1Hd.headers['x-preview-width'] === '1600' && mainEngine.state.renders === 2);
  const page2 = await get(`${fileBase(taskA.taskId, taskA.fileId)}/page-preview/pages/2?width=960&version=${versionA}`, { raw: true });
  check('翻页按需渲染第 2 页', page2.status === 200 && mainEngine.state.renders === 3);

  const notModified = await get(`${fileBase(taskA.taskId, taskA.fileId)}/page-preview/pages/1?width=960&version=${versionA}`, {
    raw: true,
    headers: { 'If-None-Match': etag1 },
  });
  check(
    'If-None-Match 命中 → 304 且无响应体',
    notModified.status === 304 && notModified.buffer.length === 0 && notModified.headers.etag === etag1
  );
  check('304 不触发重新渲染', mainEngine.state.renders === 3);
  const staleEtag = await get(`${fileBase(taskA.taskId, taskA.fileId)}/page-preview/pages/1?width=960&version=${versionA}`, {
    raw: true,
    headers: { 'If-None-Match': '"other"' },
  });
  check('不匹配的 ETag 返回 200', staleEtag.status === 200 && staleEtag.buffer.length > 100);

  // 输入边界
  const pageZero = await get(`${fileBase(taskA.taskId, taskA.fileId)}/page-preview/pages/0?width=960&version=${versionA}`);
  check('页码 0 → 400 office_preview_page_invalid', pageZero.status === 400 && pageZero.json.code === 'office_preview_page_invalid');
  const pageOut = await get(`${fileBase(taskA.taskId, taskA.fileId)}/page-preview/pages/99?width=960&version=${versionA}`);
  check(
    '越界页码 → 400 且带 pageCount',
    pageOut.status === 400 && pageOut.json.code === 'office_preview_page_invalid' && pageOut.json.pageCount === 3
  );
  const widthBad = await get(`${fileBase(taskA.taskId, taskA.fileId)}/page-preview/pages/1?width=1200&version=${versionA}`);
  check('非法宽度 → 400 office_preview_width_invalid', widthBad.status === 400 && widthBad.json.code === 'office_preview_width_invalid');
  const versionMissing = await get(`${fileBase(taskA.taskId, taskA.fileId)}/page-preview/pages/1?width=960`);
  check('缺少 version → 400 office_preview_version_invalid', versionMissing.status === 400 && versionMissing.json.code === 'office_preview_version_invalid');
  const versionStale = await get(`${fileBase(taskA.taskId, taskA.fileId)}/page-preview/pages/1?width=960&version=pv1_${'0'.repeat(64)}`);
  check(
    '旧版本 → 409 office_preview_version_stale 并给当前版本',
    versionStale.status === 409 &&
      versionStale.json.code === 'office_preview_version_stale' &&
      versionStale.json.currentVersion === versionA
  );

  // 重启复用：同一 cacheDir 新建服务与新引擎实例
  const engine2 = createFakeEngine();
  const serviceRestart = makeService(engine2, { cacheDir: mainCacheDir });
  useService(serviceRestart);
  const restartPost = await post(`${fileBase(taskA.taskId, taskA.fileId)}/page-preview`);
  check(
    '重启后 POST 命中缓存 → 200 ready',
    restartPost.status === 200 && restartPost.json.status === 'ready' && restartPost.json.version === versionA
  );
  check(
    '重启命中：排版启动次数为 0、版本探测为 0',
    engine2.state.layouts === 0 && engine2.state.probes === 0
  );
  const restartStatus = await get(`${fileBase(taskA.taskId, taskA.fileId)}/page-preview`);
  check('重启后状态 ready 且可搜索', restartStatus.status === 200 && restartStatus.json.status === 'ready' && restartStatus.json.searchable === true);
  const restartPage1 = await get(`${fileBase(taskA.taskId, taskA.fileId)}/page-preview/pages/1?width=960&version=${versionA}`, { raw: true });
  check(
    '重启后已缓存页直接命中（不重开 PDF、不排版）',
    restartPage1.status === 200 &&
      restartPage1.headers['x-preview-cache'] === 'hit' &&
      engine2.state.renders === 0 &&
      engine2.state.layouts === 0
  );
  const restartPage3 = await get(`${fileBase(taskA.taskId, taskA.fileId)}/page-preview/pages/3?width=960&version=${versionA}`, { raw: true });
  check(
    '重启后未缓存页从私有 PDF 重开渲染（不重新排版）',
    restartPage3.status === 200 &&
      restartPage3.headers['x-preview-cache'] === 'miss' &&
      engine2.state.renders === 1 &&
      engine2.state.layouts === 0 &&
      engine2.state.reopened >= 1
  );

  // 损坏条目：不可返回，单条失效重建
  console.log('\nB2. 缓存损坏与单条失效重建');
  // 先准备第二份文档作为对照
  const readyB = await prepareReady(taskB.taskId, taskB.fileId);
  check('第二份文档缓存就绪', readyB.ready && readyB.ready.status === 'ready');
  const versionB = readyB.ready.version;
  const keyB = cacheStoreModule.keyFromVersion(versionB);
  const entryDirB = serviceRestart.cache.entryDir(keyB);
  const layoutsBeforeCorrupt = engine2.state.layouts;

  // 1) PDF 损坏
  fs.writeFileSync(path.join(entryDirA, 'document.pdf'), '%PDF- broken bytes');
  const corruptPdfPost = await post(`${fileBase(taskA.taskId, taskA.fileId)}/page-preview`);
  check('PDF 损坏：POST 不复用坏条目而是重建（202）', corruptPdfPost.status === 202 && corruptPdfPost.json.version === versionA);
  const rebuiltA = await waitStatus(taskA.taskId, taskA.fileId);
  check(
    'PDF 损坏：重建后 ready，layout 次数 +1',
    rebuiltA.body.status === 'ready' && engine2.state.layouts === layoutsBeforeCorrupt + 1
  );
  const rebuiltPage = await get(`${fileBase(taskA.taskId, taskA.fileId)}/page-preview/pages/1?width=960&version=${versionA}`, { raw: true });
  check('重建后页面可读且不是损坏字节', rebuiltPage.status === 200 && rebuiltPage.buffer.subarray(0, 4).toString('hex') === '89504e47');

  // 2) meta 损坏
  fs.writeFileSync(path.join(entryDirA, 'meta.json'), '{not-json');
  const corruptMetaStatus = await get(`${fileBase(taskA.taskId, taskA.fileId)}/page-preview`);
  check(
    'meta 损坏：状态 failed retryable 且不复用坏条目',
    corruptMetaStatus.status === 200 &&
      corruptMetaStatus.json.status === 'failed' &&
      corruptMetaStatus.json.retryable === true &&
      corruptMetaStatus.json.reason === 'office_preview_cache_corrupted'
  );
  const corruptMetaPost = await post(`${fileBase(taskA.taskId, taskA.fileId)}/page-preview`);
  const rebuiltA2 = await waitStatus(taskA.taskId, taskA.fileId);
  check(
    'meta 损坏：显式重试后单条重建成功',
    corruptMetaPost.status === 202 && rebuiltA2.body.status === 'ready' && engine2.state.layouts === layoutsBeforeCorrupt + 2
  );
  const otherStillReady = await get(`${fileBase(taskB.taskId, taskB.fileId)}/page-preview`);
  check('单条失效不影响其他缓存条目', otherStillReady.status === 200 && otherStillReady.json.status === 'ready' && otherStillReady.json.version === versionB);

  // 3) 页图损坏（先渲染出页图）
  await get(`${fileBase(taskA.taskId, taskA.fileId)}/page-preview/pages/1?width=960&version=${versionA}`, { raw: true });
  const pageFile = path.join(entryDirA, 'pages', 'p001-w960.png');
  const validPng = fs.readFileSync(pageFile);
  const tampered = Buffer.from(validPng);
  tampered[tampered.length - 1] ^= 0xff; // 头部仍合法，像素数据被改坏
  fs.writeFileSync(pageFile, tampered);
  const corruptPage = await get(`${fileBase(taskA.taskId, taskA.fileId)}/page-preview/pages/1?width=960&version=${versionA}`, { raw: true });
  check(
    '页图损坏：拒绝返回坏图 → 409 not_ready（不返回旧字节）',
    corruptPage.status === 409 &&
      corruptPage.json.code === 'office_preview_not_ready' &&
      corruptPage.json.reason === 'office_preview_cache_corrupted' &&
      corruptPage.headers['content-type'] !== 'image/png',
    JSON.stringify({ status: corruptPage.status, json: corruptPage.json, ct: corruptPage.headers['content-type'] })
  );
  const corruptPagePost = await post(`${fileBase(taskA.taskId, taskA.fileId)}/page-preview`);
  const rebuiltA3 = await waitStatus(taskA.taskId, taskA.fileId);
  const fixedPage = await get(`${fileBase(taskA.taskId, taskA.fileId)}/page-preview/pages/1?width=960&version=${versionA}`, { raw: true });
  check(
    '页图损坏：单条重建后返回新图',
    corruptPagePost.status === 202 &&
      rebuiltA3.body.status === 'ready' &&
      fixedPage.status === 200 &&
      engine2.state.layouts === layoutsBeforeCorrupt + 3
  );
  check('页图损坏重建后对照条目仍在', Boolean(fs.existsSync(path.join(entryDirB, 'document.pdf'))));

  // 4) 文本索引损坏
  fs.writeFileSync(path.join(entryDirA, 'text.json'), '{"schemaVersion":1,"pages":[]}');
  const corruptSearch = await get(
    `${fileBase(taskA.taskId, taskA.fileId)}/page-preview/search?q=${encodeURIComponent('行动项')}&version=${versionA}`
  );
  check(
    '文本索引损坏：搜索返回 409 not_ready 且不复用坏索引',
    corruptSearch.status === 409 &&
      corruptSearch.json.code === 'office_preview_not_ready' &&
      corruptSearch.json.reason === 'office_preview_cache_corrupted',
    JSON.stringify({ status: corruptSearch.status, json: corruptSearch.json })
  );
  const rebuiltSearchPost = await post(`${fileBase(taskA.taskId, taskA.fileId)}/page-preview`);
  const rebuiltA4 = await waitStatus(taskA.taskId, taskA.fileId);
  const searchAfterRebuild = await get(
    `${fileBase(taskA.taskId, taskA.fileId)}/page-preview/search?q=${encodeURIComponent('行动项')}&version=${versionA}`
  );
  check(
    '文本索引损坏：重建后搜索恢复',
    rebuiltSearchPost.status === 202 &&
      rebuiltA4.body.status === 'ready' &&
      searchAfterRebuild.status === 200 &&
      searchAfterRebuild.json.results.length >= 1
  );

  // ================= C. 并发、去重、租约与重试 =================
  console.log('\nC. 并发、去重、租约与重试');

  // 同键并发只排版一次
  const engineC = createFakeEngine({ layoutDelayMs: 120 });
  const serviceC = makeService(engineC);
  useService(serviceC);
  const concurrentSame = await Promise.all([
    post(`${fileBase(taskA.taskId, taskA.fileId)}/page-preview`),
    post(`${fileBase(taskA.taskId, taskA.fileId)}/page-preview`),
    post(`${fileBase(taskA.taskId, taskA.fileId)}/page-preview`),
  ]);
  const sameVersions = new Set(concurrentSame.map(item => item.json.version));
  check(
    '同键三并发 POST：全部 202 preparing、同一版本',
    concurrentSame.every(item => item.status === 202 && item.json.status === 'preparing') &&
      sameVersions.size === 1
  );
  const sameReady = await waitStatus(taskA.taskId, taskA.fileId);
  check(
    '同键三并发只排版一次',
    sameReady.body.status === 'ready' && engineC.state.layouts === 1
  );

  // 三份不同文档并发：全服务共享 1 个重型排版槽
  const taskC = await createDocxTask({ title: '文档C', text: '文档C 内容 行动项' });
  const taskD = await createDocxTask({ title: '文档D', text: '文档D 内容 行动项' });
  const taskE = await createDocxTask({ title: '文档E', text: '文档E 内容 行动项' });
  const engineSlot = createFakeEngine({ layoutDelayMs: 80 });
  const serviceSlot = makeService(engineSlot);
  useService(serviceSlot);
  const concurrentDiff = await Promise.all([
    post(`${fileBase(taskC.taskId, taskC.fileId)}/page-preview`),
    post(`${fileBase(taskD.taskId, taskD.fileId)}/page-preview`),
    post(`${fileBase(taskE.taskId, taskE.fileId)}/page-preview`),
  ]);
  check('三份不同文档并发 POST 均进入 preparing', concurrentDiff.every(item => item.status === 202));
  const readyC = await waitStatus(taskC.taskId, taskC.fileId, { timeoutMs: 6000 });
  const readyD = await waitStatus(taskD.taskId, taskD.fileId, { timeoutMs: 6000 });
  const readyE = await waitStatus(taskE.taskId, taskE.fileId, { timeoutMs: 6000 });
  check(
    '三并发全部完成且单槽串行（峰值 1、layout=3）',
    readyC.body.status === 'ready' &&
      readyD.body.status === 'ready' &&
      readyE.body.status === 'ready' &&
      engineSlot.state.peakLayouts === 1 &&
      engineSlot.state.layouts === 3
  );

  // 同页同宽去重
  const versionC = readyC.body.version;
  const pageC = await get(`${fileBase(taskC.taskId, taskC.fileId)}/page-preview/pages/1?width=960&version=${versionC}`, { raw: true });
  check('页渲染测试前置页面可读', pageC.status === 200);
  const engineRender = createFakeEngine({ renderDelayMs: 150 });
  const serviceRender = makeService(engineRender, { renderConcurrency: 1 });
  useService(serviceRender);
  // 准备一份新文档以测同页并发去重（避免上面的缓存页图直接命中）
  const taskF = await createDocxTask({ title: '文档F', text: '文档F 并发页渲染 行动项' });
  const readyF = await prepareReady(taskF.taskId, taskF.fileId);
  const versionF = readyF.ready.version;
  const rendersBefore = engineRender.state.renders;
  const samePages = await Promise.all([
    get(`${fileBase(taskF.taskId, taskF.fileId)}/page-preview/pages/2?width=960&version=${versionF}`, { raw: true }),
    get(`${fileBase(taskF.taskId, taskF.fileId)}/page-preview/pages/2?width=960&version=${versionF}`, { raw: true }),
    get(`${fileBase(taskF.taskId, taskF.fileId)}/page-preview/pages/2?width=960&version=${versionF}`, { raw: true }),
  ]);
  check(
    '同页同宽三并发只渲染一次且 ETag 一致',
    samePages.every(item => item.status === 200) &&
      new Set(samePages.map(item => item.headers.etag)).size === 1 &&
      engineRender.state.renders === rendersBefore + 1
  );
  check('同页去重计数', serviceRender.stats().pageDedup >= 2);

  // 按页渲染并发限制（renderConcurrency=1）
  const page2F = await get(`${fileBase(taskF.taskId, taskF.fileId)}/page-preview/pages/2?width=960&version=${versionF}`, { raw: true });
  const page1F = await get(`${fileBase(taskF.taskId, taskF.fileId)}/page-preview/pages/1?width=960&version=${versionF}`, { raw: true });
  const page3F = await get(`${fileBase(taskF.taskId, taskF.fileId)}/page-preview/pages/3?width=960&version=${versionF}`, { raw: true });
  check(
    '按页渲染并发受限（峰值 1）',
    page2F.status === 200 &&
      page1F.status === 200 &&
      page3F.status === 200 &&
      engineRender.state.peakRenders === 1
  );

  // 像素预算
  const engineTall = createFakeEngine({ heightPt: 20000 });
  const serviceTall = makeService(engineTall);
  useService(serviceTall);
  const taskTall = await createDocxTask({ title: '超长页', text: '超长页 像素预算' });
  const readyTall = await prepareReady(taskTall.taskId, taskTall.fileId);
  const tallPage = await get(
    `${fileBase(taskTall.taskId, taskTall.fileId)}/page-preview/pages/1?width=960&version=${readyTall.ready.version}`
  );
  check(
    '单页像素超限 → 413 office_preview_budget_exceeded（不渲染）',
    tallPage.status === 413 &&
      tallPage.json.code === 'office_preview_budget_exceeded' &&
      engineTall.state.renders === 0
  );

  // 租约过期取消未完成工作 + 显式重试
  const engineLease = createFakeEngine({ layoutDelayMs: 2500 });
  const serviceLease = makeService(engineLease, { leaseTtlMs: 140, retryAfterMs: 20 });
  useService(serviceLease);
  const taskG = await createDocxTask({ title: '租约取消', text: '租约取消 内容' });
  const leasePost = await post(`${fileBase(taskG.taskId, taskG.fileId)}/page-preview`);
  check('租约场景 POST 202', leasePost.status === 202 && leasePost.json.leaseTtlMs === 140);
  await sleep(360);
  const afterLease = await get(`${fileBase(taskG.taskId, taskG.fileId)}/page-preview`);
  check(
    '租约过期后未完成工作被取消（failed + cancelled）',
    afterLease.status === 200 &&
      afterLease.json.status === 'failed' &&
      afterLease.json.reason === 'office_preview_cancelled' &&
      afterLease.json.retryable === true
  );
  check('租约过期触发 abort 且释放排版槽', engineLease.state.aborts >= 1 && engineLease.state.activeLayouts === 0);
  check('租约过期计数', serviceLease.stats().leaseExpirations === 1);
  engineLease.config.layoutDelayMs = 20;
  const leaseRetry = await post(`${fileBase(taskG.taskId, taskG.fileId)}/page-preview`);
  const leaseRetryReady = await waitStatus(taskG.taskId, taskG.fileId);
  check(
    '取消后显式重试成功（layout=2）',
    leaseRetry.status === 202 &&
      leaseRetryReady.body.status === 'ready' &&
      engineLease.state.layouts === 2
  );

  // POST 202 后连接立即关闭：不应取消，靠状态轮询续租完成
  const engineDetach = createFakeEngine({ layoutDelayMs: 220 });
  const serviceDetach = makeService(engineDetach, { leaseTtlMs: 500, retryAfterMs: 20 });
  useService(serviceDetach);
  const taskH = await createDocxTask({ title: '断连不取消', text: '断连不取消 内容' });
  await new Promise((resolve, reject) => {
    const req = http.request(
      `${base}${fileBase(taskH.taskId, taskH.fileId)}/page-preview`,
      {
        method: 'POST',
        headers: { Authorization: 'Bearer preview-service-token', Connection: 'close' },
        agent: false,
      },
      res => {
        // 收到 202 响应头后立即断开连接，不读响应体。
        res.destroy();
        resolve();
      }
    );
    req.on('error', () => resolve());
    req.end();
  });
  const detachedReady = await waitStatus(taskH.taskId, taskH.fileId, { timeoutMs: 3000, intervalMs: 60 });
  check(
    'POST 202 后连接关闭不取消工作，状态轮询续租直至 ready',
    detachedReady.body.status === 'ready' &&
      engineDetach.state.layouts === 1 &&
      serviceDetach.stats().leaseExpirations === 0
  );

  // 状态轮询续租避免误取消：layout 比 leaseTtl 长，持续轮询应完成
  const engineRenew = createFakeEngine({ layoutDelayMs: 520 });
  const serviceRenew = makeService(engineRenew, { leaseTtlMs: 260, retryAfterMs: 20 });
  useService(serviceRenew);
  const taskI = await createDocxTask({ title: '续租', text: '续租 内容' });
  await post(`${fileBase(taskI.taskId, taskI.fileId)}/page-preview`);
  const renewed = await waitStatus(taskI.taskId, taskI.fileId, { timeoutMs: 4000, intervalMs: 70 });
  check(
    '状态轮询续租：layout 长于租约仍完成（不误取消）',
    renewed.body.status === 'ready' &&
      engineRenew.state.layouts === 1 &&
      serviceRenew.stats().leaseExpirations === 0
  );

  // 失败可显式重试
  const engineFail = createFakeEngine();
  const serviceFail = makeService(engineFail);
  useService(serviceFail);
  const taskJ = await createDocxTask({ title: '失败重试', text: '失败重试 内容' });
  engineFail.config.failNext = 'office_preview_layout_failed';
  await post(`${fileBase(taskJ.taskId, taskJ.fileId)}/page-preview`);
  const failedStatus = await waitStatus(taskJ.taskId, taskJ.fileId);
  check(
    '排版失败 → failed retryable（不更改任务状态）',
    failedStatus.body.status === 'failed' &&
      failedStatus.body.reason === 'office_preview_layout_failed' &&
      failedStatus.body.retryable === true &&
      tasks.getTask(taskJ.taskId).status === 'completed'
  );
  const failRetry = await post(`${fileBase(taskJ.taskId, taskJ.fileId)}/page-preview`);
  const failRetryReady = await waitStatus(taskJ.taskId, taskJ.fileId);
  check(
    '失败后显式 POST 重试成功',
    failRetry.status === 202 && failRetryReady.body.status === 'ready' && engineFail.state.layouts === 2
  );

  // 过期回调不能覆盖新版本（第一次忽略 abort、慢返回；重试快速成功）
  const engineStale = createFakeEngine({
    layoutDelayMs: callIndex => (callIndex === 1 ? 700 : 15),
    pageCount: callIndex => (callIndex === 1 ? 2 : 3),
    ignoreAbort: true,
  });
  const serviceStale = makeService(engineStale, { leaseTtlMs: 120, retryAfterMs: 15 });
  useService(serviceStale);
  const taskK = await createDocxTask({ title: '过期回调', text: '过期回调 内容' });
  await post(`${fileBase(taskK.taskId, taskK.fileId)}/page-preview`);
  await sleep(300); // 租约过期，旧任务标记 failed 但旧排版仍会晚返回
  const staleRetry = await post(`${fileBase(taskK.taskId, taskK.fileId)}/page-preview`);
  const staleReady = await waitStatus(taskK.taskId, taskK.fileId);
  check(
    '过期回调场景：显式重试成功且为新版本（pageCount=3）',
    staleRetry.status === 202 &&
      staleReady.body.status === 'ready' &&
      staleReady.body.pageCount === 3
  );
  await sleep(560); // 等旧回调彻底返回
  const afterOldCallback = await get(`${fileBase(taskK.taskId, taskK.fileId)}/page-preview`);
  const staleKey = cacheStoreModule.keyFromVersion(staleReady.body.version);
  const staleMeta = serviceStale.cache.readMeta(staleKey);
  check(
    '过期回调未覆盖新版本缓存',
    afterOldCallback.json.status === 'ready' &&
      afterOldCallback.json.pageCount === 3 &&
      staleMeta.pageCount === 3 &&
      engineStale.state.layouts === 2
  );

  // ================= D. 权限、版本、搜索与脱敏 =================
  console.log('\nD. 权限、版本、搜索与脱敏');
  const engineAuth = createFakeEngine();
  const serviceAuth = makeService(engineAuth, { cacheDir: path.join(TMP, 'cache-auth') });
  useService(serviceAuth);
  const authReady = await prepareReady(taskA.taskId, taskA.fileId);
  const authVersion = authReady.ready.version;

  const noAuth = await httpRequest('GET', `${fileBase(taskA.taskId, taskA.fileId)}/page-preview`, {
    headers: { Authorization: 'Bearer wrong-token' },
  });
  check('错误令牌 → 401', noAuth.status === 401);

  const crossPost = await post(`${fileBase(taskB.taskId, taskA.fileId)}/page-preview`);
  const crossStatus = await get(`${fileBase(taskB.taskId, taskA.fileId)}/page-preview`);
  const crossPage = await get(`${fileBase(taskB.taskId, taskA.fileId)}/page-preview/pages/1?width=960&version=${authVersion}`, { raw: true });
  const crossSearch = await get(`${fileBase(taskB.taskId, taskA.fileId)}/page-preview/search?q=x&version=${authVersion}`);
  check(
    '跨任务访问（POST/GET/页面/搜索）全部 404，不返回缓存',
    crossPost.status === 404 &&
      crossPost.json.code === 'office_file_not_found' &&
      crossStatus.status === 404 &&
      crossPage.status === 404 &&
      crossPage.headers['content-type'] !== 'image/png' &&
      crossSearch.status === 404
  );
  const unknownTask = await get(`/agent-tasks/no-such-task/office-files/${taskA.fileId}/page-preview`);
  check('未知任务 → 404 task_not_found', unknownTask.status === 404 && unknownTask.json.code === 'task_not_found');

  // 原件撤销/缺失：即使带 If-None-Match 也不得返回 304 或缓存字节
  const taskRevoke = await createDocxTask({ title: '撤销测试', text: '撤销测试 内容 行动项' });
  const revokeReady = await prepareReady(taskRevoke.taskId, taskRevoke.fileId);
  const revokeVersion = revokeReady.ready.version;
  const revokePage = await get(`${fileBase(taskRevoke.taskId, taskRevoke.fileId)}/page-preview/pages/1?width=960&version=${revokeVersion}`, { raw: true });
  const revokeEtag = revokePage.headers.etag;
  const blobPath = path.join(TMP, 'agents', 'office-files', taskRevoke.manifest.files[0].blobKey);
  check('撤销测试前置：原件存在', fs.existsSync(blobPath));
  const blobBytes = fs.readFileSync(blobPath);
  fs.rmSync(blobPath);
  const revokedPage = await get(`${fileBase(taskRevoke.taskId, taskRevoke.fileId)}/page-preview/pages/1?width=960&version=${revokeVersion}`, {
    raw: true,
    headers: { 'If-None-Match': revokeEtag },
  });
  const revokedStatus = await get(`${fileBase(taskRevoke.taskId, taskRevoke.fileId)}/page-preview`);
  const revokedSearch = await get(`${fileBase(taskRevoke.taskId, taskRevoke.fileId)}/page-preview/search?q=${encodeURIComponent('行动项')}&version=${revokeVersion}`);
  check(
    '原件缺失：页面/状态/搜索均拒绝，不返回 304 或缓存字节',
    revokedPage.status === 409 &&
      revokedPage.json.code === 'office_files_unavailable' &&
      revokedPage.headers['content-type'] !== 'image/png' &&
      revokedStatus.status === 409 &&
      revokedStatus.json.code === 'office_files_unavailable' &&
      revokedSearch.status === 409 &&
      revokedSearch.json.code === 'office_files_unavailable'
  );
  // 原件变更（字节与清单哈希不一致）：同样不得返回缓存字节或 304。
  fs.writeFileSync(blobPath, Buffer.from('tampered original bytes'));
  const changedPage = await get(`${fileBase(taskRevoke.taskId, taskRevoke.fileId)}/page-preview/pages/1?width=960&version=${revokeVersion}`, {
    raw: true,
    headers: { 'If-None-Match': revokeEtag },
  });
  const changedPost = await post(`${fileBase(taskRevoke.taskId, taskRevoke.fileId)}/page-preview`);
  check(
    '原件变更：页面/重试均拒绝，不返回缓存或 304',
    changedPage.status === 409 &&
      changedPage.json.code === 'office_files_unavailable' &&
      changedPage.headers['content-type'] !== 'image/png' &&
      changedPost.status === 409 &&
      changedPost.json.code === 'office_files_unavailable'
  );
  // 恢复原件，避免影响后续备份一致性校验（撤销/变更场景已断言完毕）。
  fs.writeFileSync(blobPath, blobBytes);

  // 旧版本：引擎升级后旧 version 要求刷新，新版本重新排版并可用
  const engineUpgrade = createFakeEngine({ version: '1.0.0' });
  const upgradeDir = path.join(TMP, 'cache-upgrade');
  const serviceOld = makeService(engineUpgrade, { cacheDir: upgradeDir });
  useService(serviceOld);
  const taskUpgrade = await createDocxTask({ title: '版本升级', text: '版本升级 内容 行动项' });
  const oldReady = await prepareReady(taskUpgrade.taskId, taskUpgrade.fileId);
  const oldVersion = oldReady.ready.version;
  const oldPage = await get(`${fileBase(taskUpgrade.taskId, taskUpgrade.fileId)}/page-preview/pages/1?width=960&version=${oldVersion}`, { raw: true });
  check('升级前旧版本可读', oldPage.status === 200);
  engineUpgrade.config.version = '2.0.0';
  const serviceNew = makeService(engineUpgrade, { cacheDir: upgradeDir });
  useService(serviceNew);
  const upgradePost = await post(`${fileBase(taskUpgrade.taskId, taskUpgrade.fileId)}/page-preview`);
  const newReady = await waitStatus(taskUpgrade.taskId, taskUpgrade.fileId);
  const newVersion = newReady.body.version;
  check(
    '引擎升级后生成新版本并重新排版',
    upgradePost.status === 202 &&
      newReady.body.status === 'ready' &&
      newVersion !== oldVersion &&
      engineUpgrade.state.layouts === 2
  );
  const staleAfterUpgrade = await get(`${fileBase(taskUpgrade.taskId, taskUpgrade.fileId)}/page-preview/pages/1?width=960&version=${oldVersion}`);
  check(
    '旧版本请求 → 409 version_stale 且给当前版本',
    staleAfterUpgrade.status === 409 &&
      staleAfterUpgrade.json.code === 'office_preview_version_stale' &&
      staleAfterUpgrade.json.currentVersion === newVersion
  );
  const crossDocVersion = await get(`${fileBase(taskB.taskId, taskB.fileId)}/page-preview/pages/1?width=960&version=${authVersion}`);
  check(
    '把其他文档的 version 用于本文档 → 409 version_stale',
    crossDocVersion.status === 409 && crossDocVersion.json.code === 'office_preview_version_stale'
  );

  // 搜索：有限片段、游标绑定、限制与无文本层降级
  const engineSearch = createFakeEngine({
    pageCount: 12,
    texts: page =>
      Array.from(
        { length: 12 },
        (_, index) => `第${index + 1}页 关键词 关键词 关键词 行动项 内容`
      ),
  });
  const serviceSearch = makeService(engineSearch);
  useService(serviceSearch);
  const taskSearch = await createDocxTask({ title: '搜索', text: '搜索 关键词 行动项' });
  const searchReady = await prepareReady(taskSearch.taskId, taskSearch.fileId);
  const searchVersion = searchReady.ready.version;
  const search1 = await get(`${fileBase(taskSearch.taskId, taskSearch.fileId)}/page-preview/search?q=${encodeURIComponent('关键词')}&version=${searchVersion}`);
  check(
    '搜索返回按页有限片段与定位框',
    search1.status === 200 &&
      search1.json.version === searchVersion &&
      search1.json.results.length > 0 &&
      search1.json.results.length <= 7 &&
      search1.json.results[0].page === 1 &&
      search1.json.results[0].snippets.length >= 1 &&
      Array.isArray(search1.json.results[0].snippets[0].boxes) &&
      search1.json.results[0].snippets[0].boxes.length >= 1,
    JSON.stringify(search1.json).slice(0, 600)
  );
  check('搜索结果总数受限且提供游标', search1.json.truncated === true && typeof search1.json.nextCursor === 'string');
  const search2 = await get(
    `${fileBase(taskSearch.taskId, taskSearch.fileId)}/page-preview/search?q=${encodeURIComponent('关键词')}&version=${searchVersion}&cursor=${encodeURIComponent(search1.json.nextCursor)}`
  );
  check(
    '游标翻页继续返回后续页',
    search2.status === 200 &&
      search2.json.results.length > 0 &&
      search2.json.results[0].page > search1.json.results[search1.json.results.length - 1].page
  );
  const cursorWrongQuery = await get(
    `${fileBase(taskSearch.taskId, taskSearch.fileId)}/page-preview/search?q=${encodeURIComponent('行动项')}&version=${searchVersion}&cursor=${encodeURIComponent(search1.json.nextCursor)}`
  );
  check(
    '游标绑定查询：换搜索词 → 400 search_cursor_invalid',
    cursorWrongQuery.status === 400 && cursorWrongQuery.json.code === 'office_preview_search_cursor_invalid'
  );
  const cursorWrongVersion = await get(
    `${fileBase(taskSearch.taskId, taskSearch.fileId)}/page-preview/search?q=${encodeURIComponent('关键词')}&version=${versionA}&cursor=${encodeURIComponent(search1.json.nextCursor)}`
  );
  check(
    '游标绑定版本：旧/错版本 → 409 或 400 且不返回结果',
    (cursorWrongVersion.status === 409 && cursorWrongVersion.json.code === 'office_preview_version_stale') ||
      (cursorWrongVersion.status === 400 && cursorWrongVersion.json.code === 'office_preview_search_cursor_invalid')
  );
  const searchBadCursor = await get(
    `${fileBase(taskSearch.taskId, taskSearch.fileId)}/page-preview/search?q=${encodeURIComponent('关键词')}&version=${searchVersion}&cursor=not-a-cursor`
  );
  check('非法游标 → 400 search_cursor_invalid', searchBadCursor.status === 400 && searchBadCursor.json.code === 'office_preview_search_cursor_invalid');
  const searchEmpty = await get(`${fileBase(taskSearch.taskId, taskSearch.fileId)}/page-preview/search?q=&version=${searchVersion}`);
  check('空搜索词 → 400 search_invalid', searchEmpty.status === 400 && searchEmpty.json.code === 'office_preview_search_invalid');
  const longQuery = '长'.repeat(65);
  const searchLong = await get(`${fileBase(taskSearch.taskId, taskSearch.fileId)}/page-preview/search?q=${encodeURIComponent(longQuery)}&version=${searchVersion}`);
  check(
    '超长搜索词 → 400 search_invalid 且不回显搜索词',
    searchLong.status === 400 &&
      searchLong.json.code === 'office_preview_search_invalid' &&
      !searchLong.text.includes(longQuery)
  );

  // 暂无文本层 → 禁用搜索
  const engineNoText = createFakeEngine({ texts: ['', '', ''] });
  const serviceNoText = makeService(engineNoText);
  useService(serviceNoText);
  const taskNoText = await createDocxTask({ title: '无文本层', text: '无文本层 内容' });
  const noTextReady = await prepareReady(taskNoText.taskId, taskNoText.fileId);
  check(
    '无文本层：ready 但 searchable=false + 降级原因',
    noTextReady.ready.status === 'ready' &&
      noTextReady.ready.searchable === false &&
      noTextReady.ready.degraded === 'no_text_layer'
  );
  const noTextSearch = await get(
    `${fileBase(taskNoText.taskId, taskNoText.fileId)}/page-preview/search?q=x&version=${noTextReady.ready.version}`
  );
  check(
    '无文本层搜索 → 409 office_preview_search_unavailable',
    noTextSearch.status === 409 && noTextSearch.json.code === 'office_preview_search_unavailable'
  );

  // 搜索参数日志脱敏
  const originalLog = console.log;
  const originalError = console.error;
  const capturedLogs = [];
  console.log = (...args) => {
    capturedLogs.push(args.map(String).join(' '));
  };
  console.error = (...args) => {
    capturedLogs.push(args.map(String).join(' '));
  };
  process.env.BLUEBIRD_OFFICE_PREVIEW_ACCESS_LOG = '1';
  useService(serviceSearch);
  try {
    const secretQuery = '绝密搜索词甲';
    const redactedSearch = await get(
      `${fileBase(taskSearch.taskId, taskSearch.fileId)}/page-preview/search?q=${encodeURIComponent(secretQuery)}&version=${searchVersion}`
    );
    check('脱敏测试前置：搜索正常返回', redactedSearch.status === 200);
    const redactedError = await get(
      `${fileBase(taskSearch.taskId, taskSearch.fileId)}/page-preview/search?q=${encodeURIComponent(secretQuery)}&version=pv1_${'0'.repeat(64)}`
    );
    check('脱敏测试前置：错误路径也触发日志', redactedError.status === 409);
  } finally {
    console.log = originalLog;
    console.error = originalError;
    delete process.env.BLUEBIRD_OFFICE_PREVIEW_ACCESS_LOG;
  }
  const logText = capturedLogs.join('\n');
  check(
    '访问/错误日志记录请求但搜索词被脱敏',
    logText.includes('[office-preview-access]') &&
      logText.includes('[office-preview-error]') &&
      logText.includes('q=[redacted]') &&
      !logText.includes('绝密搜索词甲')
  );
  const redactedUrl = pageServiceModule.redactPreviewUrl(
    '/x/page-preview/search?q=secret&cursor=abc&token=tok&width=960'
  );
  check(
    'redactPreviewUrl 脱敏 q/cursor/token 且保留普通参数',
    !redactedUrl.includes('secret') &&
      !redactedUrl.includes('abc') &&
      !redactedUrl.includes('token=tok') &&
      redactedUrl.includes('width=960'),
    redactedUrl
  );

  // ================= E. 缓存预算、TTL、降级与备份排除 =================
  console.log('\nE. 缓存预算、TTL、降级与备份排除');
  // TTL 过期
  let clock = 1000000;
  const engineTtl = createFakeEngine();
  const serviceTtl = makeService(engineTtl, {
    cacheDir: path.join(TMP, 'cache-ttl'),
    cacheTtlMs: 100,
    now: () => clock,
  });
  useService(serviceTtl);
  const taskTtl = await createDocxTask({ title: 'TTL', text: 'TTL 内容 行动项' });
  const ttlReady = await prepareReady(taskTtl.taskId, taskTtl.fileId);
  check('TTL 测试前置 ready', ttlReady.ready.status === 'ready');
  clock += 200;
  const expiredStatus = await get(`${fileBase(taskTtl.taskId, taskTtl.fileId)}/page-preview`);
  check(
    '超过 24h 等价 TTL → 缓存过期，状态要求重试',
    expiredStatus.status === 200 &&
      expiredStatus.json.status === 'failed' &&
      expiredStatus.json.retryable === true &&
      serviceTtl.cache.stats().expired >= 1
  );
  const ttlRepost = await post(`${fileBase(taskTtl.taskId, taskTtl.fileId)}/page-preview`);
  const ttlReady2 = await waitStatus(taskTtl.taskId, taskTtl.fileId);
  check('TTL 过期后重试重建', ttlRepost.status === 202 && ttlReady2.body.status === 'ready' && engineTtl.state.layouts === 2);

  // 预算回收与 LRU（含跳过在用项）
  const engineBudget = createFakeEngine({ pdfPad: 3000 });
  const budgetService = makeService(engineBudget, {
    cacheDir: path.join(TMP, 'cache-budget'),
    cacheMaxBytes: 14000,
  });
  useService(budgetService);
  const budgetTasks = [];
  for (let i = 0; i < 3; i += 1) {
    budgetTasks.push(await createDocxTask({ title: `预算${i}`, text: `预算文档 ${i} 行动项` }));
  }
  const b0 = await prepareReady(budgetTasks[0].taskId, budgetTasks[0].fileId);
  const b1 = await prepareReady(budgetTasks[1].taskId, budgetTasks[1].fileId);
  check('预算测试：前两份缓存就绪', b0.ready.status === 'ready' && b1.ready.status === 'ready');
  const keyB0 = cacheStoreModule.keyFromVersion(b0.ready.version);
  const keyB1 = cacheStoreModule.keyFromVersion(b1.ready.version);
  // 访问 b0 使其比 b1 更新，然后 pin b0，再写入第三份触发 LRU（应淘汰 b1 而不是在用的 b0）
  await get(`${fileBase(budgetTasks[0].taskId, budgetTasks[0].fileId)}/page-preview`);
  budgetService.cache.pin(keyB0);
  const b2 = await prepareReady(budgetTasks[2].taskId, budgetTasks[2].fileId);
  check('预算测试：第三份写入成功', b2.ready.status === 'ready');
  const statsBudget = budgetService.cache.stats();
  check(
    '超限时按 LRU 回收（总字节不超预算，evicted ≥ 1）',
    statsBudget.bytes <= 14000 && statsBudget.evicted >= 1,
    JSON.stringify({ bytes: statsBudget.bytes, evicted: statsBudget.evicted, max: statsBudget.maxBytes })
  );
  check('回收跳过在用项（pin 的条目保留）', Boolean(budgetService.cache.readMeta(keyB0)));
  budgetService.cache.unpin(keyB0);
  // 验证 LRU 淘汰的是未 pin 的 b1，而不是在用的 b0
  check(
    '被 pin 的条目保留、最久未用的未 pin 条目被淘汰',
    Boolean(budgetService.cache.readMeta(keyB0)) && !budgetService.cache.readMeta(keyB1),
    JSON.stringify({ b0: Boolean(budgetService.cache.readMeta(keyB0)), b1: Boolean(budgetService.cache.readMeta(keyB1)) })
  );

  // 空间不足明确降级
  const engineTiny = createFakeEngine();
  const tinyService = makeService(engineTiny, {
    cacheDir: path.join(TMP, 'cache-tiny'),
    cacheMaxBytes: 200,
  });
  useService(tinyService);
  const taskTiny = await createDocxTask({ title: '极小缓存', text: '极小缓存 内容' });
  const tinyPost = await post(`${fileBase(taskTiny.taskId, taskTiny.fileId)}/page-preview`);
  const tinyStatus = await waitStatus(taskTiny.taskId, taskTiny.fileId);
  check(
    '缓存空间不足 → 明确失败 office_preview_cache_full',
    tinyPost.status === 202 &&
      tinyStatus.body.status === 'failed' &&
      tinyStatus.body.reason === 'office_preview_cache_full' &&
      tinyStatus.body.retryable === true &&
      engineTiny.state.layouts === 1
  );
  const tinyPage = await get(
    `${fileBase(taskTiny.taskId, taskTiny.fileId)}/page-preview/pages/1?width=960&version=${tinyPost.json.version}`
  );
  check(
    '空间不足时按页请求明确提示未就绪',
    tinyPage.status === 409 && tinyPage.json.code === 'office_preview_not_ready'
  );

  // 备份排除私有缓存
  const backupCreated = backup.createBackup({ dataDir: TMP, outRoot: BACKUP_ROOT });
  check('备份成功（含真实任务/产物）', backupCreated.ok === true, JSON.stringify(backupCreated.error || {}));
  const snapshotDir = backupCreated.snapshotDir;
  const snapshotFiles = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else snapshotFiles.push(path.relative(snapshotDir, full).split(path.sep).join('/'));
    }
  };
  if (snapshotDir && fs.existsSync(snapshotDir)) walk(snapshotDir);
  check(
    '备份不包含 cache/office-preview 私有缓存',
    !snapshotFiles.some(file => file.startsWith('cache/office-preview/')) &&
      Array.isArray(backupCreated.skipped) &&
      backupCreated.skipped.includes('cache/office-preview'),
    JSON.stringify({ skipped: backupCreated.skipped, cacheFiles: snapshotFiles.filter(f => f.includes('cache')).slice(0, 5) })
  );
  check(
    '备份不删除/不改写源缓存',
    fs.existsSync(path.join(entryDirA, 'document.pdf')) || fs.existsSync(path.join(entryDirB, 'document.pdf'))
  );

  // ================= F. 重启隔离与异常恢复（服务层） =================
  console.log('\nF. 重启隔离与异常恢复');
  const unhealthyDir = path.join(TMP, 'cache-unhealthy');
  const unhealthyEngine = createFakeEngine();
  const unhealthyService = makeService(unhealthyEngine, { cacheDir: unhealthyDir });
  // 在专用工作根目录写入残留标记（模拟进程重启后内存 quarantine 丢失）
  const workRoot = unhealthyService.workRoot;
  const staleJob = path.join(workRoot, 'job-stale-restart');
  fs.mkdirSync(staleJob, { recursive: true });
  fs.writeFileSync(path.join(staleJob, '.unconfirmed-exit'), JSON.stringify([process.pid]));
  libreoffice.writeRootQuarantine(workRoot, { dir: staleJob, pids: [process.pid] });
  useService(unhealthyService);
  const unhealthyPost = await post(`${fileBase(taskA.taskId, taskA.fileId)}/page-preview`);
  check(
    '重启后残留标记（存活 PID）→ POST 503 office_preview_engine_unhealthy',
    unhealthyPost.status === 503 && unhealthyPost.json.code === 'office_preview_engine_unhealthy'
  );
  check('残留未确认退出时不启动探测/排版', unhealthyEngine.state.probes === 0 && unhealthyEngine.state.layouts === 0);
  check('残留目录与标记未被误删', fs.existsSync(staleJob) && fs.existsSync(libreoffice.rootQuarantinePath(workRoot)));
  const unhealthyStatus = await get(`${fileBase(taskA.taskId, taskA.fileId)}/page-preview`);
  check(
    '重启后残留标记 → GET 状态 unsupported engine_unhealthy',
    unhealthyStatus.status === 200 &&
      unhealthyStatus.json.status === 'unsupported' &&
      unhealthyStatus.json.reason === 'office_preview_engine_unhealthy'
  );
  // 真实引擎（不启动子进程的注入版）也会在 probe 前检查工作根标记
  const realBlockedSpawns = [];
  const realBlocked = libreoffice.createLibreOfficeEngine({
    workRoot,
    sofficePath: process.execPath,
    version: '9.9.9',
    spawnProcess: async (...args) => {
      realBlockedSpawns.push(args);
      return { code: 0, stdout: 'LibreOffice 9.9.9', stderr: '' };
    },
  });
  let probeBlockedCode = null;
  try {
    await realBlocked.probe();
  } catch (error) {
    probeBlockedCode = error.code;
  }
  check(
    '真实适配器：重启标记存在时版本探测被禁止',
    probeBlockedCode === 'office_preview_engine_unhealthy' && realBlockedSpawns.length === 0
  );
  // 全部退出后（把标记 PID 改为已不存在的 PID）恢复
  libreoffice.writeRootQuarantine(workRoot, { dir: staleJob, pids: [999997] });
  // 覆盖旧条目：直接重写标记只保留已退出 PID
  fs.writeFileSync(
    libreoffice.rootQuarantinePath(workRoot),
    JSON.stringify({
      version: 1,
      entries: [{ dir: staleJob, pids: [999997], at: new Date().toISOString() }],
    })
  );
  const recoveredPost = await post(`${fileBase(taskA.taskId, taskA.fileId)}/page-preview`);
  const recoveredReady = await waitStatus(taskA.taskId, taskA.fileId);
  check(
    '残留全部退出后恢复：清理目录并允许转换',
    recoveredPost.status === 202 &&
      recoveredReady.body.status === 'ready' &&
      !fs.existsSync(staleJob) &&
      !fs.existsSync(libreoffice.rootQuarantinePath(workRoot)) &&
      unhealthyEngine.state.layouts === 1
  );

  // ================= 收尾 =================
  try {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  } catch (_) {
    /* ignore */
  }
  singleInstance.release();
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
    fs.rmSync(BACKUP_ROOT, { recursive: true, force: true });
  } catch (_) {
    /* ignore */
  }
  console.log(`\n结果：${passed} 通过，${failed} 失败`);
  for (const item of failures) console.log(`  ✖ ${item}`);
  process.exit(failed ? 1 : 0);
}

main().catch(error => {
  console.error('preview service test error:', error);
  process.exit(1);
});
