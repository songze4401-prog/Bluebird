import { Platform } from 'react-native';

import type {
  V9OfficePagePreviewSearch,
  V9OfficePagePreviewView,
  V9OfficePreviewView,
  V9OfficeSource,
} from '../../backend/types';
import type { V9DocumentPreviewRequest } from '../../desktop/document-preview-bus';

/**
 * 分页阅读器演示数据（仅 URL 开关打开时启用，生产入口不受影响）。
 *
 * 6B+2 后端接口尚未合入 main，界面需要先按契约跑通：这里用本地生成的
 * SVG 页图模拟「已准备完成」的服务端状态，验证缩放、懒加载、页码与搜索。
 * 接口就绪后直接用真实 officeSource，本文件不参与生产路径。
 */
export const DOC_PREVIEW_DEMO_PARAM = 'docPreviewDemo';

export function isDocumentPreviewDemoEnabled(): boolean {
  if (Platform.OS !== 'web' || typeof window === 'undefined') return false;
  try {
    return new URLSearchParams(window.location.search).get(DOC_PREVIEW_DEMO_PARAM) === '1';
  } catch {
    return false;
  }
}

export function createDocumentPreviewDemoRequest(): V9DocumentPreviewRequest {
  return {
    taskId: 'demo-task',
    fileId: 'demo-file',
    name: '产品例会纪要-20261215.docx',
    format: 'docx',
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    sizeLabel: '86 KB',
  };
}

const DEMO_PAGE_COUNT = 7;
const DEMO_VERSION = 'demo-1';
const A4_RATIO = 595 / 842;
const LETTER_RATIO = 612 / 792;

const DEMO_PARAGRAPHS = [
  '上周完成了离线排版链路的主体工作：DOCX 由 LibreOffice 无头模式转成私有 PDF，再按页栅格化为 960 与 1600 两档宽度。',
  '预览服务补齐了租约续期、容量回收与损坏缓存清理，面板关闭后未完成的排版会自动取消，不占用引擎并发。',
  '本周接入分页阅读器：缩放在 75% 到 200% 之间无级调整，页图按视口懒加载，页码支持跳转与滚动联动。',
  '全文搜索按页聚合命中结果，返回文本片段；后续会在页图上叠加高亮框，点击结果直接定位到对应页面。',
  '引擎包体积较大，首次部署需要预置字体并校验版本号；字体缺失时预览降级为摘要，不阻断文件下载。',
];

function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** 生成一页示意排版：标题 + 正文段落 + 页码，用来验证阅读器的缩放与滚动。 */
function demoPageUri(page: number, width: number, height: number): string {
  const margin = Math.round(width * 0.09);
  const fontSize = Math.max(10, Math.round(width * 0.021));
  const lineHeight = Math.round(fontSize * 1.9);
  const titleY = Math.round(height * 0.1);
  const subtitleY = titleY + Math.round(fontSize * 1.8);
  // 首页有标题区，正文从副标题下方开始；其余页按上边距排版。
  const startY = page === 1 ? subtitleY + Math.round(lineHeight * 2) : Math.round(height * 0.12);
  const rows: string[] = [];

  if (page === 1) {
    rows.push(
      `<text x="${margin}" y="${titleY}" font-size="${Math.round(
        fontSize * 2
      )}" font-family="PingFang SC, Microsoft YaHei, sans-serif" fill="#111827">产品例会纪要</text>`,
      `<text x="${margin}" y="${subtitleY}" font-size="${fontSize}" font-family="PingFang SC, Microsoft YaHei, sans-serif" fill="#6b7280">2026-12-15 · 排版预览演示</text>`
    );
  }

  DEMO_PARAGRAPHS.forEach((paragraph, index) => {
    const y = startY + index * (lineHeight * 2.6);
    if (y > height - margin * 2) return;
    // 每段按内容宽度拆成两行示意文字，超出部分裁掉。
    const firstLine = paragraph.slice(0, 34);
    const secondLine = paragraph.slice(34, 68);
    rows.push(
      `<text x="${margin}" y="${y}" font-size="${fontSize}" font-family="PingFang SC, Microsoft YaHei, sans-serif" fill="#1f2937">${escapeXml(
        firstLine
      )}</text>`
    );
    if (secondLine) {
      rows.push(
        `<text x="${margin}" y="${y + lineHeight}" font-size="${fontSize}" font-family="PingFang SC, Microsoft YaHei, sans-serif" fill="#1f2937">${escapeXml(
          secondLine
        )}</text>`
      );
    }
  });

  rows.push(
    `<line x1="${margin}" y1="${height - margin}" x2="${width - margin}" y2="${
      height - margin
    }" stroke="#e5e7eb" stroke-width="1"/>`,
    `<text x="${width / 2}" y="${height - margin + fontSize * 1.6}" font-size="${fontSize}" text-anchor="middle" font-family="PingFang SC, Microsoft YaHei, sans-serif" fill="#9ca3af">第 ${page} 页 / 共 ${DEMO_PAGE_COUNT} 页</text>`
  );

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${Math.round(
    height
  )}" viewBox="0 0 ${width} ${Math.round(height)}"><rect width="100%" height="100%" fill="#ffffff"/>${rows.join(
    ''
  )}</svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function demoPageRatio(page: number): number {
  // 第 4 页用 Letter 比例，确认占位高度按页比例计算而不是固定值。
  return page === 4 ? LETTER_RATIO : A4_RATIO;
}

