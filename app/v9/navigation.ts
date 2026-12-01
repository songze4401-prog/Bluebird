import {
  V9_PAGE_IDS as MANIFEST_PAGE_IDS,
  V9_UI_MANIFEST,
  type V9PageSpec,
} from './ui-manifest';

export const V9_MAIN_PAGE_IDS = ['chat', 'tasks', 'files', 'settings'] as const;
export type V9MainPageId = (typeof V9_MAIN_PAGE_IDS)[number];

export const V9_SETTINGS_PAGE_IDS = [
  'model',
  'custom-model',
  'memory',
  'system',
  'skills',
  'connections',
  'profile',
  'devices',
  'wallpaper',
  'avatar',
  'account',
  'language',
  'font-size',
  'about',
] as const;
export type V9SettingsPageId = (typeof V9_SETTINGS_PAGE_IDS)[number];

export const V9_CONNECTION_PAGE_IDS = [
  'connection-github',
  'connection-qq-mail',
  'connection-gmail',
  'connection-calendar',
  'connection-messages',
  'connection-location',
  'connection-contacts',
  'connection-system-files',
] as const;
export type V9ConnectionPageId = (typeof V9_CONNECTION_PAGE_IDS)[number];

export type V9PageId = V9MainPageId | V9SettingsPageId | V9ConnectionPageId;

export const V9_PAGE_IDS: readonly V9PageId[] = [
  ...V9_MAIN_PAGE_IDS,
  ...V9_SETTINGS_PAGE_IDS,
  ...V9_CONNECTION_PAGE_IDS,
];

export const V9_NAV_ITEMS = [
  { id: 'chat', label: '聊天', icon: 'nav-chat' },
  { id: 'tasks', label: '任务', icon: 'nav-tasks' },
  { id: 'files', label: '文件', icon: 'nav-files' },
  { id: 'settings', label: '设置', icon: 'nav-settings' },
] as const satisfies readonly {
  id: V9MainPageId;
  label: string;
  icon: string;
}[];

export const V9_SETTINGS_ENTRIES = [
  { id: 'model', pageId: 'model', label: '模型', icon: 'system' },
  { id: 'memory', pageId: 'memory', label: '记忆', icon: 'memory' },
  { id: 'monitoring', pageId: 'system', label: '系统', icon: 'system' },
  { id: 'skills', pageId: 'skills', label: '技能', icon: 'grid' },
  { id: 'connections', pageId: 'connections', label: '连接', icon: 'connect' },
  { id: 'profile', pageId: 'profile', label: '编辑', icon: 'persona' },
  { id: 'devices', pageId: 'devices', label: '设备', icon: 'desktop' },
  { id: 'wallpaper', pageId: 'wallpaper', label: '壁纸', icon: 'image' },
  { id: 'avatar', pageId: 'avatar', label: '更换头像', icon: 'image' },
  { id: 'account', pageId: 'account', label: '账号', icon: 'user' },
  { id: 'language', pageId: 'language', label: '语言', icon: 'globe' },
  { id: 'font', pageId: 'font-size', label: '字号', icon: 'type' },
  { id: 'about', pageId: 'about', label: '关于', icon: 'info' },
  { id: 'custom-model', pageId: 'custom-model', label: '自定义模型', icon: 'plus' },
] as const satisfies readonly {
  id: string;
  pageId: V9SettingsPageId;
  label: string;
  icon: string;
}[];

export const V9_CONNECTION_ENTRIES = [
  { id: 'github', pageId: 'connection-github', label: 'GitHub', icon: 'github' },
  { id: 'qqmail', pageId: 'connection-qq-mail', label: 'QQ 邮箱', icon: 'qqmail' },
  { id: 'gmail', pageId: 'connection-gmail', label: 'Gmail', icon: 'gmail' },
  { id: 'calendar', pageId: 'connection-calendar', label: '日历', icon: 'calendar' },
  { id: 'messages', pageId: 'connection-messages', label: '信息', icon: 'chat' },
  { id: 'location', pageId: 'connection-location', label: '位置', icon: 'location' },
  { id: 'contacts', pageId: 'connection-contacts', label: '通讯录', icon: 'contacts' },
  { id: 'system-files', pageId: 'connection-system-files', label: '系统文件', icon: 'file' },
] as const satisfies readonly {
  id: string;
  pageId: V9ConnectionPageId;
  label: string;
  icon: string;
}[];

const PAGE_ID_SET = new Set<string>(V9_PAGE_IDS);

export function isV9PageId(value: string): value is V9PageId {
  return PAGE_ID_SET.has(value);
}

export function getV9Page(id: V9PageId): V9PageSpec | undefined {
  return V9_UI_MANIFEST.pages.find((page) => page.id === id);
}

export function assertV9NavigationMatchesManifest(): void {
  if (
    V9_PAGE_IDS.length !== MANIFEST_PAGE_IDS.length ||
    V9_PAGE_IDS.some((id, index) => id !== MANIFEST_PAGE_IDS[index])
  ) {
    throw new Error('v9 导航页面清单与 ui-manifest.ts 不一致');
  }
}
