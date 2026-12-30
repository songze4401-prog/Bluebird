import type { V9Memory, V9Model } from '../data/settings-mock';
import type { V9ChatMessage } from '../data/chat-mock';
import type { V9AgentStep, V9ToolStreamEvent } from '../data/agent-steps';

/** Agent 工作策略数据源：服务端为唯一持久化来源。 */
export interface V9AgentPolicyConfig {
  autonomy: { autoRunLowRisk: boolean };
  /** 保留服务端策略的其它字段，更新 autonomy 时原样回送。 */
  [key: string]: unknown;
}

export interface V9AgentPolicySource {
  get(): Promise<V9AgentPolicyConfig>;
  save(policy: V9AgentPolicyConfig): Promise<V9AgentPolicyConfig>;
}

/**
 * 记忆页数据源契约。
 * 未注入时 MemoryPage 保持冻结的 mock 数据，verify:v9 零回归。
 * 治理动作（确认/拒绝/归档/删除/纠正）在注入真实数据源时落到服务端；
 * 前端不再把“否认”做成假的归档——否认即删除。
 */
export interface V9MemoryCorrectionReceipt {
  /** 服务端新建的权威条目 id。 */
  id: string;
  /** 被取代的旧条目 id；服务端未返回时为空。 */
  supersededId?: string | null;
}

/** 写入台账条目：只含短码与 id，不含记忆正文。 */
export interface V9MemoryWriteView {
  id: string;
  head: string;
  reason: string;
  time: string;
  small: string;
}

export interface V9MemorySource {
  list(): Promise<V9Memory[]>;
  confirm?(id: string): Promise<void>;
  reject?(id: string): Promise<void>;
  archive?(id: string): Promise<void>;
  remove?(id: string): Promise<void>;
  /**
   * 版本化纠正：服务端新建 active 条目并保留旧版本，返回权威回执。
   * feedbackId 是幂等键，重试必须复用同一个值。
   */
  correct?(id: string, content: string, feedbackId?: string): Promise<V9MemoryCorrectionReceipt>;
  /** 真实写入台账（/memory/write-attempts）；未实现时真实模式显示“暂无记录”。 */
  listWrites?(): Promise<V9MemoryWriteView[]>;
}

/**
 * 模型页数据源契约。外部装配方用真实 /model-providers 实现；
 * 未注入时 ModelPage 保持冻结的 mock 数据（只读、本地操作）。
 */
export interface V9ModelCapabilities {
  vision?: boolean;
  tools?: boolean;
  reasoning?: boolean;
}

export interface V9ModelSource {
  list(): Promise<V9Model[]>;
  /** 设为默认模型：providerId + modelId 来自服务端返回的条目。 */
  setDefault(providerId: string, modelId: string): Promise<void>;
  /** 删除服务商（连同其下所有模型）。 */
  remove(providerId: string): Promise<void>;
  /** 删除某个服务商下的单个模型（内置/默认模型由服务端拒绝）。 */
  removeModel(providerId: string, modelId: string): Promise<void>;
  /**
   * 读取接口模型：探测服务商 GET /models，把本地没有的模型合并进来。
   * 返回新增的模型数。可选：老数据源未实现时前端隐藏「读取接口模型」入口。
   */
  syncModels?(providerId: string): Promise<{ added: number }>;
  /** 新增 OpenAI 兼容服务商，返回新建条目的 providerId 供后续测试/设默认。 */
  add(input: {
    name: string;
    baseUrl: string;
    apiKey: string;
    modelId: string;
    /** 模型能力声明；缺省按服务端默认（不支持工具）。 */
    capabilities?: V9ModelCapabilities;
  }): Promise<{ providerId: string }>;
  /**
   * 编辑已存在的自定义服务商（PATCH /model-providers/:id）。可选：未实现时
   * 添加页在配置变更时退化为重新 add。apiKey 传 null 表示保留服务端已存密钥。
   */
  update?(providerId: string, input: {
    name?: string;
    baseUrl?: string;
    apiKey?: string | null;
    models?: {
      id: string;
      name?: string;
      capabilities?: V9ModelCapabilities;
      visionCapabilitySource?: 'provider_models' | 'manual';
      toolsCapabilitySource?: 'provider_models' | 'manual';
      reasoningCapabilitySource?: 'provider_models' | 'manual';
    }[];
  }): Promise<{ providerId: string }>;
  /** 真实连通性测试；返回是否可用。 */
  test(providerId: string): Promise<boolean>;
  /** 当前默认模型的 providerId/modelId。 */
  getDefault(): Promise<{ providerId: string; modelId: string } | null>;
  /**
   * 内置 DeepSeek Key：联网搜索（DeepSeek Tools API）与内置模型共用。
   * 打包版没有 .env，只能在设置里录入；传空串清除。
   */
  setBuiltinKey?(apiKey: string): Promise<{ apiKeySet: boolean; webToolsReady: boolean }>;
  /** 自定义联网搜索（远程 MCP）服务列表；未实现时设置页只显示 DeepSeek Key 入口。 */
  getSearchMcp?(): Promise<V9SearchMcpConfig>;
  /** 测试草稿：握手、工具发现、固定公开查询试搜；不修改已保存配置。 */
  testSearchMcp?(draft: V9SearchMcpDraft): Promise<V9SearchMcpTestResult>;
  /** 新增或编辑：不带 id 是新增；只有与最近一次测试通过的组合一致才设为使用中。 */
  saveSearchMcp?(
    draft: V9SearchMcpDraft
  ): Promise<{ config: V9SearchMcpConfig; service?: V9SearchMcpService; requiresTest: boolean; source?: string }>;
  /** 切换使用中（同一时间只有一个）；停用后 web_search/web_fetch 立即注销。 */
  setSearchMcpEnabled?(
    enabled: boolean,
    id?: string
  ): Promise<{ config: V9SearchMcpConfig; source?: string }>;
  /** 删除一个搜索服务；正在使用的会被同时停用。 */
  removeSearchMcp?(id: string): Promise<{ config: V9SearchMcpConfig; source?: string }>;
}

