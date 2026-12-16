/**
 * 办公交付文件 API（阶段 5C）。
 *
 * 客户端契约（与 docs/office-files.md §10.3 对齐）：
 *   - fileId 不授予访问权：归属由服务端按该任务已提交清单核对；
 *   - 交付状态 empty / confirming / unavailable / ready 由服务端现算，客户端只展示；
 *   - 下载走与工作区文件相同的鉴权与缓存机制；正文不写进聊天历史。
 */
import { File, Paths } from 'expo-file-system';

import { API_TOKEN } from '../constants';
import { API_PATHS } from './endpoints';
import { apiErrorFromPayload } from './errors';
import { apiFetch, API_BASE, TIMEOUTS } from './client';

export interface OfficeFileDto {
  fileId: string;
  name: string;
  format: string;
  mime: string;
  sizeBytes: number;
  previewable: boolean;
  previewUrl?: string;
  downloadUrl?: string;
}

export interface OfficeDeliveryDto {
  taskId: string;
  status: string;
  deliveryState: 'empty' | 'confirming' | 'unavailable' | 'ready';
  fileCount: number;
  files: OfficeFileDto[];
  message?: string | null;
  /** 客户端在交付状态查询失败时置 true：卡片显示重试，而不是伪装成不可用。 */
  refreshFailed?: boolean;
}

export interface OfficeWorkbookColumnDto {
  title: string;
  type: string;
  titleTruncated?: boolean;
}

export interface OfficeWorkbookSheetDto {
  sheetIndex: number;
  name: string;
  rowCount: number;
  columnCount: number;
  columns: OfficeWorkbookColumnDto[];
  freezeHeader: boolean;
  autoFilter: boolean;
  hasTotals: boolean;
}

export interface OfficeWorkbookCellDto {
  type: string;
  value: string | number | boolean;
  text: string;
  truncated?: boolean;
}

export interface OfficeWorkbookTotalDto {
  op: string;
  type: string;
  value: string | number;
  text: string;
}

export interface OfficeSheetWindowDto {
  version: string;
  sheetIndex: number;
  rowOffset: number;
  colOffset: number;
  windowRows: number;
  windowColumns: number;
  rowCount: number;
  columnCount: number;
  columns: OfficeWorkbookColumnDto[];
  rows: (OfficeWorkbookCellDto | null)[][];
  totals?: (OfficeWorkbookTotalDto | null)[] | null;
  nextRowOffset: number | null;
  nextColOffset: number | null;
}

export interface OfficePreviewDto {
  fileId: string;
  name: string;
  format: string;
  mime: string;
  sizeBytes: number;
  kind: 'text' | 'table' | 'workbook';
  text?: string;
  columns?: string[];
  rows?: string[][];
  truncated: boolean;
  rowCount?: number;
  columnCount?: number;
  bytes?: number;
  /** DOCX 摘要提示（内容摘要，排版以下载文件为准）。 */
  note?: string;
  /** XLSX 轻量摘要：不透明版本与工作表摘要（不含行数据）。 */
  version?: string;
  sheets?: OfficeWorkbookSheetDto[];
}

export interface OfficeSaveDto {
  ok?: boolean;
  path: string;
  name?: string;
  size?: number;
  fileId?: string;
  idempotent?: boolean;
}

export interface OfficeTaskDto {
  taskId: string;
  taskType: string;
  status: string;
  parentSessionId: string | null;
  parentMessageId: string | null;
  errorCode: string | null;
  expectedDeliverables: string[] | null;
}

async function jsonRequest<T>(response: Response, fallback: string): Promise<T> {
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) throw apiErrorFromPayload(payload, response.status, fallback);
  return payload as T;
}

/** 列表是权威数据源：SSE 只负责触发刷新。 */
export async function listTaskOfficeFiles(taskId: string): Promise<OfficeDeliveryDto> {
  const response = await apiFetch(API_PATHS.agentTaskOfficeFiles(taskId));
  return jsonRequest<OfficeDeliveryDto>(response, '读取交付文件失败');
}

