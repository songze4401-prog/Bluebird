// @ts-nocheck
/// <reference types="jest" />

const fs = require('node:fs');
const path = require('node:path');
const { applyReleaseSigning } = require('../../plugins/withAndroidReleaseSigning.js');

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

test('release 构建不再回落到 debug 签名，改为环境变量驱动的正式签名', () => {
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
});

test('app.config.js 将 release 签名插件注册进 prebuild 插件链', () => {
  const config = require('../../app.config.js')({ config: require('../../app.json').expo });
  expect(config.plugins).toContain('./plugins/withAndroidReleaseSigning');
  expect(fs.existsSync(path.resolve(__dirname, '../../plugins/withAndroidReleaseSigning.js'))).toBe(true);
});