/** 单个搜索服务的公共视图：不含凭据。 */
export interface V9SearchMcpService {
  id: string;
  name: string;
  url: string;
  authMode: 'none' | 'bearer';
  hasToken: boolean;
  /** 是否是当前「使用中」的那个服务（同一时间至多一个）。 */
  enabled: boolean;
  /** 当前地址与凭据组合是否通过过测试。 */
  verified: boolean;
  verifiedAt: string | null;
  capabilities: { search: boolean; fetch: boolean };
  /** 使用中 + 验证有效 + 搜索工具可用（后端已注册 web 工具）。 */
  ready: boolean;
}

/** 自定义联网搜索（远程 MCP）的公共配置：服务列表，最多 maxServices 条。 */
export interface V9SearchMcpConfig {
  services: V9SearchMcpService[];
  activeId: string | null;
  /** 使用中的服务已就绪（后端已注册 web 工具）。 */
  ready: boolean;
  maxServices: number;
}

export interface V9SearchMcpDraft {
  /** 编辑已有服务时带上；新增时留空。 */
  id?: string;
  name: string;
  url: string;
  authMode: 'none' | 'bearer';
  /** 留空表示沿用已保存的 Token（地址与认证方式未变时）。 */
  token?: string;
  /** 保存后是否设为使用中；缺省为 true（新增默认使用，编辑一般不改变）。 */
  enable?: boolean;
}

export interface V9SearchMcpTestResult {
  ok: boolean;
  capabilities: { search: boolean; fetch: boolean };
  sample: { title: string; url: string } | null;
  /** 成功响应但零条结果：单独提示，不当失败。 */
  emptyResult?: boolean;
  error: { code: string; message: string } | null;
}

export interface V9HistoryGroupView {
  id: string;
  label: string;
  items: readonly { id: string; title: string }[];
}

/** 聊天历史抽屉的数据源契约，返回按日期分组后的会话列表。 */
export interface V9HistorySource {
  list(): Promise<V9HistoryGroupView[]>;
  /** 删除会话；未实现时删除按钮退化为演示 toast。 */
  delete?(id: string): Promise<void>;
}

/** 后端应用信息视图：左栏品牌头部只取版本号。 */
export interface V9AppInfo {
  version: string;
}

/** 应用信息数据源（GET /）；未注入或拉取失败时界面不显示版本号。 */
export interface V9AppInfoSource {
  info(): Promise<V9AppInfo | null>;
}

export type V9ServerConnectionFailureKind =
  | 'invalid_url'
  | 'cleartext_disallowed'
  | 'cleartext_confirmation'
  | 'network'
  | 'certificate'
  | 'authentication'
  | 'service';

export interface V9SavedServerConnection {
  baseUrl: string;
  configured: boolean;
}

export type V9ServerTestResult =
  | { ok: true; baseUrl: string; serverName: string; version: string }
  | { ok: false; kind: V9ServerConnectionFailureKind; message: string };

/** Android-only settings bridge; credentials are only accepted at save/test time. */
export interface V9ServerConnectionSource {
  getSaved(): Promise<V9SavedServerConnection | null>;
  normalizeUrl(input: string): string;
  canUseCleartext(baseUrl: string): boolean;
  authorizeCleartext(baseUrl: string): void;
  test(baseUrl: string, token: string): Promise<V9ServerTestResult>;
  save(baseUrl: string, token: string): Promise<void>;
  disconnect(): Promise<void>;
}

/** 聊天主体数据源：加载真实历史 + 发送 + 新建独立会话。 */
/** 语音模块配置（对外不含 API Key 明文）。 */
/** 语音模型档案：一套可并存的「模型 + 音色」组合，切换不影响其他档案。 */
export interface V9VoiceProfile {
  id: string;
  name: string;
  model: string;
  voice: string;
  languageType: string;
  createdAt: string | null;
}

export interface V9VoiceConfig {
  enabled: boolean;
  mode: 'off' | 'all' | 'smart';
  threshold: number;
  hideText: boolean;
  provider: string;
  region: 'beijing' | 'singapore';
  apiKeySet: boolean;
  endpoint: string;
  savedAt: string | null;
  /** 当前激活档案的模型参数（服务端投影，兼容旧调用方）。 */
  model: string;
  voice: string;
  languageType: string;
  timeoutMs: number;
  activeProfileId: string;
  profiles: V9VoiceProfile[];
  voices: { id: string; label: string }[];
}

export interface V9VoiceResult {
  url: string;
  cached: boolean;
  characters: number;
  model: string;
  voice: string;
}

/** 远程音频源：URL + 鉴权头（expo-audio 的 AudioSource 对象形式）。 */
export interface V9VoiceAudioSource {
  uri: string;
  headers: Record<string, string>;
}

/** 语音数据源：配置读写、合成、试听、音频地址拼接。 */
export interface V9VoiceSource {
  loadConfig(): Promise<V9VoiceConfig>;
  saveConfig(patch: Partial<V9VoiceConfig> & { apiKey?: string; endpoint?: string }): Promise<V9VoiceConfig>;
  /** 新增模型档案：不覆盖已有档案，返回最新配置。 */
  addProfile(input: { name?: string; model: string; voice: string; languageType?: string }): Promise<V9VoiceConfig>;
  updateProfile(id: string, patch: { name?: string; model?: string; voice?: string; languageType?: string }): Promise<V9VoiceConfig>;
  removeProfile(id: string): Promise<V9VoiceConfig>;
  synthesize(text: string): Promise<V9VoiceResult>;
  /** profileId 存在时只临时用该档案试听，不切换激活档案。 */
  test(text?: string, profileId?: string): Promise<V9VoiceResult>;
  connect(): Promise<{ ok: boolean; endpoint: string; elapsedMs: number; error?: string; code?: string }>;
  /** 播放器用的音频源；必须带鉴权头，/voice/audio 受全局鉴权保护。 */
  audioSource(path: string): V9VoiceAudioSource;
}

