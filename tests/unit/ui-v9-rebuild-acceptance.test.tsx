/// <reference types="jest" />

import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { Animated, Platform } from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import { act, cleanup, fireEvent, render, within } from '@testing-library/react-native';

import acceptanceManifest from '../../app/v9/acceptance-manifest.json';
import { ChatScreen } from '../../app/v9/screens/ChatScreen';
import { TasksScreen } from '../../app/v9/screens/TasksScreen';
import { WorkspaceFilesScreen } from '../../app/v9/screens/WorkspaceFilesScreen';
import { SettingsScreen } from '../../app/v9/screens/settings/SettingsScreen';
import { V9Root } from '../../app/v9/V9Root';
import {
  V9_CONNECTION_ENTRIES,
  V9_MAIN_PAGE_IDS,
  V9_SETTINGS_ENTRIES,
  V9_SETTINGS_PAGE_IDS,
  type V9MainPageId,
} from '../../app/v9/navigation';
import { V9_UI_MANIFEST } from '../../app/v9/ui-manifest';
import * as AvatarStorage from '../../app/v9/avatar-storage';
import { V9_CONNECTIONS, V9_METRICS } from '../../app/v9/data/settings-mock';
import { V9_WORKSPACE_FILES } from '../../app/v9/data/tasks-files-mock';

jest.mock('react-native-safe-area-context', () =>
  jest.requireActual('react-native-safe-area-context/jest/mock').default
);

// 系统文件连接：iOS 走系统文件选择器，测试里固定返回两个文件。
jest.mock('expo-document-picker', () => ({
  getDocumentAsync: jest.fn().mockResolvedValue({
    canceled: false,
    assets: [{ name: '报告.pdf' }, { name: '预算.xlsx' }],
  }),
}));

interface CardCheck {
  id: string;
  pageId: string;
  label: string;
  manifestElementId?: string;
  setup?: string;
  overlayId?: string;
  testIDs?: string[];
  testIDPrefix?: string;
  expectedCount?: number;
}

interface FunctionCheck {
  id: string;
  pageId: string;
  label: string;
  handler: string;
  overlayId?: string;
  connectionId?: string;
}

type Utils = Awaited<ReturnType<typeof render>>;

const cards = acceptanceManifest.cards as CardCheck[];
const functions = acceptanceManifest.functions as FunctionCheck[];

function AcceptanceApp({ initialView }: { initialView: V9MainPageId }) {
  return (
    <V9Root
      initialState={{ view: initialView }}
      renderPage={(id) => {
        if (id === 'chat') return <ChatScreen />;
        if (id === 'tasks') return <TasksScreen />;
        if (id === 'files') return <WorkspaceFilesScreen />;
        return <SettingsScreen />;
      }}
    />
  );
}

async function press(utils: Utils, testID: string) {
  await fireEvent.press(utils.getByTestId(testID));
}

async function openSettingsSection(utils: Utils, pageId: string) {
  if (pageId === 'custom-model') {
    await press(utils, 'settings:model');
    await press(utils, 'settings:custom-model-card');
    return;
  }
  if (pageId === 'avatar') {
    await press(utils, 'settings:profile-row');
    return;
  }
  const entry = V9_SETTINGS_ENTRIES.find((item) => item.pageId === pageId);
  if (!entry) throw new Error(`未登记的设置页面：${pageId}`);
  await press(utils, `settings:${entry.id}`);
}

async function renderForPage(pageId: string): Promise<Utils> {
  const initialView: V9MainPageId = pageId === 'shell'
    ? 'chat'
    : (V9_MAIN_PAGE_IDS as readonly string[]).includes(pageId)
      ? pageId as V9MainPageId
      : 'settings';
  const utils = await render(<AcceptanceApp initialView={initialView} />);

  if (pageId.startsWith('connection-')) {
    await press(utils, 'settings:connections');
    const entry = V9_CONNECTION_ENTRIES.find((item) => item.pageId === pageId);
    if (!entry) throw new Error(`未登记的连接页面：${pageId}`);
    const connection = V9_CONNECTIONS.find((item) => item.name === entry.label)!;
    await press(utils, `settings:connections:row:${connection.id}`);
    return utils;
  }

  if (pageId !== 'shell' && pageId !== 'settings' && !(V9_MAIN_PAGE_IDS as readonly string[]).includes(pageId)) {
    await openSettingsSection(utils, pageId);
  }
  return utils;
}

function expectSelected(utils: Utils, testID: string, selected = true) {
  expect(utils.getByTestId(testID).props.accessibilityState?.selected).toBe(selected);
}

function expectChecked(utils: Utils, testID: string, checked: boolean) {
  expect(utils.getByTestId(testID).props.accessibilityState?.checked).toBe(checked);
}

function expectToast(utils: Utils, message: string) {
  expect(within(utils.getByTestId('v9-toast')).getByText(message)).toBeTruthy();
}

