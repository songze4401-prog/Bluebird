import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Crypto from 'expo-crypto';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';

import {
  disconnectServer,
  getSavedServerConnection,
  normalizeServerBaseUrl,
  restoreSavedServerConnection,
  saveServerConnection,
  testServerConnection,
} from '../../lib/api/server-connection';
import { isHttpServerAllowedForBuild } from '../../lib/api/server-connection-policy';
import { apiFetch } from '../../lib/api/client';
import {
  approveCleartextApiBaseUrl,
  getApiBaseUrl,
  getApiRuntimeConfig,
  getApiToken,
  registerApiRequest,
  revokeCleartextApiApproval,
  setApiRuntimeConfig,
} from '../../lib/api/runtime-config';
import { clearServerCache } from '../../lib/api/server-cache';

jest.mock('react-native', () => ({ Platform: { OS: 'android' } }));

jest.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
  digestStringAsync: jest.fn(async (_algorithm: string, value: string) =>
    `mock-${value.length}-${value.charCodeAt(0).toString(16)}`
  ),
}));

jest.mock('expo-secure-store', () => {
  const store = new Map<string, string>();
  return {
    getItemAsync: jest.fn(async (key: string) => store.get(key) ?? null),
    setItemAsync: jest.fn(async (key: string, value: string) => { store.set(key, value); }),
    deleteItemAsync: jest.fn(async (key: string) => { store.delete(key); }),
  };
});

jest.mock('../../lib/api/server-cache', () => ({
  clearServerCache: jest.fn(async () => undefined),
}));

function response(status: number, payload: unknown): Response {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => payload,
    body: { cancel: jest.fn(async () => undefined) },
  } as unknown as Response;
}

async function secureTokenKey(baseUrl: string): Promise<string> {
  const digest = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, baseUrl);
  return `bluebird.remote-server.token.v1.${digest}`;
}

const secureStore = SecureStore as unknown as {
  getItemAsync: jest.Mock;
  setItemAsync: jest.Mock;
  deleteItemAsync: jest.Mock;
};
const clearServerCacheMock = clearServerCache as jest.Mock;
const originalFetchDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'fetch');

beforeEach(async () => {
  await AsyncStorage.clear();
  secureStore.getItemAsync.mockClear();
  secureStore.setItemAsync.mockClear();
  secureStore.deleteItemAsync.mockClear();
  clearServerCacheMock.mockClear();
  global.fetch = jest.fn();
  revokeCleartextApiApproval();
  setApiRuntimeConfig({ baseUrl: '', token: undefined });
});

afterAll(() => {
  if (originalFetchDescriptor) Object.defineProperty(globalThis, 'fetch', originalFetchDescriptor);
  else delete (globalThis as { fetch?: typeof fetch }).fetch;
});

