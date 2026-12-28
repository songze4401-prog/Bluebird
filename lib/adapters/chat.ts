/**
 * 聊天数据源：历史读取、图片上传、发送、会话定位与新建。
 *
 * 发送超时使用 TIMEOUTS.chat（200s），必须覆盖服务端 Agent 预算：
 * 写死 60s 会让长工具轮在客户端先超时，而服务端继续执行并落盘。
 */
import { FileSystemUploadType, createUploadTask } from 'expo-file-system/legacy';
import { Platform } from 'react-native';

import { parseChatReply, toWebSources, type ParsedChatReply, type ParsedReplyImage } from '../../app/v9/backend/chat-reply';
import type {
  V9ChatSource,
  V9ContextUsageCategory,
  V9ContextUsageView,
  V9HistoryPage,
  V9VideoJobView,
  V9VideoTimelineEvent,
  V9DocumentView,
} from '../../app/v9/backend/types';
import { toAgentSteps } from '../../app/v9/data/agent-steps';
import type { V9ToolStreamEvent } from '../../app/v9/data/agent-steps';
import type { V9ChatMessage, V9ChatRole } from '../../app/v9/data/chat-mock';
import { ApiError } from '../api/errors';
import { apiFetch, TIMEOUTS } from '../api/client';
import { API_PATHS } from '../api/endpoints';
import { getApiBaseUrl, getApiToken, registerApiRequest } from '../api/runtime-config';
import { streamChatRequest } from '../stream';

import { formatChatTime } from './format';
import { isLive } from './live';

type HistoryRow = {
  id?: string;
  role?: string;
  content?: string;
  createdAt?: string;
  /** 服务端落盘的多模态附件；表情包在这里以 {kind:'sticker'} 出现。 */
  attachments?: Array<{
    id?: unknown;
    kind?: unknown;
    mime?: unknown;
    name?: unknown;
    expired?: unknown;
  }>;
  /** Agent 工具执行摘要（历史接口会原样返回）。 */
  toolSteps?: unknown;
  /** 结构化网页出处（历史接口随最后一格消息返回）。 */
  webSources?: unknown;
  /** 语音条元数据：服务端只存自己的音频路径。 */
  voice?: { url?: unknown; muted?: unknown };
};

const VOICE_URL_RE = /^\/voice\/audio\/[a-f0-9]{64}\.wav$/;

/**
 * 原生图片请求使用标准 Bearer header；Web/Electron 保留旧 query 兼容路径，
 * 因浏览器的 img/WebSocket API 无法设置自定义 Authorization header。
 */
function stickerImageUrl(id: string): string {
  const url = `${getApiBaseUrl()}${API_PATHS.stickerImage(id)}`;
  if (Platform.OS !== 'web') return url;
  const token = getApiToken();
  return token ? `${url}?token=${encodeURIComponent(token)}` : url;
}

/**
 * 回复/历史附件 → 可渲染图片。只映射表情包：
 * 普通图片走 /uploads/image，该路由只认 Authorization Header，
 * <Image> 带不了 Header，硬拼 URL 会 401 破图；服务端也已给 expired
 * 标记（贴图仓库物理删除），跳过可避免渲染出永久空白的图片框。
 */
function attachmentsToImages(
  attachments: HistoryRow['attachments']
): ParsedReplyImage[] {
  if (!Array.isArray(attachments)) return [];
  const images: ParsedReplyImage[] = [];
  for (const attachment of attachments) {
    if (!attachment || attachment.kind !== 'sticker') continue;
    if (attachment.expired === true) continue;
    if (typeof attachment.id !== 'string' || !attachment.id) continue;
    images.push({
      uri: stickerImageUrl(attachment.id),
      name: typeof attachment.name === 'string' && attachment.name ? attachment.name : '表情包',
      ...(Platform.OS !== 'web' && getApiToken()
        ? { headers: { Authorization: `Bearer ${getApiToken()}` } }
        : {}),
    });
  }
  return images;
}

/** 给服务端回复补上可渲染的图片地址；没有图片时原样返回。 */
function withReplyImages(reply: ParsedChatReply): ParsedChatReply {
  const images = attachmentsToImages(reply.attachments);
  return images.length ? { ...reply, images } : reply;
}

/**
 * 视频裸流上传的超时窗口。uploadAsync 没有内建超时，弱网 300MB 可能
 * 卡死整个 Promise，这里外层 race 兜底；超过后任务可由服务端启动恢复清理。
 */
