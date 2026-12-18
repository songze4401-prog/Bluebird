export type V9PageKind = 'main' | 'settings' | 'connection';

export type V9ElementKind =
  | 'card'
  | 'group'
  | 'row'
  | 'button'
  | 'input'
  | 'toggle'
  | 'text'
  | 'list'
  | 'icon';

export interface V9ScenarioSpec {
  id: string;
  label: string;
  setup?: string;
}

export interface V9ElementSpec {
  id: string;
  testID: string;
  kind: V9ElementKind;
  label: string;
  count: number;
  itemIds?: string[];
  icon?: string;
  demoOnly?: boolean;
  notes?: string;
}

export interface V9PageSpec {
  id: string;
  title: string;
  kind: V9PageKind;
  entry: string;
  elements: V9ElementSpec[];
  overlays: string[];
  scenarios: V9ScenarioSpec[];
}

export interface V9OverlaySpec {
  id: string;
  title: string;
  reachableFrom: string[];
  trigger: string;
  close: string;
  elements: V9ElementSpec[];
  scenarios: V9ScenarioSpec[];
}

export interface V9UiManifest {
  version: number;
  integration: 'mock-only';
  source: {
    html: string;
    htmlSha256: string;
    image: string;
    imageSha256: string;
  };
  viewport: {
    width: number;
    height: number;
    unit: 'dp';
  };
  counts: {
    pages: {
      total: number;
      main: number;
      settings: number;
      connection: number;
    };
    overlays: {
      total: number;
    };
    icons: number;
    assets: {
      svg: number;
      raster: number;
    };
  };
  pages: V9PageSpec[];
  shell: {
    elements: V9ElementSpec[];
    overlays: string[];
    scenarios: V9ScenarioSpec[];
  };
  overlays: V9OverlaySpec[];
  icons: string[];
  assets: {
    id: string;
    file: string;
    source: string;
    sha256: string;
  }[];
}

type V9ElementInput = Omit<V9ElementSpec, 'testID' | 'count'> & {
  count?: number;
};

const DEFAULT_SCENARIO: V9ScenarioSpec = { id: 'default', label: '默认状态' };

function makeElement(ownerId: string, input: V9ElementInput): V9ElementSpec {
  return {
    ...input,
    count: input.count ?? 1,
    testID: `${ownerId}:${input.id}`,
  };
}

function makePage(
  id: string,
  title: string,
  kind: V9PageKind,
  entry: string,
  elements: V9ElementInput[],
  overlays: string[] = [],
  scenarios: V9ScenarioSpec[] = []
): V9PageSpec {
  return {
    id,
    title,
    kind,
    entry,
    elements: elements.map((element) => makeElement(id, element)),
    overlays,
    scenarios: scenarios.length ? scenarios : [DEFAULT_SCENARIO],
  };
}

function makeOverlay(
  id: string,
  title: string,
  reachableFrom: string[],
  trigger: string,
  close: string,
  elements: V9ElementInput[],
  scenarios: V9ScenarioSpec[] = []
): V9OverlaySpec {
  return {
    id,
    title,
    reachableFrom,
    trigger,
    close,
    elements: elements.map((element) => makeElement(id, element)),
    scenarios: scenarios.length ? scenarios : [DEFAULT_SCENARIO],
  };
}

function connectionPage(
  id: string,
  title: string,
  icon: string,
  connected: boolean,
  account: string,
  description: string,
  toggleLabel: string
): V9PageSpec {
  return makePage(
    id,
    title,
    'connection',
    `设置 > 连接 > ${title}`,
    [
      { id: 'back', kind: 'button', label: '返回', icon: 'chevron' },
      { id: 'add', kind: 'button', label: '添加连接', icon: 'plus' },
      { id: 'title', kind: 'text', label: title, icon },
      { id: 'status', kind: 'text', label: connected ? `已连接：${account}` : '未连接' },
      { id: 'description', kind: 'text', label: description },
      { id: 'toggle', kind: 'button', label: toggleLabel },
    ],
    [],
    [
      DEFAULT_SCENARIO,
      { id: 'connected', label: '已连接状态', setup: connected ? undefined : '点击连接按钮' },
      { id: 'disconnected', label: '未连接状态', setup: connected ? '点击断开连接' : undefined },
    ]
  );
}

