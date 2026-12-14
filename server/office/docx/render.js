/* global module, Buffer */
/**
 * 阶段 6B：DocumentSpec → DOCX 字节（只在 Worker 线程加载）。
 *
 * 这个文件是唯一 import `docx` 的地方：主线程只通过 worker-client 拿字节，
 * 生成库不会进入客户端包，也不会阻塞主线程。
 *
 * 排版基线（任务书 §4）：
 *   - A4 纵向，页边距 25 mm；正文 11–12 pt；
 *   - 中文与西文分别指定字体（宋体/黑体 + Times New Roman/Arial），并带 hint；
 *   - 标题 keepNext，表格表头重复、行不跨页，页脚真实页码字段。
 */
const {
  Document,
  Packer,
  Paragraph,
  TextRun,
  HeadingLevel,
  AlignmentType,
  Table,
  TableRow,
  TableCell,
  WidthType,
  PageBreak,
  Footer,
  PageNumber,
  convertMillimetersToTwip,
  ShadingType,
  BorderStyle,
  LevelFormat,
  VerticalAlign,
} = require('docx');
const { templateFor } = require('./templates');

const PAGE = Object.freeze({
  width: convertMillimetersToTwip(210),
  height: convertMillimetersToTwip(297),
  margin: convertMillimetersToTwip(25),
});
const CONTENT_WIDTH_TWIPS = PAGE.width - PAGE.margin * 2;
const NUMBERING_REFERENCE = 'bluebird-numbered';

const BODY_FONT = Object.freeze({
  ascii: 'Times New Roman',
  eastAsia: '宋体',
  hAnsi: 'Times New Roman',
  cs: 'Times New Roman',
  hint: 'eastAsia',
});
const HEADING_FONT = Object.freeze({
  ascii: 'Arial',
  eastAsia: '黑体',
  hAnsi: 'Arial',
  cs: 'Arial',
  hint: 'eastAsia',
});

const HEADING_LEVELS = Object.freeze({
  1: HeadingLevel.HEADING_1,
  2: HeadingLevel.HEADING_2,
  3: HeadingLevel.HEADING_3,
});

function runOf(run, { font, size, bold = false }) {
  return new TextRun({
    text: run.text,
    bold: bold || run.bold === true,
    italics: run.italic === true,
    font,
    size,
  });
}

function bodyParagraph(runs, template) {
  return new Paragraph({
    spacing: { line: template.lineTwips, after: template.paragraphAfter },
    indent: { firstLine: template.bodyIndentTwips },
    children: runs.map(run =>
      runOf(run, { font: BODY_FONT, size: template.bodySize })
    ),
  });
}

function headingParagraph(block, template) {
  const size = template.headingSizes[block.level] || template.headingSizes[3];
  return new Paragraph({
    heading: HEADING_LEVELS[block.level],
    keepNext: true,
    spacing: { before: 240, after: 120, line: template.lineTwips },
    children: [
      new TextRun({ text: block.text, bold: true, font: HEADING_FONT, size }),
    ],
  });
}

function listParagraph(item, block, template, listIndex) {
  const children = [
    new TextRun({ text: item.text, font: BODY_FONT, size: template.bodySize }),
  ];
  if (block.type === 'bulletList') {
    return new Paragraph({
      bullet: { level: item.level },
      spacing: { line: template.lineTwips, after: 60 },
      children,
    });
  }
  return new Paragraph({
    numbering: { reference: NUMBERING_REFERENCE, level: item.level, instance: listIndex },
    spacing: { line: template.lineTwips, after: 60 },
    children,
  });
}

function cellParagraph(text, template, { header = false } = {}) {
  return new Paragraph({
    spacing: { line: template.lineTwips, before: 20, after: 20 },
    children: [
      new TextRun({
        text,
        bold: header,
        font: header ? HEADING_FONT : BODY_FONT,
        size: header ? template.tableHeaderSize : template.bodySize,
      }),
    ],
  });
}

function tableOf(block, template) {
  const columns = block.columns;
  const width = Math.floor(CONTENT_WIDTH_TWIPS / columns.length);
  const borders = {
    top: { style: BorderStyle.SINGLE, size: 4, color: '808080' },
    bottom: { style: BorderStyle.SINGLE, size: 4, color: '808080' },
    left: { style: BorderStyle.SINGLE, size: 4, color: '808080' },
    right: { style: BorderStyle.SINGLE, size: 4, color: '808080' },
    insideHorizontal: { style: BorderStyle.SINGLE, size: 4, color: '808080' },
    insideVertical: { style: BorderStyle.SINGLE, size: 4, color: '808080' },
  };
  const headerRow = new TableRow({
    tableHeader: true,
    cantSplit: true,
    children: columns.map(
      text =>
        new TableCell({
          width: { size: width, type: WidthType.DXA },
          shading: { type: ShadingType.CLEAR, fill: template.tableHeaderShading, color: 'auto' },
          verticalAlign: VerticalAlign.CENTER,
          margins: { top: 60, bottom: 60, left: 100, right: 100 },
          children: [cellParagraph(text, template, { header: true })],
        })
    ),
  });
  const dataRows = block.rows.map(
    row =>
      new TableRow({
        cantSplit: true,
        children: row.map(
          text =>
            new TableCell({
              width: { size: width, type: WidthType.DXA },
              verticalAlign: VerticalAlign.CENTER,
              margins: { top: 60, bottom: 60, left: 100, right: 100 },
              children: [cellParagraph(text, template)],
            })
        ),
      })
  );
  return new Table({
    width: { size: CONTENT_WIDTH_TWIPS, type: WidthType.DXA },
    columnWidths: columns.map(() => width),
    borders,
    rows: [headerRow, ...dataRows],
  });
}

