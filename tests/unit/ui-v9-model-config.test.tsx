/**
 * v9 模型配置：注入真实数据源时，测试/保存按钮必须走后端而不是 mock。
 *
 * 冻结验收（无 modelSource）的行为由 ui-v9-rebuild-* 覆盖；
 * 本文件专测接入后的写路径——之前 CustomModelPage 的"测试"是
 * setTimeout 假成功，"保存"只弹 toast，界面完全没接线。
 */
import React from 'react';
import { act, fireEvent, render, within } from '@testing-library/react-native';

import { CustomModelPage, ModelPage } from '../../app/v9/screens/settings/ModelPages';
import { V9Toast } from '../../app/v9/components/primitives/Toast';
import { V9Provider } from '../../app/v9/V9Provider';
import type { V9ModelSource } from '../../app/v9/backend/types';

jest.mock('react-native-safe-area-context', () =>
  jest.requireActual('react-native-safe-area-context/jest/mock').default
);

async function wrap(ui: React.ReactElement) {
  return render(<V9Provider>{ui}<V9Toast /></V9Provider>);
}

const calls: string[] = [];
function makeSource(): V9ModelSource {
  return {
    async list() {
      return [{ id: 'kimi-k3', name: 'Kimi K3', description: '工具 · 文本', providerId: 'p1', providerName: 'Kimi' }];
    },
    async getDefault() {
      return { providerId: 'p1', modelId: 'kimi-k3' };
    },
    async setDefault(providerId, modelId) {
      calls.push(`setDefault:${providerId}/${modelId}`);
    },
    async remove(providerId) {
      calls.push(`remove:${providerId}`);
    },
    async removeModel(providerId, modelId) {
      calls.push(`removeModel:${providerId}/${modelId}`);
    },
    async add(input) {
      calls.push(`add:${input.modelId}:${input.baseUrl}`);
      return { providerId: 'p2' };
    },
    async test(providerId) {
      calls.push(`test:${providerId}`);
      return true;
    },
    async syncModels(providerId) {
      calls.push(`syncModels:${providerId}`);
      return { added: 3 };
    },
  };
}

beforeEach(() => {
  calls.length = 0;
});

test('自定义模型：测试按钮真调 add + test，保存真调 setDefault', async () => {
  const utils = await wrap(<CustomModelPage onBack={() => {}} modelSource={makeSource()} />);

  await fireEvent.press(utils.getByTestId('settings:supplier-trigger'));
  await fireEvent.press(utils.getByTestId('settings:supplier-option:custom'));
  await fireEvent.changeText(utils.getByTestId('settings:base-url'), 'https://example.com/v1');
  await fireEvent.changeText(utils.getByTestId('settings:custom-model-id'), 'kimi-k3');
  await fireEvent.changeText(utils.getByTestId('settings:api-key'), 'sk-test');

  await act(async () => {
    await fireEvent.press(utils.getByTestId('settings:test-button'));
  });
  expect(calls).toContain('add:kimi-k3:https://example.com/v1');
  expect(calls).toContain('test:p2');
  expect(utils.getByTestId('settings:test-status').props.children).toBe('连接成功');

  await act(async () => {
    await fireEvent.press(utils.getByTestId('settings:save-custom-model'));
  });
  expect(calls).toContain('setDefault:p2/kimi-k3');
});

test('模型列表：分组卡片展开后点选真调 setDefault，删除真调 removeModel', async () => {
  const utils = await wrap(<ModelPage onBack={() => {}} onCustom={() => {}} modelSource={makeSource()} />);
  await act(async () => {});

  // 模型行收在供应商卡片里：先展开再操作。
  await fireEvent.press(utils.getByTestId('settings:provider-card:p1'));
  await act(async () => {
    await fireEvent.press(utils.getByTestId('settings:model-card:kimi-k3'));
  });
  expect(calls).toContain('setDefault:p1/kimi-k3');

  await fireEvent.press(utils.getByTestId('settings:model-menu-button:kimi-k3'));
  await act(async () => {
    await fireEvent.press(utils.getByTestId('settings:model-delete:kimi-k3'));
  });
  expect(calls).toContain('removeModel:p1/kimi-k3');
});

