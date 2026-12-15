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
  const state = { layouts: 0, renders: 0, texts: 0, disposed: 0, reopened: 0, activeLayouts: 0, peakLayouts: 0 };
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
    async reopenPdf(pdfBuffer, { meta } = {}) {
      state.reopened += 1;
      if (!Buffer.isBuffer(pdfBuffer) || !meta) {
        throw engineModule.previewError('office_preview_layout_failed', '无法重开');
      }
      return {
        meta: { ...meta, embeddedFonts: meta.embeddedFonts || ['FakeFont'] },
        pdfBuffer: Buffer.from(pdfBuffer),
        pdfDoc: null,
        disposed: false,
      };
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
  check('P2-2：元数据校验失败后已 dispose 句柄', badMetaEngine.state.disposed === 1, String(badMetaEngine.state.disposed));
  check('P2-2：记录初始化失败释放次数', badRunner.stats().disposedOnInitFailure === 1);

  // 会话初始化阶段抛错（元数据读取器异常）也必须释放。
  const throwingEngine = createFakeEngine();
  const originalLayout = throwingEngine.layout;
  throwingEngine.layout = async options => {
    const handle = await originalLayout.call(throwingEngine, options);
    Object.defineProperty(handle, 'meta', {
      get() {
        throw new Error('meta getter failed');
      },
    });
    return handle;
  };
  const throwingRunner = runnerModule.createPreviewRunner({ engine: throwingEngine });
  let initError = null;
  try {
    await throwingRunner.open(bytes);
  } catch (error) {
    initError = error;
  }
  check('P2-2：会话初始化异常向上抛出', Boolean(initError) && initError.message === 'meta getter failed');
  check('P2-2：会话初始化异常后已 dispose', throwingEngine.state.disposed === 1, String(throwingEngine.state.disposed));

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
  check('超时标记', timedOut.timedOut === true);
  // 关键：runProcess 只有在确认进程树退出后才 resolve，这里不再等待。
  check('超时返回时父进程已退出', Number.isInteger(timedOut.pid) && !isAlive(timedOut.pid));
  check('超时返回时子进程已退出（整棵进程树）', Number.isInteger(childPid) && childPid > 0 && !isAlive(childPid), String(childPid));
  check('超时结果带终止确认信息', Boolean(timedOut.kill) && timedOut.kill.ok === true && timedOut.killFailed === false);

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
  check('取消标记', cancelled.cancelled === true);
  check('取消返回时子进程已退出', Number.isInteger(cancelledChild) && cancelledChild > 0 && !isAlive(cancelledChild), String(cancelledChild));
  check('取消结果带终止确认信息', Boolean(cancelled.kill) && cancelled.kill.ok === true && cancelled.killFailed === false);

  // P1-1：终止失败必须被识别（不挂起、不假装成功）。
  const fakeKill = await processTree.runProcess(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
    timeoutMs: 300,
    killTimeoutMs: 150,
    deps: {
      killProcessTree: async pid => ({ ok: false, pids: [pid], remaining: [pid], taskkill: { code: 1, error: 'denied' } }),
    },
  });
  check('终止失败时 killFailed=true', fakeKill.timedOut === true && fakeKill.killFailed === true);
  check('终止失败时仍返回且带残留 PID', Array.isArray(fakeKill.kill.remaining) && fakeKill.kill.remaining.length === 1);
  // 上面被故意"终止失败"的子进程仍在跑，测试自己清掉它。
  try {
    process.kill(fakeKill.pid, 'SIGKILL');
  } catch (_) {
    /* ignore */
  }

  // killProcessTree 单元：taskkill 参数、错误透传、轮询确认。
  let taskkillCall = null;
  let aliveFlags = [true, true, false];
  const killOk = await processTree.killProcessTree(4242, {
    timeoutMs: 500,
    deps: {
      listProcesses: async () => [
        { pid: 4242, ppid: 1, rssKb: 10 },
        { pid: 4243, ppid: 4242, rssKb: 20 },
      ],
      isAlive: pid => (pid === 4242 ? aliveFlags.shift() !== false : false),
      spawnAndWait: async (cmd, args) => {
        taskkillCall = { cmd, args };
        return { code: 0, stdout: '', stderr: '', error: null };
      },
    },
  });
  if (process.platform === 'win32') {
    check('killProcessTree 调用 taskkill /PID /T /F', Boolean(taskkillCall) && taskkillCall.args.join(' ') === '/PID 4242 /T /F', taskkillCall && taskkillCall.args.join(' '));
  } else {
    // POSIX 用进程组 kill(-pid)，不调用 taskkill。
    check('非 Windows 平台使用进程组终止（不调用 taskkill）', taskkillCall === null);
  }
  check('killProcessTree 收集父子进程树', killOk.pids.includes(4242) && killOk.pids.includes(4243));
  check('轮询确认全部退出后 ok=true', killOk.ok === true && killOk.remaining.length === 0);
  const killBad = await processTree.killProcessTree(5252, {
    timeoutMs: 120,
    deps: {
      listProcesses: async () => [{ pid: 5252, ppid: 1, rssKb: 10 }],
      isAlive: () => true,
      spawnAndWait: async () => ({ code: null, stdout: '', stderr: 'denied', error: 'spawn_error' }),
    },
  });
  check('taskkill 失败时 ok=false 且保留剩余 PID', killBad.ok === false && killBad.remaining.includes(5252));
  if (process.platform === 'win32') {
    check('taskkill 错误被记录', Boolean(killBad.taskkill) && killBad.taskkill.error === 'spawn_error');
  } else {
    check('非 Windows 平台不记录 taskkill 结果', killBad.taskkill === null);
  }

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
  check(
    '契约包含 probe/layout/renderPage/extractPageText/dispose/reopenPdf',
    engineModule.CONTRACT_METHODS.join(',') === 'probe,layout,renderPage,extractPageText,dispose,reopenPdf'
  );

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

  // ================= E. 超时预算（P1-2） =================
  console.log('\nE. 绝对截止时间预算');
  check('remainingMs 计算剩余预算', Math.abs(engineModule.remainingMs(Date.now() + 500) - 500) <= 20);
  check('remainingMs 过期返回 0', engineModule.remainingMs(Date.now() - 1000) === 0);
  const expired = await processTree.runProcess(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], {
    deadlineAt: Date.now() - 10,
  });
  check('预算耗尽不启动新进程', expired.expiredBeforeStart === true && expired.pid === null && expired.timedOut === true);
  const shortStarted = Date.now();
  let killCalledAt = 0;
  const realKill = processTree.killProcessTree;
  const shortBudget = await processTree.runProcess(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
    deadlineAt: shortStarted + 250,
    deps: {
      killProcessTree: async (pid, options) => {
        killCalledAt = Date.now();
        return realKill(pid, options);
      },
    },
  });
  // 计时器在 ~250ms 触发（不被放大到 1 秒）；总耗时包含终止确认，单独记录。
  check(
    '亚秒预算在约 250ms 触发终止（不放大到 1 秒）',
    shortBudget.timedOut === true && killCalledAt - shortStarted >= 180 && killCalledAt - shortStarted < 800,
    `${killCalledAt - shortStarted}ms`
  );
  check('终止确认完成后才返回（无残留进程）', shortBudget.killFailed === false && shortBudget.kill.ok === true);

  // 引擎：预算贯穿版本探测与启动。
  const calls = [];
  const fakeSpawn = async (command, args, opts) => {
    calls.push({ command, args, opts });
    return { code: null, timedOut: true, cancelled: false, killFailed: false, kill: { ok: true, pids: [], remaining: [] }, stdout: '', stderr: '' };
  };
  const budgetEngine = libreoffice.createLibreOfficeEngine({
    sofficePath: process.execPath,
    workRoot: TMP,
    version: '9.9.9',
    spawnProcess: fakeSpawn,
  });
  const expiredDeadline = Date.now() - 1;
  check(
    '引擎预算耗尽 → office_preview_timeout 且不启动进程',
    (await expectCode(() => budgetEngine.layout(Buffer.from('docx'), { deadlineAt: expiredDeadline }), 'office_preview_timeout')) &&
      calls.length === 0
  );
  const futureDeadline = Date.now() + 400;
  check(
    '引擎把同一 deadlineAt 传给子进程',
    (await expectCode(() => budgetEngine.layout(Buffer.from('docx'), { deadlineAt: futureDeadline }), 'office_preview_timeout')) &&
      calls.length === 1 &&
      calls[0].opts.deadlineAt === futureDeadline &&
      calls[0].opts.timeoutMs === undefined
  );
  const unversioned = libreoffice.createLibreOfficeEngine({
    sofficePath: process.execPath,
    workRoot: TMP,
    spawnProcess: fakeSpawn,
  });
  const before = calls.length;
  check(
    '未缓存版本时预算耗尽也不探测',
    (await expectCode(() => unversioned.layout(Buffer.from('docx'), { deadlineAt: Date.now() - 1 }), 'office_preview_timeout')) &&
      calls.length === before
  );
  check(
    '版本探测超时映射为 office_preview_timeout',
    await expectCode(() => unversioned.layout(Buffer.from('docx'), { deadlineAt: Date.now() + 500 }), 'office_preview_timeout')
  );

  // ================= F. 进程树 RSS（P2-1） =================
  console.log('\nF. 进程树内存采样');
  const snapshot = [
    { pid: 10, ppid: 1, rssKb: 100 },
    { pid: 11, ppid: 10, rssKb: 50 },
    { pid: 12, ppid: 11, rssKb: 30 },
    { pid: 99, ppid: 1, rssKb: 999 },
  ];
  const tree = processTree.collectTree(snapshot, 10);
  check('collectTree 只收根与后代', tree.has(10) && tree.has(11) && tree.has(12) && !tree.has(99));
  let sampleRound = 0;
  const sampler = processTree.startTreeRssSampler(10, {
    intervalMs: 25,
    deps: {
      listProcesses: async () => {
        sampleRound += 1;
        if (sampleRound === 1) return snapshot;
        // 第二轮：根进程退出，子进程与孙进程仍在（启动器先退的典型情况）。
        return [
          { pid: 11, ppid: 1, rssKb: 50 },
          { pid: 12, ppid: 11, rssKb: 30 },
          { pid: 99, ppid: 1, rssKb: 999 },
        ];
      },
      isAlive: pid => pid !== 10,
    },
  });
  await new Promise(resolve => setTimeout(resolve, 90));
  const rss = await sampler.stop();
  check('按根 PID 树统计峰值（100+50+30）', rss.peakKb === 180, String(rss.peakKb));
  check('根退出后继续跟踪子进程', rss.pids.includes(11) && rss.pids.includes(12) && !rss.pids.includes(99));
  check('采样带间隔与进程数记录', rss.intervalMs === 25 && rss.samples >= 2 && rss.peakProcessCount >= 2);

  // ================= G. profile 模板复制（性能原型） =================
  console.log('\nG. 预生成 profile 模板复制');
  const templateDir = path.join(TMP, 'profile-template');
  fs.mkdirSync(path.join(templateDir, 'user'), { recursive: true });
  fs.writeFileSync(path.join(templateDir, 'user', 'marker.txt'), 'template-marker');
  fs.writeFileSync(path.join(templateDir, 'user', 'registrymodifications.xcu'), '<old/>');
  const seen = {};
  const inspectSpawn = async (command, args) => {
    const arg = args.find(item => item.startsWith('-env:UserInstallation='));
    const profilePath = require('url').fileURLToPath(arg.slice('-env:UserInstallation='.length));
    seen.profilePath = profilePath;
    seen.marker = fs.existsSync(path.join(profilePath, 'user', 'marker.txt'));
    seen.xcu = fs.readFileSync(path.join(profilePath, 'user', 'registrymodifications.xcu'), 'utf8');
    return { code: 1, timedOut: false, cancelled: false, killFailed: false, kill: null, stdout: '', stderr: 'no pdf' };
  };
  const templateEngine = libreoffice.createLibreOfficeEngine({
    sofficePath: process.execPath,
    workRoot: TMP,
    version: '9.9.9',
    profileTemplateDir: templateDir,
    spawnProcess: inspectSpawn,
  });
  const templateCode = await expectCode(() => templateEngine.layout(Buffer.from('docx'), { deadlineAt: Date.now() + 3000 }), 'office_preview_layout_failed');
  check('模板文件被复制进任务 profile', templateCode && seen.marker === true);
  check('复制后仍写入当前字体替换表', String(seen.xcu).includes('FontPairs') && !String(seen.xcu).includes('<old/>'));
  check('任务目录在失败后已清理', !fs.existsSync(path.dirname(seen.profilePath)));
  const noTemplateSeen = {};
  const noTemplateEngine = libreoffice.createLibreOfficeEngine({
    sofficePath: process.execPath,
    workRoot: TMP,
    version: '9.9.9',
    spawnProcess: async (command, args) => {
      const arg = args.find(item => item.startsWith('-env:UserInstallation='));
      const profilePath = require('url').fileURLToPath(arg.slice('-env:UserInstallation='.length));
      noTemplateSeen.marker = fs.existsSync(path.join(profilePath, 'user', 'marker.txt'));
      return { code: 1, timedOut: false, cancelled: false, killFailed: false, kill: null, stdout: '', stderr: 'no pdf' };
    },
  });
  await expectCode(() => noTemplateEngine.layout(Buffer.from('docx'), { deadlineAt: Date.now() + 3000 }), 'office_preview_layout_failed');
  check('默认不复制任何 profile 模板', noTemplateSeen.marker === false);

  // A failed termination must block queued work and replacement engines.
  const isolated = fs.mkdtempSync(path.join(TMP, 'guard-'));
  let live = true;
  let launches = 0;
  const guardedOptions = {
    workRoot: isolated, version: '9.9', sofficePath: process.execPath,
    isAlive: () => live,
    spawnProcess: async () => {
      launches += 1;
      if (launches === 1) return { killFailed: true, timedOut: true, kill: { remaining: [123] } };
      return { code: 1, stderr: 'no output' };
    },
  };
  const createGuarded = () => runnerModule.createPreviewRunner({
    engine: libreoffice.createLibreOfficeEngine(guardedOptions), workRoot: isolated, staleJobMs: 0,
  });
  const guarded = createGuarded();
  const unhealthy = 'office_preview_engine_unhealthy';
  const outcomes = await Promise.all([
    expectCode(() => guarded.open(bytes), 'office_preview_kill_failed'),
    expectCode(() => guarded.open(bytes), unhealthy),
  ]);
  check('终止失败返回明确错误', outcomes[0]);
  check('排队转换被拒绝', outcomes[1] && launches === 1);
  const saved = fs.readdirSync(isolated).filter(name => name.startsWith('job-'));
  check('保留未退出进程目录', saved.length === 1);
  check('根目录写入持久化隔离标记', fs.existsSync(path.join(isolated, '.unconfirmed-exit')));
  const replacement = createGuarded();
  check('重建引擎无法绕过隔离', await expectCode(() => replacement.open(bytes), unhealthy));
  check('过期扫描不删除隔离目录', fs.existsSync(path.join(isolated, saved[0])));
  check('重复提交不启动新进程', (await expectCode(() => guarded.open(bytes), unhealthy)) && launches === 1);
  live = false;
  check('确认退出后重新允许转换', (await expectCode(() => replacement.open(bytes), 'office_preview_layout_failed')) && launches === 2);
  check('退出后清理保留目录', fs.readdirSync(isolated).length === 0);
  // ================= H. 重启隔离标记与私有 PDF 重开（6B+2） =================
  console.log('\nH. 重启隔离与私有 PDF 重开');
  const restartRoot = fs.mkdtempSync(path.join(TMP, 'restart-'));
  const oldJobDir = path.join(restartRoot, 'job-old');
  const unrelated = path.join(restartRoot, 'job-unrelated');
  fs.mkdirSync(oldJobDir, { recursive: true });
  fs.mkdirSync(unrelated, { recursive: true });
  fs.writeFileSync(path.join(oldJobDir, '.unconfirmed-exit'), '[123]');
  const markerPath = libreoffice.rootQuarantinePath(restartRoot);
  libreoffice.writeRootQuarantine(restartRoot, { dir: oldJobDir, pids: [process.pid] });
  check('根目录标记存在', fs.existsSync(markerPath));
  check(
    '存活 PID → 不可判定为已退出',
    libreoffice.inspectRootQuarantine(restartRoot, { isAlive: () => true }).healthy === false
  );
  const sweepBlocked = libreoffice.sweepStaleJobs(restartRoot, { olderThanMs: 0 });
  check(
    '根标记存在时残留扫描跳过 job 目录',
    sweepBlocked.skippedQuarantine === true &&
      sweepBlocked.removed.length === 0 &&
      fs.existsSync(oldJobDir)
  );
  const blockedSpawns = [];
  const blockedEngine = libreoffice.createLibreOfficeEngine({
    workRoot: restartRoot,
    sofficePath: process.execPath,
    version: '9.9.9',
    isAlive: () => true,
    spawnProcess: async (...args) => {
      blockedSpawns.push(args);
      return { code: 0, stdout: 'LibreOffice 9.9.9', stderr: '' };
    },
  });
  check(
    '重启后存活残留 → probe 被禁止且不启动进程',
    (await expectCode(() => blockedEngine.probe(), 'office_preview_engine_unhealthy')) &&
      blockedSpawns.length === 0
  );
  check(
    '重启后存活残留 → layout 被禁止且不启动进程',
    (await expectCode(
      () => blockedEngine.layout(bytes, { deadlineAt: Date.now() + 1000 }),
      'office_preview_engine_unhealthy'
    )) && blockedSpawns.length === 0
  );
  check(
    '禁止按旧 PID 杀进程/不误删目录',
    fs.existsSync(oldJobDir) && fs.existsSync(unrelated) && fs.existsSync(markerPath)
  );

  const deadDir = path.join(restartRoot, 'job-dead');
  const liveDir = path.join(restartRoot, 'job-live');
  fs.mkdirSync(deadDir);
  fs.mkdirSync(liveDir);
  libreoffice.writeRootQuarantine(restartRoot, { dir: deadDir, pids: [999999] });
  libreoffice.writeRootQuarantine(restartRoot, { dir: liveDir, pids: [process.pid] });
  const partial = libreoffice.inspectRootQuarantine(restartRoot, {
    isAlive: pid => pid === process.pid,
  });
  check(
    '部分退出：有存活 PID 仍不健康',
    partial.healthy === false && partial.remainingPids.includes(process.pid)
  );
  const partialRecover = libreoffice.recoverWorkRoot(restartRoot, {
    isAlive: pid => pid === process.pid,
  });
  check(
    '部分退出：不删除任何目录',
    partialRecover.healthy === false &&
      fs.existsSync(deadDir) &&
      fs.existsSync(liveDir) &&
      fs.existsSync(markerPath)
  );
  check(
    '存活检查抛错 → 无法确认退出',
    libreoffice.inspectRootQuarantine(restartRoot, {
      isAlive: () => {
        throw new Error('denied');
      },
    }).healthy === false
  );

  const corruptRoot = fs.mkdtempSync(path.join(TMP, 'restart-corrupt-'));
  fs.writeFileSync(libreoffice.rootQuarantinePath(corruptRoot), '{bad');
  const corruptInfo = libreoffice.inspectRootQuarantine(corruptRoot);
  check('标记损坏 → 不健康', corruptInfo.healthy === false && corruptInfo.corrupt === true);
  const corruptRecover = libreoffice.recoverWorkRoot(corruptRoot, { isAlive: () => false });
  check(
    '标记损坏 → 不删除标记',
    corruptRecover.healthy === false && fs.existsSync(libreoffice.rootQuarantinePath(corruptRoot))
  );

  const emptyRoot = fs.mkdtempSync(path.join(TMP, 'restart-empty-'));
  fs.writeFileSync(
    libreoffice.rootQuarantinePath(emptyRoot),
    JSON.stringify({ version: 1, entries: [{ dir: null, pids: [] }] })
  );
  check(
    '无可核验 PID → 保持停用',
    libreoffice.inspectRootQuarantine(emptyRoot, { isAlive: () => false }).healthy === false
  );

  const allRoot = fs.mkdtempSync(path.join(TMP, 'restart-all-'));
  const allJob = path.join(allRoot, 'job-done');
  const allOther = path.join(allRoot, 'job-other');
  fs.mkdirSync(allJob);
  fs.mkdirSync(allOther);
  libreoffice.writeRootQuarantine(allRoot, { dir: allJob, pids: [999998] });
  const allRecover = libreoffice.recoverWorkRoot(allRoot, { isAlive: () => false });
  check(
    '全部退出：恢复健康并清理记录目录与标记',
    allRecover.healthy === true &&
      !fs.existsSync(allJob) &&
      !fs.existsSync(libreoffice.rootQuarantinePath(allRoot))
  );
  check('全部退出：未记录目录不被误删', fs.existsSync(allOther));
  let allowedSpawns = 0;
  const allowedEngine = libreoffice.createLibreOfficeEngine({
    workRoot: allRoot,
    sofficePath: process.execPath,
    version: '9.9.9',
    isAlive: () => false,
    spawnProcess: async () => {
      allowedSpawns += 1;
      return { code: 0, stdout: 'LibreOffice 9.9.9', stderr: '' };
    },
  });
  check(
    '全部退出后 probe 可运行',
    (await allowedEngine.probe()).available === true && allowedSpawns === 1
  );

  const liveChild = require('child_process').spawn(process.execPath, [
    '-e',
    'setTimeout(() => {}, 30000)',
  ]);
  await new Promise(resolve => setTimeout(resolve, 120));
  const liveRoot = fs.mkdtempSync(path.join(TMP, 'restart-live-'));
  const liveJob = path.join(liveRoot, 'job-live');
  fs.mkdirSync(liveJob);
  libreoffice.writeRootQuarantine(liveRoot, { dir: liveJob, pids: [liveChild.pid] });
  const liveEngine = libreoffice.createLibreOfficeEngine({
    workRoot: liveRoot,
    sofficePath: process.execPath,
    version: '9.9.9',
  });
  const liveBlocked = await expectCode(() => liveEngine.probe(), 'office_preview_engine_unhealthy');
  let childStillAlive = false;
  try {
    process.kill(liveChild.pid, 0);
    childStillAlive = true;
  } catch (_) {
    childStillAlive = false;
  }
  check(
    '真实存活子进程：探测被拒绝且未杀旧 PID',
    liveBlocked && childStillAlive && fs.existsSync(liveJob)
  );
  try {
    liveChild.kill('SIGKILL');
  } catch (_) {
    /* ignore */
  }
  await new Promise(resolve => setTimeout(resolve, 250));
  const liveRecover = libreoffice.recoverWorkRoot(liveRoot, {
    isAlive: pid => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (_) {
        return false;
      }
    },
  });
  check('真实子进程退出后可恢复', liveRecover.healthy === true && !fs.existsSync(liveJob));

  const reopenEngine = libreoffice.createLibreOfficeEngine({
    sofficePath: path.join(TMP, 'no-such'),
    workRoot: allRoot,
  });
  check(
    'reopenPdf 拒绝非 PDF 字节',
    await expectCode(
      () => reopenEngine.reopenPdf(Buffer.from('not pdf'), { meta: fakeMeta(1) }),
      'office_preview_layout_failed'
    )
  );
  check(
    'reopenPdf 缺少元数据被拒绝',
    await expectCode(
      () => reopenEngine.reopenPdf(Buffer.from('%PDF-1.4'), {}),
      'office_preview_layout_failed'
    )
  );

  const exportFake = createFakeEngine();
  const exportRunner = runnerModule.createPreviewRunner({ engine: exportFake });
  const exportSession = await exportRunner.open(bytes);
  const pdfCopy = exportSession.exportPdf();
  pdfCopy[0] = 0x00;
  check('exportPdf 返回独立副本', exportSession.exportPdf()[0] === 0x25);
  const reopened = await exportRunner.openFromPdf(exportSession.exportPdf(), exportSession.meta);
  const reopenedPage = await reopened.renderPage(1, 960);
  check(
    '从私有 PDF 重新打开可渲染（不调用 layout）',
    reopenedPage.width === 960 &&
      exportFake.state.layouts === 1 &&
      exportFake.state.reopened === 1
  );
  await reopened.dispose();
  await exportSession.dispose();
  check(
    '重开会话释放不触发 layout',
    exportFake.state.layouts === 1 && exportFake.state.disposed === 2
  );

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
