/**
 * 办公交付数据源（阶段 5C）。
 *
 * 六态卡片规则（与 docs/office-files.md §10.3/§10.5 对齐）：
 *   制作中（任务未终态）/ 文件确认中（confirming）/ 制作完成（ready）/
 *   制作失败（failed）/ 已取消（cancelled/timed_out）/ 文件不可用（unavailable）。
 *
 * 数据纪律：
 *   - 查询接口是权威数据源，SSE 只触发刷新；
 *   - 任务与会话的关联来自服务端持久化的 parentSessionId / parentMessageId，
 *     绝不通过匹配模型回复文本来判断是否生成了文件；
 *   - 客户端只拿 fileId 与交付状态，不接触服务端文件路径；
 *   - 制作入口显隐完全由服务端能力信息决定，客户端不读环境变量。
 */
import * as Sharing from 'expo-sharing';
import { File, Paths } from 'expo-file-system';
import { Platform } from 'react-native';

import type {
  V9OfficeDeliveryView,
  V9OfficeFileFormat,
  V9OfficeFileView,
  V9OfficePagePreviewSearch,
  V9OfficePagePreviewView,
  V9OfficePreviewView,
  V9OfficeSource,
  V9OfficeTaskCreated,
  V9OfficeTemplate,
} from '../../app/v9/backend/types';
import {
  downloadTaskOfficeFile,
  downloadTaskOfficeFileToCache,
  fetchServerCapabilities,
  fetchTaskOfficeFilePagePreviewImage,
  getTaskOfficeFilePagePreview,
  listTaskOfficeFiles,
  prepareTaskOfficeFilePagePreview,
  previewTaskOfficeFile,
  saveTaskOfficeFileToWorkspace,
  searchTaskOfficeFilePagePreview,
  type OfficeDeliveryDto,
  type OfficePagePreviewDto,
  type OfficePreviewDto,
  type OfficeTaskDto,
  type ServerCapabilities,
} from '../api/office-files';
import { API_PATHS } from '../api/endpoints';
import { API_BASE, apiFetch } from '../api/client';
import { API_TOKEN } from '../constants';
import { subscribeAgentResults } from '../agent-results-stream';
import { parseResultFrame } from './tasks';
import { formatFileSize } from './format';
import { isLive } from './live';

export const OFFICE_TASK_TYPE = 'office.file.generate';

/** 卡片六态：界面唯一的状态口径，由 toOfficeDeliveryView 归一。 */
export type OfficeDeliveryCardState =
  | 'making'
  | 'confirming'
  | 'ready'
  | 'failed'
  | 'cancelled'
  | 'unavailable';

export const OFFICE_DELIVERY_STATE_LABEL: Record<OfficeDeliveryCardState, string> = {
  making: '制作中',
  confirming: '文件确认中',
  ready: '制作完成',
  failed: '制作失败',
  cancelled: '已取消',
  unavailable: '文件不可用',
};

/** 每种状态给用户的一句话提示；服务端 message 更具体时优先用服务端的。 */
const CARD_STATE_HINT: Record<OfficeDeliveryCardState, string> = {
  making: '文件正在制作，完成后会出现在这里。',
  confirming: '文件确认中，请稍后刷新。',
  ready: '文件已生成，可预览或下载。',
  failed: '制作未完成，可以重新发起制作。',
  cancelled: '任务已取消，未生成文件。',
  unavailable: '交付文件不可用（缺失或损坏），请重新制作。',
};

/** 任务终态 → 卡片状态（进行中任务一律「制作中」）。 */
function taskStateOf(status: string): 'terminal' | 'active' {
  return status === 'completed' ||
    status === 'failed' ||
    status === 'cancelled' ||
    status === 'timed_out'
    ? 'terminal'
    : 'active';
}

/** 失败原因的界面文案；office_delivery_missing 是最常见的契约拦截。 */
function failureText(
  task: Pick<OfficeTaskDto, 'errorCode'>,
  delivery: OfficeDeliveryDto
): string {
  if (task.errorCode === 'office_delivery_missing') {
    return '任务没有生成需要的文件就被判定完成，已被服务端拦截。';
  }
  if (delivery.message) return delivery.message;
  return CARD_STATE_HINT.failed;
}

/**
 * 任务记录 + 交付查询结果 → 卡片视图。
 * 只有 taskType 匹配的任务才会进到这里（调用方过滤）。
 */
