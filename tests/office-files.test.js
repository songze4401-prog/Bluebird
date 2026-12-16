/* global require, process, Buffer */
/**
 * 阶段 5A：办公文件生成底座回归（规格 / 三种渲染器 / 文件存储 / 清单 / 备份恢复）。
 *
 * 这一轮**不测**工具注册、聊天派发、HTTP 路由与客户端（5B/5C）。这里只证明
 * 5A 的验收条件：
 *   - 同格式多文件可以完整生成、读回、备份、恢复；
 *   - 任一写入失败整组不可见（不存在「半个文件组」）；
 *   - 清单是唯一权威描述，且不把内部键（blobKey/路径/哈希）泄露给 DTO；
 *   - 备份 fail-closed：清单点名的二进制缺一个，备份就不许报成功。
 *
 * 隔离纪律：BLUEBIRD_DATA_DIR 在 require server/ 之前指向临时目录；
 * 备份写到另一个临时目录（不与数据目录同根），测试结束整体删除。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('node:assert');
const { describe, test, before, after } = require('node:test');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-office-'));
process.env.BLUEBIRD_DATA_DIR = TMP;
process.env.DEEPSEEK_API_KEY = '';
process.env.BLUEBIRD_MONITORING = '0';

const spec = require('../server/office/spec');
const renderers = require('../server/office/renderers');
const csvRenderer = require('../server/office/renderers/csv');
const blobStore = require('../server/office/blob-store');
const manifestModule = require('../server/office/manifest');
const service = require('../server/office/service');
const backup = require('../server/backup');
const artifactStore = require('../server/agents/artifact-store');

const OFFICE_ROOT = path.join(TMP, 'agents', 'office-files');

let BACKUP_ROOT = '';

before(() => {
  BACKUP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-office-backup-'));
});

after(() => {
  for (const dir of [TMP, BACKUP_ROOT]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch (_) {
      /* 清理失败不影响结论 */
    }
  }
});

function mdFile(name = '会议纪要.md', text = '# 会议纪要\n确认周五交付。') {
  return { format: 'md', name, text };
}

function csvFile(name = '行动项.csv') {
  return {
    format: 'csv',
    name,
    columns: ['事项', '负责人'],
    rows: [['交付', '小王']],
  };
}

/** 验收矩阵的「正常路径」：两份 CSV + 一份中文纪要，同格式多文件。 */
function happyFiles() {
  return [
    mdFile('会议纪要.md', '# 会议纪要\n确认周五交付。'),
    csvFile('行动项.csv'),
    {
      format: 'csv',
      name: '风险.csv',
      columns: ['风险', '等级'],
      rows: [['排期紧', 2], ['依赖外部', '高']],
    },
  ];
}

function renderToBuffer(file) {
  const chunks = [];
  const sink = {
    write(buffer) {
      chunks.push(Buffer.from(buffer));
    },
  };
  renderers.render(file, sink, null);
  return Buffer.concat(chunks);
}

function bundleDirs() {
  try {
    return fs
      .readdirSync(OFFICE_ROOT, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name.startsWith('grp_'))
      .map(entry => entry.name);
  } catch (_) {
    return [];
  }
}

function stagingDirs() {
  try {
    return fs
      .readdirSync(OFFICE_ROOT, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name.startsWith('.staging.tmp-'))
      .map(entry => entry.name);
  } catch (_) {
    return [];
  }
}

// ---------------------------------------------------------------- 规格