export const V9_UI_MANIFEST: V9UiManifest = {
  version: 1,
  integration: 'mock-only',
  source: {
    html: 'artifacts/v9-freeze/reference/bluebird-main-v9-polish.html',
    htmlSha256: '301a1a0f111ef348cb26cc432b1ae64724909fd061a2c443f54c599e549977f8',
    image: 'artifacts/v9-freeze/reference/bluebird-chat-demo-9x16.jpg',
    imageSha256: '4a4d33e341de52d57e21175f3127a75a39c1f09a08df98c418af633f2a4c332d',
  },
  viewport: {
    width: 390,
    height: 844,
    unit: 'dp',
  },
  counts: {
    pages: { total: 26, main: 4, settings: 14, connection: 8 },
    overlays: { total: 14 },
    icons: 58,
    assets: { svg: 58, raster: 1 },
  },
  shell: {
    elements: ([
      { id: 'status-bar', kind: 'group', label: '状态栏与安全区' },
      { id: 'wallpaper', kind: 'group', label: '全屏壁纸层' },
      { id: 'bottom-nav', kind: 'group', label: '四栏底部导航' },
      { id: 'nav-chat', kind: 'button', label: '聊天', icon: 'nav-chat' },
      { id: 'nav-tasks', kind: 'button', label: '任务', icon: 'nav-tasks' },
      { id: 'nav-files', kind: 'button', label: '文件', icon: 'nav-files' },
      { id: 'nav-settings', kind: 'button', label: '设置', icon: 'nav-settings' },
    ] satisfies V9ElementInput[]).map((element) => makeElement('shell', element)),
    overlays: ['toast'],
    scenarios: [
      DEFAULT_SCENARIO,
      { id: 'dark', label: '深色主题' },
      { id: 'font-small', label: '小字号' },
      { id: 'font-large', label: '大字号' },
      { id: 'wallpaper-blue', label: '蓝色光晕壁纸' },
    ],
  },
  pages: [
    makePage(
      'chat',
      '聊天',
      'main',
      '默认页面；底部导航第 1 项',
      [
        { id: 'header', kind: 'group', label: '聊天顶部导航' },
        { id: 'avatar', kind: 'button', label: 'Bluebird 头像', icon: 'plus' },
        { id: 'status-dot', kind: 'icon', label: '在线状态绿点' },
        { id: 'history-button', kind: 'button', label: '历史对话', icon: 'menu-lines' },
        { id: 'header-divider', kind: 'text', label: '顶部分隔线' },
        { id: 'new-chat-button', kind: 'button', label: '新对话', icon: 'new-chat' },
        { id: 'thread', kind: 'list', label: '消息列表' },
        {
          id: 'message',
          kind: 'row',
          label: '默认消息',
          count: 10,
          itemIds: [
            'm-user-1',
            'm-assistant-1',
            'm-user-2',
            'm-assistant-2',
            'm-user-3',
            'm-assistant-3',
            'm-user-4',
            'm-assistant-4',
            'm-user-5',
            'm-assistant-5',
          ],
          notes: '用户 5 条、助手 5 条；顺序与冻结模板一致。',
        },
        {
          id: 'tool-badge',
          kind: 'row',
          label: '工具标签',
          count: 2,
          itemIds: ['regions', 'history-groups'],
          icon: 'github',
        },
        {
          id: 'tool-detail',
          kind: 'list',
          label: '工具详情展开',
          count: 2,
          itemIds: ['regions', 'history-groups'],
        },
        { id: 'scroll-bottom', kind: 'button', label: '回到最新', icon: 'arrow-down' },
        { id: 'composer', kind: 'group', label: '输入区' },
        { id: 'attach-button', kind: 'button', label: '添加附件', icon: 'plus' },
        { id: 'input', kind: 'input', label: '发送消息' },
        { id: 'send-button', kind: 'button', label: '发送或停止', icon: 'send' },
        { id: 'pending-attachments', kind: 'list', label: '待发送附件' },
      ],
      [
        'history-drawer',
        'history-delete-menu',
        'message-actions',
        'recall-confirm',
        'image-preview',
        'attachment-sheet',
        'keyboard',
        'toast',
      ],
      [
        DEFAULT_SCENARIO,
        { id: 'new-chat', label: '新对话空态' },
        { id: 'sending', label: '发送中三点动画' },
        { id: 'streaming', label: '逐字输出' },
        { id: 'stopped', label: '停止生成' },
        { id: 'scrolled', label: '滚动后显示回底按钮' },
        { id: 'image-pending', label: '待发送 9:16 图片' },
        { id: 'image-sent', label: '图片-only 消息' },
        { id: 'image-text-sent', label: '图文消息' },
        { id: 'four-attachments', label: '4 个附件' },
        { id: 'message-actions-user', label: '用户消息操作' },
        { id: 'message-actions-assistant', label: '助手消息操作' },
        { id: 'recalled', label: '撤回消息后' },
      ]
    ),
    makePage(
      'tasks',
      '任务',
      'main',
      '底部导航第 2 项',
      [
        { id: 'header', kind: 'group', label: '任务页标题' },
        { id: 'create', kind: 'button', label: '新建任务', icon: 'plus', demoOnly: true },
        { id: 'running-task', kind: 'card', label: '审阅界面层级', notes: 'Reviewer · 已运行 6 分钟' },
        { id: 'completed-task', kind: 'card', label: '整理既有设计方向', notes: 'Researcher · 结果已回传' },
        { id: 'scheduled-task', kind: 'card', label: '定时任务' },
        {
          id: 'schedule-row',
          kind: 'row',
          label: '定时任务行',
          count: 2,
          itemIds: ['morning-brief', 'daily-choices'],
        },
        {
          id: 'schedule-toggle',
          kind: 'toggle',
          label: '定时任务开关',
          count: 2,
          itemIds: ['morning-brief', 'daily-choices'],
          notes: '早报摘要默认开；整理今天的选择默认关。',
        },
      ],
      ['task-detail', 'toast'],
      [
        DEFAULT_SCENARIO,
        { id: 'toggle-morning', label: '切换早报摘要' },
        { id: 'toggle-daily', label: '切换每日整理' },
        { id: 'task-detail', label: '运行中任务详情' },
        { id: 'create-placeholder', label: '新建任务演示提示' },
      ]
    ),
    makePage(
      'files',
      '文件',
      'main',
      '底部导航第 3 项',
      [
        { id: 'header', kind: 'group', label: '文件页标题' },
        { id: 'upload', kind: 'button', label: '上传', icon: 'upload', demoOnly: true },
        { id: 'file-grid', kind: 'list', label: '2×2 文件卡片网格' },
        {
          id: 'file-card',
          kind: 'card',
          label: '文件卡片',
          count: 4,
          itemIds: ['ui-polish-checklist', 'design-direction', 'ui-screenshot', 'release-record'],
          notes: '依次为 UI 打磨清单、设计方向、界面截图、发布记录。',
        },
      ],
      ['toast'],
      [
        DEFAULT_SCENARIO,
        { id: 'select-file', label: '选择文件演示提示' },
        { id: 'upload-placeholder', label: '上传演示提示' },
      ]
    ),
    makePage(
      'settings',
      '设置',
      'main',
      '底部导航第 4 项',
      [
        { id: 'profile-row', kind: 'row', label: '用户资料行' },
        { id: 'group-accounts', kind: 'group', label: '账号与设备' },
        { id: 'account', kind: 'row', label: '账号', icon: 'user' },
        { id: 'notify', kind: 'toggle', label: '通知', icon: 'bell' },
        { id: 'devices', kind: 'row', label: '设备', icon: 'desktop' },
        { id: 'group-model', kind: 'group', label: '模型与能力' },
        { id: 'model', kind: 'row', label: '模型', icon: 'system' },
        { id: 'memory', kind: 'row', label: '记忆', icon: 'memory' },
        { id: 'monitoring', kind: 'row', label: '系统', icon: 'system' },
        { id: 'skills', kind: 'row', label: '技能', icon: 'grid' },
        { id: 'connections', kind: 'row', label: '连接', icon: 'connect' },
        { id: 'group-appearance', kind: 'group', label: '外观' },
        { id: 'theme', kind: 'row', label: '主题', icon: 'moon' },
        { id: 'wallpaper', kind: 'row', label: '壁纸', icon: 'image' },
        {
          id: 'accent-swatch',
          kind: 'button',
          label: '强调色色板',
          count: 6,
          itemIds: ['black', 'blue', 'purple', 'green', 'pink', 'orange'],
        },
        { id: 'group-personal', kind: 'group', label: '个人' },
        { id: 'profile', kind: 'row', label: '编辑', icon: 'persona' },
        { id: 'language', kind: 'row', label: '语言', icon: 'globe' },
        { id: 'font', kind: 'row', label: '字号', icon: 'type' },
        { id: 'about', kind: 'row', label: '关于', icon: 'info' },
        { id: 'logout', kind: 'row', label: '退出登录', icon: 'logout', demoOnly: true },
      ],
      ['toast'],
      [
        DEFAULT_SCENARIO,
        { id: 'dark', label: '深色主题' },
        { id: 'notify-off', label: '关闭通知' },
        { id: 'accent-blue', label: '蓝色强调' },
      ]
    ),
    makePage(
      'model',
      '模型',
      'settings',
      '设置 > 模型',
      [
        { id: 'back', kind: 'button', label: '返回', icon: 'chevron' },
        { id: 'custom-model-card', kind: 'card', label: '自定义模型', icon: 'plus' },
        { id: 'my-models-group', kind: 'group', label: '我的模型' },
        {
          id: 'model-card',
          kind: 'card',
          label: '我的模型卡片',
          count: 2,
          itemIds: ['deepseek-flash', 'deepseek-v4-pro'],
          icon: 'deepseek',
        },
        { id: 'model-menu-button', kind: 'button', label: '模型更多操作', icon: 'more', count: 2, itemIds: ['deepseek-flash', 'deepseek-v4-pro'] },
        { id: 'empty-state', kind: 'text', label: '暂无模型' },
      ],
      ['model-menu', 'toast'],
      [
        DEFAULT_SCENARIO,
        { id: 'selected-chat', label: '选中 DeepSeek V4 Pro' },
        { id: 'delete-model', label: '删除模型' },
        { id: 'empty', label: '删除全部模型' },
      ]
    ),
    makePage(
      'custom-model',
      '自定义模型',
      'settings',
      '设置 > 模型 > 自定义模型',
      [
        { id: 'back', kind: 'button', label: '返回', icon: 'chevron' },
        { id: 'supplier-trigger', kind: 'button', label: '请选择供应商' },
        {
          id: 'supplier-option',
          kind: 'row',
          label: '供应商选项',
          count: 3,
          itemIds: ['deepseek', 'qwen', 'custom'],
          notes: 'DeepSeek、Qwen、自定义供应商。',
        },
        { id: 'model-selection', kind: 'group', label: '模型选择' },
        { id: 'model-placeholder', kind: 'text', label: '请选择模型' },
        {
          id: 'deepseek-model-option',
          kind: 'row',
          label: 'DeepSeek 模型选项',
          count: 2,
          itemIds: ['deepseek-chat', 'deepseek-reasoner'],
          icon: 'deepseek',
        },
        {
          id: 'qwen-model-option',
          kind: 'row',
          label: 'Qwen 模型选项',
          count: 3,
          itemIds: ['qwen-max', 'qwen-plus', 'qwen-turbo'],
          icon: 'qwen',
        },
        { id: 'base-url', kind: 'input', label: '接口地址' },
        { id: 'custom-model-id', kind: 'input', label: '自定义模型 ID' },
        { id: 'api-key', kind: 'input', label: 'API Key' },
        { id: 'test-card', kind: 'card', label: '连接测试' },
        { id: 'test-status', kind: 'text', label: '尚未测试' },
        { id: 'test-button', kind: 'button', label: '测试连接' },
        { id: 'save', kind: 'button', label: '保存自定义模型' },
      ],
      ['toast'],
      [
        DEFAULT_SCENARIO,
        { id: 'supplier-open', label: '展开供应商列表' },
        { id: 'deepseek', label: '选择 DeepSeek' },
        { id: 'qwen', label: '选择 Qwen' },
        { id: 'custom', label: '选择自定义供应商' },
        { id: 'testing', label: '连接测试中' },
        { id: 'test-success', label: '连接成功' },
      ]
    ),
    makePage(
      'memory',
      '记忆',
      'settings',
      '设置 > 记忆',
      [
        { id: 'back', kind: 'button', label: '返回', icon: 'chevron' },
        { id: 'tabs', kind: 'group', label: '记忆页签' },
        {
          id: 'tab',
          kind: 'button',
          label: '记忆页签',
          count: 4,
          itemIds: ['overview', 'manage', 'writes', 'profile'],
        },
        { id: 'overview-stats', kind: 'card', label: '记忆统计卡', notes: '总数 9；活跃 4、待确认 1、冲突 1、已归档 1；过期条目不计入活跃。' },
        { id: 'summary-card', kind: 'card', label: '当前记忆摘要' },
        { id: 'pending-card', kind: 'card', label: '待确认预览' },
        { id: 'search', kind: 'input', label: '搜索记忆', icon: 'search' },
        {
          id: 'status-filter',
          kind: 'button',
          label: '状态筛选',
          count: 6,
          itemIds: ['all', 'active', 'pending', 'contested', 'superseded', 'archived'],
        },
        {
          id: 'type-filter',
          kind: 'button',
          label: '类型筛选',
          count: 6,
          itemIds: ['all', 'identity', 'preference', 'goal', 'relationship', 'fact'],
        },
        {
          id: 'memory-row',
          kind: 'row',
          label: '记忆条目',
          count: 9,
          itemIds: [
            'mem-pref-1',
            'mem-id-1',
            'mem-goal-1',
            'mem-pref-2',
            'mem-pending-1',
            'mem-contested-1',
            'mem-history-1',
            'mem-archived-1',
            'mem-expired-1',
          ],
        },
        { id: 'empty-state', kind: 'text', label: '没有匹配的记忆' },
        {
          id: 'write-row',
          kind: 'row',
          label: '写入台账',
          count: 4,
          itemIds: ['update', 'pending-1', 'pending-2', 'rejected'],
        },
        { id: 'profile-groups', kind: 'group', label: '画像分组' },
        {
          id: 'profile-row',
          kind: 'row',
          label: '画像事实或候选',
          count: 6,
          itemIds: ['mem-id-1', 'mem-goal-1', 'mem-pref-1', 'mem-pref-2', 'mem-pending-1', 'mem-contested-1'],
        },
        { id: 'history-toggle', kind: 'toggle', label: '显示历史版本' },
        { id: 'refresh', kind: 'button', label: '刷新画像', icon: 'refresh' },
        {
          id: 'feedback-row',
          kind: 'row',
          label: '反馈历史',
          count: 3,
          itemIds: ['feedback-1', 'feedback-2', 'feedback-3'],
        },
      ],
      ['memory-detail', 'memory-confirm', 'toast'],
      [
        DEFAULT_SCENARIO,
        { id: 'manage', label: '管理页签' },
        { id: 'filtered-empty', label: '筛选无匹配' },
        { id: 'writes', label: '写入页签' },
        { id: 'profile', label: '画像页签' },
        { id: 'detail', label: '记忆详情' },
        { id: 'correcting', label: '纠正记忆' },
        { id: 'confirm', label: '确认记忆' },
        { id: 'reject', label: '拒绝记忆' },
        { id: 'deny', label: '否认画像反馈' },
        { id: 'archive', label: '归档记忆' },
        { id: 'delete', label: '删除记忆' },
      ]
    ),
    makePage(
      'system',
      '系统',
      'settings',
      '设置 > 系统',
      [
        { id: 'back', kind: 'button', label: '返回', icon: 'chevron' },
        { id: 'health-card', kind: 'card', label: '系统运行正常' },
        {
          id: 'range-option',
          kind: 'button',
          label: '时间范围',
          count: 3,
          itemIds: ['1h', '24h', '7d'],
        },
        { id: 'refresh', kind: 'button', label: '刷新', icon: 'refresh' },
        {
          id: 'metric-card',
          kind: 'card',
          label: '监控指标卡',
          count: 8,
          itemIds: [
            'agent-tasks',
            'model-token',
            'memory',
            'context-history',
            'tools',
            'api-stream',
            'persistence-backup',
            'monitor-self',
          ],
        },
        { id: 'trend-chart', kind: 'card', label: '请求趋势图' },
        {
          id: 'trace-row',
          kind: 'row',
          label: '最近调用链',
          count: 3,
          itemIds: ['tr_8f2a91c4', 'tr_7d10b2e8', 'tr_c93f4a17'],
        },
        {
          id: 'alert-card',
          kind: 'row',
          label: '事件与告警',
          count: 3,
          itemIds: ['context-window-unknown', 'backup-completed', 'monitoring-retention'],
        },
        {
          id: 'storage-row',
          kind: 'row',
          label: '存储与备份',
          count: 6,
          itemIds: ['events', 'traces', 'write-failures', 'queue-drops', 'backup', 'restore-drill'],
        },
        { id: 'privacy-note', kind: 'text', label: '隐私说明' },
      ],
      ['trace-detail', 'toast'],
      [
        DEFAULT_SCENARIO,
        { id: 'range-1h', label: '1 小时' },
        { id: 'range-24h', label: '24 小时' },
        { id: 'range-7d', label: '7 天' },
        { id: 'refresh', label: '刷新状态' },
        { id: 'trace-detail', label: '调用链详情' },
      ]
    ),
    makePage(
      'skills',
      '技能',
      'settings',
      '设置 > 技能',
      [
        { id: 'back', kind: 'button', label: '返回', icon: 'chevron' },
        {
          id: 'skill-row',
          kind: 'row',
          label: '技能开关行',
          count: 3,
          itemIds: ['memory-retrieval', 'workspace-read', 'skill-loading'],
        },
        {
          id: 'skill-toggle',
          kind: 'toggle',
          label: '技能开关',
          count: 3,
          itemIds: ['memory-retrieval', 'workspace-read', 'skill-loading'],
        },
      ],
      [],
      [
        DEFAULT_SCENARIO,
        { id: 'memory-off', label: '停用记忆检索' },
        { id: 'workspace-off', label: '停用工作区读取' },
        { id: 'skill-loading-off', label: '停用技能加载' },
      ]
    ),
    makePage(
      'connections',
      '连接',
      'settings',
      '设置 > 连接',
      [
        { id: 'back', kind: 'button', label: '返回', icon: 'chevron' },
        { id: 'add', kind: 'button', label: '添加连接', icon: 'plus', demoOnly: true },
        { id: 'app-group', kind: 'group', label: '第三方应用' },
        { id: 'system-group', kind: 'group', label: '系统连接' },
        {
          id: 'connection-row',
          kind: 'row',
          label: '连接行',
          count: 8,
          itemIds: ['github', 'qqmail', 'gmail', 'system-calendar', 'system-messages', 'system-location', 'system-contacts', 'system-files'],
        },
        {
          id: 'connect-button',
          kind: 'button',
          label: '连接或断开按钮',
          count: 8,
          itemIds: ['github', 'qqmail', 'gmail', 'system-calendar', 'system-messages', 'system-location', 'system-contacts', 'system-files'],
        },
      ],
      ['toast'],
      [
        DEFAULT_SCENARIO,
        { id: 'github-connected', label: 'GitHub 已连接' },
        { id: 'gmail-connected', label: 'Gmail 已连接' },
        { id: 'add-placeholder', label: '添加连接演示提示' },
      ]
    ),
    makePage(
      'profile',
      '编辑',
      'settings',
      '设置 > 编辑；或聊天页顶部头像',
      [
        { id: 'back', kind: 'button', label: '返回', icon: 'chevron' },
        { id: 'avatar', kind: 'button', label: '人格头像', icon: 'plus' },
        { id: 'avatar-badge', kind: 'button', label: '更换头像角标', icon: 'image' },
        { id: 'custom-card', kind: 'card', label: '自定义' },
        { id: 'name', kind: 'input', label: '名字', notes: '默认 bluebrid；最多 40 字。' },
        { id: 'prompt', kind: 'input', label: '人格说明', notes: '最多 4000 字；不显示 customPrompt 标签。' },
        { id: 'prompt-count', kind: 'text', label: '0/4000' },
        { id: 'save', kind: 'button', label: '保存编辑' },
      ],
      ['toast'],
      [
        DEFAULT_SCENARIO,
        { id: 'avatar-picker', label: '打开头像选择' },
        { id: 'prompt-filled', label: '已输入人格说明' },
        { id: 'saved', label: '保存后' },
      ]
    ),
    makePage(
      'devices',
      '设备',
      'settings',
      '设置 > 设备',
      [
        { id: 'back', kind: 'button', label: '返回', icon: 'chevron' },
        { id: 'device-row', kind: 'row', label: 'SK-20260226TTFJ', icon: 'desktop' },
        { id: 'device-menu-button', kind: 'button', label: '设备更多操作', icon: 'more' },
      ],
      ['device-menu'],
      [DEFAULT_SCENARIO, { id: 'menu-open', label: '设备菜单展开' }]
    ),
    makePage(
      'wallpaper',
      '壁纸',
      'settings',
      '设置 > 壁纸',
      [
        { id: 'back', kind: 'button', label: '返回', icon: 'chevron' },
        {
          id: 'wallpaper-option',
          kind: 'card',
          label: '壁纸选项',
          count: 3,
          itemIds: ['default', 'deep', 'light'],
        },
      ],
      ['toast'],
      [
        DEFAULT_SCENARIO,
        { id: 'default', label: '默认壁纸' },
        { id: 'blue', label: '蓝色光晕' },
        { id: 'custom', label: '自定义壁纸' },
        { id: 'invalid-file', label: '非图片文件提示' },
      ]
    ),
    makePage(
      'avatar',
      '更换头像',
      'settings',
      '设置 > 用户资料行',
      [
        { id: 'back', kind: 'button', label: '返回', icon: 'chevron' },
        {
          id: 'avatar-preset',
          kind: 'button',
          label: '预设头像',
          count: 8,
          itemIds: ['yong', 'lan', 'niao', 'ai', 'moon', 'sun', 'sprout', 'robot'],
        },
        { id: 'custom-avatar-card', kind: 'card', label: '自定义头像' },
        { id: 'upload', kind: 'button', label: '从本机选择图片', icon: 'upload' },
      ],
      ['toast'],
      [
        DEFAULT_SCENARIO,
        { id: 'preset-selected', label: '选择预设头像' },
        { id: 'custom-uploaded', label: '自定义头像排在最前' },
      ]
    ),
    makePage(
      'account',
      '账号',
      'settings',
      '设置 > 账号',
      [
        { id: 'back', kind: 'button', label: '返回', icon: 'chevron' },
        {
          id: 'account-row',
          kind: 'row',
          label: '账号选项',
          count: 2,
          itemIds: ['local', 'workspace'],
        },
      ],
      ['toast'],
      [
        DEFAULT_SCENARIO,
        { id: 'workspace', label: '切换工作区账号' },
      ]
    ),
    makePage(
      'language',
      '语言',
      'settings',
      '设置 > 语言',
      [
        { id: 'back', kind: 'button', label: '返回', icon: 'chevron' },
        {
          id: 'language-row',
          kind: 'row',
          label: '语言选项',
          count: 3,
          itemIds: ['zh-cn', 'en', 'ja'],
        },
      ],
      [],
      [
        DEFAULT_SCENARIO,
        { id: 'english', label: 'English' },
        { id: 'japanese', label: '日本語' },
      ]
    ),
    makePage(
      'font-size',
      '字号',
      'settings',
      '设置 > 字号',
      [
        { id: 'back', kind: 'button', label: '返回', icon: 'chevron' },
        {
          id: 'font-row',
          kind: 'row',
          label: '字号选项',
          count: 5,
          itemIds: ['small', 'medium', 'standard', 'large', 'xlarge'],
          notes: '缩放分别为 0.9、0.95、1、1.12、1.25。',
        },
      ],
      [],
      [
        DEFAULT_SCENARIO,
        { id: 'small', label: '小字号' },
        { id: 'xlarge', label: '超大字号' },
      ]
    ),
    makePage(
      'about',
      '关于',
      'settings',
      '设置 > 关于',
      [
        { id: 'back', kind: 'button', label: '返回', icon: 'chevron' },
        { id: 'about-card', kind: 'card', label: 'Bluebird v9', icon: 'bird' },
      ]
    ),
    connectionPage('connection-github', 'GitHub', 'github', true, 'songze4401', '读取仓库、Issue 与 Pull Request', '断开连接'),
    connectionPage('connection-qq-mail', 'QQ 邮箱', 'qqmail', true, 'songze@qq.com', '搜索、阅读和起草邮件；发送前确认', '断开连接'),
    connectionPage('connection-gmail', 'Gmail', 'gmail', false, 'songze@gmail.com', '搜索、阅读和起草 Gmail；发送前确认', '连接 Gmail'),
    connectionPage('connection-calendar', '日历', 'calendar', false, '已允许', '读取日程与提醒', '连接 日历'),
    connectionPage('connection-messages', '信息', 'chat', false, '已允许', '读取和发送短信；发送前确认', '连接 信息'),
    connectionPage('connection-location', '位置', 'location', false, '已允许', '获取当前位置或近期轨迹', '连接 位置'),
    connectionPage('connection-contacts', '通讯录', 'contacts', false, '已允许', '读取联系人', '连接 通讯录'),
    connectionPage('connection-system-files', '系统文件', 'file', false, '已允许', '访问授权系统文件', '连接 系统文件'),
  ],
  overlays: [
    makeOverlay(
      'history-drawer',
      '历史对话抽屉',
      ['chat'],
      '点击聊天页三条横线',
      '点击遮罩或再次点击历史按钮',
      [
        { id: 'search', kind: 'input', label: '搜索对话内容...', icon: 'search', notes: '冻结模板中不可输入，按模板保留。' },
        {
          id: 'history-group',
          kind: 'group',
          label: '日期分组',
          count: 3,
          itemIds: ['2026-11-29', '2026-11-28', '2026-11-24'],
        },
        {
          id: 'history-item',
          kind: 'row',
          label: '历史对话',
          count: 5,
          itemIds: ['recruitment-risk', 'return-books-meals', 'auth-login-api', 'personal-agent', 'nav-bubble-size'],
        },
      ],
      [DEFAULT_SCENARIO, { id: 'delete-menu', label: '打开删除对话菜单' }]
    ),
    makeOverlay(
      'message-actions',
      '消息操作',
      ['chat'],
      '长按、右键或回车消息',
      '点击遮罩',
      [
        {
          id: 'user-action',
          kind: 'button',
          label: '用户消息操作',
          count: 3,
          itemIds: ['copy', 'favorite', 'recall'],
        },
        {
          id: 'assistant-action',
          kind: 'button',
          label: '助手消息操作',
          count: 4,
          itemIds: ['copy', 'favorite', 'share', 'hide'],
        },
      ],
      [
        DEFAULT_SCENARIO,
        { id: 'user', label: '用户消息操作' },
        { id: 'assistant', label: '助手消息操作' },
        { id: 'favorited', label: '已收藏状态' },
      ]
    ),
    makeOverlay(
      'recall-confirm',
      '撤回确认',
      ['chat'],
      '用户消息操作 > 撤回这条消息',
      '取消或确认',
      [
        { id: 'message', kind: 'text', label: '确认撤回这条消息？' },
        { id: 'cancel', kind: 'button', label: '取消' },
        { id: 'confirm', kind: 'button', label: '确认撤回' },
      ]
    ),
    makeOverlay(
      'memory-detail',
      '记忆详情',
      ['memory'],
      '点击记忆条目',
      '点击遮罩或关闭',
      [
        { id: 'content', kind: 'text', label: '记忆内容' },
        { id: 'metadata', kind: 'group', label: '类型、状态、置信度、有效期与稳定 ID' },
        { id: 'source-quote', kind: 'text', label: '来源原文' },
        { id: 'actions', kind: 'group', label: '确认、拒绝、纠正、否认、归档、删除' },
      ],
      [
        DEFAULT_SCENARIO,
        { id: 'pending', label: '待确认记忆' },
        { id: 'contested', label: '冲突记忆' },
        { id: 'correcting', label: '纠正输入态' },
      ]
    ),
    makeOverlay(
      'memory-confirm',
      '记忆操作确认',
      ['memory'],
      '拒绝、归档、删除或否认',
      '取消或确认',
      [
        { id: 'title', kind: 'text', label: '操作确认' },
        { id: 'message', kind: 'text', label: '确认执行该操作？' },
        { id: 'cancel', kind: 'button', label: '取消' },
        { id: 'confirm', kind: 'button', label: '确认' },
      ]
    ),
    makeOverlay(
      'image-preview',
      '图片预览',
      ['chat'],
      '点击待发送图片或已发送图片',
      '点击空白遮罩',
      [
        { id: 'scrim', kind: 'group', label: '全屏变暗遮罩' },
        { id: 'image', kind: 'card', label: '9:16 圆角图片', notes: '无黑框、无关闭按钮、无键盘。' },
      ]
    ),
    makeOverlay(
      'task-detail',
      '任务详情',
      ['tasks'],
      '点击进行中任务卡',
      '点击遮罩或关闭',
      [
        { id: 'status', kind: 'text', label: '运行中' },
        { id: 'goal', kind: 'text', label: '审阅界面层级' },
        { id: 'result', kind: 'text', label: '任务结果' },
        { id: 'stop', kind: 'button', label: '停止任务', icon: 'stop' },
      ]
    ),
    makeOverlay(
      'trace-detail',
      '调用链详情',
      ['system'],
      '点击最近调用链任意行',
      '点击遮罩或关闭',
      [
        {
          id: 'stage-row',
          kind: 'row',
          label: '调用链阶段',
          count: 6,
          itemIds: ['candidate', 'selected', 'accepted', 'injected', 'sent', 'consumed'],
        },
        { id: 'metrics', kind: 'group', label: 'DeepSeek Chat / 14:32:06 / 2.4s / 1.2k', notes: '冻结模板三个入口共用同一组正文指标。' },
      ]
    ),
    makeOverlay(
      'attachment-sheet',
      '附件面板',
      ['chat'],
      '点击输入区加号',
      '点击遮罩或选择附件',
      [
        {
          id: 'attach-action',
          kind: 'button',
          label: '附件入口',
          count: 3,
          itemIds: ['camera', 'image', 'file'],
        },
        {
          id: 'recent-image',
          kind: 'button',
          label: '最近图片',
          count: 4,
          itemIds: ['image-1', 'image-2', 'image-3', 'image-4'],
        },
      ]
    ),
    makeOverlay(
      'keyboard',
      '模拟键盘',
      ['chat'],
      '输入框聚焦',
      '收起键盘',
      [
        { id: 'keyboard', kind: 'group', label: '288px 模拟键盘' },
      ]
    ),
    makeOverlay(
      'toast',
      'Toast 提示',
      ['chat', 'tasks', 'files', 'settings', 'model', 'custom-model', 'memory', 'system', 'connections', 'profile', 'devices', 'wallpaper', 'avatar', 'account'],
      '模板定义的演示动作',
      '2.2 秒自动消失',
      [{ id: 'message', kind: 'text', label: '提示文案' }],
      [
        DEFAULT_SCENARIO,
        { id: 'image-add-silent', label: '添加图片不显示 Toast', setup: '确认 state.attachments 增加但 toast 不出现' },
      ]
    ),
    makeOverlay(
      'history-delete-menu',
      '删除对话菜单',
      ['chat'],
      '历史抽屉内点击更多操作',
      '点击空白处或选择删除',
      [{ id: 'delete', kind: 'button', label: '删除对话', icon: 'close' }]
    ),
    makeOverlay(
      'device-menu',
      '设备操作菜单',
      ['devices'],
      '点击设备更多按钮',
      '点击空白处或选择操作',
      [{ id: 'logout', kind: 'button', label: '退出设备', icon: 'logout', demoOnly: true }]
    ),
    makeOverlay(
      'model-menu',
      '模型操作菜单',
      ['model'],
      '点击模型卡更多按钮',
      '点击空白处或选择删除',
      [{ id: 'delete', kind: 'button', label: '删除模型', icon: 'close' }]
    ),
  ],
  icons: [
    'menu-lines',
    'new-chat',
    'nav-chat',
    'nav-tasks',
    'nav-files',
    'nav-settings',
    'bird',
    'home',
    'chat',
    'settings',
    'file',
    'grid',
    'plus',
    'deepseek',
    'qwen',
    'send',
    'stop',
    'close',
    'check',
    'desktop',
    'transition',
    'arrow-down',
    'search',
    'more',
    'chevron',
    'image',
    'camera',
    'wave',
    'sticker',
    'memory',
    'connect',
    'project',
    'build',
    'upload',
    'moon',
    'system',
    'refresh',
    'activity',
    'alert',
    'persona',
    'user',
    'bell',
    'globe',
    'type',
    'info',
    'logout',
    'copy',
    'star',
    'share',
    'hide',
    'recall',
    'github',
    'qqmail',
    'gmail',
    'phone',
    'calendar',
    'location',
    'contacts',
  ],
  assets: [
    {
      id: 'demo-image',
      file: 'app/v9/assets/bluebird-chat-demo-9x16.jpg',
      source: 'artifacts/v9-freeze/reference/bluebird-chat-demo-9x16.jpg',
      sha256: '4a4d33e341de52d57e21175f3127a75a39c1f09a08df98c418af633f2a4c332d',
    },
  ],
};

export const V9_PAGE_IDS = V9_UI_MANIFEST.pages.map((page) => page.id);
export const V9_OVERLAY_IDS = V9_UI_MANIFEST.overlays.map((overlay) => overlay.id);
export const V9_ICON_NAMES = V9_UI_MANIFEST.icons;