export function toOfficeDeliveryView(
  task: OfficeTaskDto,
  delivery: OfficeDeliveryDto
): V9OfficeDeliveryView {
  const taskState = taskStateOf(task.status);
  let state: OfficeDeliveryCardState;
  let message: string;

  if (taskState === 'active') {
    state = 'making';
    message = CARD_STATE_HINT.making;
  } else if (task.status === 'completed') {
    if (delivery.deliveryState === 'ready') {
      state = 'ready';
      message = CARD_STATE_HINT.ready;
    } else if (delivery.deliveryState === 'confirming') {
      state = 'confirming';
      message = delivery.message || CARD_STATE_HINT.confirming;
    } else {
      // completed 但 empty / unavailable：交付承诺没有兑现，按不可用处理。
      state = 'unavailable';
      message = delivery.message || CARD_STATE_HINT.unavailable;
    }
  } else if (task.status === 'failed') {
    state = 'failed';
    message = failureText(task, delivery);
  } else {
    // cancelled / timed_out
    state = 'cancelled';
    message = CARD_STATE_HINT.cancelled;
  }

  const files: V9OfficeFileView[] =
    state === 'ready'
      ? delivery.files.map((file) => ({
          fileId: file.fileId,
          name: file.name,
          format: file.format,
          mime: file.mime,
          sizeBytes: file.sizeBytes,
          sizeLabel: formatFileSize(file.sizeBytes),
          previewable: file.previewable === true,
        }))
      : [];

  return {
    taskId: task.taskId,
    taskType: task.taskType,
    state,
    stateLabel: OFFICE_DELIVERY_STATE_LABEL[state],
    message,
    fileCount: files.length,
    files,
    // 任务 → 原消息的持久关联：任务中心与聊天卡片都据此定位制作入口。
    parentMessageId: task.parentMessageId ?? null,
    refreshFailed: delivery.refreshFailed === true,
  };
}

/** 预览 DTO → 视图；CSV 行列截断信息透传，由界面渲染截断提示。 */
export function toOfficePreviewView(dto: OfficePreviewDto): V9OfficePreviewView {
  return {
    fileId: dto.fileId,
    name: dto.name,
    format: dto.format,
    mime: dto.mime,
    sizeBytes: dto.sizeBytes,
    sizeLabel: formatFileSize(dto.sizeBytes),
    kind: dto.kind === 'table' ? 'table' : 'text',
    text: dto.text,
    columns: Array.isArray(dto.columns) ? dto.columns : [],
    rows: Array.isArray(dto.rows) ? dto.rows : [],
    truncated: dto.truncated === true,
    rowCount: dto.rowCount ?? 0,
    columnCount: dto.columnCount ?? 0,
    note: typeof dto.note === 'string' ? dto.note : undefined,
  };
}

/** 预览截断提示文案：下载始终是完整原件。 */
export function previewTruncateNote(preview: V9OfficePreviewView): string {
  if (!preview.truncated) return '';
  if (preview.kind === 'table') {
    return `预览仅显示前 100 行 / 30 列（共 ${preview.rowCount ?? 0} 行），下载可获取完整原件。`;
  }
  return '预览仅显示前 64 KB，下载可获取完整原件。';
}

/** 分页预览 DTO → 视图；服务端老版本没有字段时补默认值，界面不读 undefined。 */
export function toPagePreviewView(dto: OfficePagePreviewDto): V9OfficePagePreviewView {
  const pages = Array.isArray(dto.pages)
    ? dto.pages.filter(
        (page) =>
          page &&
          Number.isInteger(page.page) &&
          Number.isFinite(page.aspectRatio) &&
          page.aspectRatio > 0
      )
    : [];
  const ratios = Array.isArray(dto.pageRatios)
    ? dto.pageRatios.filter((ratio) => Number.isFinite(ratio) && ratio > 0)
    : pages.map((page) => page.aspectRatio);
  return {
    status: dto.status,
    version: dto.version ?? null,
    pageCount: Number.isFinite(dto.pageCount) ? Number(dto.pageCount) : pages.length,
    pages,
    pageRatios: ratios.length === pages.length ? ratios : pages.map((page) => page.aspectRatio),
    searchable: dto.searchable === true,
    widths:
      Array.isArray(dto.widths) && dto.widths.length
        ? dto.widths.filter((width) => Number.isFinite(width) && width > 0)
        : [960],
    retryAfterMs: Number.isFinite(dto.retryAfterMs) ? dto.retryAfterMs : undefined,
    leaseTtlMs: Number.isFinite(dto.leaseTtlMs) ? dto.leaseTtlMs : undefined,
    engine: dto.engine,
    fontVersion: dto.fontVersion,
    degraded: dto.degraded ?? null,
    reason: dto.reason,
    code: dto.code,
    retryable: dto.retryable,
    message: dto.message,
  };
}

