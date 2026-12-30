import type { ImageSourcePropType } from 'react-native';

import { V9_DEMO_IMAGE } from '../assets';
import type { V9AgentStep } from './agent-steps';
import type { V9DocumentStatus } from '../backend/types';

export type V9ChatRole = 'user' | 'assistant';

export interface V9ChatTool {
  id: 'regions' | 'history-groups';
  label: string;
  detail: string;
}

/**
 * 聊天请求的幂等键：发送那一刻生成，重试必须复用同一个值。
 * 优先用平台 crypto.randomUUID；不支持时退化为时间戳 + 随机数（仍满足
 * 服务端 120 字符上限与「同一次发送内稳定」的要求）。
 */
export function makeClientMessageId(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === 'function') return c.randomUUID();
  return `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface V9ChatMessage {
  id: string;
  role: V9ChatRole;
  text: string;
  time: string;
  createdAt?: string;
  numbered?: string[];
  tool?: V9ChatTool;
  /** Agent 工具执行步骤：完成后折叠在时间戳右侧，点击展开每一步。 */
  steps?: V9AgentStep[];
  /** 本轮结构化网页出处（标题+URL）：桌面点击右栏预览，普通 Web 系统浏览器打开。 */
  webSources?: { title: string; url: string }[];
  image?: ImageSourcePropType;
  /**
   * 图片附件。kind='sticker' 是表情包：按小尺寸完整展示（contain），
   * 不套用普通图片的竖屏大图规格。缺省按普通图片处理。
   */
  images?: { source: ImageSourcePropType; name: string; kind?: 'image' | 'sticker' }[];
  imageName?: string;
  favorite?: boolean;
  hidden?: boolean;
  /** 语音气泡：path 是服务端音频路径，muted 表示用户单条关闭了语音。 */
  voice?: { path: string; muted?: boolean };
  /** 发送时生成的幂等键；重试复用同一个键，避免服务端重复生成回复。 */
  clientMessageId?: string;
  stickerId?: string;
  /** 已上传的图片 id；重试时随同一个幂等键原样重发。 */
  attachmentIds?: string[];
  /** 随消息发送的视频；只有本地文件名与时长，画面分析结果由视频模块另行回复。 */
  videos?: { name: string; durationMs?: number }[];
  /** 随消息发送的文件；只用于气泡展示，fileIds 才是服务端引用。 */
  files?: { name: string; size?: number; mime?: string; pages?: number; chunkCount?: number }[];
  /** 已上传的文件 id；重试时随同一个幂等键原样重发。 */
  fileIds?: string[];
  /**
   * 本次请求附带视频的画面分析摘要；只存在于本机内存，供重试时原样重发，
   * 不渲染进气泡、不随历史回读出现。
   */
  videoContext?: string;
  /** 服务端未确认这条消息；界面显示「重试」。 */
  failed?: boolean;
  /** 最近一次发送失败的具体用户可见原因，保留在消息上供重试前查看。 */
  failureReason?: string;
}

export interface V9ChatAttachment {
  id: string;
  type: 'image' | 'file' | 'video';
  name: string;
  source?: ImageSourcePropType;
  /** 真机上传成功后服务端返回的图片 id；mock 图片没有这个字段。 */
  uploadId?: string;
  /** 真机上传成功后服务端返回的文件 id；mock 文件没有这个字段。 */
  fileId?: string;
  /** 文件 MIME 与字节数，来自选择器资产，仅用于展示。 */
  mime?: string;
  size?: number;
  /** 视频上传后创建的画面分析任务 id；分析进度按它轮询。 */
  uploadJobId?: string;
  /** 视频时长（毫秒），来自选择器资产。 */
  durationMs?: number;
  /** 长文档解析状态；来自上传响应或轮询，驱动 chip 状态点与发送等待。 */
  docStatus?: V9DocumentStatus;
  /** 文档页数（ready 后可用），用于气泡与 chip 展示。 */
  pages?: number;
  /** 文档已索引段数（ready 后可用）。 */
  chunkCount?: number;
  /** 解析失败原因（failed 时展示）。 */
  docError?: string;
}

export const V9_INITIAL_MESSAGES: V9ChatMessage[] = [
  {
    id: 'm-user-1',
    role: 'user',
    text: '把这次 UI 打磨的改动整理一下。',
    time: '14:32',
  },
  {
    id: 'm-assistant-1',
    role: 'assistant',
    text: '',
    time: '14:32',
    numbered: ['统一间距、圆角和卡片层级', '修正输入区与弹层避让', '保留现有功能和主题体系'],
    tool: {
      id: 'regions',
      label: '已核对 8 个界面区域',
      detail: '聊天、主页、文件、设置、记忆、模型、监控与任务详情。',
    },
  },
  {
    id: 'm-user-2',
    role: 'user',
    text: '那历史对话的抽屉也一起整理一下？',
    time: '14:36',
  },
  {
    id: 'm-assistant-2',
    role: 'assistant',
    text: '',
    time: '14:36',
    numbered: ['点击三条横线从左侧滑出历史列表', '按今天、昨天、7 天内分组', '列表项只保留标题与时间'],
    tool: {
      id: 'history-groups',
      label: '已整理 3 个分组',
      detail: '分组按最近使用时间倒序排列，点击任意一条可回到对应对话。',
    },
    // P3：带一条待确认步骤，用于演示与自动验收「确认 / 取消」按钮。
    // 刻意挂在既有消息上：新增消息条目会打破 chat.new-chat 的条数冻结断言。
    steps: [
      {
        name: 'workspace_edit',
        ok: true,
        summary: '整理 history-groups.md 的分组标题',
        durationMs: 96,
      },
      {
        name: 'workspace_edit',
        ok: false,
        summary: '等待确认：history-groups.md（edit，128 字节）',
        pendingConfirmation: {
          id: 'wsw_test',
          op: 'edit',
          path: 'history-groups.md',
          mode: 'edit',
          bytes: 128,
        },
      },
    ],
  },
  {
    id: 'm-user-3',
    role: 'user',
    text: '设置页的卡片样式要不要再统一一遍？',
    time: '14:39',
  },
  {
    id: 'm-assistant-3',
    role: 'assistant',
    text: '已经统一了。模型、记忆、系统、技能、连接这些子页面，卡片圆角、白底、阴影和行高都和连接页一致；主设置页保持原来更紧凑的排布。',
    time: '14:39',
    steps: [
      {
        name: 'workspace_read',
        ok: true,
        summary: '读取模型、记忆、系统、技能、连接 5 个子页面',
        durationMs: 212,
      },
      {
        name: 'workspace_write',
        ok: true,
        summary: '统一卡片圆角、白底、阴影与行高',
        durationMs: 168,
      },
    ],
  },
  {
    id: 'm-user-4',
    role: 'user',
    text: '顶部头像那个小绿点现在在哪儿？',
    time: '14:42',
  },
  {
    id: 'm-assistant-4',
    role: 'assistant',
    text: '在头像气泡的右上方，带一圈白色描边。绿色状态点不压住头像，和新对话图标、三条横线一起组成顶部导航区。',
    time: '14:42',
  },
  {
    id: 'm-user-5',
    role: 'user',
    text: '再补两条长一点的，我想看看滚动效果。',
    time: '14:45',
  },
  {
    id: 'm-assistant-5',
    role: 'assistant',
    text: '当前版本主要保留了四类能力：聊天、主页、文件与任务，以及设置里的模型、记忆、系统、技能、连接等子页面。历史抽屉负责快速回到过往对话，附件与工具标签继续挂在消息下方，整体保持克制的白底卡片风格。',
    time: '14:45',
  },
];

export const V9_HISTORY_GROUPS = [
  {
    id: '2026-11-29',
    label: '11月29日',
    items: [
      { id: 'recruitment-risk', title: '招聘套路风险分析' },
      { id: 'return-books-meals', title: '整理还书就餐日程' },
    ],
  },
  {
    id: '2026-11-28',
    label: '11月28日',
    items: [
      { id: 'auth-login-api', title: '托管登录接口解析' },
      { id: 'personal-agent', title: 'Personal Agent 解释' },
    ],
  },
  {
    id: '2026-11-24',
    label: '11月24日',
    items: [{ id: 'nav-bubble-size', title: '导航栏与聊天气泡同大' }],
  },
] as const;

export const V9_DEMO_ATTACHMENT: V9ChatAttachment = {
  id: 'demo-image',
  type: 'image',
  name: '天空.jpg',
  source: V9_DEMO_IMAGE,
};

export function v9Timestamp(date = new Date()): string {
  return date.toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

export function v9AnswerFor(text: string, hasImage: boolean): string {
  if (hasImage && !text.trim()) return '收到，这是一张 9:16 竖图。需要我描述画面，还是基于它继续处理？';
  if (/你好|您好|hi|hello|在吗|嗨/i.test(text)) return '我在。有什么要我处理的？';
  if (/任务|进度|状态|完成/.test(text)) return '当前 1 个进行中、1 个已完成。';
  if (/记忆|记住|忘了/.test(text)) return '记忆面板里还有 1 条候选等你确认。';
  return '收到。先结论后依据，我会按当前人设处理。';
}
