/// <reference types="jest" />

import React from 'react';
import { Animated, StyleSheet } from 'react-native';
import { fireEvent, render, within } from '@testing-library/react-native';

import { TasksScreen } from '../../app/v9/screens/TasksScreen';
import { WorkspaceFilesScreen } from '../../app/v9/screens/WorkspaceFilesScreen';
import { V9Toast } from '../../app/v9/components/primitives/Toast';
import { V9Provider } from '../../app/v9/V9Provider';

jest.mock('react-native-safe-area-context', () =>
  jest.requireActual('react-native-safe-area-context/jest/mock').default
);

async function renderTasks() {
  return render(
    <V9Provider>
      <TasksScreen />
      <V9Toast />
    </V9Provider>
  );
}

async function renderFiles() {
  return render(
    <V9Provider>
      <WorkspaceFilesScreen />
      <V9Toast />
    </V9Provider>
  );
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.spyOn(Animated, 'timing').mockImplementation(() => ({
    start: (callback?: (result: { finished: boolean }) => void) =>
      callback?.({ finished: true }),
    stop: () => undefined,
    reset: () => undefined,
  }) as ReturnType<typeof Animated.timing>);
});

afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('v9 任务页', () => {
  it('渲染标题、新建按钮、3 张任务卡和 2 个定时开关', async () => {
    const utils = await renderTasks();

    expect(utils.getByText('任务')).toBeTruthy();
    expect(utils.getByTestId('tasks:create')).toBeTruthy();
    expect(utils.getByTestId('tasks:running-task')).toBeTruthy();
    expect(utils.getByTestId('tasks:completed-task')).toBeTruthy();
    expect(utils.getByTestId('tasks:scheduled-task')).toBeTruthy();
    expect(utils.getAllByTestId(/tasks:schedule-row:/)).toHaveLength(2);
    expect(StyleSheet.flatten(utils.getByTestId('tasks:schedule-toggle:morning-brief').props.style).backgroundColor).toBe('#151715');
    expect(StyleSheet.flatten(utils.getByTestId('tasks:schedule-toggle:daily-choices').props.style).backgroundColor).toBe('rgba(16, 40, 68, 0.055)');
  });

  it('定时开关只切样式并显示对应 Toast', async () => {
    const utils = await renderTasks();

    await fireEvent.press(utils.getByTestId('tasks:schedule-toggle:morning-brief'));
    expect(StyleSheet.flatten(utils.getByTestId('tasks:schedule-toggle:morning-brief').props.style).backgroundColor).toBe('rgba(16, 40, 68, 0.055)');
    expect(utils.getByText('定时任务已关闭')).toBeTruthy();

    await fireEvent.press(utils.getByTestId('tasks:schedule-toggle:daily-choices'));
    expect(StyleSheet.flatten(utils.getByTestId('tasks:schedule-toggle:daily-choices').props.style).backgroundColor).toBe('#151715');
    expect(utils.getByText('定时任务已开启')).toBeTruthy();
  });

  it('新建任务显示演示提示', async () => {
    const utils = await renderTasks();

    await fireEvent.press(utils.getByTestId('tasks:create'));
    expect(utils.getByText('已打开添加定时任务入口')).toBeTruthy();
  });

  it('点击运行中任务打开详情', async () => {
    const utils = await renderTasks();

    await fireEvent.press(utils.getByTestId('tasks:running-task'));
    const detail = utils.getByTestId('tasks:task-detail');
    expect(detail).toBeTruthy();
    expect(utils.getByTestId('tasks:scroll', { includeHiddenElements: true }).props.accessibilityElementsHidden).toBe(true);
    expect(within(detail).getByText('审阅界面层级')).toBeTruthy();
    expect(within(detail).getByText('检查文案、功能入口、键盘避让和弹层尺寸。')).toBeTruthy();
    expect(within(detail).getByText('检查输入区')).toBeTruthy();

    await fireEvent.press(utils.getByTestId('tasks:task-stop'));
    expect(utils.queryByTestId('tasks:task-detail')).toBeNull();
    expect(utils.getByText('任务已停止')).toBeTruthy();
  });
});

describe('v9 文件页', () => {
  it('渲染标题、上传按钮和 4 张文件卡', async () => {
    const utils = await renderFiles();

    expect(utils.getByText('文件')).toBeTruthy();
    expect(utils.getByTestId('files:upload')).toBeTruthy();
    expect(utils.getAllByTestId(/files:file-card:/)).toHaveLength(4);
    expect(utils.getByText('UI 打磨清单')).toBeTruthy();
    expect(utils.getByText('设计方向')).toBeTruthy();
    expect(utils.getByText('界面截图')).toBeTruthy();
    expect(utils.getByText('发布记录')).toBeTruthy();
  });

  it('选择文件显示演示提示', async () => {
    const utils = await renderFiles();

    await fireEvent.press(utils.getByTestId('files:file-card:ui-polish-checklist'));
    expect(utils.getByText('已选择 UI 打磨清单')).toBeTruthy();
  });

  it('上传显示演示提示', async () => {
    const utils = await renderFiles();

    await fireEvent.press(utils.getByTestId('files:upload'));
    expect(utils.getByText('已模拟上传入口')).toBeTruthy();
  });
});
