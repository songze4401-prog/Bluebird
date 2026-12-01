/// <reference types="jest" />
import React from 'react';
import { fireEvent, render, waitFor, within } from '@testing-library/react-native';
import * as DocumentPicker from 'expo-document-picker';

import { WorkspaceFilesScreen } from '../../app/WorkspaceFilesScreen';
import { UiStateProvider } from '../../app/ui-state';
import { ApiError } from '../../lib/api/errors';
import * as workspaceFilesApi from '../../lib/api/workspace-files';
import type { WorkspaceFileEntry } from '../../lib/api/types';

jest.mock('react-native-safe-area-context', () =>
  require('react-native-safe-area-context/jest/mock').default
);

jest.mock('expo-document-picker', () => ({
  getDocumentAsync: jest.fn(),
}));

jest.mock('expo-sharing', () => ({
  isAvailableAsync: jest.fn(async () => false),
  shareAsync: jest.fn(async () => undefined),
}));

jest.mock('../../lib/api/workspace-files', () => ({
  listWorkspaceFiles: jest.fn(),
  readWorkspaceText: jest.fn(),
  saveWorkspaceText: jest.fn(),
  deleteWorkspaceFile: jest.fn(),
  uploadWorkspaceFile: jest.fn(),
  downloadWorkspaceFile: jest.fn(),
  downloadWorkspaceFileToCache: jest.fn(),
}));

const VERSION = 'a'.repeat(64);
const SAVED_VERSION = 'b'.repeat(64);
const MTIME = '2026-11-22T00:00:00.000Z';
const ENTRIES: WorkspaceFileEntry[] = [
  {
    name: 'note.md',
    path: 'note.md',
    type: 'file',
    size: 4096,
    mtime: MTIME,
    editable: true,
    mimeType: 'text/markdown',
  },
  {
    name: 'reports',
    path: 'reports',
    type: 'dir',
    size: 0,
    mtime: MTIME,
    editable: false,
    mimeType: null,
  },
  {
    name: 'report.csv',
    path: 'report.csv',
    type: 'file',
    size: 1536,
    mtime: MTIME,
    editable: true,
    mimeType: 'text/csv',
  },
];

const api = jest.mocked(workspaceFilesApi);
const pickDocument = jest.mocked(DocumentPicker.getDocumentAsync);

async function renderFiles() {
  const utils = await render(
    <UiStateProvider>
      <WorkspaceFilesScreen visible />
    </UiStateProvider>
  );
  await waitFor(() => expect(utils.getByText('note.md')).toBeTruthy());
  return utils;
}

