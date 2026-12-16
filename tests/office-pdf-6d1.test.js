/* global require, process, Buffer, __dirname */
/**
 * 阶段 6D1 专项：内部 PDF 生成与验证。
 *
 * 普通 CI 不依赖 LibreOffice：排版 runner 用可控桩，PDF.js 回读用仓库内 mini.pdf。
 * 时序全部由 Promise 屏障控制，不靠 sleep。运行：node tests/office-pdf-6d1.test.js
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-pdf-6d1-'));
process.env.BLUEBIRD_DATA_DIR = TMP;
process.env.BLUEBIRD_WORKSPACE_DIR = path.join(TMP, 'workspace');
process.env.BLUEBIRD_MONITORING = '0';

const SERVER = path.join(__dirname, '..', 'server');
const { createPdfGenerator } = require(path.join(SERVER, 'office', 'pdf', 'service'));
const { verifyPdf } = require(path.join(SERVER, 'office', 'pdf', 'validate'));
const { pdfError } = require(path.join(SERVER, 'office', 'pdf', 'errors'));
const { createPreviewRunner } = require(path.join(SERVER, 'office', 'preview', 'runner'));
const {
  setSharedLayoutResourceForTests,
  resetSharedLayoutResourceForTests,
} = require(path.join(SERVER, 'office', 'preview', 'shared-layout'));

const MINI_PDF = fs.readFileSync(path.join(__dirname, 'fixtures', 'docs', 'mini.pdf'));
const DOCX = fs.readFileSync(
  path.join(__dirname, '..', 'docs', 'samples', 'office-6b', 'minutes.docx')
);
const META = Object.freeze({
  pageCount: 2,
  pages: [
    { page: 1, widthPt: 612, heightPt: 792 },
    { page: 2, widthPt: 612, heightPt: 792 },
  ],
  engineVersion: 'stub-engine-1',
  fontVersion: 'stub-fonts-1',
});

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

function barrier() {
  let mark, release;
  const entered = new Promise(resolve => { mark = resolve; });
  const released = new Promise(resolve => { release = resolve; });
  return { entered, released, mark: () => mark(), release: () => release() };
}

async function expectCode(promise, code) {
  try {
    await promise;
    return null;
  } catch (error) {
    return error && error.code === code ? error : { code: error && error.code, message: error && error.message };
  }
}

function doc(template = 'minutes') {
  return {
    template,
    document: {
      version: 1,
      title: 'PDF 内部验收',
      blocks: [
        { type: 'heading', level: 1, text: '会议信息' },
        { type: 'paragraph', text: '中文正文需要可搜索、可复制。' },
        {
          type: 'table',
          columns: ['事项', '负责人'],
          rows: [['完成联调', '王磊']],
        },
      ],
    },
  };
}

function makeRunner(overrides = {}) {
  const state = {
    opens: 0,
    exports: 0,
    disposed: 0,
    active: 0,
    peak: 0,
    writeAttempts: 0,
    lastTimeoutMs: null,
  };
  const runner = {
    state,
    async open(bytes, options = {}) {
      state.opens += 1;
      state.lastTimeoutMs = options.timeoutMs;
      state.active += 1;
      state.peak = Math.max(state.peak, state.active);
      try {
        if (overrides.failOpen) throw overrides.failOpen;
        if (overrides.openGate) {
          overrides.openGate.mark();
          let timer = null;
          const deadline = new Promise((_, reject) => {
            timer = setTimeout(
              () => reject(pdfError('office_pdf_timeout', '排队超时')),
              Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : 20000
            );
          });
          try {
            await Promise.race([overrides.openGate.released, deadline]);
          } finally {
            if (timer) clearTimeout(timer);
          }
        }
        if (options.signal && options.signal.aborted) {
          throw pdfError('office_pdf_cancelled', '已取消');
        }
        let sessionDisposed = false;
        return {
          meta: overrides.meta || META,
          exportPdf() {
            state.exports += 1;
            if (overrides.failExport) throw overrides.failExport;
            if (overrides.pdfBuffer === null) return Buffer.alloc(0);
            return Buffer.from(overrides.pdfBuffer || MINI_PDF);
          },
          async dispose() {
            sessionDisposed = true;
            state.disposed += 1;
            if (overrides.failDispose) throw overrides.failDispose;
            return { removed: true };
          },
          get disposed() {
            return sessionDisposed;
          },
        };
      } finally {
        state.active -= 1;
      }
    },
    stats() {
      return { active: state.active, peak: state.peak, queued: 0 };
    },
  };
  return runner;
}

function makeSink({ failAt = -1 } = {}) {
  const chunks = [];
  return {
    chunks,
    write(buffer) {
      if (chunks.length === failAt) {
        const error = new Error('sink failed');
        error.code = 'disk_write_failed';
        throw error;
      }
      chunks.push(Buffer.from(buffer));
      return undefined;
    },
    get buffer() {
      return Buffer.concat(chunks);
    },
  };
}

function done() {
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch (_) {
    /* ignore */
  }
  console.log(`\n结果：${passed} 通过，${failed} 失败`);
  for (const item of failures) console.log(`  ✖ ${item}`);
  process.exit(failed ? 1 : 0);
}

