# Android Release APK 构建、签名与覆盖升级

本文说明 Bluebird 独立 Android Release APK 的构建方式、正式签名方案、首次安装连接流程与后续覆盖升级方法。桌面端（Windows Electron）构建不受影响。

## 1. 工程配置基线

- Expo SDK 58（`expo ~58.1.5`）+ React Native 0.88.2，CNG 工作流：`android/`、`ios/` 由 `npx expo prebuild` 生成，**不入库**。
- `app.json`：应用名 `Bluebird`、包名 `com.songze.bluebird`、`version 0.5.6`、`versionCode 1`、adaptiveIcon 三件套、`expo-asset`、`expo-secure-store`、`expo-splash-screen`（`assets/splash-icon.png`，背景 `#E6F4FE`）。
- `app.config.js`：移除 SDK 58 不合法的 `android.usesCleartextTraffic` 字段，改由 `expo-build-properties` 注入：
  - `usesCleartextTraffic: isDevelopmentBuild()`：**Release 包 manifest 为 `false`**（强制 HTTPS），仅 `EAS_BUILD_PROFILE=development` 的开发构建开启（JS 侧仍只允许本机/私网 HTTP）。
  - `buildArchs: ['arm64-v8a']`：只打包 64 位 ARM（任务要求至少 arm64-v8a）。
- 默认原生工具链（Expo SDK 58 默认值，未覆盖）：`minSdkVersion 24`（Android 7.0+）、`compileSdkVersion 37`、`targetSdkVersion 36`、`buildToolsVersion 37.0.0`、NDK 27.1.12297006、Gradle 9.4.1。
- 权限：`RECORD_AUDIO`、`MODIFY_AUDIO_SETTINGS`、`FOREGROUND_SERVICE(_MEDIA_PLAYBACK)`（语音/通话）、`READ/WRITE_CALENDAR`、`READ/WRITE_CONTACTS`、`ACCESS_FINE/COARSE_LOCATION`（设备上下文与连接页系统权限）、`READ/WRITE_EXTERNAL_STORAGE`（`maxSdkVersion 32`，旧系统文件访问）、`INTERNET`；`SYSTEM_ALERT_WINDOW` 已通过 `android.blockedPermissions` 屏蔽。
- 网络安全：`BYPASS`/自定义 TrustManager 均无；系统 TLS 校验保持不变。
- `eas.json` 提供 `development` / `preview` / `production` 三个 `android.buildType: "apk"` profile；`.easignore` 限制上传上下文并排除密钥文件。

## 2. 正式签名方案

正式签名**不提交仓库**，由 `plugins/withAndroidReleaseSigning.js` 在 prebuild 时改写 `android/app/build.gradle`：

- 删除 Expo 模板默认的 `release { signingConfig signingConfigs.debug }`。
- `signingConfigs.release` 仅从环境变量或 Gradle 属性读取：
  - `BLUEBIRD_ANDROID_KEYSTORE_FILE`
  - `BLUEBIRD_ANDROID_KEYSTORE_PASSWORD`
  - `BLUEBIRD_ANDROID_KEY_ALIAS`
  - `BLUEBIRD_ANDROID_KEY_PASSWORD`
- 未提供 keystore 时，Release 产物为未签名 APK（`app-release-unsigned.apk`），**绝不会用 debug 签名冒充正式交付**。

当前正式签名材料（keystore、口令说明、公钥证书、base64 副本）保存在仓库外的工作区目录 `android-signing/`，由用户长期离线备份；证书信息：

- Subject：`CN=Bluebird Android Release, OU=Mobile, O=Bluebird, L=Unknown, ST=Unknown, C=CN`
- Key：RSA 4096，有效期 10000 天，PKCS12
- Certificate SHA-256：`F5:2D:00:1B:61:FC:71:29:AF:42:B4:B6:6B:23:B2:53:B3:B8:A8:47:77:CE:A0:03:42:B0:D4:F8:1D:13:48:D1`

> 丢失 keystore 后无法再对已安装的 Bluebird 做覆盖升级（只能卸载重装），请务必多处备份。

### 在 CI 内直接签名（可选）

仓库管理员可在 GitHub → Settings → Secrets and variables → Actions 添加（值来自 `android-signing/bluebird-release-signing.txt`）：

| Secret | 值 |
| --- | --- |
| `BLUEBIRD_ANDROID_KEYSTORE_BASE64` | `bluebird-release.keystore.base64` 的单行内容 |
| `BLUEBIRD_ANDROID_KEYSTORE_PASSWORD` | Keystore 口令 |
| `BLUEBIRD_ANDROID_KEY_ALIAS` | `bluebird-release` |
| `BLUEBIRD_ANDROID_KEY_PASSWORD` | Key 口令 |