function expectNoToast(utils: Utils) {
  expect(utils.queryByTestId('v9-toast')).toBeNull();
}

async function advance(milliseconds: number) {
  await act(async () => {
    jest.advanceTimersByTime(milliseconds);
  });
}

async function addChatImage(utils: Utils) {
  await press(utils, 'chat:attach-button');
  await press(utils, 'chat:attach-action:image');
}

async function openMemoryRow(utils: Utils, id: string) {
  await press(utils, 'settings:memory:tabs:manage');
  await press(utils, `settings:memory:row:${id}`);
}

async function runCardSetup(check: CardCheck, utils: Utils) {
  switch (check.setup) {
    case 'supplier-open':
      await press(utils, 'settings:supplier-trigger');
      break;
    case 'provider-expand':
      // 模型行收在供应商卡片里：先展开再校验。
      await press(utils, 'settings:provider-card:deepseek');
      break;
    case 'custom-supplier':
      await press(utils, 'settings:supplier-trigger');
      await press(utils, 'settings:supplier-option:custom');
      break;
    case 'memory-manage':
      await press(utils, 'settings:memory:tabs:manage');
      break;
    case 'memory-writes':
      await press(utils, 'settings:memory:tabs:writes');
      break;
    case 'memory-profile':
      await press(utils, 'settings:memory:tabs:profile');
      break;
    case 'memory-history':
      await press(utils, 'settings:memory:tabs:profile');
      await press(utils, 'settings:memory:history-toggle');
      break;
    case 'memory-detail':
      await openMemoryRow(utils, 'mem-contested-1');
      break;
    case 'history-drawer':
      await press(utils, 'chat:history-button');
      break;
    case 'image-preview':
      await addChatImage(utils);
      await press(utils, 'chat:pending-image:0');
      break;
    default:
      break;
  }
}

async function assertCard(check: CardCheck, utils: Utils) {
  if (check.testIDPrefix) {
    const escaped = check.testIDPrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    expect(utils.getAllByTestId(new RegExp(`^${escaped}`))).toHaveLength(check.expectedCount ?? 1);
  }
  for (const testID of check.testIDs ?? []) {
    expect(utils.getByTestId(testID)).toBeTruthy();
  }
  if (!check.testIDPrefix && check.expectedCount !== undefined) {
    expect(check.testIDs ?? []).toHaveLength(check.expectedCount);
  }
}