describe('规格：白名单、文件名与限额', () => {
  test('md + csv 规范化后指纹稳定（与键序无关）', () => {
    const a = spec.normalizeSpec({
      files: [
        { format: 'md', name: '会议纪要.md', text: '# 标题' },
        { format: 'csv', name: '行动项.csv', columns: ['事项'], rows: [['交付']] },
      ],
    });
    // 同一份内容、不同的书写顺序与大小写格式名
    const b = spec.normalizeSpec({
      files: [
        { name: '行动项.csv', format: 'CSV', rows: [['交付']], columns: ['事项'] },
        { text: '# 标题', format: 'md', name: '会议纪要.md' },
      ],
    });
    assert.equal(a.files.length, 2);
    assert.equal(a.files[0].format, 'md');
    assert.equal(a.requestHash, spec.requestHashOf(a.files));
    // 顺序不同 → 指纹不同（文件顺序本身就是交付内容的一部分）
    assert.notEqual(a.requestHash, b.requestHash);
    // 同一顺序重复规范化 → 同一指纹
    assert.equal(spec.normalizeSpec({ files: a.files }).requestHash, a.requestHash);
    assert.match(a.requestHash, /^[0-9a-f]{64}$/);

    // 模型多塞的字段一律被丢弃：工具不接受磁盘路径 / 远程地址 / 任何执行参数。
    const injected = spec.normalizeSpec({
      files: [
        {
          format: 'md',
          name: 'a.md',
          text: 'x',
          path: '/etc/passwd',
          url: 'http://example.com/x',
          command: 'rm -rf /',
        },
      ],
    });
    assert.deepEqual(Object.keys(injected.files[0]).sort(), ['format', 'name', 'text']);
  });

  test('格式白名单：docx/xlsx/pdf 已知但默认关闭；pptx 仍不支持', () => {
    // 阶段 6B/6C2：docx 与 xlsx 已登记，但各自开关未开启时不能新建。
    assert.throws(
      () => spec.normalizeSpec({ files: [{ format: 'docx', name: '报告.docx', document: { version: 1, blocks: [] } }] }),
      error => error.code === 'office_format_unavailable',
      'docx 默认关闭时必须被拒绝'
    );
    assert.throws(
      () => spec.normalizeSpec({
        files: [{
          format: 'xlsx',
          name: '台账.xlsx',
          workbook: { version: 1, sheets: [{ name: '表1', columns: [{ key: 'c', title: '值', type: 'number' }], rows: [[1]] }] },
        }],
      }),
      error => error.code === 'office_format_unavailable',
      'xlsx 默认关闭时必须被拒绝'
    );
    assert.throws(
      () => spec.normalizeSpec({ files: [{ format: 'pdf', name: '报告.pdf', text: 'x' }] }),
      error => error.code === 'office_format_unavailable',
      'pdf 默认关闭时必须被拒绝'
    );
    assert.throws(
      () => spec.normalizeSpec({ files: [{ format: 'pptx', name: '报告.pptx', text: 'x' }] }),
      error => error.code === 'office_format_unsupported',
      'pptx 必须被拒绝'
    );
  });

  test('文件名拒绝路径片段、控制字符、保留名、点开头、扩展名不符', () => {
    const cases = [
      ['../逃逸.md', 'md'],
      ['目录/文件.md', 'md'],
      ['目录\\文件.md', 'md'],
      ['CON.md', 'md'],
      ['lpt1.md', 'md'],
      ['.隐藏.md', 'md'],
      ['纪要.txt', 'md'],
      ['纪要.md.', 'md'],
      ['a\u0000b.md', 'md'],
      ['', 'md'],
    ];
    for (const [name, format] of cases) {
      assert.throws(
        () => spec.normalizeSpec({ files: [{ format, name, text: 'x' }] }),
        error => error.code === 'office_spec_invalid',
        `${JSON.stringify(name)} 必须被拒绝`
      );
    }
    // 首尾空格是被 trim 掉的（不是拒绝）：用户看到的文件名与规范化结果一致。
    const trimmed = spec.normalizeSpec({
      files: [{ format: 'md', name: '  纪要.md  ', text: 'x' }],
    });
    assert.equal(trimmed.files[0].name, '纪要.md');
  });

  test('组内重名按大小写不敏感拒绝', () => {
    assert.throws(
      () =>
        spec.normalizeSpec({
          files: [
            { format: 'md', name: 'Report.md', text: 'a' },
            { format: 'md', name: 'report.MD', text: 'b' },
          ],
        }),
      error => error.code === 'office_spec_invalid'
    );
  });

  test('文件数、CSV 行列与空内容按限额拒绝', () => {
    const six = Array.from({ length: 6 }, (_, index) => ({
      format: 'md',
      name: `文件${index}.md`,
      text: 'x',
    }));
    assert.throws(
      () => spec.normalizeSpec({ files: six }),
      error => error.code === 'office_spec_limit_exceeded'
    );

    assert.throws(
      () =>
        spec.normalizeSpec({
          files: [
            {
              format: 'csv',
              name: '大表.csv',
              columns: ['a'],
              rows: Array.from({ length: spec.LIMITS.csvMaxRows + 1 }, () => ['x']),
            },
          ],
        }),
      error => error.code === 'office_spec_limit_exceeded'
    );

    assert.throws(
      () =>
        spec.normalizeSpec({
          files: [
            {
              format: 'csv',
              name: '宽表.csv',
              columns: Array.from({ length: spec.LIMITS.csvMaxColumns + 1 }, (_, i) => `c${i}`),
              rows: [],
            },
          ],
        }),
      error => error.code === 'office_spec_limit_exceeded'
    );

    assert.throws(
      () => spec.normalizeSpec({ files: [{ format: 'md', name: '空.md', text: '' }] }),
      error => error.code === 'office_spec_invalid'
    );
  });

  test('表格行列不一致与非有限数值被拒绝', () => {
    assert.throws(
      () =>
        spec.normalizeSpec({
          files: [
            { format: 'csv', name: 'a.csv', columns: ['x', 'y'], rows: [['only-one']] },
          ],
        }),
      error => error.code === 'office_spec_invalid'
    );
    assert.throws(
      () =>
        spec.normalizeSpec({
          files: [{ format: 'csv', name: 'a.csv', columns: ['x'], rows: [[Infinity]] }],
        }),
      error => error.code === 'office_spec_invalid'
    );
  });
});