/**
 * 一页聊天历史。
 * `nextCursor` 是本页最早一条的 id，传给 `loadOlder` 可继续向前翻。
 * `hasMore=false` 表示已经到会话开头。
 */
/** 表情包仓库条目；图片走 /sticker-repo/:id/image，不是普通上传图片。 */
export interface V9Sticker {
  id: string;
  name: string;
  imageUrl: string;
}

export interface V9HistoryPage {
  messages: V9ChatMessage[];
  hasMore: boolean;
  nextCursor: string | null;
}

/** 视频分析任务的轻量视图；字段来自 /video/jobs 公开形状。 */
export interface V9VideoJobView {
  id: string;
  status: string;
  stage?: string;
  progress?: number;
  error?: { code?: string; message?: string } | null;
}

/** 时间线事件；start/end 是秒，text 是该时段的画面描述。 */
export interface V9VideoTimelineEvent {
  start: number;
  end: number;
  text: string;
  confidence?: number;
}

/** 长文档解析状态。 */
export type V9DocumentStatus = 'queued' | 'parsing' | 'ready' | 'failed';

/** 文档解析视图；字段来自 /uploads/file/:id/document。 */
export interface V9DocumentView {
  fileId: string;
  status: V9DocumentStatus;
  stage?: string;
  progress?: number;
  pages?: number;
  chars?: number;
  chunkCount?: number;
  outline?: { level: number; title: string; page?: number; locator?: string }[];
  error?: string | null;
}

/** 一次聊天回复在前端的最小视图：/chat 与 /chat/stream(done) 共用。 */
export interface V9ChatReplyView {
  id: string;
  text: string;
  /** 服务端是否真正落盘；老数据源缺省，前端按 true 处理。 */
  persisted?: boolean;
  /** 多段回复气泡；老数据源缺省，前端按单气泡处理。 */
  replies?: Array<{ id: string; text: string }>;
  voice?: V9VoiceResult;
  /** 回复附带的图片/表情包，已由数据源层解析成可渲染地址。 */
  images?: Array<{ uri: string; name: string; headers?: Record<string, string> }>;
  /** Agent 工具执行摘要：只挂在最后一段气泡上。 */
  toolSteps?: V9AgentStep[];
  /** 本轮 web_search/web_fetch 的结构化出处（标题+URL），桌面可点击预览。 */
  webSources?: { title: string; url: string }[];
}

/** 上下文用量面板的一类占用；tokens 是服务端 input-guard 的估算值。 */
export interface V9ContextUsageCategory {
  id: 'system' | 'tools' | 'conversation' | 'connectors' | 'skills';
  tokens: number;
}

/**
 * 一处会话的真实上下文用量视图（来自服务端最近一轮上下文构建快照）。
 * windowTokens 是本次生效窗口（模型声明与用户上限取小），usedTokens 不含输出预留。
 */
export interface V9ContextUsageView {
  sessionId: string;
  /** 生效窗口（分母）；窗口未知且无快照时可能为 null。 */
  windowTokens: number | null;
  /** 模型声明的真实窗口；未声明时为 null。 */
  declaredWindowTokens: number | null;
  windowSource: 'declared' | 'session_limit' | 'unknown_guard' | null;
  /** 会话级上限；null 表示按模型声明窗口。 */
  limitTokens: number | null;
  usedTokens: number;
  reservedTokens: number;
  categories: V9ContextUsageCategory[];
  /** 快照时间；新会话尚未产生请求时为 null。 */
  updatedAt: string | null;
  estimator: string | null;
}