async function runFunction(check: FunctionCheck, utils: Utils) {
  switch (check.handler) {
    case 'shell.navigation':
      for (const id of ['tasks', 'files', 'settings', 'chat']) {
        await press(utils, `v9-nav-${id}`);
        expect(utils.getByTestId(id === 'settings' ? 'settings:main-screen' : `${id}:screen`)).toBeTruthy();
      }
      return;
    case 'shell.toast-lifecycle':
      await press(utils, 'v9-nav-files');
      await press(utils, 'files:upload');
      expectToast(utils, '已模拟上传入口');
      await advance(2200);
      expectNoToast(utils);
      return;
    case 'chat.new-chat':
      expect(utils.getAllByTestId(/^chat:message:/)).toHaveLength(10);
      await press(utils, 'chat:new-chat-button');
      expect(utils.queryByTestId('chat:message:m-user-1')).toBeNull();
      expect(utils.getByTestId('chat:greeting')).toBeTruthy();
      return;
    case 'chat.avatar':
      await press(utils, 'chat:avatar');
      // 冻结模板：点头像进入设置 > 编辑页。
      expect(utils.getByTestId('settings:profile:screen')).toBeTruthy();
      await press(utils, 'settings:profile:screen:back');
      // 从编辑页返回聊天，而不是回设置主页。
      expect(utils.getByTestId('chat:screen')).toBeTruthy();
      return;
    case 'chat.scroll-bottom':
      await act(async () => {
        utils.getByTestId('chat:thread').props.onScroll({
          nativeEvent: { contentOffset: { y: 400 }, contentSize: { height: 2000 }, layoutMeasurement: { height: 500 } },
        });
      });
      await press(utils, 'chat:scroll-bottom');
      return;
    case 'chat.send-empty':
      await press(utils, 'chat:send-button');
      expectToast(utils, '请输入消息');
      return;
    case 'chat.send-and-stop':
      await fireEvent.changeText(utils.getByTestId('chat:input'), '自动验收消息');
      await press(utils, 'chat:send-button');
      expect(utils.getByText('自动验收消息')).toBeTruthy();
      await advance(1000);
      expect(utils.getAllByTestId(/^chat:message:/)).toHaveLength(12);
      expect(utils.getByLabelText('停止')).toBeTruthy();
      await advance(48);
      await press(utils, 'chat:send-button');
      expectToast(utils, '已停止');
      expect(utils.getAllByTestId(/^chat:message:/)).toHaveLength(11);
      return;
    case 'chat.agent-steps-expand':
      // 完成后默认折叠在时间戳右侧，点击才展开每一步。
      expect(utils.queryByTestId('chat:steps-list:m-assistant-3')).toBeNull();
      await press(utils, 'chat:steps-toggle:m-assistant-3');
      expect(utils.getByTestId('chat:steps-list:m-assistant-3')).toBeTruthy();
      expect(utils.getByTestId('chat:step:m-assistant-3:0')).toBeTruthy();
      return;
    case 'chat.attachment-panel':
      await press(utils, 'chat:attach-button');
      expect(utils.getByTestId('chat:attachment-sheet')).toBeTruthy();
      expect(utils.getAllByTestId(/^chat:attach-action:/)).toHaveLength(3);
      expect(utils.getAllByTestId(/^chat:recent-image:/)).toHaveLength(4);
      expect(utils.getByTestId('chat:attach-action:file')).toBeTruthy();
      return;
    case 'chat.add-image-silent':
      await addChatImage(utils);
      expect(utils.getByTestId('chat:pending-attachment:0')).toBeTruthy();
      expectNoToast(utils);
      return;
    case 'chat.image-preview':
      await addChatImage(utils);
      await press(utils, 'chat:pending-image:0');
      expect(utils.getByTestId('chat:image-preview-image')).toBeTruthy();
      await press(utils, 'chat:image-preview-scrim');
      expect(utils.queryByTestId('chat:image-preview')).toBeNull();
      return;
    case 'chat.sent-image-preview':
      await addChatImage(utils);
      await press(utils, 'chat:send-button');
      const sentImages = utils.getAllByTestId(/^chat:sent-image:/);
      expect(sentImages).toHaveLength(1);
      await fireEvent.press(sentImages[0]);
      expect(utils.getByTestId('chat:image-preview-image')).toBeTruthy();
      await press(utils, 'chat:image-preview-scrim');
      expect(utils.queryByTestId('chat:image-preview')).toBeNull();
      return;
    case 'chat.history-drawer':
      await press(utils, 'chat:history-button');
      expect(utils.getByTestId('chat:history-search')).toBeTruthy();
      expect(utils.getAllByTestId(/^chat:history-group-card:/)).toHaveLength(3);
      expect(utils.getAllByTestId(/^chat:history-item:/)).toHaveLength(5);
      await press(utils, 'chat:history-item:recruitment-risk');
      expectToast(utils, '打开：招聘套路风险分析');
      expect(utils.queryByTestId('chat:history-drawer')).toBeNull();
      await press(utils, 'chat:history-button');
      await press(utils, 'chat:history-scrim');
      expect(utils.queryByTestId('chat:history-drawer')).toBeNull();
      return;
    case 'chat.history-delete':
      await press(utils, 'chat:history-button');
      await press(utils, 'chat:history-menu:recruitment-risk');
      await press(utils, 'chat:history-delete:recruitment-risk');
      expectToast(utils, '已删除对话：招聘套路风险分析');
      expect(utils.queryByTestId('chat:history-delete:recruitment-risk')).toBeNull();
      return;
    case 'chat.user-message-actions':
      await fireEvent(utils.getByTestId('chat:message:m-user-1'), 'longPress');
      expect(utils.getAllByTestId(/^chat:message-action:/)).toHaveLength(3);
      expect(utils.getByTestId('chat:message-action:recall')).toBeTruthy();
      return;
    case 'chat.assistant-message-actions':
      await fireEvent(utils.getByTestId('chat:message:m-assistant-1'), 'longPress');
      expect(utils.getAllByTestId(/^chat:message-action:/)).toHaveLength(4);
      expect(utils.getByTestId('chat:message-action:share')).toBeTruthy();
      return;
    case 'chat.favorite':
      await fireEvent(utils.getByTestId('chat:message:m-user-1'), 'longPress');
      await press(utils, 'chat:message-action:favorite');
      expectToast(utils, '已收藏');
      await fireEvent(utils.getByTestId('chat:message:m-user-1'), 'longPress');
      expect(utils.getByText('取消收藏')).toBeTruthy();
      return;
    case 'chat.copy':
      await fireEvent(utils.getByTestId('chat:message:m-user-1'), 'longPress');
      await press(utils, 'chat:message-action:copy');
      expectToast(utils, '已复制');
      return;
    case 'chat.share':
      await fireEvent(utils.getByTestId('chat:message:m-assistant-1'), 'longPress');
      await press(utils, 'chat:message-action:share');
      expectToast(utils, '已复制回复，可粘贴分享');
      return;
    case 'chat.recall':
      await fireEvent(utils.getByTestId('chat:message:m-user-1'), 'longPress');
      await press(utils, 'chat:message-action:recall');
      expect(utils.getByTestId('chat:recall-confirm')).toBeTruthy();
      await press(utils, 'chat:recall-confirm-button');
      expectToast(utils, '消息已撤回');
      expect(utils.queryByTestId('chat:message:m-user-1')).toBeNull();
      return;
    case 'chat.recall-cancel':
      await fireEvent(utils.getByTestId('chat:message:m-user-1'), 'longPress');
      await press(utils, 'chat:message-action:recall');
      await press(utils, 'chat:recall-cancel-button');
      expect(utils.queryByTestId('chat:recall-confirm')).toBeNull();
      expect(utils.getByTestId('chat:message:m-user-1')).toBeTruthy();
      return;
    case 'chat.hide':
      await fireEvent(utils.getByTestId('chat:message:m-assistant-1'), 'longPress');
      await press(utils, 'chat:message-action:hide');
      expectToast(utils, '回复已隐藏');
      expect(utils.queryByTestId('chat:message:m-assistant-1')).toBeNull();
      return;
    case 'chat.keyboard': {
      const originalOS = Platform.OS;
      Object.defineProperty(Platform, 'OS', { configurable: true, value: 'web' });
      try {
        await fireEvent(utils.getByTestId('chat:input'), 'focus');
        expect(utils.getByTestId('chat:keyboard')).toBeTruthy();
        await press(utils, 'chat:keyboard-dismiss');
        expect(utils.queryByTestId('chat:keyboard')).toBeNull();
      } finally {
        Object.defineProperty(Platform, 'OS', { configurable: true, value: originalOS });
      }
      return;
    }
    case 'tasks.create':
      await press(utils, 'tasks:create');
      expectToast(utils, '已打开添加定时任务入口');
      return;
    case 'tasks.toggle-morning':
      expectChecked(utils, 'tasks:schedule-toggle:morning-brief', true);
      await press(utils, 'tasks:schedule-toggle:morning-brief');
      expectChecked(utils, 'tasks:schedule-toggle:morning-brief', false);
      expectToast(utils, '定时任务已关闭');
      return;
    case 'tasks.toggle-daily':
      expectChecked(utils, 'tasks:schedule-toggle:daily-choices', false);
      await press(utils, 'tasks:schedule-toggle:daily-choices');
      expectChecked(utils, 'tasks:schedule-toggle:daily-choices', true);
      expectToast(utils, '定时任务已开启');
      return;
    case 'tasks.detail':
      await press(utils, 'tasks:running-task');
      expect(within(utils.getByTestId('tasks:task-detail')).getByText(/运行中/)).toBeTruthy();
      expect(within(utils.getByTestId('tasks:task-detail')).getByText('等待完成')).toBeTruthy();
      await press(utils, 'tasks:task-detail-scrim');
      expect(utils.queryByTestId('tasks:task-detail')).toBeNull();
      return;
    case 'tasks.stop':
      await press(utils, 'tasks:running-task');
      await press(utils, 'tasks:task-stop');
      expectToast(utils, '任务已停止');
      expect(utils.queryByTestId('tasks:task-detail')).toBeNull();
      return;
    case 'files.select':
      for (const file of V9_WORKSPACE_FILES) {
        await press(utils, `files:file-card:${file.id}`);
        expectToast(utils, `已选择 ${file.title}`);
      }
      return;
    case 'files.upload':
      await press(utils, 'files:upload');
      expectToast(utils, '已模拟上传入口');
      return;
    case 'settings.notify':
      expectChecked(utils, 'settings:notify:toggle', true);
      await press(utils, 'settings:notify:toggle');
      expectChecked(utils, 'settings:notify:toggle', false);
      return;
    case 'settings.theme':
      await press(utils, 'settings:theme:segment:dark');
      expectSelected(utils, 'settings:theme:segment:dark');
      return;
    case 'settings.accent':
      await press(utils, 'settings:accent-swatch:blue');
      expectSelected(utils, 'settings:accent-swatch:blue');
      return;
    case 'settings.logout':
      await press(utils, 'settings:logout');
      expectToast(utils, '已退出登录（演示）');
      return;
    case 'settings.back-navigation':
      for (const pageId of V9_SETTINGS_PAGE_IDS) {
        // 壁纸功能已下线：深浅模式各自使用原生壁纸，没有可进入的壁纸子页。
        if (pageId === 'wallpaper') continue;
        await openSettingsSection(utils, pageId);
        expect(utils.getByTestId(`settings:${pageId}:screen`)).toBeTruthy();
        await press(utils, `settings:${pageId}:screen:back`);
        if (pageId === 'custom-model') {
          expect(utils.getByTestId('settings:model:screen')).toBeTruthy();
          await press(utils, 'settings:model:screen:back');
        }
        expect(utils.getByTestId('settings:main-screen')).toBeTruthy();
      }
      return;
    case 'model.select':
      // 分组卡片：先展开供应商，再点模型行切换默认。
      await press(utils, 'settings:provider-card:deepseek');
      await press(utils, 'settings:model-card:deepseek-v4-pro');
      expectSelected(utils, 'settings:model-card:deepseek-v4-pro');
      return;
    case 'model.delete':
      await press(utils, 'settings:provider-card:deepseek');
      await press(utils, 'settings:model-menu-button:deepseek-flash');
      await press(utils, 'settings:model-delete:deepseek-flash');
      expectToast(utils, '模型已删除');
      expect(utils.queryByTestId('settings:model-card:deepseek-flash')).toBeNull();
      return;
    case 'model.empty':
      await press(utils, 'settings:provider-card:deepseek');
      await press(utils, 'settings:model-menu-button:deepseek-flash');
      await press(utils, 'settings:model-delete:deepseek-flash');
      await press(utils, 'settings:model-menu-button:deepseek-v4-pro');
      await press(utils, 'settings:model-delete:deepseek-v4-pro');
      expect(utils.getByTestId('settings:model-empty')).toBeTruthy();
      return;
    case 'model.open-custom':
      await press(utils, 'settings:custom-model-card');
      expect(utils.getByTestId('settings:custom-model:screen')).toBeTruthy();
      return;
    case 'custom-model.supplier-list':
      await press(utils, 'settings:supplier-trigger');
      // 产品收敛后只剩 OpenAI 兼容一种接口。
      expect(utils.getAllByTestId(/^settings:supplier-option:/)).toHaveLength(1);
      return;
    case 'custom-model.select-custom':
      await press(utils, 'settings:supplier-trigger');
      await press(utils, 'settings:supplier-option:custom');
      expect(utils.getByTestId('settings:base-url')).toBeTruthy();
      expect(utils.getByTestId('settings:custom-model-id')).toBeTruthy();
      return;
    case 'custom-model.test-validation':
      await press(utils, 'settings:test-button');
      expectToast(utils, '请先完整填写模型配置');
      return;
    case 'custom-model.test-success':
      // 产品收敛后没有预设供应商：地址/模型 ID/Key 全部手填后走测试。
      await fireEvent.changeText(utils.getByTestId('settings:base-url'), 'https://api.example.com/v1');
      await fireEvent.changeText(utils.getByTestId('settings:custom-model-id'), 'deepseek-chat');
      await fireEvent.changeText(utils.getByTestId('settings:api-key'), 'test-key');
      await press(utils, 'settings:test-button');
      expect(within(utils.getByTestId('settings:test-card')).getAllByText('测试中…')).toHaveLength(2);
      await advance(800);
      expect(within(utils.getByTestId('settings:test-card')).getByText('连接成功')).toBeTruthy();
      return;
    case 'custom-model.save':
      await press(utils, 'settings:save-custom-model');
      expectToast(utils, '自定义模型已保存');
      return;
    case 'memory.tab-manage':
      await press(utils, 'settings:memory:tabs:manage');
      expect(utils.getAllByTestId(/^settings:memory:row:/)).toHaveLength(9);
      expect(utils.getAllByTestId(/^settings:memory:status-filter:/)).toHaveLength(6);
      expect(utils.getAllByTestId(/^settings:memory:type-filter:/)).toHaveLength(6);
      return;
    case 'memory.overview-actions': {
      const pending = within(utils.getByTestId('settings:memory:pending'));
      await fireEvent.press(pending.getByText('确认'));
      expectToast(utils, '已确认，这条记忆现在参与检索');
      await utils.unmount();
      utils = await renderForPage('memory');
      await fireEvent.press(within(utils.getByTestId('settings:memory:pending')).getByText('拒绝'));
      expectToast(utils, '已拒绝，这条候选不会进入记忆中心');
      return;
    }
    case 'memory.search-filter':
      await press(utils, 'settings:memory:tabs:manage');
      await fireEvent.changeText(utils.getByTestId('settings:memory:search'), '不存在的记忆');
      expect(utils.getByTestId('settings:memory:empty')).toBeTruthy();
      await fireEvent.press(utils.getByText('清除筛选'));
      expect(utils.getAllByTestId(/^settings:memory:row:/)).toHaveLength(9);
      return;
    case 'memory.tab-writes':
      await press(utils, 'settings:memory:tabs:writes');
      expect(utils.getAllByTestId(/^settings:memory:write:/)).toHaveLength(4);
      return;
    case 'memory.tab-profile':
      await press(utils, 'settings:memory:tabs:profile');
      expect(utils.getAllByTestId(/^settings:memory:profile-row:/)).toHaveLength(6);
      expect(utils.getAllByTestId(/^settings:memory:feedback:/)).toHaveLength(3);
      return;
    case 'memory.detail':
      await openMemoryRow(utils, 'mem-contested-1');
      expect(utils.getByTestId('settings:memory:detail')).toBeTruthy();
      expect(utils.getByTestId('settings:memory:source-card')).toBeTruthy();
      expect(utils.getByTestId('settings:memory:action-correct')).toBeTruthy();
      return;
    case 'memory.confirm':
      await openMemoryRow(utils, 'mem-pending-1');
      await press(utils, 'settings:memory:action-confirm');
      expectToast(utils, '已确认，这条记忆现在参与检索');
      return;
    case 'memory.reject':
      await openMemoryRow(utils, 'mem-pending-1');
      await press(utils, 'settings:memory:action-reject');
      await press(utils, 'settings:memory:confirm-yes');
      expectToast(utils, '已拒绝，这条候选不会进入记忆中心');
      return;
    case 'memory.correct':
      await openMemoryRow(utils, 'mem-pref-1');
      await press(utils, 'settings:memory:action-correct');
      await fireEvent.changeText(utils.getByTestId('settings:memory:correction'), '纠正后的记忆');
      await press(utils, 'settings:memory:save-correction');
      expectToast(utils, '已纠正，新版本生效，旧版本保留为历史');
      expect(utils.getByText('纠正后的记忆')).toBeTruthy();
      return;
    case 'memory.archive':
      await openMemoryRow(utils, 'mem-pref-1');
      await press(utils, 'settings:memory:action-archive');
      await press(utils, 'settings:memory:confirm-yes');
      expectToast(utils, '已归档，不再参与记忆检索');
      return;
    case 'memory.delete':
      await openMemoryRow(utils, 'mem-pref-1');
      await press(utils, 'settings:memory:action-delete');
      await press(utils, 'settings:memory:confirm-yes');
      expectToast(utils, '已删除');
      expect(utils.queryByTestId('settings:memory:row:mem-pref-1')).toBeNull();
      return;
    case 'memory.history-toggle':
      await press(utils, 'settings:memory:tabs:profile');
      await press(utils, 'settings:memory:history-toggle');
      expect(utils.getByTestId('settings:memory:history-card')).toBeTruthy();
      expect(utils.getAllByTestId(/^settings:memory:history:/).length).toBeGreaterThan(0);
      return;
    case 'memory.refresh':
      await press(utils, 'settings:memory:tabs:profile');
      await press(utils, 'settings:memory:refresh');
      expectToast(utils, '画像已从记忆重新派生');
      return;
    case 'system.range':
      for (const id of ['1h', '24h', '7d']) {
        await press(utils, `settings:system:range:${id}`);
        expectSelected(utils, `settings:system:range:${id}`);
      }
      return;
    case 'system.metrics-content':
      for (const metric of V9_METRICS) {
        const card = within(utils.getByTestId(`settings:system:metric:${metric.id}`));
        expect(card.getByText(metric.title)).toBeTruthy();
        expect(card.getByText(metric.value)).toBeTruthy();
        expect(card.getByText(metric.unit)).toBeTruthy();
        for (const [label, value] of metric.metrics) {
          expect(card.getByText(label)).toBeTruthy();
          expect(card.getByText(value)).toBeTruthy();
        }
      }
      return;
    case 'system.refresh':
      expect(utils.getByText(/数据采集中 · 更新于 14:32:08/)).toBeTruthy();
      await press(utils, 'settings:system:refresh');
      expect(utils.queryByText(/数据采集中 · 更新于 14:32:08/)).toBeNull();
      return;
    case 'system.trace-detail':
      await press(utils, 'settings:system:trace:tr_8f2a91c4');
      expect(utils.getAllByTestId(/^settings:system:stage:/)).toHaveLength(6);
      expect(within(utils.getByTestId('settings:system:trace-detail')).getByText('1.2k tokens')).toBeTruthy();
      await press(utils, 'settings:system:trace-scrim');
      expect(utils.queryByTestId('settings:system:trace-detail')).toBeNull();
      return;
    case 'skills.toggle-memory':
    case 'skills.toggle-workspace':
    case 'skills.toggle-loading': {
      const id = check.handler === 'skills.toggle-memory'
        ? 'memory-retrieval'
        : check.handler === 'skills.toggle-workspace'
          ? 'workspace-read'
          : 'skill-loading';
      expectChecked(utils, `settings:skills:toggle:${id}`, true);
      await press(utils, `settings:skills:toggle:${id}`);
      expectChecked(utils, `settings:skills:toggle:${id}`, false);
      expectToast(utils, '技能已停用');
      await press(utils, `settings:skills:toggle:${id}`);
      expectChecked(utils, `settings:skills:toggle:${id}`, true);
      expectToast(utils, '技能已启用');
      return;
    }
    case 'connections.list-state': {
      const expected = [
        ['github', 'songze4401'],
        ['qqmail', 'songze@qq.com'],
        ['gmail', '未连接'],
        ['system-calendar', '未连接'],
        ['system-messages', '未连接'],
        ['system-location', '未连接'],
        ['system-contacts', '未连接'],
        ['system-files', '未连接'],
      ] as const;
      for (const [id, state] of expected) {
        expect(within(utils.getByTestId(`settings:connections:row:${id}`)).getByText(state)).toBeTruthy();
      }
      return;
    }
    case 'connections.add':
      await press(utils, 'settings:connections:add');
      expectToast(utils, '添加连接（演示）');
      return;
    case 'connections.toggle-list':
      await press(utils, 'settings:connections:toggle:gmail');
      expectToast(utils, 'Gmail 已连接');
      expect(within(utils.getByTestId('settings:connections:row:gmail')).getByText('songze@gmail.com')).toBeTruthy();
      expect(within(utils.getByTestId('settings:connections:toggle:gmail')).getByText('断开')).toBeTruthy();
      return;
    case 'connections.open-detail':
      await press(utils, 'settings:connections:row:github');
      expect(utils.getByTestId('settings:connection-github:detail')).toBeTruthy();
      await fireEvent.press(utils.getByLabelText('返回'));
      expect(utils.getByTestId('settings:connections:screen')).toBeTruthy();
      return;
    case 'profile.avatar-navigation': {
      // 点编辑页头像应直接打开相册，不再跳到"更换头像"页。
      const permission = jest.spyOn(ImagePicker, 'requestMediaLibraryPermissionsAsync').mockResolvedValue({ granted: true } as never);
      const launch = jest.spyOn(ImagePicker, 'launchImageLibraryAsync').mockResolvedValue({ canceled: false, assets: [{ uri: 'avatar://picked' }] } as never);
      const persist = jest.spyOn(AvatarStorage, 'persistAvatarImage').mockResolvedValue('file:///app/avatar.jpg');
      try {
        await press(utils, 'settings:profile:avatar');
        expect(launch).toHaveBeenCalled();
        expect(utils.queryByTestId('settings:avatar:screen')).toBeNull();
        expectToast(utils, '头像已更新');
      } finally {
        persist.mockRestore();
        permission.mockRestore();
        launch.mockRestore();
      }
      return;
    }
    case 'profile.edit-save':
      await fireEvent.changeText(utils.getByTestId('settings:profile:name'), '新人格');
      await fireEvent.changeText(utils.getByTestId('settings:profile:prompt'), '优先结论');
      expect(utils.getByText('4/4000')).toBeTruthy();
      await press(utils, 'settings:profile:save');
      expectToast(utils, '自定义人格已保存');
      expect(utils.getByTestId('settings:main-screen')).toBeTruthy();
      return;
    case 'devices.menu':
      await press(utils, 'settings:devices:menu');
      expect(utils.getByTestId('settings:devices:logout')).toBeTruthy();
      await press(utils, 'settings:devices:logout');
      expect(utils.queryByTestId('settings:devices:logout')).toBeNull();
      return;
    case 'devices.logout-noop':
      await press(utils, 'settings:devices:menu');
      await press(utils, 'settings:devices:logout');
      expect(utils.queryByTestId('settings:devices:logout')).toBeNull();
      expectNoToast(utils);
      return;
    case 'avatar.preset':
      await press(utils, 'settings:avatar:preset-1');
      expectSelected(utils, 'settings:avatar:preset-1');
      return;
    case 'avatar.upload': {
      const permission = jest.spyOn(ImagePicker, 'requestMediaLibraryPermissionsAsync').mockResolvedValue({ granted: true } as never);
      const launch = jest.spyOn(ImagePicker, 'launchImageLibraryAsync').mockResolvedValue({ canceled: false, assets: [{ uri: 'avatar://picked' }] } as never);
      const persist = jest.spyOn(AvatarStorage, 'persistAvatarImage').mockResolvedValue('file:///app/avatar.jpg');
      try {
        await press(utils, 'settings:avatar:upload');
        expect(launch).toHaveBeenCalled();
        expectToast(utils, '头像已更新');
      } finally {
        persist.mockRestore();
        permission.mockRestore();
        launch.mockRestore();
      }
      return;
    }
    case 'account.switch':
      await press(utils, 'settings:account:row:workspace');
      expectSelected(utils, 'settings:account:row:workspace');
      expectToast(utils, '已切换到工作区账号');
      return;
    case 'language.select':
      await press(utils, 'settings:language:row:en');
      expectSelected(utils, 'settings:language:row:en');
      expectToast(utils, '语言偏好已更新');
      return;
    case 'font-size.select':
      await press(utils, 'settings:font-size:row:large');
      expectSelected(utils, 'settings:font-size:row:large');
      expectToast(utils, '字号已更新');
      await press(utils, 'settings:font-size:screen:back');
      // 冻结模板的设置主页不显示当前值，只校验已返回主页。
      expect(utils.getByTestId('settings:font')).toBeTruthy();
      return;
    case 'about.content':
      // 关于卡片只展示应用名；版本号来自后端根接口，未注入 appInfoSource 时不显示版本。
      expect(utils.getByTestId('settings:about:version')).toBeTruthy();
      expect(within(utils.getByTestId('settings:about:card')).getByText('Bluebird')).toBeTruthy();
      return;
    case 'connection.toggle': {
      const connection = V9_CONNECTIONS.find((item) => item.id === check.connectionId)!;
      const nextConnected = !connection.connected;
      // 日历/通讯录/位置/文件走真实授权，账号文案来自 __mocks__ 的固定结果；
      // GitHub、邮箱等仍是演示开关。
      const deviceAccount: Record<string, string> = {
        'system-calendar': '已授权 · 0 个日历',
        'system-contacts': '已授权 · 已读取 0 位联系人',
        'system-location': '已授权 · 0.000, 0.000',
        'system-files': '已选择 · 2 个文件',
      };
      const account = nextConnected ? deviceAccount[connection.id] || connection.account : '未连接';
      await press(utils, `settings:connection-${connection.id}:toggle`);
      expectToast(utils, `${connection.name} ${nextConnected ? '已连接' : '已断开'}`);
      expect(within(utils.getByTestId(`settings:connection-${connection.id}:status`)).getByText(account)).toBeTruthy();
      expect(within(utils.getByTestId(`settings:connection-${connection.id}:toggle`)).getByText(nextConnected ? '断开连接' : `连接 ${connection.name}`)).toBeTruthy();
      await fireEvent.press(utils.getByLabelText('返回'));
      expect(within(utils.getByTestId(`settings:connections:row:${connection.id}`)).getByText(account)).toBeTruthy();
      return;
    }
    default:
      throw new Error(`未实现的验收功能：${check.handler}`);
  }
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(new Date('2026-11-30T08:00:00Z'));
  jest.spyOn(Animated, 'timing').mockImplementation(() => ({
    start: (callback?: (result: { finished: boolean }) => void) => callback?.({ finished: true }),
    stop: () => undefined,
    reset: () => undefined,
  }) as ReturnType<typeof Animated.timing>);
});

