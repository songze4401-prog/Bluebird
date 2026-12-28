/// <reference types="jest" />

import { Directory, Paths } from 'expo-file-system';
import * as Crypto from 'expo-crypto';

import { getServerCacheDirectory } from '../../lib/api/server-cache';

jest.mock('expo-file-system', () => ({
  Directory: jest.fn(),
  Paths: { cache: '/mock-cache' },
}));

jest.mock('expo-crypto', () => ({
  CryptoDigestAlgorithm: { SHA256: 'SHA-256' },
  digestStringAsync: jest.fn(async (_algorithm: string, value: string) => `sha256-${encodeURIComponent(value)}`),
}));

test('缓存命名空间使用 SHA-256 地址摘要并按服务器隔离', async () => {
  const firstUrl = 'https://one.example.test';
  const secondUrl = 'https://two.example.test';
  const makeDirectory = Directory as unknown as jest.Mock;
  const digest = Crypto.digestStringAsync as jest.Mock;
  makeDirectory.mockClear();
  digest.mockClear();

  await getServerCacheDirectory(firstUrl);
  await getServerCacheDirectory(secondUrl);

  expect(digest).toHaveBeenNthCalledWith(1, Crypto.CryptoDigestAlgorithm.SHA256, firstUrl);
  expect(digest).toHaveBeenNthCalledWith(2, Crypto.CryptoDigestAlgorithm.SHA256, secondUrl);
  expect(makeDirectory).toHaveBeenNthCalledWith(
    1,
    Paths.cache,
    'bluebird-api-cache',
    `sha256-${encodeURIComponent(firstUrl)}`
  );
  expect(makeDirectory.mock.calls[0][2]).not.toBe(makeDirectory.mock.calls[1][2]);
});
