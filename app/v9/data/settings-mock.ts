export type V9SettingsSection =
  | 'voice'
  | 'model'
  | 'custom-model'
  | 'search-mcp'
  | 'memory'
  | 'autonomy'
  | 'system'
  | 'skills'
  | 'usage'
  | 'connections'
  | 'server-connection'
  | 'profile'
  | 'devices'
  | 'wallpaper'
  | 'avatar'
  | 'account'
  | 'language'
  | 'font-size'
  | 'about';

export type V9ConnectionId =
  | 'wechat'
  | 'github'
  | 'qqmail'
  | 'gmail'
  | 'system-calendar'
  | 'system-messages'
  | 'system-location'
  | 'system-contacts'
  | 'system-files';

export interface V9Model {
  id: string;
  name: string;
  description: string;
  /** 真实数据源下所属服务商 id；mock 数据表示内置 DeepSeek 分组。 */
  providerId?: string;
  /** 供应商分组卡片展示名；mock 数据表示内置 DeepSeek 分组。 */
  providerName?: string;
  /** 真实数据源下是否为当前默认模型。 */
  isDefault?: boolean;
  /** 服务端声明的模型能力；缺省按不支持处理。 */
  capabilities?: { vision?: boolean; tools?: boolean; reasoning?: boolean };
  /** 视觉能力由上游同步或用户手动设置；手动值优先于后续同步。 */
  visionCapabilitySource?: 'provider_models' | 'manual';
  /** 工具调用能力由上游同步或用户手动设置；手动值优先于后续同步。 */
  toolsCapabilitySource?: 'provider_models' | 'manual';
  /** 推理能力来源；保留已保存的手动值并记录上游同步值。 */
  reasoningCapabilitySource?: 'provider_models' | 'manual';
  /** 服务商声明的真实上下文窗口（tokens）；未声明时为 undefined。 */
  contextWindow?: number;
}

