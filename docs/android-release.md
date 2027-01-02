# Android Release APK 构建、签名与覆盖升级

本文说明 Bluebird 独立 Android Release APK 的构建方式、正式签名方案、首次安装连接流程与后续覆盖升级方法。桌面端（Windows Electron）构建不受影响。

## 1. 工程配置基线

- Expo SDK 58（`expo ~58.1.5`）+ React Native 0.88.2，CNG 工作流：`android/`、`ios/` 由 `npx expo prebuild` 生成，**不入库**。
- `app.json`：应用名 `Bluebird`、包名 `com.songze.bluebird`、`version 0.5.6`、`versionCode 1`、adaptiveIcon 三件套、`expo-asset`、`expo-secure-store`、`expo-splash-screen`（`assets/splash-icon.png`，背景 `#E6F4FE`）。
- `app.config.js`：移除 SDK 58 不合法的 `android.usesCleartextTraffic` 字段，改由 `expo-build-properties` 注入：
  - `usesCleartextTraffic: isDevelopmentBuild()`：**Release 包 manifest 为 `false`**（强制 HTTPS），仅 `EAS_BUILD_PROFILE=development` 的开发构建开启（JS 侧仍只允许本机/私网 HTTP）。
  - `buildArchs: ['arm64-v8a']`：只打包 64 位 ARM（任务要求至少 arm64-v8a）。
- 默认原生工具链（Expo SDK 58 默认值，未覆盖）：`minSdkVersion 24`（Android 7.0+）、`compileSdkVersion 37`、`targetSdkVersion 36`、`buildToolsVersion 37.0.0`、NDK 27.1.12297006、Gradle 9.4.1。
- 权限：`REQUEST_INSTALL_PACKAGES`（由用户确认的 APK 覆盖更新）、`RECORD_AUDIO`、`MODIFY_AUDIO_SETTINGS`、`FOREGROUND_SERVICE(_MEDIA_PLAYBACK)`（语音/通话）、`READ/WRITE_CALENDAR`、`READ/WRITE_CONTACTS`、`ACCESS_FINE/COARSE_LOCATION`（设备上下文与连接页系统权限）、`READ/WRITE_EXTERNAL_STORAGE`（`maxSdkVersion 32`，旧系统文件访问）、`INTERNET`；`SYSTEM_ALERT_WINDOW` 已通过 `android.blockedPermissions` 屏蔽。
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
- 未提供 keystore 时，Release 产物为未签名 APK（`app-release-unsigned.apk`），**绝不会用 debug 签名冒充正式包**。

正式密钥为 PKCS12 / RSA 4096，有效期 10000 天，alias 为 `bluebird-release`；恢复所需的 keystore 与口令说明已交付为 AES-256 加密备份。证书信息：

- Subject：`CN=Bluebird Android Release, O=Bluebird`
- Certificate SHA-256：`62:99:1E:48:D0:FE:B0:FA:E1:AF:C1:4B:86:74:BA:27:1B:61:9D:7A:6A:25:64:27:BB:96:91:AF:E1:53:59:52`

> 丢失 keystore 后无法再对已安装的 Bluebird 做覆盖升级（只能卸载重装）；请将加密备份与其解密口令分开保管。

### GitHub Actions 签名凭据

签名作业只从 `android-release-signing` 环境读取以下环境级 secrets。该环境必须先设置必需审批人，并将允许部署的分支限定为 `main`；不要把这些值存为仓库级 secrets。

| Secret | 值 |
| --- | --- |
| `BLUEBIRD_ANDROID_KEYSTORE_BASE64` | keystore 文件的单行 Base64 |
| `BLUEBIRD_ANDROID_KEYSTORE_PASSWORD` | 恢复说明中的 keystore 口令 |
| `BLUEBIRD_ANDROID_KEY_ALIAS` | `bluebird-release` |
| `BLUEBIRD_ANDROID_KEY_PASSWORD` | 与 keystore 口令相同 |

环境审批通过后，签名工作流才可读取这些值，并且会校验 keystore 及最终 APK 的证书指纹。

## 3. 构建 Release APK

### GitHub Actions（当前主路径，免费）

工作流 `.github/workflows/android-release.yml` 在推送 `android-v*` 标签或手动触发时，只构建未签名 APK，不注入签名凭据。成功构建后，`.github/workflows/android-release-signing.yml` 从默认分支读取可信工作流定义，下载指定构建运行的 artifact，并在 `android-release-signing` 环境审批通过后签名、校验证书并上传正式 APK 与 `.sha256` artifact。对于正式 `android-v*` tag，后续独立的发布任务会读取已签 APK 的实际版本元数据，发布 APK、校验和与 `android-update-manifest.json`；它使用 `contents: write`，不接触签名 secrets。手动触发的构建仍只上传 artifact，不发布更新。

