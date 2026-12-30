/// <reference types="jest" />

import { apiFetch } from '../../lib/api/client';
import { API_PATHS } from '../../lib/api/endpoints';
import { createAgentPolicySource } from '../../lib/adapters/agent-policy';
import type { AgentPolicyConfig } from '../../lib/types';

jest.mock('../../lib/api/client', () => ({ apiFetch: jest.fn() }));
jest.mock('../../lib/adapters/live', () => ({ isLive: () => true }));

const policy = {
  schemaVersion: 1,
  mode: 'bounded_autonomy',
  planning: { generatePlan: false, stagedExecution: false, resultSummary: false },
  tools: { allowedTools: null, maxToolCalls: 12, maxReadOnlyRetries: 0 },
  budgets: { maxRounds: 3, maxTotalMs: 90000, tiers: null },
  autonomy: { autoRunLowRisk: false },
} as AgentPolicyConfig;

function response(payload: unknown) {
  return { json: async () => payload } as Response;
}

describe('Agent policy adapter', () => {
  beforeEach(() => jest.mocked(apiFetch).mockReset());

  it('GET 读取包含 autonomy.autoRunLowRisk 的权威策略', async () => {
    jest.mocked(apiFetch).mockResolvedValueOnce(response({ policy }));
    const source = createAgentPolicySource()!;

    await expect(source.get()).resolves.toEqual(policy);
    expect(apiFetch).toHaveBeenCalledWith(API_PATHS.agentPolicy);
  });

  it('PUT 保存完整策略，并核验服务端回读的新开关值', async () => {
    const enabledPolicy = { ...policy, autonomy: { autoRunLowRisk: true } };
    jest.mocked(apiFetch).mockResolvedValueOnce(response({ policy: enabledPolicy }));
    const source = createAgentPolicySource()!;

    await expect(source.save(enabledPolicy)).resolves.toEqual(enabledPolicy);
    expect(apiFetch).toHaveBeenCalledWith(API_PATHS.agentPolicy, {
      method: 'PUT',
      body: JSON.stringify({ policy: enabledPolicy }),
    });
  });

  it('旧服务端缺少 autonomy 字段时拒绝读写，避免显示伪持久化', async () => {
    const { autonomy: _ignored, ...legacyPolicy } = policy;
    jest.mocked(apiFetch).mockResolvedValueOnce(response({ policy: legacyPolicy }));
    const source = createAgentPolicySource()!;

    await expect(source.get()).rejects.toThrow('服务端尚未提供自主执行策略字段');
  });
});