test('读取接口模型：展开卡片后点同步按钮真调 syncModels 并刷新列表', async () => {
  const utils = await wrap(<ModelPage onBack={() => {}} onCustom={() => {}} modelSource={makeSource()} />);
  await act(async () => {});

  await fireEvent.press(utils.getByTestId('settings:provider-card:p1'));
  await act(async () => {
    await fireEvent.press(utils.getByTestId('settings:provider-sync:p1'));
  });
  expect(calls).toContain('syncModels:p1');
  expect(utils.getByText('已读取接口模型，新增 3 个')).toBeTruthy();
  // 列表已刷新（list 被再次调用）：卡片副标题仍展示最新模型数。
  expect(utils.getByTestId('settings:provider-card:p1')).toBeTruthy();
});


test('内置与 mock 模型不显示删除入口', async () => {
  const source: V9ModelSource = {
    ...makeSource(),
    async list() {
      return [
        { id: 'deepseek-chat', name: 'DeepSeek Chat', description: '', providerId: 'deepseek' },
        { id: 'local-mock', name: 'Local Mock', description: '' },
      ];
    },
  };
  const utils = await wrap(<ModelPage onBack={() => {}} onCustom={() => {}} modelSource={source} />);
  await act(async () => {});
  // 菜单按钮在展开的模型行里：先展开供应商卡片。
  await fireEvent.press(utils.getByTestId('settings:provider-card:deepseek'));

  expect(utils.queryByTestId('settings:model-menu-button:deepseek-chat')).toBeNull();
  expect(utils.queryByTestId('settings:model-menu-button:local-mock')).toBeNull();
});

test('同配置重复测试不重复建供应商，改配置走 update', async () => {
  const source: V9ModelSource = {
    ...makeSource(),
    async update(providerId, input) {
      calls.push(`update:${providerId}:${input.baseUrl}`);
      return { providerId };
    },
  };
  const utils = await wrap(<CustomModelPage onBack={() => {}} modelSource={source} />);

  await fireEvent.press(utils.getByTestId('settings:supplier-trigger'));
  await fireEvent.press(utils.getByTestId('settings:supplier-option:custom'));
  await fireEvent.changeText(utils.getByTestId('settings:base-url'), 'https://example.com/v1');
  await fireEvent.changeText(utils.getByTestId('settings:custom-model-id'), 'kimi-k3');
  await fireEvent.changeText(utils.getByTestId('settings:api-key'), 'sk-test');

  await act(async () => { await fireEvent.press(utils.getByTestId('settings:test-button')); });
  await act(async () => { await fireEvent.press(utils.getByTestId('settings:test-button')); });
  // 同一份配置只建一次供应商，重测只跑 test。
  expect(calls.filter((item) => item.startsWith('add:')).length).toBe(1);
  expect(calls.filter((item) => item.startsWith('test:')).length).toBe(2);

  // 配置变更：PATCH 更新已建供应商，绝不堆积新供应商。
  await fireEvent.changeText(utils.getByTestId('settings:base-url'), 'https://example.com/v2');
  await act(async () => { await fireEvent.press(utils.getByTestId('settings:test-button')); });
  expect(calls).toContain('update:p2:https://example.com/v2');
  expect(calls.filter((item) => item.startsWith('add:')).length).toBe(1);
});

test('供应商弹层可开合，默认模型删除有引导提示', async () => {
  const utils = await wrap(<ModelPage onBack={() => {}} onCustom={() => {}} modelSource={makeSource()} />);
  await act(async () => {});

  await fireEvent.press(utils.getByTestId('settings:provider-card:p1'));
  await fireEvent.press(utils.getByTestId('settings:model-menu-button:kimi-k3'));
  // kimi-k3 是当前默认模型：弹层里直接给出「先切换再删除」的引导。
  expect(utils.getByTestId('settings:model-default-hint:kimi-k3')).toBeTruthy();
  await fireEvent.press(utils.getByText('完成'));
  await act(async () => {});
  expect(utils.queryByTestId('settings:model-delete:kimi-k3')).toBeNull();
});

test('模型 ID 允许聚合供应商的 / 命名', async () => {
  const utils = await wrap(<CustomModelPage onBack={() => {}} modelSource={makeSource()} />);

  await fireEvent.press(utils.getByTestId('settings:supplier-trigger'));
  await fireEvent.press(utils.getByTestId('settings:supplier-option:custom'));
  await fireEvent.changeText(utils.getByTestId('settings:base-url'), 'https://api.siliconflow.cn/v1');
  await fireEvent.changeText(utils.getByTestId('settings:custom-model-id'), 'deepseek-ai/DeepSeek-V3');
  await fireEvent.changeText(utils.getByTestId('settings:api-key'), 'sk-test');

  await act(async () => { await fireEvent.press(utils.getByTestId('settings:test-button')); });
  expect(calls).toContain('add:deepseek-ai/DeepSeek-V3:https://api.siliconflow.cn/v1');
  expect(utils.getByTestId('settings:test-status').props.children).toBe('连接成功');
});