手机端从 `https://github.com/songze4401-prog/Bluebird/releases/latest/download/android-update-manifest.json` 检查更新，并只接受正式包名、固定签名证书和更高 `versionCode`。APK 下载到应用缓存后会核对清单中的文件大小与 SHA-256，再交给 Android 系统安装器；系统会要求用户确认安装，应用不会静默安装。

此签名作业与 Environment 的 `main`-only 部署规则兼容：GitHub 的 `workflow_run` 下游运行使用默认分支作为 `GITHUB_REF`（本仓库为 `main`），而上游分支或 tag 名保存在 `workflow_run.head_branch`，供作业条件验证 `android-v*` 标签。参见[官方 workflow_run 事件说明](https://docs.github.com/actions/using-workflows/events-that-trigger-workflows#workflow_run)和[GitHub Community 对 tag/head_branch 的说明](https://github.com/orgs/community/discussions/158805)。

### 场外签名（仅在签名环境尚未配置时）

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

1. 将 APK 传到 Android 真机（Android 7.0 及以上、arm64-v8a），允许「安装未知来源应用」后安装；首次使用应用内更新时，Android 可能要求允许 Bluebird 安装应用。
2. 首次打开：应用未内置服务器地址与令牌，页面顶部显示「尚未连接 Bluebird 服务器，当前显示演示数据」，点「去连接」（或进入「设置 → 连接 → 服务器连接」）。
3. 服务器地址填 `https://1.94.219.121`（或自有域名），粘贴 Bearer 令牌（与后端的 `BLUEBIRD_API_TOKEN` 对应）。
4. 点「测试连接」：先匿名校验根接口身份/版本，再验证 `/sessions` 鉴权；通过后出现「保存并连接」。
5. 保存后令牌写入系统安全存储（SecureStore），地址写入本机配置；应用自动重载为真实数据。之后冷启动会自动恢复配置。
6. 更换服务器：进入同一页面填新地址与新令牌并测试保存；旧服务器缓存与在途请求会被清理，旧令牌不会发往新地址。正式包只允许 HTTPS。
7. 「断开连接」会删除本机保存的地址与令牌并回到演示数据状态。

安装包含更新功能的版本后，进入「设置 → 关于」可以手动检查更新、打开 GitHub 官方发布页或查看 Android 版本记录。开启「自动更新」后，应用在前台运行且连接 Wi‑Fi 时会自动检查并下载；下载完成会询问是否打开系统安装器。手动下载也在同一页提供。系统若提示安装来源权限，按 Android 提示允许 Bluebird 后再确认安装。

## 5. 后续版本与覆盖升级

1. 发布提交按既有版本策略同步 `package.json`、`app.json`（`version` 与 `android.versionCode`）、`lib/constants.ts`（`APP_VERSION`）与 lockfile；**`android.versionCode` 必须严格递增**（当前为 `1`，下一次可覆盖更新的 APK 至少应为 `2`）。
2. 打新标签（如 `android-v0.5.7-build1`）触发 `Android Release APK` 工作流生成未签名 APK；`Android Release Signing` 仅在 `android-release-signing` 环境完成 reviewer 审批后，使用环境级 secrets 签名。缺少受保护环境配置时签名会失败关闭；不要使用仓库级签名 secrets。正式 tag 成功签名后，Release 会自动附上 APK、SHA-256 文件与更新清单，最新清单供应用内检查使用。
3. 要首次启用应用内更新，先安装一个包含更新功能且 `versionCode` 已递增的新 APK。之后只要包名仍为 `com.songze.bluebird`、证书指纹一致且 `versionCode` 大于已安装版本，新版 APK 可直接覆盖安装，本机聊天记录、设置与安全存储中的服务器令牌保留。
4. 若更换签名密钥将无法覆盖升级；不要更换。

## 6. 验证说明

- 基线已验证：TypeScript、ESLint、全量 Jest（76 套 / 922 项）、Expo Doctor 20/20、prebuild 原生配置、既有 GitHub Actions Release 构建、APK 签名（v1/v2/v3）、包名/版本/minSdk/targetSdk/arm64-v8a/非 debuggable/`usesCleartextTraffic=false`、APK 内无服务器地址/令牌/密钥。
- 本次安全改动已通过针对性 Jest（2/2）、`tsc --noEmit` 与 actionlint 检查；GitHub 端到端签名需工作流合入默认分支后触发并完成环境 reviewer 审批。
- 未验证（需真机或真实令牌）：真机安装与冷启动、真实 HTTPS 连接与鉴权、SSE/上传下载/通话端到端、重启后配置恢复、覆盖升级安装、读屏/手势等。