export interface V9ChatSource {
  recall?(sessionId: string, messageId: string): Promise<{ removedIds: string[]; warning?: string }>;
  loadHistory(sessionId: string): Promise<V9ChatMessage[]>;
  /**
   * 首屏历史 + 分页元数据。可选：未实现时界面按「没有更多」处理，
   * 仍走 loadHistory，mock 数据源无需改动。
   */
  loadHistoryPage?(sessionId: string): Promise<V9HistoryPage>;
  /**
   * 加载 beforeId 之前的更早一页。可选，未实现时不显示加载入口。
   */
  loadOlder?(sessionId: string, beforeId: string): Promise<V9HistoryPage>;
  /** 上传图片（base64 dataUrl），返回服务端图片 id。 */
  uploadImage(dataUrl: string, name: string): Promise<string>;
  /**
   * 上传普通文件（base64 dataUrl），返回服务端文件 id 与初始文档状态。
   * 可选：未实现时文件入口保持 mock 演示行为（只加一个本地 chip）。
   * 服务端按 UUID 落盘并登记索引；可解析文档会异步解析并进入全局知识库。
   */
  uploadFile?(dataUrl: string, name: string): Promise<{ id: string; document?: V9DocumentView }>;
  /** 查询文档解析状态；未实现时不轮询，chip 保持上传后的初始状态。 */
  getDocumentStatus?(fileId: string): Promise<V9DocumentView | null>;
  /**
   * 上传视频并创建画面分析任务，返回任务 id。可选：未实现时视频入口
   * 保持 mock 演示行为。uri 是本地文件路径（file://），走裸流上传。
   */
  uploadVideo?(uri: string, mime: string, name: string): Promise<string>;
  /** 查询视频分析任务状态。可选：未实现时轮询立即按失败处理。 */
  getVideoJob?(jobId: string): Promise<V9VideoJobView>;
  /** 拉取视频画面分析时间线。可选：未实现时按空时间线处理。 */
  getVideoTimeline?(jobId: string): Promise<{ timeline: V9VideoTimelineEvent[]; partial?: boolean }>;
  /**
   * 解决一条待确认的工作区操作（写 / 编辑 / 移动 / 删除 / 命令执行）。
   * 未实现时聊天页按「数据源不支持」处理：按钮照常渲染但点击不产生请求，
   * 保证 mock 演示与老数据源零回归。
   * 服务端 404（已处理）或 409（已过期 / 状态冲突）按「已消费」处理，不抛错。
   * 返回服务端写入会话的执行回执消息（用于就地插入聊天流）；无可展示回执时为 null。
   */
  resolvePendingWrite?(
    sessionId: string,
    confirmationId: string,
    action: 'confirm' | 'reject'
  ): Promise<V9ChatMessage | null>;
  /** 表情包仓库；未实现时加号面板不显示表情包入口。 */
  listStickers?(): Promise<V9Sticker[]>;
  /** 单条语音条“转成文字 / 转回语音”；未实现时只改本地内存。 */
  setVoiceMuted?(sessionId: string, messageId: string, muted: boolean): Promise<void>;
  /** 发送表情包：走 /chat 的 stickerIds，不是 attachmentIds。 */
  sendSticker?(sessionId: string, stickerId: string, clientMessageId: string): Promise<V9ChatReplyView>;
  /**
   * 发送消息。clientMessageId 是发送那一刻生成的幂等键；重试必须复用原值。
   * 老数据源不接收该参数时，服务端按无幂等键处理，行为不变。
   *
   * videoContext 是随消息视频的画面分析摘要：服务端以独立 user 消息块注入
   * 本次请求，不落盘、不进标题；老数据源可忽略该参数。空文本 + videoContext
   * 的纯视频消息服务端放行。
   *
   * signal 用于“停止生成”：非流式请求同样可以中止在途 HTTP；未实现的数据源
   * 忽略该参数时，停止按钮只会清理界面。
   *
   * DEFERRED(F2b-请求级模型)：providerId / modelId 为请求级模型选择，
   * 由对话框的模型切换提供；缺省时走服务端全局默认，不写回默认。
   */
  send(
    sessionId: string,
    text: string,
    imageIds?: string[],
    clientMessageId?: string,
    videoContext?: string,
    signal?: AbortSignal,
    /** options.deviceContext：设备授权数据的当轮摘要，服务端只注入本次请求、不落盘。 */
    /** options.fileIds：已上传文件 id，服务端把文件元信息/文本内容注入本次请求。 */
    /** options.providerId/modelId：本次请求使用的模型；缺省走服务端默认。 */
    options?: { deviceContext?: string; fileIds?: string[]; providerId?: string; modelId?: string }
  ): Promise<V9ChatReplyView>;
  /**
   * 流式发送：与 send 同参数，额外接收工具进度事件。
   * 返回 null 表示服务端不支持流式且尚未产生任何内容，调用方应回退到 send；
   * 失败抛错，用户主动中止时抛 name='AbortError' 的错误。
   * 可选：老数据源未实现时聊天页继续走非流式 send。
   */
  sendStream?(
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
  ): Promise<V9ChatReplyView | null>;
  newSession(): Promise<string>;
  /** 最近更新的会话 id；无会话或失败时返回 null。 */
  latestSessionId(): Promise<string | null>;
  /**
   * 读取会话真实上下文用量（最近一轮构建快照）。
   * 可选：老数据源未实现时输入卡不显示上下文入口。
   */
  getContextUsage?(
    sessionId: string,
    model?: { providerId?: string; modelId?: string }
  ): Promise<V9ContextUsageView>;
  /** 保存会话级上下文上限（tokens=null 清除）；可选，未实现时面板只读。 */
  setContextLimit?(sessionId: string, tokens: number | null): Promise<void>;
}

export interface V9ProfileGroupView {
  type: string;
  items: V9Memory[];
}

export interface V9ProfileFeedbackView {
  id: string;
  action: string;
  reason: string;
  time: string;
}

export interface V9ProfileView {
  activeCount: number;
  digest: string;
  groups: V9ProfileGroupView[];
  feedback: V9ProfileFeedbackView[];
}

/** 画像 tab 数据源：服务端从记忆派生的画像。 */
export interface V9ProfileSource {
  load(): Promise<V9ProfileView>;
}

/** 文件 tab 数据源：真实数据里 id 即工作区路径。 */
export interface V9FileReadResult {
  content: string;
  version: string;
  editable: boolean;
}

export interface V9FileSource {
  /** 列出指定目录（默认工作区根目录）；目录条目 type 为 DIR。 */
  list(path?: string): Promise<import('../data/tasks-files-mock').V9WorkspaceFile[]>;
  read?(id: string): Promise<V9FileReadResult>;
  /** 保存文本，返回服务端新版本号（用于后续乐观并发校验）。 */
  save?(id: string, content: string, version: string): Promise<string>;
  remove?(id: string): Promise<void>;
  /** 二进制文件：原生端下载到缓存并预览/分享，web 端触发浏览器下载。 */
  open?(id: string, name: string): Promise<void>;
  upload?(name: string, base64: string): Promise<void>;
}

/** 任务页展示用的任务视图（已把后端状态翻成中文）。 */
export interface V9TaskView {
  id: string;
  title: string;
  agent: string;
  badge: string;
  /** 展示用状态文案，例如「已运行 6 分钟」「结果已回传」。 */
  status: string;
  /** 子 Agent 完成后的结果摘要；由结果 SSE 推送填入。 */
  result?: string;
  /** 任务类型（可选）：办公交付任务据此在任务中心领取文件。 */
  taskType?: string;
}

/** 办公交付文件条目（只含 fileId 与元信息，绝不含服务端路径）。 */
export interface V9OfficeFileView {
  fileId: string;
  name: string;
  format: string;
  mime: string;
  sizeBytes: number;
  sizeLabel: string;
  previewable: boolean;
}

/**
 * 办公交付卡片视图（阶段 5C）。
 * 六态：making / confirming / ready / failed / cancelled / unavailable。
 */
export interface V9OfficeDeliveryView {
  taskId: string;
  taskType: string;
  state: 'making' | 'confirming' | 'ready' | 'failed' | 'cancelled' | 'unavailable';
  stateLabel: string;
  message: string;
  fileCount: number;
  files: V9OfficeFileView[];
  /**
   * 制作入口落盘的原消息 id（阶段 5C P2-1）。
   * 任务与消息的关联来自服务端持久化字段，刷新/分页后仍可定位；旧任务为 null。
   */
  parentMessageId?: string | null;
  completedAt?: string | null;
  /** 交付状态查询失败：卡片显示重试，不伪装成其它状态。 */
  refreshFailed?: boolean;
}

