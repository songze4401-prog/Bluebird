/* global require, process, Buffer, __dirname, console */
/**
 * 阶段 6D2A：真实引擎串行三格式交付样例。
 *
 * 用法：
 *   BLUEBIRD_OFFICE_SOFFICE=<soffice.com> BLUEBIRD_OFFICE_PREVIEW_FONTS=<dir> \
 *     node scripts/office-pdf-delivery-samples.js [--check]
 *
 * 不启动模型、不联网、不安装软件。--check 只核验已生成样例，不要求引擎。
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'docs', 'samples', 'office-6d2a');
const CHECK_ONLY = process.argv.includes('--check');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'bluebird-6d2a-samples-'));
process.env.BLUEBIRD_DATA_DIR = path.join(TMP, 'data');
process.env.BLUEBIRD_WORKSPACE_DIR = path.join(TMP, 'workspace');
process.env.BLUEBIRD_OFFICE_TOOLS = '1';
process.env.BLUEBIRD_OFFICE_DOCX = '1';
process.env.BLUEBIRD_OFFICE_PDF = '1';
process.env.BLUEBIRD_OFFICE_XLSX = '1';
process.env.BLUEBIRD_MONITORING = '0';

const service = require(path.join(ROOT, 'server', 'office', 'service'));
const spec = require(path.join(ROOT, 'server', 'office', 'spec'));
const renderers = require(path.join(ROOT, 'server', 'office', 'renderers'));
const { resolveSoffice } = require(path.join(ROOT, 'server', 'office', 'preview', 'libreoffice'));
const { hasSharedLayoutResource } = require(path.join(ROOT, 'server', 'office', 'preview', 'shared-layout'));
const { minutes } = require(path.join(ROOT, 'docs', 'samples', 'office-6b', 'generate.js'));

const WORKBOOK = {
  version: 1,
  sheets: [{
    name: '行动项',
    freezeHeader: true,
    autoFilter: true,
    columns: [
      { key: 'item', title: '事项', type: 'text' },
      { key: 'owner', title: '负责人', type: 'text' },
      { key: 'due', title: '截止', type: 'date' },
      { key: 'done', title: '完成', type: 'boolean' },
    ],
    rows: [
      ['完成 PDF 联调', '王磊', '2026-12-18', true],
      ['复核跨页表格', '李倩', '2026-12-19', false],
      ['记录实测数据', '陈晨', '2026-12-20', false],
    ],
  }],
};

const FILES = [
  { format: 'docx', name: '会议纪要.docx', document: minutes, template: 'minutes', sourceId: 'minutes' },
  { format: 'pdf', name: '会议纪要.pdf', document: minutes, template: 'minutes', sourceId: 'minutes' },
  { format: 'xlsx', name: '行动项.xlsx', workbook: WORKBOOK },
];

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

async function checkSamples() {
  const failures = [];
  for (const item of FILES) {
    const target = path.join(OUT, item.name);
    try {
      if (!fs.existsSync(target)) throw new Error('文件缺失');
      const buffer = fs.readFileSync(target);
      if (!renderers.verify(item.format, buffer)) throw new Error('同步容器校验未通过');
      await renderers.verifyDeep(item.format, buffer);
      console.log(`PASS ${item.name}: ${buffer.length} 字节 / ${sha256(buffer)}`);
    } catch (error) {
      failures.push(`${item.name}: ${error && error.message ? error.message : error}`);
    }
  }
  const readme = fs.existsSync(path.join(OUT, 'README.md'))
    ? fs.readFileSync(path.join(OUT, 'README.md'), 'utf8')
    : '';
  if (!readme || /[A-Za-z]:\\|\\Users\\|\/Users\//.test(readme)) {
    failures.push('README.md 缺失或包含本机绝对路径');
  }
  if (failures.length) {
    for (const item of failures) console.error(`FAIL ${item}`);
    process.exitCode = 1;
    return;
  }
  console.log('office-pdf-delivery-samples --check：全部通过');
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  if (CHECK_ONLY) {
    await checkSamples();
    return;
  }
  if (!resolveSoffice({})) {
    console.error('未找到 LibreOffice 引擎，未生成任何三格式样例；请用 --check 只读核验已有样例。');
    process.exitCode = 2;
    return;
  }

  const normalized = spec.normalizeSpec({ files: FILES });
  const startedAt = Date.now();
  const bundle = await service.prepareBundleAsync({
    taskId: 'task_office_6d2a_samples',
    spec: { files: normalized.files },
    deadlineAt: Date.now() + 180000,
  });
  const elapsedMs = Date.now() - startedAt;
  const rows = [];
  for (const file of bundle.manifest.files) {
    const bytes = fs.readFileSync(path.join(process.env.BLUEBIRD_DATA_DIR, 'agents', 'office-files', file.blobKey));
    const target = path.join(OUT, file.name);
    fs.writeFileSync(target, bytes);
    await renderers.verifyDeep(file.format, bytes);
    rows.push(`| ${file.name} | ${file.format} | ${file.sizeBytes} | ${file.sha256} | 同步清单+异步深校验通过 |`);
  }
  const queue = service.conversionStats();
  const layout = hasSharedLayoutResource() ? '已创建共享排版资源' : '未创建共享排版资源';
  const lines = [
    '# 阶段 6D2A 三格式交付样例',
    '',
    '同源会议纪要 DOCX + PDF + 行动项 XLSX，一次 `prepareBundleAsync` 串行生成，模型未参与。',
    '本轮只提供下载与另存；PDF 阅读器属于 6D2B，本文不宣称支持分页阅读。',
    '',
    '| 文件 | 格式 | 字节 | SHA-256 | 校验 |',
    '| --- | --- | ---: | --- | --- |',
    ...rows,
    '',
    '## 实测',
    '',
    `- 端到端（规格校验 → DOCX Worker → 共享排版/PDF → XLSX → 发布 → 深校验）：${elapsedMs} ms。`,
    `- 转换队列：峰值 ${queue.peak} / 上限 ${queue.limit}，本轮进入 ${queue.total} 次，结束 active=${queue.active}、queued=${queue.queued}。`,
    `- 排版资源：${layout}；同源 DOCX 渲染一次，PDF 直接取本次已验证字节。`,
    '- 引擎可执行文件与字体目录不写入交付说明；只读检查用 `node scripts/office-pdf-delivery-samples.js --check`。',
    '- 真实模型调用未发生；HTTP/任务链路证据见 `tests/office-pdf-delivery-6d2a.test.js`（模拟模型 + 可控排版器）。',
    '',
  ];
  fs.writeFileSync(path.join(OUT, 'README.md'), lines.join('\n'), 'utf8');
  await checkSamples();
  if (process.exitCode === 1) throw new Error('样例只读检查失败');
  console.log(`三格式样例写入 ${OUT}`);
}

main().catch(error => {
  console.error('office-pdf-delivery-samples failed:', error && error.message ? error.message : error);
  process.exitCode = 1;
}).finally(() => {
  try {
    fs.rmSync(TMP, { recursive: true, force: true });
  } catch (_) { /* ignore */ }
});
