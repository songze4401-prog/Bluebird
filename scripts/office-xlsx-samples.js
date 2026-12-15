#!/usr/bin/env node
/* global require, process, __dirname, Buffer, module */
/**
 * 阶段 6C1：离线重建两份真实可编辑的 XLSX 样例。
 *
 * 用法：
 *   node scripts/office-xlsx-samples.js           # 重建 docs/samples/office-xlsx/*.xlsx
 *   node scripts/office-xlsx-samples.js --check   # 只读核验已提交样例 + 内存重渲染对照
 *
 * 两份文件都由正式渲染器（Worker 线程 → OOXML → 容器校验）生成，再用独立读取库
 * xlsx（SheetJS）与独立 XML 容器解析器双重复核期望单元格、公式与缓存值。
 * 不联网、不依赖 LibreOffice 或桌面 Office。
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const XLSX = require('xlsx');

const ROOT = path.join(__dirname, '..');
const OUT_DIR = path.join(ROOT, 'docs', 'samples', 'office-xlsx');
const workbookSpec = require('../server/office/workbook-spec');
const xlsxRenderer = require('../server/office/renderers/xlsx');
const { inspectXlsx } = require('../server/office/xlsx/container');

const EXPENSE_NOTE =
  '华东国际会展中心冬季展会物料制作，包含展架、易拉宝、背景板与运输安装费用。';

function expenseLedgerSpec() {
  return {
    version: 1,
    sheets: [
      {
        name: '费用明细',
        columns: [
          { key: 'date', title: '日期', type: 'date' },
          { key: 'dept', title: '部门', type: 'text' },
          { key: 'category', title: '费用科目', type: 'text' },
          { key: 'amount', title: '金额（元）', type: 'money' },
          { key: 'ratio', title: '占比', type: 'percent' },
          { key: 'note', title: '说明', type: 'text' },
        ],
        rows: [
          ['2026-12-01', '研发部', '云服务器', 1250.5, 0.25, '华东节点月度结算，含测试环境与备份存储。'],
          ['2026-12-02', '设计部', '字体授权', -50, -0.01, '供应商误扣款冲销，原路退回。'],
          ['2026-12-03', '市场部', '展会物料', 680, 0.136, EXPENSE_NOTE],
          ['2026-12-05', '研发部', '测试设备', 2400, 0.48, '采购两套移动测试终端。'],
          ['2026-12-08', '行政部', '办公耗材', 320.25, 0.064, '打印纸、硒鼓与收纳用品。'],
          ['2026-12-10', '行政部', '饮水机维护', 0, 0, '本月保修期内，未产生费用。'],
          ['2026-12-12', '市场部', '客户拜访交通', 99.99, 0.02, '跨城拜访客户的高铁与市内交通。'],
          ['2026-12-15', '设计部', '版权图片退款', -120.5, -0.024, '图库重复授权退款。'],
        ],
        totals: [
          { column: 'amount', op: 'SUM' },
          { column: 'ratio', op: 'AVERAGE' },
        ],
      },
      {
        name: '部门汇总',
        columns: [
          { key: 'dept', title: '部门', type: 'text' },
          { key: 'headcount', title: '人数', type: 'number' },
          { key: 'budget', title: '预算金额', type: 'money' },
          { key: 'actual', title: '实际支出', type: 'money' },
          { key: 'rate', title: '预算执行率', type: 'percent' },
          { key: 'pending', title: '待核对项', type: 'number' },
        ],
        rows: [
          ['研发部', 12, 5000, 3650.5, 0.7301, 1],
          ['设计部', 4, 1000, -170.5, -0.1705, 0],
          ['市场部', 6, 2000, 779.99, 0.39, null],
          ['行政部', 3, 800, 320.25, 0.4003, 2],
        ],
        totals: [
          { column: 'headcount', op: 'SUM' },
          { column: 'budget', op: 'SUM' },
          { column: 'actual', op: 'SUM' },
          { column: 'pending', op: 'COUNT' },
        ],
      },
    ],
  };
}

function projectTrackerSpec() {
  return {
    version: 1,
    sheets: [
      {
        name: '项目跟踪',
        freezeHeader: true,
        autoFilter: true,
        columns: [
          { key: 'code', title: '项目编号', type: 'text' },
          { key: 'owner', title: '负责人', type: 'text' },
          { key: 'mobile', title: '联系电话', type: 'text' },
          { key: 'done', title: '已完成', type: 'boolean' },
          { key: 'progress', title: '进度', type: 'percent' },
          { key: 'budget', title: '预算金额', type: 'money' },
          { key: 'note', title: '备注', type: 'text' },
          { key: 'pattern', title: '公式样文本', type: 'text' },
        ],
        rows: [
          ['00123', '林晓', '13800138000', true, 0.75, 120000, '接口联调完成，等待验收。', '=SUM(F2:F3)'],
          ['00007', '周然', '13900139000', false, 0.4, 56000.5, null, '+1+2'],
          ['P-000045', '陈宁', '13700137000', true, 1, 0, '已完成归档。', '-50'],
          ['0000', '赵一', '13600136000', false, 0, 8800.25, '需求澄清中。', '@提醒负责人'],
          [
            '12345678901234567890',
            '钱二',
            null,
            null,
            0.125,
            1250.5,
            '超长整数编号保持文本，不参与计算。',
            '=1/0',
          ],
          [
            '00012',
            '孙三',
            '13500135000',
            true,
            0.6667,
            99000,
            '跨部门联调窗口调整为本周四下午，会议室已确认。',
            '=HYPERLINK("http://example.invalid","链接")',
          ],
          ['00099', '李四', '13400134000', false, null, null, '本月暂停，等待预算确认。', '@SUM(A1:A2)'],
        ],
        totals: [
          { column: 'progress', op: 'AVERAGE' },
          { column: 'budget', op: 'SUM' },
        ],
      },
    ],
  };
}

const AVERAGE_PROGRESS = (0.75 + 0.4 + 1 + 0 + 0.125 + 0.6667) / 6;

const SAMPLES = Object.freeze([
  {
    file: 'expense-ledger.xlsx',
    title: '费用台账',
    build: expenseLedgerSpec,
    sheets: [
      {
        name: '费用明细',
        freeze: true,
        autoFilter: 'A1:F9',
        formulas: [
          { ref: 'D10', formula: 'SUM(D2:D9)', cached: 4580.24, numFmt: 'money' },
          { ref: 'E10', formula: 'AVERAGE(E2:E9)', cached: 0.1145, numFmt: 'percent' },
        ],
        cells: [
          ['A2', { type: 'date', value: '2026-12-01' }],
          ['A9', { type: 'date', value: '2026-12-15' }],
          ['B2', { type: 'text', value: '研发部' }],
          ['C4', { type: 'text', value: '展会物料' }],
          ['D2', { type: 'money', value: 1250.5 }],
          ['D3', { type: 'money', value: -50 }],
          ['D7', { type: 'money', value: 0 }],
          ['E2', { type: 'percent', value: 0.25 }],
          ['F4', { type: 'text', value: EXPENSE_NOTE }],
          ['D10', { type: 'formula', formula: 'SUM(D2:D9)', cached: 4580.24, numFmt: 'money' }],
          ['E10', { type: 'formula', formula: 'AVERAGE(E2:E9)', cached: 0.1145, numFmt: 'percent' }],
        ],
      },
      {
        name: '部门汇总',
        freeze: true,
        autoFilter: 'A1:F5',
        formulas: [
          { ref: 'B6', formula: 'SUM(B2:B5)', cached: 25 },
          { ref: 'C6', formula: 'SUM(C2:C5)', cached: 8800, numFmt: 'money' },
          { ref: 'D6', formula: 'SUM(D2:D5)', cached: 4580.24, numFmt: 'money' },
          { ref: 'F6', formula: 'COUNT(F2:F5)', cached: 3 },
        ],
        cells: [
          ['A2', { type: 'text', value: '研发部' }],
          ['B2', { type: 'number', value: 12 }],
          ['C2', { type: 'money', value: 5000 }],
          ['D3', { type: 'money', value: -170.5 }],
          ['E2', { type: 'percent', value: 0.7301 }],
          ['F2', { type: 'number', value: 1 }],
          ['F3', { type: 'number', value: 0 }],
          ['F4', { type: 'blank' }],
          ['F5', { type: 'number', value: 2 }],
          ['B6', { type: 'formula', formula: 'SUM(B2:B5)', cached: 25 }],
          ['C6', { type: 'formula', formula: 'SUM(C2:C5)', cached: 8800, numFmt: 'money' }],
          ['D6', { type: 'formula', formula: 'SUM(D2:D5)', cached: 4580.24, numFmt: 'money' }],
          ['F6', { type: 'formula', formula: 'COUNT(F2:F5)', cached: 3 }],
        ],
      },
    ],
  },
  {
    file: 'project-tracker.xlsx',
    title: '项目跟踪表',
    build: projectTrackerSpec,
    sheets: [
      {
        name: '项目跟踪',
        freeze: true,
        autoFilter: 'A1:H8',
        formulas: [
          { ref: 'E9', formula: 'AVERAGE(E2:E8)', cached: AVERAGE_PROGRESS, numFmt: 'percent' },
          { ref: 'F9', formula: 'SUM(F2:F8)', cached: 285051.25, numFmt: 'money' },
        ],
        cells: [
          ['A2', { type: 'text', value: '00123' }],
          ['A3', { type: 'text', value: '00007' }],
          ['A4', { type: 'text', value: 'P-000045' }],
          ['A5', { type: 'text', value: '0000' }],
          ['A6', { type: 'text', value: '12345678901234567890' }],
          ['C2', { type: 'text', value: '13800138000' }],
          ['C6', { type: 'blank' }],
          ['D2', { type: 'boolean', value: true }],
          ['D3', { type: 'boolean', value: false }],
          ['D6', { type: 'blank' }],
          ['D8', { type: 'boolean', value: false }],
          ['E3', { type: 'percent', value: 0.4 }],
          ['E4', { type: 'percent', value: 1 }],
          ['E8', { type: 'blank' }],
          ['F4', { type: 'money', value: 0 }],
          ['F8', { type: 'blank' }],
          ['G3', { type: 'blank' }],
          ['G2', { type: 'text', value: '接口联调完成，等待验收。' }],
          ['H2', { type: 'text', value: '=SUM(F2:F3)' }],
          ['H3', { type: 'text', value: '+1+2' }],
          ['H4', { type: 'text', value: '-50' }],
          ['H5', { type: 'text', value: '@提醒负责人' }],
          ['H6', { type: 'text', value: '=1/0' }],
          ['H7', { type: 'text', value: '=HYPERLINK("http://example.invalid","链接")' }],
          ['H8', { type: 'text', value: '@SUM(A1:A2)' }],
          ['E9', { type: 'formula', formula: 'AVERAGE(E2:E8)', cached: AVERAGE_PROGRESS, numFmt: 'percent' }],
          ['F9', { type: 'formula', formula: 'SUM(F2:F8)', cached: 285051.25, numFmt: 'money' }],
        ],
      },
    ],
  },
]);

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function renderSampleToBuffer(sample) {
  const normalized = workbookSpec.normalizeWorkbookSpec(sample.build());
  xlsxRenderer.validate({ format: 'xlsx', name: sample.file, workbook: normalized });
  const chunks = [];
  return xlsxRenderer
    .renderAsync(
      { format: 'xlsx', name: sample.file, workbook: normalized },
      { write: chunk => chunks.push(Buffer.from(chunk)) },
      { signal: null, remainingMs: 20000 }
    )
    .then(result => {
      const buffer = Buffer.concat(chunks);
      if (result.bytes !== buffer.length) throw new Error('渲染字节计数不一致');
      xlsxRenderer.verify(buffer);
      return buffer;
    });
}

function almostEqual(left, right) {
  if (left === right) return true;
  return Math.abs(left - right) <= 1e-12 * Math.max(1, Math.abs(left), Math.abs(right));
}

function cellOf(workbook, sheetName, ref) {
  const sheet = workbook.Sheets[sheetName];
  if (!sheet) throw new Error(`缺少工作表：${sheetName}`);
  return sheet[ref];
}

function checkCell(workbook, sheetName, ref, expected) {
  const cell = cellOf(workbook, sheetName, ref);
  const where = `${sheetName}!${ref}`;
  if (expected.type === 'blank') {
    if (cell && cell.t !== 'z' && cell.v !== undefined && cell.v !== null) {
      throw new Error(`${where} 应为空白，实际为 ${JSON.stringify(cell)}`);
    }
    return;
  }
  if (!cell) throw new Error(`${where} 缺少单元格`);
  if (expected.type === 'text') {
    if (cell.t !== 's' || cell.v !== expected.value) {
      throw new Error(`${where} 文本不符：${JSON.stringify(cell)}`);
    }
    return;
  }
  if (expected.type === 'boolean') {
    if (cell.t !== 'b' || cell.v !== expected.value) {
      throw new Error(`${where} 布尔值不符：${JSON.stringify(cell)}`);
    }
    return;
  }
  if (expected.type === 'number') {
    if (cell.t !== 'n' || cell.f !== undefined || cell.v !== expected.value) {
      throw new Error(`${where} 数字不符：${JSON.stringify(cell)}`);
    }
    return;
  }
  if (expected.type === 'money' || expected.type === 'percent') {
    if (
      cell.t !== 'n' ||
      cell.f !== undefined ||
      cell.v !== expected.value ||
      typeof cell.z !== 'string' ||
      (expected.type === 'money' ? !cell.z.includes('0.00') : cell.z !== '0.0#%')
    ) {
      throw new Error(`${where} ${expected.type} 不符：${JSON.stringify(cell)}`);
    }
    return;
  }
  if (expected.type === 'date') {
    const serial = workbookSpec.dateToSerial(expected.value);
    const formatted = XLSX.SSF.format('yyyy-mm-dd', serial);
    if (cell.t !== 'n' || cell.v !== serial || cell.z !== 'yyyy-mm-dd' || formatted !== expected.value) {
      throw new Error(`${where} 日期不符：${JSON.stringify(cell)}`);
    }
    return;
  }
  if (expected.type === 'formula') {
    if (cell.f !== expected.formula) {
      throw new Error(`${where} 公式不符：期望 ${expected.formula}，实际 ${cell.f}`);
    }
    if (expected.error) {
      if (cell.t !== 'e' || cell.v !== expected.error) {
        throw new Error(`${where} 错误缓存不符：${JSON.stringify(cell)}`);
      }
    } else if (cell.t !== 'n' || !almostEqual(cell.v, expected.cached)) {
      throw new Error(`${where} 缓存值不符：期望 ${expected.cached}，实际 ${cell.v}`);
    }
    if (expected.numFmt === 'money' && !(typeof cell.z === 'string' && cell.z.includes('0.00'))) {
      throw new Error(`${where} 金额格式不符：${JSON.stringify(cell.z)}`);
    }
    if (expected.numFmt === 'percent' && cell.z !== '0.0#%') {
      throw new Error(`${where} 百分比格式不符：${JSON.stringify(cell.z)}`);
    }
    return;
  }
  throw new Error(`未知期望类型：${expected.type}`);
}

/**
 * 用两个独立实现复核一个样例字节：
 *   1) xlsx（SheetJS）读取工作表/类型/公式/缓存/数字格式；
 *   2) xlsx/container.js 校验 OOXML 容器、关系、冻结/筛选、公式白名单与重算。
 */