// ---------------------------------------------------------------- 渲染器

describe('渲染器：txt / md / csv', () => {
  test('txt 去 BOM、CRLF 归一为 LF、中文与表情按 UTF-8 写出', () => {
    const buffer = renderToBuffer({
      format: 'txt',
      name: 'a.txt',
      text: '\uFEFF第一行\r\n第二行 🙂\r第三行',
    });
    assert.equal(buffer.toString('utf8'), '第一行\n第二行 🙂\n第三行');
    assert.notEqual(buffer[0], 0xef, '文本文件不应带 BOM');
  });

  test('csv 输出 BOM + CRLF，按 RFC 4180 转义', () => {
    const buffer = renderToBuffer({
      format: 'csv',
      name: 'a.csv',
      columns: ['名称', '备注'],
      rows: [['含,逗号', '含"引号'], ['含\n换行', '普通']],
    });
    assert.deepEqual([...buffer.subarray(0, 3)], [0xef, 0xbb, 0xbf], '必须有 UTF-8 BOM');
    const text = buffer.subarray(3).toString('utf8');
    assert.equal(
      text,
      '名称,备注\r\n"含,逗号","含""引号"\r\n"含\n换行",普通\r\n'
    );
  });

  test('csv 保留数值类型、空单元格为空、公式前缀按纯文本输出', () => {
    const line = csvRenderer
      .encodeRow([-12.5, 0, null, '=SUM(A1:A2)', '+1', '@cmd', '-3+1', 'true'])
      .toString('utf8');
    assert.equal(
      line,
      "-12.5,0,,'=SUM(A1:A2),'+1,'@cmd,'-3+1,true\r\n"
    );
  });

  test('取消信号在渲染中途生效', () => {
    const controller = new AbortController();
    controller.abort();
    const sink = renderers.createCountingSink();
    assert.throws(
      () => renderers.render(mdFile(), sink, controller.signal),
      error => error.code === 'office_cancelled'
    );
    assert.equal(sink.bytes, 0, '取消后不应写出任何字节');
  });

  test('写入中的字节预算由 sink 强制（渲染前检查之外的闸门）', () => {
    const groupKey = blobStore.groupKeyFor('task-budget-sink');
    const writer = blobStore.createGroupWriter({
      groupKey,
      requestHash: 'a'.repeat(64),
    });
    const sink = writer.createSink({ name: 'a.txt', format: 'txt', mime: 'text/plain', maxBytes: 4 });
    assert.throws(() => sink.write(Buffer.from('12345', 'utf8')), error => {
      assert.equal(error.code, 'office_limit_exceeded');
      assert.equal(error.status, 413);
      return true;
    });
    writer.abort();
    assert.ok(!fs.existsSync(blobStore.groupDir(groupKey)), '超限后整组不可见');
  });
});

// ---------------------------------------------------------------- 文件存储

