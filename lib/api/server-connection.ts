import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';

import { clearServerCache } from './server-cache';
import {
  cancelInFlightApiRequests,
  getApiRuntimeConfig,
  isCleartextApiBaseUrlAllowed,
  revokeCleartextApiApproval,
  setApiRuntimeConfig,
  type ApiRuntimeConfig,
} from './runtime-config';
import { canUseCleartextServerInCurrentBuild } from './server-connection-policy';

const URL_STORAGE_KEY = 'bluebird.remote-server.url.v1';
const TOKEN_STORAGE_KEY = 'bluebird.remote-server.token.v1';
const CONNECTION_TIMEOUT_MS = 12_000;

async function tokenStorageKey(baseUrl: string): Promise<string> {
  const Crypto = require('expo-crypto') as typeof import('expo-crypto');
  const digest = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, baseUrl);
  return `${TOKEN_STORAGE_KEY}.${digest}`;
}

async function readSecureToken(baseUrl: string): Promise<string | null> {
  const SecureStore = require('expo-secure-store') as typeof import('expo-secure-store');
  return SecureStore.getItemAsync(await tokenStorageKey(baseUrl));
}

async function writeSecureToken(baseUrl: string, token: string): Promise<void> {
  const SecureStore = require('expo-secure-store') as typeof import('expo-secure-store');
  await SecureStore.setItemAsync(await tokenStorageKey(baseUrl), token);
}

async function deleteSecureToken(baseUrl: string): Promise<void> {
  const SecureStore = require('expo-secure-store') as typeof import('expo-secure-store');
  await SecureStore.deleteItemAsync(await tokenStorageKey(baseUrl));
}

export type ConnectionFailureKind =
  | 'invalid_url'
  | 'cleartext_disallowed'
  | 'cleartext_confirmation'
  | 'network'
  | 'certificate'
  | 'authentication'
  | 'service';

export type ServerTestResult =
  | { ok: true; baseUrl: string; serverName: string; version: string }
  | { ok: false; kind: ConnectionFailureKind; message: string };

export interface SavedServerConnection {
  baseUrl: string;
  configured: boolean;
}

export function normalizeServerBaseUrl(input: string): string {
  const value = input.trim();
  if (!value) throw new Error('invalid_url');

  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error('invalid_url');
  }

  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    !parsed.hostname ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error('invalid_url');
  }

  const pathname = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.protocol}//${parsed.host}${pathname}`;
}

function connectionError(kind: ConnectionFailureKind): ServerTestResult {
  const messages: Record<ConnectionFailureKind, string> = {
    invalid_url: '请输入有效的 http:// 或 https:// 服务器地址，不要包含查询参数。',
    cleartext_disallowed: '此正式构建仅允许 HTTPS；Android 开发构建中的 HTTP 仅限本机或私网地址。',
    cleartext_confirmation: '请先确认 HTTP 连接风险，再测试服务器。',
    network: '无法连接服务器，请检查网络、地址与端口后重试。',
    certificate: 'TLS 证书验证失败，请检查证书链及证书主机名。',
    authentication: '访问令牌无效或已过期，请检查令牌。',
    service: '服务器身份或接口异常，未能确认这是可用的 Bluebird API。',
  };
  return { ok: false, kind, message: messages[kind] };
}

function isCertificateFailure(error: unknown): boolean {
  const value = error instanceof Error ? `${error.name} ${error.message}` : String(error);
  return /certificate|certpath|ssl|tls|trust anchor|hostname mismatch|err_cert|handshake|self.signed/i.test(value);
}