function childrenOf(document, template) {
  const children = [];
  if (document.title) {
    children.push(
      new Paragraph({
        heading: HeadingLevel.TITLE,
        alignment: AlignmentType.CENTER,
        keepNext: true,
        spacing: { after: 280, line: template.lineTwips },
        children: [
          new TextRun({
            text: document.title,
            bold: true,
            font: HEADING_FONT,
            size: template.titleSize,
          }),
        ],
      })
    );
  }
  let numberedListIndex = 0;
  for (const block of document.blocks) {
    if (block.type === 'heading') {
      children.push(headingParagraph(block, template));
    } else if (block.type === 'paragraph') {
      children.push(bodyParagraph(block.runs, template));
    } else if (block.type === 'bulletList') {
      for (const item of block.items) {
        children.push(listParagraph(item, block, template, numberedListIndex));
      }
    } else if (block.type === 'numberedList') {
      numberedListIndex += 1;
      for (const item of block.items) {
        children.push(listParagraph(item, block, template, numberedListIndex));
      }
    } else if (block.type === 'table') {
      children.push(tableOf(block, template));
      // 表格后补一个空段，避免两个表格紧贴时被 Word 合并视觉边界。
      children.push(new Paragraph({ spacing: { after: 120 }, children: [] }));
    } else if (block.type === 'pageBreak') {
      children.push(new Paragraph({ children: [new PageBreak()] }));
    }
  }
  return children;
}

function stylesOf(template) {
  return {
    default: {
      document: {
        run: { font: BODY_FONT, size: template.bodySize },
        paragraph: { spacing: { line: template.lineTwips } },
      },
      title: {
        run: { font: HEADING_FONT, size: template.titleSize, bold: true, color: '000000' },
        paragraph: { spacing: { after: 280 }, alignment: AlignmentType.CENTER },
      },
      heading1: {
        run: { font: HEADING_FONT, size: template.headingSizes[1], bold: true, color: '000000' },
        paragraph: { spacing: { before: 240, after: 120 }, keepNext: true },
      },
      heading2: {
        run: { font: HEADING_FONT, size: template.headingSizes[2], bold: true, color: '000000' },
        paragraph: { spacing: { before: 200, after: 100 }, keepNext: true },
      },
      heading3: {
        run: { font: HEADING_FONT, size: template.headingSizes[3], bold: true, color: '000000' },
        paragraph: { spacing: { before: 160, after: 80 }, keepNext: true },
      },
    },
  };
}

function numberingOf() {
  return {
    config: [
      {
        reference: NUMBERING_REFERENCE,
        levels: [
          {
            level: 0,
            format: LevelFormat.DECIMAL,
            text: '%1.',
            alignment: AlignmentType.START,
            style: { paragraph: { indent: { left: 720, hanging: 360 } } },
          },
          {
            level: 1,
            format: LevelFormat.LOWER_LETTER,
            text: '%2)',
            alignment: AlignmentType.START,
            style: { paragraph: { indent: { left: 1440, hanging: 360 } } },
          },
        ],
      },
    ],
  };
}

function footerOf(template) {
  return new Footer({
    children: [
      new Paragraph({
        alignment: AlignmentType.CENTER,
        children: [
          new TextRun({
            children: ['第 ', PageNumber.CURRENT, ' 页 / 共 ', PageNumber.TOTAL_PAGES, ' 页'],
            font: BODY_FONT,
            size: template.footerSize,
          }),
        ],
      }),
    ],
  });
}

/** 把规范化后的 DocumentSpec 渲染成 DOCX 字节（Buffer）。 */
async function renderDocxBuffer({ document, template }) {
  const preset = templateFor(template);
  const doc = new Document({
    creator: 'Bluebird',
    title: document.title || 'Bluebird 文档',
    description: 'Bluebird 办公文档',
    styles: stylesOf(preset),
    numbering: numberingOf(),
    sections: [
      {
        properties: {
          page: {
            size: { width: PAGE.width, height: PAGE.height },
            margin: {
              top: PAGE.margin,
              bottom: PAGE.margin,
              left: PAGE.margin,
              right: PAGE.margin,
            },
          },
        },
        footers: { default: footerOf(preset) },
        children: childrenOf(document, preset),
      },
    ],
  });
  return Packer.toBuffer(doc);
}

module.exports = {
  PAGE,
  CONTENT_WIDTH_TWIPS,
  BODY_FONT,
  HEADING_FONT,
  renderDocxBuffer,
};