function verifySample(buffer, sample) {
  const summary = inspectXlsx(buffer);
  if (summary.sheetCount !== sample.sheets.length) {
    throw new Error(`${sample.file} 工作表数量不符`);
  }
  const workbook = XLSX.read(buffer, { type: 'buffer', cellNF: true, cellDates: false });
  if (workbook.SheetNames.join('|') !== sample.sheets.map(sheet => sheet.name).join('|')) {
    throw new Error(`${sample.file} 工作表顺序/名称不符`);
  }
  sample.sheets.forEach((expectedSheet, index) => {
    const info = summary.sheets[index];
    if (info.name !== expectedSheet.name) throw new Error(`工作表 ${index} 名称不符`);
    if (Boolean(info.freeze) !== Boolean(expectedSheet.freeze)) {
      throw new Error(`${expectedSheet.name} 冻结状态不符`);
    }
    if ((info.autoFilter || null) !== (expectedSheet.autoFilter || null)) {
      throw new Error(`${expectedSheet.name} 筛选范围不符：${info.autoFilter}`);
    }
    const formulas = info.formulas.map(item => ({
      ref: item.ref,
      formula: item.formula,
      cached: item.cached && typeof item.cached === 'object' ? item.cached.value : item.cached,
    }));
    if (formulas.length !== expectedSheet.formulas.length) {
      throw new Error(`${expectedSheet.name} 公式数量不符`);
    }
    expectedSheet.formulas.forEach((expected, formulaIndex) => {
      const actual = formulas[formulaIndex];
      if (!actual || actual.ref !== expected.ref || actual.formula !== expected.formula) {
        throw new Error(`${expectedSheet.name} 公式 ${expected.ref} 不符：${JSON.stringify(actual)}`);
      }
      const want = expected.error || expected.cached;
      if (typeof want === 'number' ? !almostEqual(actual.cached, want) : actual.cached !== want) {
        throw new Error(`${expectedSheet.name} 公式 ${expected.ref} 缓存不符：${actual.cached}`);
      }
    });
    for (const [ref, expected] of expectedSheet.cells) {
      checkCell(workbook, expectedSheet.name, ref, expected);
    }
  });
  return { summary, workbook };
}