const VIDEO_UPLOAD_TIMEOUT_MS = 10 * 60_000;

/**
 * 待确认操作成功后服务端返回的回执行 → 聊天消息（纯函数）。
 * 只接受带 id 与正文的消息；缺字段时返回 null，界面不插入空气泡。
 */
export function toPendingReceiptMessage(value: unknown): V9ChatMessage | null {
  const row = (value ?? {}) as {
    id?: unknown;
    role?: unknown;
    content?: unknown;
    createdAt?: unknown;
  };
  if (typeof row.id !== 'string' || !row.id) return null;
  const text = typeof row.content === 'string' ? row.content : '';
  if (!text.trim()) return null;
  return {
    id: row.id,
    role: row.role === 'user' ? 'user' : 'assistant',
    text,
    time: formatChatTime(typeof row.createdAt === 'string' ? row.createdAt : ''),
  };
}

/**
 * `/history` 响应 → 一页历史（纯函数）。
 *
 * 服务端分页契约：`{ history, hasMore, nextCursor }`，其中 nextCursor 是
 * 本页最早一条的 id。空页时一律把 hasMore 收敛为 false，避免界面反复触发加载。
 */
export function toHistoryPage(payload: unknown): V9HistoryPage {
  const data = (payload ?? {}) as {
    history?: HistoryRow[];
    hasMore?: boolean;
    nextCursor?: string | null;
  };
  const messages = (data.history ?? [])
    .map((row): V9ChatMessage => {
      const images = attachmentsToImages(row.attachments);
      const steps = toAgentSteps(row.toolSteps);
      const webSources = toWebSources(row.webSources);
      const voice =
        row.voice &&
        typeof row.voice.url === 'string' &&
        VOICE_URL_RE.test(row.voice.url)
          ? {
              path: row.voice.url,
              muted: row.voice.muted === true,
            }
          : undefined;
      return {
        id: row.id ?? '',
        role: (row.role === 'user' ? 'user' : 'assistant') as V9ChatRole,
        text: row.content ?? '',
        time: formatChatTime(row.createdAt ?? ''),
        ...(row.createdAt ? { createdAt: row.createdAt } : {}),
        ...(voice ? { voice } : {}),
        ...(images.length
          ? {
              images: images.map(image => ({
                source: { uri: image.uri },
                name: image.name,
                kind: 'sticker' as const,
              })),
            }
          : {}),
        ...(steps ? { steps } : {}),
        ...(webSources ? { webSources } : {}),
      };
    })
    // 子 Agent 结果消息由任务页的 SSE 展示，聊天页不显示。
    // 服务端仍落盘（保留审计 / 历史 / 其它客户端），只在前端过滤。
    .filter((message) => message.text && !message.id.startsWith('bot-result-'));

  return {
    messages,
    hasMore: data.hasMore === true && messages.length > 0,
    nextCursor: data.nextCursor ?? null,
  };
}

async function fetchHistoryPage(sessionId: string, before?: string): Promise<V9HistoryPage> {
  const response = await apiFetch(API_PATHS.history(sessionId, 200, before));
  return toHistoryPage(await response.json());
}

/**
 * `/video/jobs` 响应 → 任务轻量视图（纯函数）。
 *
 * POST 是 202 `{ok, job}`，GET 单个是 `{job: publicView}`，两种都兼容：
 * 只要有 id 就收敛出视图，其余字段缺省不猜测。
 */
export function toVideoJobView(payload: unknown): V9VideoJobView {
  const data = (payload ?? {}) as {
    job?: {
      id?: string;
      status?: string;
      stage?: string;
      progress?: number;
      error?: { code?: string; message?: string } | null;
    };
    id?: string;
    status?: string;
    stage?: string;
    progress?: number;
    error?: { code?: string; message?: string } | null;
  };
  const job = data.job ?? data;
  if (!job.id) throw new Error('video job view missing id');
  return {
    id: job.id,
    status: job.status ?? 'unknown',
    stage: job.stage,
    progress: typeof job.progress === 'number' ? job.progress : undefined,
    error: job.error ?? null,
  };
}

/**
 * `/video/jobs/:id/timeline` 响应 → 时间线事件列表（纯函数）。
 * 服务端字段名是 `timeline`（不是 events）；非法条目直接丢弃不猜。
 */