/** 办公交付分页结果（服务端按任务类型过滤 + 游标分页）。 */
export interface V9OfficeDeliveryPage {
  deliveries: V9OfficeDeliveryView[];
  /** 下一页游标；null 表示已到末尾。 */
  nextCursor: string | null;
}

/** 办公文件预览视图：txt/md 纯文本，csv 结构化表格，xlsx 轻量工作簿摘要。 */
/** 制作格式：docx/xlsx 由服务端能力声明决定是否出现，老服务只有前三种。 */
export type V9OfficeFileFormat = 'md' | 'csv' | 'txt' | 'docx' | 'xlsx' | 'pdf';
export type V9OfficeTemplate = 'minutes' | 'report';

export interface V9OfficeWorkbookColumn {
  title: string;
  type: string;
  titleTruncated?: boolean;
}

export interface V9OfficeWorkbookSheet {
  sheetIndex: number;
  name: string;
  rowCount: number;
  columnCount: number;
  columns: V9OfficeWorkbookColumn[];
  freezeHeader: boolean;
  autoFilter: boolean;
  hasTotals: boolean;
}

/** 阶段 6C3：XLSX 只读窗口能力（与生成开关独立，历史文件仍可读）。 */
export interface V9OfficeWorkbookCapabilities {
  available: boolean;
  usable: boolean;
  formats: string[];
  maxRows: number;
  maxColumns: number;
  maxCells: number;
}

export interface V9OfficeWorkbookCell {
  type: string;
  value: string | number | boolean;
  text: string;
  truncated?: boolean;
}

export interface V9OfficeWorkbookTotal {
  op: string;
  type: string;
  value: string | number;
  text: string;
}

export interface V9OfficeWorkbookWindowView {
  version: string;
  sheetIndex: number;
  rowOffset: number;
  colOffset: number;
  windowRows: number;
  windowColumns: number;
  rowCount: number;
  columnCount: number;
  columns: V9OfficeWorkbookColumn[];
  rows: (V9OfficeWorkbookCell | null)[][];
  totals?: (V9OfficeWorkbookTotal | null)[] | null;
  nextRowOffset: number | null;
  nextColOffset: number | null;
}

export interface V9OfficePreviewView {
  fileId: string;
  name: string;
  format: string;
  mime: string;
  sizeBytes: number;
  sizeLabel: string;
  kind: 'text' | 'table' | 'workbook';
  text?: string;
  columns: string[];
  rows: string[][];
  truncated: boolean;
  rowCount: number;
  columnCount: number;
  /** DOCX 摘要提示：内容摘要，排版以下载文件为准。 */
  note?: string;
  /** XLSX 轻量摘要：不透明版本与工作表摘要（不含行数据）。 */
  version?: string;
  sheets?: V9OfficeWorkbookSheet[];
}

/** 分页预览能力（阶段 6B+3）：服务端声明与客户端支持取交集后的结果。 */
export interface V9OfficePagePreviewCapabilities {
  enabled: boolean;
  available: boolean;
  formats: string[];
  widths: number[];
  search: boolean;
  leaseTtlMs: number | null;
  retryAfterMs: number | null;
  reason: string | null;
  usable: boolean;
  /** 6D2B：按格式声明能力；老服务缺字段时由 formats 推导。 */
  formatsAvailability?: Record<string, { available: boolean; reason: string | null }>;
  pdfReader?: { available: boolean; reason: string | null };
  supportedFormats?: string[];
}

export interface V9OfficePagePreviewPageMeta {
  page: number;
  widthPt: number;
  heightPt: number;
  aspectRatio: number;
}

/** 分页预览状态视图：preparing / ready / failed / unsupported。 */
export interface V9OfficePagePreviewStatusView {
  status: 'preparing' | 'ready' | 'failed' | 'unsupported';
  version: string | null;
  pageCount: number;
  pages: V9OfficePagePreviewPageMeta[];
  pageRatios: number[];
  searchable: boolean;
  widths: number[];
  retryAfterMs: number | null;
  leaseTtlMs: number | null;
  reason: string | null;
  code: string | null;
  retryable: boolean;
  message: string | null;
  degraded: string | null;
  format: string | null;
}

export interface V9OfficePagePreviewBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface V9OfficePagePreviewSnippet {
  text: string;
  boxes: V9OfficePagePreviewBox[];
}

export interface V9OfficePagePreviewSearchResult {
  page: number;
  snippets: V9OfficePagePreviewSnippet[];
}

export interface V9OfficePagePreviewSearchView {
  version: string;
  results: V9OfficePagePreviewSearchResult[];
  nextCursor: string | null;
  truncated: boolean;
  searchable: boolean;
}

/** 页图资源：Web 为 Blob URL，原生为私有临时文件；release 必须幂等。 */
export interface V9OfficePagePreviewImageResource {
  uri: string;
  etag: string | null;
  width: number | null;
  height: number | null;
  release: () => void;
}

export type V9OfficePagePreviewImageResult =
  | { kind: 'image'; resource: V9OfficePagePreviewImageResource }
  | { kind: 'not_modified'; etag: string | null };

/** 打开统一阅读器的输入（卡片只传文件身份与动作，不自行挂载阅读器）。 */
export interface V9OfficeReaderOpenOptions {
  source: V9OfficeSource;
  taskId: string;
  fileId: string;
  file: V9OfficeFileView;
  summary: V9OfficePreviewView | null;
  capability: V9OfficePagePreviewCapabilities | null;
  /** 低内存模式（测试/设置覆盖）；缺省按设备能力探测。 */
  lowMemory?: boolean;
  /** 阶段 6C3：工作簿只读能力（xlsx 使用；null/缺失时不发窗口请求）。 */
  workbookCapability?: V9OfficeWorkbookCapabilities | null;
  /** 统一宿主按该字段选择阅读器；缺省按 summary.kind / file.format 推导。 */
  readerKind?: 'page' | 'workbook';
  onDownload?: () => void | Promise<void>;
  onRequestSave?: () => void;
}

