import { Platform } from 'react-native';

import { canUseCleartextServerInCurrentBuild } from './server-connection-policy';

export interface ApiRuntimeConfig {
  baseUrl: string;
  token?: string;
}

const environmentConfig: ApiRuntimeConfig = {
  baseUrl: process.env.EXPO_PUBLIC_API_URL ?? '',
  token: process.env.EXPO_PUBLIC_BLUEBIRD_API_TOKEN,
};

let runtimeConfig: ApiRuntimeConfig = { ...environmentConfig };
let explicitConfigSet = false;
let configRevision = 0;
const inFlightCancels = new Set<() => void>();
const changeListeners = new Set<(revision: number) => void>();
let approvedCleartextBaseUrl: string | null = null;

// Mutable exports intentionally preserve the existing import surface while making
// every request read the current configuration at call time.
export let API_BASE = runtimeConfig.baseUrl;
export let API_TOKEN = runtimeConfig.token;

function canonicalizeBaseUrl(baseUrl: string): string {
  try {
    const parsed = new URL(baseUrl.trim());
    return `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return baseUrl.trim().replace(/\/+$/, '');
  }
}

export function approveCleartextApiBaseUrl(baseUrl: string): void {
  if (/^http:\/\//i.test(baseUrl.trim()) && canUseCleartextServerInCurrentBuild(baseUrl)) {
    const next = canonicalizeBaseUrl(baseUrl);
    if (approvedCleartextBaseUrl !== next) cancelInFlightApiRequests();
    approvedCleartextBaseUrl = next;
  }
}

export function revokeCleartextApiApproval(): void {
  if (approvedCleartextBaseUrl) cancelInFlightApiRequests();
  approvedCleartextBaseUrl = null;
}

export function isCleartextApiBaseUrlAllowed(baseUrl: string): boolean {
  if (!/^http:\/\//i.test(baseUrl.trim())) return true;
  if (!canUseCleartextServerInCurrentBuild(baseUrl)) return false;
  return Platform.OS !== 'android' || approvedCleartextBaseUrl === canonicalizeBaseUrl(baseUrl);
}

export function getApiRuntimeConfig(): ApiRuntimeConfig {
  return explicitConfigSet
    ? { ...runtimeConfig }
    : {
        baseUrl: process.env.EXPO_PUBLIC_API_URL ?? '',
        token: process.env.EXPO_PUBLIC_BLUEBIRD_API_TOKEN,
      };
}

export function getApiBaseUrl(): string {
  const baseUrl = explicitConfigSet ? runtimeConfig.baseUrl : process.env.EXPO_PUBLIC_API_URL ?? '';
  return isCleartextApiBaseUrlAllowed(baseUrl) ? baseUrl : '';
}

export function getApiToken(): string | undefined {
  const baseUrl = explicitConfigSet ? runtimeConfig.baseUrl : process.env.EXPO_PUBLIC_API_URL ?? '';
  if (!isCleartextApiBaseUrlAllowed(baseUrl)) return undefined;
  return explicitConfigSet ? runtimeConfig.token : process.env.EXPO_PUBLIC_BLUEBIRD_API_TOKEN;
}

export function getApiConfigRevision(): number {
  return configRevision;
}

export function registerApiRequest(cancel: () => void): () => void {
  inFlightCancels.add(cancel);
  return () => inFlightCancels.delete(cancel);
}

export function cancelInFlightApiRequests(): void {
  for (const cancel of Array.from(inFlightCancels)) {
    try {
      cancel();
    } catch {
      // A request may already have completed while its native cancel was queued.
    }
  }
  inFlightCancels.clear();
}

export function subscribeApiConfigChanges(
  listener: (revision: number) => void
): () => void {
  changeListeners.add(listener);
  return () => changeListeners.delete(listener);
}

export function setApiRuntimeConfig(config: ApiRuntimeConfig): number {
  const next = {
    baseUrl: config.baseUrl,
    token: config.token || undefined,
  };
  if (next.baseUrl === runtimeConfig.baseUrl && next.token === runtimeConfig.token) {
    return configRevision;
  }

  cancelInFlightApiRequests();
  runtimeConfig = next;
  explicitConfigSet = true;
  API_BASE = next.baseUrl;
  API_TOKEN = next.token;
  configRevision += 1;
  for (const listener of Array.from(changeListeners)) listener(configRevision);
  return configRevision;
}
