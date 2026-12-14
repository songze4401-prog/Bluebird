/* global require, process, Buffer, __dirname */
/**
 * 阶段 6B+1：分页预览底座（不依赖 LibreOffice 的 CI 专项）。
 *
 * 覆盖：
 *   - 引擎契约与元数据校验；
 *   - 运行器：按需渲染、会话缓存、页/宽度越界、单槽并发、排队取消、超时；
 *   - 进程树：超时/取消杀掉整个进程树（父+子进程）、退出码、spawn 失败；
 *   - 适配器：无引擎探测、字体清单状态、替换表生成、残留 job 清理；
 *   - 既有 preview.js 文本摘要不受新目录影响。
 *
 * 真实 LibreOffice 转换与页面截图由 scripts/office-preview-eval.js 在离线引擎包
 * 就绪时运行（CI 无引擎），本文件不触碰真实引擎。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('node:assert');

const SERVER = path.join(__dirname, '..', 'server');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-preview-engine-'));

process.env.BLUEBIRD_OFFICE_SOFFICE = path.join(TMP, 'no-such-engine', 'soffice.com');
delete process.env.BLUEBIRD_OFFICE_PREVIEW_ENGINE;

const engineModule = require(path.join(SERVER, 'office/preview/engine'));
const runnerModule = require(path.join(SERVER, 'office/preview/runner'));
const libreoffice = require(path.join(SERVER, 'office/preview/libreoffice'));
const pdfPages = require(path.join(SERVER, 'office/preview/pdf-pages'));
const docxLayout = require(path.join(SERVER, 'office/preview/docx-layout'));
const processTree = require(path.join(SERVER, 'office/preview/process-tree'));
const { createCanvas } = require('@napi-rs/canvas');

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

async function expectCode(fn, code) {
  try {
    await fn();
    return false;
  } catch (error) {
    return Boolean(error && error.code === code);
  }
}

function pngOf(width, height) {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  return canvas.toBuffer('image/png');
}

function fakeMeta(pageCount = 3) {
  return {
    engine: 'fake',
    engineVersion: '1.0.0',
    fontVersion: 'fake-fonts-1',
    fonts: { status: 'ok', version: 'fake-fonts-1', families: ['Fake'], missing: [] },
    embeddedFonts: ['FakeFont'],
    pageCount,
    pages: Array.from({ length: pageCount }, (_, i) => ({
      page: i + 1,
      widthPt: 595.3,
      heightPt: 841.89,
    })),
    layoutMs: 1,
    rssPeakKb: 0,
  };
}

function createFakeEngine({ layoutDelayMs = 0, pageCount = 3, metaOverride = null } = {}) {
  const state = { layouts: 0, renders: 0, texts: 0, disposed: 0, activeLayouts: 0, peakLayouts: 0 };
  const engine = {
    state,
    async probe() {
      return { available: true, engine: 'fake', version: '1.0.0', fonts: { status: 'ok' } };
    },
    async layout(bytes, options = {}) {
      state.layouts += 1;
      state.activeLayouts += 1;
      state.peakLayouts = Math.max(state.peakLayouts, state.activeLayouts);
      try {
        if (layoutDelayMs > 0) {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, layoutDelayMs);
            if (options.signal) {
              options.signal.addEventListener(
                'abort',
                () => {
                  clearTimeout(timer);
                  reject(engineModule.previewError('office_preview_cancelled', '已取消'));
                },
                { once: true }
              );
            }
          });
        }
        return {
          meta: metaOverride || fakeMeta(pageCount),
          disposed: false,
          pdfBuffer: Buffer.from('%PDF-1.4 fake'),
        };
      } finally {
        state.activeLayouts -= 1;
      }
    },
    async renderPage(handle, page, width) {
      state.renders += 1;
      if (!handle || handle.disposed) {
        throw engineModule.previewError('office_preview_render_failed', '句柄已释放');
      }
      if (![960, 1600].includes(width)) {
        throw engineModule.previewError('office_preview_width_invalid', '宽度无效');
      }
      if (!Number.isInteger(page) || page < 1 || page > handle.meta.pageCount) {
        throw engineModule.previewError('office_preview_page_invalid', '页码无效');
      }
      const height = width === 960 ? 1358 : 2263;
      return { page, width, height, mime: 'image/png', buffer: pngOf(width, height) };
    },
    async extractPageText(handle, page) {
      state.texts += 1;
      return { page, text: `第 ${page} 页文本`, items: [] };
    },
    async dispose(handle) {
      state.disposed += 1;
      handle.disposed = true;
      return { removed: true };
    },
  };
  return engine;
}

async function main() {
  // ================= A. 引擎契约与元数据 =================
  console.log('\nA. 引擎契约');
  const fake = createFakeEngine();
  check('契约校验通过', engineModule.assertEngineContract(fake) === fake);
  let contractError = null;
  try {
    engineModule.assertEngineContract({ probe() {} });
  } catch (error) {
    contractError = error.message;
  }
  check('缺少方法时显式拒绝', Boolean(contractError) && contractError.includes('layout'));
  check('元数据校验通过', engineModule.validateMeta(fakeMeta(3)).pageCount === 3);
  check(
    '页数为 0 被拒绝',
    (() => {
      try {
        engineModule.validateMeta({ ...fakeMeta(1), pageCount: 0, pages: [] });
        return false;
      } catch (error) {
        return error.code === 'office_preview_layout_failed';
      }
    })()
  );
  check(
    '逐页尺寸数量不符被拒绝',
    (() => {
      try {
        engineModule.validateMeta({ ...fakeMeta(3), pages: fakeMeta(3).pages.slice(0, 2) });
        return false;
      } catch (error) {
        return error.code === 'office_preview_layout_failed';
      }
    })()
  );
  check(
    '缺少引擎版本被拒绝',
    (() => {
      try {
        engineModule.validateMeta({ ...fakeMeta(1), engineVersion: '' });
        return false;
      } catch (error) {
        return error.code === 'office_preview_layout_failed';
      }
    })()
  );

  // ================= B. 运行器 =================
  console.log('\nB. 运行器与按需渲染');
  const runner = runnerModule.createPreviewRunner({ engine: fake, maxConcurrent: 1 });
  const bytes = fs.readFileSync(path.join(__dirname, '..', 'docs/samples/office-6b/minutes.docx'));
  const session = await runner.open(bytes);
  check('打开会话返回页数与逐页尺寸', session.meta.pageCount === 3 && session.meta.pages.length === 3);
  const page1 = await session.renderPage(1, 960);
  const decoded = pdfPages.decodePng(page1.buffer);
  check('首页 PNG 可解码且尺寸正确', Boolean(decoded) && decoded.width === 960 && decoded.height === 1358);
  check('只渲染一次（未预渲染其余页）', fake.state.renders === 1, String(fake.state.renders));
  const page1Again = await session.renderPage(1, 960);
  check('同页同宽度命中会话缓存', page1Again === page1 && fake.state.renders === 1);
  check('缓存命中计数', runner.stats().pagesFromCache === 1);
  const hd = await session.renderPage(1, 1600);
  check('1600 宽高清按需渲染', hd.width === 1600 && hd.height === 2263 && fake.state.renders === 2);
  check('页码越界被拒绝', await expectCode(() => session.renderPage(4, 960), 'office_preview_page_invalid'));
  check('页码 0 被拒绝', await expectCode(() => session.renderPage(0, 960), 'office_preview_page_invalid'));
  check('非法宽度被拒绝', await expectCode(() => session.renderPage(1, 1200), 'office_preview_width_invalid'));
  const text = await session.extractPageText(2);
  check('按页文本可回读', text.page === 2 && text.text.includes('第 2 页文本'));
  await session.dispose();
  check('dispose 调用引擎释放', fake.state.disposed === 1);
  check('dispose 幂等', (await session.dispose(), fake.state.disposed === 1));
  check(
    '释放后渲染被拒绝',
    await expectCode(() => session.renderPage(1, 960), 'office_preview_render_failed')
  );

  const badMetaEngine = createFakeEngine({ metaOverride: { ...fakeMeta(1), pageCount: 0, pages: [] } });
  const badRunner = runnerModule.createPreviewRunner({ engine: badMetaEngine });
  check(
    '引擎返回非法元数据 → 打开失败',
    await expectCode(() => badRunner.open(bytes), 'office_preview_layout_failed')
  );
  check('失败计数', badRunner.stats().failed === 1);

  // 单槽并发：两次打开串行执行，峰值 1。
  const slow = createFakeEngine({ layoutDelayMs: 80 });
  const serialRunner = runnerModule.createPreviewRunner({ engine: slow, maxConcurrent: 1 });
  const started = Date.now();
  const [s1, s2] = await Promise.all([serialRunner.open(bytes), serialRunner.open(bytes)]);
  const elapsed = Date.now() - started;
  check('并发打开串行（峰值 1）', slow.state.peakLayouts === 1 && elapsed >= 150, `${slow.state.peakLayouts}/${elapsed}`);
  await s1.dispose();
  await s2.dispose();

  // 排队取消：槽被占时取消第二个请求。
  const holder = await serialRunner.open(bytes);
  const controller = new AbortController();
  const queued = serialRunner.open(bytes, { signal: controller.signal });
  setTimeout(() => controller.abort(), 20);
  check('排队中取消 → office_cancelled', await expectCode(() => queued, 'office_preview_cancelled'));
  await holder.dispose();

  // ================= C. 进程树终止 =================
  console.log('\nC. 进程树生命周期');
  const normal = await processTree.runProcess(process.execPath, ['-e', 'process.exit(3)'], {
    timeoutMs: 5000,
  });
  check('正常退出返回退出码', normal.code === 3 && !normal.timedOut && !normal.cancelled);

  const missing = await processTree.runProcess(path.join(TMP, 'no-such-binary'), [], { timeoutMs: 2000 });
  check('可执行文件不存在 → spawnError', Boolean(missing.spawnError));

  const treeScript = `
    const { spawn } = require('child_process');
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)']);
    console.log(child.pid);
    setTimeout(() => {}, 30000);
  `;
  const isAlive = pid => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (_) {
      return false;
    }
  };
  const timedOut = await processTree.runProcess(process.execPath, ['-e', treeScript], {
    timeoutMs: 900,
  });
  const childPid = Number(String(timedOut.stdout).trim().split(/\s+/)[0]);
  await new Promise(resolve => setTimeout(resolve, 400));
  check('超时标记', timedOut.timedOut === true);
  check('超时后父进程已退出', Number.isInteger(timedOut.pid) && !isAlive(timedOut.pid));
  check('超时后子进程被终止（整棵进程树）', Number.isInteger(childPid) && childPid > 0 && !isAlive(childPid), String(childPid));

  const abortController = new AbortController();
  const cancelScript = `
    const { spawn } = require('child_process');
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)']);
    console.log(child.pid);
    setTimeout(() => {}, 30000);
  `;
  const pending = processTree.runProcess(process.execPath, ['-e', cancelScript], {
    timeoutMs: 10000,
    signal: abortController.signal,
  });
  setTimeout(() => abortController.abort(), 250);
  const cancelled = await pending;
  const cancelledChild = Number(String(cancelled.stdout).trim().split(/\s+/)[0]);
  await new Promise(resolve => setTimeout(resolve, 400));
  check('取消标记', cancelled.cancelled === true);
  check('取消后子进程被终止', Number.isInteger(cancelledChild) && cancelledChild > 0 && !isAlive(cancelledChild), String(cancelledChild));

  // ================= D. 适配器（无引擎） =================
  console.log('\nD. LibreOffice 适配器与离线约束');
  const missingEngine = libreoffice.createLibreOfficeEngine({
    sofficePath: path.join(TMP, 'no-such-engine', 'soffice.com'),
    workRoot: TMP,
  });
  const probe = await missingEngine.probe();
  check('无引擎时 probe 明确不可用', probe.available === false && probe.reason === 'office_preview_engine_missing');
  check(
    '无引擎时 layout → office_preview_engine_missing',
    await expectCode(() => missingEngine.layout(Buffer.from('x')), 'office_preview_engine_missing')
  );
  const missingFonts = libreoffice.fontStatus(path.join(TMP, 'no-fonts'));
  check('字体目录缺失时报告 missing 与缺失清单', missingFonts.status === 'missing' && missingFonts.missing.length > 0);
  const xcu = libreoffice.substitutionXcu([{ replace: '宋体', substitute: 'Noto Serif CJK SC' }]);
  check(
    '字体替换表包含替换对且 XML 转义',
    xcu.includes('FontPairs') && xcu.includes('宋体') && xcu.includes('Noto Serif CJK SC') && xcu.startsWith('<?xml')
  );
  check('契约包含 probe 等五个方法', engineModule.CONTRACT_METHODS.join(',') === 'probe,layout,renderPage,extractPageText,dispose');

  // 残留 job 清理：旧的删、新的留。
  const sweepRoot = path.join(TMP, 'sweep');
  const oldJob = path.join(sweepRoot, 'job-old');
  const newJob = path.join(sweepRoot, 'job-new');
  fs.mkdirSync(oldJob, { recursive: true });
  fs.mkdirSync(newJob, { recursive: true });
  const oldTime = new Date(Date.now() - 3600 * 1000);
  fs.utimesSync(oldJob, oldTime, oldTime);
  const swept = libreoffice.sweepStaleJobs(sweepRoot, { olderThanMs: 10 * 60 * 1000 });
  check('过期 job 目录被清理', swept.removed.includes('job-old') && !fs.existsSync(oldJob));
  check('未过期 job 目录保留', fs.existsSync(newJob));

  // DOCX 容器校验先于引擎：损坏字节不会进入排版。
  const layoutEngine = createFakeEngine();
  check(
    '损坏 DOCX → office_preview_layout_failed（不调用引擎）',
    await expectCode(() => docxLayout.layoutDocx(layoutEngine, Buffer.from('not-a-docx')), 'office_preview_layout_failed')
  );
  check('损坏输入未触发引擎 layout', layoutEngine.state.layouts === 0);
  const realDocx = fs.readFileSync(path.join(__dirname, '..', 'docs/samples/office-6b/minutes.docx'));
  const laid = await docxLayout.layoutDocx(layoutEngine, realDocx);
  check('合法 DOCX 才交给引擎', layoutEngine.state.layouts === 1 && laid.meta.pageCount === 3);

  // PDF 工具：PNG 头解析与字体名提取。
  const tinyPng = pngOf(32, 16);
  const pngInfo = pdfPages.decodePng(tinyPng);
  check('PNG 头解析尺寸', pngInfo && pngInfo.width === 32 && pngInfo.height === 16);
  check('非 PNG 返回 null', pdfPages.decodePng(Buffer.from('not-png')) === null);
  const fonts = pdfPages.embeddedFonts(
    Buffer.from('/BaseFont /AAAAAA+SimSun /BaseFont /BBBBBB+NotoSansCJKsc-Bold', 'latin1')
  );
  check('嵌入字体提取并去掉子集前缀', fonts.includes('SimSun') && fonts.includes('NotoSansCJKsc-Bold'));

  // 既有 preview.js 必须继续工作（不被 preview/ 目录遮蔽）。
  const legacyPreview = require(path.join(SERVER, 'office/preview'));
  check(
    '既有文本摘要接口仍可用',
    typeof legacyPreview.previewOf === 'function' && typeof legacyPreview.docxSummaryOf === 'function'
  );

  // 内部命令在无引擎时给出明确退出码。
  const cli = require('child_process').spawnSync(
    process.execPath,
    [path.join(SERVER, 'office/preview/cli.js'), '--probe'],
    { env: { ...process.env, BLUEBIRD_OFFICE_SOFFICE: path.join(TMP, 'no-such', 'soffice.com') }, encoding: 'utf8' }
  );
  check('CLI 无引擎时退出码 2 且输出 JSON', cli.status === 2 && String(cli.stdout).includes('office_preview_engine_missing'), String(cli.status));

  // ---- 收尾 ----
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch (_) {
    /* ignore */
  }
  console.log(`\n结果：${passed} 通过，${failed} 失败`);
  for (const item of failures) console.log(`  ✖ ${item}`);
  process.exit(failed ? 1 : 0);
}

main().catch(error => {
  console.error('preview engine runner error:', error);
  process.exit(1);
});