describe('文件存储：整组原子发布与读回校验', () => {
  test('整组发布后可按清单读回，fileId 与内容哈希确定', () => {
    const taskId = 'task-blob-basic';
    const result = service.prepareBundle({
      taskId,
      spec: { files: [mdFile(), csvFile()] },
    });
    assert.equal(result.reused, false);
    assert.equal(result.manifest.files.length, 2);
    assert.match(result.groupKey, /^grp_[0-9a-f]{32}$/);

    const groupDir = blobStore.groupDir(result.groupKey);
    assert.ok(fs.existsSync(path.join(groupDir, 'prepared.json')));
    for (const file of result.manifest.files) {
      const abs = path.join(OFFICE_ROOT, file.blobKey);
      assert.ok(fs.existsSync(abs), `${file.name} 应已落盘`);
      assert.equal(fs.statSync(abs).size, file.sizeBytes);
      const bytes = blobStore.readBlob(file.blobKey, {
        sha256: file.sha256,
        sizeBytes: file.sizeBytes,
      });
      assert.equal(blobStore.sha256Hex(bytes), file.sha256);
    }

    // 同一任务同一内容重复准备：不重新渲染，复用同一组 fileId
    const again = service.prepareBundle({ taskId, spec: { files: [mdFile(), csvFile()] } });
    assert.equal(again.reused, true);
    assert.deepEqual(
      again.manifest.files.map(file => file.fileId),
      result.manifest.files.map(file => file.fileId)
    );
  });

  test('任一文件写入失败时整组不可见（不留半组）', () => {
    const before = bundleDirs().length;
    const beforeStaging = stagingDirs().length;
    const taskId = 'task-blob-partial';

    // 让第 4 次取消检查生效：measure 每文件 1 次（2 次）→ 写入第 1 个文件 1 次（3 次）
    // → 写入第 2 个文件时（4 次）中止，此时第 1 个文件已经写进 staging。
    let checks = 0;
    const signal = {
      get aborted() {
        checks += 1;
        return checks >= 4;
      },
    };

    assert.throws(
      () => service.prepareBundle({ taskId, spec: { files: [mdFile(), csvFile()] }, signal }),
      error => error.code === 'office_cancelled'
    );

    assert.equal(bundleDirs().length, before, '不应留下任何已发布文件组');
    assert.equal(stagingDirs().length, beforeStaging, '不应留下 staging 目录');
    assert.ok(!fs.existsSync(blobStore.groupDir(blobStore.groupKeyFor(taskId))));
  });

  test('并发发布：同请求复用，不同内容冲突', () => {
    const taskId = 'task-blob-concurrent';
    const normalized = spec.normalizeSpec({ files: [mdFile()] });
    const groupKey = blobStore.groupKeyFor(taskId);

    const writerA = blobStore.createGroupWriter({
      groupKey,
      requestHash: normalized.requestHash,
    });
    const sinkA = writerA.createSink({ name: '会议纪要.md', format: 'md', mime: spec.mimeFor('md') });
    renderers.render(normalized.files[0], sinkA, null);
    const first = writerA.commit();
    assert.equal(first.reused, false);

    // 第二个写入器在 A 发布之后才提交 → 目录已存在 → 哈希相同则复用
    const writerB = blobStore.createGroupWriter({
      groupKey,
      requestHash: normalized.requestHash,
    });
    const sinkB = writerB.createSink({ name: '会议纪要.md', format: 'md', mime: spec.mimeFor('md') });
    renderers.render(normalized.files[0], sinkB, null);
    const second = writerB.commit();
    assert.equal(second.reused, true);
    assert.deepEqual(
      second.prepared.files.map(file => file.fileId),
      first.prepared.files.map(file => file.fileId)
    );

    // 同键不同内容 → 409 冲突，且不覆盖原件
    const writerC = blobStore.createGroupWriter({
      groupKey,
      requestHash: 'b'.repeat(64),
    });
    const sinkC = writerC.createSink({ name: '会议纪要.md', format: 'md', mime: spec.mimeFor('md') });
    sinkC.write(Buffer.from('另一份内容', 'utf8'));
    assert.throws(() => writerC.commit(), error => {
      assert.equal(error.code, 'office_request_conflict');
      assert.equal(error.status, 409);
      return true;
    });
    const kept = blobStore.readPrepared(groupKey);
    assert.equal(kept.requestHash, normalized.requestHash, '原件必须保留');
  });

  test('损坏的字节被读回时拒绝（长度或哈希不符）', () => {
    const result = service.prepareBundle({
      taskId: 'task-blob-corrupt',
      spec: { files: [mdFile('损坏检测.md', 'abcdef')] },
    });
    const file = result.manifest.files[0];
    const abs = path.join(OFFICE_ROOT, file.blobKey);
    fs.writeFileSync(abs, 'abcdXf', 'utf8');
    assert.throws(
      () => blobStore.readBlob(file.blobKey, { sha256: file.sha256, sizeBytes: file.sizeBytes }),
      error => error.code === 'office_blob_corrupted'
    );
  });

  test('非法 blobKey 不能越出存储目录', () => {
    for (const key of ['../../etc/passwd', 'grp_00000000000000000000000000000000/../x.bin', '', null]) {
      assert.throws(
        () => blobStore.readBlob(key),
        error => error.code === 'office_blob_key_invalid',
        `${String(key)} 必须被拒绝`
      );
    }
  });

  test('审计只读：统计未引用文件组与残留 staging，不删除任何东西', () => {
    const result = service.prepareBundle({
      taskId: 'task-blob-audit',
      spec: { files: [mdFile('审计.md', '内容')] },
    });
    const referenced = result.manifest.files.map(file => file.blobKey);
    const audit = service.audit({ referencedBlobKeys: referenced });
    assert.ok(audit.groups >= 1);
    assert.ok(audit.bytes > 0);
    assert.ok(
      !audit.unreferenced.some(item => item.groupKey === result.groupKey),
      '被引用的组不应出现在未引用清单里'
    );

    // 造一个残留 staging 目录，审计只报告不清理
    const leftover = path.join(OFFICE_ROOT, '.staging.tmp-999-0-dead');
    fs.mkdirSync(leftover, { recursive: true });
    fs.writeFileSync(path.join(leftover, '000.part'), 'x');
    const after = service.audit({ referencedBlobKeys: referenced });
    assert.ok(after.staging.some(item => item.name === '.staging.tmp-999-0-dead'));
    assert.ok(after.stagingBytes > 0);
    assert.ok(fs.existsSync(leftover), '审计不得删除残留目录');
    fs.rmSync(leftover, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------- 清单

describe('清单 schema 与对外 DTO', () => {
  test('清单拒绝缺字段、跨组混装与 MIME 不符', () => {
    const result = service.prepareBundle({
      taskId: 'task-manifest',
      spec: { files: [mdFile(), csvFile()] },
    });
    const good = result.manifest;

    assert.throws(
      () => manifestModule.validateManifest({ ...good, schemaVersion: 2 }),
      error => error.code === 'office_manifest_invalid'
    );
    assert.throws(
      () => manifestModule.validateManifest({ ...good, files: [] }),
      error => error.code === 'office_manifest_invalid'
    );
    assert.throws(
      () =>
        manifestModule.validateManifest({
          ...good,
          files: [{ ...good.files[0], mime: 'text/csv' }],
        }),
      error => error.code === 'office_manifest_invalid'
    );
    assert.throws(
      () =>
        manifestModule.validateManifest({
          ...good,
          files: [
            good.files[0],
            {
              ...good.files[1],
              blobKey: `grp_${'f'.repeat(32)}/${good.files[1].fileId}.bin`,
            },
          ],
        }),
      error => error.code === 'office_manifest_invalid'
    );
    assert.throws(
      () =>
        manifestModule.validateManifest({
          ...good,
          files: [{ ...good.files[0], blobKey: '../../x.bin' }],
        }),
      error => error.code === 'office_manifest_invalid'
    );
  });

  test('对外 DTO 只给安全字段，不泄露 blobKey / 哈希 / 路径', () => {
    const result = service.prepareBundle({
      taskId: 'task-manifest-dto',
      spec: { files: [mdFile(), csvFile()] },
    });
    const dto = service.summarize(result.manifest);
    const serialized = JSON.stringify(dto);
    assert.ok(!serialized.includes('blobKey'));
    assert.ok(!serialized.includes('sha256'));
    assert.ok(!serialized.includes('office-files'));
    assert.deepEqual(Object.keys(dto.files[0]).sort(), [
      'fileId',
      'format',
      'mime',
      'name',
      'previewable',
      'sizeBytes',
    ]);
    assert.equal(dto.files[0].previewable, true);
  });

  test('resolveFile 按 fileId 取字节，未知 id 报 not found', () => {
    const result = service.prepareBundle({
      taskId: 'task-manifest-resolve',
      spec: { files: [mdFile('取回.md', 'hello 交付')] },
    });
    const fileId = result.manifest.files[0].fileId;
    const file = service.resolveFile(result.manifest, fileId);
    assert.equal(file.bytes.toString('utf8'), 'hello 交付');
    assert.equal(file.name, '取回.md');
    assert.throws(
      () => service.resolveFile(result.manifest, 'of_000000000000000000000000'),
      error => error.code === 'office_file_not_found'
    );
  });

  test('同任务不同内容返回冲突，不复用也不覆盖', () => {
    const taskId = 'task-manifest-conflict';
    service.prepareBundle({ taskId, spec: { files: [mdFile('版本.md', '第一版')] } });
    assert.throws(
      () => service.prepareBundle({ taskId, spec: { files: [mdFile('版本.md', '第二版')] } }),
      error => error.code === 'office_request_conflict'
    );
    const reused = service.prepareBundle({
      taskId,
      spec: { files: [mdFile('版本.md', '第一版')] },
    });
    assert.equal(reused.reused, true);
  });
});

// ---------------------------------------------------------------- 备份 / 恢复

describe('备份与恢复：清单 + 产物 + 二进制一起走', () => {
  test('备份通过校验，快照与恢复目录都能读回交付文件', () => {
    const taskId = 'task-backup-happy';
    // 同格式多文件（两份 CSV）+ 一份中文纪要：验收矩阵的「正常路径」。
    const bundle = service.prepareBundle({
      taskId,
      spec: { files: happyFiles() },
    });
    assert.equal(bundle.manifest.files.length, 3);
    // 走真实产物协议：清单作为 office.bundle.v1 存进产物库（5B 由 runtime 合并，
    // 这里提前用它证明「清单 + 产物记录 + 二进制」三者一起备份/恢复）。
    const artifact = artifactStore.persist({
      kind: manifestModule.KIND,
      content: bundle.manifest,
      taskId,
    });
    artifactStore.confirmRefs(
      [{ kind: artifact.kind, id: artifact.id, version: artifact.version }],
      { taskId }
    );

    const created = backup.createBackup({ dataDir: TMP, outRoot: BACKUP_ROOT });
    assert.equal(created.ok, true, JSON.stringify(created.error));
    assert.equal(created.officeBundles.checked, 1);
    assert.equal(created.officeBundles.files, 3);
    assert.ok(created.officeBundles.bytes > 0);

    const verified = backup.verifySnapshot(created.snapshotDir);
    assert.equal(verified.ok, true, JSON.stringify(verified.problems));
    assert.equal(verified.office.files, 3);

    const restoreDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-office-restore-'));
    try {
      const restored = backup.restoreSnapshot(created.snapshotDir, restoreDir);
      assert.equal(restored.ok, true, JSON.stringify(restored.problems));
      for (const file of bundle.manifest.files) {
        const abs = path.join(restoreDir, 'agents', 'office-files', file.blobKey);
        assert.ok(fs.existsSync(abs), `${file.name} 应随快照一起恢复`);
        assert.equal(
          blobStore.sha256Hex(fs.readFileSync(abs)),
          file.sha256,
          '恢复后的字节必须与清单哈希一致'
        );
      }
      assert.ok(
        fs.existsSync(path.join(restoreDir, 'agents', 'artifact-contents', `${artifact.id}.json`)),
        '清单正文必须一起恢复'
      );
    } finally {
      fs.rmSync(restoreDir, { recursive: true, force: true });
    }
  });

  test('快照缺一个交付文件时校验失败（office_blob_missing）', () => {
    const created = backup.createBackup({ dataDir: TMP, outRoot: BACKUP_ROOT });
    assert.equal(created.ok, true, JSON.stringify(created.error));

    const tampered = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-office-tamper-'));
    try {
      fs.cpSync(created.snapshotDir, tampered, { recursive: true });
      const bundle = service.prepareBundle({
        taskId: 'task-backup-happy',
        spec: { files: happyFiles() },
      });
      const victim = path.join(tampered, 'agents', 'office-files', bundle.manifest.files[0].blobKey);
      assert.ok(fs.existsSync(victim));
      fs.rmSync(victim);

      const verified = backup.verifySnapshot(tampered);
      assert.equal(verified.ok, false);
      assert.ok(
        verified.problems.some(problem => problem.code === 'office_blob_missing'),
        JSON.stringify(verified.problems)
      );
    } finally {
      fs.rmSync(tampered, { recursive: true, force: true });
    }
  });

  test('staging 临时目录不进快照，并在结果里报告为跳过', () => {
    const leftover = path.join(OFFICE_ROOT, '.staging.tmp-4242-1-beef');
    fs.mkdirSync(leftover, { recursive: true });
    fs.writeFileSync(path.join(leftover, '000.part'), 'half written');

    try {
      const created = backup.createBackup({ dataDir: TMP, outRoot: BACKUP_ROOT });
      assert.equal(created.ok, true, JSON.stringify(created.error));
      assert.ok(
        created.skipped.some(rel => rel.includes('.staging.tmp-4242-1-beef')),
        'staging 目录必须出现在 skipped 里'
      );
      const inSnapshot = path.join(
        created.snapshotDir,
        'agents',
        'office-files',
        '.staging.tmp-4242-1-beef'
      );
      assert.ok(!fs.existsSync(inSnapshot), 'staging 目录不得进入快照');
    } finally {
      fs.rmSync(leftover, { recursive: true, force: true });
    }
  });

  test('数据目录里缺交付文件时备份直接失败，不产出「看起来完整」的快照', () => {
    const taskId = 'task-backup-broken';
    const bundle = service.prepareBundle({
      taskId,
      spec: { files: [mdFile('会坏的.md', '内容会被删掉')] },
    });
    const artifact = artifactStore.persist({
      kind: manifestModule.KIND,
      content: bundle.manifest,
      taskId,
    });
    artifactStore.confirmRefs(
      [{ kind: artifact.kind, id: artifact.id, version: artifact.version }],
      { taskId }
    );

    const victim = path.join(OFFICE_ROOT, bundle.manifest.files[0].blobKey);
    const saved = fs.readFileSync(victim);
    fs.rmSync(victim);

    try {
      const created = backup.createBackup({ dataDir: TMP, outRoot: BACKUP_ROOT });
      assert.equal(created.ok, false);
      assert.equal(created.error.code, 'office_bundle_incomplete');
      assert.ok(
        String(created.snapshotDir).endsWith('.incomplete'),
        '失败快照必须标记为 incomplete'
      );
    } finally {
      fs.writeFileSync(victim, saved);
      // 收尾：把这条产物标记为作废，避免影响同文件内的其它用例
      artifactStore.markStatus(artifact.id, 'invalidated', { reason: 'test_cleanup' });
    }
  });
});

// ---------------------------------------------------------------- 正文完整性（P1 修复）
//
// 架构验收指出的 P1：清单正文错配时备份仍可能成功。根因是旧实现只校验了
// 「正文可解析 + 清单 schema」，没有把正文与索引记录对上（id/kind/artifactVersion/
// contentHash），也没有重算正文实际哈希；索引结构损坏还会被当成空索引。
// 下面五条用例逐条钉住修复后的语义。

describe('正文完整性：索引 ↔ 正文 ↔ 二进制', () => {
  function contentPathOf(dataDir, artifactId) {
    return path.join(dataDir, 'agents', 'artifact-contents', `${artifactId}.json`);
  }

  function cloneDataDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-office-clone-'));
    fs.cpSync(TMP, dir, { recursive: true });
    return dir;
  }

  function persistBundle(taskId, name, text) {
    const bundle = service.prepareBundle({
      taskId,
      spec: { files: [mdFile(name, text)] },
    });
    const artifact = artifactStore.persist({
      kind: manifestModule.KIND,
      content: bundle.manifest,
      taskId,
    });
    artifactStore.confirmRefs(
      [{ kind: artifact.kind, id: artifact.id, version: artifact.version }],
      { taskId }
    );
    return { bundle, artifact };
  }

  test('两个任务的清单正文相互错配时校验失败（id 对不上）', () => {
    const a = persistBundle('task-mispair-a', '甲.md', '甲的内容');
    const b = persistBundle('task-mispair-b', '乙.md', '乙的内容');

    const clone = cloneDataDir();
    try {
      // 把 B 的正文覆盖到 A 的 id 上：索引 A 指向的正文里 id 是 B
      fs.copyFileSync(contentPathOf(clone, b.artifact.id), contentPathOf(clone, a.artifact.id));

      const check = backup.verifyOfficeBundles(clone);
      const problem = check.problems.find(item => item.artifactId === a.artifact.id);
      assert.ok(problem, JSON.stringify(check.problems));
      assert.equal(problem.code, 'office_content_mismatch');
      assert.ok(problem.fields.includes('id'), JSON.stringify(problem.fields));

      // 备份侧同一结论：整轮失败，且细分原因指向正文错配
      const created = backup.createBackup({ dataDir: clone, outRoot: BACKUP_ROOT });
      assert.equal(created.ok, false);
      assert.equal(created.error.code, 'office_bundle_incomplete');
      assert.equal(created.error.reason, 'office_content_mismatch');
    } finally {
      fs.rmSync(clone, { recursive: true, force: true });
    }
  });

  test('清单内容变化但索引哈希未更新时校验失败（重算哈希）', () => {
    const target = persistBundle('task-hash-stale', '会变的.md', '原始内容');
    const clone = cloneDataDir();
    try {
      const file = contentPathOf(clone, target.artifact.id);
      const record = JSON.parse(fs.readFileSync(file, 'utf8'));
      // 只改正文内容，不动 contentHash：索引记录看起来仍然"自洽"
      record.content = { ...record.content, createdAt: '2000-01-01T00:00:00.000Z' };
      fs.writeFileSync(file, JSON.stringify(record));

      const check = backup.verifyOfficeBundles(clone);
      const problem = check.problems.find(item => item.artifactId === target.artifact.id);
      assert.ok(problem, JSON.stringify(check.problems));
      assert.equal(problem.code, 'office_content_mismatch');
      assert.ok(problem.fields.includes('contentHash'));
      assert.equal(problem.expectedHash, target.artifact.contentHash);
      assert.notEqual(problem.actualHash, problem.expectedHash);

      const created = backup.createBackup({ dataDir: clone, outRoot: BACKUP_ROOT });
      assert.equal(created.ok, false);
      assert.equal(created.error.reason, 'office_content_mismatch');
    } finally {
      fs.rmSync(clone, { recursive: true, force: true });
    }
  });

  test('产物索引存在但结构无效时不允许按空索引处理', () => {
    const clone = cloneDataDir();
    const storeFile = path.join(clone, 'agents', 'agent-artifacts.json');
    try {
      fs.mkdirSync(path.dirname(storeFile), { recursive: true });
      // 结构损坏：artifacts 是数组
      fs.writeFileSync(storeFile, JSON.stringify({ version: 2, artifacts: [] }));
      const index = backup.readArtifactIndex(clone);
      assert.equal(index.ok, false);
      assert.equal(index.reason, 'invalid_shape');
      assert.equal(index.artifacts, null);

      const check = backup.verifyOfficeBundles(clone);
      assert.equal(check.checked, 0);
      assert.ok(check.problems.some(item => item.code === 'office_store_invalid'));

      const created = backup.createBackup({ dataDir: clone, outRoot: BACKUP_ROOT });
      assert.equal(created.ok, false);
      assert.equal(created.error.code, 'office_bundle_incomplete');
      assert.equal(created.error.reason, 'office_store_invalid');

      // 无法解析同样是损坏，不是空索引。这里备份会在更早的「逐文件 JSON 校验」
      // 就被拦住（invalid_data_file:invalid_json），也是 fail-closed；办公组校验
      // 自身同样必须报 office_store_invalid。
      fs.writeFileSync(storeFile, '{ not json');
      const broken = backup.readArtifactIndex(clone);
      assert.equal(broken.ok, false);
      assert.equal(broken.reason, 'unreadable');
      const brokenCheck = backup.verifyOfficeBundles(clone);
      assert.ok(brokenCheck.problems.some(item => item.code === 'office_store_invalid'));
      const createdBroken = backup.createBackup({ dataDir: clone, outRoot: BACKUP_ROOT });
      assert.equal(createdBroken.ok, false);
    } finally {
      fs.rmSync(clone, { recursive: true, force: true });
    }
  });

  test('校验只读指定目录：快照被篡改时生产目录的结论不受影响', () => {
    // 自建一份办公产物，不依赖同文件内其它用例的执行顺序。
    const own = persistBundle('task-scope-prod', '生产目录.md', '生产目录里的内容');

    const created = backup.createBackup({ dataDir: TMP, outRoot: BACKUP_ROOT });
    assert.equal(created.ok, true, JSON.stringify(created.error));

    const productionBefore = backup.verifyOfficeBundles(TMP);
    assert.equal(productionBefore.problems.length, 0, JSON.stringify(productionBefore.problems));
    assert.ok(productionBefore.checked >= 1);

    const artifactId = own.artifact.id;
    const tampered = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-office-scope-'));
    try {
      fs.cpSync(created.snapshotDir, tampered, { recursive: true });
      const file = path.join(tampered, 'agents', 'artifact-contents', `${artifactId}.json`);
      const record = JSON.parse(fs.readFileSync(file, 'utf8'));
      record.content = { ...record.content, createdAt: '2000-01-01T00:00:00.000Z' };
      fs.writeFileSync(file, JSON.stringify(record));

      const snapshotCheck = backup.verifyOfficeBundles(tampered);
      assert.ok(snapshotCheck.problems.some(item => item.code === 'office_content_mismatch'));

      // 生产目录读的是它自己的文件，结论不变（不误读、也不被快照影响）
      const productionAfter = backup.verifyOfficeBundles(TMP);
      assert.equal(productionAfter.checked, productionBefore.checked);
      assert.equal(productionAfter.problems.length, 0);
    } finally {
      fs.rmSync(tampered, { recursive: true, force: true });
    }
  });

  test('无办公产物的旧快照保持兼容（checked=0，备份与校验照常通过）', () => {
    const legacy = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-office-legacy-'));
    try {
      fs.writeFileSync(
        path.join(legacy, 'sessions.json'),
        JSON.stringify({ version: 1, sessions: [], messages: {} })
      );
      // 只有非办公产物的索引：仍然算「没有办公产物」
      fs.mkdirSync(path.join(legacy, 'agents'), { recursive: true });
      fs.writeFileSync(
        path.join(legacy, 'agents', 'agent-artifacts.json'),
        JSON.stringify({
          version: 2,
          artifacts: {
            'art_other': {
              id: 'art_other',
              kind: 'conclusion',
              version: 1,
              contentHash: 'a'.repeat(64),
              status: 'active',
              commit: 'committed',
            },
          },
        })
      );

      const check = backup.verifyOfficeBundles(legacy);
      assert.equal(check.checked, 0);
      assert.equal(check.problems.length, 0);

      const created = backup.createBackup({ dataDir: legacy, outRoot: BACKUP_ROOT });
      assert.equal(created.ok, true, JSON.stringify(created.error));
      assert.deepEqual(created.officeBundles, { checked: 0, files: 0, bytes: 0 });

      const verified = backup.verifySnapshot(created.snapshotDir);
      assert.equal(verified.ok, true, JSON.stringify(verified.problems));
      assert.equal(verified.office.checked, 0);
    } finally {
      fs.rmSync(legacy, { recursive: true, force: true });
    }
  });
});
