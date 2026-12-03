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

const LIVE_FILES = [
  { id: 'notes.md', title: 'notes.md', type: 'MD' as const, size: '12 B', date: '12 月 3 日' },
];

function makeSource(read?: jest.Mock): V9FileSource {
  return {
    list: jest.fn().mockResolvedValue(LIVE_FILES),
    ...(read ? { read } : {}),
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
});

describe('v9 文件预览', () => {
  it('点文件读取真实内容并显示预览', async () => {
    const read = jest.fn().mockResolvedValue('文件正文内容');
    const utils = await renderFiles(makeSource(read));
    await waitFor(() => expect(utils.getByTestId('files:file-card:notes.md')).toBeTruthy());

    await fireEvent.press(utils.getByTestId('files:file-card:notes.md'));

    await waitFor(() => expect(read).toHaveBeenCalledWith('notes.md'));
    await waitFor(() => expect(utils.getByTestId('files:preview')).toBeTruthy());
    expect(utils.getByText('文件正文内容')).toBeTruthy();
  });

  it('关闭按钮能关掉预览', async () => {
    const read = jest.fn().mockResolvedValue('内容');
    const utils = await renderFiles(makeSource(read));
    await waitFor(() => expect(utils.getByTestId('files:file-card:notes.md')).toBeTruthy());

    await fireEvent.press(utils.getByTestId('files:file-card:notes.md'));
    await waitFor(() => expect(utils.getByTestId('files:preview')).toBeTruthy());
    await fireEvent.press(utils.getByTestId('files:preview-close'));

    await waitFor(() => expect(utils.queryByTestId('files:preview')).toBeNull());
  });

  it('读取失败给明确提示，不弹空预览', async () => {
    const read = jest.fn().mockRejectedValue(new Error('boom'));
    const utils = await renderFiles(makeSource(read));
    await waitFor(() => expect(utils.getByTestId('files:file-card:notes.md')).toBeTruthy());

    await fireEvent.press(utils.getByTestId('files:file-card:notes.md'));

    await waitFor(() => expect(utils.getByText('文件读取失败')).toBeTruthy());
    expect(utils.queryByTestId('files:preview')).toBeNull();
  });

  it('未注入 read 时保持原来的演示提示', async () => {
    const utils = await renderFiles(makeSource());
    await waitFor(() => expect(utils.getByTestId('files:file-card:notes.md')).toBeTruthy());

    await fireEvent.press(utils.getByTestId('files:file-card:notes.md'));

    expect(utils.getByText('已选择 notes.md')).toBeTruthy();
    expect(utils.queryByTestId('files:preview')).toBeNull();
  });
});
