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

export interface OfficePreviewDto {
  fileId: string;
  name: string;
  format: string;
  mime: string;
  sizeBytes: number;
  kind: 'text' | 'table';
  text?: string;
  columns?: string[];
  rows?: string[][];
  truncated: boolean;
  rowCount?: number;
  columnCount?: number;
  bytes?: number;
  /** DOCX 摘要提示（内容摘要，排版以下载文件为准）。 */
  note?: string;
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
 */
export interface ServerCapabilities {
  officeTools: boolean;
  officeFormats: string[] | null;
}

export async function fetchServerCapabilities(): Promise<ServerCapabilities> {
  const response = await apiFetch('/');
  const payload = (await jsonRequest<Record<string, unknown>>(response, '读取服务信息失败')) as {
    capabilities?: { officeTools?: unknown; officeFormats?: unknown };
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
  };
}
