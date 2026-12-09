# 设备中心立项书：设备页真实化 + 在线状态（2026-12-09）

> 背景：2026-12-09 研究确认，设备页当前是纯静态假数据（`SK-20260226TTFJ` / 在线），后端没有设备登记与在线状态接口。
> Owner 决策：选择方案 B（真实设备中心），并要求在线状态真实化；本轮只立项，不写实现。
> 授权记录：2026-12-09 Owner 批准 D3–D7 按本文件推荐方案执行（D5 确认 P1 不做真实远程退出）。
> 基线：分支 `local/voice-prompt` = `45cdece`（PR #259 未合并）；backend 3124 / runner 2871 / frontend 536。实现基线将取 `main` = `1e14d90`（backend 3115 / runner 2868 / frontend 536）。
> 立项口径：一轮 = 一个可验证交付（分支 + PR + 用例 + 基线计数 + 文档同步 + CI 全绿）。

## 0. 决策与待裁决

| # | 决策 | 状态 |
| --- | --- | --- |
| D1 | 选择方案 B：真实设备中心，而不是只展示本机信息 | **已定（Owner）** |
| D2 | “在线”由服务端按心跳计算，不由前端写死 | **已定（Owner）** |
| D3 | 设备身份 = 每次安装生成一个 UUID，持久化在 AsyncStorage；不读 Android ID / IDFV 等硬件标识 | **已批准（2026-12-09）** |
| D4 | 状态三态：`online` / `background` / `offline`，服务端返回 `serverTime`，前端只用服务端时间做相对展示 | **已批准（2026-12-09）** |
| D5 | P1 只做“登记 + 列表 + 在线状态”；真正的“退出设备/远程注销”留到 P2（需要按设备凭证，属认证层改造） | **已批准（2026-12-09）** |
| D6 | Web 端作为一个设备参与列表（同一浏览器 profile 一个 ID） | **已批准（2026-12-09）** |
| D7 | 默认开启；服务端提供 `BLUEBIRD_DEVICES=0` 关闭开关，关闭时心跳接口返回 404、列表返回空 | **已批准（2026-12-09）** |
| D8 | 只存设备名/型号/系统/应用版本，不存 IP、位置、硬件 ID、聊天内容 | 隐私底线，默认执行 |

D5 已确认：P1 保留现有“退出设备”菜单项，但改为“退出设备（暂未启用）”并且不调用后端；真正的退出在 P2 实现。

## 1. 目标 / 非目标

**目标**：

1. 打开“设置 > 设备”能看到真实登记过的设备，而不是固定假数据。
2. 每台设备显示真实名称/型号、系统、应用版本，并标记“本机”。
3. “在线”有真实状态：前台心跳 90 秒内为在线；主动退到后台为“后台”；超时或进程被杀为“离线”。
4. 多台设备（手机 + 浏览器 + 另一台手机）各自独立显示状态。
5. 设备服务不可用、数据损坏或未配置后端时，页面降级显示本机信息，聊天不受影响。

**非目标**：

- 不做真正的远程注销/按设备吊销 token（P2 单独立项）。
- 不做多用户、设备改名、推送通知、设备定位、IP 归属地。
- 不把设备 ID 用于鉴权或权限判定；它只用于列表分组。
- 不改变 v9 的冻结布局、现有 `settings:devices:*` testID 与 mock 兜底行为。
- 不改单用户共享 `BLUEBIRD_API_TOKEN` 的认证模型。

## 2. 现状与差距

| 位置 | 现状 | 差距 |
| --- | --- | --- |
| `app/v9/screens/settings/PersonalPages.tsx` | `DevicesPage` 写死 `SK-20260226TTFJ` 和“在线”，无数据源 | 需要 live source 与真实状态 |
| `app/v9/screens/settings/SettingsScreen.tsx` | `DevicesPage` 没有接收任何 source | 需要新增 `deviceSource` 注入 |
| `server/presence.js` | 只记录会话级活跃时间，不记录设备身份 | 不能替代设备中心 |
| `lib/presence.ts` | `usePresence` 存在，但 v9 从未调用 | 设备心跳需要新接线，不能假设已有 |
| `lib/adapters/` | 记忆/模型/画像/语音等已有 live source + mock 兜底模式 | 设备页可复用同一模式 |
| `server/` | 没有 `/devices` 路由，没有设备存储 | 需要新存储、路由、登记册与测试 |
| `app/v9/ui-manifest.ts` | 设备页是冻结 mock 设计，`integration: 'mock-only'` 被测试断言 | 保持 mock 兜底与 testID；不要把运行时真实数据写进冻结清单 |

