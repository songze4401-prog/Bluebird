const { withAppBuildGradle } = require('expo/config-plugins');

const SIGNING_BLOCK = `        release {
            // 正式签名只从环境变量或 Gradle 属性读取；keystore 文件与口令绝不写入仓库。
            // 未提供时 release 构建保持未签名（app-release-unsigned.apk），绝不回落到 debug 签名。
            def releaseStoreFile = System.getenv('BLUEBIRD_ANDROID_KEYSTORE_FILE') ?: findProperty('BLUEBIRD_ANDROID_KEYSTORE_FILE')
            if (releaseStoreFile) {
                storeFile file(releaseStoreFile)
                storePassword System.getenv('BLUEBIRD_ANDROID_KEYSTORE_PASSWORD') ?: findProperty('BLUEBIRD_ANDROID_KEYSTORE_PASSWORD')
                keyAlias System.getenv('BLUEBIRD_ANDROID_KEY_ALIAS') ?: findProperty('BLUEBIRD_ANDROID_KEY_ALIAS')
                keyPassword System.getenv('BLUEBIRD_ANDROID_KEY_PASSWORD') ?: findProperty('BLUEBIRD_ANDROID_KEY_PASSWORD')
            }
        }
`;

const RELEASE_SIGNING_SELECT = `            def releaseStoreFile = System.getenv('BLUEBIRD_ANDROID_KEYSTORE_FILE') ?: findProperty('BLUEBIRD_ANDROID_KEYSTORE_FILE')
            if (releaseStoreFile) {
                signingConfig signingConfigs.release
            }
`;

/**
 * 让 release 构建使用真正的正式签名，而不是 Expo 模板默认的 debug 签名。
 *
 * 签名材料通过环境变量（GitHub Actions secrets 注入）或 ~/.gradle/gradle.properties 传入：
 *   BLUEBIRD_ANDROID_KEYSTORE_FILE / BLUEBIRD_ANDROID_KEYSTORE_PASSWORD /
 *   BLUEBIRD_ANDROID_KEY_ALIAS / BLUEBIRD_ANDROID_KEY_PASSWORD
 * 未配置时只产出未签名 APK，由发布流程在场外签名，不会用 debug key 冒充正式包。
 */
function applyReleaseSigning(buildGradle) {
  const signingConfigsBlock = /(    signingConfigs \{\n        debug \{\n(?:[^\n]*\n)*?        \}\n)(    \})/;
  if (!signingConfigsBlock.test(buildGradle)) {
    throw new Error('withAndroidReleaseSigning: signingConfigs block not found in android/app/build.gradle');
  }
  let next = buildGradle.replace(signingConfigsBlock, `$1${SIGNING_BLOCK}$2`);

  const releaseDefault = /(        release \{\n            \/\/[^\n]*\n            \/\/[^\n]*\n)            signingConfig signingConfigs\.debug\n/;
  if (!releaseDefault.test(next)) {
    throw new Error('withAndroidReleaseSigning: release signingConfig line not found in android/app/build.gradle');
  }
  next = next.replace(releaseDefault, `$1${RELEASE_SIGNING_SELECT}`);
  return next;
}

module.exports = function withAndroidReleaseSigning(config) {
  return withAppBuildGradle(config, (cfg) => {
    if (cfg.modResults.language !== 'groovy') {
      throw new Error('withAndroidReleaseSigning: expected Groovy build.gradle');
    }
    cfg.modResults.contents = applyReleaseSigning(cfg.modResults.contents);
    return cfg;
  });
};

module.exports.applyReleaseSigning = applyReleaseSigning;