export interface V9OfficeReaderRequest extends V9OfficeReaderOpenOptions {
  openId: number;
}

/**
 * 办公交付数据源（阶段 5C）。未实现（mock / 未配置 API 地址）时：
 * 制作入口隐藏，聊天页与任务中心不渲染办公卡片，行为与旧版本一致。
 */
export interface V9OfficeSource {
  /** 服务端能力开关（GET / 的 capabilities.officeTools）。 */
  isEnabled(): Promise<boolean>;
  /**
   * 服务端可生成的格式（capabilities.officeFormats）。
   * 老服务没有该字段时返回 5C 的三种格式；入口按「服务端 ∩ 客户端支持」取交集。
   */
  formats?(): Promise<string[]>;
  /**
   * 按会话列出办公交付卡片（服务端 parentSessionId 持久关联）。
   * 服务端按任务类型过滤并游标分页：不把 limit 调大，用 nextCursor 持续访问历史。
   */
  listSessionDeliveries(
    sessionId: string,
    options?: { cursor?: string | null; limit?: number }
  ): Promise<V9OfficeDeliveryPage>;
  /** 按任务 ID 读取交付视图；非办公任务返回 null。 */
  listForTask(taskId: string): Promise<V9OfficeDeliveryView | null>;
  preview(taskId: string, fileId: string): Promise<V9OfficePreviewView>;
  /** Web 下载到本地；原生写缓存后系统预览或分享。 */
  download(taskId: string, fileId: string, name: string, mime: string): Promise<void>;
  /** 另存工作区；同名冲突抛 ApiError（code=office_save_conflict）。 */
  saveToWorkspace(
    taskId: string,
    fileId: string,
    options?: { directory?: string; name?: string }
  ): Promise<{ path: string; idempotent: boolean }>;
  /**
   * 订阅结果流（复用 /agent-results/stream 的既有通知与重连去重）。
   * SSE 只用于触发交付状态刷新，查询接口才是权威数据源。
   */
  subscribeTaskEvents(
    sessionId: string,
    onEvent: (events: V9AgentResultEvent[]) => void,
    signal: AbortSignal
  ): Promise<void>;
  /**
   * 确定性制作入口：直接创建 office.file.generate 任务。
   * 交付契约由服务端按任务类型注入；clientMessageId 是幂等键，
   * 重试必须复用同一个值。服务端同时把「制作文件」用户消息幂等落盘，
   * 并把 parentMessageId 写进任务，刷新/分页后仍能定位原消息。
   */
  createTask(input: {
    sessionId: string;
    parentMessageId: string | null;
    goal: string;
    files: {
      name: string;
      format: V9OfficeFileFormat;
      /** docx/pdf：用户选择的模板，模型不能覆盖。 */
      template?: V9OfficeTemplate;
      /** 6D2B：明确同源选择才传；未关联不传，旧请求与指纹兼容。 */
      sourceId?: string;
    }[];
    clientMessageId: string;
  }): Promise<V9OfficeTaskCreated>;
  /**
   * 阶段 6B+3：分页预览能力与四个接口。旧服务/旧测试替身可不实现：
   * 缺失时阅读器入口不出现，摘要/下载/另存保持原行为。
   */
  pagePreviewCapabilities?(): Promise<V9OfficePagePreviewCapabilities | null>;
  preparePagePreview?(
    taskId: string,
    fileId: string,
    options?: { signal?: AbortSignal }
  ): Promise<V9OfficePagePreviewStatusView>;
  getPagePreviewStatus?(
    taskId: string,
    fileId: string,
    options?: { signal?: AbortSignal }
  ): Promise<V9OfficePagePreviewStatusView>;
  fetchPagePreviewImage?(
    taskId: string,
    fileId: string,
    params: {
      page: number;
      width: number;
      version: string;
      etag?: string | null;
      lowMemory?: boolean;
      signal?: AbortSignal;
    }
  ): Promise<V9OfficePagePreviewImageResult>;
  searchPagePreview?(
    taskId: string,
    fileId: string,
    params: {
      query: string;
      version: string;
      cursor?: string | null;
      signal?: AbortSignal;
    }
  ): Promise<V9OfficePagePreviewSearchView>;
  /**
   * 阶段 6C3：XLSX 只读工作簿能力与窗口接口。旧服务/旧测试替身可不实现：
   * 缺失或不可用时只保留摘要/下载/另存，不发送任何窗口请求。
   */
  workbookPreviewCapabilities?(): Promise<V9OfficeWorkbookCapabilities | null>;
  fetchSheetWindow?(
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
  ): Promise<V9OfficeWorkbookWindowView>;
}

/** 制作任务创建结果：任务 + 服务端落盘的原消息。 */
export interface V9OfficeTaskCreated {
  taskId: string;
  /** 任务记录上的 parentMessageId（服务端权威值）。 */
  parentMessageId: string | null;
  /** 本次请求落盘/复用的用户消息；旧服务端不返回时为 null。 */
  parentMessage: V9OfficeParentMessage | null;
}

export interface V9OfficeParentMessage {
  id: string;
  content: string;
  createdAt: string;
}

/** 子 Agent 结果推送事件（来自 /agent-results/stream）。 */
export interface V9AgentResultEvent {
  type: 'result' | 'delivery_failed';
  taskId: string;
  status?: string;
  summary?: string;
  errorCode?: string;
}

/** 任务页展示用的待审批视图。 */
export interface V9ApprovalView {
  id: string;
  title: string;
  agent: string;
  badge: string;
  /** 展示用补充信息，例如「工作区写入 · 3 分钟前」。 */
  meta: string;
}

/**
 * 任务页数据源：进行中/已完成任务 + 取消。
 * 未注入时 TasksScreen 保持冻结 mock，verify:v9 零回归。
 */
