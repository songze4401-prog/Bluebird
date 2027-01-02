const expoAppConfig = require('../../../app.json').expo as {
  version: string;
  android: { package: string; versionCode: number };
};

export const ANDROID_PACKAGE = expoAppConfig.android.package;
export const ANDROID_CURRENT_VERSION_CODE = expoAppConfig.android.versionCode;
export const ANDROID_APP_VERSION_NAME = expoAppConfig.version;
export const ANDROID_SIGNING_CERT_SHA256 = '62:99:1E:48:D0:FE:B0:FA:E1:AF:C1:4B:86:74:BA:27:1B:61:9D:7A:6A:25:64:27:BB:96:91:AF:E1:53:59:52';
export const ANDROID_REPOSITORY = 'songze4401-prog/Bluebird';
export const ANDROID_UPDATE_MANIFEST_URL = `https://github.com/${ANDROID_REPOSITORY}/releases/latest/download/android-update-manifest.json`;
export const ANDROID_RELEASES_API_URL = `https://api.github.com/repos/${ANDROID_REPOSITORY}/releases?per_page=12`;
export const ANDROID_RELEASES_PAGE_URL = `https://github.com/${ANDROID_REPOSITORY}/releases`;
