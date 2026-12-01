/// <reference types="jest" />
/**
 * 蓝鸟 v7 新壳冒烟：默认落在聊天页（原型 openRecent 进入即回最近对话）、
 * 底部导航三键、主页区块齐全、设置弹层主要行可见、进度 tick 推进。
 * 聊天链路已接真 hooks（#接线 R1 起）—— hooks 全部替换为桩，测试不依赖后端。
 */
import React from 'react';
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import { Animated } from 'react-native';

import { BluebirdApp } from '../../app/BluebirdApp';
import * as workspaceFilesApi from '../../lib/api/workspace-files';

jest.mock('react-native-safe-area-context', () =>
  require('react-native-safe-area-context/jest/mock').default
);

jest.mock('../../lib/api/workspace-files', () => ({
  listWorkspaceFiles: jest.fn(async () => ({
    path: '.', search: null, count: 1, truncated: false,
    entries: [{ name: 'note.md', path: 'note.md', type: 'file', size: 4, mtime: '2026-11-22T00:00:00.000Z', editable: true, mimeType: 'text/markdown' }],
  })),
  readWorkspaceText: jest.fn(async (filePath: string) => ({ path: filePath, content: '示例内容', version: 'a'.repeat(64), size: 12, mtime: '2026-11-22T00:00:00.000Z', editable: true })),
  saveWorkspaceText: jest.fn(async (filePath: string) => ({ ok: true, path: filePath, version: 'b'.repeat(64), size: 0, mtime: '2026-11-22T00:00:00.000Z', backup: null })),
  deleteWorkspaceFile: jest.fn(async (filePath: string) => ({ ok: true, path: filePath })),
  uploadWorkspaceFile: jest.fn(),
  downloadWorkspaceFile: jest.fn(async () => new Uint8Array()),
}));

jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(async () => null),
    setItem: jest.fn(async () => undefined),
    removeItem: jest.fn(async () => undefined),
  },
}));

jest.mock('../../lib/presence', () => ({
  usePresence: () => ({ reportInteraction: jest.fn() }),
}));

jest.mock('../../hooks/useChatSession', () => ({
  useChatSession: () => ({
    messages: [],
    loadingHistory: false,
    sending: false,
    mood: 'calm',
    liveToolSteps: [],
    sendMessage: jest.fn(async () => undefined),
    stopGeneration: jest.fn(),
    loadHistory: jest.fn(async () => ({ ok: true, status: 200 })),
    loadOlderHistory: jest.fn(async () => ({ ok: false, status: 200 })),
    hasMoreHistory: false,
    loadingOlder: false,
    markHistoryLoaded: jest.fn(),
    loadEmotion: jest.fn(async () => undefined),
    clearHistory: jest.fn(),
    recallMessage: jest.fn(),
    receiveExternalMessage: jest.fn(),
    resetMessages: jest.fn(),
  }),
}));

jest.mock('../../hooks/useSessionList', () => ({
  useSessionList: () => ({
    sessions: [],
    loading: false,
    error: '',
    refresh: jest.fn(async () => []),
  }),
}));

jest.mock('../../hooks/useSessionActions', () => ({
  useSessionActions: () => ({
    busy: false,
    creatingSession: false,
    createNewChat: jest.fn(async () => null),
    selectSession: jest.fn(),
    deleteSession: jest.fn(),
  }),
}));

jest.mock('../../hooks/useModelSelection', () => ({
  useModelSelection: () => ({
    selectedModel: null,
    selectedModelLabel: '',
    providers: [],
    loading: false,
    error: '',
    refreshModelSelection: jest.fn(async () => undefined),
    setDefaultModel: jest.fn(async () => true),
  }),
}));

jest.mock('../../hooks/useStreamingPreference', () => ({
  useStreamingPreference: () => ({ streamingEnabled: true, setStreaming: jest.fn() }),
}));

jest.mock('../../hooks/useAttachments', () => ({
  useAttachments: () => ({
    pendingAttachments: [],
    uploadingImage: false,
    clearAttachments: jest.fn(),
    pickImage: jest.fn(),
    pickSticker: jest.fn(),
    removeAttachment: jest.fn(),
  }),
}));

// 结果回传 SSE 在 Node 测试环境没有 XMLHttpRequest，必须桩掉
jest.mock('../../hooks/useBotResultStream', () => ({
  useBotResultStream: jest.fn(),
}));

