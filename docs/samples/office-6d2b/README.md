# 阶段 6D2B 三格式制作与 PDF 阅读样例

同源会议纪要 DOCX + PDF + 行动项 XLSX，使用本机离线 LibreOffice 串行生成一次；
生成过程不经过模型。PDF 阅读另有真实 HTTP 专项与真实浏览器验收。

| 文件 | 格式 | 字节 | SHA-256 | 校验 |
| --- | --- | ---: | --- | --- |
| 会议纪要.docx | docx | 12771 | 7ed315b0f5fa3e6ef81497b1d034ee0c70b725dfc817c3468fdbc76b93c90586 | 同步清单+异步深校验通过 |
| 会议纪要.pdf | pdf | 136929 | c7c04a46ff08d8a5f3c7ef580337e9a58702bfafc7c031b426a6f778b15bd71d | 同步清单+异步深校验通过 |
| 行动项.xlsx | xlsx | 4427 | 9fd9588ab576b8ba1f33a555ec0d4f1dbbf53a53abf985e98041623389d15aaa | 同步清单+异步深校验通过 |

## 实测

- 真实引擎串行生成端到端（规格校验 → DOCX Worker → 共享排版/PDF → XLSX → 发布 → 深校验）：20885 ms。
- 生成转换队列峰值 1 / 上限 2，本轮进入 1 次，结束 `active=0`、`queued=0`；同源 DOCX 渲染一次。
- PDF 首次阅读（POST + 状态 ready + 首页 PNG，真实 HTTP、无 LO、模拟模型）：381 ms。
- 同一文件重复打开（状态 ready 命中缓存）：11 ms。
- 阅读专项 `tests/office-pdf-reader-6d2b.test.js` 24/24：`probe=0`、`layout=0`；覆盖旧入口拒绝、
  跨任务拒绝、旧版本、304、搜索/降级、重启后缓存阅读，以及**真实客户端载荷**（`allowedTools`）、
  单 PDF、同源三格式与旧格式 md 均完成。

## 真实浏览器验收（Chromium）

本机 Playwright 缓存 `D:/caches/ms-playwright`（未安装任何软件），导出 Expo Web 产物后用真实
浏览器驱动：任务中心领取 → PDF 阅读 → 翻页 → 缩放 → 搜索跳转 → 下载 → 另存 → 窄屏，
再跑聊天入口同一路径。脚本与日志在 `C:/Users/Administrator/WorkBuddy/2026-12-15-21-04-29/evidence-6d2b/`。

- 任务中心路径 15/15 通过；聊天入口路径 5/5 通过；浏览器控制台无未处理错误。
- 页图是后端返回的 PNG（浏览器侧为 blob 地址），首页渲染 880×1244.5 px，页码 1 / 3。
- 翻页 1 / 3 → 2 / 3；缩放 125%；搜索「会议」命中 5 条并可点击跳转。
- 下载原件 136935 字节、SHA-256 前缀 `463e86415a8d5371`，与原件一致。
- 另存工作区写出 `浏览器另存.pdf`（136935 字节）。

截图见 `screenshots/`：`01-chat`、`02-tasks`、`03-office-detail`、`04-pdf-reader`、
`05-pdf-page2`、`06-pdf-search`、`07-reader-menu`、`08-save-panel`、`09-saved`、
`10-narrow`、`11-chat-deliveries`、`12-chat-pdf-reader`、`13-chat-after-close`。

## 未验证

- 原生 iOS/Android 手势、旋转、系统返回与读屏仍未验证（浏览器为 Chromium 桌面视口）。
- 真实付费模型未调用；HTTP 链路使用模块级 stub 模型，渲染字节来自可控排版器或离线引擎样例。
- 浏览器验收的排版器用可控替身（真实样例字节），未用真实 LibreOffice 在浏览器里重排 PDF。
