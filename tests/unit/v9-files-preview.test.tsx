/// <reference types="jest" />

import React from 'react';
import { Animated } from 'react-native';
import { fireEvent, render, waitFor } from '@testing-library/react-native';

import type { V9FileSource } from '../../app/v9/backend/types';
import { V9Toast } from '../../app/v9/components/primitives/Toast';
import { WorkspaceFilesScreen } from '../../app/v9/screens/WorkspaceFilesScreen';
import { V9Provider } from '../../app/v9/V9Provider';

jest.mock('react-native-safe-area-context', () =>
  jest.requireActual('react-native-safe-area-context/jest/mock').default
);

const mockPickDocument = jest.fn();
jest.mock('expo-document-picker', () => ({
  getDocumentAsync: (...args: unknown[]) => mockPickDocument(...args),
}));

const LIVE_FILES = [
  { id: 'notes.md', title: 'notes.md', type: 'MD' as const, size: '12 B', date: '12 月 3 日' },
  { id: 'pic.png', title: 'pic.png', type: 'PNG' as const, size: '1 KB', date: '12 月 3 日' },
];

function makeSource(overrides: Partial<V9FileSource> = {}): V9FileSource {
  return {
    list: jest.fn().mockResolvedValue(LIVE_FILES),
    read: jest.fn().mockResolvedValue({ content: '# 标题\n正文', version: 'v1', editable: true }),
    ...overrides,
  };
}

async function renderFiles(source?: V9FileSource) {
  return render(
    <V9Provider>
      <WorkspaceFilesScreen fileSource={source} />
      <V9Toast />
    </V9Provider>
  );
}

beforeEach(() => {
  jest.spyOn(Animated, 'timing').mockImplementation(() => ({
    start: (callback?: (result: { finished: boolean }) => void) =>
      callback?.({ finished: true }),
    stop: () => undefined,
    reset: () => undefined,
  }) as ReturnType<typeof Animated.timing>);
});

afterEach(() => {
  jest.restoreAllMocks();
  mockPickDocument.mockReset();
});

