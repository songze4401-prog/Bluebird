/* global require, process, __dirname */
/**
 * 生成 6B 验收样例（虚构数据，可直接用 Word/LibreOffice 打开）。
 *
 * 运行：node docs/samples/office-6b/generate.js
 * 产物：minutes.docx（会议纪要）、report.docx（跨页工作报告）。
 *
 * 这里直接调用渲染器（不经 Worker），只为产出样例；生产链路始终走 Worker。
 */
const fs = require('fs');
const path = require('path');

process.env.BLUEBIRD_OFFICE_DOCX = '1';
const { normalizeDocumentSpec } = require('../../../server/office/document-spec');
const { renderDocxBuffer } = require('../../../server/office/docx/render');
const { inspectDocx } = require('../../../server/office/docx/container');

const minutes = {
  version: 1,
  title: '项目周会纪要',
  blocks: [
    { type: 'heading', level: 1, text: '会议信息' },
    {
      type: 'paragraph',
      runs: [
        { text: '会议时间：', bold: true },
        { text: '2026 年 12 月 14 日 10:00–11:00；' },
        { text: '主持人：', bold: true },
        { text: '张宁；' },
        { text: '参会人：', bold: true },
        { text: '王磊、李倩、陈晨、赵敏（均为虚构）。' },
      ],
    },
    { type: 'heading', level: 2, text: '议题与结论' },
    {
      type: 'paragraph',
      text: '本次会议围绕 6B 可编辑 Word 交付、6C 表格能力排期与联调环境稳定性三项议题展开，形成以下结论。',
    },
    {
      type: 'numberedList',
      items: [
        '6B 可编辑 Word 交付按计划于本周五进入联调，模板先提供会议纪要与工作报告两种。',
        '6C 表格能力排期顺延一周，等 6B 验收通过后再启动，避免同时改动交付底座。',
        '联调环境本周内完成一次全量回归，失败用例由各模块负责人当日认领。',
      ],
    },
    { type: 'heading', level: 2, text: '行动项' },
    {
      type: 'table',
      columns: ['事项', '负责人', '截止时间', '状态'],
      rows: [
        ['完成 Word 模板联调', '王磊', '2026-12-18', '进行中'],
        ['输出回归用例清单', '李倩', '2026-12-17', '待开始'],
        ['整理联调环境问题单', '陈晨', '2026-12-16', '进行中'],
        ['确认 6C 排期调整', '赵敏', '2026-12-19', '待开始'],
      ],
    },
    { type: 'heading', level: 2, text: '风险与待确认' },
    {
      type: 'bulletList',
      items: [
        { text: '联调环境偶发超时，需在回归前定位是网络还是渲染耗时。' },
        { text: '中文字体在部分终端缺失，需确认替代字体方案。', level: 1 },
        { text: '验收样例需覆盖跨页表格与页码，避免只验证单页。' },
      ],
    },
    { type: 'pageBreak' },
    { type: 'heading', level: 1, text: '附：会议原始记录' },
    {
      type: 'paragraph',
      text: '以下为会议过程中记录的要点摘录，未做措辞修饰，供后续核对。',
    },
    {
      type: 'table',
      columns: ['时间', '发言人', '要点'],
      rows: [
        ['10:05', '王磊', 'Word 交付链路已打通，等待样例验收。'],
        ['10:18', '李倩', '回归用例需要补充跨页表格与页码检查。'],
        ['10:32', '陈晨', '联调环境昨天出现两次超时，已提问题单。'],
        ['10:45', '赵敏', '6C 排期建议顺延，避免并行改动底座。'],
      ],
    },
  ],
};

const reportRows = Array.from({ length: 28 }, (_, index) => [
  `W${String(index + 1).padStart(2, '0')}`,
  index % 3 === 0 ? '交付底座' : index % 3 === 1 ? '文档能力' : '联调回归',
  `第 ${index + 1} 周计划项`,
  index % 4 === 0 ? '已完成' : index % 4 === 1 ? '进行中' : index % 4 === 2 ? '待开始' : '有风险',
]);

const report = {
  version: 1,
  title: '2026 年第四季度交付工作报告',
  blocks: [
    { type: 'heading', level: 1, text: '一、摘要' },
    {
      type: 'paragraph',
      text: '本季度围绕办公文件交付底座完成 5A–6B 四个阶段的建设：文本与表格交付稳定，二进制渲染引入可终止 Worker，可编辑 Word 已具备会议纪要与工作报告两种模板。',
    },
    {
      type: 'paragraph',
      runs: [
        { text: '整体结论：', bold: true },
        { text: '核心链路可用，剩余风险集中在字体替代与跨页排版验收。' },
      ],
    },
    { type: 'heading', level: 1, text: '二、进展' },
    {
      type: 'bulletList',
      items: [
        '完成异步渲染底座、输出计划与幂等指纹，交付链路可审计、可恢复。',
        '完成 DOCX 渲染 Worker：取消、超时、崩溃都能终止并回收资源。',
        '完成服务端容器校验与摘要预览，未知二进制不回落文本预览。',
      ],
    },
    { type: 'heading', level: 2, text: '2.1 周度进展明细' },
    {
      type: 'paragraph',
      text: '下表为周度计划与状态汇总，表格较长，跨页时表头自动重复。',
    },
    {
      type: 'table',
      columns: ['周次', '方向', '计划项', '状态'],
      rows: reportRows,
    },
    { type: 'pageBreak' },
    { type: 'heading', level: 1, text: '三、风险' },
    {
      type: 'numberedList',
      items: [
        '部分终端缺少中文字体，需在模板中声明可替代字体并验证显示。',
        '跨页表格在极端列宽下可能溢出，需要在验收样例中覆盖。',
        '长文档渲染耗时上升，需持续观察 Worker 内存与超时余量。',
      ],
    },
    { type: 'heading', level: 1, text: '四、下一步' },
    {
      type: 'paragraph',
      text: '下周完成 6B 验收与样例复核，随后启动 6C 可编辑表格；所有新增格式继续默认关闭，验证通过后再启用。',
    },
  ],
};

async function emit(name, document, template) {
  const normalized = normalizeDocumentSpec(document);
  const buffer = await renderDocxBuffer({ document: normalized, template });
  const target = path.join(__dirname, name);
  fs.writeFileSync(target, buffer);
  const info = inspectDocx(buffer);
  console.log(`${name}: ${buffer.length} bytes, ${info.entries.length} parts, text=${info.text.length} chars`);
}

if (require.main === module) {
  (async () => {
    await emit('minutes.docx', minutes, 'minutes');
    await emit('report.docx', report, 'report');
  })().catch(error => {
    console.error(error);
    process.exit(1);
  });
}

// 阶段 6D1 复用同一份样例输入生成同源 PDF，require 时不再写盘。
module.exports = { minutes, report };