afterEach(async () => {
  await cleanup();
  jest.clearAllTimers();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('v9 自动验收清单完整性', () => {
  it('检查项 ID 唯一且数量与清单一致', () => {
    const ids = [...cards, ...functions].map((check) => check.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(cards).toHaveLength(57);
    expect(functions).toHaveLength(86);
  });

  it('覆盖 manifest 全部页面、卡片元素和覆盖层', () => {
    const pageIds = new Set([...cards, ...functions].map((check) => check.pageId));
    // 壁纸页已从产品下线（深浅模式各自使用原生壁纸），不再要求验收覆盖。
    for (const page of V9_UI_MANIFEST.pages) {
      if (page.id === 'wallpaper') continue;
      expect(pageIds.has(page.id)).toBe(true);
    }

    const cardOwners = [
      ...V9_UI_MANIFEST.pages
        .filter((page) => page.id !== 'wallpaper')
        .map((page) => ({ pageId: page.id, overlayId: undefined, elements: page.elements })),
      ...V9_UI_MANIFEST.overlays.map((overlay) => ({ pageId: undefined, overlayId: overlay.id, elements: overlay.elements })),
    ];
    for (const owner of cardOwners) {
      for (const element of owner.elements.filter((item) => item.kind === 'card')) {
        expect(cards.some((check) =>
          check.manifestElementId === element.id &&
          (owner.overlayId ? check.overlayId === owner.overlayId : check.pageId === owner.pageId)
        )).toBe(true);
      }
    }

    const overlayIds = new Set([...cards, ...functions].map((check) => check.overlayId).filter(Boolean));
    expect([...overlayIds].sort()).toEqual(V9_UI_MANIFEST.overlays.map((overlay) => overlay.id).sort());
  });

  it('所有 SettingsCard 都有稳定 testID', () => {
    const root = path.resolve(__dirname, '../../app/v9');
    const files = fs.readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.tsx'))
      .map((entry) => path.join(entry.parentPath, entry.name));
    for (const file of files) {
      const source = fs.readFileSync(file, 'utf8');
      for (const match of source.matchAll(/<SettingsCard\b([^>]*)>/g)) {
        expect(match[1]).toContain('testID=');
      }
    }
  });
});

describe('v9 卡片与功能自动验收', () => {
  it.each(cards)('acceptance:$id $label', async (check) => {
    const utils = await renderForPage(check.pageId);
    await runCardSetup(check, utils);
    await assertCard(check, utils);
  });

  it.each(functions)('acceptance:$id $label', async (check) => {
    const utils = await renderForPage(check.pageId);
    await runFunction(check, utils);
  });
});