配置后工作流会自动用同一把正式密钥签名并校验；未配置时工作流只上传未签名 APK，需要场外签名。

## 3. 构建 Release APK

### GitHub Actions（当前主路径，免费）

工作流：`.github/workflows/android-release.yml`，触发方式：

- 推送 `android-v*` 标签（推荐，`workflow_dispatch` 需工作流在默认分支后才可用）：

```bash
git tag android-v0.5.6-build1
git push origin android-v0.5.6-build1
```

流程：`npm ci` → `npx expo prebuild --platform android --no-install --clean` → `./gradlew assembleRelease` → `aapt2 dump badging` / `apksigner verify` 校验 → 上传 artifact（APK 与 `.sha256`）。

### 场外签名（CI 未配置签名 secrets 时）

使用 JDK 与 Android build-tools（`zipalign`、`apksigner`）：

```bash
zipalign -p -f 4 app-release-unsigned.apk app-release-aligned.apk
apksigner sign --ks bluebird-release.keystore --ks-type PKCS12 \
  --ks-key-alias bluebird-release \
  --ks-pass pass:<KEYSTORE_PASSWORD> --key-pass pass:<KEY_PASSWORD> \
  --out Bluebird-v<version>-android-arm64-v8a.apk app-release-aligned.apk
apksigner verify --verbose --print-certs Bluebird-v<version>-android-arm64-v8a.apk
```

### 本地完整构建（需自备 JDK 17 + Android SDK 37）

```bash
npm ci
npx expo prebuild --platform android --no-install --clean
BLUEBIRD_ANDROID_KEYSTORE_FILE=/abs/path/bluebird-release.keystore \
BLUEBIRD_ANDROID_KEYSTORE_PASSWORD=... \
BLUEBIRD_ANDROID_KEY_ALIAS=bluebird-release \
BLUEBIRD_ANDROID_KEY_PASSWORD=... \
  ./gradlew assembleRelease --no-daemon
```

## 4. 首次安装与连接

1. 将 APK 传到 Android 真机（Android 7.0 及以上、arm64-v8a），允许「安装未知来源应用」后安装。
2. 首次打开：应用未内置服务器地址与令牌，页面顶部显示「尚未连接 Bluebird 服务器，当前显示演示数据」，点「去连接」（或进入「设置 → 连接 → 服务器连接」）。
3. 服务器地址填 `https://1.94.219.121`（或自有域名），粘贴 Bearer 令牌（与后端的 `BLUEBIRD_API_TOKEN` 对应）。
4. 点「测试连接」：先匿名校验根接口身份/版本，再验证 `/sessions` 鉴权；通过后出现「保存并连接」。
5. 保存后令牌写入系统安全存储（SecureStore），地址写入本机配置；应用自动重载为真实数据。之后冷启动会自动恢复配置。
6. 更换服务器：进入同一页面填新地址与新令牌并测试保存；旧服务器缓存与在途请求会被清理，旧令牌不会发往新地址。正式包只允许 HTTPS。
7. 「断开连接」会删除本机保存的地址与令牌并回到演示数据状态。

## 5. 后续版本与覆盖升级

1. 发布提交按既有版本策略同步 `package.json`、`app.json`（`version` 与 `android.versionCode`）、`lib/constants.ts`（`APP_VERSION`）与 lockfile；**`android.versionCode` 必须严格递增**（当前为 `1`）。
2. 打新标签（如 `android-v0.5.7-build1`）触发 `Android Release APK` 工作流；用同一 `bluebird-release.keystore` 签名（CI secrets 或场外签名）。
3. 只要包名仍为 `com.songze.bluebird`、证书指纹一致且 `versionCode` 大于已安装版本，新版 APK 可直接覆盖安装，本机聊天记录、设置与安全存储中的服务器令牌保留。
4. 若更换签名密钥将无法覆盖升级；不要更换。

## 6. 验证说明

- 已验证：TypeScript、ESLint、全量 Jest（76 套 / 922 项）、Expo Doctor 20/20、prebuild 原生配置、GitHub Actions Release 构建成功、APK 签名（v1/v2/v3）、包名/版本/minSdk/targetSdk/arm64-v8a/非 debuggable/`usesCleartextTraffic=false`、APK 内无服务器地址/令牌/密钥。
- 未验证（需真机或真实令牌）：真机安装与冷启动、真实 HTTPS 连接与鉴权、SSE/上传下载/通话端到端、重启后配置恢复、覆盖升级安装、读屏/手势等。