function demoReadyView(): V9OfficePagePreviewView {
  const pages = Array.from({ length: DEMO_PAGE_COUNT }, (_, index) => {
    const page = index + 1;
    const ratio = demoPageRatio(page);
    return {
      page,
      widthPt: ratio === LETTER_RATIO ? 612 : 595,
      heightPt: ratio === LETTER_RATIO ? 792 : 842,
      aspectRatio: ratio,
    };
  });
  return {
    status: 'ready',
    version: DEMO_VERSION,
    pageCount: DEMO_PAGE_COUNT,
    pages,
    pageRatios: pages.map((page) => page.aspectRatio),
    searchable: true,
    widths: [960, 1600],
    engine: { name: 'demo', version: '1.0' },
    fontVersion: 'demo-fonts',
    degraded: null,
  };
}

function demoSummary(): V9OfficePreviewView {
  return {
    fileId: 'demo-file',
    name: '产品例会纪要-20261215.docx',
    format: 'docx',
    mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    sizeBytes: 88064,
    sizeLabel: '86 KB',
    kind: 'text',
    text: [
      '本文件用于演示桌面端右侧分页阅读器：',
      '· 顶部缩放 75%–200%，页码随滚动更新；',
      '· 页图按视口懒加载，单页失败可单独重试；',
      '· 搜索命中按页聚合，点击结果跳转到对应页。',
      '接入真实服务后，这里的摘要来自 GET office-files/:fileId/preview。',
    ].join('\n'),
    columns: [],
    rows: [],
    truncated: false,
    rowCount: 0,
    columnCount: 0,
  };
}

/** 用演示实现覆盖分页相关方法；其余能力（下载、另存）仍走真实数据源。 */
export function createDocumentPreviewDemoSource(base: V9OfficeSource): V9OfficeSource {
  return {
    ...base,
    pagePreview: async () => demoReadyView(),
    pagePreviewStatus: async () => demoReadyView(),
    pagePreviewImage: async (_taskId, _fileId, options) => {
      const width = options.width > 0 ? options.width : 960;
      const ratio = demoPageRatio(options.page);
      return demoPageUri(options.page, width, Math.round(width / ratio));
    },
    searchPagePreview: async (_taskId, _fileId, query) => {
      const keyword = query.trim();
      const result: V9OfficePagePreviewSearch = {
        version: DEMO_VERSION,
        results: keyword
          ? [
              {
                page: 2,
                snippets: [{ text: `…${keyword}：离线排版链路按 960 / 1600 输出页图…` }],
              },
              {
                page: 5,
                snippets: [{ text: `…字体缺失时${keyword}降级为摘要，不阻断下载…` }],
              },
            ]
          : [],
        nextCursor: null,
        truncated: false,
        searchable: true,
      };
      return result;
    },
    preview: async () => demoSummary(),
  };
}