const completedAnimation = {
  start: (callback?: (result: { finished: boolean }) => void) => callback?.({ finished: true }),
  stop: () => undefined,
  reset: () => undefined,
} as ReturnType<typeof Animated.timing>;
jest.spyOn(Animated, 'timing').mockImplementation(() => completedAnimation);

describe('蓝鸟 v7 新壳', () => {
  it('聊天首屏 + 四 Tab + 独立任务页 + 内联设置页', async () => {
    const utils = await render(<BluebirdApp />);

    // 默认落在聊天页：身份胶囊 + 占位输入条
    await waitFor(() => {
      expect(utils.getByPlaceholderText('与 Bluebird 对话…')).toBeTruthy();
    });
    expect(utils.getByLabelText('打开 Bluebird 资料')).toBeTruthy();

    // 底部导航为无文字图标，顺序固定为对话/任务/文件/设置
    expect(utils.getByTestId('nav-tab-chat')).toBeTruthy();
    expect(utils.getByTestId('nav-tab-tasks')).toBeTruthy();
    expect(utils.getByTestId('nav-tab-settings')).toBeTruthy();
    expect(utils.getByTestId('nav-tab-files')).toBeTruthy();

    // 切任务页：真实任务分组与新建入口可见，空态不伪造任务
    fireEvent.press(utils.getByTestId('nav-tab-tasks'));
    await waitFor(() => {
      expect(utils.getByText('任务')).toBeTruthy();
      expect(utils.getByLabelText('新建任务')).toBeTruthy();
      expect(utils.getByText('进行中')).toBeTruthy();
      expect(utils.getByText('已完成')).toBeTruthy();
      expect(utils.getByText('定时任务')).toBeTruthy();
    });

    // 设置页：主要入口可见（命名纪律：无「主控」、无「Bot」后缀）
    fireEvent.press(utils.getByTestId('nav-tab-settings'));
    await waitFor(() => {
      expect(utils.getByLabelText('打开账号')).toBeTruthy();
      expect(utils.getByLabelText('打开系统')).toBeTruthy();
      expect(utils.getByLabelText('退出登录')).toBeTruthy();
    });

    // 假数据守卫：mock 任务已清空（真实任务由 R3 的 /agent-tasks 驱动），
    // 验证「进行中的任务」分区不复活、历史假百分比不可见
    expect(utils.queryByText('进行中的任务')).toBeNull();
    expect(utils.queryByText('62%')).toBeNull();

    fireEvent.press(utils.getByLabelText('关闭设置'));
    await waitFor(() => expect(utils.getByLabelText('新建任务')).toBeTruthy());
  });

  it('文件页位于最右侧，切换后保留聊天并要求二次确认删除', async () => {
    const utils = await render(<BluebirdApp />);
    await waitFor(() => expect(utils.getByPlaceholderText('与 Bluebird 对话…')).toBeTruthy());

    fireEvent.press(utils.getByTestId('nav-tab-files'));
    await waitFor(() => expect(utils.getByPlaceholderText('搜索工作区文件')).toBeTruthy());
    await waitFor(() => expect(utils.getByText('note.md')).toBeTruthy());

    fireEvent.press(utils.getByTestId('nav-tab-chat'));
    await waitFor(() => expect(utils.getByPlaceholderText('与 Bluebird 对话…')).toBeTruthy());
    fireEvent.press(utils.getByTestId('nav-tab-files'));
    await waitFor(() => expect(utils.getByText('note.md')).toBeTruthy());

    fireEvent.press(utils.getByText('note.md'));
    await waitFor(() => expect(utils.getByText('示例内容')).toBeTruthy());
    fireEvent.press(utils.getByTestId('workspace-delete'));
    await waitFor(() => expect(utils.getByText('确定删除「note.md」吗？此操作不能撤销。')).toBeTruthy());
    expect(workspaceFilesApi.deleteWorkspaceFile).not.toHaveBeenCalled();
    fireEvent.press(utils.getByText('取消'));
    expect(workspaceFilesApi.deleteWorkspaceFile).not.toHaveBeenCalled();

    fireEvent.press(utils.getByTestId('workspace-delete'));
    fireEvent.press(utils.getByText('确认删除'));
    await waitFor(() => expect(workspaceFilesApi.deleteWorkspaceFile).toHaveBeenCalledWith('note.md'));
  });
});
