# 桌面内置浏览器首版 · 验收记录

## 基线 / 分支

- 基线：`origin/main f6f7c6b45628ffa6bb57d7c9e585587be29d0ec1`（含 PR #312 Electron 办公集成）
- 分支：`feat/desktop-browser-preview`
- 范围：仅公共后端与 V9 桌面壳 + `desktop/` 桥接层；未碰 TRAE 桌面副本（`D:/Bluebird-integration-20261216`）与桌面专属组件。

## 实现

- 主进程 `desktop/web-preview.js`：一个活动网页，用 `WebContentsView` 加载；`sandbox` + `contextIsolation` + 无 Node + 不挂应用 preload + 独立临时 session（`cache:false`，退出即清）。外部网页拿不到应用 IPC / 桌面桥接 / 工作区 / 模型密钥 / 本地后端。
- IPC 白名单：打开 / 布局同步 / 后退 / 刷新 / 关闭 / 系统浏览器打开 / 隐藏；`main.js` 先校验 `event.sender` 必须是主窗口渲染进程，模块内再按 `viewId` 视图身份拒绝迟到命令。
- 导航闸：只收公开 http(s)；拦非网页协议、用户凭据、保留主机名/后缀、字面量私网/保留地址与云 metadata、应用自身 origin；域名解析到私网时异步取消；重定向、后续导航、弹窗同闸；权限请求全拒、下载拦截、弹窗 deny。系统浏览器由用户点击触发，主进程对当前地址重新校验。
- 渲染侧：`web-preview-bus`（会话归属/代次/迟到拒绝，借鉴 MiniMax browser-core 思想）、`WebPreviewPanel`（域名/加载状态/后退/刷新/关闭/系统浏览器）、`open-web-link`（桌面右栏优先、失败降级系统浏览器、普通 Web 行为不变）。与文档预览互斥，切会话/退出失效，设置页与模态覆盖时让出焦点。
- 后端：`web_search`/`web_fetch` 的结构化出处（标题+URL）经 `server/agents/web-sources.js` 收集，随 `/chat` 与历史落盘下发；客户端 `chat-reply` 解析并渲染为可点击来源条。不解析正文、不猜测出处。

## 验证

- `tests/desktop-web-preview.test.js` 40/40：地址安全闸、视图身份、出处收集。
- `tests/unit/web-preview-bus.test.ts` 5/5：代次、会话失效、迟到状态过滤、双打开防串台。
- `tests/unit/chat-web-sources.test.tsx` 3/3：出处渲染与点击开链。
- **真实 Electron 45.7.0**（CDP 驱动）：`BROWSER_RESULT 12/12`——桥接注入、桌面壳渲染、拦截本地后端/私网/file/凭据、原生 WebContents 创建、伪造 viewId 被拒、后退/刷新/系统浏览器、关闭与反复开关无残留。
- `tsc --noEmit` 通过；`npm run lint` 0 errors / 6 warnings（与基线一致）；依赖清单与 `desktop/package-lock.json` 相对基线零差异。

## 截图

- `01-app-loaded.png`：真实 Electron 桌面壳（无边框 + 原生标题栏 + 左栏 + 聊天画布）。
- `02-webview-open.png`：打开公开网页后的壳（原生 `WebContentsView` 是独立层，见下）。
- `03-after-close.png`：关闭网页预览后的壳。

> 说明：验收环境为无 GPU 的 Windows 会话，Electron 以 `--disable-gpu --disable-features=WebGPU,Vulkan,VizDisplayCompositor` 启动（TRAE 并行桌面副本正占用 GPU 资源，按任务书不干扰它）。`WebContentsView` 的像素由操作系统合成，不进入 CDP 截图，因此原生网页内容不出现在上述 PNG；原生视图的创建/释放由 CDP `Target.getTargets` 与 IPC `viewId` 状态断言证明（见验收脚本日志）。

复现步骤：见 `evidence-desktop-browser/acceptance.js`、`seed.js`、`cdp.js`（工作区证据目录）；运行方式见 PR 描述。

## 未验项

- 聊天出处 chip → 右栏的端到端点击：由单测覆盖（`chat-web-sources.test.tsx`），真实 Electron 中因导出产物的同源 API 地址未内联，聊天走 mock 数据源，未端到端点出。桥接 `open()` 路径已真实 Electron 验证。
- 原生视图像素、慢页面切会话、设置/模态覆盖后的焦点行为、下载/弹窗/权限拦截的用户可见结果：受 `--disable-gpu` 与无 GPU 会话限制，未做像素级录屏；导航守卫与生命周期由 CDP 断言覆盖。
- 真机触摸、系统浏览器实际打开、不同 DPI/多显示器：未验。

## 上游复用

借鉴 `MiniMax-AI/minimax-code` 的 `packages/browser-core/src/tabs/agent-browser-control.ts`（会话归属、标签生命周期、迟到状态按 revision 拒绝）的交互原则，适配为 Bluebird 单活动网页视图。未复用其源码，未引入整包，无第三方代码版权/许可并入。Electron `WebContentsView` 用法遵循官方文档。