async function rebuildSample(sample) {
  const buffer = await renderSampleToBuffer(sample);
  verifySample(buffer, sample);
  return buffer;
}

async function main() {
  const check = process.argv.includes('--check');
  if (!check) fs.mkdirSync(OUT_DIR, { recursive: true });
  for (const sample of SAMPLES) {
    const target = path.join(OUT_DIR, sample.file);
    const fresh = await rebuildSample(sample);
    if (check) {
      if (!fs.existsSync(target)) throw new Error(`样例缺失：${target}`);
      const existing = fs.readFileSync(target);
      verifySample(existing, sample);
      const existingSummary = inspectXlsx(existing);
      const freshSummary = inspectXlsx(fresh);
      if (JSON.stringify(existingSummary) !== JSON.stringify(freshSummary)) {
        throw new Error(`${sample.file} 已提交样例与重渲染结果的结构摘要不一致`);
      }
      process.stdout.write(
        `${sample.file}: OK（${existing.length} 字节，sha256=${sha256(existing)}，字节重建一致=${
          Buffer.compare(existing, fresh) === 0
        }）\n`
      );
    } else {
      fs.writeFileSync(target, fresh);
      process.stdout.write(
        `${sample.file}: 已重建（${fresh.length} 字节，sha256=${sha256(fresh)}，表=${sample.sheets.length}）\n`
      );
    }
  }
}

if (require.main === module) {
  main().catch(error => {
    process.stderr.write(`office-xlsx-samples 失败：${error && error.message ? error.message : error}\n`);
    process.exit(1);
  });
}

module.exports = {
  EXPENSE_NOTE,
  AVERAGE_PROGRESS,
  SAMPLES,
  renderSampleToBuffer,
  verifySample,
  rebuildSample,
};