export async function previewTaskOfficeFile(
  taskId: string,
  fileId: string
): Promise<OfficePreviewDto> {
  const response = await apiFetch(API_PATHS.agentTaskOfficeFilePreview(taskId, fileId));
  return jsonRequest<OfficePreviewDto>(response, '读取预览失败');
}

// ---- 阶段 6B+2：分页预览（docx） ----

export interface OfficePagePreviewPageDto {
  page: number;
  widthPt: number;
  heightPt: number;
  aspectRatio: number;
}

/**
 * 分页预览状态。字段与服务端 page-service 响应一一对应：
 *   preparing → 202 + retryAfterMs，客户端继续轮询 status 并续租；
 *   ready     → pages 提供页数与每页比例；
 *   failed / unsupported → reason/code 说明降级原因。
 */
export interface OfficePagePreviewDto {
  status: 'preparing' | 'ready' | 'failed' | 'unsupported';
  version: string | null;
  pageCount?: number | null;
  pages?: OfficePagePreviewPageDto[];
  pageRatios?: number[];
  searchable?: boolean;
  widths?: number[];
  retryAfterMs?: number;
  leaseTtlMs?: number;
  reason?: string;
  code?: string;
  retryable?: boolean;
  message?: string;
  engine?: { name: string; version: string };
  fontVersion?: string;
  degraded?: string | null;
}

export interface OfficePagePreviewSearchDto {
  version: string | null;
  results: Array<{
    page: number;
    snippets: Array<{
      text: string;
      boxes?: Array<{ x: number; y: number; width: number; height: number }>;
    }>;
  }>;
  nextCursor: string | null;
  truncated: boolean;
  searchable: boolean;
}

/** 发起/重试准备：缓存命中直接 200 ready，否则 202 preparing。 */
export async function prepareTaskOfficeFilePagePreview(
  taskId: string,
  fileId: string
): Promise<OfficePagePreviewDto> {
  const response = await apiFetch(API_PATHS.agentTaskOfficeFilePagePreview(taskId, fileId), {
    method: 'POST',
    // 首次打开可能触发一次 LibreOffice 排版（服务端预算 60s），轮询本身很快。
    timeoutMs: TIMEOUTS.upload,
  });
  return jsonRequest<OfficePagePreviewDto>(response, '分页预览准备失败');
}

/** 查询状态：preparing 期间同时承担阅读租约续期。 */
export async function getTaskOfficeFilePagePreview(
  taskId: string,
  fileId: string
): Promise<OfficePagePreviewDto> {
  const response = await apiFetch(API_PATHS.agentTaskOfficeFilePagePreview(taskId, fileId), {
    timeoutMs: TIMEOUTS.upload,
  });
  return jsonRequest<OfficePagePreviewDto>(response, '读取分页预览状态失败');
}

export async function searchTaskOfficeFilePagePreview(
  taskId: string,
  fileId: string,
  q: string,
  options: { cursor?: string | null; version?: string | null } = {}
): Promise<OfficePagePreviewSearchDto> {
  const response = await apiFetch(
    API_PATHS.agentTaskOfficeFilePagePreviewSearch(taskId, fileId, q, options)
  );
  return jsonRequest<OfficePagePreviewSearchDto>(response, '搜索预览内容失败');
}

/** 页图字节：web 侧转 Blob URL，原生侧写缓存文件（见 adapter）。 */
export async function fetchTaskOfficeFilePagePreviewImage(
  taskId: string,
  fileId: string,
  options: { page: number; width: number; version?: string | null }
): Promise<Blob> {
  const response = await apiFetch(
    API_PATHS.agentTaskOfficeFilePagePreviewImage(
      taskId,
      fileId,
      options.page,
      options.width,
      options.version ?? null
    ),
    // 页图渲染走服务端共享槽位，首次可能排队；给足预算但不阻塞 UI。
    { timeoutMs: TIMEOUTS.upload }
  );
  if (!response.ok) {
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    throw apiErrorFromPayload(payload, response.status, '读取预览页失败');
  }
  return response.blob();
}

