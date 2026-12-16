// 端点路径与查询串的唯一出口（阶段 4）。
//
// 重构前路径以模板字符串散落在 hooks / 组件 / lib 里（'/model-providers/${id}/test'
// 这类拼接错一个字符，只有运行到才炸）。集中在这里后：
//   - 路径拼错在 tsc 阶段就会被发现
//   - 加参数（如 sessionId）时只需改一处
//   - 测试与文档可以直接引用同一份常量

export const API_PATHS = {
  // 应用信息（根接口返回 name/status/version）
  appInfo: '/',

  // 会话
  sessions: '/sessions',
  sessionDelete: (id: string) => `/sessions/${encodeURIComponent(id)}`,
  session: (id: string) => `/sessions/${encodeURIComponent(id)}`,
  // 会话真实上下文用量（最近一轮构建快照）；模型参数只用于新会话解析窗口分母。
  sessionContext: (id: string, model?: { providerId?: string; modelId?: string }) => {
    const params = new URLSearchParams();
    if (model?.providerId) params.set('providerId', model.providerId);
    if (model?.modelId) params.set('modelId', model.modelId);
    const query = params.toString();
    return `/sessions/${encodeURIComponent(id)}/context${query ? `?${query}` : ''}`;
  },
  sessionContextLimit: (id: string) =>
    `/sessions/${encodeURIComponent(id)}/context-limit`,

  // 历史
  history: (sessionId: string, limit = 200, before?: string | null) =>
    `/history?sessionId=${encodeURIComponent(sessionId)}&limit=${limit}` +
    (before ? `&before=${encodeURIComponent(before)}` : ''),
  historyClear: '/history/clear',
  historyRecall: '/history/recall',
  historyVoice: '/history/voice',

  // 通话（P1）
  callAsr: '/call/asr',
  callTurn: '/call/turn',
  callAnnounce: '/call/announce',
  callEnd: '/call/end',
  callPending: (sessionId: string, options: { ack?: boolean } = {}) =>
    `/call/pending?sessionId=${encodeURIComponent(sessionId)}${options.ack ? '&ack=1' : ''}`,

  // 情绪 / 人格
  emotion: '/emotion',
  persona: '/persona',
  agentPolicy: '/agent-policy',

  // Memory Bot
  agents: '/agents',
  agent: (botId: string) => `/agents/${encodeURIComponent(botId)}`,
  agentConfig: (botId: string) =>
    `/agents/${encodeURIComponent(botId)}/config`,
  agentCredentials: (botId: string) =>
    `/agents/${encodeURIComponent(botId)}/credentials`,
  agentCredential: (botId: string, credentialId: string) =>
    `/agents/${encodeURIComponent(botId)}/credentials/${encodeURIComponent(credentialId)}`,
  agentCredentialVerify: (botId: string) =>
    `/agents/${encodeURIComponent(botId)}/credentials/verify`,
  agentSessions: (botId: string) =>
    `/agents/${encodeURIComponent(botId)}/sessions`,
  agentSession: (botId: string, sessionId: string) =>
    `/agents/${encodeURIComponent(botId)}/sessions/${encodeURIComponent(sessionId)}`,
  agentChat: (botId: string) =>
    `/agents/${encodeURIComponent(botId)}/chat`,
  agentChatStream: (botId: string) =>
    `/agents/${encodeURIComponent(botId)}/chat/stream`,
  agentResultsStream: (sessionId: string) =>
    `/agent-results/stream?sessionId=${encodeURIComponent(sessionId)}`,
  agentEvents: (botId: string, limit = 30) =>
    `/agents/${encodeURIComponent(botId)}/events?limit=${limit}`,
  agentPermissions: (botId: string) =>
    `/agents/${encodeURIComponent(botId)}/permissions`,
  agentApprovals: (botId: string, limit = 50) =>
    `/agents/${encodeURIComponent(botId)}/approvals?limit=${limit}`,
  agentApprovalCreate: (botId: string) =>
    `/agents/${encodeURIComponent(botId)}/approvals`,
  agentApproval: (approvalId: string) =>
    `/agent-approvals/${encodeURIComponent(approvalId)}`,
  agentApprovalApprove: (approvalId: string) =>
    `/agent-approvals/${encodeURIComponent(approvalId)}/approve`,
  agentApprovalReject: (approvalId: string) =>
    `/agent-approvals/${encodeURIComponent(approvalId)}/reject`,
  agentApprovalExecute: (approvalId: string) =>
    `/agent-approvals/${encodeURIComponent(approvalId)}/execute`,
  agentTasks: (botId: string, limit = 20) =>
    `/agent-tasks?botId=${encodeURIComponent(botId)}&limit=${limit}`,
  /** 跨 Agent 的任务列表（任务页用）：不传 botId，取全部。 */
  agentTasksAll: (limit = 20) => `/agent-tasks?limit=${limit}`,
  agentTaskCreate: '/agent-tasks',
  agentTask: (taskId: string) =>
    `/agent-tasks/${encodeURIComponent(taskId)}`,
  agentTaskCancel: (taskId: string) =>
    `/agent-tasks/${encodeURIComponent(taskId)}/cancel`,
  /** 按原会话过滤任务列表（办公交付卡片用）：服务端 listTasksScoped 支持该参数。 */
  agentTasksBySession: (
    sessionId: string,
    limit = 50,
    options: { taskType?: string; cursor?: string | null } = {}
  ) => {
    const parts = [
      `parentSessionId=${encodeURIComponent(sessionId)}`,
      `limit=${encodeURIComponent(String(limit))}`,
    ];
    if (options.taskType) parts.push(`taskType=${encodeURIComponent(options.taskType)}`);
    if (options.cursor) parts.push(`cursor=${encodeURIComponent(options.cursor)}`);
    return `/agent-tasks?${parts.join('&')}`;
  },

  // 办公交付文件（阶段 5C）：列表 / 预览 / 下载 / 另存工作区。
  // 客户端只拿 fileId 与接口路径，绝不接触服务端文件路径。
  agentTaskOfficeFiles: (taskId: string) =>
    `/agent-tasks/${encodeURIComponent(taskId)}/office-files`,
  agentTaskOfficeFilePreview: (taskId: string, fileId: string) =>
    `/agent-tasks/${encodeURIComponent(taskId)}/office-files/${encodeURIComponent(fileId)}/preview`,
  // 阶段 6C3：XLSX 只读工作表窗口。参数逐个编码，版本保持不透明。
  agentTaskOfficeFileSheetWindow: (
    taskId: string,
    fileId: string,
    query: {
      version: string;
      sheetIndex: number;
      rowOffset: number;
      rowLimit: number;
      colOffset: number;
      colLimit: number;
    }
  ) =>
    `/agent-tasks/${encodeURIComponent(taskId)}/office-files/${encodeURIComponent(fileId)}/sheet-window` +
    `?version=${encodeURIComponent(query.version)}` +
    `&sheetIndex=${encodeURIComponent(String(query.sheetIndex))}` +
    `&rowOffset=${encodeURIComponent(String(query.rowOffset))}` +
    `&rowLimit=${encodeURIComponent(String(query.rowLimit))}` +
    `&colOffset=${encodeURIComponent(String(query.colOffset))}` +
    `&colLimit=${encodeURIComponent(String(query.colLimit))}`,
  agentTaskOfficeFileDownload: (taskId: string, fileId: string) =>
    `/agent-tasks/${encodeURIComponent(taskId)}/office-files/${encodeURIComponent(fileId)}/download`,
  agentTaskOfficeFileSave: (taskId: string, fileId: string) =>
    `/agent-tasks/${encodeURIComponent(taskId)}/office-files/${encodeURIComponent(fileId)}/save-to-workspace`,
  // 分页预览服务（阶段 6B+2）：POST 准备 / GET 状态 / 按页 PNG / 搜索。
  agentTaskOfficeFilePagePreview: (taskId: string, fileId: string) =>
    `/agent-tasks/${encodeURIComponent(taskId)}/office-files/${encodeURIComponent(fileId)}/page-preview`,
  agentTaskOfficeFilePagePreviewPage: (
    taskId: string,
    fileId: string,
    page: number,
    width: number,
    version: string
  ) =>
    `/agent-tasks/${encodeURIComponent(taskId)}/office-files/${encodeURIComponent(fileId)}/page-preview/pages/${encodeURIComponent(String(page))}` +
    `?width=${encodeURIComponent(String(width))}&version=${encodeURIComponent(version)}`,
  agentTaskOfficeFilePagePreviewSearch: (
    taskId: string,
    fileId: string,
    query: string,
    version: string,
    cursor?: string | null
  ) =>
    `/agent-tasks/${encodeURIComponent(taskId)}/office-files/${encodeURIComponent(fileId)}/page-preview/search` +
    `?q=${encodeURIComponent(query)}&version=${encodeURIComponent(version)}` +
    (cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''),

  // 办公文件分页预览（阶段 6B+2）：准备 / 状态 / 页图 / 搜索。
  // 准备与状态分开：prepare 触发缓存或排版，status 供客户端轮询并续租。
  agentTaskOfficeFilePagePreview: (taskId: string, fileId: string) =>
    `/agent-tasks/${encodeURIComponent(taskId)}/office-files/${encodeURIComponent(fileId)}/page-preview`,
  agentTaskOfficeFilePagePreviewImage: (
    taskId: string,
    fileId: string,
    page: number,
    width: number,
    version?: string | null
  ) => {
    const params = new URLSearchParams({ width: String(width) });
    if (version) params.set('version', version);
    return (
      `/agent-tasks/${encodeURIComponent(taskId)}/office-files/${encodeURIComponent(fileId)}` +
      `/page-preview/pages/${encodeURIComponent(String(page))}?${params.toString()}`
    );
  },
  agentTaskOfficeFilePagePreviewSearch: (
    taskId: string,
    fileId: string,
    q: string,
    options: { cursor?: string | null; version?: string | null } = {}
  ) => {
    const params = new URLSearchParams({ q });
    if (options.cursor) params.set('cursor', options.cursor);
    if (options.version) params.set('version', options.version);
    return (
      `/agent-tasks/${encodeURIComponent(taskId)}/office-files/${encodeURIComponent(fileId)}` +
      `/page-preview/search?${params.toString()}`
    );
  },

  // 记忆
  memory: '/memory',
  // 只读审计视图：包含 pending / archived / superseded，供 Memory Center 使用
  memoryAll: '/memory?scope=all',
  memoryDelete: '/memory/delete',
  memoryClear: '/memory/clear',
  memoryPending: '/memory/pending',
  memoryConfirm: '/memory/confirm',
  memoryReject: '/memory/reject',
  memoryArchive: '/memory/archive',
  memoryWriteAttempts: '/memory/write-attempts',

  // P5 画像与反馈
  profile: '/profile',
  profileWithInactive: '/profile?includeInactive=1',
  profileFeedback: '/profile/feedback',

  // 设备中心
  devices: '/devices',
  deviceHeartbeat: '/devices/heartbeat',

  // 附件上传
  uploads: '/uploads/image',
  uploadImage: (id: string) => `/uploads/image/${encodeURIComponent(id)}`,
  // 普通文件（非图片）
  uploadFile: '/uploads/file',
  fileUpload: (id: string) => `/uploads/file/${encodeURIComponent(id)}`,
  fileDocument: (id: string) => `/uploads/file/${encodeURIComponent(id)}/document`,
  fileReparse: (id: string) => `/uploads/file/${encodeURIComponent(id)}/document/reparse`,
  fileDelete: (id: string) => `/uploads/file/${encodeURIComponent(id)}`,

  // 表情包仓库
  stickerRepo: '/sticker-repo',
  sticker: (id: string) => `/sticker-repo/${encodeURIComponent(id)}`,
  stickerImage: (id: string) => `/sticker-repo/${encodeURIComponent(id)}/image`,

  // 聊天
  chat: '/chat',
  chatStream: '/chat/stream',

  // 微信 ClawBot 通道
  wechatStatus: '/wechat/status',
  wechatLoginQr: '/wechat/login/qr',
  wechatLoginQrStatus: (qrcode: string, verifyCode?: string) =>
    `/wechat/login/qr/status?qrcode=${encodeURIComponent(qrcode)}` +
    (verifyCode ? `&verifyCode=${encodeURIComponent(verifyCode)}` : ''),
  wechatDisconnect: '/wechat/disconnect',

  // 视频画面分析（裸流上传后按任务轮询）
  videoJobs: '/video/jobs',
  videoJob: (id: string) => `/video/jobs/${encodeURIComponent(id)}`,
  videoJobTimeline: (id: string) =>
    `/video/jobs/${encodeURIComponent(id)}/timeline`,

  // 模型服务商
  modelProviders: '/model-providers',
  modelProvider: (id: string) =>
    `/model-providers/${encodeURIComponent(id)}`,
  modelProviderModel: (providerId: string, modelId: string) =>
    `/model-providers/${encodeURIComponent(providerId)}/models/${encodeURIComponent(modelId)}`,
  // 读取接口模型：探测上游 /models 并合并本地缺失项。
  modelProviderSync: (id: string) =>
    `/model-providers/${encodeURIComponent(id)}/models/sync`,
  modelProviderTest: (id: string) =>
    `/model-providers/${encodeURIComponent(id)}/test`,
  modelProviderEnabled: (id: string) =>
    `/model-providers/${encodeURIComponent(id)}/enabled`,
  modelDefaults: '/model-providers/default',

  // 在线状态
  presenceReport: '/presence/report',
  presence: (sessionId: string) =>
    `/presence?sessionId=${encodeURIComponent(sessionId)}`,

  // 系统监控（只读）
  monitoringMeta: '/monitoring/meta',
  monitoringOverview: (from: string, to: string) =>
    monitoringQuery('/monitoring/overview', { from, to }),
  monitoringMetrics: (from: string, to: string, names?: string[]) =>
    monitoringQuery('/monitoring/metrics', {
      from,
      to,
      ...(names && names.length ? { names: names.join(',') } : {}),
    }),
  monitoringTraces: (params: Record<string, string | number | undefined>) =>
    monitoringQuery('/monitoring/traces', params),
  monitoringTrace: (traceId: string) =>
    `/monitoring/traces/${encodeURIComponent(traceId)}`,
  monitoringEvents: (params: Record<string, string | number | undefined>) =>
    monitoringQuery('/monitoring/events', params),
  monitoringAudit: (from: string, to: string, limit = 50) =>
    monitoringQuery('/monitoring/audit', { from, to, limit }),
  monitoringTools: (from: string, to: string) =>
    monitoringQuery('/monitoring/tools', { from, to }),
  monitoringModels: (from: string, to: string) =>
    monitoringQuery('/monitoring/models', { from, to }),
  monitoringAlerts: '/monitoring/alerts',
  monitoringHealth: '/monitoring/health',
  // 任务书接法 a：工作区写入确认往返（pending 凭据在 toolSteps.pendingConfirmation）
  workspacePendingConfirm: (id: string) =>
    `/workspace/pending/${encodeURIComponent(id)}/confirm`,
  workspacePendingReject: (id: string) =>
    `/workspace/pending/${encodeURIComponent(id)}/reject`,
  // Bluebird 文件页：所有资源路径都作为查询参数编码，不拼接到服务器文件路径。
  workspaceFiles: (path = '.', search?: string) =>
    `/workspace/files?path=${encodeURIComponent(path)}` +
    (search ? `&search=${encodeURIComponent(search)}` : ''),
  workspaceFileText: (path: string) =>
    `/workspace/files/text?path=${encodeURIComponent(path)}`,
  workspaceFileTextSave: '/workspace/files/text',
  workspaceFileUpload: '/workspace/files/upload',
  workspaceFileDownload: (path: string) =>
    `/workspace/files/download?path=${encodeURIComponent(path)}`,
  // 任务书 2026-11-21：技能系统（设置页技能面板）
  skillsList: '/skills',
  skillsUpdate: '/skills',
} as const;

function monitoringQuery(
  path: string,
  params: Record<string, string | number | undefined>
): string {
  const query = Object.entries(params)
    .filter(([, value]) => value !== undefined && value !== '')
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
    .join('&');

  return query ? `${path}?${query}` : path;
}