export function toVideoTimelineEvents(payload: unknown): {
  timeline: V9VideoTimelineEvent[];
  partial: boolean;
} {
  const data = (payload ?? {}) as {
    timeline?: { start?: number; end?: number; text?: string; confidence?: number }[];
    partial?: boolean;
  };
  const events = (data.timeline ?? [])
    .filter(
      (event) =>
        typeof event.start === 'number' &&
        typeof event.end === 'number' &&
        typeof event.text === 'string' &&
        !!event.text
    )
    .map((event) => ({
      start: event.start as number,
      end: event.end as number,
      text: event.text as string,
      confidence: typeof event.confidence === 'number' ? event.confidence : undefined,
    }));
  return { timeline: events, partial: data.partial === true };
}

export function createChatSource(): V9ChatSource | undefined {
  if (!isLive()) return undefined;
  return {
    async recall(sessionId, messageId) {
      const response = await apiFetch(API_PATHS.historyRecall, {
        method: 'POST',
        body: JSON.stringify({ sessionId, messageId }),
        allowErrorStatus: true,
      });
      const result = await response.json();
      const partial = response.status === 503 && result?.partial && result.messagesRecalled;
      if (!partial && (!response.ok || !result?.ok)) {
        throw new ApiError(result?.error || '撤回失败', { status: response.status });
      }
      if (result.sessionId !== sessionId || !Array.isArray(result.removedIds) ||
          !result.removedIds.includes(messageId)) {
        throw new Error('撤回结果不完整，请刷新历史');
      }
      return {
        removedIds: result.removedIds,
        warning: partial ? '消息已撤回，但记忆清理失败，请检查记忆库' : undefined,
      };
    },
    async loadHistory(sessionId: string) {
      return (await fetchHistoryPage(sessionId)).messages;
    },
    async loadHistoryPage(sessionId: string) {
      return fetchHistoryPage(sessionId);
    },
    async loadOlder(sessionId: string, beforeId: string) {
      return fetchHistoryPage(sessionId, beforeId);
    },
    async listStickers() {
      const response = await apiFetch(API_PATHS.stickerRepo);
      const payload: unknown = await response.json();
      const rows = (payload as { stickers?: { id?: string; name?: string }[] })?.stickers ?? [];
      return rows
        .filter((row) => typeof row.id === 'string' && !!row.id)
        .map((row) => ({
          id: row.id as string,
          name: row.name || '表情包',
          imageUrl: stickerImageUrl(row.id as string),
        }));
    },
    async setVoiceMuted(sessionId: string, messageId: string, muted: boolean) {
      await apiFetch(API_PATHS.historyVoice, {
        method: 'PATCH',
        body: JSON.stringify({ sessionId, messageId, muted }),
      });
    },
    async resolvePendingWrite(sessionId: string, confirmationId: string, action: 'confirm' | 'reject') {
      const path =
        action === 'confirm'
          ? API_PATHS.workspacePendingConfirm(confirmationId)
          : API_PATHS.workspacePendingReject(confirmationId);
      try {
        const response = await apiFetch(path, {
          method: 'POST',
          body: JSON.stringify({ sessionId }),
        });
        // 服务端会把执行结果写成一条会话回执；就地插入聊天流，避免用户
        // 只看到「已确认」却看不到输出，也避免模型下一轮重复发起。
        const payload = (await response.json().catch(() => null)) as { receipt?: unknown } | null;
        return toPendingReceiptMessage(payload && payload.receipt);
      } catch (error) {
        // pending 已被处理（404）或已过期/冲突（409）：按已消费收尾，避免按钮「点了没反应」。
        if (error instanceof ApiError && (error.status === 404 || error.status === 409)) return null;
        throw error;
      }
    },
    async sendSticker(sessionId: string, stickerId: string, clientMessageId: string) {
      const response = await apiFetch(API_PATHS.chat, {
        method: 'POST',
        body: JSON.stringify({
          message: '',
          sessionId,
          stickerIds: [stickerId],
          clientMessageId,
        }),
        timeoutMs: TIMEOUTS.chat,
      });
      return withReplyImages(parseChatReply(await response.json()));
    },
    async uploadImage(dataUrl: string, name: string) {
      const response = await apiFetch(API_PATHS.uploads, {
        method: 'POST',
        body: JSON.stringify({ image: dataUrl, kind: 'image', name }),
        timeoutMs: 60_000,
      });
      const payload: unknown = await response.json();
      const id = (payload as { id?: string })?.id;
      if (!id) throw new Error((payload as { error?: string })?.error || 'image upload failed');
      return id;
    },
    async uploadFile(dataUrl: string, name: string) {
      const response = await apiFetch(API_PATHS.uploadFile, {
        method: 'POST',
        body: JSON.stringify({ file: dataUrl, name }),
        timeoutMs: 60_000,
      });
      const payload: unknown = await response.json();
      const id = (payload as { id?: string })?.id;
      if (!id) throw new Error((payload as { error?: string })?.error || 'file upload failed');
      const document = (payload as { document?: V9DocumentView })?.document;
      return { id, document };
    },
    async getDocumentStatus(fileId: string) {
      const response = await apiFetch(API_PATHS.fileDocument(fileId), {
        timeoutMs: 10_000,
      });
      const payload: unknown = await response.json();
      return (payload as { document?: V9DocumentView | null })?.document ?? null;
    },
    async uploadVideo(uri, mime, name) {
      // 裸流上传：expo-file-system 的 uploadAsync 直接把本地文件以二进制
      // body 发出，不读进 JS 内存；Authorization 必须自带（全局鉴权拦截）。
      // 服务端按 query.name 落任务名，容器魔数在服务端复验，mime 只做初筛。
      const url = `${getApiBaseUrl()}${API_PATHS.videoJobs}?name=${encodeURIComponent(name)}`;
      const token = getApiToken();
      const task = createUploadTask(url, uri, {
        uploadType: FileSystemUploadType.BINARY_CONTENT,
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...(mime ? { 'Content-Type': mime } : {}),
        },
      });
      const unregisterApiRequest = registerApiRequest(() => { void task.cancelAsync(); });
      const upload = task.uploadAsync();
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeout = new Promise<never>((_, reject) => {
          timeoutId = setTimeout(() => {
            void task.cancelAsync();
            reject(new Error('video upload timeout'));
          }, VIDEO_UPLOAD_TIMEOUT_MS);
        });
        const result = await Promise.race([upload, timeout]);
        if (!result || (result.status !== 202 && result.status !== 200)) {
          const status = result?.status ?? 'no response';
          throw new Error(`video upload failed (${status})`);
        }
        return toVideoJobView(JSON.parse(result.body)).id;
      } finally {
        // 成功路径也要清掉 race 的超时定时器，别留悬挂 timer。
        if (timeoutId !== undefined) clearTimeout(timeoutId);
        unregisterApiRequest();
      }
    },
    async getVideoJob(jobId) {
      const response = await apiFetch(API_PATHS.videoJob(jobId), { timeoutMs: 15_000 });
      return toVideoJobView(await response.json());
    },
    async getVideoTimeline(jobId) {
      const response = await apiFetch(API_PATHS.videoJobTimeline(jobId), { timeoutMs: 15_000 });
      return toVideoTimelineEvents(await response.json());
    },
    async send(
      sessionId: string,
      text: string,
      imageIds?: string[],
      clientMessageId?: string,
      videoContext?: string,
      signal?: AbortSignal,
      options?: { deviceContext?: string; fileIds?: string[]; providerId?: string; modelId?: string }
    ) {
      // 请求级模型：对话框里选中的 providerId/modelId 只作用于本次请求；
      // 服务端优先用它、缺省回退全局默认，且不写回默认。
      const response = await apiFetch(API_PATHS.chat, {
        method: 'POST',
        body: JSON.stringify({
          message: text,
          sessionId,
          ...(imageIds && imageIds.length ? { attachmentIds: imageIds } : {}),
          // 幂等键：重试时复用同一个值，服务端据此返回首次响应而不是再生成一次。
          ...(clientMessageId ? { clientMessageId } : {}),
          // 视频画面分析摘要：服务端以独立 user 消息块注入本次请求，不落盘。
          ...(videoContext ? { videoContext } : {}),
          // 文件附件：服务端按 id 取出元信息/文本预览注入本次请求，不落盘。
          ...(options?.fileIds && options.fileIds.length ? { fileIds: options.fileIds } : {}),
          // 设备上下文（日历/通讯录/位置/文件名）：同样只注入本次请求，不落盘。
          ...(options?.deviceContext ? { deviceContext: options.deviceContext } : {}),
          // 请求级模型：缺省不传，服务端走全局默认。
          ...(options?.providerId ? { providerId: options.providerId } : {}),
          ...(options?.modelId ? { modelId: options.modelId } : {}),
        }),
        // 与服务端 Agent 预算对齐（默认 90s、上限 120s）。
        timeoutMs: TIMEOUTS.chat,
        // 停止生成：非流式请求同样可以中止在途 HTTP（apiFetch 会与超时合并）。
        ...(signal ? { signal } : {}),
      });
      const payload: unknown = await response.json();
      return withReplyImages(parseChatReply(payload));
    },
    async sendStream(
      sessionId: string,
      text: string,
      imageIds: string[] | undefined,
      clientMessageId: string | undefined,
      videoContext: string | undefined,
      handlers?: {
        onToolEvent?: (event: V9ToolStreamEvent) => void;
        signal?: AbortSignal;
      },
      options?: { providerId?: string; modelId?: string }
    ) {
      const outcome = await streamChatRequest(
        {
          message: text,
          sessionId,
          ...(imageIds && imageIds.length ? { attachmentIds: imageIds } : {}),
          ...(clientMessageId ? { clientMessageId } : {}),
          ...(videoContext ? { videoContext } : {}),
          ...(options?.providerId ? { providerId: options.providerId } : {}),
          ...(options?.modelId ? { modelId: options.modelId } : {}),
        },
        {
          // 正文仍以 done 的权威回复为准：这里不渲染增量，只消费工具事件。
          onDelta: () => {},
          onToolEvent: handlers?.onToolEvent,
          signal: handlers?.signal,
        }
      );

      if (outcome.kind === 'fallback') return null;
      if (outcome.kind === 'aborted') {
        const error = new Error('aborted');
        error.name = 'AbortError';
        throw error;
      }
      if (outcome.kind === 'error') {
        throw new ApiError(outcome.message, {
          status: typeof outcome.status === 'number' ? outcome.status : 0,
          code: outcome.code ?? null,
        });
      }

      return withReplyImages(parseChatReply(outcome.data));
    },
    async latestSessionId() {
      const response = await apiFetch(API_PATHS.sessions);
      const payload: unknown = await response.json();
      const rows = (payload as { sessions?: { id?: string }[] })?.sessions ?? [];
      return rows.find((row) => typeof row.id === 'string' && row.id)?.id ?? null;
    },
    async newSession() {
      const response = await apiFetch(API_PATHS.sessions, {
        method: 'POST',
        body: JSON.stringify({ title: '新对话' }),
      });
      const payload: unknown = await response.json();
      const id = (payload as { session?: { id?: string } })?.session?.id;
      if (!id) throw new Error('new session failed');
      return id;
    },
    async getContextUsage(sessionId: string, model?: { providerId?: string; modelId?: string }) {
      const response = await apiFetch(API_PATHS.sessionContext(sessionId, model));
      const payload = (await response.json()) as {
        windowTokens?: unknown;
        declaredWindow?: unknown;
        windowSource?: unknown;
        limitTokens?: unknown;
        usedTokens?: unknown;
        reservedTokens?: unknown;
        categories?: Record<string, unknown>;
        updatedAt?: unknown;
        estimator?: unknown;
      };
      const numberOrNull = (value: unknown): number | null => {
        const number = Number(value);
        return Number.isFinite(number) && number > 0 ? number : null;
      };
      const categories = payload?.categories || {};
      const category = (id: V9ContextUsageCategory['id']): V9ContextUsageCategory => ({
        id,
        tokens: Number(categories[id]) > 0 ? Math.floor(Number(categories[id])) : 0,
      });
      const windowSource =
        payload?.windowSource === 'declared' ||
        payload?.windowSource === 'session_limit' ||
        payload?.windowSource === 'unknown_guard'
          ? payload.windowSource
          : null;
      return {
        sessionId,
        windowTokens: numberOrNull(payload?.windowTokens),
        declaredWindowTokens: numberOrNull(payload?.declaredWindow),
        windowSource,
        limitTokens: numberOrNull(payload?.limitTokens),
        usedTokens: numberOrNull(payload?.usedTokens) ?? 0,
        reservedTokens: numberOrNull(payload?.reservedTokens) ?? 0,
        categories: [
          category('system'),
          category('tools'),
          category('conversation'),
          category('connectors'),
          category('skills'),
        ],
        updatedAt: typeof payload?.updatedAt === 'string' ? payload.updatedAt : null,
        estimator: typeof payload?.estimator === 'string' ? payload.estimator : null,
      } satisfies V9ContextUsageView;
    },
    async setContextLimit(sessionId: string, tokens: number | null) {
      await apiFetch(API_PATHS.sessionContextLimit(sessionId), {
        method: 'PUT',
        body: JSON.stringify({ tokens }),
      });
    },
  };
}