## 3. 总体设计

### 3.1 数据流

```text
App 启动
  → 读取/生成 installationId（AsyncStorage + expo-crypto）
  → 采集本机信息（expo-device / Platform / Constants）
  → POST /devices/heartbeat（foreground）
  → 前台每 30 秒心跳；AppState 切换立即上报
Server
  → devices.json upsert；lastSeenAt 用服务端时间
  → GET /devices 时按 TTL 计算 status，返回 serverTime
App 设备页
  → V9DeviceSource.list() → DevicesPage 渲染
  → 当前设备置顶，其余按在线优先、最后活跃倒序
```

### 3.2 设备身份

- 客户端首次启动生成 UUID v4（`expo-crypto.randomUUID()`），存 AsyncStorage key `bluebird.deviceId`。
- 这是“安装 ID”，不是硬件 ID；卸载重装会变成新设备，这是可接受的语义。
- 服务端只校验格式与长度，不信任其内容；设备 ID 不能用于鉴权。
- 不使用 `expo-application` 的 Android ID / IDFV：跨平台行为不一致，且属于硬件级标识，隐私成本高于收益。

### 3.3 数据模型

`server/data/devices.json`：

```json
{
  "version": 1,
  "devices": {
    "<deviceId>": {
      "id": "<deviceId>",
      "userId": "local-owner",
      "name": "Pixel 7",
      "model": "Google Pixel 7",
      "platform": "android",
      "osName": "Android",
      "osVersion": "14",
      "appVersion": "0.4.1",
      "appState": "foreground",
      "createdAt": "2026-12-09T10:00:00.000Z",
      "lastSeenAt": "2026-12-09T10:00:30.000Z",
      "revokedAt": null
    }
  }
}
```

约束：

| 项 | 规则 |
| --- | --- |
| `deviceId` | UUID 格式，36 字符；非法直接 400 |
| `name` | ≤ 60 字符；空则回退 `model` / `platform` |
| `model` | ≤ 80 字符 |
| `osName` / `osVersion` | 各 ≤ 40 字符 |
| `appVersion` | ≤ 32 字符 |
| `platform` | `ios` / `android` / `web` / `other` |
| 每用户设备数 | ≤ 20；超限 409 `device_limit`，不静默顶掉在用设备 |
| 保留期 | 离线超过 90 天的记录，仅在超过上限时从最老离线设备开始清理 |
| 时间 | `createdAt` / `lastSeenAt` 一律服务端时间；忽略客户端时间戳 |

`revokedAt` 为 P2 预留；P1 不暴露注销接口。

### 3.4 在线状态口径

服务端在 `GET /devices` 时实时计算，不把状态写死进文件：

| 状态 | 条件 | 页面文案 |
| --- | --- | --- |
| `online` | `appState = foreground` 且 `now - lastSeenAt ≤ 90s` | 在线 |
| `background` | `appState = background` 且 `now - lastSeenAt ≤ 10min` | 后台 |
| `offline` | 其余情况（含前台心跳中断、后台超时、进程被杀） | 离线 |

心跳规则：

- 前台每 30 秒一次；`AppState` 切前台/后台时立即上报一次。
- 切到后台后停止定时器，最后一条 `appState=background` 作为宽限起点。
- 前台进程被杀：最后一条是 foreground，90 秒后自动判离线。
- 后台进程被杀：最后一条是 background，10 分钟后判离线。
- 不做后台常驻任务；用户允许后台耗电另立需求。

`GET /devices` 同时返回 `serverTime`，前端用 `serverTime` 计算“最后活跃 X 分钟前”，避免设备时钟偏差。

### 3.5 API 契约

新增 `server/routes/devices.js`，挂载：

```js
app.use(createDevicesRouter({ requireAuth, resolveUserId, auditAction }));
```

| 方法 | 路径 | 请求 | 成功响应 | 失败 |
| --- | --- | --- | --- | --- |
| POST | `/devices/heartbeat` | `{ deviceId, name, model, platform, osName, osVersion, appVersion, appState }` | `{ ok: true, device }` | 400 `invalid_device`；409 `device_limit`；503 `device_store_unavailable` |
| GET | `/devices` | 无 | `{ devices: [...], serverTime, statusTtl: { onlineMs, backgroundMs } }` | 503 `device_store_unavailable` |

约定：

