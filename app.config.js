const staticExpoConfig = require('./app.json').expo;

const isDevelopmentBuild = () => {
  const profile = process.env.EAS_BUILD_PROFILE;
  return profile ? profile === 'development' : process.env.APP_VARIANT === 'development';
};

module.exports = ({ config = staticExpoConfig } = {}) => ({
  ...config,
  // `usesCleartextTraffic` 不是 SDK 58 app.json 的合法字段（expo-doctor 会报 schema 错误，
  // prebuild 也会静默忽略），必须经 expo-build-properties 插件写入原生 manifest。
  // Release/默认构建禁止明文 HTTP；开发构建由 JS 允许列表进一步限制为本机/私网。
  plugins: [
    ...(config.plugins ?? []),
    [
      'expo-build-properties',
      {
        android: {
          usesCleartextTraffic: isDevelopmentBuild(),
          // 正式交付包只含 arm64-v8a（任务要求至少支持 arm64-v8a），减小 APK 体积与构建时间。
          buildArchs: ['arm64-v8a'],
        },
      },
    ],
    // 去掉模板默认的 release→debug 签名，改为环境变量驱动的正式签名配置。
    './plugins/withAndroidReleaseSigning',
  ],
});