async function requestWithTimeout<T>(
  url: string,
  init: RequestInit,
  consume: (response: Response, signal: AbortSignal) => Promise<T>
): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      reject(Object.assign(new Error('network'), { kind: 'network' }));
    }, CONNECTION_TIMEOUT_MS);
  });
  try {
    const operation = (async () => {
      const response = await fetch(url, { ...init, signal: controller.signal });
      return consume(response, controller.signal);
    })();
    return await Promise.race([operation, timeout]);
  } catch (error) {
    if (isCertificateFailure(error)) throw Object.assign(new Error('certificate'), { kind: 'certificate' });
    if (timedOut || (error instanceof Error && error.name === 'AbortError')) {
      throw Object.assign(new Error('network'), { kind: 'network' });
    }
    throw Object.assign(new Error('network'), { kind: 'network' });
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function readSavedTokenFor(baseUrl: string): Promise<string | null> {
  if (Platform.OS !== 'android') return null;
  const savedUrl = await AsyncStorage.getItem(URL_STORAGE_KEY);
  if (!savedUrl || normalizeServerBaseUrl(savedUrl) !== baseUrl) return null;
  return readSecureToken(baseUrl);
}

export async function testServerConnection(
  rawBaseUrl: string,
  typedToken = ''
): Promise<ServerTestResult> {
  let baseUrl: string;
  try {
    baseUrl = normalizeServerBaseUrl(rawBaseUrl);
  } catch {
    return connectionError('invalid_url');
  }
  if (baseUrl.startsWith('http://') && !canUseCleartextServerInCurrentBuild(baseUrl)) {
    return connectionError('cleartext_disallowed');
  }
  if (!isCleartextApiBaseUrlAllowed(baseUrl)) {
    return connectionError('cleartext_confirmation');
  }

  let token = typedToken.trim();
  if (!token) {
    try {
      token = (await readSavedTokenFor(baseUrl)) || '';
    } catch {
      return connectionError('service');
    }
  }
  if (!token) return connectionError('authentication');

  let rootProbe: { ok: boolean; payload: unknown };
  try {
    // Root is intentionally unauthenticated: it identifies the server and reports
    // its version before the credential is sent to the candidate host.
    rootProbe = await requestWithTimeout(`${baseUrl}/`, {}, async (response, signal) => {
      if (!response.ok) return { ok: false, payload: null };
      try {
        return { ok: true, payload: await response.json() };
      } catch (error) {
        if (signal.aborted) throw error;
        return { ok: true, payload: null };
      }
    });
  } catch (error) {
    return connectionError((error as { kind?: ConnectionFailureKind }).kind || 'network');
  }
  if (!rootProbe.ok) return connectionError('service');

  const root = rootProbe.payload;
  const rootPayload = root as { name?: unknown; status?: unknown; version?: unknown } | null;
  const serverName = typeof rootPayload?.name === 'string' ? rootPayload.name.trim() : '';
  const version = typeof rootPayload?.version === 'string' ? rootPayload.version.trim() : '';
  if (serverName !== 'Bluebird API' || rootPayload?.status !== 'online' || !version) {
    return connectionError('service');
  }

  let sessionsProbe: { status: number; ok: boolean };
  try {
    sessionsProbe = await requestWithTimeout(
      `${baseUrl}/sessions`,
      { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } },
      async (response, signal) => {
        if (response.ok) {
          try {
            await response.body?.cancel();
          } catch (error) {
            if (signal.aborted) throw error;
            // The authentication status is enough; response payload is not needed.
          }
        }
        return { status: response.status, ok: response.ok };
      }
    );
  } catch (error) {
    return connectionError((error as { kind?: ConnectionFailureKind }).kind || 'network');
  }
  if (sessionsProbe.status === 401 || sessionsProbe.status === 403) {
    return connectionError('authentication');
  }
  if (!sessionsProbe.ok) return connectionError('service');
  return { ok: true, baseUrl, serverName, version };
}

export async function getSavedServerConnection(): Promise<SavedServerConnection | null> {
  if (Platform.OS !== 'android') return null;
  const savedUrl = await AsyncStorage.getItem(URL_STORAGE_KEY);
  if (!savedUrl) return null;
  try {
    const baseUrl = normalizeServerBaseUrl(savedUrl);
    const token = await readSecureToken(baseUrl);
    return { baseUrl, configured: Boolean(token) };
  } catch {
    return { baseUrl: savedUrl, configured: false };
  }
}

