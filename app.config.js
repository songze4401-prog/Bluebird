const staticExpoConfig = require('./app.json').expo;

const isDevelopmentBuild = () => {
  const profile = process.env.EAS_BUILD_PROFILE;
  return profile ? profile === 'development' : process.env.APP_VARIANT === 'development';
};

module.exports = ({ config = staticExpoConfig } = {}) => ({
  ...config,
  android: {
    ...config.android,
    // Release/default builds deny HTTP at the native network-security layer.
    // Development builds still rely on the JS allowlist for local/private hosts.
    usesCleartextTraffic: isDevelopmentBuild(),
  },
});