describe('文件页双列网格与工作区 API 行为', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    api.listWorkspaceFiles.mockImplementation(async (_path, search = '') => ({
      path: '.',
      search: search || null,
      count: ENTRIES.length,
      truncated: false,
      entries: search ? ENTRIES.filter(entry => entry.name.includes(search)) : ENTRIES,
    }));
    api.readWorkspaceText.mockImplementation(async path => ({
      path,
      content: '示例内容',
      version: VERSION,
      size: 12,
      mtime: MTIME,
      editable: true,
    }));
    api.saveWorkspaceText.mockImplementation(async path => ({
      ok: true,
      path,
      version: SAVED_VERSION,
      size: 12,
      mtime: MTIME,
      backup: null,
    }));
    api.deleteWorkspaceFile.mockResolvedValue({ ok: true, path: 'note.md' });
    api.uploadWorkspaceFile.mockResolvedValue({
      ok: true,
      path: 'uploaded.txt',
      name: 'uploaded.txt',
      size: 4,
      mtime: MTIME,
      version: VERSION,
    });
    pickDocument.mockResolvedValue({
      canceled: false,
      assets: [{
        uri: 'file:///tmp/uploaded.txt',
        name: 'uploaded.txt',
        size: 4,
        mimeType: 'text/plain',
        base64: 'dGVzdA==',
        lastModified: Date.parse(MTIME),
      }],
    });
  });

  it('双列等距方形圆角网格：两个文件卡片位于同一 ScrollView，并保留图标与元信息', async () => {
    const utils = await renderFiles();
    const scroll = utils.getByTestId('workspace-file-scroll');
    const grid = within(scroll).getByTestId('workspace-file-grid');
    const noteCard = within(grid).getByTestId('workspace-file-note.md');
    const reportCard = within(grid).getByTestId('workspace-file-report.csv');
    const folderCard = within(grid).getByTestId('workspace-file-reports');

    expect(grid).toHaveStyle({ flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', rowGap: 14 });
    expect(noteCard).toHaveStyle({
      width: '48%',
      aspectRatio: 1,
      borderRadius: 18,
      backgroundColor: '#ffffff',
    });
    expect(reportCard).toHaveStyle({ width: '48%', aspectRatio: 1, borderRadius: 18 });
    expect(folderCard).toHaveStyle({ width: '48%', aspectRatio: 1, borderRadius: 18 });
    expect(within(noteCard).getByText('MD')).toBeTruthy();
    expect(within(noteCard).getByText('note.md')).toBeTruthy();
    expect(within(noteCard).getByText(/· 4\.0 KB/)).toBeTruthy();
    expect(within(reportCard).getByText('CSV')).toBeTruthy();
    expect(within(reportCard).getByText('report.csv')).toBeTruthy();
    expect(within(reportCard).getByText(/· 1\.5 KB/)).toBeTruthy();
    expect(within(folderCard).getByText('夹')).toBeTruthy();
    expect(within(folderCard).getByText('reports')).toBeTruthy();
    expect(within(folderCard).getByText(/· 文件夹/)).toBeTruthy();
  });

  it('点击卡片读取详情，编辑后按原版本号调用保存 API', async () => {
    const utils = await renderFiles();

    await fireEvent.press(utils.getByText('note.md'));
    await waitFor(() => expect(utils.getByText('示例内容')).toBeTruthy());
    expect(api.readWorkspaceText).toHaveBeenCalledWith('note.md');

    await fireEvent.press(utils.getByText('编辑'));
    await fireEvent.changeText(utils.getByDisplayValue('示例内容'), '更新内容');
    await fireEvent.press(utils.getByText('保存更改'));

    await waitFor(() => expect(api.saveWorkspaceText).toHaveBeenCalledWith('note.md', '更新内容', VERSION));
    await waitFor(() => expect(api.listWorkspaceFiles).toHaveBeenCalledTimes(2));
    expect(utils.getByText('更新内容')).toBeTruthy();
  });

  it('搜索防抖后把关键词传给列表 API，并显示过滤后的文件', async () => {
    const utils = await renderFiles();

    await fireEvent.changeText(utils.getByPlaceholderText('搜索工作区文件'), 'report');
    await waitFor(() => expect(api.listWorkspaceFiles).toHaveBeenCalledWith('.', 'report'));
    await waitFor(() => expect(utils.queryByText('note.md')).toBeNull());
    expect(utils.getByText('report.csv')).toBeTruthy();

    await fireEvent.press(utils.getByText('report.csv'));
    await waitFor(() => expect(api.readWorkspaceText).toHaveBeenCalledWith('report.csv'));
  });

  it('上传按钮把所选文件编码传给上传 API，并刷新列表', async () => {
    const utils = await renderFiles();

    await fireEvent.press(utils.getByText('上传'));
    await waitFor(() => expect(api.uploadWorkspaceFile).toHaveBeenCalledWith({
      directory: '.',
      name: 'uploaded.txt',
      base64: 'dGVzdA==',
    }));
    await waitFor(() => expect(api.listWorkspaceFiles).toHaveBeenCalledTimes(2));
    expect(utils.getByText('上传')).toBeTruthy();
  });

  it('删除必须二次确认，确认后才调用删除 API 并刷新列表', async () => {
    const utils = await renderFiles();
    await fireEvent.press(utils.getByText('note.md'));
    await waitFor(() => expect(utils.getByTestId('workspace-delete')).toBeTruthy());

    await fireEvent.press(utils.getByTestId('workspace-delete'));
    await waitFor(() => expect(utils.getByText('确定删除「note.md」吗？此操作不能撤销。')).toBeTruthy());
    expect(api.deleteWorkspaceFile).not.toHaveBeenCalled();

    await fireEvent.press(utils.getByText('取消'));
    expect(api.deleteWorkspaceFile).not.toHaveBeenCalled();
    await fireEvent.press(utils.getByTestId('workspace-delete'));
    await fireEvent.press(utils.getByText('确认删除'));

    await waitFor(() => expect(api.deleteWorkspaceFile).toHaveBeenCalledWith('note.md'));
    await waitFor(() => expect(api.listWorkspaceFiles).toHaveBeenCalledTimes(2));
    expect(utils.queryByTestId('workspace-delete')).toBeNull();
  });

  it('保存遇到版本冲突时保留草稿并锁定保存，不静默覆盖服务器版本', async () => {
    api.saveWorkspaceText.mockRejectedValueOnce(new ApiError('版本冲突', {
      status: 409,
      code: 'workspace_version_conflict',
    }));
    const utils = await renderFiles();
    await fireEvent.press(utils.getByText('note.md'));
    await waitFor(() => expect(utils.getByText('编辑')).toBeTruthy());

    await fireEvent.press(utils.getByText('编辑'));
    await fireEvent.changeText(utils.getByDisplayValue('示例内容'), '不能覆盖的草稿');
    await fireEvent.press(utils.getByText('保存更改'));

    await waitFor(() => expect(utils.getByText('文件已被其他操作修改')).toBeTruthy());
    expect(utils.getByDisplayValue('不能覆盖的草稿')).toBeTruthy();
    expect(utils.getByTestId('workspace-save')).toBeDisabled();
    expect(api.saveWorkspaceText).toHaveBeenCalledWith('note.md', '不能覆盖的草稿', VERSION);
    expect(api.listWorkspaceFiles).toHaveBeenCalledTimes(1);
  });
});