- 鉴权复用 `requireAuth`；用户身份来自 `resolveUserId(req)`，绝不读 `req.body.userId`。
- 心跳是幂等 upsert：同一 `deviceId` 更新，不新增。
- 返回的 `device` 包含格式化后的状态与 `lastSeenAt`，不返回内部文件路径或 IP。
- P1 不提供 `DELETE /devices/:id`；P2 若做真实退出，接口与认证方案另立。

### 3.6 存储与边界

- 新模块 `server/devices.js`：读写 `DATA_DIR/devices.json`，使用 `writeFileAtomicSync`。
- 损坏隔离：JSON 解析失败或结构不对时，按空列表降级并**拒绝写入**，保留原文件；记录 `data-events` 的 `device_store_corrupted`，聊天主流程不受影响。
- 写入频率：前台 30 秒一次心跳，1–3 台设备可接受；不在每次读列表时写盘。
- 上限与清理规则见 §3.3；清理只在超过上限时发生，不静默删除在线设备。
- 单实例锁已经保护 `DATA_DIR`，不新增锁。

### 3.7 前端接线

新增/修改：

| 文件 | 作用 |
| --- | --- |
| `lib/device-identity.ts` | 读取/生成 installationId；采集名称、型号、系统、应用版本 |
| `lib/device-heartbeat.ts` | `useDeviceHeartbeat()`：启动登记、30 秒心跳、AppState 切换上报；失败静默 |
| `lib/api/endpoints.ts` | 增加 `devices` / `deviceHeartbeat` 路径 |
| `app/v9/backend/types.ts` | 增加 `V9DeviceView` / `V9DeviceSource` |
| `lib/adapters/devices.ts` | `createDeviceSource()`：拉 `/devices`、映射状态文案、标记本机 |
| `lib/adapters/index.ts` | 装配 `deviceSource` |
| `index.ts` | Root 调用 `useDeviceHeartbeat()`；`renderPage('settings')` 传 `deviceSource` |
| `app/v9/screens/settings/SettingsScreen.tsx` | 接收并下传 `deviceSource` |
| `app/v9/screens/settings/PersonalPages.tsx` | `DevicesPage` 渲染真实列表 + 当前设备置顶 |

页面状态：

- 加载中：显示当前设备本地信息与“检查中…”，不阻塞页面。
- 成功：列表；当前设备第一行，标记“本机”；其余设备按在线优先、最后活跃倒序。
- 失败/未配置：只显示本机信息（来源 `expo-device`），并给“设备服务暂不可用”的轻提示；不弹错误、不影响其他设置页。
- 完全没有本地能力（如 Jest/Web 兜底）：保持现有 mock 行，保证验收测试不变。

testID 兼容：

- 当前设备行保留 `settings:devices:row`；其他设备用 `settings:devices:row:<deviceId>`。
- 菜单保留 `settings:devices:menu` / `settings:devices:logout`；P1 里该项文案改为“退出设备（暂未启用）”，点击只关闭菜单、不调用后端、不弹 toast，现有 acceptance 用例继续通过。
- 新增状态点可用 `settings:devices:status:<deviceId>`，但不必登记进冻结 `ui-manifest`；运行时数据不写回冻结设计清单。

### 3.8 安全与隐私

- 只上报设备元数据：名称、型号、系统、应用版本、前后台状态；不上报 IP、位置、通讯录、硬件 ID、聊天内容。
- `requireAuth` 保护所有设备接口；用户作用域由服务端决定。
- 设备 ID 不是权限凭证；P1 的设备列表是“观测”，不是“登录会话”。
- 服务端对全部字符串做长度限制与类型校验；未知字段丢弃。
- 日志只记录计数与短码，不记录设备名/型号原文；损坏日志只记录原因与文件路径。
- 审计只记录登记/清理等低频动作；30 秒心跳不逐条审计，避免日志洪水。

### 3.9 可观测性

- `logDataEvent({ module: 'devices', file: DEVICES_FILE, event: 'device_store_corrupted' | 'device_write_failed', action })`。
- 控制台低频输出：`[devices] registered id=<short> total=<n>`，不打印完整 ID 与设备名。
- 可选 monitoring 计数：登记数、在线数、离线数；失败不影响主业务。

## 4. 轮次拆分

### 轮 0：立项（本文档）

- 范围：只落文档，不改代码。
- 出口：Owner 对 §0 的 D3–D7 做出批准/修改（2026-12-09 已批准）。

### 轮 1：后端设备存储 + 心跳/列表接口