export interface V9TaskSource {
  listActive(): Promise<V9TaskView[]>;
  listDone(): Promise<V9TaskView[]>;
  cancel(id: string): Promise<void>;
  /**
   * 订阅子 Agent 结果推送（SSE）。可选：未实现时任务页保持静态列表。
   * 实现一个 long-lived 连接，事件到达即回调；调用方负责在卸载时 abort。
   * 返回取消订阅函数。
   */
  subscribeResults?(
    onEvent: (events: V9AgentResultEvent[]) => void,
    signal: AbortSignal
  ): Promise<void>;
}

/** 待审批数据源：列出所有 Agent 的 pending 审批，并支持同意/拒绝。 */
export interface V9ApprovalSource {
  listPending(): Promise<V9ApprovalView[]>;
  decide(id: string, action: 'approve' | 'reject'): Promise<void>;
}

export type V9DeviceStatus = 'online' | 'background' | 'offline';

/** 设备中心展示视图；状态由服务端按心跳计算，前端只做展示。 */
export interface V9DeviceView {
  id: string;
  name: string;
  model: string;
  system: string;
  appVersion: string;
  status: V9DeviceStatus;
  statusLabel: string;
  lastSeenAt: string | null;
  lastSeenLabel: string;
  isCurrent: boolean;
  /** 设备服务不可用/未启用时的本机降级提示。 */
  notice?: string;
}

/**
 * 设备页数据源。list 负责拉取设备列表；后端不可用时由 adapter 返回本机降级项。
 * local 用于列表失败时单独取本机信息。
 */
export interface V9DeviceSource {
  list(): Promise<V9DeviceView[]>;
  local?(): Promise<V9DeviceView>;
}

/** 通话里派出的任务摘要（只读视图，不暴露内部 checkpoint）。 */
export interface V9CallTask {
  taskId: string;
  status: string;
  goal: string;
}

export interface V9CallAsrResult {
  text: string;
  durationMs: number | null;
  elapsedMs?: number;
}

export interface V9CallTurnInput {
  sessionId: string;
  callId?: string;
  text: string;
  clientMessageId?: string;
}

export interface V9CallVoice {
  url: string;
  cached?: boolean;
}

export interface V9CallTurnResult {
  ok: boolean;
  callId: string;
  reply: string;
  replies: { id: string; text: string }[];
  voice: V9CallVoice | null;
  toolSteps: { name: string; ok: boolean }[] | null;
  tasks: V9CallTask[];
  model: string;
  providerId: string;
  sessionId: string;
}

export interface V9CallAnnounceInput {
  sessionId: string;
  callId?: string;
  taskIds: string[];
}

/** 播报稿与语音；voice 为 null 表示合成失败，调用方用 text 走通用 TTS 兜底。 */
export interface V9CallAnnounceResult {
  ok: boolean;
  text: string;
  voice: V9CallVoice | null;
  taskIds: string[];
  count: number;
  voiceError?: string;
}

/** 一条「通话以来完成、但没在通话里听到」的结果。 */
export interface V9CallPendingItem {
  taskId: string;
  status: string;
  summary: string;
  finishedAt: string | null;
}

/** 挂断回执：pendingResults 是挂断那一刻还没播出去的条数。 */
export interface V9CallEndResult {
  ok: boolean;
  callId: string | null;
  startedAt?: string | null;
  endedAt?: string | null;
  durationMs?: number;
  pendingResults: number;
}

/** 进入对话页时的提示数据；ack 表示「已展示给用户，别再重复提示」。 */
export interface V9CallPendingResult {
  ok: boolean;
  callId: string | null;
  count: number;
  items: V9CallPendingItem[];
}

/** 实时识别的一句定稿。 */
export interface V9CallSentence {
  text: string;
  sentenceId: number | null;
  beginTime: number | null;
  endTime: number | null;
}

/** 实时识别事件：partial 是当前句增量，sentence 是句末定稿。 */
export interface V9CallStreamHandlers {
  onReady: (event: { sampleRate: number }) => void;
  onPartial: (event: { text: string; sentenceId: number | null }) => void;
  onSentence: (event: V9CallSentence) => void;
  onDone: (event: { text: string; sentences: V9CallSentence[] }) => void;
  onError: (event: { code: string; message: string }) => void;
  onClose: () => void;
}

/** 实时识别句柄：音频上行、结束、放弃。 */
export interface V9CallStream {
  sendAudio: (chunk: ArrayBuffer) => void;
  finish: () => void;
  cancel: () => void;
}

/** 通话数据源：识别用户语音、提交前台回合、把任务结果压成播报稿、订阅结果流、结束后提示。 */
export interface V9CallSource {
  transcribe(uri: string, mime: string): Promise<V9CallAsrResult>;
  turn(input: V9CallTurnInput): Promise<V9CallTurnResult>;
  announce(input: V9CallAnnounceInput): Promise<V9CallAnnounceResult>;
  /**
   * 实时识别流：麦克风常开、边说边出字、句末由服务端判定。
   * 数据源不支持实时（老后端 / 无 API 地址）时返回 null，调用方回落到轮次制。
   */
  stream?(sessionId: string, handlers: V9CallStreamHandlers): V9CallStream | null;
  /**
   * 订阅本会话的结果流（任务完成/失败）。
   * v9 源码不得相对引用仓库根部的 lib/，所以订阅能力由数据源注入。
   * signal abort 时停止订阅。
   */
  subscribeResults(
    sessionId: string,
    onEvent: (events: V9AgentResultEvent[]) => void,
    signal: AbortSignal
  ): Promise<void>;
  /** 结束通话：只记结束时间，不取消任务（老数据源可不实现）。 */
  end?(input: { sessionId: string; callId: string }): Promise<V9CallEndResult>;
  /** 通话结果待提示：进入对话页时问一次（老数据源可不实现）。 */
  pending?(sessionId: string, options?: { ack?: boolean }): Promise<V9CallPendingResult>;
}

export interface V9WechatAccount {
  botId: string;
  userId: string;
  baseUrl?: string;
  connectedAt?: string;
}

/** 微信通道状态；不包含 bot token。 */
export interface V9WechatStatus {
  ok?: boolean;
  connected: boolean;
  account: V9WechatAccount | null;
  sessionId: string;
  updatedAt: string | null;
  monitor?: { running: boolean; pausedUntil: string | null } | null;
}

