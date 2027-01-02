// @ts-nocheck
/// <reference types="jest" />

import { ANDROID_SIGNING_CERT_SHA256 } from '../../app/v9/updates/constants';
import { fetchLatestAndroidUpdate, parseAndroidReleaseHistory } from '../../app/v9/updates/client';

jest.mock('expo-file-system', () => ({
  File: class MockFile {},
  Paths: { cache: '/cache' },
}));

function makeManifest(versionCode = 2) {
  return {
    schemaVersion: 1,
    package: 'com.songze.bluebird',
    versionCode,
    versionName: '0.5.7',
    releaseNotes: '修复问题并改进更新体验',
    publishedAt: '2027-01-02T00:00:00.000Z',
    apk: {
      fileName: 'Bluebird-v0.5.7-android-arm64-v8a.apk',
      size: 1024,
      sha256: 'a'.repeat(64),
      downloadUrl: 'https://github.com/songze4401-prog/Bluebird/releases/download/android-v0.5.7-build1/Bluebird-v0.5.7-android-arm64-v8a.apk',
      mirrorUrl: '',
    },
    signing: {
      certificateSha256: ANDROID_SIGNING_CERT_SHA256,
      signatureAlgorithms: ['v1', 'v2', 'v3'],
    },
  };
}

function responseFor(body, status = 200) {
  return Promise.resolve({ ok: status >= 200 && status < 300, status, json: async () => body });
}

test('fetchLatestAndroidUpdate only returns a newer official signed release', async () => {
  const fetchImpl = jest.fn().mockImplementation(() => responseFor(makeManifest(2)));
  const update = await fetchLatestAndroidUpdate(fetchImpl);
  expect(update.versionCode).toBe(2);
  expect(fetchImpl.mock.calls[0][0]).toContain('/releases/latest/download/android-update-manifest.json');

  const currentFetch = jest.fn().mockImplementation(() => responseFor(makeManifest(1)));
  await expect(fetchLatestAndroidUpdate(currentFetch)).resolves.toBeNull();
});

test('fetchLatestAndroidUpdate rejects a wrong certificate and non-official APK host', async () => {
  const wrongCertificate = makeManifest(2);
  wrongCertificate.signing.certificateSha256 = '00:'.repeat(31) + '00';
  await expect(fetchLatestAndroidUpdate(jest.fn().mockImplementation(() => responseFor(wrongCertificate))))
    .rejects.toThrow('签名证书');

  const wrongHost = makeManifest(2);
  wrongHost.apk.downloadUrl = 'https://evil.example/Bluebird.apk';
  await expect(fetchLatestAndroidUpdate(jest.fn().mockImplementation(() => responseFor(wrongHost))))
    .rejects.toThrow('更新清单格式无效');
});

test('release history only exposes published Android tags and official detail links', () => {
  const history = parseAndroidReleaseHistory([
    {
      tag_name: 'android-v0.5.7-build1',
      name: 'Bluebird v0.5.7',
      published_at: '2027-01-02T00:00:00.000Z',
      html_url: 'https://github.com/songze4401-prog/Bluebird/releases/tag/android-v0.5.7-build1',
      body: 'Release notes',
      draft: false,
    },
    {
      tag_name: 'v0.5.8',
      published_at: '2027-01-03T00:00:00.000Z',
      html_url: 'https://github.com/songze4401-prog/Bluebird/releases/tag/v0.5.8',
    },
    {
      tag_name: 'android-v0.5.9-build1',
      published_at: '2027-01-04T00:00:00.000Z',
      html_url: 'https://evil.example/releases/tag/android-v0.5.9-build1',
    },
  ]);
  expect(history).toHaveLength(1);
  expect(history[0].title).toBe('Bluebird v0.5.7');
  expect(history[0].releaseNotes).toBe('Release notes');
});