/**
 * 页图 URL 缓存：web 用 Blob URL（页图接口需要 Authorization 头，
 * <img> 带不了），原生下载到缓存文件。最多留 30 页，超出按插入顺序回收。
 */
const PAGE_IMAGE_CACHE_MAX = 30;
const pageImageCache = new Map<string, string>();

function rememberPageImage(key: string, url: string): string {
  if (pageImageCache.size >= PAGE_IMAGE_CACHE_MAX) {
    const oldest = pageImageCache.keys().next().value;
    if (oldest) {
      const oldUrl = pageImageCache.get(oldest);
      pageImageCache.delete(oldest);
      if (oldUrl && Platform.OS === 'web') {
        try {
          URL.revokeObjectURL(oldUrl);
        } catch {
          /* 旧 URL 已失效时忽略 */
        }
      }
    }
  }
  pageImageCache.set(key, url);
  return url;
}

async function loadPagePreviewImage(
  taskId: string,
  fileId: string,
  options: { page: number; width: number; version?: string | null }
): Promise<string> {
  const key = `${taskId}:${fileId}:${options.version ?? ''}:${options.width}:${options.page}`;
  const cached = pageImageCache.get(key);
  if (cached) return cached;

  if (Platform.OS === 'web') {
    const blob = await fetchTaskOfficeFilePagePreviewImage(taskId, fileId, options);
    return rememberPageImage(key, URL.createObjectURL(blob));
  }
  // 原生：页图接口同样要鉴权头，<Image> 的 source headers 在部分容器不可靠，
  // 直接落到缓存文件再返回 file:// URI。
  const version = options.version ? `-${options.version}` : '';
  const destination = new File(
    Paths.cache,
    `office-preview-${fileId}${version}-${options.page}-${options.width}.png`
  );
  const downloaded = await File.downloadFileAsync(
    `${API_BASE}${API_PATHS.agentTaskOfficeFilePagePreviewImage(
      taskId,
      fileId,
      options.page,
      options.width,
      options.version ?? null
    )}`,
    destination,
    { headers: { Authorization: `Bearer ${API_TOKEN}` }, idempotent: true }
  );
  return rememberPageImage(key, downloaded.uri);
}

/** 制作请求的载荷构造：幂等键由调用方持有，重试必须复用同一个值。 */
export interface OfficeComposeInput {
  sessionId: string;
  parentMessageId: string | null;
  goal: string;
  /** 每个期望文件一行：名称与格式写进任务上下文，一次可生成多个文件。 */
  files: { name: string; format: V9OfficeFileFormat; template?: V9OfficeTemplate }[];
  clientMessageId: string;
}

/**
 * 制作入口在聊天历史里的用户消息正文（P2-1）。
 * 服务端把这段文本按 clientMessageId 幂等落盘，任务与消息因此有真实、可回放的关联；
 * 刷新或历史分页后读到的是同一条消息，而不是仅存在于内存里的临时气泡。
 */
export function officeParentMessageText(input: {
  goal: string;
  files: { name: string }[];
}): string {
  const names = input.files.map((file) => file.name).filter(Boolean);
  const first = `制作文件：${input.goal}`;
  return names.length ? `${first}\n交付文件：${names.join('、')}` : first;
}

export function buildOfficeTaskPayload(input: OfficeComposeInput): {
  agentId: string;
  taskType: string;
  goal: string;
  context: string;
  parentSessionId: string;
  parentMessageId: string | null;
  parentUserText: string;
  idempotencyKey: string;
  outputPlan: { name: string; format: string; template?: string }[];
} {
  const list = input.files.map((file, index) => {
    const template = file.template ? `，模板 ${file.template}` : '';
    return `${index + 1}. ${file.name}（${file.format}${template}）`;
  });
  return {
    agentId: 'executor',
    taskType: OFFICE_TASK_TYPE,
    goal: input.goal,
    // 结构化上下文：执行 Agent 据此调用 office_generate；契约由服务端按
    // 任务类型注入，这里绝不传 expectedDeliverables。
    context: `交付要求：一次生成 ${list.length} 个文件。\n${list.join('\n')}`,
    parentSessionId: input.sessionId,
    // 制作入口没有现成消息：id 由幂等键派生，服务端据此落盘（重试不重复追加）。
    parentMessageId: input.parentMessageId ?? input.clientMessageId,
    parentUserText: officeParentMessageText(input),
    idempotencyKey: input.clientMessageId,
    // 阶段 6A：用户制作计划。服务端据此约束执行者只能交这些文件；
    // 阶段 6B：DOCX 的模板随计划持久化并参与业务指纹。
    // 旧服务忽略该字段，goal/context 仍按 5C 契约保留。
    outputPlan: input.files.map((file) => ({
      name: file.name,
      format: file.format,
      ...(file.template ? { template: file.template } : {}),
    })),
  };
}

