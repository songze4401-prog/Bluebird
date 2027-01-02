// @ts-nocheck
/// <reference types="jest" />

const fs = require('node:fs');
const path = require('node:path');
const { applyReleaseSigning } = require('../../plugins/withAndroidReleaseSigning.js');
const { parseAndroidUpdateManifest, isSafeAndroidApkFileName } = require('../../app/v9/updates/manifest');
const { ANDROID_SIGNING_CERT_SHA256 } = require('../../app/v9/updates/constants');

const TEMPLATE = `android {
    signingConfigs {
        debug {
            storeFile file('debug.keystore')
            storePassword 'android'
            keyAlias 'androiddebugkey'
            keyPassword 'android'
        }
    }
    buildTypes {
        debug {
            signingConfig signingConfigs.debug
        }
        release {
            // Caution! In production, you need to generate your own keystore file.
            // see https://reactnative.dev/docs/signed-apk-android.
            signingConfig signingConfigs.debug
            minifyEnabled true
        }
    }
}
`;

function makeManifest(fileName = 'Bluebird-v0.5.6-android-arm64-v8a.apk') {
  return {
    schemaVersion: 1,
    package: 'com.songze.bluebird',
    versionCode: 2,
    versionName: '0.5.6',
    releaseNotes: '测试更新',
    publishedAt: '2026-12-29T10:00:00.000Z',
    apk: {
      fileName,
      size: 1024,
      sha256: 'a'.repeat(64),
      downloadUrl: `https://github.com/songze4401-prog/Bluebird/releases/download/android-v0.5.6-build2/${encodeURIComponent(fileName)}`,
      mirrorUrl: '',
    },
    signing: {
      certificateSha256: ANDROID_SIGNING_CERT_SHA256,
      signatureAlgorithms: ['v1', 'v2', 'v3'],
    },
  };
}

test('Android Release 使用正式签名配置并拒绝危险 APK 路径', () => {
  const output = applyReleaseSigning(TEMPLATE);

  expect(output).toContain("System.getenv('BLUEBIRD_ANDROID_KEYSTORE_FILE')");
  expect(output).toContain("System.getenv('BLUEBIRD_ANDROID_KEYSTORE_PASSWORD')");
  expect(output).toContain("System.getenv('BLUEBIRD_ANDROID_KEY_ALIAS')");
  expect(output).toContain("System.getenv('BLUEBIRD_ANDROID_KEY_PASSWORD')");
  // debug buildType 保留 debug 签名；release 块不再出现 debug 签名。
  expect(output).toMatch(/debug \{\s*signingConfig signingConfigs\.debug\s*\}/);
  const releaseBlock = output.slice(output.indexOf('        release {\n            // Caution'));
  expect(releaseBlock).not.toContain('signingConfig signingConfigs.debug');
  expect(releaseBlock).toContain('signingConfig signingConfigs.release');

  const valid = makeManifest();
  expect(parseAndroidUpdateManifest(valid)?.apk.fileName).toBe(valid.apk.fileName);
  expect(isSafeAndroidApkFileName(valid.apk.fileName, valid.versionName)).toBe(true);
  for (const fileName of [
    '../Bluebird-v0.5.6-android-arm64-v8a.apk',
    '../../outside.apk',
    '/tmp/Bluebird-v0.5.6-android-arm64-v8a.apk',
    'C:\\temp\\Bluebird-v0.5.6-android-arm64-v8a.apk',
    'Bluebird-v0.5.6/../../outside.apk',
    'Bluebird-v0.5.6-android-arm64-v8a.apk?download=1',
    'Bluebird-v0.5.7-android-arm64-v8a.apk',
  ]) {
    expect(isSafeAndroidApkFileName(fileName, valid.versionName)).toBe(false);
    expect(parseAndroidUpdateManifest({ ...valid, apk: { ...valid.apk, fileName } })).toBeNull();
  }
  expect(parseAndroidUpdateManifest({
    ...valid,
    versionName: '../0.5.6',
    apk: { ...valid.apk, fileName: '../0.5.6-android-arm64-v8a.apk' },
  })).toBeNull();
});

test('app.config.js 将 release 签名插件注册进 prebuild 插件链', () => {
  const config = require('../../app.config.js')({ config: require('../../app.json').expo });
  expect(config.plugins).toContain('./plugins/withAndroidReleaseSigning');
  expect(fs.existsSync(path.resolve(__dirname, '../../plugins/withAndroidReleaseSigning.js'))).toBe(true);
});
