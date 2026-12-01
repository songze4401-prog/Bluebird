/// <reference types="jest" />

import {
  V9_ICON_NAMES,
  V9_OVERLAY_IDS,
  V9_PAGE_IDS,
  V9_UI_MANIFEST,
} from '../../app/v9/ui-manifest';

const EXPECTED_MAIN_PAGES = ['chat', 'tasks', 'files', 'settings'];
const EXPECTED_SETTINGS_PAGES = [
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
];
const EXPECTED_CONNECTION_PAGES = [
  'connection-github',
  'connection-qq-mail',
  'connection-gmail',
  'connection-calendar',
  'connection-messages',
  'connection-location',
  'connection-contacts',
  'connection-system-files',
];
const EXPECTED_OVERLAYS = [
  'history-drawer',
  'message-actions',
  'recall-confirm',
  'memory-detail',
  'memory-confirm',
  'image-preview',
  'task-detail',
  'trace-detail',
  'attachment-sheet',
  'keyboard',
  'toast',
  'history-delete-menu',
  'device-menu',
  'model-menu',
];

function idsOfKind(kind: string) {
  return V9_UI_MANIFEST.pages.filter((page) => page.kind === kind).map((page) => page.id);
}

describe('v9 全量 UI 清单', () => {
  it('恰好覆盖 4 个主页面、14 个设置子页和 8 个连接详情页', () => {
    expect(idsOfKind('main')).toEqual(EXPECTED_MAIN_PAGES);
    expect(idsOfKind('settings')).toEqual(EXPECTED_SETTINGS_PAGES);
    expect(idsOfKind('connection')).toEqual(EXPECTED_CONNECTION_PAGES);
    expect(V9_PAGE_IDS).toHaveLength(26);
    expect(new Set(V9_PAGE_IDS).size).toBe(26);
  });

  it('每页都有入口、元素、覆盖层入口和默认截图场景', () => {
    for (const page of V9_UI_MANIFEST.pages) {
      expect(page.title.length).toBeGreaterThan(0);
      expect(page.entry.length).toBeGreaterThan(0);
      expect(page.elements.length).toBeGreaterThan(0);
      expect(page.scenarios.map((scenario) => scenario.id)).toContain('default');
      for (const overlayId of page.overlays) {
        expect(V9_OVERLAY_IDS).toContain(overlayId);
      }
    }
  });

  it('每页元素 ID 唯一，卡片和控件都带稳定 testID', () => {
    for (const page of V9_UI_MANIFEST.pages) {
      const ids = page.elements.map((element) => element.id);
      expect(new Set(ids).size).toBe(ids.length);
      for (const element of page.elements) {
        expect(element.testID).toBe(`${page.id}:${element.id}`);
        expect(element.label.length).toBeGreaterThan(0);
        if (element.count > 1) {
          expect(element.itemIds).toHaveLength(element.count);
          expect(new Set(element.itemIds).size).toBe(element.count);
        }
      }
    }
  });

  it('恰好覆盖 14 类实际可达覆盖层', () => {
    expect(V9_OVERLAY_IDS).toEqual(EXPECTED_OVERLAYS);
    expect(new Set(V9_OVERLAY_IDS).size).toBe(14);
    for (const overlay of V9_UI_MANIFEST.overlays) {
      expect(overlay.reachableFrom.length).toBeGreaterThan(0);
      expect(overlay.trigger.length).toBeGreaterThan(0);
      expect(overlay.close.length).toBeGreaterThan(0);
      expect(overlay.scenarios.map((scenario) => scenario.id)).toContain('default');
    }
  });

  it('保留模板的 58 枚 SVG 图标', () => {
    expect(V9_ICON_NAMES).toHaveLength(58);
    expect(new Set(V9_ICON_NAMES).size).toBe(58);
  });

  it('锁定冻结参考哈希与 390×844 验收坐标', () => {
    expect(V9_UI_MANIFEST.source.htmlSha256).toBe(
      '301a1a0f111ef348cb26cc432b1ae64724909fd061a2c443f54c599e549977f8'
    );
    expect(V9_UI_MANIFEST.source.imageSha256).toBe(
      '4a4d33e341de52d57e21175f3127a75a39c1f09a08df98c418af633f2a4c332d'
    );
    expect(V9_UI_MANIFEST.viewport).toEqual({
      width: 390,
      height: 844,
      unit: 'dp',
    });
    expect(V9_UI_MANIFEST.integration).toBe('mock-only');
  });

  it('清单统计与实际页面、覆盖层和资源数量一致', () => {
    expect(V9_UI_MANIFEST.counts.pages).toEqual({
      total: 26,
      main: 4,
      settings: 14,
      connection: 8,
    });
    expect(V9_UI_MANIFEST.counts.overlays.total).toBe(14);
    expect(V9_UI_MANIFEST.counts.icons).toBe(58);
    expect(V9_UI_MANIFEST.counts.assets).toEqual({ svg: 58, raster: 1 });
    expect(V9_UI_MANIFEST.assets).toHaveLength(1);
  });

  it('覆盖层元素使用稳定 testID，入口页面真实存在', () => {
    for (const overlay of V9_UI_MANIFEST.overlays) {
      for (const pageId of overlay.reachableFrom) {
        expect(V9_PAGE_IDS).toContain(pageId);
      }
      const ids = overlay.elements.map((element) => element.id);
      expect(new Set(ids).size).toBe(ids.length);
      for (const element of overlay.elements) {
        expect(element.testID).toBe(`${overlay.id}:${element.id}`);
      }
    }
  });

  it('全局外壳包含状态栏、壁纸层和四栏底部导航', () => {
    const ids = V9_UI_MANIFEST.shell.elements.map((element) => element.id);
    expect(ids).toEqual(
      expect.arrayContaining(['status-bar', 'wallpaper', 'bottom-nav', 'nav-chat', 'nav-tasks', 'nav-files', 'nav-settings'])
    );
    expect(V9_UI_MANIFEST.shell.elements.find((element) => element.id === 'bottom-nav')?.count).toBe(1);
    expect(V9_UI_MANIFEST.shell.scenarios.map((scenario) => scenario.id)).toContain('default');
  });

  it('所有元素引用的图标都存在于 58 枚图标清单', () => {
    for (const owner of [V9_UI_MANIFEST.shell, ...V9_UI_MANIFEST.pages, ...V9_UI_MANIFEST.overlays]) {
      for (const element of owner.elements) {
        if (element.icon) expect(V9_ICON_NAMES).toContain(element.icon);
      }
    }
  });

  it('关键重复卡片数量与模板一致', () => {
    const page = (id: string) => V9_UI_MANIFEST.pages.find((item) => item.id === id)!;

    expect(page('tasks').elements.find((element) => element.id === 'running-task')?.count).toBe(1);
    expect(page('tasks').elements.find((element) => element.id === 'completed-task')?.count).toBe(1);
    expect(page('tasks').elements.find((element) => element.id === 'scheduled-task')?.count).toBe(1);
    expect(page('files').elements.find((element) => element.id === 'file-card')?.count).toBe(4);
    expect(page('system').elements.find((element) => element.id === 'metric-card')?.count).toBe(8);
    expect(page('system').elements.find((element) => element.id === 'trace-row')?.count).toBe(3);
    expect(page('system').elements.find((element) => element.id === 'alert-card')?.count).toBe(3);
    expect(page('system').elements.find((element) => element.id === 'storage-row')?.count).toBe(6);
    for (const pageId of EXPECTED_CONNECTION_PAGES) {
      expect(page(pageId).elements.find((element) => element.id === 'add')).toMatchObject({
        kind: 'button',
        label: '添加连接',
        icon: 'plus',
        count: 1,
      });
    }
  });
});