export const V9_MODELS: V9Model[] = [
  { id: 'deepseek-flash', name: 'DeepSeek V4.1 Flash（1214）', description: '工具 · 视觉 · 1M 窗口声明', providerId: 'deepseek', providerName: 'DeepSeek', contextWindow: 1048576 },
  { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro（0813）', description: '工具 · 文本 · 1M 窗口声明', providerId: 'deepseek', providerName: 'DeepSeek', contextWindow: 1048576 },
];

export const V9_SUPPLIERS = [
  { id: 'deepseek', name: 'DeepSeek', icon: 'deepseek' },
  { id: 'qwen', name: 'Qwen', icon: 'qwen' },
  { id: 'custom', name: '自定义供应商', icon: 'plus' },
] as const;

export const V9_SUPPLIER_MODELS = {
  deepseek: [
    { id: 'deepseek-chat', name: 'DeepSeek Chat' },
    { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner' },
  ],
  qwen: [
    { id: 'qwen-max', name: 'Qwen Max' },
    { id: 'qwen-plus', name: 'Qwen Plus' },
    { id: 'qwen-turbo', name: 'Qwen Turbo' },
  ],
} as const;

export interface V9Connection {
  id: V9ConnectionId;
  name: string;
  icon: string;
  connected: boolean;
  account: string;
  description: string;
  shortDescription: string;
  toggleLabel: string;
}

export const V9_CONNECTIONS: V9Connection[] = [
  { id: 'wechat', name: '微信 ClawBot', icon: 'chat', connected: false, account: '未连接', description: '在微信中与 Bluebird 收发消息。当你发消息后，微信 ClawBot 仅接收 Bluebird 在 24 小时内的回复。', shortDescription: '在微信里和 Bluebird 聊天', toggleLabel: '连接微信' },
  { id: 'github', name: 'GitHub', icon: 'github', connected: true, account: 'songze4401', description: '连接后，Bluebird 可以读取你授权的仓库信息、Issue 和 Pull Request，并在聊天中直接引用。', shortDescription: '读取仓库、Issue 与 Pull Request', toggleLabel: '断开连接' },
  { id: 'qqmail', name: 'QQ 邮箱', icon: 'qqmail', connected: true, account: 'songze@qq.com', description: '连接后，Bluebird 可以搜索、阅读和起草邮件。发送前仍会请求你的确认。', shortDescription: '搜索、阅读和起草邮件', toggleLabel: '断开连接' },
  { id: 'gmail', name: 'Gmail', icon: 'gmail', connected: false, account: 'songze@gmail.com', description: '连接后，Bluebird 可以搜索、阅读和起草 Gmail 邮件。发送前仍会请求你的确认。', shortDescription: '搜索、阅读和起草邮件', toggleLabel: '连接 Gmail' },
  { id: 'system-calendar', name: '日历', icon: 'calendar', connected: false, account: '已允许', description: '允许 Bluebird 读取本机日历中的日程和提醒，用于查询时间、安排任务和生成摘要。', shortDescription: '读取日程与提醒', toggleLabel: '连接 日历' },
  { id: 'system-messages', name: '信息', icon: 'chat', connected: false, account: '已允许', description: '允许 Bluebird 读取和发送短信。发送前会展示内容并请求你的确认。', shortDescription: '读取和发送短信', toggleLabel: '连接 信息' },
  { id: 'system-location', name: '位置', icon: 'location', connected: false, account: '已允许', description: '允许 Bluebird 在需要时获取当前位置或近期轨迹，用于出行、提醒和本地信息查询。', shortDescription: '获取当前位置与轨迹', toggleLabel: '连接 位置' },
  { id: 'system-contacts', name: '通讯录', icon: 'contacts', connected: false, account: '已允许', description: '允许 Bluebird 读取通讯录联系人，用于查找姓名、电话号码和整理通信记录。', shortDescription: '读取联系人', toggleLabel: '连接 通讯录' },
  { id: 'system-files', name: '系统文件', icon: 'file', connected: false, account: '已允许', description: '允许 Bluebird 访问你授权的系统文件，用于预览、整理和内容检索。', shortDescription: '访问授权的系统文件', toggleLabel: '连接 系统文件' },
];

export type V9MemoryStatus = '活跃' | '待确认' | '冲突待裁决' | '历史版本' | '已归档' | '已过期';
export type V9MemoryType = '偏好' | '身份' | '目标' | '关系' | '事实' | '规则';

export interface V9Memory {
  id: string;
  content: string;
  type: V9MemoryType;
  status: V9MemoryStatus;
  keywords: string[];
  confidence: number;
  createdAt: string;
  updatedAt: string;
  validFrom: string;
  validTo?: string;
  sourceQuote: string;
  sourceSessionId: string;
  sourceCount: number;
  supersededBy?: string;
}

export const V9_MEMORIES: V9Memory[] = [
  { id: 'mem-pref-1', content: '复杂问题先给结论，再给依据。', type: '偏好', status: '活跃', keywords: ['沟通', '结论', '验证'], confidence: 0.94, createdAt: '2026-11-03T09:20:00.000Z', updatedAt: '2026-11-27T14:32:00.000Z', validFrom: '2026-11-03T09:20:00.000Z', sourceQuote: '复杂任务希望先给结论，并附上验证依据。', sourceSessionId: 'sess-ui-polish', sourceCount: 2 },
  { id: 'mem-id-1', content: '用户使用简体中文交流。', type: '身份', status: '活跃', keywords: ['语言', '简体中文'], confidence: 0.99, createdAt: '2026-10-28T10:00:00.000Z', updatedAt: '2026-10-28T10:00:00.000Z', validFrom: '2026-10-28T10:00:00.000Z', sourceQuote: '请用简体中文回复。', sourceSessionId: 'sess-language', sourceCount: 1 },
  { id: 'mem-goal-1', content: 'Bluebird 用于持续迭代个人 AI 助手。', type: '目标', status: '活跃', keywords: ['Bluebird', '长期项目', '个人助手'], confidence: 0.9, createdAt: '2026-11-16T08:30:00.000Z', updatedAt: '2026-11-16T08:30:00.000Z', validFrom: '2026-11-16T08:30:00.000Z', sourceQuote: '这个项目会持续迭代，希望复用现有能力。', sourceSessionId: 'sess-project', sourceCount: 1 },
  { id: 'mem-pref-2', content: '界面改动先交付可交互预览，再进入实现。', type: '偏好', status: '活跃', keywords: ['界面', '预览', '验收'], confidence: 0.86, createdAt: '2026-11-12T18:40:00.000Z', updatedAt: '2026-11-12T18:40:00.000Z', validFrom: '2026-11-12T18:40:00.000Z', sourceQuote: '先看效果图，再实现。', sourceSessionId: 'sess-design', sourceCount: 1 },
  { id: 'mem-pending-1', content: '第二版保留现有功能，统一布局与视觉。', type: '偏好', status: '待确认', keywords: ['版本', '布局', '视觉'], confidence: 0.62, createdAt: '2026-11-29T13:58:00.000Z', updatedAt: '2026-11-29T13:58:00.000Z', validFrom: '2026-11-29T13:58:00.000Z', sourceQuote: '保留现有功能，统一布局与视觉。', sourceSessionId: 'sess-ui-polish', sourceCount: 1 },
  { id: 'mem-contested-1', content: '用户偏好高对比度界面。', type: '偏好', status: '冲突待裁决', keywords: ['界面', '对比度'], confidence: 0.71, createdAt: '2026-11-29T14:02:00.000Z', updatedAt: '2026-11-29T14:02:00.000Z', validFrom: '2026-11-29T14:02:00.000Z', sourceQuote: '界面要更清晰一些。', sourceSessionId: 'sess-ui-polish', sourceCount: 1 },
  { id: 'mem-history-1', content: '界面改动优先保证功能完整。', type: '偏好', status: '历史版本', keywords: ['界面', '功能'], confidence: 0.82, createdAt: '2026-11-20T10:00:00.000Z', updatedAt: '2026-11-27T14:32:00.000Z', validFrom: '2026-11-20T10:00:00.000Z', validTo: '2026-11-27T14:32:00.000Z', sourceQuote: '功能完整比视觉效果更重要。', sourceSessionId: 'sess-ui-polish', sourceCount: 1, supersededBy: 'mem-pref-1' },
  { id: 'mem-archived-1', content: '每天发送晨间摘要。', type: '事实', status: '已归档', keywords: ['摘要', '定时'], confidence: 0.78, createdAt: '2026-11-10T08:00:00.000Z', updatedAt: '2026-11-24T08:00:00.000Z', validFrom: '2026-11-10T08:00:00.000Z', validTo: '2026-11-24T08:00:00.000Z', sourceQuote: '以后每天给我一个晨间摘要。', sourceSessionId: 'sess-routine', sourceCount: 1 },
  { id: 'mem-expired-1', content: '本周主要使用 DeepSeek Flash。', type: '事实', status: '活跃', keywords: ['模型', 'DeepSeek'], confidence: 0.88, createdAt: '2026-11-23T09:00:00.000Z', updatedAt: '2026-11-23T09:00:00.000Z', validFrom: '2026-11-23T09:00:00.000Z', validTo: '2026-11-30T00:00:00.000Z', sourceQuote: '这周主要用 Flash。', sourceSessionId: 'sess-model', sourceCount: 1 },
];

export const V9_MEMORY_MANAGE_ORDER = [
  'mem-contested-1',
  'mem-pending-1',
  'mem-pref-1',
  'mem-history-1',
  'mem-archived-1',
  'mem-expired-1',
  'mem-goal-1',
  'mem-pref-2',
  'mem-id-1',
] as const;

export const V9_MEMORY_WRITES = [
  { id: 'update', head: '更新 · 已写入', reason: '明确更新目标', time: '11月29日 22:32', small: '会话 sess-ui- · 条目 mem-pref-1' },
  { id: 'pending-1', head: '待确认 · 已写入', reason: '存在冲突', time: '11月29日 22:02', small: '会话 sess-ui- · 条目 mem-contested-1' },
  { id: 'pending-2', head: '待确认 · 未写入', reason: '置信度不足', time: '11月29日 21:58', small: '会话 sess-ui- · 条目 mem-pending-1' },
  { id: 'rejected', head: '拒绝 · 未写入', reason: '临时请求', time: '11月29日 05:16', small: '会话 sess-rou' },
] as const;

export interface V9Metric {
  id: string;
  icon: string;
  title: string;
  value: string;
  unit: string;
  metrics: readonly (readonly [string, string])[];
}

export const V9_METRICS: V9Metric[] = [
  { id: 'agent-tasks', icon: 'system', title: 'Agent 任务', value: '12', unit: '个任务', metrics: [['成功率', '91.7%'], ['P95 耗时', '2.5s']] },
  { id: 'model-token', icon: 'chat', title: '模型调用 / Token', value: '28', unit: '次请求', metrics: [['输入 Token', '18.2k'], ['输出 Token', '4.6k']] },
  { id: 'memory', icon: 'memory', title: '长期记忆', value: '7', unit: '次检索', metrics: [['成功率', '85.7%'], ['注入条目', '12']] },
  { id: 'context-history', icon: 'file', title: '上下文与历史', value: '9', unit: '次构建', metrics: [['成功率', '100%'], ['超限拒绝', '0']] },
  { id: 'tools', icon: 'grid', title: '工具调用', value: '18', unit: '次调用', metrics: [['成功率', '94.4%'], ['P95 耗时', '1.8s']] },
  { id: 'api-stream', icon: 'connect', title: 'API / 流式', value: '36', unit: '次请求', metrics: [['成功率', '97.2%'], ['SSE 完成', '8']] },
  { id: 'persistence-backup', icon: 'file', title: '持久化与备份', value: '24', unit: '次写入', metrics: [['写入失败', '0'], ['备份状态', '正常']] },
  { id: 'monitor-self', icon: 'activity', title: '监控自身', value: '正常', unit: '状态', metrics: [['接收事件', '1.2k'], ['队列丢弃', '0']] },
];

export const V9_TRACES = [
  { id: 'tr_8f2a91c4', model: 'DeepSeek Chat', time: '14:32', duration: '2.4s', tokens: '1.2k' },
  { id: 'tr_7d10b2e8', model: 'DeepSeek Flash', time: '14:28', duration: '1.8s', tokens: '980' },
  { id: 'tr_c93f4a17', model: 'DeepSeek Chat', time: '14:21', duration: '6.2s', tokens: '未知' },
] as const;

export const V9_ALERTS = [
  { id: 'context-window-unknown', code: 'context.window_unknown', level: 'WARN', source: 'context · unknown_guard', time: '14:21' },
  { id: 'backup-completed', code: 'backup.completed', level: 'INFO', source: 'persistence · ok', time: '14:00' },
  { id: 'monitoring-retention', code: 'monitoring.retention', level: 'INFO', source: 'monitoring · ok', time: '13:55' },
] as const;

export const V9_STORAGE = [
  { id: 'events', label: '保留事件', value: '1,248' },
  { id: 'traces', label: '保留调用链', value: '86' },
  { id: 'write-failures', label: '写盘失败', value: '0' },
  { id: 'queue-drops', label: '队列丢弃', value: '0' },
  { id: 'backup', label: '最近备份成功', value: '14:00' },
  { id: 'restore-drill', label: '恢复演练', value: '11-28 通过' },
] as const;