export async function downloadTaskOfficeFile(
  taskId: string,
  fileId: string
): Promise<Uint8Array> {
  const response = await apiFetch(API_PATHS.agentTaskOfficeFileDownload(taskId, fileId), {
    timeoutMs: TIMEOUTS.upload,
  });
  if (!response.ok) {
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    throw apiErrorFromPayload(payload, response.status, '下载文件失败');
  }
  return new Uint8Array(await response.arrayBuffer());
}

/** 原生端流式下载：由原生网络栈写入缓存文件，正文不进 JS 内存。 */
export async function downloadTaskOfficeFileToCache(
  taskId: string,
  fileId: string,
  fileName: string
): Promise<File> {
  const destination = new File(Paths.cache, fileName);
  return File.downloadFileAsync(
    `${API_BASE}${API_PATHS.agentTaskOfficeFileDownload(taskId, fileId)}`,
    destination,
    {
      headers: { Authorization: `Bearer ${API_TOKEN}` },
      // 允许覆盖同名缓存文件，重复打开不会因 DestinationAlreadyExists 失败
      idempotent: true,
    }
  );
}

/**
 * 另存到工作区。同名同内容 → 幂等返回同一副本（idempotent=true）；
 * 同名异内容 → 409 office_save_conflict，客户端提示改名，绝不静默覆盖。
 */
export async function saveTaskOfficeFileToWorkspace(
  taskId: string,
  fileId: string,
  options: { directory?: string; name?: string } = {}
): Promise<OfficeSaveDto> {
  const response = await apiFetch(API_PATHS.agentTaskOfficeFileSave(taskId, fileId), {
    method: 'POST',
    timeoutMs: TIMEOUTS.upload,
    // 409 冲突体里有 existingPath，需要交给调用方生成改名建议。
    allowErrorStatus: true,
    body: JSON.stringify({
      ...(options.directory ? { directory: options.directory } : {}),
      ...(options.name ? { name: options.name } : {}),
    }),
  });
  if (!response.ok) {
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    const error = apiErrorFromPayload(payload, response.status, '另存到工作区失败');
    // 同名冲突需要把服务端给出的已存在路径带到 UI，才能基于冲突文件名给改名建议；
    // 统一 ApiError 只保留通用字段，这里按接口语义补一个可选字段。
    if (payload && typeof payload === 'object') {
      const existingPath = (payload as { existingPath?: unknown }).existingPath;
      if (typeof existingPath === 'string') Object.assign(error, { existingPath });
    }
    throw error;
  }
  return (await response.json()) as OfficeSaveDto;
}

/**
 * 读取服务端能力开关（GET / 的 capabilities）。客户端绝不读服务端环境变量：
 * 入口显隐完全由 officeTools 决定；officeFormats 决定可选的制作格式。
 * 老服务没有 officeFormats 时返回 null，调用方回落到 5C 的三种格式。
 * 6B+3：capabilities.pagePreview 与客户端支持取交集后归一；字段缺失返回 null（保守退回摘要）。
 */
export interface ServerCapabilities {
  officeTools: boolean;
  officeFormats: string[] | null;
  pagePreview: OfficePagePreviewCapabilities | null;
  /** 阶段 6C3：XLSX 只读能力（与 officeTools/生成开关独立）；老服务缺字段为 null。 */
  workbookPreview: OfficeWorkbookPreviewCapabilities | null;
}

/** 阶段 6C3：客户端支持的工作簿格式与本地上限（能力与本地上限取较小值）。 */
export const CLIENT_OFFICE_WORKBOOK_FORMATS = ['xlsx'] as const;
export const CLIENT_OFFICE_WORKBOOK_LIMITS = Object.freeze({
  maxRows: 100,
  maxColumns: 32,
  maxCells: 2000,
  defaultRowOffset: 0,
  defaultRowLimit: 50,
  defaultColOffset: 0,
  defaultColLimit: 12,
});

export interface OfficeWorkbookPreviewCapabilities {
  available: boolean;
  usable: boolean;
  formats: string[];
  maxRows: number;
  maxColumns: number;
  maxCells: number;
}

function positiveInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}

/**
 * 归一 capabilities.workbookPreview：字段缺失/非对象返回 null（旧服务不发窗口请求）。
 * 格式与客户端支持取交集（仅 xlsx）；各项上限与服务端声明取较小值。
 */
export function parseWorkbookPreviewCapabilities(
  raw: unknown
): OfficeWorkbookPreviewCapabilities | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const source = raw as Record<string, unknown>;
  if (typeof source.available !== 'boolean' || !Array.isArray(source.formats)) return null;
  const allowed = new Set<string>(CLIENT_OFFICE_WORKBOOK_FORMATS);
  const formats = Array.from(
    new Set(
      (source.formats as unknown[])
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim().toLowerCase())
        .filter((item) => allowed.has(item))
    )
  );
  const maxRows = Math.min(
    CLIENT_OFFICE_WORKBOOK_LIMITS.maxRows,
    positiveInteger(source.maxRows) ?? CLIENT_OFFICE_WORKBOOK_LIMITS.maxRows
  );
  const maxColumns = Math.min(
    CLIENT_OFFICE_WORKBOOK_LIMITS.maxColumns,
    positiveInteger(source.maxColumns) ?? CLIENT_OFFICE_WORKBOOK_LIMITS.maxColumns
  );
  const maxCells = Math.min(
    CLIENT_OFFICE_WORKBOOK_LIMITS.maxCells,
    positiveInteger(source.maxCells) ?? CLIENT_OFFICE_WORKBOOK_LIMITS.maxCells
  );
  const available = source.available === true;
  return {
    available,
    formats,
    maxRows,
    maxColumns,
    maxCells,
    usable: available && formats.length > 0 && maxRows > 0 && maxColumns > 0 && maxCells > 0,
  };
}

export async function fetchTaskOfficeFileSheetWindow(
  taskId: string,
  fileId: string,
  params: {
    version: string;
    sheetIndex: number;
    rowOffset: number;
    rowLimit: number;
    colOffset: number;
    colLimit: number;
    signal?: AbortSignal;
  }
): Promise<OfficeSheetWindowDto> {
  const response = await apiFetch(
    API_PATHS.agentTaskOfficeFileSheetWindow(taskId, fileId, {
      version: params.version,
      sheetIndex: params.sheetIndex,
      rowOffset: params.rowOffset,
      rowLimit: params.rowLimit,
      colOffset: params.colOffset,
      colLimit: params.colLimit,
    }),
    { signal: params.signal }
  );
  return jsonRequest<OfficeSheetWindowDto>(response, '读取工作表数据失败');
}

/** 客户端支持的页图宽度（与服务端 ALLOWED_WIDTHS 对齐）。 */
export const CLIENT_OFFICE_PAGE_WIDTHS = [960, 1600] as const;
/** 客户端支持分页阅读的格式。 */
export const CLIENT_OFFICE_PAGE_FORMATS = ['docx'] as const;

export interface OfficePagePreviewCapabilities {
  enabled: boolean;
  available: boolean;
  formats: string[];
  widths: number[];
  search: boolean;
  leaseTtlMs: number | null;
  retryAfterMs: number | null;
  reason: string | null;
  /** 服务端声明与客户端支持的最终交集是否可用。 */
  usable: boolean;
}

function positiveFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

