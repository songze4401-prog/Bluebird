import type { V9AgentPolicySource } from '../../app/v9/backend/types';
import type { AgentPolicyConfig } from '../types';
import { apiFetch } from '../api/client';
import { API_PATHS } from '../api/endpoints';
import { isLive } from './live';

function readPolicy(payload: unknown): AgentPolicyConfig {
  const policy = (payload as { policy?: unknown } | null)?.policy;
  if (!policy || typeof policy !== 'object' || Array.isArray(policy)) {
    throw new Error('服务端未返回 Agent 策略');
  }
  const autonomy = (policy as { autonomy?: unknown }).autonomy;
  if (
    !autonomy ||
    typeof autonomy !== 'object' ||
    typeof (autonomy as { autoRunLowRisk?: unknown }).autoRunLowRisk !== 'boolean'
  ) {
    throw new Error('服务端尚未提供自主执行策略字段');
  }
  return policy as AgentPolicyConfig;
}

export function createAgentPolicySource(): V9AgentPolicySource | undefined {
  if (!isLive()) return undefined;

  return {
    async get() {
      const response = await apiFetch(API_PATHS.agentPolicy);
      return readPolicy(await response.json());
    },
    async save(policy) {
      const response = await apiFetch(API_PATHS.agentPolicy, {
        method: 'PUT',
        body: JSON.stringify({ policy }),
      });
      const saved = readPolicy(await response.json());
      if (saved.autonomy.autoRunLowRisk !== policy.autonomy.autoRunLowRisk) {
        throw new Error('服务端未确认自主执行模式已保存');
      }
      return saved;
    },
  };
}