describe('Android cleartext 构建策略', () => {
  it('正式构建只允许 HTTPS；开发构建的 HTTP 限于本机与私网地址', () => {
    expect(isHttpServerAllowedForBuild('https://api.example.test', 'android', false)).toBe(true);
    expect(isHttpServerAllowedForBuild('http://localhost:3000', 'android', true)).toBe(true);
    expect(isHttpServerAllowedForBuild('http://10.0.2.2:3000', 'android', true)).toBe(true);
    expect(isHttpServerAllowedForBuild('http://192.168.1.20:3000', 'android', true)).toBe(true);
    expect(isHttpServerAllowedForBuild('http://172.20.10.4:3000', 'android', true)).toBe(true);
    expect(isHttpServerAllowedForBuild('http://192.0.2.10:3000', 'android', true)).toBe(false);
    expect(isHttpServerAllowedForBuild('http://api.example.test', 'android', true)).toBe(false);
    expect(isHttpServerAllowedForBuild('http://192.168.1.20:3000', 'android', false)).toBe(false);
    expect(isHttpServerAllowedForBuild('http://127.0.0.1:3000', 'windows', false)).toBe(true);
  });

  it('Android 原生配置默认及 production profile 关闭 cleartext，仅 development profile 开启', () => {
    const originalProfile = process.env.EAS_BUILD_PROFILE;
    const originalVariant = process.env.APP_VARIANT;
    type ResolvedConfig = {
      android: { usesCleartextTraffic?: boolean };
      plugins?: Array<string | [string, { android?: { usesCleartextTraffic?: boolean; buildArchs?: string[] } }]>;
    };
    const appConfig = require('../../app.config.js') as (input?: { config: unknown }) => ResolvedConfig;
    const staticExpoConfig = (require('../../app.json') as { expo: Record<string, unknown> }).expo;
    const resolveConfig = () => appConfig({ config: staticExpoConfig });
    const buildProperties = (resolved: ResolvedConfig) => {
      const entry = (resolved.plugins ?? []).find(
        (plugin): plugin is [string, { android?: { usesCleartextTraffic?: boolean; buildArchs?: string[] } }] =>
          Array.isArray(plugin) && plugin[0] === 'expo-build-properties'
      );
      return entry?.[1].android ?? {};
    };

    try {
      delete process.env.EAS_BUILD_PROFILE;
      delete process.env.APP_VARIANT;
      // app.json 的 android.usesCleartextTraffic 不是 SDK 58 合法字段，必须由插件写入 manifest。
      expect(resolveConfig().android.usesCleartextTraffic).toBeUndefined();
      expect(buildProperties(resolveConfig()).usesCleartextTraffic).toBe(false);

      process.env.EAS_BUILD_PROFILE = 'production';
      expect(buildProperties(resolveConfig()).usesCleartextTraffic).toBe(false);

      process.env.APP_VARIANT = 'development';
      expect(buildProperties(resolveConfig()).usesCleartextTraffic).toBe(false);

      process.env.EAS_BUILD_PROFILE = 'development';
      expect(buildProperties(resolveConfig()).usesCleartextTraffic).toBe(true);
      expect(buildProperties(resolveConfig()).buildArchs).toContain('arm64-v8a');
    } finally {
      if (originalProfile === undefined) delete process.env.EAS_BUILD_PROFILE;
      else process.env.EAS_BUILD_PROFILE = originalProfile;
      if (originalVariant === undefined) delete process.env.APP_VARIANT;
      else process.env.APP_VARIANT = originalVariant;
    }
  });

  it('Android 独立安装包具备包名、递增版本号、品牌图标与启动屏配置', () => {
    const fs = require('node:fs') as typeof import('node:fs');
    const path = require('node:path') as typeof import('node:path');
    const root = path.resolve(__dirname, '../..');
    const expo = (require('../../app.json') as { expo: Record<string, any> }).expo;

    expect(expo.name).toBe('Bluebird');
    expect(expo.version).toBe('0.5.6');
    expect(expo.android.package).toBe('com.songze.bluebird');
    expect(Number.isInteger(expo.android.versionCode)).toBe(true);
    expect(expo.android.versionCode).toBeGreaterThan(0);
    expect(expo.icon).toBe('./assets/icon.png');
    expect(expo.ios.icon).toBe('./assets/icon-ios-legacy.png');
    expect(expo.android.adaptiveIcon.foregroundImage).toBe('./assets/android-icon-foreground.png');
    expect(expo.android.adaptiveIcon.backgroundColor).toBe('#FFFFFF');
    expect(expo.android.adaptiveIcon.backgroundImage).toBeUndefined();
    expect(expo.android.adaptiveIcon.monochromeImage).toBeUndefined();

    const splash = (expo.plugins as unknown[]).find(
      (plugin): plugin is [string, Record<string, unknown>] => Array.isArray(plugin) && plugin[0] === 'expo-splash-screen'
    );
    expect(splash?.[1].image).toBe('./assets/splash-icon.png');
    expect(splash?.[1].backgroundColor).toBe('#E6F4FE');
    for (const relative of [
      expo.icon,
      expo.ios.icon,
      expo.android.adaptiveIcon.foregroundImage,
      splash?.[1].image,
    ]) {
      expect(fs.existsSync(path.resolve(root, String(relative)))).toBe(true);
    }
  });
});