/** 归一 capabilities.pagePreview：字段缺失/类型不符保守返回 null。 */
export function parsePagePreviewCapabilities(raw: unknown): OfficePagePreviewCapabilities | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const source = raw as Record<string, unknown>;
  if (typeof source.enabled !== 'boolean' || typeof source.available !== 'boolean') {
    // 关键字段缺失：不猜开启，保守退回摘要。
    return null;
  }
  const rawFormats = Array.isArray(source.formats) ? source.formats : [];
  const formats = rawFormats
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim().toLowerCase())
    .filter((item) => (CLIENT_OFFICE_PAGE_FORMATS as readonly string[]).includes(item));
  const rawWidths = Array.isArray(source.widths) ? source.widths : [];
  const widths = rawWidths
    .filter(
      (item): item is number =>
        typeof item === 'number' &&
        Number.isInteger(item) &&
        (CLIENT_OFFICE_PAGE_WIDTHS as readonly number[]).includes(item)
    );
  const enabled = source.enabled === true;
  const available = source.available === true;
  const search = source.search === true;
  return {
    enabled,
    available,
    formats: Array.from(new Set(formats)),
    widths: Array.from(new Set(widths)),
    search,
    leaseTtlMs: positiveFiniteNumber(source.leaseTtlMs),
    retryAfterMs: positiveFiniteNumber(source.retryAfterMs),
    reason: typeof source.reason === 'string' && source.reason ? source.reason : null,
    usable: enabled && available && formats.length > 0 && widths.length > 0,
  };
}

export async function fetchServerCapabilities(): Promise<ServerCapabilities> {
  const response = await apiFetch('/');
  const payload = (await jsonRequest<Record<string, unknown>>(response, '读取服务信息失败')) as {
    capabilities?: {
      officeTools?: unknown;
      officeFormats?: unknown;
      pagePreview?: unknown;
      workbookPreview?: unknown;
    };
  };
  const rawFormats = payload?.capabilities?.officeFormats;
  const officeFormats = Array.isArray(rawFormats)
    ? rawFormats
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => item.trim().toLowerCase())
    : null;
  return {
    officeTools: payload?.capabilities?.officeTools === true,
    officeFormats,
    pagePreview: parsePagePreviewCapabilities(payload?.capabilities?.pagePreview),
    workbookPreview: parseWorkbookPreviewCapabilities(payload?.capabilities?.workbookPreview),
  };
}

/** 分页预览状态响应（服务端契约见 docs/office-preview-service.md §1）。 */
export interface OfficePagePreviewPageMetaDto {
  page?: unknown;
  widthPt?: unknown;
  heightPt?: unknown;
  aspectRatio?: unknown;
}

export interface OfficePagePreviewStatusDto {
  status?: unknown;
  version?: unknown;
  pageCount?: unknown;
  pages?: unknown;
  pageRatios?: unknown;
  searchable?: unknown;
  widths?: unknown;
  retryAfterMs?: unknown;
  leaseTtlMs?: unknown;
  reason?: unknown;
  code?: unknown;
  retryable?: unknown;
  message?: unknown;
  degraded?: unknown;
  format?: unknown;
}

export interface OfficePagePreviewPrepareResponse {
  httpStatus: number;
  dto: OfficePagePreviewStatusDto;
}

export interface OfficePagePreviewSearchDto {
  version?: unknown;
  results?: unknown;
  nextCursor?: unknown;
  truncated?: unknown;
  searchable?: unknown;
}

export type OfficePagePreviewPageFetchResult =
  | { kind: 'not_modified'; etag: string | null }
  | {
      kind: 'image';
      bytes: ArrayBuffer;
      etag: string | null;
      width: number | null;
      height: number | null;
      version: string | null;
    };

