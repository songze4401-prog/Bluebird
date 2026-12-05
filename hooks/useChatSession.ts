// @legacy-chat-stack 未接入 v9，保留待复用，请勿删除。
// 职责、复用计划与删除条件：docs/legacy-chat-stack.md
// 聊天会话状态与编排（阶段 2 状态分层）。
//
// 这里的职责边界：
//   - 拥有 messages / loadingHistory / loadingOlder / sending / mood 状态
//   - 拥有「发消息」「读历史」「向上加载」「清空」「撤回」的完整编排
//   - 不拥有会话 id（由 App 的 useSessionList 决定），不拥有输入框内容
//
// 关键约束（与重构前逐条对齐，避免行为漂移）：
//   1. 请求入口快照 sessionId：await 期间切走会话，本次请求仍落在原会话
//   2. 流式期间每收到 delta 就按数据层规则重新分条，done 时用权威分条整体替换
//   3. 用户已切走会话时停止渲染（消息早已落盘，切回时历史完整恢复）
//   4. 发送失败展示错误气泡（可重试）

import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert } from 'react-native';

import { apiFetch, TIMEOUTS } from '../lib/api/client';
import { API_PATHS } from '../lib/api/endpoints';
import {
  ApiError,
  apiErrorFromPayload,
  errorMessageWithHint,
  isAbortError,
} from '../lib/api/errors';
import type {
  ChatResponse,
  ClearHistoryResponse,
  EmotionResponse,
  HistoryResponse,
  RecallResponse,
  AgentChatMessage,
} from '../lib/api/types';
import { createRequestGate } from '../lib/api/latest-request';
import { makeLocalId, readJsonResponse } from '../lib/utils';
import { streamChatRequest } from '../lib/stream';
import {
  applyStreamingText,
  applyToolEvent,
  buildReplyBubbles,
  buildWelcomeMessages,
  ensureSegmentsAll,
  mapHistoryItem,
  normalizeSegments,
  reconcileStreamDone,
  removeStreamBubble,
  type LiveToolStep,
  type StreamMode,
} from '../lib/chat-messages';
import type {
  Attachment,
  Message,
  ModelDefaults,
  PendingAttachment,
} from '../lib/types';

// 历史一次性拉取上限（服务端按需截断）
const HISTORY_LIMIT = 200;
// 向上翻页每次加载的更早消息数；服务端单页硬上限为 200。
const HISTORY_OLDER_LIMIT = 50;

// 进入模型上下文的最大历史条数
const HISTORY_CONTEXT_LIMIT = 20;

// 空的工具列表常量：反复返回同一个引用，不会让下游 memo 每帧失效
const EMPTY_TOOL_STEPS: LiveToolStep[] = [];

// 统一的失败文案：超时 / 服务端明确原因（带 code 时补下一步提示）/ 通用连接失败
function toErrorMessage(error: unknown): string {
  if (isAbortError(error)) {
    return '连接Bluebird超时了，再试一次。';
  }

  if (error instanceof ApiError) return errorMessageWithHint(error);

  return '连接Bluebird失败了，再试一次。';
}

function warnIfNotPersisted(data: { persisted?: boolean }): void {
  if (!data || data.persisted !== false) return;
  Alert.alert(
    '回复未保存',
    '本轮回复未能写入本地会话存储，刷新后可能丢失。请检查磁盘空间或数据目录权限。'
  );
}

export type ChatSendExtras = {
  attachments?: Attachment[];
  overrideText?: string;
};

export type ChatSessionConfig = {
  // 当前会话 id（由 useSessionList 拥有）。所有聊天请求都带上它，保证会话隔离。
  sessionId: string;
  // 流式开关：关闭走 /chat，开启优先 /chat/stream（无 delta 时回退）
  streamingEnabled: boolean;
  // 本次请求要携带的模型选择（服务端 defaults 的镜像）
  selectedModel: ModelDefaults | null;
  // 在线状态上报：发送用户消息时刷新活跃时间
  reportInteraction: (sessionId: string) => void;
  // 输入框内容与待发送附件：由 App 持有，发送成功后回调清空
  draft: string;
  pendingAttachments: PendingAttachment[];
  onDraftConsumed: () => void;
  onAttachmentsConsumed: () => void;
  // 清空历史成功后关闭顶部菜单（菜单由 App 持有）
  onMenuCloseRequest: () => void;
};