- 范围：
  - `server/devices.js`：加载/保存、校验、状态计算、上限与清理、损坏降级。
  - `server/routes/devices.js`：`POST /devices/heartbeat`、`GET /devices`，复用 `requireAuth` / `resolveUserId`。
  - `server/index.js` 挂载；`scripts/api-capability-registry.json` 登记路由族与能力；`AGENTS.md` 登记块由 `--write` 再生。
  - `tests/devices.test.js`：首次登记、幂等更新、在线/后台/离线边界、非法 ID、超限、损坏隔离、401/503。
- 禁区：不接前端；不改 `presence.js`；不改 v9。
- 出口判据：新测试文件通过；`verify-api-capabilities`、`verify-test-coverage` 退出码 0；临时 `BLUEBIRD_DATA_DIR` 下验证，不碰真实 `server/data`。

### 轮 2：前端设备身份 + 心跳 + 设备页

- 范围：
  - 依赖：`npx expo install expo-device expo-crypto`（Expo Go 已内置；独立包需重新构建）。
  - `lib/device-identity.ts`、`lib/device-heartbeat.ts`、`lib/adapters/devices.ts`、`lib/adapters/index.ts`、`lib/api/endpoints.ts`。
  - `index.ts` 接入心跳；`SettingsScreen` / `DevicesPage` 接入真实列表与本机标记。
  - 失败降级：服务不可用时显示本机信息；Jest/Web 无原生模块时回退 mock。
  - 测试：adapter 映射、页面加载/失败/本机置顶；`verify-v9-ui` 全绿，现有 acceptance testID 不变。
- 禁区：不改冻结布局与 `ui-manifest` 计数；不做远程退出；不新增权限。
- 出口判据：设备页显示真实型号/系统/版本与本机标记；心跳能把状态从在线推到离线；`verify-v9-ui` 与全量门禁绿。

### 轮 3：联调、边界与收尾

- 范围：
  - 两个模拟设备（两个 ID）端到端：一个在线、一个超时离线；后台宽限 10 分钟；`serverTime` 相对展示。
  - 服务端 kill switch `BLUEBIRD_DEVICES=0`；UI 降级路径。
  - 文档：`docs/architecture-map.md`、`docs/data-isolation.md`、`AGENTS.md` 能力登记、本立项书追加执行记录。
  - 基线：新增测试文件与 Jest 计数同步；`sync-doc-counts.js` 再生；全量门禁。
- 禁区：不把心跳做成后台常驻服务；不采集额外设备信息。
- 出口判据：§5 的端到端场景全部通过；门禁数字写入文档；真实数据目录零改动。

### 轮 4（P2，另立项）：真实退出设备

- 需要按设备签发凭证/会话、认证中间件支持设备级吊销、SecureStore 存 token、退出接口与审计。
- 不属于本立项范围；P1 的“退出设备（暂未启用）”保持诚实的未启用状态。

## 5. 端到端验收场景

| # | 场景 | 期望 |
| --- | --- | --- |
| 1 | 首次启动 | 设备自动登记；设备页第一行是本机，状态“在线” |
| 2 | 前台持续使用 | 30 秒心跳维持“在线” |
| 3 | 前台进程被杀 | 90 秒后列表显示“离线”，最后活跃时间正确 |
| 4 | 主动切后台 | 立即显示“后台”；10 分钟后变“离线” |
| 5 | 第二台设备登记 | 列表出现两台，状态互不影响；本机置顶 |
| 6 | 后端不可用 | 页面只显示本机信息 + 轻提示；聊天正常 |
| 7 | `devices.json` 损坏 | 列表降级为空/本机；原文件不被覆盖；聊天正常 |
| 8 | 非法 deviceId / 超限 | 400 `invalid_device` / 409 `device_limit`，无 500 |
| 9 | v9 验收 | 现有 `settings:devices:*` acceptance 用例继续通过 |

## 6. 测试与门禁

- 后端：`tests/devices.test.js`（新文件，node:test）；测试使用临时 `BLUEBIRD_DATA_DIR`，不得读写 `server/data`。
- 前端：`tests/unit/` 下新增 adapter 测试或在既有 settings 测试中补设备页用例；Jest mock `expo-device` / `expo-crypto` / AsyncStorage。
- 门禁：
  - `node scripts/verify-test-coverage.js`（含 doc-counts / api-capabilities / notion-ledger / scc-baseline）
  - `node scripts/verify-v9-ui.js`（UI 改动轮）
  - `scripts/test-coverage-baseline.json` 同步 `files` / `backendTotal` / `nodeTestSuiteTotal` / `frontend`
  - `node scripts/sync-doc-counts.js` 再生文档计数