/** 二维码登录：url 交给微信打开，qrcode 用于轮询。 */
export interface V9WechatLogin {
  ok?: boolean;
  qrcode: string;
  url: string;
  expiresInMs?: number;
}

export type V9WechatLoginState =
  | 'wait'
  | 'scaned'
  | 'confirmed'
  | 'expired'
  | 'need_verifycode'
  | 'verify_code_blocked'
  | 'binded_redirect'
  | 'scaned_but_redirect'
  | string;

export interface V9WechatLoginStatus {
  ok?: boolean;
  status: V9WechatLoginState;
  needVerifyCode?: boolean;
  account?: V9WechatAccount | null;
}

export interface V9WechatSource {
  status(): Promise<V9WechatStatus>;
  startLogin(): Promise<V9WechatLogin>;
  pollLogin(qrcode: string, verifyCode?: string): Promise<V9WechatLoginStatus>;
  disconnect(): Promise<V9WechatStatus>;
}

/** 系统监控的查询区间：与后端 /monitoring/metrics 的分桶粒度对应。 */
export type V9MonitoringRange = '1h' | '24h' | '7d';

/** 监控健康状态：disabled 与 no_data 都不是「健康」，页面必须区分展示。 */
export type V9MonitoringHealthStatus = 'ok' | 'degraded' | 'no_data' | 'disabled';

export interface V9MonitoringCardMetric {
  label: string;
  /** 已格式化；无样本时为「—」，不伪装成 0。 */
  value: string;
  approximate?: boolean;
}

export interface V9MonitoringCardView {
  id: string;
  title: string;
  /** no_data 表示窗口内没有样本，卡片需要显示「无样本」。 */
  dataStatus: 'ok' | 'no_data' | 'disabled';
  value: string;
  unit: string;
  metrics: V9MonitoringCardMetric[];
}

export interface V9MonitoringTrendSeries {
  id: 'http' | 'model' | 'tool';
  label: string;
  /** 每分钟桶的计数；绘图只关心相对高度。 */
  points: number[];
}

export interface V9MonitoringTrendView {
  series: V9MonitoringTrendSeries[];
  fromLabel: string;
  midLabel: string;
  toLabel: string;
  /** 三条序列共享的纵轴上限，避免各自缩放看不出量级差。 */
  max: number;
}

export interface V9MonitoringTraceView {
  id: string;
  model: string;
  status: string;
  /** 失败/超时/拒绝为 true：列表里显示橙色状态点。 */
  warn: boolean;
  timeLabel: string;
  durationLabel: string;
  tokensLabel: string;
}

export interface V9MonitoringAlertView {
  id: string;
  level: string;
  code: string;
  source: string;
  timeLabel: string;
}

export interface V9MonitoringStorageRowView {
  id: string;
  label: string;
  value: string;
}

export interface V9MonitoringSnapshot {
  /** ISO 时间戳：数据生成时间（服务端）。 */
  generatedAt: string;
  updatedLabel: string;
  status: V9MonitoringHealthStatus;
  statusLabel: string;
  statusNote: string;
  /** 是否演示数据（没有 live 源时页面回落 mock）。 */
  sample: boolean;
  cards: V9MonitoringCardView[];
  trend: V9MonitoringTrendView;
  traces: V9MonitoringTraceView[];
  tracesTotal: number;
  alerts: V9MonitoringAlertView[];
  firingAlerts: number;
  storage: V9MonitoringStorageRowView[];
}

export interface V9MonitoringTraceStageView {
  key: string;
  label: string;
  value: string;
}

export interface V9MonitoringTraceDetailView {
  id: string;
  model: string;
  timeLabel: string;
  statusLabel: string;
  warn: boolean;
  durationLabel: string;
  tokensLabel: string;
  toolsLabel: string;
  /** 候选/选中/接受/注入/发送/消费 六阶段；consumed 固定「未采集」。 */
  stages: V9MonitoringTraceStageView[];
  note: string;
}

export interface V9MonitoringSource {
  loadSnapshot(range: V9MonitoringRange): Promise<V9MonitoringSnapshot>;
  /** 详情查不到（超出保留期）时返回 null，由页面提示而不是渲染空壳。 */
  loadTraceDetail(traceId: string): Promise<V9MonitoringTraceDetailView | null>;
}

/**
 * 用量页区间：监控调用链最多保留 7 天，更长的窗口后端会直接 400，
 * 因此不提供 30 天/全部，避免页面展示截断后的假总量。
 */
export type V9UsageRange = '24h' | '7d';

export interface V9UsageBarView {
  key: string;
  label: string;
  tokens: number;
}

export interface V9UsageModelView {
  id: string;
  name: string;
  tokens: number;
  /** 占窗口内已知 Token 的比例（0..1）。 */
  share: number;
}

export interface V9UsageSnapshot {
  generatedAt: string;
  /** 24 小时窗口按小时分桶，7 天窗口按本地自然日分桶。 */
  granularity: 'hour' | 'day';
  bars: V9UsageBarView[];
  axis: [string, string, string];
  /** Token 只累计供应商 usage；缺失的调用链只计数，绝不估算。 */
  totalTokens: number;
  requests: number;
  activeDays: number;
  activeTotalDays: number;
  streakDays: number;
  peak: V9UsageBarView | null;
  models: V9UsageModelView[];
  /** 至少有一次模型调用且 token 可用的调用链数。 */
  tracesWithUsage: number;
  /** 实际扫描的调用链条数（含没有模型调用的 HTTP 链路）。 */
  tracesScanned: number;
  /** 窗口内的调用链总数；超过扫描上限时大于 tracesScanned。 */
  tracesTotal: number;
  truncated: boolean;
  /** 供应商没有返回 usage 的调用链数；这些不计入 Token。 */
  usageMissing: number;
  /** 监控关闭时后端返回 disabled，页面要明确说「未开启」。 */
  disabled: boolean;
}

export interface V9UsageSource {
  loadUsage(range: V9UsageRange): Promise<V9UsageSnapshot>;
}