export type ChatSessionApi = {
  messages: Message[];
  loadingHistory: boolean;
  sending: boolean;
  mood: string;
  // 本轮在途的 Agent 工具调用（当前会话、流式期间才有值；其余时候是空数组）
  liveToolSteps: LiveToolStep[];
  sendMessage: (
    retryText?: string,
    retryAttachments?: Attachment[],
    extras?: ChatSendExtras
  ) => Promise<void>;
  // 用户主动停止当前回复；保留已收到的部分正文，不再等待服务器
  stopGeneration: () => void;
  // stale=true：结果已被更新的请求取代，调用方不得据此改会话或弹错
  loadHistory: (
    sessionId: string,
    options?: { keepLoading?: boolean }
  ) => Promise<{ ok: boolean; status: number; stale?: boolean }>;
  // 向上加载更早历史；hasMoreHistory=false 或没有游标时直接返回 false。
  loadOlderHistory: () => Promise<{ ok: boolean; status: number; stale?: boolean }>;
  hasMoreHistory: boolean;
  loadingOlder: boolean;
  markHistoryLoaded: () => void;
  // 启动时读取服务端持久化的情绪状态（顶部 Emoji 与 Emotion System 保持一致）
  loadEmotion: () => Promise<void>;
  clearHistory: () => void;
  recallMessage: (message: Message) => void;
  receiveExternalMessage: (targetSessionId: string, message: AgentChatMessage) => void;
  // 任务书接法 a：工作区写入确认往返（pending 凭据在 toolSteps.pendingConfirmation）
  confirmWorkspaceWrite: (confirmationId: string) => Promise<void>;
  rejectWorkspaceWrite: (confirmationId: string) => Promise<void>;
  resetMessages: () => void;
};