- 新增测试文件必须登记基线；新增路由必须登记 `scripts/api-capability-registry.json`，否则 `verify-api-capabilities` 直接红。
- 新模块 `server/devices.js` / `server/routes/devices.js` 预期不进入 SCC；若入圈，按仓库规则先解环或 `--write` 并说明。

## 7. 风险与回退

| 风险 | 缓解 |
| --- | --- |
| 共享 token 下“设备列表”被误认为登录会话，远程退出不可执行 | D5 明确 P1 只读；P2 单独做设备凭证；UI 文案不承诺远程注销 |
| 心跳写盘放大 | 30 秒一次、仅前台；每用户设备数上限 20；损坏时拒绝写入 |
| 进程被杀/系统杀后台导致状态抖动 | 三态 TTL 按 90s / 10min；前端只信服务端状态与 serverTime |
| Expo Go 与独立包能力差异 | `expo-device` / `expo-crypto` 在 Expo Go 已内置；独立包需重建，文档写明 |
| iOS 16+ 设备名泛化为 “iPhone” | 主展示 `modelName`，`deviceName` 只作可选昵称 |
| Web 多标签页互相顶状态 | 同一浏览器 profile 视为一台设备；标签页切换沿用 AppState/visibility |
| v9 冻结布局被破坏 | 保留现有 testID 与 mock 兜底；不写回 `ui-manifest` 计数；`verify-v9-ui` 把关 |
| 设备数据损坏影响聊天 | 设备存储独立文件、降级为空、拒绝覆盖；聊天路径不读设备文件 |

## 8. 已关闭的裁决与剩余前提

1. D5 已批准：P1 不做真实退出；“退出设备”保持未启用文案，P2 另立项。
2. D6 已批准：Web 作为一个设备参与列表（同一浏览器 profile 一个 ID）。
3. D7 已批准：保留 `BLUEBIRD_DEVICES=0` 关闭开关，关闭时心跳 404、列表为空。
4. 剩余默认（无需 Owner 再裁决，可随时调整）：设备上限 20、离线保留 90 天、iOS 优先展示 `modelName`。
5. 运行形态：当前仓库是 managed workflow（无 `ios/`、`android/`），按 Expo Go 执行；若切独立包，`expo-device` / `expo-crypto` 需要重新构建原生包。

## 9. 每轮固定动作

分支（`feat/…`）→ 实现 → 用例 → 基线同步（`scripts/test-coverage-baseline.json` + `sync-doc-counts.js`）→ 门禁 → push → PR → CI 全绿 → 合并记录进本立项书“执行记录”。

## 10. 执行记录（每轮完成后追加）

| 轮次 | 分支 / 提交 | 范围 | 状态 | 验收证据 |
| --- | --- | --- | --- | --- |
| 轮 0 | 本文档 | 立项 + 决策批准 | **完成（2026-12-09，D3–D7 已批准）** | 本文件 §0 / §8 |
| 轮 1 | `feat/device-center-r1` | 后端 `devices` 存储 + `POST /devices/heartbeat`、`GET /devices` + 状态计算 + 损坏隔离/上限/开关 | **完成（本地全门禁绿）** | `tests/devices.test.js` 12 例；backend 3127/3127、nodeSuite 259/259、runner 2868/2868、frontend 536/536；api-capabilities / scc-baseline 全绿 |
| 轮 2 | `feat/device-center-r2`（stacked on 轮 1） | 前端设备身份（UUID + AsyncStorage）、`expo-device` 信息、30 秒心跳、`V9DeviceSource`、设备页真实列表/在线状态/本机降级 | **完成（本地全门禁绿）** | `tests/unit/ui-v9-rebuild-devices.test.tsx` 5 例；frontend 541/541、suites 39/39；verify:v9 通过；全量门禁通过 |
| 轮 3 | `feat/device-center-r3`（stacked on 轮 2） | 双设备 HTTP 联调、架构/数据目录文档、基线与全量门禁收尾 | **完成（本地全门禁绿）** | `tests/devices.test.js` 13 例（含双设备 HTTP）；backend 3128/3128、nodeSuite 260/260、runner 2868/2868、frontend 541/541；临时后端联调：2 台在线，iPhone 转后台后列表为 `Pixel:online, iPhone:background` |

轮 3 联调使用临时 `BLUEBIRD_DATA_DIR` + `PORT=3011` 启动真实 `server/index.js`，验证了 Bearer 鉴权、JSON body、心跳 upsert、列表排序与后台状态；未触碰 `server/data`。临时进程与目录已清理。