/** 同名冲突时给一个不冲突的默认改名建议（用户可再改）。 */
export function nextOfficeFileName(name: string, existing: string[] = []): string {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  let suffix = 2;
  let candidate = `${stem} (${suffix})${ext}`;
  while (existing.includes(candidate) && suffix < 1000) {
    suffix += 1;
    candidate = `${stem} (${suffix})${ext}`;
  }
  return candidate;
}

/** 制作入口显隐：完全由服务端能力信息决定，客户端不读环境变量。 */
export async function isOfficeComposeEnabled(): Promise<boolean> {
  try {
    const capabilities = await fetchServerCapabilities();
    return capabilities.officeTools === true;
  } catch {
    // 能力信息读不到时按关闭处理：入口隐藏，但已交付文件仍可查看与下载。
    return false;
  }
}

/** 老服务没有 officeFormats 时只允许 5C 的三种格式（顺序与旧 UI 一致）。 */
export const DEFAULT_OFFICE_FORMATS = Object.freeze(['txt', 'md', 'csv']);

/** 服务端格式清单 → 可用格式；缺字段回落到 5C 的三种。 */
export function officeFormatsFrom(capabilities: { officeFormats: string[] | null }): string[] {
  if (!capabilities || !Array.isArray(capabilities.officeFormats)) {
    return DEFAULT_OFFICE_FORMATS.slice();
  }
  return capabilities.officeFormats.slice();
}

async function taskDtoOf(taskId: string): Promise<OfficeTaskDto | null> {
  const response = await apiFetch(API_PATHS.agentTask(taskId));
  if (response.status === 404) return null;
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) return null;
  return ((payload as { task?: OfficeTaskDto })?.task ?? null) as OfficeTaskDto | null;
}

async function deliveryViewOfTask(task: OfficeTaskDto): Promise<V9OfficeDeliveryView> {
  try {
    const delivery = await listTaskOfficeFiles(task.taskId);
    return toOfficeDeliveryView(task, delivery);
  } catch {
    // 交付状态查询失败 ≠ 没有文件：保守标记「状态获取失败」，卡片提供重试，
    // 绝不把网络错误伪装成「文件不可用」或「制作失败」。
    return {
      ...toOfficeDeliveryView(task, {
        taskId: task.taskId,
        status: task.status,
        deliveryState: task.status === 'completed' ? 'unavailable' : 'empty',
        fileCount: 0,
        files: [],
      }),
      message: '交付状态读取失败，请点击重试。',
      refreshFailed: true,
    };
  }
}

/** 交付列表默认页大小：服务端按任务类型过滤 + 游标分页，不靠调大 limit 拿全量。 */
const DELIVERY_PAGE_SIZE = 20;
const DELIVERY_PAGE_MAX = 50;