async function applyRuntimeConfig(next: ApiRuntimeConfig): Promise<void> {
  const previous = getApiRuntimeConfig();
  if (previous.baseUrl === next.baseUrl && previous.token === next.token) return;

  // Cancel first so work against the previous host cannot survive cache cleanup.
  cancelInFlightApiRequests();
  if (previous.baseUrl && (
    previous.baseUrl !== next.baseUrl || previous.token !== next.token
  )) {
    await clearServerCache(previous.baseUrl);
  }
  setApiRuntimeConfig(next);
}

export async function restoreSavedServerConnection(): Promise<void> {
  const environmentConfig: ApiRuntimeConfig = {
    baseUrl: process.env.EXPO_PUBLIC_API_URL ?? '',
    token: process.env.EXPO_PUBLIC_BLUEBIRD_API_TOKEN,
  };
  setApiRuntimeConfig(environmentConfig);
  if (Platform.OS !== 'android') return;

  const saved = await AsyncStorage.getItem(URL_STORAGE_KEY);
  if (!saved) return;
  try {
    const baseUrl = normalizeServerBaseUrl(saved);
    if (baseUrl.startsWith('http://')) return;
    const token = await readSecureToken(baseUrl);
    if (!token) return;
    await applyRuntimeConfig({ baseUrl, token });
  } catch {
    // Invalid/stale local configuration is ignored; the build-time fallback remains active.
  }
}

export async function saveServerConnection(
  rawBaseUrl: string,
  typedToken = ''
): Promise<void> {
  if (Platform.OS !== 'android') throw new Error('android_only');
  const baseUrl = normalizeServerBaseUrl(rawBaseUrl);
  if (baseUrl.startsWith('http://') && !canUseCleartextServerInCurrentBuild(baseUrl)) {
    throw new Error('cleartext_disallowed');
  }
  if (!isCleartextApiBaseUrlAllowed(baseUrl)) throw new Error('cleartext_confirmation');
  let token = typedToken.trim();
  if (!token) token = (await readSavedTokenFor(baseUrl)) || '';
  if (!token) throw new Error('token_required');

  const previousUrl = await AsyncStorage.getItem(URL_STORAGE_KEY);
  const previousTokenForTarget = await readSecureToken(baseUrl);
  await writeSecureToken(baseUrl, token);
  try {
    await AsyncStorage.setItem(URL_STORAGE_KEY, baseUrl);
  } catch (error) {
    try {
      if (previousTokenForTarget) await writeSecureToken(baseUrl, previousTokenForTarget);
      else await deleteSecureToken(baseUrl);
    } catch {
      // The target-specific key cannot be used for the previously saved server.
    }
    throw error;
  }
  if (previousUrl) {
    try {
      const previousBaseUrl = normalizeServerBaseUrl(previousUrl);
      if (previousBaseUrl !== baseUrl) {
        await deleteSecureToken(previousBaseUrl);
      }
    } catch {
      // Stale credentials remain encrypted and cannot be selected by the active URL.
    }
  }
  await applyRuntimeConfig({ baseUrl, token });
}

export async function disconnectServer(): Promise<void> {
  if (Platform.OS !== 'android') return;
  const savedUrl = await AsyncStorage.getItem(URL_STORAGE_KEY);
  const environmentConfig: ApiRuntimeConfig = {
    baseUrl: process.env.EXPO_PUBLIC_API_URL ?? '',
    token: process.env.EXPO_PUBLIC_BLUEBIRD_API_TOKEN,
  };
  let storageError: unknown;
  try {
    if (savedUrl) {
      try {
        await deleteSecureToken(normalizeServerBaseUrl(savedUrl));
      } catch (error) {
        storageError = error;
      }
    }
    await AsyncStorage.removeItem(URL_STORAGE_KEY);
  } catch (error) {
    storageError ||= error;
  }
  revokeCleartextApiApproval();
  await applyRuntimeConfig(environmentConfig);
  if (savedUrl && savedUrl !== environmentConfig.baseUrl) await clearServerCache(savedUrl);
  if (storageError) throw storageError;
}
