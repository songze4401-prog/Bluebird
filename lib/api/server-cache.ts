import { Directory, Paths } from 'expo-file-system';

import { getApiBaseUrl } from './runtime-config';

export async function getServerCacheDirectory(baseUrl = getApiBaseUrl()): Promise<Directory> {
  // Namespace collisions could expose another server's files, so use a full SHA-256 digest.
  const Crypto = require('expo-crypto') as typeof import('expo-crypto');
  const digest = await Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, baseUrl || 'unconfigured');
  return new Directory(Paths.cache, 'bluebird-api-cache', digest);
}

export function getServerCacheFileName(fileName: string): string {
  const safeName = fileName.split(/[\\/]/).pop()?.replace(/[^\w.() -]/g, '_').slice(0, 120);
  return safeName || 'download';
}

export async function clearServerCache(baseUrl: string): Promise<void> {
  if (!baseUrl) return;
  try {
    const directory = await getServerCacheDirectory(baseUrl);
    if (directory.exists) directory.delete();
  } catch {
    // Cache eviction is best-effort; requests have already been cancelled.
  }
}