export function createOfficeTaskSource(): V9OfficeSource | undefined {
  if (!isLive()) return undefined;
  // 能力信息一次请求内复用：isEnabled 与 formats 共享同一次 GET /。
  let capabilitiesPromise: Promise<ServerCapabilities> | null = null;
  const capabilities = () => {
    if (!capabilitiesPromise) {
      capabilitiesPromise = fetchServerCapabilities().catch(() => ({
        officeTools: false,
        officeFormats: null,
      }));
    }
    return capabilitiesPromise;
  };
  return {
    async isEnabled() {
      return (await capabilities()).officeTools === true;
    },
    async formats() {
      return officeFormatsFrom(await capabilities());
    },
    async listSessionDeliveries(sessionId, options = {}) {
      const limit = Math.min(
        Math.max(Number(options.limit) || DELIVERY_PAGE_SIZE, 1),
        DELIVERY_PAGE_MAX
      );
      // 服务端按 taskType 过滤：不再先取最近 N 条任务再在客户端筛，
      // 历史交付物不会被普通任务挤出窗口。
      const response = await apiFetch(
        API_PATHS.agentTasksBySession(sessionId, limit, {
          taskType: OFFICE_TASK_TYPE,
          cursor: options.cursor ?? null,
        })
      );
      if (!response.ok) {
        throw new Error('任务列表读取失败');
      }
      const payload = (await response.json()) as {
        tasks?: OfficeTaskDto[];
        nextCursor?: string | null;
      };
      // 服务端已按类型过滤；这里再兜一层，防止旧服务端忽略参数时混入普通任务。
      const officeTasks = (payload?.tasks ?? []).filter(
        (task) => task && task.taskType === OFFICE_TASK_TYPE
      );
      const deliveries = await Promise.all(officeTasks.map((task) => deliveryViewOfTask(task)));
      return {
        deliveries,
        nextCursor:
          typeof payload?.nextCursor === 'string' && payload.nextCursor
            ? payload.nextCursor
            : null,
      };
    },
    async subscribeTaskEvents(sessionId, onEvent, signal) {
      // 复用任务页同一套 SSE（含 snapshot 与退避重连）；这里只做「刷新触发器」，
      // 是否真的刷新由调用方按当前会话的交付任务决定。
      await subscribeAgentResults(sessionId, {
        signal,
        onResult: () => onEvent(parseResultFrame({ type: 'result' })),
        onDeliveryFailed: () => onEvent(parseResultFrame({ type: 'delivery_failed' })),
      });
    },
    async listForTask(taskId) {
      const task = await taskDtoOf(taskId);
      if (!task || task.taskType !== OFFICE_TASK_TYPE) return null;
      return deliveryViewOfTask(task);
    },
    async preview(taskId, fileId) {
      return toOfficePreviewView(await previewTaskOfficeFile(taskId, fileId));
    },
    async pagePreview(taskId, fileId) {
      return toPagePreviewView(await prepareTaskOfficeFilePagePreview(taskId, fileId));
    },
    async pagePreviewStatus(taskId, fileId) {
      return toPagePreviewView(await getTaskOfficeFilePagePreview(taskId, fileId));
    },
    async pagePreviewImage(taskId, fileId, options) {
      return loadPagePreviewImage(taskId, fileId, options);
    },
    async searchPagePreview(taskId, fileId, query, options = {}) {
      const dto = await searchTaskOfficeFilePagePreview(taskId, fileId, query, options);
      return {
        version: dto.version ?? null,
        results: Array.isArray(dto.results) ? dto.results : [],
        nextCursor: dto.nextCursor ?? null,
        truncated: dto.truncated === true,
        searchable: dto.searchable !== false,
      } satisfies V9OfficePagePreviewSearch;
    },
    async download(taskId, fileId, name, mime) {
      if (Platform.OS === 'web') {
        // Web：复用与工作区文件相同的鉴权下载机制（Blob + 临时 URL）。
        const bytes = await downloadTaskOfficeFile(taskId, fileId);
        const buffer = new ArrayBuffer(bytes.byteLength);
        new Uint8Array(buffer).set(bytes);
        const url = URL.createObjectURL(
          new Blob([buffer], { type: mime || 'application/octet-stream' })
        );
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = name;
        anchor.rel = 'noopener';
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 30_000);
        return;
      }
      // 原生：原生网络栈写缓存，正文不进 JS 内存；系统预览或分享。
      const local = await downloadTaskOfficeFileToCache(taskId, fileId, name);
      if (await local.canPreview()) {
        await local.preview({ title: name });
      } else if (await Sharing.isAvailableAsync()) {
        await Sharing.shareAsync(local.uri, { dialogTitle: name });
      } else {
        throw new Error('当前设备无法打开该文件');
      }
    },
    async saveToWorkspace(taskId, fileId, options) {
      const result = await saveTaskOfficeFileToWorkspace(taskId, fileId, options);
      return { path: result.path, idempotent: result.idempotent === true };
    },
    async createTask(input): Promise<V9OfficeTaskCreated> {
      const payload = buildOfficeTaskPayload(input);
      const response = await apiFetch(API_PATHS.agentTaskCreate, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (!response.ok && response.status !== 202) {
        let body: unknown;
        try {
          body = await response.json();
        } catch {
          body = null;
        }
        const detail =
          (body as { error?: string })?.error || `创建制作任务失败（${response.status}）`;
        throw new Error(detail);
      }
      const created = (await response.json()) as {
        task?: { taskId?: string; parentMessageId?: string | null };
        parentMessage?: { id?: string; content?: string; createdAt?: string } | null;
      };
      const message = created?.parentMessage;
      const parentMessage =
        message && typeof message.id === 'string' && message.id
          ? {
              id: message.id,
              content: typeof message.content === 'string' ? message.content : '',
              createdAt:
                typeof message.createdAt === 'string'
                  ? message.createdAt
                  : new Date().toISOString(),
            }
          : null;
      return {
        taskId: created?.task?.taskId ?? '',
        parentMessageId: created?.task?.parentMessageId ?? parentMessage?.id ?? null,
        parentMessage,
      };
    },
  };
}