describe('服务器地址与连通性验证', () => {
  it('规范化尾部斜杠并拒绝凭据、查询参数与非 HTTP(S) 协议', () => {
    expect(normalizeServerBaseUrl(' https://example.test/api/// ')).toBe('https://example.test/api');
    expect(() => normalizeServerBaseUrl('https://user:pass@example.test')).toThrow('invalid_url');
    expect(() => normalizeServerBaseUrl('https://example.test?token=secret')).toThrow('invalid_url');
    expect(() => normalizeServerBaseUrl('ftp://example.test')).toThrow('invalid_url');
  });

  it('Android 未确认 HTTP 风险前拒绝连接测试，不向地址发送请求', async () => {
    await expect(testServerConnection('http://192.168.1.10:8000', 'secret-token')).resolves.toMatchObject({
      ok: false,
      kind: 'cleartext_confirmation',
    });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('先匿名验证 Bluebird 根接口身份/版本，再只向 /sessions 发送 Bearer 令牌', async () => {
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce(response(200, { name: 'Bluebird API', status: 'online', version: '0.5.6' }))
      .mockResolvedValueOnce(response(200, { sessions: [] }));

    await expect(testServerConnection('https://api.example.test/', 'token-secret')).resolves.toEqual({
      ok: true,
      baseUrl: 'https://api.example.test',
      serverName: 'Bluebird API',
      version: '0.5.6',
    });

    const calls = (global.fetch as jest.Mock).mock.calls;
    expect(calls[0][0]).toBe('https://api.example.test/');
    expect(calls[0][1]?.headers).toBeUndefined();
    expect(calls[1][0]).toBe('https://api.example.test/sessions');
    expect(calls[1][1]?.headers).toEqual({
      Authorization: 'Bearer token-secret',
      Accept: 'application/json',
    });
  });

  it('根接口身份不符时归类为服务异常且不向候选服务器发送令牌', async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce(
      response(200, { name: 'Other API', status: 'online', version: '1.0' })
    );

    await expect(testServerConnection('https://api.example.test', 'token-secret')).resolves.toMatchObject({
      ok: false,
      kind: 'service',
    });
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('区分无效令牌、服务端故障、网络和证书故障', async () => {
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce(response(200, { name: 'Bluebird API', status: 'online', version: '0.5.6' }))
      .mockResolvedValueOnce(response(401, { error: 'Unauthorized' }));
    await expect(testServerConnection('https://api.example.test', 'bad-token')).resolves.toMatchObject({
      ok: false,
      kind: 'authentication',
    });

    (global.fetch as jest.Mock).mockReset().mockRejectedValueOnce(new Error('Network request failed'));
    await expect(testServerConnection('https://api.example.test', 'token')).resolves.toMatchObject({
      ok: false,
      kind: 'network',
    });

    (global.fetch as jest.Mock).mockReset().mockRejectedValueOnce(new Error('TLS certificate verify failed'));
    await expect(testServerConnection('https://api.example.test', 'token')).resolves.toMatchObject({
      ok: false,
      kind: 'certificate',
    });

    (global.fetch as jest.Mock)
      .mockReset()
      .mockResolvedValueOnce(response(200, { name: 'Bluebird API', status: 'online', version: '0.5.6' }))
      .mockResolvedValueOnce(response(503, { error: 'unavailable' }));
    await expect(testServerConnection('https://api.example.test', 'token')).resolves.toMatchObject({
      ok: false,
      kind: 'service',
    });
  });

  it('根接口响应体挂起超过连接超时会归类为网络故障', async () => {
    jest.useFakeTimers();
    try {
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        status: 200,
        ok: true,
        json: () => new Promise(() => undefined),
      });
      const result = testServerConnection('https://api.example.test', 'token');
      await jest.advanceTimersByTimeAsync(12_000);
      await expect(result).resolves.toMatchObject({ ok: false, kind: 'network' });
    } finally {
      jest.useRealTimers();
    }
  });

  it('/sessions 响应体取消挂起到超时后不会误报连接成功', async () => {
    jest.useFakeTimers();
    try {
      (global.fetch as jest.Mock)
        .mockResolvedValueOnce(response(200, { name: 'Bluebird API', status: 'online', version: '0.5.6' }))
        .mockResolvedValueOnce({
          status: 200,
          ok: true,
          body: { cancel: jest.fn(() => new Promise(() => undefined)) },
        });
      const result = testServerConnection('https://api.example.test', 'token');
      for (let index = 0; index < 8; index += 1) await Promise.resolve();
      expect(global.fetch).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(12_000);
      await expect(result).resolves.toMatchObject({ ok: false, kind: 'network' });
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('Android 连接配置安全与生命周期', () => {
  it('构建环境里的 HTTP URL 与令牌在用户授权前不会对 API getter 暴露', () => {
    setApiRuntimeConfig({ baseUrl: 'http://192.168.1.10:8000/', token: 'environment-token' });
    expect(getApiBaseUrl()).toBe('');
    expect(getApiToken()).toBeUndefined();

    approveCleartextApiBaseUrl('http://192.168.1.10:8000');
    expect(getApiBaseUrl()).toBe('http://192.168.1.10:8000/');
    expect(getApiToken()).toBe('environment-token');
  });

  it('即使请求用户确认，Android 开发 HTTP 也不能授权公网主机', () => {
    setApiRuntimeConfig({ baseUrl: 'http://api.example.test', token: 'environment-token' });
    approveCleartextApiBaseUrl('http://api.example.test');

    expect(getApiBaseUrl()).toBe('');
    expect(getApiToken()).toBeUndefined();
  });

  it('令牌仅写入按服务器地址派生的 SecureStore key，普通存储只保留地址且不回显令牌', async () => {
    await saveServerConnection('https://api.example.test', 'do-not-expose');

    expect(secureStore.setItemAsync).toHaveBeenCalledWith(
      await secureTokenKey('https://api.example.test'),
      'do-not-expose'
    );
    await expect(AsyncStorage.getItem('bluebird.remote-server.url.v1')).resolves.toBe('https://api.example.test');
    await expect(getSavedServerConnection()).resolves.toEqual({
      baseUrl: 'https://api.example.test',
      configured: true,
    });
    expect(JSON.stringify(await AsyncStorage.getAllKeys())).not.toContain('do-not-expose');
  });

  it('切换到新地址且未提供新令牌时不会复用或发送旧服务器令牌', async () => {
    await saveServerConnection('https://old.example.test', 'old-secret');
    const fetchMock = global.fetch as unknown as jest.Mock;
    fetchMock.mockClear();

    await expect(saveServerConnection('https://new.example.test', '')).rejects.toThrow('token_required');
    await expect(testServerConnection('https://new.example.test', '')).resolves.toMatchObject({
      ok: false,
      kind: 'authentication',
    });
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(AsyncStorage.getItem('bluebird.remote-server.url.v1')).resolves.toBe('https://old.example.test');
    expect(getApiRuntimeConfig()).toEqual({ baseUrl: 'https://old.example.test', token: 'old-secret' });
  });

  it('启动时恢复 SecureStore 令牌和服务器地址到运行时配置', async () => {
    await AsyncStorage.setItem('bluebird.remote-server.url.v1', 'https://saved.example.test');
    await secureStore.setItemAsync(await secureTokenKey('https://saved.example.test'), 'saved-token');

    await restoreSavedServerConnection();

    expect(getApiRuntimeConfig()).toEqual({
      baseUrl: 'https://saved.example.test',
      token: 'saved-token',
    });
  });

  it('启动时不会自动恢复已保存的 HTTP 地址', async () => {
    const originalUrl = process.env.EXPO_PUBLIC_API_URL;
    const originalToken = process.env.EXPO_PUBLIC_BLUEBIRD_API_TOKEN;
    process.env.EXPO_PUBLIC_API_URL = 'https://environment.example.test';
    process.env.EXPO_PUBLIC_BLUEBIRD_API_TOKEN = 'environment-token';
    try {
      await AsyncStorage.setItem('bluebird.remote-server.url.v1', 'http://192.168.1.10:8000');
      await secureStore.setItemAsync(await secureTokenKey('http://192.168.1.10:8000'), 'saved-token');

      await restoreSavedServerConnection();

      expect(getApiRuntimeConfig()).toEqual({
        baseUrl: 'https://environment.example.test',
        token: 'environment-token',
      });
    } finally {
      if (originalUrl === undefined) delete process.env.EXPO_PUBLIC_API_URL;
      else process.env.EXPO_PUBLIC_API_URL = originalUrl;
      if (originalToken === undefined) delete process.env.EXPO_PUBLIC_BLUEBIRD_API_TOKEN;
      else process.env.EXPO_PUBLIC_BLUEBIRD_API_TOKEN = originalToken;
    }
  });

  it('切换服务器时取消旧在途请求并清理旧服务器缓存', async () => {
    setApiRuntimeConfig({ baseUrl: 'https://old.example.test', token: 'old-token' });
    const cancelOldRequest = jest.fn();
    registerApiRequest(cancelOldRequest);

    await saveServerConnection('https://new.example.test', 'new-token');

    expect(cancelOldRequest).toHaveBeenCalledTimes(1);
    expect(clearServerCacheMock).toHaveBeenCalledWith('https://old.example.test');
    expect(getApiRuntimeConfig()).toEqual({
      baseUrl: 'https://new.example.test',
      token: 'new-token',
    });
  });

  it('同一服务器更换令牌时也清除该身份命名空间缓存', async () => {
    setApiRuntimeConfig({ baseUrl: 'https://same.example.test', token: 'old-token' });

    await saveServerConnection('https://same.example.test', 'new-token');

    expect(clearServerCacheMock).toHaveBeenCalledWith('https://same.example.test');
    expect(getApiRuntimeConfig().token).toBe('new-token');
  });

  it('普通 apiFetch 在调用时读取新的 URL 和 Bearer 令牌；读取响应体期间仍可取消', async () => {
    setApiRuntimeConfig({ baseUrl: 'https://runtime.example.test', token: 'runtime-token' });
    (global.fetch as jest.Mock).mockResolvedValueOnce(response(200, { ok: true }));

    const pendingResponse = await apiFetch('/memory');
    const [url, init] = (global.fetch as jest.Mock).mock.calls[0];
    expect(url).toBe('https://runtime.example.test/memory');
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer runtime-token');
    expect(init.signal.aborted).toBe(false);

    setApiRuntimeConfig({ baseUrl: 'https://next.example.test', token: 'next-token' });
    expect(init.signal.aborted).toBe(true);
    await pendingResponse.json();
  });

  it('断开后删除服务器配置与该服务器 SecureStore 令牌，并回到环境配置', async () => {
    setApiRuntimeConfig({ baseUrl: 'https://remote.example.test', token: 'remote-token' });
    await AsyncStorage.setItem('bluebird.remote-server.url.v1', 'https://remote.example.test');
    const remoteTokenKey = await secureTokenKey('https://remote.example.test');
    await secureStore.setItemAsync(remoteTokenKey, 'remote-token');

    await disconnectServer();

    await expect(AsyncStorage.getItem('bluebird.remote-server.url.v1')).resolves.toBeNull();
    expect(secureStore.deleteItemAsync).toHaveBeenCalledWith(remoteTokenKey);
    expect(getApiRuntimeConfig()).toEqual({
      baseUrl: process.env.EXPO_PUBLIC_API_URL ?? '',
      token: process.env.EXPO_PUBLIC_BLUEBIRD_API_TOKEN,
    });
    expect(Platform.OS).toBe('android');
  });

  it('断开回到同 URL 的不同环境身份时清除之前缓存', async () => {
    const originalUrl = process.env.EXPO_PUBLIC_API_URL;
    const originalToken = process.env.EXPO_PUBLIC_BLUEBIRD_API_TOKEN;
    process.env.EXPO_PUBLIC_API_URL = 'https://remote.example.test';
    process.env.EXPO_PUBLIC_BLUEBIRD_API_TOKEN = 'environment-token';
    setApiRuntimeConfig({ baseUrl: 'https://remote.example.test', token: 'remote-token' });
    await AsyncStorage.setItem('bluebird.remote-server.url.v1', 'https://remote.example.test');
    await secureStore.setItemAsync(await secureTokenKey('https://remote.example.test'), 'remote-token');

    await disconnectServer();

    expect(clearServerCacheMock).toHaveBeenCalledWith('https://remote.example.test');
    expect(getApiRuntimeConfig().token).toBe('environment-token');
    if (originalUrl === undefined) delete process.env.EXPO_PUBLIC_API_URL;
    else process.env.EXPO_PUBLIC_API_URL = originalUrl;
    if (originalToken === undefined) delete process.env.EXPO_PUBLIC_BLUEBIRD_API_TOKEN;
    else process.env.EXPO_PUBLIC_BLUEBIRD_API_TOKEN = originalToken;
  });
});
