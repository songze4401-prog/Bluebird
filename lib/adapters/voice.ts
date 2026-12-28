/**
 * 语音数据源：设置页语音分区 + 聊天语音气泡。
 *
 * 注意 `audioSource`：`/voice/audio` 与聊天接口一样受全局 Bearer 鉴权，
 * 原生播放器不会自动带 token，必须把 Authorization 放进音频源，否则静默 401。
 */
import type { V9VoiceConfig, V9VoiceResult, V9VoiceSource } from '../../app/v9/backend/types';
import { apiFetch } from '../api/client';
import { getApiBaseUrl, getApiToken } from '../api/runtime-config';

import { isLive } from './live';

export function createVoiceSource(): V9VoiceSource | undefined {
  if (!isLive()) return undefined;

  async function request(path: string, init?: { method?: string; body?: string }) {
    const response = await apiFetch(path, init);
    const payload = await response.json();
    if (!response.ok) throw new Error(payload?.error || '语音服务请求失败');
    return payload;
  }

  return {
    async loadConfig() {
      const payload = await request('/voice/config');
      return payload.config as V9VoiceConfig;
    },
    async saveConfig(patch) {
      const payload = await request('/voice/config', {
        method: 'PUT',
        body: JSON.stringify(patch),
      });
      return payload.config as V9VoiceConfig;
    },
    async addProfile(input) {
      const payload = await request('/voice/profiles', {
        method: 'POST',
        body: JSON.stringify(input),
      });
      return payload.config as V9VoiceConfig;
    },
    async updateProfile(id, patch) {
      const payload = await request(`/voice/profiles/${encodeURIComponent(id)}`, {
        method: 'PUT',
        body: JSON.stringify(patch),
      });
      return payload.config as V9VoiceConfig;
    },
    async removeProfile(id) {
      const payload = await request(`/voice/profiles/${encodeURIComponent(id)}`, {
        method: 'DELETE',
      });
      return payload.config as V9VoiceConfig;
    },
    async synthesize(text) {
      return (await request('/voice/tts', {
        method: 'POST',
        body: JSON.stringify({ text }),
      })) as V9VoiceResult;
    },
    async test(text, profileId) {
      return (await request('/voice/test', {
        method: 'POST',
        body: JSON.stringify({
          ...(text ? { text } : {}),
          ...(profileId ? { profileId } : {}),
        }),
      })) as V9VoiceResult;
    },
    async connect() {
      return (await request('/voice/connect', { method: 'POST' })) as {
        ok: boolean;
        endpoint: string;
        elapsedMs: number;
        error?: string;
        code?: string;
      };
    },
    audioSource(path) {
      const token = getApiToken();
      const headers: Record<string, string> = token
        ? { Authorization: `Bearer ${token}` }
        : {};
      return {
        uri: `${getApiBaseUrl()}${path}`,
        headers,
      };
    },
  };
}