async function main() {
  console.log('\nA. 合法生成与回读');
  const runner = makeRunner();
  let workerCalls = 0;
  const workerBuffer = Buffer.from(DOCX);
  const generator = createPdfGenerator({
    runner,
    renderDocx: async () => {
      workerCalls += 1;
      return Buffer.from(workerBuffer);
    },
  });
  const sink = makeSink();
  const result = await generator.render(doc(), sink, { timeoutMs: 20000 });
  check('DocumentSpec 生成真实 PDF 字节', result.bytes === MINI_PDF.length && sink.buffer.equals(MINI_PDF), JSON.stringify(result));
  check('页数来自 PDF.js 回读', result.pageCount === 2, String(result.pageCount));
  check('DocumentSpec 路径只渲染一次 DOCX', workerCalls === 1, String(workerCalls));
  check('排版会话在成功路径释放', runner.state.disposed === 1, JSON.stringify(runner.state));

  const opensBeforeReuse = runner.state.opens;
  const reuseSink = makeSink();
  const reuseResult = await generator.render(
    { template: 'report', docxBytes: Buffer.from(DOCX) },
    reuseSink,
    { timeoutMs: 20000 }
  );
  check('同源 docxBytes 不再渲染 DOCX', workerCalls === 1 && reuseResult.bytes === MINI_PDF.length, String(workerCalls));
  check('report 模板同样完成校验与写入', runner.state.opens === opensBeforeReuse + 1 && reuseSink.buffer.equals(MINI_PDF));

  const report = await generator.render(doc('report'), makeSink(), { timeoutMs: 20000 });
  check('两套模板均可生成', report.pageCount === 2 && workerCalls === 2, String(workerCalls));

  const verifyOk = await verifyPdf(MINI_PDF, { expectedMeta: META });
  check('PDF.js 校验可解析且页数一致', verifyOk.pageCount === 2 && verifyOk.totalPixels === 969408, JSON.stringify(verifyOk));
  check('空 PDF 被拒绝', Boolean(await expectCode(verifyPdf(Buffer.alloc(0)), 'office_pdf_corrupt')));
  check('截断 PDF 被拒绝', Boolean(await expectCode(verifyPdf(MINI_PDF.subarray(0, 40)), 'office_pdf_corrupt')));
  check('伪 PDF 被拒绝', Boolean(await expectCode(verifyPdf(Buffer.from('%PDF-1.4 fake')), 'office_pdf_corrupt')));
  check('加密 PDF 被拒绝', Boolean(await expectCode(verifyPdf(Buffer.concat([MINI_PDF.subarray(0, 9), Buffer.from('/Encrypt 1 0 R'), MINI_PDF.subarray(9)])), 'office_pdf_corrupt')));
  check('页数上限被拒绝', Boolean(await expectCode(verifyPdf(MINI_PDF, { expectedMeta: META, maxPages: 1 }), 'office_pdf_limit_exceeded')));
  check('总面积上限被拒绝', Boolean(await expectCode(verifyPdf(MINI_PDF, { expectedMeta: META, maxTotalPixels: 1000 }), 'office_pdf_limit_exceeded')));
  check('排版元数据页数不符被拒绝', Boolean(await expectCode(verifyPdf(MINI_PDF, { expectedMeta: { ...META, pageCount: 3 } }), 'office_pdf_corrupt')));

  console.log('\nB. 预算、取消与非法参数');
  const guardRunner = makeRunner();
  const guardGenerator = createPdfGenerator({ runner: guardRunner });
  for (const [name, ctx] of [
    ['timeoutMs=0', { timeoutMs: 0 }],
    ['timeoutMs=-1', { timeoutMs: -1 }],
    ['timeoutMs=NaN', { timeoutMs: Number.NaN }],
    ['deadlineAt=0', { deadlineAt: 0 }],
    ['deadlineAt=-5', { deadlineAt: -5 }],
    ['deadlineAt 非法', { deadlineAt: 'later' }],
  ]) {
    check(`${name} 启动前拒绝`, Boolean(await expectCode(guardGenerator.render(doc(), makeSink(), ctx), 'office_pdf_invalid_argument')));
  }
  check('非法预算不启动排版', guardRunner.state.opens === 0, JSON.stringify(guardRunner.state));

  // 三审 P1-1：上层 service.js 传的是 ctx.remainingMs，过去被静默忽略。
  const remainingRunner = makeRunner();
  const remainingGenerator = createPdfGenerator({ runner: remainingRunner });
  const remainingSink = makeSink();
  check(
    'remainingMs=0 在 Worker 前拒绝',
    Boolean(await expectCode(remainingGenerator.render(doc(), remainingSink, { remainingMs: 0 }), 'office_pdf_invalid_argument'))
  );
  check('remainingMs=0 不启动排版、不写入', remainingRunner.state.opens === 0 && remainingSink.chunks.length === 0, JSON.stringify(remainingRunner.state));
  for (const [name, ctx] of [
    ['remainingMs=-1', { remainingMs: -1 }],
    ['remainingMs=null', { remainingMs: null }],
    ['remainingMs=NaN', { remainingMs: Number.NaN }],
    ['remainingMs=字符串', { remainingMs: '10' }],
    ['timeoutMs=null', { timeoutMs: null }],
    ['deadlineAt=null', { deadlineAt: null }],
  ]) {
    check(`${name} 启动前拒绝`, Boolean(await expectCode(remainingGenerator.render(doc(), makeSink(), ctx), 'office_pdf_invalid_argument')));
  }
  check('全部显式非法预算都未启动排版', remainingRunner.state.opens === 0, JSON.stringify(remainingRunner.state));

  const renderer = require(path.join(SERVER, 'office', 'renderers', 'pdf.js'));
  check(
    '内部渲染器入口保留 remainingMs 校验',
    Boolean(await expectCode(renderer.renderAsync(doc(), makeSink(), { remainingMs: 0 }), 'office_pdf_invalid_argument'))
  );

  const combinedGate = barrier();
  const combinedRunner = makeRunner({ openGate: combinedGate });
  const combinedGenerator = createPdfGenerator({ runner: combinedRunner });
  const combinedPromise = combinedGenerator.render(
    { template: 'minutes', docxBytes: Buffer.from(DOCX) },
    makeSink(),
    { deadlineAt: Date.now() + 100000, timeoutMs: 1000, remainingMs: 30 }
  );
  await combinedGate.entered;
  const combinedError = await expectCode(combinedPromise, 'office_pdf_timeout');
  combinedGate.release();
  check('多预算字段仍按最早上限超时', Boolean(combinedError));
  check('传给排队的预算取最小上限', combinedRunner.state.lastTimeoutMs <= 30, String(combinedRunner.state.lastTimeoutMs));

  const expiredRunner = makeRunner();
  const expiredGenerator = createPdfGenerator({ runner: expiredRunner });
  check(
    '已过期截止时间启动前拒绝',
    Boolean(await expectCode(expiredGenerator.render(doc(), makeSink(), { deadlineAt: Date.now() - 10 }), 'office_pdf_timeout'))
  );
  check('过期请求不占用排版槽', expiredRunner.state.opens === 0, JSON.stringify(expiredRunner.state));

  const cancelGate = barrier();
  const cancelRunner = makeRunner({ openGate: cancelGate });
  const cancelGenerator = createPdfGenerator({ runner: cancelRunner });
  const controller = new AbortController();
  const cancelSink = makeSink();
  const cancelPromise = cancelGenerator.render(
    { template: 'minutes', docxBytes: Buffer.from(DOCX) },
    cancelSink,
    { signal: controller.signal, timeoutMs: 20000 }
  );
  await cancelGate.entered;
  controller.abort();
  cancelGate.release();
  const cancelError = await expectCode(cancelPromise, 'office_pdf_cancelled');
  check('运行中取消返回 office_pdf_cancelled', Boolean(cancelError), JSON.stringify(cancelError));
  check('取消后不写入字节', cancelSink.chunks.length === 0, String(cancelSink.chunks.length));

  const queuedGate = barrier();
  const queuedRunner = makeRunner({ openGate: queuedGate });
  const queuedGenerator = createPdfGenerator({ runner: queuedRunner });
  const queuedPromise = queuedGenerator.render(
    { template: 'minutes', docxBytes: Buffer.from(DOCX) },
    makeSink(),
    { timeoutMs: 120 }
  );
  await queuedGate.entered;
  const queuedError = await expectCode(queuedPromise, 'office_pdf_timeout');
  queuedGate.release();
  check('排队超过绝对截止时间按超时退出', Boolean(queuedError), JSON.stringify(queuedError));

  // 三审 P1-2：sink 写完后才取消/过期，过去仍返回成功。
  const lastChunkAc = new AbortController();
  const lastChunkRunner = makeRunner();
  const lastChunkSink = makeSink();
  lastChunkSink.write = buffer => {
    lastChunkSink.chunks.push(Buffer.from(buffer));
    lastChunkAc.abort();
  };
  const lastChunkError = await expectCode(
    createPdfGenerator({ runner: lastChunkRunner }).render(
      { template: 'minutes', docxBytes: Buffer.from(DOCX) },
      lastChunkSink,
      { signal: lastChunkAc.signal, timeoutMs: 20000 }
    ),
    'office_pdf_cancelled'
  );
  check('末块写后取消不再报成功', Boolean(lastChunkError), JSON.stringify(lastChunkError));
  check('已交给 sink 的字节不假称可撤销', lastChunkSink.chunks.length === 1 && Buffer.concat(lastChunkSink.chunks).equals(MINI_PDF), String(lastChunkSink.chunks.length));
  check('末块取消后会话仍释放', lastChunkRunner.state.disposed === 1, JSON.stringify(lastChunkRunner.state));

  const asyncGate = barrier();
  const asyncRunner = makeRunner();
  const asyncSink = {
    chunks: [],
    write(buffer) {
      asyncSink.chunks.push(Buffer.from(buffer));
      asyncGate.mark();
      return asyncGate.released;
    },
  };
  const asyncDeadline = Date.now() + 60;
  const asyncPromise = createPdfGenerator({ runner: asyncRunner }).render(
    { template: 'minutes', docxBytes: Buffer.from(DOCX) },
    asyncSink,
    { deadlineAt: asyncDeadline }
  );
  await asyncGate.entered;
  while (Date.now() <= asyncDeadline) await new Promise(resolve => setImmediate(resolve));
  asyncGate.release();
  check('异步 sink 延迟到过期后写完成被拒绝', Boolean(await expectCode(asyncPromise, 'office_pdf_timeout')));
  check('异步写入超时后会话仍释放', asyncRunner.state.disposed === 1, JSON.stringify(asyncRunner.state));

  const retryRunner = makeRunner();
  const retryGenerator = createPdfGenerator({ runner: retryRunner });
  const retrySink = makeSink();
  check('取消/超时后重试可成功', (await retryGenerator.render({ template: 'minutes', docxBytes: Buffer.from(DOCX) }, retrySink, { timeoutMs: 20000 })).bytes === MINI_PDF.length);

  console.log('\nC. 阶段失败、清理与恢复');
  const missing = createPdfGenerator({});
  const missingError = await missing.render(
    { template: 'minutes', docxBytes: Buffer.from(DOCX) },
    makeSink(),
    { timeoutMs: 20000 }
  ).then(() => null, error => error);
  check(
    '本机无引擎时明确报缺引擎（不伪造 PDF）',
    missingError && missingError.code === 'office_pdf_engine_missing',
    missingError && missingError.code
  );

  const openFail = makeRunner({ failOpen: pdfError('office_preview_engine_missing', 'missing') });
  const openFailError = await expectCode(
    createPdfGenerator({ runner: openFail }).render({ template: 'minutes', docxBytes: Buffer.from(DOCX) }, makeSink(), { timeoutMs: 20000 }),
    'office_pdf_engine_missing'
  );
  check('排版失败映射为缺引擎且不写盘', Boolean(openFailError) && openFail.state.exports === 0, JSON.stringify(openFailError));

  const exportFail = makeRunner({ failExport: new Error('export') });
  const exportSink = makeSink();
  check(
    '导出失败不算交付',
    Boolean(await expectCode(createPdfGenerator({ runner: exportFail }).render({ template: 'minutes', docxBytes: Buffer.from(DOCX) }, exportSink, { timeoutMs: 20000 }), 'office_pdf_layout_failed'))
  );
  check('导出失败仍释放会话', exportFail.state.disposed === 1 && exportSink.chunks.length === 0, JSON.stringify(exportFail.state));

  const disposeFail = makeRunner({ failDispose: new Error('dispose') });
  check(
    '单独清理失败被如实报告',
    Boolean(await expectCode(createPdfGenerator({ runner: disposeFail }).render({ template: 'minutes', docxBytes: Buffer.from(DOCX) }, makeSink(), { timeoutMs: 20000 }), 'office_pdf_cleanup_failed'))
  );

  const bothFail = makeRunner({ failExport: new Error('export'), failDispose: new Error('dispose') });
  const bothError = await expectCode(
    createPdfGenerator({ runner: bothFail }).render({ template: 'minutes', docxBytes: Buffer.from(DOCX) }, makeSink(), { timeoutMs: 20000 }),
    'office_pdf_layout_failed'
  );
  check('清理失败不吞掉主错误', Boolean(bothError) && bothError.details && bothError.details.cleanup === 'office_pdf_cleanup_failed', JSON.stringify(bothError));

  const corruptRunner = makeRunner({ pdfBuffer: Buffer.from('%PDF-1.4 fake') });
  const corruptSink = makeSink();
  check(
    '损坏 PDF 在回读阶段被拒绝',
    Boolean(await expectCode(createPdfGenerator({ runner: corruptRunner }).render({ template: 'minutes', docxBytes: Buffer.from(DOCX) }, corruptSink, { timeoutMs: 20000 }), 'office_pdf_corrupt'))
  );
  check('损坏 PDF 不写入且释放会话', corruptSink.chunks.length === 0 && corruptRunner.state.disposed === 1, JSON.stringify(corruptRunner.state));

  const writeFailRunner = makeRunner();
  const writeError = await expectCode(
    createPdfGenerator({ runner: writeFailRunner }).render(
      { template: 'minutes', docxBytes: Buffer.from(DOCX) },
      makeSink({ failAt: 0 }),
      { timeoutMs: 20000 }
    ),
    'office_pdf_write_failed'
  );
  check('写入失败返回独立错误码', Boolean(writeError), JSON.stringify(writeError));
  check('写入失败仍释放会话', writeFailRunner.state.disposed === 1, JSON.stringify(writeFailRunner.state));

  const limitRunner = makeRunner({ pdfBuffer: Buffer.concat([MINI_PDF, Buffer.alloc(1024, 0x20)]) });
  check(
    '超大 PDF 在 PDF.js 之前被拒绝',
    Boolean(await expectCode(createPdfGenerator({ runner: limitRunner, maxPdfBytes: MINI_PDF.length + 10 }).render({ template: 'minutes', docxBytes: Buffer.from(DOCX) }, makeSink(), { timeoutMs: 20000 }), 'office_pdf_limit_exceeded'))
  );
  check('超大 PDF 会话已释放', limitRunner.state.disposed === 1, JSON.stringify(limitRunner.state));

  const recoveryRunner = makeRunner();
  const recoveryGenerator = createPdfGenerator({ runner: recoveryRunner });
  check('失败后同一生成器可继续服务', (await recoveryGenerator.render({ template: 'minutes', docxBytes: Buffer.from(DOCX) }, makeSink(), { timeoutMs: 20000 })).bytes === MINI_PDF.length);

  console.log('\nD. 共享排版槽与预览并发');
  const sharedGate = barrier();
  let layouts = 0;
  let activeLayouts = 0;
  let peakLayouts = 0;
  const fakeEngine = {
    name: 'shared-fake',
    async probe() {
      return { available: true, engine: 'shared-fake', version: '1', fonts: { status: 'ok' } };
    },
    async layout() {
      layouts += 1;
      activeLayouts += 1;
      peakLayouts = Math.max(peakLayouts, activeLayouts);
      try {
        sharedGate.mark();
        await sharedGate.released;
        return {
          meta: { ...META },
          pdfBuffer: Buffer.from(MINI_PDF),
          disposed: false,
        };
      } finally {
        activeLayouts -= 1;
      }
    },
    async renderPage() {
      throw new Error('not used');
    },
    async extractPageText() {
      return { page: 1, text: '', items: [] };
    },
    async reopenPdf(pdfBuffer, { meta } = {}) {
      return { pdfBuffer: Buffer.from(pdfBuffer), meta, disposed: false };
    },
    async dispose(handle) {
      if (handle) handle.disposed = true;
      return { removed: true };
    },
  };
  const sharedRunner = createPreviewRunner({ engine: fakeEngine, maxConcurrent: 1, timeoutMs: 20000 });
  setSharedLayoutResourceForTests({ engine: fakeEngine, runner: sharedRunner });
  const sharedGenerator = createPdfGenerator({});
  const previewPromise = sharedRunner.open(Buffer.from(DOCX), { timeoutMs: 20000 });
  await sharedGate.entered;
  const pdfPromise = sharedGenerator.render(
    { template: 'minutes', docxBytes: Buffer.from(DOCX) },
    makeSink(),
    { timeoutMs: 20000 }
  );
  await new Promise(resolve => setImmediate(resolve));
  sharedGate.release();
  const [previewSession, pdfResult] = await Promise.all([previewPromise, pdfPromise]);
  await previewSession.dispose();
  check('预览与生成并发都完成', Boolean(previewSession) && pdfResult.bytes === MINI_PDF.length);
  check('真实共享槽峰值为 1', layouts === 2 && peakLayouts === 1 && sharedRunner.stats().queue.peak === 1, JSON.stringify({ layouts, peakLayouts, queue: sharedRunner.stats().queue }));
  check('结束后共享槽无占用', sharedRunner.stats().queue.active === 0 && activeLayouts === 0, JSON.stringify(sharedRunner.stats().queue));

  const { createPagePreviewService } = require(path.join(SERVER, 'office', 'preview', 'page-service'));
  const previewService = createPagePreviewService({
    enabled: true,
    cacheDir: path.join(TMP, 'preview-cache'),
    sharedLayout: { engine: fakeEngine, runner: sharedRunner },
    capabilitiesHint: {
      engineName: 'shared-fake',
      enginePresent: true,
      fontsStatus: 'ok',
      fontsVersion: 'stub-fonts-1',
    },
  });
  const previewStatus = await previewService.status({ file: { format: 'docx', bytes: Buffer.from(DOCX) } });
  check('分页服务复用注入的共享 runner', previewService.runner === sharedRunner && previewStatus.httpStatus === 200, JSON.stringify({ runner: Boolean(previewService.runner), status: previewStatus.httpStatus }));
  previewService.shutdown();
  resetSharedLayoutResourceForTests();

  done();
}

main().catch(error => {
  console.error('office-pdf-6d1 runner error:', error);
  process.exit(1);
});
