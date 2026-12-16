/* global require, process, Buffer, __dirname */
/**
 * 阶段 6A：异步二进制渲染底座 + 结构化输出计划。
 *
 * 覆盖任务书 §二 的验收矩阵：
 *   - 同组文本与含 0x00 的二进制文件原样写入，异步渲染每个文件只调用一次；
 *   - 最后一份失败 / 流结束报错 / 写入超限 / 任务取消 / 超时 / 并发重试 /
 *     提交前重启，均不交付半组；
 *   - outputPlan 的规范化、一一匹配（漏项/多项/错格式）、工具与提交两道闸；
 *   - 任务持久化、请求指纹新旧兼容、渲染器版本升级复用旧字节；
 *   - 能力声明只含可生成的正式格式，测试格式在生产口径下不存在；
 *   - 旧文件/旧任务/历史备份仍可读。
 *
 * 说明：testbin 是测试专用格式（BLUEBIRD_OFFICE_TEST_FORMATS=1 且非 production），
 * 它不会出现在 capabilityFormats / 工具参数枚举 / GET / 的能力声明里。
 */
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('node:assert');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-office-6a-'));
const ROOT = path.join(__dirname, '..');
const SERVER = path.join(ROOT, 'server');

process.env.BLUEBIRD_OFFICE_TEST_FORMATS = '1';
process.env.BLUEBIRD_DATA_DIR = TMP;
process.env.BLUEBIRD_WORKSPACE_DIR = path.join(TMP, 'workspace');
process.env.BLUEBIRD_API_TOKEN = 'office-binary-token';
process.env.PORT = '0';
process.env.DEEPSEEK_API_KEY = '';
process.env.MEMORY_ENABLED = 'false';
process.env.BLUEBIRD_CORE_MEMORY = '0';
process.env.BLUEBIRD_AGENT_TOOLS = '1';
process.env.BLUEBIRD_OFFICE_TOOLS = '1';
process.env.BLUEBIRD_MONITORING = '0';
process.env.BLUEBIRD_TURN_RECEIPTS = '0';
process.env.BLUEBIRD_WORKSPACE_TOOLS = '';

const spec = require(path.join(SERVER, 'office/spec'));
const renderers = require(path.join(SERVER, 'office/renderers'));
const service = require(path.join(SERVER, 'office/service'));
const blobStore = require(path.join(SERVER, 'office/blob-store'));
const planModule = require(path.join(SERVER, 'office/plan'));
const conversionQueue = require(path.join(SERVER, 'office/conversion-queue'));
const testBinary = require(path.join(SERVER, 'office/renderers/test-binary'));
const textRenderer = require(path.join(SERVER, 'office/renderers/text'));
const officeTool = require(path.join(SERVER, 'tool-office-generate'));
const sessions = require(path.join(SERVER, 'sessions'));
const tasks = require(path.join(SERVER, 'agents/tasks'));
const apiConfigs = require(path.join(SERVER, 'api-configs'));
const agentConfig = require(path.join(SERVER, 'agents/config'));
const credentials = require(path.join(SERVER, 'agents/credentials'));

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

function groupKeyOf(taskId) {
  return blobStore.groupKeyFor(taskId);
}

function groupExists(taskId) {
  return fs.existsSync(blobStore.groupDir(groupKeyOf(taskId)));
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

function b64(buffer) {
  return buffer.toString('base64');
}

const ZERO_PAYLOAD = Buffer.from([0x00, 0x01, 0x02, 0x00, 0xff, 0x00, 0x7f]);

function testFile(name, extra = {}) {
  return { format: 'testbin', name, data: b64(ZERO_PAYLOAD), ...extra };
}

function expectedContainer(payload) {
  const header = Buffer.alloc(testBinary.HEADER_BYTES);
  testBinary.MAGIC.copy(header, 0);
  header.writeUInt32BE(payload.length, testBinary.MAGIC.length);
  return Buffer.concat([header, payload]);
}

// ---- HTTP 辅助（计划持久化与指纹） ----
let server = null;
let base = null;

function httpRequest(method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    const headers = { Authorization: 'Bearer office-binary-token' };
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = String(payload.length);
    }
    const req = http.request(
      `${base}${urlPath}`,
      { method, headers, agent: false },
      res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const buffer = Buffer.concat(chunks);
          let json = null;
          try {
            json = JSON.parse(buffer.toString('utf8'));
          } catch (_) {
            /* 非 JSON */
          }
          resolve({ status: res.statusCode, json, text: buffer.toString('utf8') });
        });
      }
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function post(urlPath, body) {
  return httpRequest('POST', urlPath, body);
}