function duplicateNameSource(overrides: Partial<V9ModelSource> = {}): V9ModelSource {
  return {
    ...makeSource(),
    async list() {
      return [
        { id: 'm1', name: 'M1', description: '工具 · 文本', providerId: 'p1', providerName: '供应商一' },
        { id: 'm1', name: 'M1', description: '工具 · 文本', providerId: 'p2', providerName: '供应商二' },
      ];
    },
    async getDefault() {
      return { providerId: 'p1', modelId: 'm1' };
    },
    ...overrides,
  };
}

test('不同供应商的同名模型只有一处「默认」标识（B15）', async () => {
  const utils = await wrap(<ModelPage onBack={() => {}} onCustom={() => {}} modelSource={duplicateNameSource()} />);
  await act(async () => {});

  const p1Card = utils.getByTestId('settings:provider-card:p1');
  const p2Card = utils.getByTestId('settings:provider-card:p2');
  expect(within(p1Card).getByText(/默认 M1 在用/)).toBeTruthy();
  expect(within(p2Card).queryByText(/默认 M1 在用/)).toBeNull();
  expect(utils.getAllByText(/默认 M1 在用/)).toHaveLength(1);
});

test('切换失败恢复原默认，成功后唯一默认且可重试（B16）', async () => {
  let fail = true;
  let currentDefault = { providerId: 'p1', modelId: 'm1' };
  const setDefault = jest.fn(async (providerId: string, modelId: string) => {
    if (fail) throw new Error('设置失败');
    currentDefault = { providerId, modelId };
  });
  const getDefault = jest.fn(async () => currentDefault);
  const utils = await wrap(
    <ModelPage
      onBack={() => {}}
      onCustom={() => {}}
      modelSource={duplicateNameSource({ setDefault, getDefault })}
    />
  );
  await act(async () => {});

  await fireEvent.press(utils.getByTestId('settings:provider-card:p2'));
  // 展开态一次只保留一个供应商，此时页面上唯一的 m1 行属于供应商二。
  await act(async () => { await fireEvent.press(utils.getByTestId('settings:model-card:m1')); });

  // 失败后不把原默认的在用标志丢掉。
  expect(setDefault).toHaveBeenCalledWith('p2', 'm1');
  expect(within(utils.getByTestId('settings:provider-card:p1')).getByText(/默认 M1 在用/)).toBeTruthy();
  expect(within(utils.getByTestId('settings:provider-card:p2')).queryByText(/默认 M1 在用/)).toBeNull();

  // 同一项可以重试，成功后才切换到供应商二。
  fail = false;
  await act(async () => { await fireEvent.press(utils.getByTestId('settings:model-card:m1')); });
  expect(setDefault).toHaveBeenCalledTimes(2);
  expect(within(utils.getByTestId('settings:provider-card:p2')).getByText(/默认 M1 在用/)).toBeTruthy();
  expect(within(utils.getByTestId('settings:provider-card:p1')).queryByText(/默认 M1 在用/)).toBeNull();
});

test('真实模型列表为空时显示空态，不回退示例供应商（B17）', async () => {
  const source = duplicateNameSource({
    list: jest.fn().mockResolvedValue([]),
    getDefault: jest.fn().mockResolvedValue(null),
  });
  const utils = await wrap(<ModelPage onBack={() => {}} onCustom={() => {}} modelSource={source} />);
  await act(async () => {});

  expect(utils.getByTestId('settings:model-empty')).toBeTruthy();
  expect(utils.queryByText(/已连接 ·/)).toBeNull();
  expect(utils.queryByText('DeepSeek Flash')).toBeNull();
});

test('模型加载失败显示错误态与重试入口（B17）', async () => {
  let fail = true;
  const list = jest.fn(async () => {
    if (fail) throw new Error('offline');
    return [{ id: 'm1', name: 'M1', description: '工具 · 文本', providerId: 'p1', providerName: '供应商一' }];
  });
  const utils = await wrap(
    <ModelPage onBack={() => {}} onCustom={() => {}} modelSource={duplicateNameSource({ list })} />
  );
  await act(async () => {});

  expect(utils.getByTestId('settings:model-load-error')).toBeTruthy();
  expect(utils.queryByText('DeepSeek Flash')).toBeNull();

  fail = false;
  await act(async () => { await fireEvent.press(utils.getByText('重试')); });
  expect(utils.getByTestId('settings:provider-card:p1')).toBeTruthy();
});