describe('v9 文件查看与编辑', () => {
  it('点文件读取真实内容并显示 Markdown 预览', async () => {
    const read = jest.fn().mockResolvedValue({ content: '# 标题\n正文', version: 'v1', editable: true });
    const utils = await renderFiles(makeSource({ read }));
    await waitFor(() => expect(utils.getByTestId('files:file-card:notes.md')).toBeTruthy());

    await fireEvent.press(utils.getByTestId('files:file-card:notes.md'));

    await waitFor(() => expect(read).toHaveBeenCalledWith('notes.md'));
    await waitFor(() => expect(utils.getByTestId('files:preview')).toBeTruthy());
    expect(utils.getByTestId('files:preview-markdown')).toBeTruthy();
    expect(utils.getByText('标题')).toBeTruthy();
  });

  it('关闭按钮能关掉预览', async () => {
    const utils = await renderFiles(makeSource());
    await waitFor(() => expect(utils.getByTestId('files:file-card:notes.md')).toBeTruthy());

    await fireEvent.press(utils.getByTestId('files:file-card:notes.md'));
    await waitFor(() => expect(utils.getByTestId('files:preview')).toBeTruthy());
    await fireEvent.press(utils.getByTestId('files:preview-close'));

    await waitFor(() => expect(utils.queryByTestId('files:preview')).toBeNull());
  });

  it('读取失败给明确提示，不弹空预览', async () => {
    const utils = await renderFiles(makeSource({ read: jest.fn().mockRejectedValue(new Error('boom')) }));
    await waitFor(() => expect(utils.getByTestId('files:file-card:notes.md')).toBeTruthy());

    await fireEvent.press(utils.getByTestId('files:file-card:notes.md'));

    await waitFor(() => expect(utils.getByText('文件读取失败')).toBeTruthy());
    expect(utils.queryByTestId('files:preview')).toBeNull();
  });

  it('未注入 read 时保持原来的演示提示', async () => {
    const utils = await renderFiles({ list: jest.fn().mockResolvedValue(LIVE_FILES) });
    await waitFor(() => expect(utils.getByTestId('files:file-card:notes.md')).toBeTruthy());

    await fireEvent.press(utils.getByTestId('files:file-card:notes.md'));

    expect(utils.getByText('已选择 notes.md')).toBeTruthy();
    expect(utils.queryByTestId('files:preview')).toBeNull();
  });

  it('编辑后保存带上版本号', async () => {
    const save = jest.fn().mockResolvedValue('v2');
    const utils = await renderFiles(makeSource({ save }));
    await waitFor(() => expect(utils.getByTestId('files:file-card:notes.md')).toBeTruthy());
    await fireEvent.press(utils.getByTestId('files:file-card:notes.md'));
    await waitFor(() => expect(utils.getByTestId('files:preview-edit')).toBeTruthy());

    await fireEvent.press(utils.getByTestId('files:preview-edit'));
    await fireEvent.changeText(utils.getByTestId('files:preview-input'), '新内容');
    await fireEvent.press(utils.getByTestId('files:preview-save'));

    await waitFor(() => expect(save).toHaveBeenCalledWith('notes.md', '新内容', 'v1'));
    expect(utils.getByText('文件已保存')).toBeTruthy();
  });

  it('删除需要二次确认，确认后才调接口', async () => {
    const remove = jest.fn().mockResolvedValue(undefined);
    const utils = await renderFiles(makeSource({ remove }));
    await waitFor(() => expect(utils.getByTestId('files:file-card:notes.md')).toBeTruthy());
    await fireEvent.press(utils.getByTestId('files:file-card:notes.md'));
    await waitFor(() => expect(utils.getByTestId('files:preview-delete')).toBeTruthy());

    await fireEvent.press(utils.getByTestId('files:preview-delete'));
    expect(utils.getByTestId('files:preview-confirm-delete')).toBeTruthy();
    expect(remove).not.toHaveBeenCalled();

    await fireEvent.press(utils.getByTestId('files:preview-delete-confirm'));
    await waitFor(() => expect(remove).toHaveBeenCalledWith('notes.md'));
    await waitFor(() => expect(utils.queryByTestId('files:preview')).toBeNull());
  });

  it('图片文件走打开/下载而不是文本读取', async () => {
    const read = jest.fn();
    const open = jest.fn().mockResolvedValue(undefined);
    const utils = await renderFiles(makeSource({ read, open }));
    await waitFor(() => expect(utils.getByTestId('files:file-card:pic.png')).toBeTruthy());

    await fireEvent.press(utils.getByTestId('files:file-card:pic.png'));

    await waitFor(() => expect(open).toHaveBeenCalledWith('pic.png', 'pic.png'));
    expect(read).not.toHaveBeenCalled();
  });

  it('上传把选中的文件交给数据源', async () => {
    const upload = jest.fn().mockResolvedValue(undefined);
    mockPickDocument.mockResolvedValue({
      canceled: false,
      assets: [{ name: 'new.txt', uri: 'file:///new.txt', size: 12, base64: 'aGVsbG8=' }],
    });
    const utils = await renderFiles(makeSource({ upload }));

    await fireEvent.press(utils.getByTestId('files:upload'));

    await waitFor(() => expect(upload).toHaveBeenCalledWith('new.txt', 'aGVsbG8='));
    expect(utils.getByText('已上传：new.txt')).toBeTruthy();
  });

  it('真实列表返回前不闪 mock 卡片', async () => {
    let resolveList: (value: typeof LIVE_FILES) => void = () => undefined;
    const list = jest.fn(() => new Promise<typeof LIVE_FILES>((resolve) => {
      resolveList = resolve;
    }));
    const utils = await renderFiles({ list });

    // 首帧：真实数据还没回来，不能先闪出冻结的 mock 文件。
    expect(utils.getByTestId('files:loading')).toBeTruthy();
    expect(utils.queryByTestId('files:file-card:ui-polish-checklist')).toBeNull();
    expect(utils.queryByTestId('files:file-card:notes.md')).toBeNull();

    resolveList(LIVE_FILES);
    await waitFor(() => expect(utils.getByTestId('files:file-card:notes.md')).toBeTruthy());
    expect(utils.queryByTestId('files:file-card:ui-polish-checklist')).toBeNull();
  });

  it('真实列表为空时显示空态而不是 mock', async () => {
    const utils = await renderFiles(makeSource({
      list: jest.fn().mockResolvedValue([]),
    }));

    await waitFor(() => expect(utils.getByTestId('files:empty')).toBeTruthy());
    expect(utils.queryByTestId('files:file-card:ui-polish-checklist')).toBeNull();
  });
});
