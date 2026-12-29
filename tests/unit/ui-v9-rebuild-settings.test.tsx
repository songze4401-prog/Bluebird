/// <reference types="jest" />

import React from 'react';
import { Animated } from 'react-native';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';

import { SettingsScreen } from '../../app/v9/screens/settings/SettingsScreen';
import { ModelPage } from '../../app/v9/screens/settings/ModelPages';
import type { V9ModelSource } from '../../app/v9/backend/types';
import type { V9Model } from '../../app/v9/data/settings-mock';
import { V9Toast } from '../../app/v9/components/primitives/Toast';
import { V9Provider } from '../../app/v9/V9Provider';

jest.mock('react-native-safe-area-context', () =>
  jest.requireActual('react-native-safe-area-context/jest/mock').default
);

async function renderSettings() {
  return render(
    <V9Provider>
      <SettingsScreen />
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

describe('v9 设置主页面', () => {
  it('渲染资料行、4 个分组和 6 个强调色', async () => {
    const utils = await renderSettings();

    expect(utils.getByTestId('settings:profile-row')).toBeTruthy();
    expect(utils.getByTestId('settings:group-accounts')).toBeTruthy();
    expect(utils.getByTestId('settings:group-model')).toBeTruthy();
    expect(utils.getByTestId('settings:group-appearance')).toBeTruthy();
    expect(utils.getByTestId('settings:group-personal')).toBeTruthy();
    expect(utils.getAllByTestId(/settings:accent-swatch:/)).toHaveLength(6);
  });

  it.each([
    ['account', 'settings:account'],
    ['devices', 'settings:devices'],
    ['model', 'settings:model'],
    ['memory', 'settings:memory'],
    ['system', 'settings:monitoring'],
    ['skills', 'settings:skills'],
    ['connections', 'settings:connections'],
    ['profile', 'settings:profile'],
    ['language', 'settings:language'],
    ['font-size', 'settings:font'],
    ['about', 'settings:about'],
  ])('入口 %s 打开对应子页', async (section, rowTestId) => {
    const utils = await renderSettings();
    await fireEvent.press(utils.getByTestId(rowTestId));
    expect(utils.getByTestId(`settings:${section}:screen`)).toBeTruthy();
  });

  it('资料行打开头像页', async () => {
    const utils = await renderSettings();
    await fireEvent.press(utils.getByTestId('settings:profile-row'));
    expect(utils.getByTestId('settings:avatar:screen')).toBeTruthy();
  });

  it('模型页进入自定义模型页', async () => {
    const utils = await renderSettings();
    await fireEvent.press(utils.getByTestId('settings:model'));
    await fireEvent.press(utils.getByTestId('settings:custom-model-card'));
    expect(utils.getByTestId('settings:custom-model:screen')).toBeTruthy();
  });

  it('连接页进入 GitHub 详情页', async () => {
    const utils = await renderSettings();
    await fireEvent.press(utils.getByTestId('settings:connections'));
    await fireEvent.press(utils.getByTestId('settings:connections:row:github'));
    expect(utils.getByTestId('settings:connection-github:screen')).toBeTruthy();
  });

  it.each([
    ['github', 'github'],
    ['qqmail', 'qq-mail'],
    ['gmail', 'gmail'],
    ['system-calendar', 'calendar'],
    ['system-messages', 'messages'],
    ['system-location', 'location'],
    ['system-contacts', 'contacts'],
    ['system-files', 'files'],
  ])('连接 %s 打开详情页', async (connectionId, screenId) => {
    const utils = await renderSettings();
    await fireEvent.press(utils.getByTestId('settings:connections'));
    await fireEvent.press(utils.getByTestId(`settings:connections:row:${connectionId}`));
    expect(utils.getByTestId(`settings:connection-${screenId}:screen`)).toBeTruthy();
  });

  it('自定义模型按供应商门控并在 800ms 后固定测试成功', async () => {
    const utils = await renderSettings();
    await fireEvent.press(utils.getByTestId('settings:model'));
    await fireEvent.press(utils.getByTestId('settings:custom-model-card'));
    // 产品收敛后没有预设供应商占位：接口固定 OpenAI 兼容，地址/模型 ID 直接可填。
    expect(utils.getByTestId('settings:base-url')).toBeTruthy();
    expect(utils.getByTestId('settings:custom-model-id')).toBeTruthy();

    await fireEvent.press(utils.getByTestId('settings:test-button'));
    expect(utils.getByText('请先完整填写模型配置')).toBeTruthy();

    await fireEvent.changeText(utils.getByTestId('settings:base-url'), 'https://api.example.com/v1');
    await fireEvent.changeText(utils.getByTestId('settings:custom-model-id'), 'deepseek-chat');
    await fireEvent.changeText(utils.getByTestId('settings:api-key'), 'sk-test');
    await fireEvent.press(utils.getByTestId('settings:test-button'));
    expect(utils.getByTestId('settings:test-status').props.children).toBe('测试中…');
    await act(async () => jest.advanceTimersByTime(800));
    expect(utils.getByTestId('settings:test-status').props.children).toBe('连接成功');
  });

  it('模型卡可删除并显示空态', async () => {
    const utils = await renderSettings();
    await fireEvent.press(utils.getByTestId('settings:model'));
    // 分组卡片：模型行收在供应商卡片里，先展开再删。
    await fireEvent.press(utils.getByTestId('settings:provider-card:deepseek'));
    await fireEvent.press(utils.getByTestId('settings:model-menu-button:deepseek-flash'));
    await fireEvent.press(utils.getByTestId('settings:model-delete:deepseek-flash'));
    await fireEvent.press(utils.getByTestId('settings:model-menu-button:deepseek-v4-pro'));
    await fireEvent.press(utils.getByTestId('settings:model-delete:deepseek-v4-pro'));
    expect(utils.getByTestId('settings:model-empty')).toBeTruthy();
  });

  it('记忆页四页签、9 条记忆、筛选空态和详情可用', async () => {
    const utils = await renderSettings();
    await fireEvent.press(utils.getByTestId('settings:memory'));
    expect(utils.getByTestId('settings:memory:overview-stats')).toBeTruthy();
    await fireEvent.press(utils.getByTestId('settings:memory:tabs:manage'));
    expect(utils.getAllByTestId(/settings:memory:row:/)).toHaveLength(9);
    await fireEvent.changeText(utils.getByTestId('settings:memory:search'), '不存在的记忆');
    expect(utils.getByTestId('settings:memory:empty')).toBeTruthy();
    await fireEvent.changeText(utils.getByTestId('settings:memory:search'), '');
    await fireEvent.press(utils.getByTestId('settings:memory:row:mem-pref-1'));
    expect(utils.getByTestId('settings:memory:detail')).toBeTruthy();
  });

  it('系统页保留 8 指标卡、3 调用链、3 告警和 6 存储行', async () => {
    const utils = await renderSettings();
    await fireEvent.press(utils.getByTestId('settings:monitoring'));
    expect(utils.getAllByTestId(/settings:system:metric:/)).toHaveLength(8);
    expect(utils.getAllByTestId(/settings:system:trace:/)).toHaveLength(3);
    expect(utils.getAllByTestId(/settings:system:alert:/)).toHaveLength(3);
    expect(utils.getAllByTestId(/settings:system:storage:/)).toHaveLength(6);
    await fireEvent.press(utils.getByTestId('settings:system:trace:tr_8f2a91c4'));
    expect(utils.getByTestId('settings:system:trace-detail')).toBeTruthy();
  });

  it('保存编辑后返回设置主页', async () => {
    const utils = await renderSettings();
    await fireEvent.press(utils.getByTestId('settings:profile'));
    await fireEvent.press(utils.getByTestId('settings:profile:save'));
    expect(utils.getByTestId('settings:main-screen')).toBeTruthy();
  });
});

describe('v9 模型视觉能力开关', () => {
  it('手动切换视觉输入会保存来源并在重载后保持', async () => {
    let models: V9Model[] = [{
      id: 'custom-image-model',
      name: '自定义图像模型',
      description: 'OpenAI 兼容',
      providerId: 'custom-provider',
      providerName: '自定义供应商',
      capabilities: { vision: false, tools: false, reasoning: false },
    }];
    const source = {
      list: jest.fn(async () => models),
      getDefault: jest.fn(async () => ({ providerId: 'custom-provider', modelId: 'custom-image-model' })),
      update: jest.fn(async (_providerId: string, input: { models?: V9Model[] }) => {
        models = (input.models ?? []).map((model) => ({
          ...(models.find((existing) => existing.id === model.id) ?? {}),
          ...model,
          description: 'OpenAI 兼容',
          providerId: 'custom-provider',
          providerName: '自定义供应商',
        }));
        return { providerId: 'custom-provider' };
      }),
    } as unknown as V9ModelSource;
    const utils = await render(
      <V9Provider>
        <ModelPage onBack={() => undefined} onCustom={() => undefined} modelSource={source} />
      </V9Provider>
    );

    await waitFor(() => expect(utils.getByTestId('settings:provider-card:custom-provider')).toBeTruthy());
    await fireEvent.press(utils.getByTestId('settings:provider-card:custom-provider'));
    await fireEvent.press(utils.getByTestId('settings:model-menu-button:custom-image-model'));
    expect(utils.getByTestId('settings:model-vision-row:custom-image-model')).toBeTruthy();
    await fireEvent.press(utils.getByTestId('settings:model-vision:custom-image-model'));

    await waitFor(() => expect(source.update).toHaveBeenCalledTimes(1));
    const submitted = (source.update as jest.Mock).mock.calls[0][1];
    expect(submitted.models).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'custom-image-model',
        capabilities: expect.objectContaining({ vision: true }),
        visionCapabilitySource: 'manual',
      }),
    ]));
    await waitFor(() => expect(models[0]).toMatchObject({
      capabilities: { vision: true, tools: false, reasoning: false },
      visionCapabilitySource: 'manual',
    }));

    await fireEvent.press(utils.getByTestId('settings:model-tools:custom-image-model'));
    await waitFor(() => expect(source.update).toHaveBeenCalledTimes(2));
    const toolsSubmitted = (source.update as jest.Mock).mock.calls[1][1];
    expect(toolsSubmitted.models).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: 'custom-image-model',
        capabilities: expect.objectContaining({ tools: true }),
        toolsCapabilitySource: 'manual',
      }),
    ]));
    await waitFor(() => expect(models[0]).toMatchObject({
      capabilities: { vision: true, tools: true, reasoning: false },
      toolsCapabilitySource: 'manual',
    }));
  });
});