export function useChatSession({
  sessionId,
  streamingEnabled,
  selectedModel,
  reportInteraction,
  draft,
  pendingAttachments,
  onDraftConsumed,
  onAttachmentsConsumed,
  onMenuCloseRequest,
}: ChatSessionConfig): ChatSessionApi {
  const [messagesState, setMessagesState] = useState<Message[]>([]);
  const [loadingHistory, setLoadingHistory] = useState(true);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [hasMoreHistory, setHasMoreHistory] = useState(false);
  const [historyCursor, setHistoryCursor] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [mood, setMood] = useState('calm');

  // 当前聊天请求的中断控制器：流式与非流式共用，停止按钮只操作这一条
  const abortRef = useRef<AbortController | null>(null);
  const userAbortRef = useRef(false);

  // 本轮在途的 Agent 工具调用（仅流式、仅 sending 期间有值）。
  // 刻意不进 messages：工具轮在 delta 之前跑完，此时还没有对应的 assistant
  // 消息可挂；done 之后服务端权威 toolSteps 会落到最后一条气泡上，这里清零。
  // 带上发起时的 sessionId：切走会话时不显示别的会话的工具 pill
  // （不做「effect 里 setState 复位」，避免级联渲染）
  const [liveToolSteps, setLiveToolSteps] = useState<{
    requestSessionId: string;
    steps: LiveToolStep[];
  }>({ requestSessionId: '', steps: EMPTY_TOOL_STEPS });

  const activeToolSteps =
    liveToolSteps.requestSessionId === sessionId ? liveToolSteps.steps : EMPTY_TOOL_STEPS;

  // 所有消息统一从数据层入口过一遍：assistant 正文在进入 state 前就切好片段，
  // 渲染层（ChatBubble）只消费 segments，不再解析原始标记。
  const setMessages: React.Dispatch<React.SetStateAction<Message[]>> =
    useCallback(updater => {
      setMessagesState(prev => {
        const next =
          typeof updater === 'function'
            ? (updater as (current: Message[]) => Message[])(prev)
            : updater;

        return ensureSegmentsAll(next);
      });
    }, []);

  // 当前会话的 ref 镜像：分条逐条展示期间侦测"用户已切走会话"，
  // 切走即停止展示（消息早已落盘，切回时历史完整恢复）
  const sessionIdRef = useRef(sessionId);

  useEffect(() => {
    sessionIdRef.current = sessionId;
  }, [sessionId]);

  const markHistoryLoaded = useCallback(() => setLoadingHistory(false), []);
  const resetMessages = useCallback(() => {
    setMessages([]);
    setHasMoreHistory(false);
    setHistoryCursor(null);
    setLoadingOlder(false);
  }, [setMessages]);

  // 启动时读取服务端持久化的真实情绪状态，让顶部 Emoji 与 Emotion System 保持一致。
  // mood 属于本 hook，所以由这里发起读取；与聊天回复的 setMood 写同一份状态。
  // 失败静默：情绪展示不阻塞聊天，下一轮回复仍会带回最新值。
  const loadEmotion = async (): Promise<void> => {
    try {
      const response = await apiFetch(API_PATHS.emotion);

      const data = (await readJsonResponse(response)) as EmotionResponse;

      if (!response.ok) return;

      if (typeof data.emotion === 'string') setMood(data.emotion);
    } catch (error) {
      console.error('Load emotion error:', error);
    }
  };

  // 历史加载的竞态防护（阶段 3）：快速切换会话时 A→B 会并发两个请求，
  // 若 A 的响应后到就会覆盖 B 的消息并把会话切回 A。
  // RequestGate 同时负责「中止上一个」与「令牌校验」，规则见 lib/api/latest-request。
  // 用 useState 惰性持有稳定实例：不参与渲染，也不会在每次渲染重建
  const [historyGate] = useState(createRequestGate);

  // 卸载时中止在途的历史请求：避免请求悬挂，也避免卸载后再写 state
  useEffect(() => () => historyGate.abort(), [historyGate]);

  // 读取指定会话的消息并渲染；返回是否成功（失败时由调用方决定文案）。
  // stale=true 表示本次结果已被更新的请求取代，调用方不得据此改会话或弹错。
  const loadHistory = async (
    targetSessionId: string,
    { keepLoading = false }: { keepLoading?: boolean } = {}
  ): Promise<{ ok: boolean; status: number; stale?: boolean }> => {
    // 加载期间禁止发送；切会话时由调用方在提交新 id 后再显式解除。
    setLoadingHistory(true);
    const ticket = historyGate.begin();

    try {
      const response = await apiFetch(
        API_PATHS.history(targetSessionId, HISTORY_LIMIT),
        { signal: ticket.signal }
      );

      const data = (await readJsonResponse(response)) as HistoryResponse;

      // 旧响应一律丢弃：不写消息、不改会话、不弹错
      if (!historyGate.isCurrent(ticket.id)) {
        return { ok: false, status: response.status, stale: true };
      }

      if (!response.ok || !Array.isArray(data.history)) {
        return { ok: false, status: response.status };
      }

      const nextCursor =
        typeof data.nextCursor === 'string' ? data.nextCursor : null;
      const more = data.hasMore === true && !!nextCursor;

      setHasMoreHistory(more);
      setHistoryCursor(more ? nextCursor : null);
      setLoadingOlder(false);
      setMessages(
        data.history.length === 0
          ? buildWelcomeMessages()
          : data.history.map(mapHistoryItem)
      );

      return { ok: true, status: response.status };
    } catch (error) {
      // 被更新的请求取消：不是错误，交给新请求收场（也不打日志，避免刷屏）
      if (!historyGate.isCurrent(ticket.id)) {
        return { ok: false, status: 0, stale: true };
      }

      console.error('History load error:', error);

      return { ok: false, status: 0 };
    } finally {
      if (!keepLoading && historyGate.isCurrent(ticket.id)) {
        setLoadingHistory(false);
      }
    }
  };

  // 向上加载更早历史：只插入到列表头部，不改变当前滚动位置；
  // 复用 historyGate，切会话/重新加载时旧的翻页响应会被判定为 stale。
  const loadOlderHistory = async (): Promise<{
    ok: boolean;
    status: number;
    stale?: boolean;
  }> => {
    if (loadingHistory || loadingOlder || !hasMoreHistory || !historyCursor) {
      return { ok: false, status: 0 };
    }

    const ticket = historyGate.begin();
    setLoadingOlder(true);

    try {
      const response = await apiFetch(
        API_PATHS.history(sessionId, HISTORY_OLDER_LIMIT, historyCursor),
        { signal: ticket.signal }
      );
      const data = (await readJsonResponse(response)) as HistoryResponse;

      if (!historyGate.isCurrent(ticket.id)) {
        return { ok: false, status: response.status, stale: true };
      }
      if (!response.ok || !Array.isArray(data.history)) {
        Alert.alert('加载更早消息失败', '请稍后再试。');
        return { ok: false, status: response.status };
      }

      const older = data.history.map(mapHistoryItem);
      setMessages(prev => {
        const existing = new Set(prev.map(item => item.id));
        return [...older.filter(item => !existing.has(item.id)), ...prev];
      });

      const nextCursor =
        typeof data.nextCursor === 'string' ? data.nextCursor : null;
      const more = data.hasMore === true && !!nextCursor;
      setHasMoreHistory(more);
      setHistoryCursor(more ? nextCursor : null);

      return { ok: true, status: response.status };
    } catch (error) {
      if (!historyGate.isCurrent(ticket.id)) {
        return { ok: false, status: 0, stale: true };
      }
      console.error('Older history load error:', error);
      Alert.alert('加载更早消息失败', '请稍后再试。');
      return { ok: false, status: 0 };
    } finally {
      setLoadingOlder(false);
    }
  };

  // 撤回可能删掉当前分页的游标消息；此时停止继续翻页，避免下一次
  // before 指向已不存在的 id（服务端会返回 400）。重新进入会话即可恢复。
  const invalidateCursorIfRemoved = (removedIds: string[]) => {
    if (historyCursor && removedIds.includes(historyCursor)) {
      setHistoryCursor(null);
      setHasMoreHistory(false);
    }
  };

  // 主控结果 SSE 的入口：只接受当前会话，按消息 id 去重，不触发额外网络请求。
  const receiveExternalMessage = useCallback(
    (targetSessionId: string, message: AgentChatMessage) => {
      if (!targetSessionId || targetSessionId !== sessionId) return;
      setMessages(prev => {
        if (prev.some(item => item.id === message.id)) return prev;
        return [
          ...prev,
          {
            id: message.id,
            role: message.role,
            content: message.content,
            createdAt: message.createdAt,
            ...(message.toolSteps && message.toolSteps.length
              ? {
                  toolSteps: message.toolSteps.map(step => ({
                    ...step,
                    running: false,
                  })),
                }
              : {}),
          },
        ];
      });
    },
    [sessionId, setMessages]
  );

  // ---- 聊天请求执行器 ----
  // 流式 →（无 delta）回退非流式 → 统一分条。
  const runChat = async (options: {
    requestSessionId: string;
    payload: Record<string, unknown>;
    // 拿到服务端稳定 id 后要就地改 id 的那条用户气泡
    retry: boolean;
    localUserId?: string;
    onStreamError: (message: string, streamTempId: string) => void;
    onError: (message: string) => void;
  }): Promise<void> => {
    const { requestSessionId, payload, retry, localUserId } = options;
    const controller = new AbortController();
    abortRef.current = controller;
    userAbortRef.current = false;

    // 服务端 id 落地：撤回需要稳定 id，用服务端返回的 id 替换本地临时 id
    const applyServerUserId = (serverUserId: string) => {
      setMessages(prev => {
        // 正常发送更新刚发出的气泡；重试时更新最后一条用户消息
        const targetId = retry
          ? [...prev].reverse().find(m => m.role === 'user')?.id
          : localUserId;

        return prev.map(m =>
          m.id === targetId ? { ...m, id: serverUserId } : m
        );
      });
    };

    try {
      // 流式开关关闭时跳过 SSE，直接走 /chat（一次性显示）；
      // 开启时优先 SSE，一个 delta 都没收到才回退 /chat（兼容旧服务端）。
      // 两条路径最终都用 buildReplyBubbles 同源切分，done 与回退零跳变。
      if (streamingEnabled) {
        // 流式回复的临时气泡前缀：流式期按分段规则切成 tempId#0..#n
        const streamTempId = `stream-${makeLocalId()}`;
        const streamCreatedAt = new Date().toISOString();
        // 累计正文与分段参数：模式/单条上限由服务端 meta 事件下发
        let streamedText = '';
        let streamMode: StreamMode = 'auto';
        let streamMaxChars: number | undefined;

        const outcome = await streamChatRequest(payload, {
          signal: controller.signal,
          onMeta: meta => {
            if (
              meta.messageMode === 'single' ||
              meta.messageMode === 'auto' ||
              meta.messageMode === 'frequent'
            ) {
              streamMode = meta.messageMode;
            }
            if (
              typeof meta.replyMaxChars === 'number' &&
              Number.isInteger(meta.replyMaxChars) &&
              meta.replyMaxChars > 0
            ) {
              streamMaxChars = meta.replyMaxChars;
            }
          },
          onToolEvent: event => {
            // 用户已切走会话：不再记录（本轮真实结果仍会落盘，切回时由历史带出）
            if (sessionIdRef.current !== requestSessionId) return;

            setLiveToolSteps(prev => ({
              requestSessionId,
              steps: applyToolEvent(
                prev.requestSessionId === requestSessionId ? prev.steps : [],
                event
              ),
            }));
          },
          onDelta: delta => {
            // 用户已切走会话：停止渲染（服务端照常落盘，切回时历史完整恢复）
            if (sessionIdRef.current !== requestSessionId) return;
            streamedText += delta;
            setMessages(prev =>
              applyStreamingText(
                prev,
                streamTempId,
                streamedText,
                streamMode,
                streamCreatedAt,
                streamMaxChars
              )
            );
          },
        });

        if (outcome.kind === 'done') {
          const data = outcome.data;
          warnIfNotPersisted(data);
          const segments = normalizeSegments(data);

          const serverUserId =
            typeof data.userMessageId === 'string'
              ? data.userMessageId
              : null;

          if (serverUserId) applyServerUserId(serverUserId);

          const { bubbles, replyMood } = buildReplyBubbles(data, segments);

          setMood(replyMood);

          // 用服务端权威分条替换临时气泡：内容在流式期间已逐步读完，
          // 不再加逐条等待；id 换成服务端稳定 id，撤回逻辑不受影响
          if (
            sessionIdRef.current === requestSessionId &&
            bubbles.length > 0
          ) {
            setMessages(prev =>
              reconcileStreamDone(prev, streamTempId, bubbles)
            );
          }

          return;
        }

        if (outcome.kind === 'aborted') {
          if (sessionIdRef.current === requestSessionId) {
            if (streamedText) {
              // 保留已经生成的部分，换成一条本地停止消息；不伪造服务端 id
              setMessages(prev =>
                reconcileStreamDone(prev, streamTempId, [
                  {
                    id: `stopped-${makeLocalId()}-ai`,
                    role: 'assistant',
                    content: streamedText,
                    createdAt: streamCreatedAt,
                    stopped: true,
                  },
                ])
              );
            } else {
              setMessages(prev => removeStreamBubble(prev, streamTempId));
            }
          }
          return;
        }

        if (outcome.kind === 'error') {
          const apiError = apiErrorFromPayload(
            { error: outcome.message, code: outcome.code },
            outcome.status || 0,
            outcome.message
          );
          options.onStreamError(errorMessageWithHint(apiError), streamTempId);
          return;
        }

        // outcome.kind === 'fallback'：一个 delta 都没收到，落到下面 /chat
      }

      // ---- 非流式 /chat 路径（开关关闭，或流式回退）----
      // 一次性写入全部气泡（不做假分条动画），与流式 done 同源切分；
      // 用户已切走会话则不追加（消息已落盘，切回时历史完整恢复）
      const response = await apiFetch(API_PATHS.chat, {
        method: 'POST',
        // 超时由 apiFetch 统一负责（此处保留原有 60s 预算）
        timeoutMs: TIMEOUTS.chat,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      const data = (await readJsonResponse(response)) as ChatResponse;
      warnIfNotPersisted(data);

      if (!response.ok) {
        // 会话被清理/只读保护时给出明确的下一步指引
        if (response.status === 404) {
          Alert.alert('会话已失效', '返回主页后请重新选择会话。');
        }

        throw apiErrorFromPayload(data, response.status, '请求失败');
      }

      const segments = normalizeSegments(data);

      const serverUserId =
        typeof data.userMessageId === 'string' ? data.userMessageId : null;

      if (serverUserId) applyServerUserId(serverUserId);

      const { bubbles, replyMood } = buildReplyBubbles(data, segments);

      setMood(replyMood);

      if (sessionIdRef.current === requestSessionId && bubbles.length > 0) {
        setMessages(prev => [...prev, ...bubbles]);
      }
    } catch (error) {
      // 用户主动停止：不显示错误、不追加错误气泡
      if (userAbortRef.current && controller.signal.aborted) return;
      console.error(error);
      options.onError(toErrorMessage(error));
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      userAbortRef.current = false;
      // 本轮结束：实时工具 pill 收起。done 分支里服务端权威 toolSteps 已挂到
      // 最后一条 assistant 消息上，继续显示会造成「同一件事出现两次」。
      setLiveToolSteps(prev =>
        prev.requestSessionId === requestSessionId
          ? { requestSessionId: '', steps: EMPTY_TOOL_STEPS }
          : prev
      );
    }
  };

  const sendMessage = async (
    retryText?: string,
    retryAttachments?: Attachment[],
    extras?: ChatSendExtras
  ) => {
    const isRetry = typeof retryText === 'string';
    // 附件来源：重试带原附件 / 表情包点按带 extras / 正常发送带待发送预览
    const attachments = isRetry
      ? retryAttachments ?? []
      : extras?.attachments ??
        pendingAttachments.map(item => item.attachment);
    const text = (
      isRetry ? (retryText as string) : extras?.overrideText ?? draft
    ).trim();

    // 纯发图（无文字）合法；既无文字又无附件才拦下。
    // 并发互斥：发送 / 首次加载任一进行中都不接受新发送。
    if (
      (!text && attachments.length === 0) ||
      sending ||
      loadingHistory
    ) {
      return;
    }

    // 请求入口快照：await 期间即使用户切换了会话，本次请求也保持在同一会话
    const requestSessionId = sessionId;

    // 用户发消息是一次有效互动：立即刷新活跃时间（失败静默，不影响发送）
    reportInteraction(requestSessionId);

    const userMessage: Message = {
      id: makeLocalId(),
      role: 'user',
      content: text,
      createdAt: new Date().toISOString(),
      ...(attachments.length ? { attachments } : {}),
    };

    setSending(true);

    // welcome 是纯本地展示消息，不进模型上下文
    const past = messagesState.filter(
      item =>
        !item.retryText &&
        !item.stopped &&
        !item.id.startsWith('welcome-')
    );
    const history = (isRetry ? past.slice(0, -1) : past)
      .slice(-HISTORY_CONTEXT_LIMIT)
      .map(item => ({
        role: item.role,
        content: item.content,
        // 带上附件元数据：后端会把用户消息的图片转成模型可读的 content blocks
        ...(item.attachments?.length
          ? { attachments: item.attachments }
          : {}),
      }));

    if (isRetry) {
      setMessages(prev => prev.filter(m => m.retryText !== retryText));
    } else {
      setMessages(prev => [...prev, userMessage]);
      onDraftConsumed();
      // 表情包点按不动待发送预览；正常发送后清空预览行
      if (!extras?.attachments) onAttachmentsConsumed();
    }

    // 附件按存储位置分流：表情包引用仓库 ID（stickerIds），
    // 聊天图片引用 uploads 临时附件（attachmentIds）。重试时同样按 kind 路由。
    const stickerIds = attachments
      .filter(att => att.kind === 'sticker')
      .map(att => att.id);
    const imageIds = attachments
      .filter(att => att.kind !== 'sticker')
      .map(att => att.id);

    // 本次请求的模型选择快照（在请求发出前取值）：即使用户随后切换模型，
    // 这条已在途的请求仍按发出时的模型执行。未读到选择时省略，服务端用全局默认。
    const modelSelection = selectedModel
      ? {
          providerId: selectedModel.providerId,
          modelId: selectedModel.modelId,
        }
      : {};

    const payload = {
      message: text,
      history,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      sessionId: requestSessionId,
      ...modelSelection,
      ...(imageIds.length ? { attachmentIds: imageIds } : {}),
      ...(stickerIds.length ? { stickerIds } : {}),
    };

    try {
      await runChat({
        requestSessionId,
        payload,
        retry: isRetry,
        localUserId: userMessage.id,
        onStreamError: (message, streamTempId) => {
          // 流式中途失败：临时气泡（可能已有部分内容）替换为错误气泡
          setMessages(prev =>
            reconcileStreamDone(prev, streamTempId, [
              {
                id: `error-${makeLocalId()}`,
                role: 'assistant',
                content: message,
                retryText: text,
                // 带图消息失败后重试需原样带回附件
                ...(attachments.length
                  ? { retryAttachments: attachments }
                  : {}),
              },
            ])
          );
        },
        onError: message => {
          setMessages(prev => [
            ...prev,
            {
              id: `error-${makeLocalId()}`,
              role: 'assistant',
              content: message,
              retryText: text,
              // 带图消息失败后重试需原样带回附件
              ...(attachments.length
                ? { retryAttachments: attachments }
                : {}),
            },
          ]);
        },
      });
    } finally {
      setSending(false);
    }
  };

  // 主动停止当前生成：只中止本次请求，保留已到 delta 的本地部分回复。
  // 真正的清理发生在 runChat 的 finally（abortRef / liveToolSteps / sending）。
  const stopGeneration = useCallback(() => {
    const controller = abortRef.current;
    if (!controller || controller.signal.aborted) return;
    userAbortRef.current = true;
    controller.abort();
  }, []);

  const clearHistory = () => {
    Alert.alert(
      '清理当前会话',
      '确定要删除当前会话的全部聊天记录吗？其他会话不受影响。',
      [
        { text: '取消', style: 'cancel' },
        {
          text: '清理',
          style: 'destructive',
          onPress: async () => {
            try {
              const response = await apiFetch(API_PATHS.historyClear, {
                method: 'POST',
                body: JSON.stringify({
                  sessionId,
                  // 真实数据目录下服务端要求二次确认；此处已在 Alert 里确认过
                  confirm: true,
                }),
              });

              const data = (await readJsonResponse(
                response
              )) as ClearHistoryResponse;

              if (!response.ok) {
                throw apiErrorFromPayload(data, response.status, '清理失败');
              }

              setMessages([]);
              setHasMoreHistory(false);
              setHistoryCursor(null);
              setLoadingOlder(false);
              onMenuCloseRequest();
              Alert.alert('完成', '聊天记录已经清空。');
            } catch (error) {
              console.error('Clear history error:', error);
              Alert.alert('失败', '清理聊天记录失败，请稍后再试。');
            }
          },
        },
      ]
    );
  };

  const recallMessage = (message: Message) => {
    // 纯图片/表情包消息没有文字，确认框正文给占位说明
    const preview =
      message.content ||
      (message.attachments?.length ? '（图片/表情包）' : '');

    Alert.alert('撤回这条消息？', preview, [
      { text: '取消', style: 'cancel' },
      {
        text: '撤回',
        style: 'destructive',
        onPress: async () => {
          try {
            const response = await apiFetch(API_PATHS.historyRecall, {
              method: 'POST',
              body: JSON.stringify({
                sessionId,
                messageId: message.id,
              }),
            });

            const data = (await readJsonResponse(response)) as RecallResponse;

            // 服务端返回真实删除的 id 列表（含配对的 AI 回复），按它移除
            const removedIds: string[] = Array.isArray(data.removedIds)
              ? data.removedIds
              : [message.id];

            if (!response.ok) {
              // partial：聊天消息已在服务端删除，只有记忆撤回失败。
              // 此时本地列表必须跟着删掉，否则界面继续显示一条服务端已不存在的消息。
              if (data.messagesRecalled) {
                setMessages(prev => prev.filter(m => !removedIds.includes(m.id)));
                invalidateCursorIfRemoved(removedIds);
                Alert.alert(
                  '部分撤回失败',
                  data.error || '消息已撤回，但长期记忆撤回失败，请稍后重试。'
                );
                return;
              }

              throw apiErrorFromPayload(data, response.status, '撤回失败');
            }

            setMessages(prev => prev.filter(m => !removedIds.includes(m.id)));
            invalidateCursorIfRemoved(removedIds);
          } catch (error) {
            console.error('Recall error:', error);
            Alert.alert('撤回失败', '请稍后再试。');
          }
        },
      },
    ]);
  };

  // 任务书接法 a：工作区写入确认往返。确认/取消都按当前会话（请求入口快照
  // sessionId）调用；成功后本地把对应 toolStep 标记为已消费（服务端 pending
  // 记录已被删除，旧消息上的确认行随之消失、pill 文案改为结果）。
  const markWorkspacePendingResolved = (
    confirmationId: string,
    outcome: 'confirmed' | 'rejected'
  ) => {
    setMessages(prev =>
      prev.map(m => {
        if (!m.toolSteps?.some(s => s.pendingConfirmation?.id === confirmationId)) {
          return m;
        }
        return {
          ...m,
          toolSteps: m.toolSteps.map(s =>
            s.pendingConfirmation?.id === confirmationId
              ? {
                  ...s,
                  resolved: outcome,
                  summary: outcome === 'confirmed' ? '已确认写入' : '已取消',
                }
              : s
          ),
        };
      })
    );
  };

  const confirmWorkspaceWrite = async (confirmationId: string) => {
    const requestSessionId = sessionIdRef.current;
    try {
      await apiFetch(API_PATHS.workspacePendingConfirm(confirmationId), {
        method: 'POST',
        body: JSON.stringify({ sessionId: requestSessionId }),
      });
    } catch (error) {
      // oracle 中-1：pending 已被处理（404）或过期/状态冲突（409）时也把确认行
      // 收尾成已消费，避免重启/切会话后旧行「点了没反应」；错误仍上抛给 UI 提示。
      if (error instanceof ApiError && (error.status === 404 || error.status === 409)) {
        markWorkspacePendingResolved(confirmationId, 'confirmed');
      }
      throw error;
    }
    markWorkspacePendingResolved(confirmationId, 'confirmed');
  };

  const rejectWorkspaceWrite = async (confirmationId: string) => {
    const requestSessionId = sessionIdRef.current;
    try {
      await apiFetch(API_PATHS.workspacePendingReject(confirmationId), {
        method: 'POST',
        body: JSON.stringify({ sessionId: requestSessionId }),
      });
    } catch (error) {
      if (error instanceof ApiError && (error.status === 404 || error.status === 409)) {
        markWorkspacePendingResolved(confirmationId, 'rejected');
      }
      throw error;
    }
    markWorkspacePendingResolved(confirmationId, 'rejected');
  };

  return {
    messages: messagesState,
    loadingHistory,
    sending,
    mood,
    liveToolSteps: activeToolSteps,
    sendMessage,
    stopGeneration,
    loadHistory,
    loadOlderHistory,
    hasMoreHistory,
    loadingOlder,
    markHistoryLoaded,
    loadEmotion,
    clearHistory,
    recallMessage,
    receiveExternalMessage,
    confirmWorkspaceWrite,
    rejectWorkspaceWrite,
    resetMessages,
  };
}