function headerInt(response: Response, name: string): number | null {
  const raw = response.headers?.get?.(name);
  if (!raw) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function isPngBytes(buffer: ArrayBuffer): boolean {
  if (!buffer || buffer.byteLength < 8) return false;
  const bytes = new Uint8Array(buffer, 0, 8);
  return (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  );
}

/** POST /page-preview：首次打开或显式重试（202 准备中 / 200 已就绪）。 */
export async function prepareTaskOfficePagePreview(
  taskId: string,
  fileId: string,
  options: { signal?: AbortSignal } = {}
): Promise<OfficePagePreviewPrepareResponse> {
  const response = await apiFetch(API_PATHS.agentTaskOfficeFilePagePreview(taskId, fileId), {
    method: 'POST',
    signal: options.signal,
  });
  const dto = await jsonRequest<OfficePagePreviewStatusDto>(response, '准备分页预览失败');
  return { httpStatus: response.status, dto };
}

/** GET /page-preview：查询准备状态（准备中轮询会续租）。 */
export async function getTaskOfficePagePreview(
  taskId: string,
  fileId: string,
  options: { signal?: AbortSignal } = {}
): Promise<OfficePagePreviewStatusDto> {
  const response = await apiFetch(API_PATHS.agentTaskOfficeFilePagePreview(taskId, fileId), {
    signal: options.signal,
  });
  return jsonRequest<OfficePagePreviewStatusDto>(response, '读取分页预览状态失败');
}

/**
 * GET /page-preview/pages/:page：按页取 PNG。
 * PNG 走 arrayBuffer（绝不 json 解码）；304 仅返回 not_modified，由调用方决定是否复用本地资源。
 */
// An aborted fetch can still be draining when a new page is requested.
// Hold its slot until the response body has settled, even across reader opens.
const pendingPageReads = new Set<Promise<void>>();

export async function fetchTaskOfficePagePreviewPage(
  taskId: string,
  fileId: string,
  params: {
    page: number;
    width: number;
    version: string;
    lowMemory?: boolean;
    etag?: string | null;
    signal?: AbortSignal;
  }
): Promise<OfficePagePreviewPageFetchResult> {
  const limit = params.lowMemory ? 1 : 2;
  while (pendingPageReads.size >= limit && !params.signal?.aborted) {
    await Promise.race(pendingPageReads);
  }
  if (params.signal?.aborted) {
    throw Object.assign(new Error('Page request cancelled'), { name: 'AbortError' });
  }
  let release!: () => void;
  const slot = new Promise<void>((done) => { release = done; });
  pendingPageReads.add(slot);
  try {
    return await readPageImage(taskId, fileId, params);
  } finally {
    pendingPageReads.delete(slot);
    release();
  }
}

async function readPageImage(
  taskId: string,
  fileId: string,
  params: Parameters<typeof fetchTaskOfficePagePreviewPage>[2]
): Promise<OfficePagePreviewPageFetchResult> {
  const headers: Record<string, string> = {};
  if (params.etag) headers['If-None-Match'] = params.etag;
  const response = await apiFetch(
    API_PATHS.agentTaskOfficeFilePagePreviewPage(
      taskId,
      fileId,
      params.page,
      params.width,
      params.version
    ),
    {
      signal: params.signal,
      headers,
      allowErrorStatus: true,
    }
  );
  if (response.status === 304) {
    return { kind: 'not_modified', etag: response.headers?.get?.('etag') || params.etag || null };
  }
  if (response.ok) {
    const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
    if (!contentType.startsWith('image/png')) {
      // 服务端错误被代理包装成 200 JSON 时不能当图片解码。
      let payload: unknown = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      throw apiErrorFromPayload(payload, response.status || 502, '预览页图格式异常');
    }
    const bytes = await response.arrayBuffer();
    if (!isPngBytes(bytes)) {
      throw apiErrorFromPayload(
        { error: '预览页图格式异常', code: 'office_preview_page_invalid' },
        response.status || 502,
        '预览页图格式异常'
      );
    }
    return {
      kind: 'image',
      bytes,
      etag: response.headers?.get?.('etag') || null,
      width: headerInt(response, 'x-preview-width'),
      height: headerInt(response, 'x-preview-height'),
      version: response.headers?.get?.('x-preview-version') || null,
    };
  }
  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  throw apiErrorFromPayload(payload, response.status, '读取预览页图失败');
}

/** GET /page-preview/search：按页返回有限片段与可选定位框（搜索词不落日志）。 */
export async function searchTaskOfficePagePreview(
  taskId: string,
  fileId: string,
  params: {
    query: string;
    version: string;
    cursor?: string | null;
    signal?: AbortSignal;
  }
): Promise<OfficePagePreviewSearchDto> {
  const response = await apiFetch(
    API_PATHS.agentTaskOfficeFilePagePreviewSearch(
      taskId,
      fileId,
      params.query,
      params.version,
      params.cursor ?? null
    ),
    { signal: params.signal }
  );
  return jsonRequest<OfficePagePreviewSearchDto>(response, '搜索文档失败');
}
