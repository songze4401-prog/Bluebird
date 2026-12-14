/* global require, process, Buffer, __dirname */
/**
 * 阶段 6B：可编辑 Word（DOCX）——文档模型、Worker 渲染、容器校验与交付。
 *
 * 覆盖：
 *   - DocumentSpec v1 的结构校验与错误定位；
 *   - 真实 DOCX 生成（中文/标题/加粗/列表/表格/分页/页码），独立回读；
 *   - 可终止 Worker：取消、超时、崩溃退出、后续任务可继续；
 *   - 混合交付（DOCX + CSV）、单次渲染、计划与模板约束；
 *   - DOCX 摘要预览与失败降级；
 *   - 独立开关：关闭后不能新建，但历史 DOCX 仍可校验/下载。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('node:assert');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-office-6b-'));
const SERVER = path.join(__dirname, '..', 'server');

process.env.BLUEBIRD_OFFICE_DOCX = '1';
process.env.BLUEBIRD_OFFICE_WORKER_TEST_HOOKS = '1';
process.env.BLUEBIRD_DATA_DIR = TMP;
process.env.BLUEBIRD_WORKSPACE_DIR = path.join(TMP, 'workspace');
process.env.BLUEBIRD_AGENT_TOOLS = '1';
process.env.BLUEBIRD_OFFICE_TOOLS = '1';
process.env.MEMORY_ENABLED = 'false';
process.env.BLUEBIRD_CORE_MEMORY = '0';
process.env.BLUEBIRD_MONITORING = '0';

const documentSpec = require(path.join(SERVER, 'office/document-spec'));
const templates = require(path.join(SERVER, 'office/docx/templates'));
const docxRender = require(path.join(SERVER, 'office/docx/render'));
const container = require(path.join(SERVER, 'office/docx/container'));
const workerClient = require(path.join(SERVER, 'office/docx/worker-client'));
const docxRenderer = require(path.join(SERVER, 'office/renderers/docx'));
const renderers = require(path.join(SERVER, 'office/renderers'));
const spec = require(path.join(SERVER, 'office/spec'));
const service = require(path.join(SERVER, 'office/service'));
const blobStore = require(path.join(SERVER, 'office/blob-store'));
const preview = require(path.join(SERVER, 'office/preview'));
const planModule = require(path.join(SERVER, 'office/plan'));
const officeTool = require(path.join(SERVER, 'tool-office-generate'));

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

function sampleDocument(overrides = {}) {
  return documentSpec.normalizeDocumentSpec({
    version: 1,
    title: '项目周会纪要',
    blocks: [
      { type: 'heading', level: 1, text: '会议决定' },
      { type: 'paragraph', runs: [{ text: '周五前交付联调版本。', bold: true }] },
      { type: 'bulletList', items: [{ text: '接口联调' }, { text: '回归测试', level: 1 }] },
      { type: 'numberedList', items: ['准备样例', '提交验收'] },
      {
        type: 'table',
        columns: ['事项', '负责人', '截止'],
        rows: [['联调', '小王', '2026-12-18']],
      },
      { type: 'pageBreak' },
      { type: 'heading', level: 2, text: '后续安排' },
      { type: 'paragraph', text: '下周一复盘。' },
    ],
    ...overrides,
  });
}

function groupExists(taskId) {
  return fs.existsSync(blobStore.groupDir(blobStore.groupKeyFor(taskId)));
}

function stagingDirs() {
  try {
    return fs
      .readdirSync(blobStore.ROOT_DIR, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name.startsWith(blobStore.STAGING_PREFIX))
      .map(entry => entry.name);
  } catch (_) {
    return [];
  }
}

async function main() {
  // ================= A. DocumentSpec =================
  console.log('\nA. DocumentSpec v1');
  const doc = sampleDocument();
  check('规范化保留标题与块顺序', doc.title === '项目周会纪要' && doc.blocks.length === 8);
  check(
    '段落文本简写归一为 runs',
    Array.isArray(doc.blocks[1].runs) && doc.blocks[1].runs[0].bold === true
  );
  check('表格单元格归一为字符串', doc.blocks[4].rows[0][2] === '2026-12-18');
  check(
    '空文档被拒绝',
    await expectCode(
      () => documentSpec.normalizeDocumentSpec({ version: 1, blocks: [] }),
      'office_document_invalid'
    )
  );
  check(
    '未知块类型被拒绝',
    await expectCode(
      () =>
        documentSpec.normalizeDocumentSpec({
          version: 1,
          blocks: [{ type: 'image', src: 'x' }],
        }),
      'office_document_invalid'
    )
  );
  check(
    '标题级别越界被拒绝',
    await expectCode(
      () =>
        documentSpec.normalizeDocumentSpec({
          version: 1,
          blocks: [{ type: 'heading', level: 4, text: 'x' }],
        }),
      'office_document_invalid'
    )
  );
  check(
    '表格列数不一致被拒绝',
    await expectCode(
      () =>
        documentSpec.normalizeDocumentSpec({
          version: 1,
          blocks: [{ type: 'table', columns: ['a', 'b'], rows: [['1']] }],
        }),
      'office_document_invalid'
    )
  );
  check(
    '单表超过 12 列被拒绝',
    await expectCode(
      () =>
        documentSpec.normalizeDocumentSpec({
          version: 1,
          blocks: [
            {
              type: 'table',
              columns: Array.from({ length: 13 }, (_, i) => `c${i}`),
              rows: [],
            },
          ],
        }),
      'office_document_limit_exceeded'
    )
  );
  check(
    '正文超过 10 万字符被拒绝',
    await expectCode(
      () =>
        documentSpec.normalizeDocumentSpec({
          version: 1,
          blocks: [{ type: 'paragraph', text: 'x'.repeat(100001) }],
        }),
      'office_document_limit_exceeded'
    )
  );
  check(
    '段落缺少 text/runs 被拒绝',
    await expectCode(
      () => documentSpec.normalizeDocumentSpec({ version: 1, blocks: [{ type: 'paragraph' }] }),
      'office_document_invalid'
    )
  );
  check(
    'runs 里的 bold 类型错误被拒绝',
    await expectCode(
      () =>
        documentSpec.normalizeDocumentSpec({
          version: 1,
          blocks: [{ type: 'paragraph', runs: [{ text: 'x', bold: 'yes' }] }],
        }),
      'office_document_invalid'
    )
  );
  const errorPath = (() => {
    try {
      documentSpec.normalizeDocumentSpec({
        version: 1,
        blocks: [{ type: 'heading', level: 0, text: 'x' }],
      });
      return null;
    } catch (error) {
      return error.details && error.details.path;
    }
  })();
  check('错误定位到具体字段路径', errorPath === 'document.blocks[0].level', String(errorPath));

  // ================= B. 真实 DOCX 与容器校验 =================
  console.log('\nB. DOCX 生成与回读');
  const minutes = await docxRender.renderDocxBuffer({ document: doc, template: 'minutes' });
  check('生成真实 ZIP 容器（PK 头）', minutes.length > 2000 && minutes.subarray(0, 2).toString() === 'PK');
  const inspected = container.inspectDocx(minutes);
  check(
    '必需部件齐全',
    ['[Content_Types].xml', '_rels/.rels', 'word/document.xml'].every(name =>
      inspected.entries.includes(name)
    )
  );
  check('页脚部件存在', inspected.entries.some(name => /^word\/footer\d+\.xml$/.test(name)));
  check('编号部件存在', inspected.entries.includes('word/numbering.xml'));
  check('正文包含中文标题与段落', inspected.text.includes('项目周会纪要') && inspected.text.includes('周五前交付联调版本。'));
  check('正文包含表格数据', inspected.text.includes('小王') && inspected.text.includes('2026-12-18'));
  check('正文包含列表项', inspected.text.includes('接口联调') && inspected.text.includes('提交验收'));
  const documentXml = container.inspectDocx(minutes) && (() => {
    const entries = require(path.join(SERVER, 'office/docx/zip')).unzip(minutes);
    return entries.get('word/document.xml').toString('utf8');
  })();
  const stylesXml = (() => {
    const entries = require(path.join(SERVER, 'office/docx/zip')).unzip(minutes);
    return entries.get('word/styles.xml').toString('utf8');
  })();
  const footerXml = (() => {
    const entries = require(path.join(SERVER, 'office/docx/zip')).unzip(minutes);
    const name = Array.from(entries.keys()).find(item => /^word\/footer\d+\.xml$/.test(item));
    return name ? entries.get(name).toString('utf8') : '';
  })();
  check(
    'A4 纸张（11905×16837 twips，docx 取整）',
    /w:pgSz[^>]*w:w="1190[56]"[^>]*w:h="1683[78]"/.test(documentXml)
  );
  check('页边距 25 mm（1417 twips）', /w:pgMar[^>]*w:top="1417"/.test(documentXml));
  check('表格使用原生 w:tbl', documentXml.includes('<w:tbl>'));
  check('表头重复（w:tblHeader）', documentXml.includes('<w:tblHeader'));
  check('标题 keepNext', documentXml.includes('<w:keepNext'));
  check('显式分页（w:br type=page）', /<w:br[^>]*w:type="page"/.test(documentXml));
  check('编号列表（w:numPr）', documentXml.includes('<w:numPr>'));
  check('中文字体分别声明（宋体/黑体）', stylesXml.includes('宋体') && stylesXml.includes('黑体'));
  check('页脚使用真实 PAGE 域', /PAGE/.test(footerXml));
  const mammoth = require('mammoth');
  const readback = await mammoth.extractRawText({ buffer: minutes });
  check(
    'mammoth 独立回读中文与表格',
    readback.value.includes('项目周会纪要') && readback.value.includes('联调') && readback.value.includes('小王')
  );
  const report = await docxRender.renderDocxBuffer({ document: doc, template: 'report' });
  const reportStyles = (() => {
    const entries = require(path.join(SERVER, 'office/docx/zip')).unzip(report);
    return entries.get('word/styles.xml').toString('utf8');
  })();
  check('工作报告模板标题字号不同', reportStyles.includes('w:sz w:val="36"') && !reportStyles.includes('w:sz w:val="32"'));
  check('两份模板都通过容器校验', container.verifyDocx(report) === true);
  check(
    '损坏容器被拒绝',
    (() => {
      try {
        container.verifyDocx(Buffer.from('PK-not-a-real-docx'));
        return false;
      } catch (error) {
        return error.code === 'office_format_mismatch';
      }
    })()
  );

  // ================= C. Worker 生命周期 =================
  console.log('\nC. 可终止 Worker');
  const workerBuffer = await workerClient.renderDocxInWorker({
    document: doc,
    template: 'minutes',
    timeoutMs: 10000,
  });
  check('Worker 渲染返回有效 DOCX', container.verifyDocx(workerBuffer) === true);

  const cancelController = new AbortController();
  const cancelledPromise = workerClient.renderDocxInWorker({
    document: doc,
    template: 'minutes',
    timeoutMs: 10000,
    signal: cancelController.signal,
    test: { delayMs: 1500 },
  });
  setTimeout(() => cancelController.abort(), 50);
  check('渲染中取消 → office_cancelled', await expectCode(() => cancelledPromise, 'office_cancelled'));
  const afterCancel = await workerClient.renderDocxInWorker({
    document: doc,
    template: 'minutes',
    timeoutMs: 10000,
  });
  check('取消后仍可继续渲染（线程已退出）', container.verifyDocx(afterCancel) === true);

  const timeoutPromise = workerClient.renderDocxInWorker({
    document: doc,
    template: 'minutes',
    timeoutMs: 1200,
    test: { delayMs: 1500 },
  });
  check('渲染超时 → office_timeout', await expectCode(() => timeoutPromise, 'office_timeout'));
  const afterTimeout = await workerClient.renderDocxInWorker({
    document: doc,
    template: 'minutes',
    timeoutMs: 10000,
  });
  check('超时后仍可继续渲染', container.verifyDocx(afterTimeout) === true);

  const crashPromise = workerClient.renderDocxInWorker({
    document: doc,
    template: 'minutes',
    timeoutMs: 10000,
    test: { crash: 'exit' },
  });
  check('Worker 异常退出 → office_worker_failed', await expectCode(() => crashPromise, 'office_worker_failed'));
  const afterCrash = await workerClient.renderDocxInWorker({
    document: doc,
    template: 'minutes',
    timeoutMs: 10000,
  });
  check('崩溃后仍可继续渲染', container.verifyDocx(afterCrash) === true);

  const parallel = await Promise.all(
    [1, 2, 3].map(() =>
      workerClient.renderDocxInWorker({ document: doc, template: 'minutes', timeoutMs: 15000 })
    )
  );
  check('3 个并发 Worker 渲染全部成功', parallel.every(buffer => container.verifyDocx(buffer) === true));

  // ================= D. 混合交付与预算 =================
  console.log('\nD. 混合交付与资源回收');
  const calls = { docx: 0 };
  const originalRenderAsync = docxRenderer.renderAsync;
  docxRenderer.renderAsync = async (...args) => {
    calls.docx += 1;
    return originalRenderAsync(...args);
  };
  try {
    const bundle = await service.prepareBundleAsync({
      taskId: 'task-6b-mixed',
      spec: {
        files: [
          { format: 'docx', name: '周会纪要.docx', document: doc, template: 'minutes' },
          { format: 'csv', name: '行动项.csv', columns: ['事项'], rows: [['联调']] },
        ],
      },
    });
    check('DOCX + CSV 同组交付', bundle.manifest.files.length === 2);
    check('DOCX 只渲染一次', calls.docx === 1, String(calls.docx));
    check(
      '清单里 DOCX 的 MIME 正确',
      bundle.manifest.files.find(file => file.format === 'docx').mime ===
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    );
    const docxEntry = bundle.manifest.files.find(file => file.format === 'docx');
    const resolved = service.resolveFile(bundle.manifest, docxEntry.fileId);
    check('下载字节就是真实 DOCX', container.verifyDocx(resolved.bytes) === true);
    check('整组通过格式回读校验', (() => {
      try {
        service.verifyBundle(bundle.manifest);
        return true;
      } catch (_) {
        return false;
      }
    })());
    const summary = await preview.docxSummaryOf(resolved.bytes);
    check('DOCX 摘要包含正文', summary.kind === 'text' && summary.text.includes('项目周会纪要'));
    check('DOCX 摘要标注“排版以下载文件为准”', summary.note === '内容摘要，排版以下载文件为准');
    const reused = await service.prepareBundleAsync({
      taskId: 'task-6b-mixed',
      spec: {
        files: [
          { format: 'docx', name: '周会纪要.docx', document: doc, template: 'minutes' },
          { format: 'csv', name: '行动项.csv', columns: ['事项'], rows: [['联调']] },
        ],
      },
    });
    check('同请求重试复用，不再渲染', reused.reused === true && calls.docx === 1);
  } finally {
    docxRenderer.renderAsync = originalRenderAsync;
  }

  const crashService = await expectCode(
    () =>
      service.prepareBundleAsync({
        taskId: 'task-6b-crash',
        spec: {
          files: [
            {
              format: 'docx',
              name: '崩溃.docx',
              document: doc,
              template: 'minutes',
              workerTest: { crash: 'exit' },
            },
          ],
        },
      }),
    'office_worker_failed'
  );
  check('Worker 崩溃 → 任务侧收到 office_worker_failed', crashService);
  check('崩溃任务没有发布组', !groupExists('task-6b-crash'));
  check('崩溃后 staging 已清理', stagingDirs().length === 0);

  const timeoutService = await expectCode(
    () =>
      service.prepareBundleAsync({
        taskId: 'task-6b-timeout',
        timeoutMs: 1200,
        spec: {
          files: [
            {
              format: 'docx',
              name: '超时.docx',
              document: doc,
              template: 'minutes',
              workerTest: { delayMs: 2000 },
            },
          ],
        },
      }),
    'office_timeout'
  );
  check('转换超时 → office_timeout', timeoutService && !groupExists('task-6b-timeout'));
  check('超时后 staging 已清理', stagingDirs().length === 0);

  const cancelServiceController = new AbortController();
  const cancelService = service.prepareBundleAsync({
    taskId: 'task-6b-cancel',
    spec: {
      files: [
        {
          format: 'docx',
          name: '取消.docx',
          document: doc,
          template: 'minutes',
          workerTest: { delayMs: 2000 },
        },
      ],
    },
    signal: cancelServiceController.signal,
  });
  setTimeout(() => cancelServiceController.abort(), 60);
  check('任务取消 → office_cancelled', await expectCode(() => cancelService, 'office_cancelled'));
  check('取消后没有发布组', !groupExists('task-6b-cancel'));

  const afterAll = await service.prepareBundleAsync({
    taskId: 'task-6b-after',
    spec: { files: [{ format: 'docx', name: '恢复.docx', document: doc, template: 'minutes' }] },
  });
  check('资源回收后后续任务正常', afterAll.manifest.files.length === 1 && groupExists('task-6b-after'));

  // ================= E. 计划、模板与工具 =================
  console.log('\nE. 计划与模板约束');
  const plan = planModule.normalizeOutputPlan([
    { name: '周会纪要.docx', format: 'docx', template: 'report' },
    { name: '行动项.csv', format: 'csv' },
  ]);
  check('计划保留模板', plan[0].template === 'report');
  const defaultPlan = planModule.normalizeOutputPlan([{ name: 'A.docx', format: 'docx' }]);
  check('计划缺省模板为会议纪要', defaultPlan[0].template === 'minutes');
  check(
    '非法模板被拒绝',
    await expectCode(
      () =>
        planModule.normalizeOutputPlan([{ name: 'A.docx', format: 'docx', template: 'fancy' }]),
      'office_template_invalid'
    )
  );
  check(
    '模板一致通过',
    planModule.assertTemplatesMatchPlan(plan, [
      { name: '周会纪要.docx', format: 'docx', template: 'report' },
      { name: '行动项.csv', format: 'csv' },
    ]) === true
  );
  check(
    '模型改模板被拒绝',
    await expectCode(
      () =>
        planModule.assertTemplatesMatchPlan(plan, [
          { name: '周会纪要.docx', format: 'docx', template: 'minutes' },
        ]),
      'office_template_mismatch'
    )
  );

  const toolOk = await officeTool.definition.handler(
    {
      files: [
        { format: 'docx', name: '周会纪要.docx', template: 'report', document: doc },
        { format: 'csv', name: '行动项.csv', columns: ['事项'], rows: [['联调']] },
      ],
    },
    { taskId: 'task-6b-tool', outputPlan: plan }
  );
  check('工具层 DOCX 计划匹配 → ok=true', toolOk.ok === true, JSON.stringify(toolOk));
  check('工具层生成真实 DOCX 组', groupExists('task-6b-tool'));

  // 单项计划：避免先被「数量不符」拦下，确保命中模板不一致。
  const docxOnlyPlan = planModule.normalizeOutputPlan([
    { name: '周会纪要.docx', format: 'docx', template: 'report' },
  ]);
  const toolBadTemplate = await officeTool.definition.handler(
    { files: [{ format: 'docx', name: '周会纪要.docx', template: 'minutes', document: doc }] },
    { taskId: 'task-6b-tool-bad', outputPlan: docxOnlyPlan }
  );
  check('工具层模板不符 → ok=false', toolBadTemplate.ok === false);
  check(
    '工具层模板不符错误码正确',
    toolBadTemplate.code === 'office_template_mismatch'
  );
  check('模板不符不产生文件组', !groupExists('task-6b-tool-bad'));

  // 无计划的历史入口仍可用（兼容）。
  const toolNoPlan = await officeTool.definition.handler(
    { files: [{ format: 'docx', name: '无计划.docx', document: doc }] },
    { taskId: 'task-6b-tool-noplan' }
  );
  check('无计划时 DOCX 仍可生成（兼容旧入口）', toolNoPlan.ok === true);
  check(
    '无计划时使用默认模板',
    service.readBundle('task-6b-tool-noplan') &&
      service.readBundle('task-6b-tool-noplan').manifest.files[0].format === 'docx'
  );

  // ================= F. 摘要预览降级 =================
  console.log('\nF. 摘要预览');
  const corrupt = await expectCode(() => preview.docxSummaryOf(Buffer.from('not a zip')), 'office_preview_unavailable');
  check('损坏 DOCX 摘要失败 → office_preview_unavailable', corrupt);
  const bigDoc = documentSpec.normalizeDocumentSpec({
    version: 1,
    blocks: Array.from({ length: 30 }, (_, index) => ({
      type: 'paragraph',
      text: `第${index + 1}段：${'中'.repeat(3000)}`,
    })),
  });
  const bigBuffer = await docxRender.renderDocxBuffer({ document: bigDoc, template: 'report' });
  const bigSummary = await preview.docxSummaryOf(bigBuffer);
  check('超长摘要显式截断', bigSummary.truncated === true && Buffer.byteLength(bigSummary.text, 'utf8') <= 64 * 1024);

  // ================= G. 独立开关 =================
  console.log('\nG. 独立开关');
  check('开关打开时能力表包含 docx', spec.capabilityFormats().includes('docx'));
  check('渲染器始终注册 docx（历史可读）', Boolean(renderers.IMPLEMENTATIONS.docx));
  const childScript = `
    process.env.BLUEBIRD_OFFICE_DOCX = process.env.CHILD_DOCX || '';
    const spec = require(${JSON.stringify(path.join(SERVER, 'office/spec.js'))});
    const renderers = require(${JSON.stringify(path.join(SERVER, 'office/renderers/index.js'))});
    let error = null;
    try {
      spec.normalizeSpec({ files: [{ format: 'docx', name: 'a.docx', document: { version: 1, blocks: [{ type: 'paragraph', text: 'x' }] } }] });
    } catch (e) { error = e.code; }
    console.log(JSON.stringify({
      capability: spec.capabilityFormats(),
      hasDocxRenderer: Boolean(renderers.IMPLEMENTATIONS.docx),
      normalizeError: error,
    }));
  `;
  function child(flag) {
    const result = require('child_process').spawnSync(process.execPath, ['-e', childScript], {
      env: { ...process.env, CHILD_DOCX: flag },
      encoding: 'utf8',
    });
    return JSON.parse(result.stdout.trim().split('\n').pop());
  }
  const off = child('');
  check('关闭时能力表不含 docx', !off.capability.includes('docx'));
  check('关闭时不能新建 docx', off.normalizeError === 'office_format_unavailable');
  check('关闭时仍保留 docx 回读实现', off.hasDocxRenderer === true);
  const on = child('1');
  check('打开时能力表包含 docx', on.capability.includes('docx'));

  // ================= H. 模板继承（P1 回归） =================
  console.log('\nH. 模板继承与显式冲突');
  const { unzip } = require(path.join(SERVER, 'office/docx/zip'));
  function stylesOfTask(taskId) {
    const bundle = service.readBundle(taskId);
    if (!bundle) return '';
    const bytes = service.resolveFile(bundle.manifest, bundle.manifest.files[0].fileId).bytes;
    return unzip(bytes).get('word/styles.xml').toString('utf8');
  }
  const reportPlan = planModule.normalizeOutputPlan([
    { name: '周报.docx', format: 'docx', template: 'report' },
  ]);
  const minutesPlan = planModule.normalizeOutputPlan([
    { name: '纪要.docx', format: 'docx', template: 'minutes' },
  ]);

  // 用户选 report，模型省略 template：必须继承，而不是 409。
  const inheritedReport = await officeTool.definition.handler(
    { files: [{ format: 'docx', name: '周报.docx', document: doc }] },
    { taskId: 'task-6b-inherit-report', outputPlan: reportPlan }
  );
  check('report 计划 + 模型省略模板 → ok=true', inheritedReport.ok === true, JSON.stringify(inheritedReport));
  check(
    '省略模板时继承 report（标题 18 pt）',
    stylesOfTask('task-6b-inherit-report').includes('w:sz w:val="36"')
  );

  const inheritedMinutes = await officeTool.definition.handler(
    { files: [{ format: 'docx', name: '纪要.docx', document: doc }] },
    { taskId: 'task-6b-inherit-minutes', outputPlan: minutesPlan }
  );
  check('minutes 计划 + 模型省略模板 → ok=true', inheritedMinutes.ok === true);
  check(
    '省略模板时继承 minutes（标题 16 pt）',
    stylesOfTask('task-6b-inherit-minutes').includes('w:sz w:val="32"')
  );

  // 显式冲突仍然拒绝，且不产生文件组。
  const explicitConflict = await officeTool.definition.handler(
    { files: [{ format: 'docx', name: '周报.docx', template: 'minutes', document: doc }] },
    { taskId: 'task-6b-explicit-conflict', outputPlan: reportPlan }
  );
  check('显式模板与计划冲突 → ok=false', explicitConflict.ok === false);
  check('显式冲突错误码仍为 office_template_mismatch', explicitConflict.code === 'office_template_mismatch');
  check('显式冲突不产生文件组', !groupExists('task-6b-explicit-conflict'));

  // 同一任务两份 DOCX、不同模板、模型乱序返回：按名称匹配，不按数组下标。
  const multiPlan = planModule.normalizeOutputPlan([
    { name: '甲.docx', format: 'docx', template: 'report' },
    { name: '乙.docx', format: 'docx', template: 'minutes' },
  ]);
  const multi = await officeTool.definition.handler(
    {
      files: [
        { format: 'docx', name: '乙.docx', document: doc },
        { format: 'docx', name: '甲.docx', document: doc },
      ],
    },
    { taskId: 'task-6b-multi-template', outputPlan: multiPlan }
  );
  check('两份不同模板 DOCX 乱序返回 → ok=true', multi.ok === true, JSON.stringify(multi));
  const multiBundle = service.readBundle('task-6b-multi-template');
  const multiStyles = {};
  for (const entry of multiBundle.manifest.files) {
    const bytes = service.resolveFile(multiBundle.manifest, entry.fileId).bytes;
    multiStyles[entry.name] = unzip(bytes).get('word/styles.xml').toString('utf8');
  }
  check('乱序返回时乙继承 minutes', multiStyles['乙.docx'].includes('w:sz w:val="32"'));
  check('乱序返回时甲继承 report', multiStyles['甲.docx'].includes('w:sz w:val="36"'));

  // 无计划旧任务：模型省略 → 默认 minutes；模型显式 → 用模型值。
  const legacyDefault = await officeTool.definition.handler(
    { files: [{ format: 'docx', name: '旧任务.docx', document: doc }] },
    { taskId: 'task-6b-legacy-default' }
  );
  check('无计划 + 省略模板 → 默认 minutes', legacyDefault.ok === true && stylesOfTask('task-6b-legacy-default').includes('w:sz w:val="32"'));
  const legacyExplicit = await officeTool.definition.handler(
    { files: [{ format: 'docx', name: '旧任务2.docx', template: 'report', document: doc }] },
    { taskId: 'task-6b-legacy-explicit' }
  );
  check('无计划 + 显式 report → 用模型值', legacyExplicit.ok === true && stylesOfTask('task-6b-legacy-explicit').includes('w:sz w:val="36"'));

  // validate 不能把"省略"变成"显式 minutes"：模拟框架把 validated.args 交给 handler。
  const validated = officeTool.definition.validate({
    files: [{ format: 'docx', name: '周报.docx', document: doc }],
  });
  check('validate 保留 templateExplicit=false', validated.ok === true && validated.args.files[0].templateExplicit === false);
  const viaValidated = await officeTool.definition.handler(validated.args, {
    taskId: 'task-6b-validated-inherit',
    outputPlan: reportPlan,
  });
  check('经 validate 归一化后仍能继承计划模板', viaValidated.ok === true);

  // 继承后的幂等：省略与显式同模板复用同一组；再次调用不再渲染。
  const renderCallsBefore = (() => {
    let count = 0;
    const original = docxRenderer.renderAsync;
    docxRenderer.renderAsync = async (...args) => {
      count += 1;
      return original(...args);
    };
    return { get: () => count, restore: () => { docxRenderer.renderAsync = original; } };
  })();
  const retryOmit = await officeTool.definition.handler(
    { files: [{ format: 'docx', name: '周报.docx', document: doc }] },
    { taskId: 'task-6b-inherit-report', outputPlan: reportPlan }
  );
  const retryExplicit = await officeTool.definition.handler(
    { files: [{ format: 'docx', name: '周报.docx', template: 'report', document: doc }] },
    { taskId: 'task-6b-inherit-report', outputPlan: reportPlan }
  );
  renderCallsBefore.restore();
  check('继承后的同键重试复用', retryOmit.ok === true && retryOmit.reused === true);
  check('省略与显式同模板命中同一组（指纹一致）', retryExplicit.ok === true && retryExplicit.reused === true);
  check('继承重试不再渲染', renderCallsBefore.get() === 0, String(renderCallsBefore.get()));

  // ---- 收尾 ----
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setTimeout(resolve, 150));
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
  console.error('office docx 6b runner error:', error);
  process.exit(1);
});