function get(urlPath) {
  return httpRequest('GET', urlPath);
}

function expectedFingerprint({ parentSessionId, goal, context, parentUserText, outputPlan }) {
  const payload = {
    taskType: 'office.file.generate',
    parentSessionId,
    goal,
    context,
    parentUserText,
  };
  if (outputPlan) payload.outputPlan = outputPlan;
  return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

function officeBody(sessionId, key, extra = {}) {
  const goal = extra.goal || '整理会议纪要与行动项';
  const context =
    extra.context || '交付要求：一次生成 2 个文件。\n1. 会议纪要.md（md）\n2. 行动项.csv（csv）';
  const parentUserText =
    extra.parentUserText || '制作文件：整理会议纪要与行动项\n交付文件：会议纪要.md、行动项.csv';
  return {
    agentId: 'executor',
    taskType: 'office.file.generate',
    goal,
    context,
    parentSessionId: sessionId,
    parentUserText,
    idempotencyKey: key,
    ...extra,
  };
}

async function main() {
  // ================= A. 异步二进制 + 文本同组，单次渲染 =================
  console.log('\nA. 异步渲染与整组交付');
  const calls = { testbin: 0, text: 0 };
  const originalBinaryRender = testBinary.renderAsync;
  const originalTextRender = textRenderer.renderAsync;
  testBinary.renderAsync = async (...args) => {
    calls.testbin += 1;
    return originalBinaryRender(...args);
  };
  textRenderer.renderAsync = async (...args) => {
    calls.text += 1;
    return originalTextRender(...args);
  };

  try {
    const bundle = await service.prepareBundleAsync({
      taskId: 'task-6a-group',
      spec: {
        files: [
          { format: 'md', name: '会议纪要.md', text: '# 纪要\n周五前完成联调。\n' },
          testFile('归档.testbin'),
        ],
      },
    });
    check('异步准备返回未复用', bundle.reused === false);
    check('同组包含 2 个文件', bundle.manifest.files.length === 2, String(bundle.manifest.files.length));
    check(
      '同组同时含文本与二进制',
      bundle.manifest.files.map(file => file.format).join(',') === 'md,testbin'
    );
    check('每个文件只渲染一次（testbin）', calls.testbin === 1, String(calls.testbin));
    check('每个文件只渲染一次（文本）', calls.text === 1, String(calls.text));
    const binaryEntry = bundle.manifest.files.find(file => file.format === 'testbin');
    check(
      '二进制文件字节数 = 容器头 + 原始负载',
      binaryEntry.sizeBytes === expectedContainer(ZERO_PAYLOAD).length
    );
    const resolved = service.resolveFile(bundle.manifest, binaryEntry.fileId);
    check(
      '含 0x00 的负载原样写入（逐字节一致）',
      resolved.bytes.equals(expectedContainer(ZERO_PAYLOAD))
    );
    check('清单记录渲染器版本', bundle.manifest.rendererVersion === spec.RENDERER_VERSION);
    check('组已发布', groupExists('task-6a-group'));
    const summary = service.summarize(bundle.manifest);
    check(
      '二进制文件 previewable=false（不回落文本预览）',
      summary.files.find(file => file.format === 'testbin').previewable === false
    );
    check(
      '文本文件仍可预览',
      summary.files.find(file => file.format === 'md').previewable === true
    );
    check(
      '二进制格式的预览方式为 none',
      spec.previewKindOf('testbin') === 'none' && spec.isPreviewable('testbin') === false
    );

    const reused = await service.prepareBundleAsync({
      taskId: 'task-6a-group',
      spec: {
        files: [
          { format: 'md', name: '会议纪要.md', text: '# 纪要\n周五前完成联调。\n' },
          testFile('归档.testbin'),
        ],
      },
    });
    check('同请求重试复用已发布组', reused.reused === true);
    check('复用不再调用渲染器', calls.testbin === 1 && calls.text === 1);

    const conflict = await expectCode(
      () =>
        service.prepareBundleAsync({
          taskId: 'task-6a-group',
          spec: { files: [{ format: 'md', name: '会议纪要.md', text: '# 换了内容\n' }] },
        }),
      'office_request_conflict'
    );
    check('同任务不同内容 → 409 冲突', conflict);
  } finally {
    testBinary.renderAsync = originalBinaryRender;
    textRenderer.renderAsync = originalTextRender;
  }

  // ================= B. 流结束报错 / 最后一份失败 =================
  console.log('\nB. 失败不交付半组');
  const streamFail = await expectCode(
    () =>
      service.prepareBundleAsync({
        taskId: 'task-6a-stream-fail',
        spec: {
          files: [
            { format: 'md', name: '正常.md', text: 'ok\n' },
            testFile('坏文件.testbin', { failAfterBytes: 4 }),
          ],
        },
      }),
    'office_render_failed'
  );
  check('流结束前报错 → office_render_failed', streamFail);
  check('失败任务没有发布组', !groupExists('task-6a-stream-fail'));
  check('失败后 staging 已清理', stagingDirs().length === 0, stagingDirs().join(','));

  const lastFail = await expectCode(
    () =>
      service.prepareBundleAsync({
        taskId: 'task-6a-last-fail',
        spec: {
          files: [
            { format: 'md', name: '第一份.md', text: 'ok\n' },
            { format: 'csv', name: '第二份.csv', columns: ['a'], rows: [['1']] },
            testFile('第三份.testbin', { failAfterBytes: 0 }),
          ],
        },
      }),
    'office_render_failed'
  );
  check('最后一份失败 → 整组不交付', lastFail && !groupExists('task-6a-last-fail'));
  check('最后一份失败后 staging 已清理', stagingDirs().length === 0);

  // ================= C. 写入超限 =================
  console.log('\nC. 字节与输入规模预算');
  const perFile = await expectCode(
    () =>
      service.prepareBundleAsync({
        taskId: 'task-6a-per-file',
        spec: {
          files: [
            {
              format: 'testbin',
              name: '超大.testbin',
              sizeBytes: spec.LIMITS.maxFileBytes + 1,
            },
          ],
        },
      }),
    'office_spec_limit_exceeded'
  );
  check('单文件超过 5 MiB → 入口拒绝', perFile && !groupExists('task-6a-per-file'));

  const totalOver = await expectCode(
    () =>
      service.prepareBundleAsync({
        taskId: 'task-6a-total',
        spec: {
          files: [
            { format: 'testbin', name: 'a.testbin', sizeBytes: 4 * 1024 * 1024 },
            { format: 'testbin', name: 'b.testbin', sizeBytes: 4 * 1024 * 1024 },
            { format: 'testbin', name: 'c.testbin', sizeBytes: 4 * 1024 * 1024 },
          ],
        },
      }),
    'office_limit_exceeded'
  );
  check('整组超过 10 MiB → 写入中途拒绝', totalOver && !groupExists('task-6a-total'));
  check('超限后 staging 已清理', stagingDirs().length === 0);

  const tooManyChars = await expectCode(
    () =>
      service.prepareBundleAsync({
        taskId: 'task-6a-chars',
        spec: {
          files: [
            {
              format: 'md',
              name: '太长.md',
              text: 'x'.repeat(spec.LIMITS.maxTextChars + 1),
            },
          ],
        },
      }),
    'office_spec_limit_exceeded'
  );
  check('输入字符数超限 → 入口拒绝', tooManyChars);

  // ================= D. 取消与超时 =================
  console.log('\nD. 取消、超时与资源释放');
  const preAborted = new AbortController();
  preAborted.abort();
  const cancelledEarly = await expectCode(
    () =>
      service.prepareBundleAsync({
        taskId: 'task-6a-cancel-early',
        spec: { files: [testFile('取消.testbin')] },
        signal: preAborted.signal,
      }),
    'office_cancelled'
  );
  check('已取消的任务不再开始渲染', cancelledEarly && !groupExists('task-6a-cancel-early'));

  const midAbort = new AbortController();
  const midPromise = service.prepareBundleAsync({
    taskId: 'task-6a-cancel-mid',
    spec: {
      files: [
        // 2 MiB / 64 KiB = 32 块，每块 5ms：总时长 ~160ms，25ms 时取消必然在渲染中途。
        { format: 'testbin', name: '大文件.testbin', sizeBytes: 2 * 1024 * 1024, delayMs: 5 },
      ],
    },
    signal: midAbort.signal,
  });
  setTimeout(() => midAbort.abort(), 25);
  const cancelledMid = await expectCode(() => midPromise, 'office_cancelled');
  check('渲染中途取消 → office_cancelled', cancelledMid);
  check('取消后没有发布组', !groupExists('task-6a-cancel-mid'));
  check('取消后 staging 已清理', stagingDirs().length === 0);

  const timeout = await expectCode(
    () =>
      service.prepareBundleAsync({
        taskId: 'task-6a-timeout',
        spec: {
          files: [
            { format: 'testbin', name: '超时.testbin', sizeBytes: 1024 * 1024, delayMs: 5 },
          ],
        },
        timeoutMs: 10,
      }),
    'office_timeout'
  );
  check('转换超时 → office_timeout', timeout && !groupExists('task-6a-timeout'));
  check('超时后 staging 已清理', stagingDirs().length === 0);

  // 队列本身：排队超时 / 排队取消
  // 队列里的定时器是 unref 的（不拖住进程退出），这里用 ref 的 interval 保活，
  // 否则 Node 会在定时器触发前因为事件循环为空而直接退出。
  const keepAlive = setInterval(() => {}, 1000);
  const queue = conversionQueue.createConversionQueue({ max: 1 });
  const hold = await queue.acquire();
  const queuedTimeout = await expectCode(() => queue.acquire({ timeoutMs: 10 }), 'office_timeout');
  check('排队超过预算 → office_timeout', queuedTimeout);
  const queueAbort = new AbortController();
  const queuedAbort = queue.acquire({ signal: queueAbort.signal });
  queueAbort.abort();
  check('排队时取消 → office_cancelled', await expectCode(() => queuedAbort, 'office_cancelled'));
  hold();
  const afterRelease = await queue.acquire();
  check('释放后队列可继续工作', typeof afterRelease === 'function');
  afterRelease();
  clearInterval(keepAlive);

  // ================= E. 并发 =================
  console.log('\nE. 并发与赢家复用');
  const concurrent = await Promise.all(
    ['c1', 'c2', 'c3'].map(taskId =>
      service.prepareBundleAsync({
        taskId: `task-6a-${taskId}`,
        spec: {
          files: [{ format: 'testbin', name: `${taskId}.testbin`, sizeBytes: 2 * 1024 * 1024 }],
        },
      })
    )
  );
  check('3 个并发转换全部成功', concurrent.every(item => item && item.manifest.files.length === 1));
  check(
    '并发峰值不超过 2',
    service.conversionStats().peak <= spec.LIMITS.maxConcurrentConversions,
    String(service.conversionStats().peak)
  );

  const [sameA, sameB] = await Promise.all([
    service.prepareBundleAsync({
      taskId: 'task-6a-same',
      spec: { files: [{ format: 'md', name: '同一份.md', text: 'same\n' }] },
    }),
    service.prepareBundleAsync({
      taskId: 'task-6a-same',
      spec: { files: [{ format: 'md', name: '同一份.md', text: 'same\n' }] },
    }),
  ]);
  check('同任务并发重试都成功', Boolean(sameA && sameB));
  check(
    '同任务并发只有一个新发布，另一个复用',
    [sameA.reused, sameB.reused].filter(Boolean).length === 1
  );
  const sameManifest = service.manifestForTask('task-6a-same');
  check('同任务并发只产生一份文件', sameManifest && sameManifest.files.length === 1);

  // ================= F. 重启 / 旧数据 / 渲染器升级 =================
  console.log('\nF. 提交前重启与旧数据兼容');
  // 模拟崩溃留下的 staging：它不可见、不会被当成交付。
  const staleStaging = path.join(blobStore.ROOT_DIR, `${blobStore.STAGING_PREFIX}stale-test`);
  fs.mkdirSync(staleStaging, { recursive: true });
  fs.writeFileSync(path.join(staleStaging, '000.part'), 'half');
  check('崩溃残留 staging 不产生准备记录', blobStore.readPrepared(blobStore.groupKeyFor('task-6a-crash')) === null);
  check(
    '审计能看到残留 staging',
    blobStore.auditGroups().staging.some(item => item.name.includes('stale-test'))
  );
  fs.rmSync(staleStaging, { recursive: true, force: true });

  // 旧格式组（同步路径）仍可读、可下载。
  const legacy = service.prepareBundle({
    taskId: 'task-6a-legacy',
    spec: {
      files: [
        { format: 'txt', name: '旧文本.txt', text: '旧数据\n' },
        { format: 'csv', name: '旧表格.csv', columns: ['a'], rows: [['1']] },
      ],
    },
  });
  check('旧同步路径仍可准备', legacy.manifest.files.length === 2);
  const legacyRead = service.readBundle('task-6a-legacy');
  check('旧组可读回清单', Boolean(legacyRead && legacyRead.manifest.files.length === 2));
  const legacyFile = service.resolveFile(legacyRead.manifest, legacyRead.manifest.files[0].fileId);
  check('旧组文件可下载', legacyFile.bytes.length > 0);
  check(
    '旧组通过格式回读校验',
    (() => {
      try {
        service.verifyBundle(legacyRead.manifest);
        return true;
      } catch (_) {
        return false;
      }
    })()
  );

  // 渲染器版本升级：按旧版本写出的组，内容相同时复用旧字节。
  const upgradeSpec = {
    files: [{ format: 'md', name: '升级.md', text: '升级前的内容\n' }],
  };
  const upgradeNormalized = spec.normalizeSpec(upgradeSpec);
  const upgradeGroup = blobStore.groupKeyFor('task-6a-upgrade');
  const oldVersion = '0.9';
  const oldHash = spec.requestHashOf(upgradeNormalized.files, { rendererVersion: oldVersion });
  const writer = blobStore.createGroupWriter({
    groupKey: upgradeGroup,
    requestHash: oldHash,
    rendererVersion: oldVersion,
  });
  for (const file of upgradeNormalized.files) {
    const sink = writer.createSink({
      name: file.name,
      format: file.format,
      mime: spec.mimeFor(file.format),
      maxBytes: spec.LIMITS.maxFileBytes,
    });
    renderers.render(file, sink, null);
    sink.close();
  }
  writer.commit();
  const upgradeReuse = await service.prepareBundleAsync({
    taskId: 'task-6a-upgrade',
    spec: upgradeSpec,
  });
  check('渲染器版本升级后同内容复用旧字节', upgradeReuse.reused === true);
  check(
    '复用保留原清单的渲染器版本',
    upgradeReuse.manifest.rendererVersion === oldVersion,
    upgradeReuse.manifest.rendererVersion
  );

  // ================= G. outputPlan 契约 =================
  console.log('\nG. 输出计划契约');
  const validPlan = planModule.normalizeOutputPlan([
    { name: '会议纪要.md', format: 'md', sourceId: 'minutes' },
    { name: '行动项.csv', format: 'csv' },
  ]);
  check('计划规范化保留顺序与字段', validPlan[0].sourceId === 'minutes' && validPlan[1].sourceId === null);
  check(
    '空计划被拒绝',
    await expectCode(() => planModule.normalizeOutputPlan([]), 'office_output_plan_invalid')
  );
  check(
    '计划重名被拒绝',
    await expectCode(
      () =>
        planModule.normalizeOutputPlan([
          { name: 'A.md', format: 'md' },
          { name: 'a.MD', format: 'md' },
        ]),
      'office_output_plan_invalid'
    )
  );
  check(
    '计划里的 pdf 已知但默认关闭时拒绝',
    await expectCode(
      () => planModule.normalizeOutputPlan([{ name: 'A.pdf', format: 'pdf' }]),
      'office_format_unavailable'
    )
  );
  check(
    'xlsx 已知但开关关闭时计划不可生成',
    await expectCode(
      () => planModule.normalizeOutputPlan([{ name: 'A.xlsx', format: 'xlsx' }]),
      'office_format_unavailable'
    )
  );
  check(
    '计划里的扩展名错配被拒绝',
    await expectCode(
      () => planModule.normalizeOutputPlan([{ name: 'A.txt', format: 'md' }]),
      'office_spec_invalid'
    )
  );
  check(
    '计划里的非法 sourceId 被拒绝',
    await expectCode(
      () => planModule.normalizeOutputPlan([{ name: 'A.md', format: 'md', sourceId: '../x' }]),
      'office_output_plan_invalid'
    )
  );

  const matchFiles = [
    { name: '行动项.csv', format: 'csv' },
    { name: '会议纪要.md', format: 'md' },
  ];
  check(
    '计划与文件顺序无关、名称格式数量一一匹配',
    planModule.assertFilesMatchPlan(validPlan, matchFiles) === true
  );
  check(
    '漏项 → office_output_mismatch',
    await expectCode(
      () => planModule.assertFilesMatchPlan(validPlan, [matchFiles[1]]),
      'office_output_mismatch'
    )
  );
  check(
    '多项 → office_output_mismatch',
    await expectCode(
      () =>
        planModule.assertFilesMatchPlan(validPlan, [
          ...matchFiles,
          { name: '多出来的.txt', format: 'txt' },
        ]),
      'office_output_mismatch'
    )
  );
  check(
    '错格式 → office_output_mismatch',
    await expectCode(
      () =>
        planModule.assertFilesMatchPlan(validPlan, [
          { name: '会议纪要.md', format: 'txt' },
          { name: '行动项.csv', format: 'csv' },
        ]),
      'office_output_mismatch'
    )
  );

  // ---- 阶段 6A 验收 P2：重复匹配、大小写重复、数量不符、顺序变化 ----
  const singlePlan = planModule.normalizeOutputPlan([{ name: 'report.md', format: 'md' }]);
  const duplicateFiles = [
    { name: 'report.md', format: 'md' },
    { name: 'REPORT.md', format: 'md' },
  ];
  check(
    '计划 1 份、实际 2 份（大小写重复）→ 拒绝',
    await expectCode(
      () => planModule.assertFilesMatchPlan(singlePlan, duplicateFiles),
      'office_output_mismatch'
    )
  );
  check(
    '重复匹配记录 duplicates 与数量差',
    (() => {
      try {
        planModule.assertFilesMatchPlan(singlePlan, duplicateFiles);
        return false;
      } catch (error) {
        const details = error.details || {};
        return (
          Array.isArray(details.duplicates) &&
          details.duplicates.length === 1 &&
          details.duplicates[0] === 'REPORT.md' &&
          details.countMismatch &&
          details.countMismatch.planned === 1 &&
          details.countMismatch.actual === 2
        );
      }
    })()
  );
  const twoPlan = planModule.normalizeOutputPlan([
    { name: 'a.md', format: 'md' },
    { name: 'b.csv', format: 'csv' },
  ]);
  check(
    '数量一致但同一计划项匹配两次 → 拒绝',
    await expectCode(
      () =>
        planModule.assertFilesMatchPlan(twoPlan, [
          { name: 'a.md', format: 'md' },
          { name: 'A.MD', format: 'md' },
        ]),
      'office_output_mismatch'
    )
  );
  check(
    '实际数量少于计划 → 拒绝并给出 countMismatch',
    (() => {
      try {
        planModule.assertFilesMatchPlan(twoPlan, [{ name: 'a.md', format: 'md' }]);
        return false;
      } catch (error) {
        const details = error.details || {};
        return (
          details.countMismatch &&
          details.countMismatch.planned === 2 &&
          details.countMismatch.actual === 1 &&
          details.missing.length === 1
        );
      }
    })()
  );
  check(
    '实际数量多于计划 → 拒绝并给出 countMismatch',
    (() => {
      try {
        planModule.assertFilesMatchPlan(twoPlan, [
          { name: 'a.md', format: 'md' },
          { name: 'b.csv', format: 'csv' },
          { name: 'c.txt', format: 'txt' },
        ]);
        return false;
      } catch (error) {
        const details = error.details || {};
        return (
          details.countMismatch &&
          details.countMismatch.planned === 2 &&
          details.countMismatch.actual === 3 &&
          details.extra.length === 1
        );
      }
    })()
  );
  check(
    '顺序不同仍允许',
    planModule.assertFilesMatchPlan(twoPlan, [
      { name: 'b.csv', format: 'csv' },
      { name: 'a.md', format: 'md' },
    ]) === true
  );
  check(
    '历史无计划任务（[]）保持兼容',
    planModule.assertFilesMatchPlan([], [{ name: 'x.md', format: 'md' }]) === true
  );
  check(
    '历史无计划任务（null）保持兼容',
    planModule.assertFilesMatchPlan(null, [{ name: 'x.md', format: 'md' }]) === true
  );
  check(
    '清单匹配同样拒绝大小写重复',
    await expectCode(
      () => planModule.assertManifestMatchesPlan(singlePlan, duplicateFiles),
      'office_output_mismatch'
    )
  );

  // 工具层：计划不符时不得生成任何文件。
  const toolMismatch = await officeTool.definition.handler(
    { files: [{ format: 'md', name: '会议纪要.md', text: 'x\n' }] },
    { taskId: 'task-6a-tool-mismatch', outputPlan: validPlan }
  );
  check('工具层计划不符 → ok=false', toolMismatch.ok === false);
  check('工具层计划不符 → office_output_mismatch', toolMismatch.code === 'office_output_mismatch');
  check('工具层计划不符不产生文件组', !groupExists('task-6a-tool-mismatch'));

  const toolMatch = await officeTool.definition.handler(
    {
      files: [
        { format: 'md', name: '会议纪要.md', text: '# 纪要\n' },
        { format: 'csv', name: '行动项.csv', columns: ['事项'], rows: [['联调']] },
      ],
    },
    { taskId: 'task-6a-tool-match', outputPlan: validPlan }
  );
  check('工具层计划匹配 → ok=true', toolMatch.ok === true, JSON.stringify(toolMatch));
  const toolBundle = service.readBundle('task-6a-tool-match');
  check(
    '工具层计划匹配 → 清单与计划一致',
    Boolean(toolBundle) &&
      planModule.assertManifestMatchesPlan(validPlan, toolBundle.manifest.files) === true
  );

  // ================= H. HTTP：计划持久化与指纹兼容 =================
  console.log('\nH. 任务持久化与请求指纹');
  // 派发需要已配置模型；这里只配一个指向本地死端口的桩，任务创建后异步失败不影响断言。
  const added = apiConfigs.addModelProvider({
    name: 'Office 6A Stub',
    baseUrl: 'http://127.0.0.1:1/v1',
    apiKey: 'unused',
    models: [
      { id: 'office-6a-model', name: 'Office 6A Model', capabilities: { tools: true, vision: false } },
    ],
  });
  agentConfig.updateConfig('executor', {
    enabled: true,
    modelProfile: {
      providerId: added.provider.id,
      modelId: 'office-6a-model',
      temperature: 0.2,
      maxTokens: 256,
      timeoutMs: 5000,
    },
  });
  const credential = credentials.putCredential({
    botId: 'executor',
    providerId: added.provider.id,
    apiKey: 'stub-key',
  });
  agentConfig.setCredentialId('executor', credential.credentialId);

  const { app } = require(path.join(SERVER, 'index.js'));
  server = await new Promise(resolve => {
    const instance = app.listen(0, () => resolve(instance));
  });
  base = `http://127.0.0.1:${server.address().port}`;

  const createdSession = await post('/sessions', { title: 'office-6a-plan' });
  const sessionId = createdSession.json && createdSession.json.session ? createdSession.json.session.id : null;
  check('创建原会话', Boolean(sessionId));

  const planBody = officeBody(sessionId, 'office-6a-key-1', {
    outputPlan: [
      { name: '会议纪要.md', format: 'md' },
      { name: '行动项.csv', format: 'csv' },
    ],
  });
  const planTask = await post('/agent-tasks', planBody);
  check('带计划的任务创建 202', planTask.status === 202, planTask.text.slice(0, 300));
  const planTaskId = planTask.json && planTask.json.task ? planTask.json.task.taskId : null;
  check('任务持久化 outputPlan', Boolean(planTaskId) && Array.isArray(tasks.getTask(planTaskId).outputPlan));
  check(
    '持久化计划保留规范化名称与格式',
    Boolean(planTaskId) &&
      tasks.getTask(planTaskId).outputPlan[1].name === '行动项.csv' &&
      tasks.getTask(planTaskId).outputPlan[1].format === 'csv'
  );
  check(
    '指纹包含 outputPlan（与本地重算一致）',
    Boolean(planTaskId) &&
      tasks.getTask(planTaskId).requestFingerprint ===
        expectedFingerprint({
          parentSessionId: sessionId,
          goal: planBody.goal,
          context: planBody.context,
          parentUserText: planBody.parentUserText,
          outputPlan: planTask.json.task.outputPlan,
        })
  );

  const planRetry = await post('/agent-tasks', planBody);
  check('同键同计划重试复用原任务', planRetry.status === 202 && planRetry.json.task.taskId === planTaskId);

  const planConflict = await post(
    '/agent-tasks',
    officeBody(sessionId, 'office-6a-key-1', {
      outputPlan: [{ name: '只要一份.md', format: 'md' }],
    })
  );
  check('同键不同计划 → 409', planConflict.status === 409);
  check(
    '同键不同计划冲突码正确',
    planConflict.json && planConflict.json.code === 'office_idempotency_conflict'
  );

  // 旧请求（没有 outputPlan）：指纹必须与 5C 算法一致。
  const legacyBody = officeBody(sessionId, 'office-6a-legacy-key');
  const legacyTask = await post('/agent-tasks', legacyBody);
  check('旧请求（无计划）创建 202', legacyTask.status === 202, legacyTask.text.slice(0, 300));
  const legacyTaskId = legacyTask.json && legacyTask.json.task ? legacyTask.json.task.taskId : null;
  check(
    '旧请求指纹与 5C 算法逐字节一致',
    Boolean(legacyTaskId) &&
      tasks.getTask(legacyTaskId).requestFingerprint ===
        expectedFingerprint({
          parentSessionId: sessionId,
          goal: legacyBody.goal,
          context: legacyBody.context,
          parentUserText: legacyBody.parentUserText,
        })
  );
  check(
    '旧任务没有 outputPlan',
    Boolean(legacyTaskId) && tasks.getTask(legacyTaskId).outputPlan === null
  );
  const legacyRetry = await post('/agent-tasks', legacyBody);
  check('旧请求重试仍复用原任务', legacyRetry.status === 202 && legacyRetry.json.task.taskId === legacyTaskId);

  const legacyWithPlan = await post(
    '/agent-tasks',
    officeBody(sessionId, 'office-6a-legacy-key', {
      outputPlan: [{ name: '会议纪要.md', format: 'md' }],
    })
  );
  check('旧键补计划 → 409（不同业务输入）', legacyWithPlan.status === 409);

  const invalidPlan = await post(
    '/agent-tasks',
    officeBody(sessionId, 'office-6a-invalid-plan', { outputPlan: [] })
  );
  check('空计划 → 400', invalidPlan.status === 400);
  check(
    '空计划错误码正确',
    invalidPlan.json && invalidPlan.json.code === 'office_output_plan_invalid'
  );

  // 能力声明：只含正式格式，不含测试格式。
  const meta = await get('/');
  check('GET / 声明 officeFormats', Boolean(meta.json && Array.isArray(meta.json.capabilities.officeFormats)));
  check(
    'officeFormats = txt/md/csv',
    meta.json &&
      JSON.stringify(meta.json.capabilities.officeFormats) === JSON.stringify(['txt', 'md', 'csv'])
  );
  check(
    'officeFormats 不含测试格式',
    meta.json && !meta.json.capabilities.officeFormats.includes('testbin')
  );

  // ================= I. 测试格式隔离 =================
  console.log('\nI. 测试格式隔离');
  check('能力表排除 testbin', !spec.capabilityFormats().includes('testbin'));
  check('渲染器可用表排除 testbin', !renderers.availableFormats().includes('testbin'));
  check('测试进程里格式表仍含 testbin（仅用于本文件）', Boolean(spec.FORMATS.testbin));

  const childScript = `
    process.env.BLUEBIRD_OFFICE_TEST_FORMATS = process.env.CHILD_FLAG || '';
    process.env.NODE_ENV = process.env.CHILD_NODE_ENV || '';
    const spec = require(${JSON.stringify(path.join(SERVER, 'office/spec.js'))});
    const renderers = require(${JSON.stringify(path.join(SERVER, 'office/renderers/index.js'))});
    console.log(JSON.stringify({
      formats: Object.keys(spec.FORMATS),
      capability: spec.capabilityFormats(),
      available: renderers.availableFormats(),
    }));
  `;
  function childFormats(flag, nodeEnv) {
    const result = require('child_process').spawnSync(process.execPath, ['-e', childScript], {
      env: { ...process.env, CHILD_FLAG: flag, CHILD_NODE_ENV: nodeEnv },
      encoding: 'utf8',
    });
    return JSON.parse(result.stdout.trim().split('\n').pop());
  }
  const noFlag = childFormats('', '');
  check('无开关时格式表没有 testbin', !noFlag.formats.includes('testbin'));
  check('无开关时能力表只有三种', JSON.stringify(noFlag.capability) === JSON.stringify(['txt', 'md', 'csv']));
  const prodFlag = childFormats('1', 'production');
  check('production 下即使带开关也没有 testbin', !prodFlag.formats.includes('testbin'));
  const testFlag = childFormats('1', 'test');
  check('测试口径下格式表可含 testbin', testFlag.formats.includes('testbin'));
  check('测试口径下能力表仍排除 testbin', !testFlag.capability.includes('testbin'));

  // ---- 收尾 ----
  try {
    if (server && typeof server.closeAllConnections === 'function') server.closeAllConnections();
    if (server) await new Promise(resolve => server.close(resolve));
  } catch (_) {
    /* ignore */
  }
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setTimeout(resolve, 120));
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
  console.error('office 6a runner error:', error);
  process.exit(1);
});
